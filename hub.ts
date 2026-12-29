// hub.ts: one long-running PANTRY per machine, serving every registered project at once.
//
// `pantry serve` reads the project it was started in, so two projects used to mean two terminals
// and two ports nobody wrote down. The hub keeps a registry of projects, starts one `pantry serve`
// child per project on that project's own port, restarts a child that dies, and answers health
// questions on the hub port. The children are separate processes on purpose: the server module was
// written for one project per process, and a child crashing must not take the others with it.
//
// Ports, not path prefixes. Every PANTRY page links with absolute paths ("/plans", "/docs"), so a
// "/p/<name>/" prefix behind a proxy would break every link on every page. A port per project keeps
// each project's PANTRY exactly as it is when run by hand.
//
// The registry is a plain JSON file, `~/.pantry/projects.json` by default (PANTRY_HOME overrides).
// Paths in it are absolute paths on this machine.

import { existsSync, mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { basename, dirname, join, resolve } from "node:path";
import { homedir } from "node:os";
import { PANTRY_PREFIX } from "./preview.ts";
import { isLoopbackOrigin, refuseForeignHost, refuseNonLoopbackBrowser } from "./loopback-guard.ts";

export interface HubProject { name: string; path: string; port: number }
/** sync: optional. A folder another tool keeps in sync across machines; see hub-sync.ts. */
export interface Registry { hubPort: number; projects: HubProject[]; sync?: { dir: string; machine?: string }; review?: import("./owner.ts").ReviewConfig }

export const DEFAULT_HUB_PORT = 4400;

export function registryPath(env: Record<string, string | undefined> = process.env): string {
  return join(env.PANTRY_HOME ?? join(homedir(), ".pantry"), "projects.json");
}

export function readRegistry(file = registryPath()): Registry {
  if (!existsSync(file)) return { hubPort: DEFAULT_HUB_PORT, projects: [] };
  const raw = JSON.parse(readFileSync(file, "utf8")) as Partial<Registry>;
  return { hubPort: raw.hubPort ?? DEFAULT_HUB_PORT, projects: raw.projects ?? [], ...(raw.sync?.dir ? { sync: raw.sync } : {}) };
}

export function writeRegistry(reg: Registry, file = registryPath()): void {
  mkdirSync(dirname(file), { recursive: true });
  // Written whole and renamed into place, so a running hub never reads half a file.
  const tmp = `${file}.${process.pid}.tmp`;
  writeFileSync(tmp, JSON.stringify(reg, null, 2) + "\n");
  renameSync(tmp, file);
}

/** Add a project, or return the existing entry when its path is already registered. The port is
 *  the lowest free one above the hub port, so the project ports stay contiguous. */
export function registerProject(reg: Registry, path: string, name?: string): { reg: Registry; project: HubProject; added: boolean } {
  const abs = resolve(path);
  const existing = reg.projects.find((p) => p.path === abs);
  if (existing) return { reg, project: existing, added: false };
  const taken = new Set([reg.hubPort, ...reg.projects.map((p) => p.port)]);
  let port = reg.hubPort + 1;
  while (taken.has(port)) port++;
  let base = name ?? basename(abs);
  const names = new Set(reg.projects.map((p) => p.name));
  let unique = base, n = 2;
  while (names.has(unique)) unique = `${base}-${n++}`;
  const project = { name: unique, path: abs, port };
  return { reg: { ...reg, projects: [...reg.projects, project] }, project, added: true };
}

/** The main checkout behind a git worktree, or null when the path is not one. A worktree's .git is a
 *  file pointing into the main checkout's .git/worktrees folder; registering one gives the hub a second
 *  row for the same project, which is how the registry grew five course platforms. */
export function worktreeMain(path: string): string | null {
  const dotGit = join(resolve(path), ".git");
  if (!existsSync(dotGit) || !statSync(dotGit).isFile()) return null;
  const m = /^gitdir:\s*(.+?)\s*$/m.exec(readFileSync(dotGit, "utf8"));
  const at = m?.[1].replace(/\\/g, "/").lastIndexOf("/.git/worktrees/") ?? -1;
  return m && at > 0 ? m[1].slice(0, at) : null;
}

export function unregisterProject(reg: Registry, nameOrPath: string): Registry {
  const abs = resolve(nameOrPath);
  return { ...reg, projects: reg.projects.filter((p) => p.name !== nameOrPath && p.path !== abs) };
}

/** Which registered project contains this directory. The longest matching path wins, so a project
 *  nested inside another (a class repo inside the course platform) resolves to itself. */
export function projectFor(reg: Registry, dir: string): HubProject | null {
  const abs = resolve(dir);
  let best: HubProject | null = null;
  for (const p of reg.projects) {
    if ((abs === p.path || abs.startsWith(p.path + "/")) && (!best || p.path.length > best.path.length)) best = p;
  }
  return best;
}

// Probe a static PANTRY asset. Not "/": a project with a preview target hands "/" to its own app,
// which answers 502 whenever that app is down. Not "/plans" either: rendering the board runs one
// `git log` per plan file, and seventeen projects probed at once pinned the CPU and
// stopped every project from answering. The stylesheet costs nothing and proves the server is up.
// Results are cached briefly so a page refresh or a burst of session starts cannot become a storm.
// The probe also learns WHERE PANTRY answers: at the root, or under the reserved prefix when the
// project proxies its own app at "/". That base is what an agent opens in its browser pane.
type Probe = { up: boolean; base: string };
const upCache = new Map<number, { at: number } & Probe>();
async function probeCached(port: number): Promise<Probe> {
  const hit = upCache.get(port);
  if (hit && Date.now() - hit.at < 15_000) return hit;
  const result = await probe(port);
  upCache.set(port, { at: Date.now(), ...result });
  return result;
}
async function probe(port: number): Promise<Probe> {
  for (const base of ["", PANTRY_PREFIX]) {
    try {
      const res = await fetch(`http://127.0.0.1:${port}${base}/components.css`, { signal: AbortSignal.timeout(6000) });
      if (res.status < 400) return { up: true, base };
    } catch { /* not listening yet */ }
  }
  return { up: false, base: "" };
}

const WATCH_EVERY_MS = 60_000;
export const WATCH_FAILURES = 5;

/** Count a child's failed probes in a row; true once it has been silent long enough to restart. Five
 *  minutes, because a heavily loaded machine misses single probes and must not be restarted for it. */
export function hungAfter(failures: Map<string, number>, name: string, up: boolean): boolean {
  const n = up ? 0 : (failures.get(name) ?? 0) + 1;
  failures.set(name, n >= WATCH_FAILURES ? 0 : n);
  return n >= WATCH_FAILURES;
}

/** Run the hub: one child per project, restarted with a backoff, plus the health endpoints. */
export async function runHub(opts: { file?: string; cli?: string } = {}) {
  const file = opts.file ?? registryPath();
  const cli = opts.cli ?? join(import.meta.dir, "cli.ts");
  const children = new Map<string, { proc: ReturnType<typeof Bun.spawn>; restarts: number; note: string }>();

  const start = (p: HubProject) => {
    if (!existsSync(join(p.path, "pantry.config.json"))) {
      children.set(p.name, { proc: null as never, restarts: 0, note: "no pantry.config.json at this path" });
      return;
    }
    const proc = Bun.spawn(["bun", cli, "serve", "--port", String(p.port)], {
      cwd: p.path, stdout: "inherit", stderr: "inherit",
      // The child cannot work out its registry name from its folder (names are de-duplicated), and
      // the board needs it to read this project's claims file.
      env: { ...process.env, PANTRY_PROJECT: p.name, PANTRY_HOME: dirname(file) },
    });
    const prev = children.get(p.name);
    children.set(p.name, { proc, restarts: prev?.restarts ?? 0, note: "" });
    proc.exited.then((code) => {
      const entry = children.get(p.name);
      if (!entry || entry.proc !== proc) return undefined;
      entry.restarts++;
      entry.note = `exited with ${code}; restart ${entry.restarts}`;
      setTimeout(() => start(p), Math.min(30_000, 1000 * 2 ** Math.min(entry.restarts, 5)));
      return undefined;
    });
  };

  // Re-read the registry every few seconds so `pantry register` takes effect without a restart.
  let reg = readRegistry(file);
  const sync = () => {
    // A hand-broken registry keeps the last good one instead of throwing out of the timer.
    try { reg = readRegistry(file); } catch (err) { console.warn(`[pantry hub] ${file} is unreadable, keeping the last good copy: ${err}`); }
    const wanted = new Set(reg.projects.map((p) => p.name));
    for (const [name, c] of children) if (!wanted.has(name)) { c.proc?.kill(); children.delete(name); }
    for (const p of reg.projects) if (!children.has(p.name)) start(p);
  };

  // With a sync folder configured, write this machine's state every five minutes. writeState skips
  // the write unless something changed or the daily heartbeat is due.
  const share = async () => {
    if (!reg.sync) return;
    try {
      const { hubRows } = await import("./hub-home.ts");
      const { writeState } = await import("./hub-sync.ts");
      writeState(reg.sync, await hubRows(await Promise.all(reg.projects.map(status)), 30_000));
    } catch { /* a failed write is retried on the next tick */ }
  };
  setTimeout(share, 60_000);
  setInterval(share, 5 * 60_000);

  const status = async (p: HubProject) => {
    const { up, base } = await probeCached(p.port);
    return { ...p, up, url: `http://localhost:${p.port}${base}/`, note: children.get(p.name)?.note || undefined };
  };

  const server = Bun.serve({
    port: reg.hubPort,
    // Same reasoning as the project server: a hub that answers every interface publishes every
    // project's brief and claim log to the LAN. PANTRY_HOST opts in when that is wanted.
    hostname: Bun.env.PANTRY_HOST ?? "127.0.0.1",
    async fetch(req) {
      const rebound = refuseForeignHost(req);
      if (rebound) return rebound;
      const url = new URL(req.url);
      if (url.pathname === "/mcp") {
        const { handleMcpRequest } = await import("./mcp.ts");
        return handleMcpRequest(req, reg, { status, cli });
      }
      if (url.pathname === "/health") {
        const dir = url.searchParams.get("path");
        if (dir) {
          const p = projectFor(reg, dir);
          if (!p) return Response.json({ registered: false, path: dir }, { status: 404 });
          const { workCounts } = await import("./orchestrator.ts");
          const counts = await workCounts(dirname(file), p.name, p.path).catch(() => ({ ready: null, claimed: null }));
          return Response.json({ registered: true, ...(await status(p)), ...counts });
        }
        // service and pid let `pantry hub ensure` and the desktop app tell this hub from any other
        // server on the port. needsYou reads cached briefs only (no wait), so the poll stays cheap.
        const projects = await Promise.all(reg.projects.map(status));
        const { hubRows } = await import("./hub-home.ts");
        const needsYou = (await hubRows(projects, 0)).reduce((n, r) => n + (r.summary?.waiting ?? 0), 0);
        const cpu = process.cpuUsage();
        const cpuSeconds = Math.round((cpu.user + cpu.system) / 1e6);
        return Response.json({ ok: true, service: "pantry-hub", pid: process.pid, uptimeSeconds: Math.round(process.uptime()), cpuSeconds, needsYou, projects });
      }
      // The header's project switcher links here, because only the hub knows where each project
      // answers right now (its port, and whether it serves PANTRY at the root or under the prefix).
      // POST /launch?project=<name>&to=<path>: open the desktop app on that page, from something
      // that cannot follow a pantry:// link itself (the Claude pane). The hub listens on loopback
      // only, and the page must be root-relative, so this opens PANTRY and nothing else.
      if (url.pathname === "/launch" && req.method === "POST") {
        const refused = refuseNonLoopbackBrowser(req);
        if (refused) return refused;
        const name = url.searchParams.get("project") ?? undefined;
        if (name && !reg.projects.some((x) => x.name === name)) return new Response("No such project", { status: 404 });
        const { openPantry } = await import("./hub-ensure.ts");
        const r = openPantry(reg.hubPort ?? 4400, name, {}, url.searchParams.get("to") ?? undefined);
        return Response.json(r);
      }
      if (url.pathname.startsWith("/open/")) {
        let name: string;
        try { name = decodeURIComponent(url.pathname.slice("/open/".length)); } catch { return new Response("Bad project name", { status: 400 }); }
        const p = reg.projects.find((x) => x.name === name);
        if (!p) return new Response("No such project", { status: 404 });
        // ?to=<path> lands on one page of the project, such as a plan. Root-relative paths only, so
        // a link can never send the window to another host.
        const base = (await status(p)).url;
        const to = url.searchParams.get("to");
        // With no ?to=, land on PANTRY itself. A project with a preview proxy serves its own app at the
        // root and PANTRY under /__pantry, so prefer that when it answers.
        let home = base;
        if (!to) {
          const pantryHome = new URL("/__pantry/", base).toString();
          const probe = await fetch(new URL("/__pantry/pantry.css", base), { signal: AbortSignal.timeout(3000) }).catch(() => null);
          if (probe?.ok) home = pantryHome;
        }
        // Compared by resolved origin: a URL parser reads "/\\host" as "//host".
        const wanted = to?.startsWith("/") ? new URL(to, base) : null;
        const target = wanted && wanted.origin === new URL(base).origin ? wanted.toString() : home;
        return Response.redirect(target, 302);
      }
      if (url.pathname === "/report" || url.pathname === "/report.json") {
        const { buildReport, decideQueue, periodStart, reportPage } = await import("./report.ts");
        const since = periodStart(url.searchParams);
        const statuses = await Promise.all(reg.projects.map(status));
        const read = async (s: (typeof statuses)[number], path: string) => {
          try {
            const base = new URL(s.url);
            const res = await fetch(`http://127.0.0.1:${base.port}${base.pathname.replace(/\/$/, "")}${path}`, { signal: AbortSignal.timeout(10_000) });
            return res.ok ? await res.json() : null;
          } catch { return null; }
        };
        // Async, so building a report never stalls /health and /mcp while git runs for each project.
        const log = async (dir: string): Promise<string[]> => {
          try {
            const proc = Bun.spawn(["git", "-C", dir, "log", `--since=${since}`, "--no-merges", "--pretty=%s"], { stdout: "pipe", stderr: "ignore" });
            const timer = setTimeout(() => proc.kill(), 5_000);
            const [out, code] = await Promise.all([new Response(proc.stdout).text(), proc.exited]);
            clearTimeout(timer);
            return code === 0 ? out.split("\n").filter(Boolean) : [];
          } catch { return []; }
        };
        const queue = statuses.filter((s) => s.up);
        const inputs: import("./report.ts").ProjectInput[] = statuses.filter((s) => !s.up).map((s) => ({ name: s.name, path: s.path, url: s.url, brief: null, runs: null, log: [] }));
        const work = async () => {
          for (let s = queue.shift(); s; s = queue.shift()) inputs.push({ name: s.name, path: s.path, url: s.url, brief: await read(s, "/brief.json"), runs: await read(s, "/runs.json"), log: await log(s.path) });
        };
        await Promise.all([work(), work(), work()]);
        const styleBase = statuses.find((s) => s.up)?.url.replace(/\/$/, "") ?? "";
        const { buildWhere, readCodexSessions, segmentsOf, projectOfCwd } = await import("./where.ts");
        const { parseLines, claimsFile } = await import("./orchestrator.ts");
        const pantryHome = process.env.PANTRY_HOME ?? join(homedir(), ".pantry");
        const claimLines = await Promise.all(reg.projects.map(async (p) => { try { return parseLines(await readFile(claimsFile(pantryHome, p.name), "utf8")); } catch { return []; } }));
        const segs = segmentsOf(claimLines.flat());
        const sinceMs = Date.parse(since);
        const codex = readCodexSessions(join(homedir(), ".codex", "sessions"), sinceMs).filter((c) => projectOfCwd(c.cwd, reg.projects));
        const { gitFacts, latestReview, ownerFindings, reviewPrompt } = await import("./owner.ts");
        const yourSide = ownerFindings(inputs.filter((i) => i.brief), gitFacts, reg.review);
        const built = buildReport(inputs, since);
        // Date each item from its file, so the queue can say how long it has waited.
        const pathOf = new Map(inputs.map((i) => [i.name, i.path]));
        const factsOf = new Map<string, ReturnType<typeof gitFacts>>();
        for (const d of built.decide) {
          const dir = pathOf.get(d.project);
          if (!dir || !d.file) continue;
          const g = factsOf.get(dir) ?? factsOf.set(dir, gitFacts(dir)).get(dir)!;
          const t = g.fileAge(d.file);
          d.days = t === null ? null : Math.floor((Date.now() - t) / 86_400_000);
        }
        built.decide = decideQueue(built.decide);
        const report = { ...built, where: buildWhere(segs, sinceMs, codex, null), yourSide, review: latestReview(pantryHome), reviewPrompt: reg.review?.off ? "" : reviewPrompt(pantryHome) };
        if (url.pathname === "/report.json") return Response.json(report);
        return new Response(reportPage(report, styleBase, statuses.map((s) => ({ name: s.name, url: s.url, up: s.up }))), { headers: { "Content-Type": "text/html; charset=utf-8" } });
      }
      // One theme choice for the whole app: every PANTRY page reads it here and posts changes back,
      // since each project's page is its own origin and localStorage alone would keep it per page.
      if (url.pathname === "/theme-sync.js") {
        return new Response(Bun.file(join(import.meta.dir, "theme-sync.js")), { headers: { "Content-Type": "text/javascript", "Cache-Control": "no-cache" } });
      }
      if (url.pathname === "/theme.json") {
        const origin = req.headers.get("origin") ?? "";
        const cors: Record<string, string> = isLoopbackOrigin(origin) ? { "Access-Control-Allow-Origin": origin, Vary: "Origin" } : {};
        const file = join(process.env.PANTRY_HOME ?? join(homedir(), ".pantry"), "theme.json");
        if (req.method === "POST") {
          if (!cors["Access-Control-Allow-Origin"] && origin) return new Response("origin not allowed", { status: 403 });
          try {
            const body = JSON.parse(await req.text()) as { theme?: unknown; scheme?: unknown };
            const pick = (v: unknown, ok: string[]) => (typeof v === "string" && ok.includes(v) ? v : null);
            writeFileSync(file, JSON.stringify({ theme: pick(body.theme, ["sourdough", "baguette", "brioche"]), scheme: pick(body.scheme, ["light", "dark"]) }));
          } catch { return new Response("bad theme", { status: 400, headers: cors }); }
          return new Response(null, { status: 204, headers: cors });
        }
        let pref = { theme: null, scheme: null };
        try { pref = JSON.parse(readFileSync(file, "utf8")); } catch { /* no choice saved yet */ }
        return Response.json(pref, { headers: { ...cors, "Cache-Control": "no-store" } });
      }
      if (url.pathname === "/tray.json") {
        const { hubRows, trayPayload } = await import("./hub-home.ts");
        const rows = await hubRows(await Promise.all(reg.projects.map(status)), 2_000);
        const others = reg.sync ? (await import("./hub-sync.ts")).readOthers(reg.sync) : [];
        return Response.json(trayPayload(rows, others));
      }
      if (url.pathname === "/") {
        const { hubRows, hubHomePage } = await import("./hub-home.ts");
        const rows = await hubRows(await Promise.all(reg.projects.map(status)));
        const others = reg.sync ? (await import("./hub-sync.ts")).readOthers(reg.sync) : [];
        return new Response(hubHomePage(rows, Date.now(), others), { headers: { "Content-Type": "text/html; charset=utf-8" } });
      }
      return new Response("Not found", { status: 404 });
    },
  });
  // Children start only once the hub holds its port: a second hub dies on the bind above, before it
  // has spawned a server per project that all fail on ports already taken.
  sync();
  setInterval(sync, 5000);

  // A child can stay alive and stop answering. Restarting on exit never notices that, so probe them.
  const failures = new Map<string, number>();
  setInterval(async () => {
    for (const p of reg.projects) {
      const child = children.get(p.name);
      if (!child?.proc) continue;
      const { up } = await probeCached(p.port);
      if (hungAfter(failures, p.name, up)) {
        console.warn(`[pantry hub] ${p.name} stopped answering on ${p.port}; restarting it`);
        child.proc.kill(9);   // a process stuck in a busy loop never runs a SIGTERM handler
      }
    }
  }, WATCH_EVERY_MS);

  console.log(`PANTRY hub on ${server.url} serving ${reg.projects.length} project(s) from ${file}`);
  return server;
}
