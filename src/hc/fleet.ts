// Every machine the phone knows, each over its own connection, merged into one
// list of sessions. A terminal that one machine reaches directly and another
// reaches through `hc machine add` (as `vps/t3`) appears once, keyed by the
// owning core's id; a connected route wins, then the direct one. A machine
// keeps its last known sessions and name while it reconnects.
import { fromBase64, utf8Decode } from "./bytes";
import { HcConnection, type Transport } from "./connection";
import type { CoreInfo, HcEvent, ListResult, MachineView, Terminal } from "./types";

export type MachineConfig = {
  id: string;
  /** What the phone calls it; also the SSH host unless `host` differs. */
  name: string;
  host: string;
  port: number;
  user: string;
};

export type LinkView = {
  config: MachineConfig;
  state: "connecting" | "connected" | "offline";
  error?: string;
  core?: CoreInfo;
  version?: string;
  /** Machines that core added itself, as it sees them. */
  machines: MachineView[];
};

export type Session = {
  /** Owning core id + its own address: the same terminal from any route. */
  key: string;
  /** The session that started this one, when there is one. */
  parentKey: string | null;
  /** The machine that runs it. */
  machine: string;
  terminal: Terminal;
  /** Which link reaches it, and the address to use there. */
  linkId: string;
  address: string;
};

/** A place a session can start: a machine the phone reaches, directly or through another. */
export type Target = {
  /** The owning core's id. */
  coreId: string;
  label: string;
  linkId: string;
  /** The name the link's core uses for it, when reached through another machine. */
  on?: string;
};

export type RunSpec = {
  cwd?: string;
  /** Program and arguments, or a template name and its task. Omit with `line` for the machine's shell. */
  argv?: string[];
  /** A shell line instead of argv. */
  line?: string;
  name?: string;
  keep?: boolean;
  labels?: Record<string, string>;
};

export type ExecOutput = { code: number | null; stdout: string; stderr: string };

export type OpenTransport = (config: MachineConfig) => Promise<Transport>;

export type HerdrTab = { id: string; name?: string; root?: unknown };
export type HerdrSpace = { id: string; name?: string; folder?: string; tabs?: HerdrTab[] };
export type HerdrDoc = { spaces?: HerdrSpace[] };

export type FleetSnapshot = {
  links: LinkView[];
  sessions: Session[];
  docs: Record<string, HerdrDoc | null>;
};

class Link {
  state: LinkView["state"] = "connecting";
  error?: string;
  conn?: HcConnection;
  /** The core as last seen, kept while the link reconnects. */
  core?: CoreInfo;
  terminals = new Map<string, Terminal>();
  machines: MachineView[] = [];
  private retryMs = 2000;
  private timer?: ReturnType<typeof setTimeout>;
  private stopped = false;
  private refreshing = false;
  private opening = false;

  constructor(
    readonly config: MachineConfig,
    private open: OpenTransport,
    private changed: () => void,
    private docChanged: (link: Link, on: string | null | undefined) => void,
  ) {}

  view(): LinkView {
    return {
      config: this.config,
      state: this.state,
      error: this.error,
      core: this.core,
      version: this.conn?.hello.version,
      machines: this.machines,
    };
  }

  async connect() {
    clearTimeout(this.timer);
    if (this.stopped || this.opening || (this.conn && !this.conn.isClosed)) return;
    this.opening = true;
    this.state = "connecting";
    this.error = undefined;
    this.changed();
    let conn: HcConnection | undefined;
    try {
      conn = await HcConnection.open(await this.open(this.config));
      if (this.stopped) return conn.close();
      this.conn = conn;
      this.core = conn.hello.core;
      // Until the attempt ends, a failure is its own to report, once.
      conn.onClose((reason) => {
        if (this.conn === conn && this.state === "connected") this.lost(reason);
      });
      // Subscribe before reading, so nothing falls between the two.
      const sub = await conn.subscribe(
        {},
        {
          onEvent: (e) => this.apply(e),
          onMissed: (_seq, terminals) => {
            this.reset(terminals);
            void this.refreshMachines();
          },
        },
      );
      this.reset(sub.terminals);
      await this.refreshMachines();
      if (this.conn !== conn || conn.isClosed) throw new Error("connection closed");
      this.state = "connected";
      this.retryMs = 2000;
      this.changed();
      this.docChanged(this, undefined);
    } catch (e) {
      conn?.close();
      this.lost(e instanceof Error ? e.message : String(e));
    } finally {
      this.opening = false;
    }
  }

  stop() {
    this.stopped = true;
    clearTimeout(this.timer);
    this.conn?.close();
  }

  /**
   * After the phone sleeps, a line can look open while the network under it is
   * gone; SSH keepalives would notice only after ~45 s. Ask the core directly,
   * and start over at once when it doesn't answer.
   */
  async probe(timeoutMs = 4000) {
    const conn = this.conn;
    if (!conn || this.state !== "connected") return void this.connect();
    try {
      await conn.call("server.status", {}, timeoutMs);
    } catch {
      if (this.conn !== conn) return;
      this.retryMs = 500;
      conn.close();
    }
  }

  private lost(reason: string) {
    this.conn = undefined;
    this.state = "offline";
    this.error = reason;
    this.changed();
    if (this.stopped) return;
    clearTimeout(this.timer);
    this.timer = setTimeout(() => void this.connect(), this.retryMs);
    this.retryMs = Math.min(this.retryMs * 2, 30_000);
  }

  private reset(terminals: Terminal[]) {
    this.terminals = new Map(terminals.map((t) => [t.address, t]));
    this.changed();
  }

  private async refreshMachines() {
    if (!this.conn || this.refreshing) return;
    this.refreshing = true;
    try {
      const list = await this.conn.call<ListResult>("terminal.list", { all: true });
      this.machines = list.machines ?? [];
      // Finished terminals are not in the event snapshot; keep them until removed.
      for (const t of list.terminals) {
        if (t.state === "finished" && !this.terminals.has(t.address)) this.terminals.set(t.address, t);
      }
      this.changed();
      if (this.state === "connected") this.docChanged(this, undefined);
    } catch {
      // The next missed snapshot or reconnect tries again.
    } finally {
      this.refreshing = false;
    }
  }

  private apply(e: HcEvent) {
    if (e.type === "doc") {
      if (e.data?.name === "herdr-app") this.docChanged(this, e.machine ?? null);
      return;
    }
    if (!e.terminal) return;
    const addr = e.terminal;
    const before = this.terminals.get(addr);
    const set = (patch: Partial<Terminal>) => before && this.terminals.set(addr, { ...before, ...patch });
    const d = e.data ?? {};
    switch (e.type) {
      case "created":
      case "restarted":
        this.terminals.set(addr, d);
        if (addr.includes("/") && !this.machines.some((m) => addr.startsWith(m.name + "/"))) {
          void this.refreshMachines();
        }
        break;
      case "removed":
        this.terminals.delete(addr);
        break;
      case "lost":
        set({ ...d, pid: null, foreground: null });
        break;
      case "finished":
        set({ ...d, state: "finished", foreground: null });
        break;
      case "status":
        set({ status: d.status, status_ms: Date.now() });
        break;
      case "turn":
        set({ turn: d.turn });
        break;
      case "title":
        set({ title: d.title });
        break;
      case "labels":
        if (d.record) this.terminals.set(addr, d.record);
        else set({ labels: d.labels });
        break;
      case "size":
        set({ cols: d.cols, rows: d.rows });
        break;
      case "foreground":
        set({ foreground: d });
        break;
      case "keep":
        set({ keep: d.keep });
        break;
    }
    this.changed();
  }
}

export class Fleet {
  private links = new Map<string, Link>();
  private listeners = new Set<() => void>();
  private cached: FleetSnapshot | null = null;
  private docs = new Map<string, HerdrDoc | null>();

  constructor(private open: OpenTransport) {}

  /** Connect to exactly these machines, keeping links that did not change. */
  setMachines(configs: MachineConfig[]) {
    const wanted = new Map(configs.map((c) => [c.id, c]));
    for (const [id, link] of this.links) {
      const c = wanted.get(id);
      if (!c || JSON.stringify(c) !== JSON.stringify(link.config)) {
        link.stop();
        this.links.delete(id);
      }
    }
    for (const c of configs) {
      if (this.links.has(c.id)) continue;
      const link = new Link(
        c,
        this.open,
        () => this.changed(),
        (l, on) => void this.fetchDocs(l, on),
      );
      this.links.set(c.id, link);
      void link.connect();
    }
    this.changed();
  }

  /** Retry offline machines now. */
  reconnect() {
    for (const link of this.links.values()) void link.connect();
  }

  /** Check every line (e.g. when the app returns to the foreground) and reconnect dead ones. */
  probe() {
    for (const link of this.links.values()) void link.probe();
  }

  stop() {
    for (const link of this.links.values()) link.stop();
    this.links.clear();
  }

  subscribe(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  snapshot(): FleetSnapshot {
    if (this.cached) return this.cached;
    const sessions = new Map<string, { session: Session; rank: number }>();
    for (const link of this.links.values()) {
      if (!link.core) continue;
      for (const t of link.terminals.values()) {
        const s = this.session(link, link.core, t);
        const rank = routeRank(link, !s.address.includes("/"));
        const prev = sessions.get(s.key);
        if (!prev || rank > prev.rank) sessions.set(s.key, { session: s, rank });
      }
    }
    this.cached = {
      links: [...this.links.values()].map((l) => l.view()),
      sessions: [...sessions.values()].map((x) => x.session),
      docs: Object.fromEntries(this.docs),
    };
    return this.cached;
  }

  /** The connection and address to reach a session; null while its machine is not connected. */
  route(key: string): { conn: HcConnection; address: string; session: Session } | null {
    const session = this.snapshot().sessions.find((s) => s.key === key);
    const conn = session && this.links.get(session.linkId)?.conn;
    return session && conn ? { conn, address: session.address, session } : null;
  }

  /**
   * A call on a session's terminal that waits up to `waitMs` for its machine to
   * connect, as it does for a moment after the phone wakes or returns from the
   * camera. With `retry`, a line that drops during the call is replaced and the
   * call made again on the new one: only for calls that are safe to repeat.
   */
  async callSession<T = any>(
    key: string,
    method: string,
    params: Record<string, unknown>,
    { timeoutMs, waitMs = 30_000, retry = false }: { timeoutMs?: number; waitMs?: number; retry?: boolean } = {},
  ): Promise<T> {
    const deadline = Date.now() + waitMs;
    for (;;) {
      const route = await this.connected(key, deadline - Date.now());
      try {
        return await route.conn.call<T>(method, { terminal: route.address, ...params }, timeoutMs);
      } catch (e) {
        if (!retry || !route.conn.isClosed || Date.now() >= deadline) throw e;
      }
    }
  }

  /** The route to a session once its machine is connected, waiting up to `waitMs`. */
  private connected(key: string, waitMs: number): Promise<NonNullable<ReturnType<Fleet["route"]>>> {
    const now = () => {
      const route = this.route(key);
      return route && this.links.get(route.session.linkId)?.state === "connected" ? route : null;
    };
    const ready = now();
    if (ready) return Promise.resolve(ready);
    return new Promise((resolve, reject) => {
      const done = () => {
        clearTimeout(timer);
        off();
      };
      const timer = setTimeout(() => {
        done();
        reject(new Error("This session's machine is not connected"));
      }, Math.max(0, waitMs));
      const off = this.subscribe(() => {
        const route = now();
        if (route) {
          done();
          resolve(route);
        }
      });
      // Someone is waiting: a link sitting out its retry delay tries now.
      this.reconnect();
    });
  }

  private session(link: Link, core: CoreInfo, t: Terminal): Session {
    const slash = t.address.indexOf("/");
    if (slash < 0) {
      return {
        key: `${core.id}:${t.address}`,
        parentKey: t.parent ? this.keyFor(link, core.id, t.parent) : null,
        machine: core.name,
        terminal: t,
        linkId: link.config.id,
        address: t.address,
      };
    }
    const name = t.address.slice(0, slash);
    const via = link.machines.find((m) => m.name === name);
    const owner = via?.id ?? core.id;
    return {
      key: via ? `${via.id}:${t.address.slice(slash + 1)}` : `${core.id}:${t.address}`,
      parentKey: t.parent ? this.keyFor(link, owner, t.parent) : null,
      machine: via?.host || name,
      terminal: t,
      linkId: link.config.id,
      address: t.address,
    };
  }

  /** A parent address as the owning core wrote it (`t3`), or as this link sees it (`b/t3`). */
  private keyFor(link: Link, ownerId: string, address: string): string {
    const slash = address.indexOf("/");
    if (slash < 0) return `${ownerId}:${address}`;
    const via = link.machines.find((m) => m.name === address.slice(0, slash));
    return `${via?.id ?? ownerId}:${address.slice(slash + 1)}`;
  }

  /**
   * Every machine the phone has reached, directly or through another, each once,
   * preferring a connected line, then a direct one. Calls through a line that is
   * not connected fail.
   */
  targets(): Target[] {
    const out = new Map<string, { target: Target; rank: number }>();
    const offer = (link: Link, target: Target) => {
      const rank = routeRank(link, !target.on);
      const prev = out.get(target.coreId);
      if (!prev || rank > prev.rank) out.set(target.coreId, { target, rank });
    };
    for (const link of this.links.values()) {
      const core = link.core;
      if (!core) continue;
      offer(link, { coreId: core.id, label: core.name, linkId: link.config.id });
      for (const m of link.machines) {
        if (m.state === "connected") offer(link, { coreId: m.id, label: m.host || m.name, linkId: link.config.id, on: m.name });
      }
    }
    return [...out.values()].map((x) => x.target).sort((a, b) => a.label.localeCompare(b.label));
  }

  /** Start a session; resolves to its key once the core has it. */
  async run(target: Target, spec: RunSpec): Promise<string> {
    const conn = this.links.get(target.linkId)?.conn;
    if (!conn) throw new Error(`${target.label} is not connected`);
    const result = await conn.call<Terminal>("terminal.run", { ...spec, on: target.on, no_parent: true });
    const local = result.address.includes("/") ? result.address.slice(result.address.indexOf("/") + 1) : result.address;
    return `${target.coreId}:${local}`;
  }

  /** End a session's program, if it still runs, and remove it from the core. */
  async close(key: string): Promise<void> {
    const route = this.route(key);
    if (!route) throw new Error("This session's machine is not connected");
    if (route.session.terminal.state === "live") await route.conn.call("terminal.kill", { terminal: route.address });
    await route.conn.call("terminal.rm", { terminal: route.address });
  }

  /** Run a short command on a machine, without a terminal. */
  async exec(target: Target, argv: string[], cwd?: string): Promise<ExecOutput> {
    const r = await this.execBytes(target, argv, cwd);
    return { code: r.code, stdout: utf8Decode(r.stdout), stderr: utf8Decode(r.stderr) };
  }

  /** exec, with what it wrote as bytes (a PNG, say). */
  async execBytes(target: Target, argv: string[], cwd?: string): Promise<{ code: number | null; stdout: Uint8Array; stderr: Uint8Array }> {
    const r = await this.call<{ code: number | null; stdout: string; stderr: string }>(target, "machine.exec", { argv, cwd, timeout: 15 }, 30_000);
    return { code: r.code, stdout: fromBase64(r.stdout ?? ""), stderr: fromBase64(r.stderr ?? "") };
  }

  /** Any core call, made on the target's machine. */
  async call<T = any>(target: Target, method: string, params: Record<string, unknown>, timeoutMs?: number): Promise<T> {
    const conn = this.links.get(target.linkId)?.conn;
    if (!conn) throw new Error(`${target.label} is not connected`);
    return conn.call<T>(method, { ...params, on: target.on }, timeoutMs);
  }

  private async fetchDocs(link: Link, on: string | null | undefined) {
    const conn = link.conn;
    if (!conn) return;
    const wanted: { coreId: string; on?: string }[] = [];
    if (on === undefined || on === null) wanted.push({ coreId: conn.hello.core.id });
    for (const m of link.machines) {
      if (m.state !== "connected") continue;
      if (on === undefined || on === m.name) wanted.push({ coreId: m.id, on: m.name });
    }
    await Promise.all(
      wanted.map(async ({ coreId, on }) => {
        try {
          const r = await conn.call<{ value: HerdrDoc | null }>("doc.get", { name: "herdr-app", on });
          if (JSON.stringify(this.docs.get(coreId)) === JSON.stringify(r.value)) return;
          this.docs.set(coreId, r.value);
          this.changed();
        } catch {}
      }),
    );
  }

  /** The place a session runs, to start more there or read its documents. */
  targetOf(key: string): Target | undefined {
    return this.targets().find((t) => key.startsWith(t.coreId + ":"));
  }


  private changed() {
    this.cached = null;
    for (const l of this.listeners) l();
  }
}

/** Which of two routes to the same terminal or machine wins: connected first, then direct. */
const routeRank = (link: Link, direct: boolean) => (link.state === "connected" ? 2 : 0) + (direct ? 1 : 0);
