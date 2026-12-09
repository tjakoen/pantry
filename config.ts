// pantry/config.ts — the HOST contract, loaded. PANTRY is a lens, not a destination (see PLAN.md
// §"Host contract"): it renders the host's content IN PLACE and never copies or moves it. This
// module reads the host project's optional `pantry.config.(ts|json)` from its cwd and resolves it
// against sane conventions, so `bunx pantry` works with zero config yet stays overridable.
//   - plansDir  the PROOF board's source (default ./plans)
//   - docsDirs  the host's OWN docs, mounted as MILL collections (default ./docs when it exists) —
//               these point AT the existing dirs; nothing is relocated
//   - surfaces  per-surface on/off toggles (default: all on)
import { isAbsolute, join, basename } from "node:path";
import { existsSync } from "node:fs";
import { resolvePreviewTarget } from "./preview.ts";
import { DEFAULT_HYGIENE, type HygieneThresholds } from "./hygiene.ts";
import { DEFAULT_CONTEXT_BUDGET } from "./context.ts";
import { resolveSessionsLog } from "./sessions.ts";

export interface PantrySurfaces {
  plans: boolean;
  docs: boolean;
  reference: boolean;
  catalog: boolean;
  standards: boolean;
  /** the decision inbox (/decisions) — agents write decision-requests, the human resolves via a
   *  generated prompt. Model-free, read-only, like every surface. Default on. */
  decisions: boolean;
  /** run evidence (/artifacts) — screenshots, audit reports, diffs a run deposits, served read-only.
   *  Model-free, like every surface. Default on. */
  artifacts: boolean;
  /** the retrospective project timeline (/timeline) — plan bars from git-derived status-transition
   *  dates, depends arrows, commit density, run-close activity, and dated audit markers. Reads git +
   *  plans/ + run reports + audit-report mtimes; no new tracking, no model. Default on. */
  timeline: boolean;
  /** the alignment brief (/brief, /brief.json, /brief.txt), and with it the home page: what is in
   *  flight, what was written outside its plan, what waits on the owner, what drifted, what is next.
   *  Off restores the older home. Model-free, read-only. Default on. */
  brief: boolean;
  /** the run ledger (/runs, /runs/<id>, /runs.json) — run reports parsed against LOOP §9, and which items each is
   *  missing. Human index + detail alongside the machine twin, all three off together when this is
   *  false. Model-free, read-only. Default on. */
  runs: boolean;
  /** the control center (/control, /sessions.json) — the plan board joined to what is moving right
   *  now. Reads a session event log the HARNESS writes; PANTRY only ever reads it.
   *
   *  **The one surface that is OFF by default**, and the exception is deliberate rather than
   *  cautious. Every other surface renders files that already live in the repo; a session row names
   *  the operator's home directory, the ids of their sessions and every file each one wrote, none of
   *  which is in the project at all. So the host opts in, and the route refuses anything that is not
   *  loopback even then. */
  control: boolean;
}

/** What a host project may put in `pantry.config.(ts|json)`. Every field is optional. */
export interface PantryConfig {
  /** shown in the nav + home lede; defaults to the project folder name */
  projectName?: string;
  /** the PROOF board's plans folder (cwd-relative or absolute); default "./plans" */
  plansDir?: string;
  /** the host's OWN docs dirs, mounted as MILL collections; default ["./docs"] when it exists.
   *  These are pointers to existing folders — PANTRY renders them in place, never copies them. */
  docsDirs?: string[];
  /** where the host's graphify pass wrote its output (the mindmap's code-graph source); default
   *  "./graphify-out". PANTRY reads `merged-graph.json` (whole-stack) or `graph.json` (single repo)
   *  from here — it never runs graphify; the host generates it (`graphify update .`). Absent → /map
   *  auto-disables, like any other missing surface. */
  graphDir?: string;
  /** where the agent writes decision-request markdown files; default "./plans/decisions" (kept UNDER
   *  plans/ so the existing PROOF tooling + `pantry doctor`'s plans-present check already cover it —
   *  no new tracked dir). PANTRY renders these read-only at /decisions; it never writes them. */
  decisionsDir?: string;
  /** the ONE channel an answer comes back on (standards/DECISIONS.md §4); default
   *  "<decisionsDir>/answers.jsonl", so it rides along with the questions it answers and adds no new
   *  tracked dir. This is the single path PANTRY writes to, and it is append-only.
   *
   *  **The extension is `.jsonl` and not `.log` on purpose.** `*.log` is in almost every .gitignore
   *  ever written, including this estate's, so the obvious name would have been silently untracked —
   *  and a per-repo answer log that git never sees gives up the entire reason for choosing per repo
   *  over per machine. It was ignored on the first write, which is the only way this was going to be
   *  found.
   *
   *  Per repo is the default because an answer belongs beside the evidence and inside the same git
   *  history as the change it unblocks. Pointing it at an absolute path outside the repo makes it per
   *  MACHINE instead, which is the trade for a session that works across repos and wants exactly one
   *  path to watch. Both are supported on purpose, and neither is a mode with its own code. */
  answersLog?: string;
  /** where the harness hook appends session events; default is OUTSIDE the repo, beside the agent
   *  memory under the harness config dir (see sessions.ts for why). Set this only to move the log,
   *  never expecting PANTRY to write it: the emitter is a hook, and this stays a read. */
  sessionsLog?: string;
  /** where runs deposit evidence — screenshots, audit reports, diffs — that PANTRY serves read-only;
   *  default ./artifacts. Absent → the /artifacts surface degrades to guidance. */
  artifactsDir?: string;
  /** where a run closes its ledger entry (LOOP.md §4a's run report); default "<artifactsDir>/runs",
   *  kept UNDER artifacts/ so it rides along with the evidence it cites and adds no new tracked dir.
   *  PANTRY parses these read-only and reports which §9 items each report is missing; it never
   *  writes one. */
  runsDir?: string;
  /** the dev preview target PANTRY proxies AT THE ROOT, so a project is served under PANTRY's own
   *  origin and can be reviewed from inside it (plans/pantry-review-layer.md P0). Origin only, and
   *  LOOPBACK only: "http://localhost:3000". Point it at a local PRODUCTION build, not a dev server
   *  — there is no websocket passthrough, by design.
   *  Absent (the default) → the proxy is OFF and PANTRY serves its own routes at the root exactly as
   *  it always has. Present → PANTRY's own routes move under /__pantry and the target owns the root,
   *  which is what lets the app's root-relative URLs keep resolving untouched. */
  previewTarget?: string;
  /** the command `pantry capture` runs to bring `previewTarget` up when nothing is answering there
   *  (plans/pantry-review-layer.md P4d): "bun run start", "npm run preview", whatever the project
   *  already uses. Absent (the default) → capture starts nothing and tells the owner what to run.
   *
   *  **This is the key the plan's cost section named as the line to watch, crossed on purpose.**
   *  The owner was asked on 2026-08-10 with that warning stated and chose it, so the honest thing is
   *  to bound it rather than pretend it is small. What bounds it: it is NEVER guessed, only ever the
   *  string a human wrote here; only `pantry capture` reads it, never `pantry serve` and never a
   *  route; the process is killed when capture ends, on every path including a failure; and a target
   *  that already answers is left alone, so capture never starts a second copy of a running project.
   *  Delete the key and capture still works against a project you started yourself, which is the
   *  retreat the cost section asks to keep open. */
  previewCommand?: string;
  /** where `previewCommand` runs; default the host repo root. A project reviewed from a sibling repo
   *  is the normal case for Tier 1 (the reviewing repo holds the tours, the reviewed one holds the
   *  app), so the command's cwd is almost never the host's. */
  previewCommandCwd?: string;
  /** the CRUMB tour folder PANTRY serves ITSELF, so a review can be walked on a project that has
   *  never heard of CRUMB (plans/pantry-review-layer.md P4, Tier 1); default "./content/tours" when
   *  that folder exists, and nothing when it does not.
   *
   *  **These are the REVIEWING repo's tours, not the reviewed project's.** That is the point rather
   *  than a limitation: the plan's argument for hosting a review outside the project is that the
   *  evidence keeps working when the project is not running, and it is also what lets a review be
   *  written for a repo nobody wants to add a dependency to. A GRAIN host that mounts CRUMB itself
   *  still wins — the review rail asks the project first and only falls back here — so turning this
   *  on never takes a project's own tours away from it. */
  toursDir?: string;
  /** turn individual surfaces off; default every surface on */
  surfaces?: Partial<PantrySurfaces>;
  /** the four loop-hygiene lines (S3a): how old uncommitted work, unpushed work, and commits with no
   *  run report behind them get before `pantry doctor` warns. Partial — anything omitted takes the
   *  estate default, and setting one to null (or any non-finite value) mutes that check in this repo
   *  and says so in its detail line, which is how a repo where a pile-up is normal opts out without
   *  learning to skim a warn. See hygiene.ts's HygieneThresholds. */
  hygiene?: Partial<Record<keyof HygieneThresholds, number | null>>;
  /** the cold-start ceiling in characters: how much a session in this repo loads before it does any
   *  work (CLAUDE.md and its imports, the agent memory index, the machine-wide front door) before
   *  `pantry doctor` warns. Omitted takes the estate default; null mutes the check and says so, which
   *  is how a repo whose front door is deliberately large opts out rather than learning to skim a
   *  warn. Same asymmetry as `hygiene`. See context.ts's DEFAULT_CONTEXT_BUDGET. */
  contextBudgetChars?: number | null;
  /** set to "canon" in the ONE repo that is the home of the cross-repo standards (the portfolio):
   *  it legitimately carries real canon-named files in `standards/`, so `pantry doctor`'s
   *  forked-standards check skips it. Every other repo references the standards by URL (LOOP.md §3),
   *  so a local canon file there IS a fork and should flag. Default: undefined (not the home). */
  standardsSource?: "canon";
  /** opt in to doctor's tier 3 checks, the owner's own layer (docs/WORKFLOW.md). Default false. */
  ownerLayer?: boolean;
}

/** A PantryConfig with every field filled and every path made absolute. */
export interface ResolvedPantryConfig {
  /** the host project root this config was loaded from (absolute). The single source of truth for
   *  "where is the repo" — doctor's kit/audit checks read from here, so no caller has to guess it
   *  from plansDir (which may be pointed off-root). */
  cwd: string;
  projectName: string;
  plansDir: string;
  docsDirs: string[];
  /** the graphify node-link JSON the mindmap consumes, or null when no graphify-out is present */
  graphPath: string | null;
  /** the graphify output folder itself (absolute), whether or not it exists. Kept alongside
   *  `graphPath` because two consumers need the DIR, not the graph: doctor reads `GRAPH_REPORT.md`
   *  out of it for the built-from commit, and the symbol lint prefers this repo's own `graph.json`
   *  over the merged estate graph when it has to say which repo a symbol should live in. */
  graphDir: string;
  /** the decision-request folder (absolute); default <plansDir>/decisions */
  decisionsDir: string;
  /** the append-only answer log (absolute); default <decisionsDir>/answers.jsonl. The one path PANTRY
   *  writes to — resolved here so no request ever names it. */
  answersLog: string;
  /** the session event log (absolute); default <configDir>/projects/<slug>/sessions.jsonl. Read
   *  only, and read from outside the repo on purpose. */
  sessionsLog: string;
  /** the artifacts folder (absolute); default <cwd>/artifacts */
  artifactsDir: string;
  /** the run-report folder (absolute); default <artifactsDir>/runs */
  runsDir: string;
  /** the validated preview-proxy origin, or null when the proxy is off (the default, and the result
   *  of a target that failed validation — a bad value degrades the surface, it never boots a relay) */
  previewTarget: string | null;
  /** the command `pantry capture` may run to bring the target up, or null when the host named none.
   *  Read by capture.ts alone — nothing in the server ever spawns it. */
  previewCommand: string | null;
  /** where that command runs (absolute); defaults to cwd. Meaningless when previewCommand is null,
   *  and still resolved, because a host that sets only the cwd has made a typo worth seeing. */
  previewCommandCwd: string;
  /** the tour folder PANTRY serves under its own prefix (absolute), or null when there is none.
   *  Resolved by existence like docsDirs, so a repo with no tours simply has no mount rather than a
   *  route that 404s on every request. */
  toursDir: string | null;
  surfaces: PantrySurfaces;
  /** every hygiene line filled: the host's value where it gave one, the estate default otherwise, and
   *  Infinity where the host muted a check. Resolved here so no check has to merge defaults itself. */
  hygiene: HygieneThresholds;
  /** the cold-start ceiling in characters: the host's number where it gave one, the estate default
   *  where it said nothing, and Infinity where the host muted the check. */
  contextBudgetChars: number;
  /** "canon" only for the standards home; undefined everywhere else. Doctor reads this. */
  standardsSource?: "canon";
  /** true only when the host opted in to doctor's tier 3 checks */
  ownerLayer?: boolean;
}

// Named for what it is rather than for what it used to be: every surface that renders the repo is
// on, and the one that renders the operator's machine is off until the host says otherwise.
const SURFACE_DEFAULTS: PantrySurfaces = { plans: true, docs: true, reference: true, catalog: true, standards: true, decisions: true, artifacts: true, timeline: true, runs: true, brief: true, control: false };

const abs = (cwd: string, p: string) => (isAbsolute(p) ? p : join(cwd, p));

/** Read the host's pantry.config.(ts|json) from `cwd`, or return {} when there is none. */
async function readConfig(cwd: string): Promise<PantryConfig> {
  for (const name of ["pantry.config.ts", "pantry.config.js"]) {
    const file = join(cwd, name);
    if (existsSync(file)) {
      const mod = await import(file);
      return validateConfig(mod.default ?? mod.config ?? {}, file);
    }
  }
  const jsonFile = join(cwd, "pantry.config.json");
  if (existsSync(jsonFile)) {
    let parsed: unknown;
    try { parsed = JSON.parse(await Bun.file(jsonFile).text()); } catch (e) {
      throw new Error(`pantry.config.json is not valid JSON: ${jsonFile}: ${e instanceof Error ? e.message : String(e)}`, { cause: e });
    }
    return validateConfig(parsed, jsonFile);
  }
  return {};
}

const STRING_KEYS = ["projectName", "plansDir", "graphDir", "decisionsDir", "answersLog", "sessionsLog", "artifactsDir", "runsDir", "previewTarget", "previewCommand", "previewCommandCwd", "toursDir", "standardsSource"] as const;

/** A host config is data a person typed, and it used to be cast straight to PantryConfig, so a wrong
 *  type failed deep inside isAbsolute or .map with no hint of which file or key. Check the shapes the
 *  loader relies on and name the file and the key when one is wrong. */
function validateConfig(raw: unknown, file: string): PantryConfig {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) throw new Error(`${file}: the config must be an object`);
  const c = raw as Record<string, unknown>;
  for (const k of STRING_KEYS) {
    if (k in c && c[k] !== undefined && typeof c[k] !== "string") throw new Error(`${file}: "${k}" must be a string, got ${typeof c[k]}`);
  }
  if ("docsDirs" in c && !(Array.isArray(c.docsDirs) && c.docsDirs.every((d) => typeof d === "string"))) {
    throw new Error(`${file}: "docsDirs" must be an array of strings`);
  }
  if ("surfaces" in c && (typeof c.surfaces !== "object" || c.surfaces === null || Array.isArray(c.surfaces))) {
    throw new Error(`${file}: "surfaces" must be an object of booleans`);
  }
  return c as PantryConfig;
}

/** Load + resolve the host config. `cwd` is the host project root (default process.cwd()). */
export async function loadPantryConfig(cwd: string = process.cwd()): Promise<ResolvedPantryConfig> {
  const raw = await readConfig(cwd);

  const plansDir = abs(cwd, raw.plansDir ?? "plans");
  const artifactsDir = abs(cwd, raw.artifactsDir ?? "artifacts");
  const graphDir = abs(cwd, raw.graphDir ?? "graphify-out");

  // docsDirs: explicit list wins; otherwise auto-mount ./docs only when it actually exists.
  const docsDirs = (raw.docsDirs ?? ["docs"])
    .map((d) => abs(cwd, d))
    .filter((d) => existsSync(d));

  // A configured-but-rejected target says why and stays off. Silence here would look identical to
  // "no target configured", which is the one thing an owner debugging a blank root must be able to
  // tell apart.
  const preview = resolvePreviewTarget(raw.previewTarget);
  if (preview.problem) console.warn(`[pantry] preview proxy off: ${preview.problem}`);

  const decisionsDir = raw.decisionsDir ? abs(cwd, raw.decisionsDir) : join(plansDir, "decisions");

  // An explicit toursDir is honoured whether or not it exists, but a missing one is said out loud.
  // The mount costs the reviewed project a stylesheet, a client and a no-store on every page, and a
  // folder that will only ever answer an empty list is not worth any of that silently.
  const toursDir = raw.toursDir
    ? abs(cwd, raw.toursDir)
    : (existsSync(join(cwd, "content", "tours")) ? join(cwd, "content", "tours") : null);
  if (raw.toursDir && !existsSync(toursDir!)) {
    console.warn(`[pantry] toursDir ${toursDir} does not exist — the tour mount will serve an empty manifest, and pages will still carry the tour client`);
  }

  return {
    cwd,
    projectName: raw.projectName ?? basename(cwd) ?? "project",
    plansDir,
    docsDirs,
    graphPath: resolveGraphPath(graphDir),
    graphDir,
    // default under plansDir (not cwd) so it rides along with the board's own folder
    decisionsDir,
    // default beside the decision requests, for the same reason: the answer belongs with the question
    answersLog: raw.answersLog ? abs(cwd, raw.answersLog) : join(decisionsDir, "answers.jsonl"),
    sessionsLog: resolveSessionsLog(cwd, raw.sessionsLog),
    artifactsDir,
    // default under artifactsDir (not cwd) so the ledger rides along with the evidence it cites
    runsDir: raw.runsDir ? abs(cwd, raw.runsDir) : join(artifactsDir, "runs"),
    previewTarget: preview.origin,
    // An empty or whitespace-only string is the same as not naming a command, and it has to be
    // folded to null HERE rather than checked at the call site: `if (config.previewCommand)` is the
    // natural test and "  " passes it, which would hand a shell a command that is nothing at all.
    previewCommand: raw.previewCommand?.trim() ? raw.previewCommand.trim() : null,
    previewCommandCwd: raw.previewCommandCwd ? abs(cwd, raw.previewCommandCwd) : cwd,
    // An EXPLICIT toursDir is honoured whether or not it exists yet, because a host that named one
    // has said what it means; the DEFAULT is existence-gated, because auto-mounting a folder nobody
    // asked for is only defensible while the folder is really there. A missing explicit one warns
    // above rather than being silently equivalent to having none.
    toursDir,
    surfaces: { ...SURFACE_DEFAULTS, ...raw.surfaces },
    hygiene: resolveHygiene(raw.hygiene),
    // Same asymmetry as resolveHygiene, and for the same reason: an absent key has not opted out, a
    // key that is present and unusable has.
    contextBudgetChars: !("contextBudgetChars" in raw)
      ? DEFAULT_CONTEXT_BUDGET
      : typeof raw.contextBudgetChars === "number" && Number.isFinite(raw.contextBudgetChars) && raw.contextBudgetChars > 0
        ? raw.contextBudgetChars
        : Infinity,
    standardsSource: raw.standardsSource,
    ownerLayer: raw.ownerLayer === true,
  };
}

/**
 * Fill the hygiene lines: the host's number where it gave a usable one, the estate default where it
 * said nothing, and muted where it said something unusable.
 *
 * The asymmetry is on purpose. An ABSENT key takes the default, because a host that never mentioned
 * a check has not opted out of it. A key that is present and not a positive finite number mutes that
 * check instead of falling back, because the host did say something, and silently substituting a
 * default for `null` or `"soon"` would leave a repo warned on a line its config appears to have
 * turned off. A muted check says so in its own detail line, so nothing goes quiet without a reason
 * on screen.
 */
function resolveHygiene(raw: PantryConfig["hygiene"]): HygieneThresholds {
  const out = { ...DEFAULT_HYGIENE };
  if (!raw) return out;
  for (const key of Object.keys(DEFAULT_HYGIENE) as (keyof HygieneThresholds)[]) {
    if (!(key in raw)) continue;
    const v = raw[key];
    out[key] = typeof v === "number" && Number.isFinite(v) && v > 0 ? v : Infinity;
  }
  return out;
}

// The mindmap reads the host's graphify pass. Prefer the whole-stack `merged-graph.json` (produced by
// `graphify merge-graphs`) over a single repo's `graph.json`; null when neither exists so /map
// auto-disables (same posture as an unresolved doc/standards package — a surface never crashes).
function resolveGraphPath(graphDir: string): string | null {
  for (const name of ["merged-graph.json", "graph.json"]) {
    const file = join(graphDir, name);
    if (existsSync(file)) return file;
  }
  return null;
}
