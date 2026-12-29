// pantry/doctor.ts — piece 11a: the control center's mechanical tier. The cross-repo loop
// (portfolio standards/LOOP.md §2) runs a WORK-TRIGGERED heartbeat: every push and every session
// start SHOWS what's due, so skipping a chore becomes visible instead of silent. `pantry doctor` is
// PANTRY's end of that — one CI-able command that surfaces kit compliance + staleness. It runs NO
// model (the load-bearing PANTRY constraint): every check below is a file stat, a symlink read, or an
// age comparison. It SURFACES, it never fixes — fixing is the cognitive tier's job (a working session
// picks up what doctor flagged), per LOOP.md §2.
//
// Two severities carry weight, borrowing PROOF's error/warn split:
//   - error  the kit is BROKEN → the report is not ok → CI exits nonzero.
//   - warn   something is DUE (an overdue audit, a missing e2e suite) → surfaced, but exit 0. Acting
//            on a warn is the cognitive tier, not a gate. This is exactly LOOP.md's "show what's due,
//            don't run a robot at night."
//   - info   an optional piece is simply absent (no graphify-out, no AUDIT runbook) → never fails.
import { lstat, readlink, stat, readdir } from "node:fs/promises";
import { existsSync } from "node:fs";
import { join, basename, resolve, dirname, relative } from "node:path";
import { homedir } from "node:os";
import { parseFrontmatter } from "@tjakoen/mill/core/frontmatter.ts";
import { loadDesign, checkAlignment } from "./design.ts";
import { loadPantryConfig, type ResolvedPantryConfig } from "./config.ts";
import { checkPantryDrift, checkPantrySymbolDrift, usesMergedGraph } from "./drift.ts";
import { checkPantryDeps, PIN_MAX_DAYS, standardsPinAge } from "./deps.ts";
import { listSkills } from "./skills.ts";
import { checkHookDrift } from "./hooks.ts";
import { buildRunsPayload, type RunsPayload } from "./runs.ts";
import { answers, readAnswerLog, unacked } from "./answers.ts";
import { MAX_LOG_BYTES, readSessionLog, summarizeSessions } from "./sessions.ts";
import { affectedBy, loadGraph, unreconciledFiles } from "./graph.ts";
import { commitsSince, daysBetween, isSet, plural, readHygieneState, type HygieneThresholds } from "./hygiene.ts";
import { readContext } from "./context.ts";
import type { GitRunner } from "./timeline.ts";
import { applyTiers, hubCheck, tierOneChecks, type DoctorTier } from "./tiers.ts";

export type DoctorSeverity = "error" | "warn" | "info";

export interface DoctorCheck {
  id: string;
  /** the level this check reports at when it is not ok; info checks never fail CI */
  severity: DoctorSeverity;
  ok: boolean;
  label: string;
  detail: string;
  /** 1 the contract, 2 the loop, 3 the owner's layer (tiers.ts, docs/WORKFLOW.md) */
  tier?: DoctorTier;
  /** a tier 3 check in a host that has not opted in: kept in the payload, never printed or failed */
  silenced?: boolean;
}

export interface DoctorReport {
  /** true when no error-severity check is failing (warns and infos never flip this) */
  ok: boolean;
  checks: DoctorCheck[];
}

export interface DoctorOptions {
  /** the home directory the MCP-registration check reads (tests); default os.homedir() */
  home?: string;
  /** the hub registry the hub check reads (tests); default ~/.pantry/projects.json */
  registryFile?: string;
  /** override the host config's ownerLayer (tests); default config.ownerLayer */
  ownerLayer?: boolean;
  /** the host project root; default process.cwd() */
  cwd?: string;
  /** injected for deterministic age math (tests); default new Date() */
  now?: Date;
  /** an audit report older than this reads as overdue (warn); default 30 */
  auditMaxAgeDays?: number;
  /** graphify-out older than this reads as stale (warn); default 30 */
  graphMaxAgeDays?: number;
  /**
   * Activity-due thresholds for the audit-freshness check: how much churn since the last DATED audit
   * report reads as "look again" even when the calendar age is still inside `auditMaxAgeDays`. The
   * whole point is that ACTIVITY creates drift, not time — sixty commits landing in a week make the
   * picture stale faster than sixty commits landing over six months, and a pure age check cannot tell
   * the two apart. The two defaults below are NOT measured; they are the owner's own illustration of
   * "a lot has happened" ("sixty commits and four closed plans have landed since anyone last looked at
   * this repo as a whole") turned into a number doctor can act on consistently instead of asking a
   * session to eyeball "a lot". Treat them as a first guess to retune once a repo's real audit cadence
   * is observed, not as a measured law — the same posture `auditMaxAgeDays` already takes.
   */
  auditActivityCommits?: number;
  /** see `auditActivityCommits`; default 4, the owner's own "four closed plans" */
  auditActivityPlansClosed?: number;
  /** inject a resolved config (tests); default loadPantryConfig(cwd) */
  config?: ResolvedPantryConfig;
  /** fold the doc-drift lint in as a check; default true (set false when packages aren't resolvable) */
  runDrift?: boolean;
  /** fold the layer-pin drift surface in as a warn check; default true (set false in hermetic unit
   *  tests so doctor never reaches for sibling checkouts outside the temp host) */
  runDeps?: boolean;
  /** the dir holding the sibling layer checkouts; default the parent of cwd (the monorepo root) */
  layersRoot?: string;
  /** fold the mounted-skills freshness check in; default true (set false in hermetic unit tests so
   *  doctor never reaches for the portfolio package) */
  runSkills?: boolean;
  /** inject the canon standards dir the skills check compares against (tests); default resolved */
  canonDir?: string | null;
  /** fold the doc-symbol lint in as an info check; default true (set false when no graph is wanted) */
  runSymbols?: boolean;
  /** inject the git reader the graph-freshness check uses (tests); default spawns real git */
  gitRunner?: GitRunner;
  /** override the host's loop-hygiene lines (tests, and a one-off run); anything omitted falls back
   *  to the resolved config, which falls back to the estate default. See hygiene.ts. */
  hygiene?: Partial<HygieneThresholds>;
  /** fold the cold-start context measurement in as a warn check; default true (set false in hermetic
   *  unit tests that do not want doctor reading the real harness config dir) */
  runContext?: boolean;
  /** the harness config dir the context check reads (tests); default ~/.claude */
  harnessConfigDir?: string;
  /** override the host's cold-start ceiling (tests, and a one-off run); falls back to the resolved
   *  config, which falls back to the estate default. See context.ts. */
  contextBudgetChars?: number;
  /** fold the worktree-isolation check in; default true (set false in hermetic unit tests that do
   *  not want doctor reading the real harness config dir) */
  runWorktrees?: boolean;
  /** how recently a session transcript must have been touched to count as live; default 30.
   *  NOT measured. The harness records no "session ended" event a checker can read, so liveness has
   *  to be inferred from the transcript's mtime, and the window is the one number that inference
   *  needs. Thirty minutes is chosen to be longer than a session spends thinking and shorter than a
   *  lunch break. Retune it against a real cadence rather than treating it as a law, the same
   *  posture `auditActivityCommits` takes. */
  sessionIdleMinutes?: number;
}

// The canonical cross-repo standards. A REAL file of one of these names in a host's standards/ dir
// means the repo forked what it should reference by URL (LOOP.md §3). A symlink (e.g. AGENTS.md) is
// not a fork; only real files count.
//
// This set has to hold EVERY standard the canon repo publishes, because a name missing from it is a
// fork this check waves through in silence. The 2026-08-17 audit found it eight names long against
// a canon of fifteen, so seven standards had never been checkable. Add the name here in the same
// commit that adds the standard, and see the fork test in doctor.test.ts, which now drives a name
// from the back half of this list for exactly that reason.
const CANON_STANDARDS = new Set([
  "AI-DEVELOPMENT.md",
  "AI-REPO-STANDARD.md",
  "AUDIT-STANDARD.md",
  "CONFORMANCE.md",
  "DECISIONS.md",
  "GRAPH.md",
  "KICKSTART.md",
  "TOUR-STANDARD.md",
  "TREE.md",
  "SESSION-LOOP.md",
  "LOOP.md",
  "VOICE.md",
  "NOTE-STANDARD.md",
  "FIGURES.md",
  "README-STANDARD.md",
]);

// `graphify` writes a Graph Freshness block into GRAPH_REPORT.md carrying the commit the extraction
// ran against:  "- Built from commit: `18017a67`". Read that instead of stat-ing the file. Null when
// there is no report or the block is absent — the caller falls back to the age check.
const BUILT_FROM = /Built from commit:\s*`?([0-9a-f]{7,40})`?/i;
async function graphBuiltFromCommit(graphDir: string): Promise<string | null> {
  const report = join(graphDir, "GRAPH_REPORT.md");
  if (!existsSync(report)) return null;
  try {
    return BUILT_FROM.exec(await Bun.file(report).text())?.[1] ?? null;
  } catch {
    return null; // unreadable report — degrade to the age check, never throw
  }
}

// Same degrade-never-throw contract as timeline's runner: null when git is absent, cwd is not a repo,
// or the repo has no commits yet.
const defaultGitRunner: GitRunner = async (args, cwd) => {
  try {
    const proc = Bun.spawn(["git", ...args], { cwd, stdout: "pipe", stderr: "ignore" });
    const out = await new Response(proc.stdout).text();
    return (await proc.exited) === 0 ? out : null;
  } catch {
    return null;
  }
};

async function gitHead(cwd: string, git: GitRunner): Promise<string | null> {
  const out = await git(["rev-parse", "HEAD"], cwd);
  const head = out?.trim();
  return head && /^[0-9a-f]{7,40}$/i.test(head) ? head : null;
}

// Prose, pictures and lockfiles do not move a symbol. GRAPH.md §4 is explicit that the per-edit
// refresh re-extracts CODE, so a run of doc commits legitimately leaves the graph current and warning
// about it would be crying wolf. Found the honest way: the first live run of the commit check flagged
// the portfolio, whose only churn since the graph was built was one markdown file. Append-only logs
// (.jsonl, the answer log first among them) join the list: graphify never extracts them, so a commit
// that records an answer used to leave a warning no `graphify update` could clear.
const NON_INVALIDATING = /\.(md|mdx|txt|jsonl|png|jpe?g|gif|svg|webp|ico|lock)$|(^|\/)(bun\.lock|package-lock\.json|yarn\.lock)$/i;

// `GRAPH_REPORT.md` describes `graph.json` — the extraction `graphify update` ran. It says nothing
// about `merged-graph.json`, which `pantry graph merge` produces from the SIBLINGS' graphs and which
// `resolveGraphPath` then PREFERS. So a repo can hold a report that is honestly current, a merged graph
// that is stale, and a freshness check reading the first while every consumer reads the second. That is
// the same lie the mtime check was telling, one artifact over, and it was live in the portfolio within
// minutes of the merge command existing: the edit hook re-extracted `graph.json` at 16:13 and the
// merged graph from 16:10 went on being served.
//
// Cheap, honest signal: a merge built BEFORE the extraction it should have included is stale. Only
// meaningful when the merged graph is the one being consumed; false otherwise.
async function mergedGraphIsStale(config: ResolvedPantryConfig): Promise<boolean> {
  if (!config.graphPath?.endsWith("merged-graph.json")) return false;
  try {
    const [merged, own] = await Promise.all([stat(config.graphPath), stat(join(config.graphDir, "graph.json"))]);
    return merged.mtime < own.mtime;
  } catch {
    return false; // no own graph to compare against, or an unreadable pair — nothing to claim
  }
}

/** What moved between the commit the graph was built from and HEAD, as far as the graph is concerned.
 *
 *  Three questions in order, each cheaper than the one after it. Did git answer at all (an unreachable
 *  commit after a history rewrite is a "do not guess"). Did any file the graph extracts from change.
 *  And, for the ones that did, has graphify already reconciled the graph against them.
 *
 *  That third question is the fix for the 2026-08-19 bug and the reason this is not a boolean. A code
 *  file changing is not the same event as the graph going stale: graphify re-extracts, compares
 *  topology, and leaves its outputs alone when nothing moved, which leaves the recorded built-from
 *  commit behind HEAD on a graph that is current. `unreconciledFiles` reads graphify's own manifest to
 *  tell the two apart, and fails closed when it cannot (see the long note above it in graph.ts). */
type GraphMovement =
  /** git could not answer, so nothing is claimed */
  | { kind: "unknown" }
  /** nothing the graph extracts from changed; prose and pictures moved, at most */
  | { kind: "none" }
  /** code changed, and graphify has already hashed every changed file into the current graph */
  | { kind: "reconciled"; files: string[] }
  /** code changed and at least one file is not vouched for; the graph may or may not be stale, and
   *  "may" is a warn here, because an unverifiable graph has never been allowed to read as a pass */
  | { kind: "unreconciled"; files: string[] };

async function graphMovementSince(from: string, cwd: string, graphDir: string, git: GitRunner): Promise<GraphMovement> {
  const out = await git(["diff", "--name-only", `${from}..HEAD`], cwd);
  if (out === null) return { kind: "unknown" };
  const changed = out.split("\n").map((l) => l.trim()).filter(Boolean).filter((f) => !NON_INVALIDATING.test(f));
  if (changed.length === 0) return { kind: "none" };

  const verdict = await unreconciledFiles(graphDir, cwd, changed);
  // No manifest is not "nothing moved". It is the same "cannot confirm" the unreachable-commit branch
  // gets, so it takes the same warn, with every changed file named as unvouched-for.
  if (verdict.kind === "no-manifest") return { kind: "unreconciled", files: changed };
  return verdict.unreconciled.length === 0
    ? { kind: "reconciled", files: changed }
    : { kind: "unreconciled", files: verdict.unreconciled };
}

/** At most `limit` names, with the remainder counted rather than printed. A warn that lists forty files
 *  is a warn nobody finishes reading. */
function nameSome(files: string[], limit = 3): string {
  const shown = files.slice(0, limit).join(", ");
  return files.length > limit ? `${shown} +${files.length - limit} more` : shown;
}

// Newest audit REPORT (not the AUDIT.md runbook) across the few dirs a report is likely to land in.
// Cheap by design: one shallow readdir per candidate dir, no full-tree walk (doctor must stay fast
// enough to run at every session start). A file counts when its name contains "audit" and ends .md.
async function newestAuditReport(cwd: string): Promise<{ path: string; mtime: Date } | null> {
  const dirs = [cwd, join(cwd, "artifacts"), join(cwd, "reports"), join(cwd, "docs")];
  let best: { path: string; mtime: Date } | null = null;
  for (const dir of dirs) {
    let entries: string[];
    try {
      entries = await readdir(dir);
    } catch {
      continue; // dir absent → skip
    }
    for (const name of entries) {
      if (name === "AUDIT.md") continue; // the runbook, not a report
      if (!name.toLowerCase().includes("audit") || !name.endsWith(".md")) continue;
      const p = join(dir, name);
      let st;
      try {
        st = await stat(p);
      } catch {
        continue;
      }
      if (!st.isFile()) continue;
      if (!best || st.mtime > best.mtime) best = { path: p, mtime: st.mtime };
    }
  }
  return best;
}

/** How much moved since a dated audit report — the activity half of `audit-freshness`. One bounded git
 *  call (`log --since <report mtime> --name-only`), the same "cheap enough for every session start"
 *  posture every other check in this file follows; never a full-history walk.
 *
 *  `plansClosed` is a PROXY, not an exact count: a plan file counts when it (a) was touched by a commit
 *  since the audit and (b) currently reads `status: done`. That slightly over-counts a plan that was
 *  ALREADY done and got a trivial edit afterwards (a typo fix, say) — timeline.ts's per-file history
 *  walk (`deriveFileHistory`) would get the transition date exactly right, but doing that here would add
 *  a git call per plan file to every doctor run, which is the full-tree-walk cost this module refuses to
 *  pay (see the module header). Cheap and approximate, on purpose, and said so in the check's detail.
 *
 *  Returns null when git can't answer (not a repo, git absent, spawn failure) — the caller reads an
 *  unmeasurable signal as "not due", never as a guess dressed up as a number. */
async function auditActivitySince(
  cwd: string,
  since: Date,
  git: GitRunner,
  plansDir: string,
): Promise<{ commits: number; filesTouched: number; plansClosed: number } | null> {
  const out = await git(["log", "--since", since.toISOString(), "--name-only", "--format=%H"], cwd);
  if (out === null) return null;

  // `--name-only --format=%H` interleaves bare commit-hash lines with the files each commit touched, no
  // other delimiter. A line that is exactly 40 hex chars is read as a commit boundary; everything else
  // in between is a touched path. (The same class of judgment call `gitHead`'s hash regex makes above.)
  const lines = out.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  let commits = 0;
  const files = new Set<string>();
  for (const line of lines) {
    if (/^[0-9a-f]{40}$/i.test(line)) commits++;
    else files.add(line);
  }

  // Only touched paths under the plans dir, normalised to forward slashes so this reads the same on
  // every platform git log can run on.
  const plansRel = relative(cwd, plansDir).replace(/\\/g, "/");
  const plansPrefix = plansRel === "" ? "" : `${plansRel}/`;
  let plansClosed = 0;
  for (const f of files) {
    const norm = f.replace(/\\/g, "/");
    if (plansPrefix && !norm.startsWith(plansPrefix)) continue;
    if (!norm.endsWith(".md")) continue;
    try {
      const { data } = parseFrontmatter(await Bun.file(join(cwd, f)).text());
      if (typeof data.status === "string" && data.status.trim().toLowerCase() === "done") plansClosed++;
    } catch {
      continue; // deleted since, unreadable, or malformed — a plan we can't verify doesn't count
    }
  }
  return { commits, filesTouched: files.size, plansClosed };
}

// Run reports written since a dated audit report — read from the SAME payload the run-ledger evidence
// check below builds (hoisted to the top of runDoctor), so the two checks never disagree about what
// counts as a run report. Undated reports are skipped, not guessed into either bucket: LOOP.md §9 wants
// a date on every report, and a report missing one is already flagged by that other check.
function runsWrittenSince(runsPayload: RunsPayload, since: Date): number {
  if (!runsPayload.available) return 0;
  const sinceDay = since.toISOString().slice(0, 10);
  return runsPayload.runs.filter((r) => !!r.date && r.date > sinceDay).length;
}

// Any e2e suite present? A repo with none can't run the mechanical tier's full gate (LOOP.md §2).
// Checked cheaply: an `e2e/` dir, or a `*.e2e.*` file at the root or in test(s)/.
/**
 * How many sessions are currently live in this project.
 *
 * The harness names a project's directory after its path with every non-alphanumeric character
 * replaced by a dash (the same rule context.ts documents), and writes one transcript per session
 * inside it. There is no "session ended" record to read, so a session counts as live when its
 * transcript was written to inside `idleMinutes`. That is an inference and the option's doc says so.
 *
 * A missing directory is zero rather than an error: a repo nobody has opened a session in yet is a
 * state, not a fault.
 */
async function liveSessionCount(cwd: string, configDir: string, now: Date, idleMinutes: number): Promise<number> {
  const dir = join(configDir, "projects", resolve(cwd).replace(/[^a-zA-Z0-9]/g, "-"));
  let entries: string[];
  try {
    entries = await readdir(dir);
  } catch {
    return 0;
  }
  const floor = now.getTime() - idleMinutes * 60_000;
  let live = 0;
  for (const name of entries) {
    if (!name.endsWith(".jsonl")) continue;
    try {
      if ((await stat(join(dir, name))).mtimeMs >= floor) live++;
    } catch {
      // a transcript that vanished between readdir and stat is one that is not live
    }
  }
  return live;
}

async function hasE2eSuite(cwd: string): Promise<boolean> {
  if (existsSync(join(cwd, "e2e"))) return true;
  for (const dir of [cwd, join(cwd, "test"), join(cwd, "tests")]) {
    let entries: string[];
    try {
      entries = await readdir(dir);
    } catch {
      continue;
    }
    if (entries.some((n) => /\.e2e\.[tj]s$/.test(n))) return true;
  }
  return false;
}

/** What every check reads: the options, resolved once, so no check re-derives a default. */
interface CheckContext {
  opts: DoctorOptions;
  cwd: string;
  now: Date;
  config: ResolvedPantryConfig;
  git: GitRunner;
  runsPayload: RunsPayload;
  auditMaxAgeDays: number;
  graphMaxAgeDays: number;
  auditActivityCommits: number;
  auditActivityPlansClosed: number;
  runDrift: boolean;
  runDeps: boolean;
  runSkills: boolean;
  runSymbols: boolean;
  runContext: boolean;
}

async function checkContext(opts: DoctorOptions): Promise<CheckContext> {
  const cwd = opts.cwd ?? process.cwd();
  const now = opts.now ?? new Date();
  const auditMaxAgeDays = opts.auditMaxAgeDays ?? 30;
  const graphMaxAgeDays = opts.graphMaxAgeDays ?? 30;
  const auditActivityCommits = opts.auditActivityCommits ?? 60;
  const auditActivityPlansClosed = opts.auditActivityPlansClosed ?? 4;
  const config = opts.config ?? (await loadPantryConfig(cwd));
  const runDrift = opts.runDrift ?? true;
  const runDeps = opts.runDeps ?? true;
  const runSkills = opts.runSkills ?? true;
  const runSymbols = opts.runSymbols ?? true;
  const runContext = opts.runContext ?? true;
  const git = opts.gitRunner ?? defaultGitRunner;

  // Built once, up front, and read by two checks below (audit-freshness's activity signal, and the
  // run-ledger evidence check further down) — a run report is either "written since the audit" or it
  // isn't, and both consumers should read the same list rather than each re-parsing the runs dir.
  const runsPayload = await buildRunsPayload(config, now.toISOString());

  return {
    opts, cwd, now, config, git, runsPayload,
    auditMaxAgeDays, graphMaxAgeDays, auditActivityCommits, auditActivityPlansClosed,
    runDrift, runDeps, runSkills, runSymbols, runContext,
  };
}

function checkClaudeMd(ctx: CheckContext): DoctorCheck[] {
  const { cwd } = ctx;
  const checks: DoctorCheck[] = [];

  // ── Kit compliance ────────────────────────────────────────────────────────
  const claudeMd = existsSync(join(cwd, "CLAUDE.md"));
  checks.push({
    id: "claude-md",
    severity: "error",
    ok: claudeMd,
    label: "CLAUDE.md present",
    detail: claudeMd ? "found" : "missing — the cold-start front door (LOOP.md §3)",
  });
  return checks;
}

async function checkContextBudget(ctx: CheckContext): Promise<DoctorCheck[]> {
  const { cwd, opts, config, runContext } = ctx;
  const checks: DoctorCheck[] = [];

  // What a session pays before it does any work. This is a WARN and never an error: a heavy front
  // door is due work, not a broken kit, and the one thing that would guarantee it gets muted is
  // failing CI over it. The detail always names the total and the largest single file, because "you
  // are over budget" is not actionable and "the memory index is 15,221 of it" is.
  //
  // THE BUDGET COVERS THE TWO SOURCES A REPO CAN ACT ON, the repo's own front door and the agent
  // memory index. The machine front door is the third source and it is a constant on every repo on
  // the box: budgeting it meant a repo with a trim front door and a tidy index still read as over,
  // because 10,272 characters of ~/.claude arrived before the repo did anything. It is measured and
  // named in the detail, never counted, so the number in the warning is one a session can move.
  if (runContext) {
    const budget = opts.contextBudgetChars ?? config.contextBudgetChars;
    if (!Number.isFinite(budget)) {
      checks.push({ id: "context-budget", severity: "info", ok: true, label: "Claude Code context", detail: "muted by this repo's pantry.config (contextBudgetChars)" });
    } else {
      try {
        const reading = await readContext(cwd, { configDir: opts.harnessConfigDir });
        if (reading.empty) {
          checks.push({ id: "context-budget", severity: "info", ok: true, label: "Claude Code context", detail: `No Claude Code context files found under ${reading.configDir}; Codex context is not measured` });
        } else {
          const counted = reading.entries.filter((entry) => entry.source !== "machine");
          const machine = reading.entries.filter((entry) => entry.source === "machine");
          const countedChars = counted.reduce((sum, entry) => sum + entry.chars, 0);
          const machineChars = machine.reduce((sum, entry) => sum + entry.chars, 0);
          const machineNote = machineChars
            ? `; the machine front door adds ${machineChars.toLocaleString("en-US")} and is not counted, because no repo can move it`
            : "";

          if (!counted.length) {
            checks.push({
              id: "context-budget",
              severity: "info",
              ok: true,
              label: "Claude Code context",
              detail: `No repo front door or memory index to measure under ${reading.configDir}${machineNote}`,
            });
          } else {
            const biggest = counted[0];
            const share = `${basename(biggest.label)} is ${biggest.chars.toLocaleString("en-US")} of it`;
            const size = `${countedChars.toLocaleString("en-US")} chars over ${plural(counted.length, "file")} this repo pays (its front door and the memory index)`;
            const over = countedChars > budget;
            checks.push({
              id: "context-budget",
              severity: "warn",
              ok: !over,
              label: "Claude Code context",
              detail: over
                ? `${size}, over the ${budget.toLocaleString("en-US")} budget — ${share}${machineNote}`
                : `${size}, inside the ${budget.toLocaleString("en-US")} budget — ${share}${machineNote}`,
            });
          }
        }
      } catch (err) {
        checks.push({ id: "context-budget", severity: "info", ok: true, label: "Claude Code context", detail: `context check skipped: ${err instanceof Error ? err.message : String(err)}` });
      }
    }
  }
  return checks;
}

async function checkWorktreeIsolation(ctx: CheckContext): Promise<DoctorCheck[]> {
  const { cwd, opts, now, git } = ctx;
  const checks: DoctorCheck[] = [];

  // Worktree isolation, which LOOP states as one branch, one worktree, one run and which nothing
  // measured until now (gap 1 of the portfolio's plans/loop-practice-gaps.md). The unit is per
  // SESSION, matching the unit work is attributed to, so the comparison is live sessions against
  // worktrees rather than anything about branches.
  //
  // WARN, never error. Two sessions in one tree is a collision waiting to happen, not a broken kit,
  // and a check that failed CI over how someone opened their editor would be muted within the week
  // (LOOP section 7). The detail names both numbers because "you are sharing a tree" is not
  // actionable and "2 live sessions, 1 worktree" says exactly what to open.
  if (opts.runWorktrees !== false) {
    const listed = await git(["worktree", "list", "--porcelain"], cwd);
    if (listed === null) {
      checks.push({
        id: "worktree-isolation",
        severity: "info",
        ok: true,
        label: "worktree isolation",
        detail: "not a checkout git could answer for, so there is nothing to compare sessions against",
      });
    } else {
      const worktrees = listed.split("\n").filter((l) => l.startsWith("worktree ")).length;
      const configDir = opts.harnessConfigDir ?? join(homedir(), ".claude");
      const live = await liveSessionCount(cwd, configDir, now, opts.sessionIdleMinutes ?? 30);
      const shared = live > worktrees;
      checks.push({
        id: "worktree-isolation",
        severity: "warn",
        ok: !shared,
        label: "worktree isolation",
        detail: shared
          ? `${plural(live, "live session")} against ${plural(worktrees, "worktree")} — open one per session before editing, or the next diff is two sessions deep`
          : `${plural(live, "live session")} against ${plural(worktrees, "worktree")}`,
      });
    }
  }
  return checks;
}

async function checkAgentsSymlink(ctx: CheckContext): Promise<DoctorCheck[]> {
  const { cwd } = ctx;
  const checks: DoctorCheck[] = [];

  // AGENTS.md must be a SYMLINK to CLAUDE.md — a real copy drifts.
  const agentsPath = join(cwd, "AGENTS.md");
  let agentsOk = false;
  let agentsDetail: string;
  let agentsLstat;
  try {
    agentsLstat = await lstat(agentsPath);
  } catch {
    agentsLstat = null;
  }
  if (!agentsLstat) {
    agentsDetail = "missing — add AGENTS.md as a symlink to CLAUDE.md";
  } else if (!agentsLstat.isSymbolicLink()) {
    agentsDetail = "is a real file, not a symlink to CLAUDE.md (a copy drifts)";
  } else {
    let target: string | null;
    try {
      target = await readlink(agentsPath);
    } catch {
      target = null; // TOCTOU: the link vanished between lstat and readlink → degrade, don't crash
    }
    // Resolve the target against the link's own dir and require it to be THIS repo's CLAUDE.md — a
    // right-basename link that points at some other repo's CLAUDE.md is not the symlink we want.
    if (target !== null && resolve(dirname(agentsPath), target) === join(cwd, "CLAUDE.md")) {
      agentsOk = true;
      agentsDetail = "symlink to CLAUDE.md";
    } else {
      agentsDetail = target === null ? "unreadable symlink" : `symlink to ${target} (expected CLAUDE.md)`;
    }
  }
  checks.push({ id: "agents-symlink", severity: "error", ok: agentsOk, label: "AGENTS.md symlink", detail: agentsDetail });
  return checks;
}

async function checkForkedStandards(ctx: CheckContext): Promise<DoctorCheck[]> {
  const { cwd, config } = ctx;
  const checks: DoctorCheck[] = [];

  // No forked standards — the home repo opts out (it legitimately holds the canon).
  if (config.standardsSource === "canon") {
    checks.push({
      id: "no-forked-standards",
      severity: "info",
      ok: true,
      label: "forked standards",
      detail: "this repo is the canon home (standardsSource: canon) — fork check skipped",
    });
  } else {
    const stdDir = join(cwd, "standards");
    const forked: string[] = [];
    if (existsSync(stdDir)) {
      let entries: string[] = [];
      try {
        entries = await readdir(stdDir);
      } catch {
        entries = [];
      }
      for (const name of entries) {
        if (!CANON_STANDARDS.has(name)) continue;
        // a symlink pointing out to the canon is fine; only a real file is a fork
        try {
          const st = await lstat(join(stdDir, name));
          if (st.isFile() && !st.isSymbolicLink()) forked.push(name);
        } catch {
          /* unreadable → ignore */
        }
      }
    }
    checks.push({
      id: "no-forked-standards",
      severity: "error",
      ok: forked.length === 0,
      label: "forked standards",
      detail: forked.length === 0 ? "none — standards referenced by URL" : `forked: ${forked.join(", ")} — reference by URL (LOOP.md §3)`,
    });
  }
  return checks;
}

function checkContract(ctx: CheckContext): DoctorCheck[] {
  const { cwd, opts, config } = ctx;
  const checks: DoctorCheck[] = [];

  // plans/ present (the board's source, the cockpit's whole point).
  const plansOk = existsSync(config.plansDir);
  checks.push({
    id: "plans-dir",
    severity: "error",
    ok: plansOk,
    label: "plans/ present",
    detail: plansOk ? config.plansDir : `missing at ${config.plansDir} — run pantry init`,
  });

  // The rest of the contract (tiers.ts): plan files in the schema, the MCP server known to an agent,
  // and the loop's hub registration.
  checks.push(...(tierOneChecks(cwd, config.plansDir, opts.home) as DoctorCheck[]), hubCheck(cwd, opts.registryFile) as DoctorCheck);

  // pantry.config present (a kit repo should carry one; a bare repo can still serve, so warn not error).
  const configOk = ["pantry.config.json", "pantry.config.ts", "pantry.config.js"].some((f) => existsSync(join(cwd, f)));
  checks.push({
    id: "pantry-config",
    severity: "warn",
    ok: configOk,
    label: "pantry.config present",
    detail: configOk ? "found" : "none — run pantry init (defaults still apply)",
  });
  return checks;
}

async function checkAuditFreshness(ctx: CheckContext): Promise<DoctorCheck[]> {
  const { cwd, now, config, git, runsPayload, auditMaxAgeDays, auditActivityCommits, auditActivityPlansClosed } = ctx;
  const checks: DoctorCheck[] = [];

  // ── Staleness (the heartbeat's whole point: what's due) ───────────────────
  //
  // audit-freshness asks two questions, not two checks: is the last dated audit report old on the
  // CALENDAR, and has enough happened SINCE it that the picture is stale regardless of the calendar.
  // The second question is the one that actually matters — a repo that hasn't moved in six weeks is not
  // more overdue than one that landed sixty commits and closed four plans in six days, and a pure age
  // check cannot tell those two apart (that gap is the whole reason this got extended rather than left
  // alone). See `auditActivitySince`'s doc comment above for exactly what "since" measures and why the
  // plans-closed count is a proxy, not an exact one.
  const auditRunbook = existsSync(join(cwd, "AUDIT.md"));
  if (!auditRunbook) {
    checks.push({ id: "audit-freshness", severity: "info", ok: true, label: "audit freshness", detail: "no AUDIT.md runbook in this repo" });
  } else {
    const report = await newestAuditReport(cwd);
    if (!report) {
      // Nothing dated to measure FROM. A repo that has never closed an audit has no baseline, and
      // computing a delta against zero would report a dramatic, meaningless number — every commit the
      // repo has ever had, dressed up as "activity since". Say the honest thing instead: no audit yet.
      // The remedy is the same either way (run AUDIT.md), so this stays exactly as it was.
      checks.push({
        id: "audit-freshness",
        severity: "warn",
        ok: false,
        label: "audit freshness",
        detail: "AUDIT.md runbook present but no dated audit report found — audit may be overdue",
      });
    } else {
      const age = daysBetween(now, report.mtime);
      const ageFresh = age <= auditMaxAgeDays;
      const activity = await auditActivitySince(cwd, report.mtime, git, config.plansDir);
      const runsSince = runsWrittenSince(runsPayload, report.mtime);
      // Due by EITHER signal: a calendar-stale audit is due regardless of how quiet the repo has been,
      // and a calendar-fresh one is now also due when activity alone crosses a threshold — that second
      // case is the one a pure age check used to miss entirely.
      const activityDue =
        activity !== null && (activity.commits >= auditActivityCommits || activity.plansClosed >= auditActivityPlansClosed);
      const ok = ageFresh && !activityDue;

      const ageText = ageFresh
        ? `last audit ${age} days old (${basename(report.path)})`
        : `last audit ${age} days old — over ${auditMaxAgeDays}d, run AUDIT.md`;
      const plural = (n: number) => (n === 1 ? "" : "s");
      const activityText =
        activity === null
          ? `activity since unmeasurable (no git history) — ${runsSince} run report${plural(runsSince)} since`
          : `${activity.commits} commit${plural(activity.commits)}, ${activity.filesTouched} file${plural(activity.filesTouched)} touched, ` +
            `${activity.plansClosed} plan${plural(activity.plansClosed)} closed, ${runsSince} run report${plural(runsSince)} since` +
            (activityDue && ageFresh
              ? ` — due by activity (>=${auditActivityCommits} commits or >=${auditActivityPlansClosed} plans closed is a guess, see doctor.ts) even though the calendar age is fine`
              : "");

      checks.push({
        id: "audit-freshness",
        severity: "warn",
        ok,
        label: "audit freshness",
        detail: `${ageText}; ${activityText}`,
      });
    }
  }
  return checks;
}

async function checkGraphFreshness(ctx: CheckContext): Promise<DoctorCheck[]> {
  const { cwd, now, config, git, graphMaxAgeDays } = ctx;
  const checks: DoctorCheck[] = [];

  // graphify-out freshness (the mindmap's brain; regenerable, host-local).
  //
  // Preferred signal is the COMMIT, not the mtime. `GRAPH_REPORT.md` records the commit the graph was
  // extracted from and tells the reader in prose to diff it against HEAD; doing that mechanically is
  // strictly better than an age comparison, because age answers the wrong question. Measured
  // 2026-08-07: the portfolio's graph was zero days old and built one commit behind HEAD, so the age
  // check called a stale graph fresh. Age stays as the fallback for a graphify-out with no report.
  if (!config.graphPath) {
    checks.push({ id: "graphify-freshness", severity: "info", ok: true, label: "graphify freshness", detail: "no graphify-out — run graphify update ." });
  } else {
    let st;
    try {
      st = await stat(config.graphPath);
    } catch {
      st = null;
    }
    if (!st) {
      checks.push({ id: "graphify-freshness", severity: "info", ok: true, label: "graphify freshness", detail: "no graphify-out — run graphify update ." });
    } else {
      const builtFrom = await graphBuiltFromCommit(config.graphDir);
      const head = await gitHead(cwd, git);
      // A stale merge overrides everything below: the report can be honestly current and still be
      // describing a file nobody reads. Say so plainly rather than passing on a technicality.
      const staleMerge = await mergedGraphIsStale(config);
      if (staleMerge) {
        checks.push({
          id: "graphify-freshness",
          severity: "warn",
          ok: false,
          label: "graphify freshness",
          detail: "merged-graph.json predates this repo's own extraction — run pantry graph merge",
        });
      } else if (builtFrom && head) {
        // Compare on the shorter of the two, so an abbreviated report hash matches a full HEAD.
        const n = Math.min(builtFrom.length, head.length);
        const atHead = builtFrom.slice(0, n) === head.slice(0, n);
        // Behind HEAD is only stale if the GRAPH moved in between. Doc commits leave it current, and so
        // do code commits graphify has already re-extracted and found topologically identical.
        const moved: GraphMovement = atHead ? { kind: "none" } : await graphMovementSince(builtFrom, cwd, config.graphDir, git);
        const shortHead = head.slice(0, builtFrom.length);
        checks.push({
          id: "graphify-freshness",
          severity: "warn",
          // Only the two verified-current outcomes pass. Unknown and unreconciled both warn, because we
          // could not confirm the graph, and silently calling an unverifiable graph fresh is the exact
          // failure the mtime check was making.
          ok: moved.kind === "none" || moved.kind === "reconciled",
          label: "graphify freshness",
          detail: atHead
            ? `graph built from HEAD (${builtFrom})`
            : moved.kind === "unknown"
              ? `graph built from ${builtFrom}, unreachable from HEAD (${shortHead}) — run graphify update .`
              : moved.kind === "unreconciled"
                ? `graph built from ${builtFrom}, ${moved.files.length} file(s) graphify has not extracted since (${nameSome(moved.files)}) — run graphify update .`
                : moved.kind === "reconciled"
                  ? `graph built from ${builtFrom}, HEAD is ${shortHead} (${moved.files.length} code file(s) changed since, all already extracted, graph still current)`
                  : `graph built from ${builtFrom}, HEAD is ${shortHead} (docs only, graph still current)`,
        });
      } else {
        const age = daysBetween(now, st.mtime);
        const fresh = age <= graphMaxAgeDays;
        checks.push({
          id: "graphify-freshness",
          severity: "warn",
          ok: fresh,
          label: "graphify freshness",
          detail: fresh ? `graph ${age} days old` : `graph ${age} days old — over ${graphMaxAgeDays}d, run graphify update .`,
        });
      }
    }
  }
  return checks;
}

async function checkE2ePresence(ctx: CheckContext): Promise<DoctorCheck[]> {
  const { cwd } = ctx;
  const checks: DoctorCheck[] = [];

  // e2e suite present (needed for the mechanical gate).
  const e2e = await hasE2eSuite(cwd);
  checks.push({
    id: "e2e-presence",
    severity: "warn",
    ok: e2e,
    label: "e2e suite present",
    detail: e2e ? "found" : "no e2e suite — the mechanical gate can't run end-to-end",
  });
  return checks;
}

function checkLocalHooks(ctx: CheckContext): DoctorCheck[] {
  const { cwd } = ctx;
  const checks: DoctorCheck[] = [];

  // ── Hook drift: a local copy of something the machine level now owns ─────────
  // The precondition the 2026-08-13 loop audit put on moving the turn-end gate up to ~/.claude. The
  // move leaves a repo wired before it with its own copy, both fire, and two copies of a check is
  // drift. hooks.ts owns the matching and explains why it is manifest-based rather than a diff.
  //
  // Warn, never error, and never a fix: deleting a redundant hook is a decision about one repo's
  // settings file, which is the cognitive tier's business (LOOP §2). Info when there is no manifest,
  // because that is every machine that has not mounted the loop and every CI runner, and a row that
  // failed there would be muted inside a week for being wrong about the common case. The detail names
  // the path either way, so "nothing found" and "nothing looked" never read the same.
  try {
    const h = checkHookDrift({ cwd });
    if (!h.manifestFound) {
      checks.push({
        id: "hook-drift",
        severity: "info",
        ok: true,
        label: "local hooks vs the machine mount",
        detail: `not run: no loop manifest at ${h.manifestPath} (generated by ~/.claude/tools/loop-manifest.ts --write)`,
      });
    } else if (h.leftovers.length === 0) {
      checks.push({
        id: "hook-drift",
        severity: "info",
        ok: true,
        label: "local hooks vs the machine mount",
        detail: `${h.localHookCount} local hook(s), none superseded by a machine-level mount`,
      });
    } else {
      const named = h.leftovers
        .map((l) => `${l.file} [${l.event}] ${l.command} — ${l.mechanismId}${l.movedOn ? ` moved ${l.movedOn}` : ""}`)
        .join("; ");
      checks.push({
        id: "hook-drift",
        severity: "warn",
        ok: false,
        label: "local hooks vs the machine mount",
        detail: `${plural(h.leftovers.length, "local hook")} superseded by a machine-level mount, so ${h.leftovers.length === 1 ? "it fires" : "they fire"} twice: ${named}`,
      });
    }
  } catch (err) {
    checks.push({
      id: "hook-drift",
      severity: "info",
      ok: true,
      label: "local hooks vs the machine mount",
      detail: `hook-drift check skipped: ${err instanceof Error ? err.message : String(err)}`,
    });
  }
  return checks;
}

async function checkDocDrift(ctx: CheckContext): Promise<DoctorCheck[]> {
  const { cwd, runDrift } = ctx;
  const checks: DoctorCheck[] = [];

  // ── Drift (fold the existing lint in, so doctor is the single CI entry point) ──
  if (runDrift) {
    try {
      const d = await checkPantryDrift({ cwd });
      checks.push({
        id: "doc-drift",
        severity: "error",
        ok: d.ok,
        label: "doc links resolve",
        detail: `${d.planCount} pages, ${d.problems.length} problems`,
      });
    } catch (err) {
      checks.push({
        id: "doc-drift",
        severity: "warn",
        ok: false,
        label: "doc links resolve",
        detail: `could not run drift lint: ${err instanceof Error ? err.message : String(err)}`,
      });
    }
  }
  return checks;
}

async function checkSymbolDrift(ctx: CheckContext): Promise<DoctorCheck[]> {
  const { cwd, config, runSymbols } = ctx;
  const checks: DoctorCheck[] = [];

  // ── Symbol drift (S4) ────────────────────────────────────────────────────
  // Info, never warn: measured at 56% precision on the portfolio (drift.ts documents the run), which
  // is worth SHOWING a session and not worth making anyone dismiss. The detail names which graph
  // answered, because a per-repo graph flags roughly three times as much as the merged estate graph
  // on docs that describe sibling repos, and a count means nothing without knowing which one ran.
  if (runSymbols) {
    try {
      const s = await checkPantrySymbolDrift({ cwd });
      const graph = usesMergedGraph(config) ? "merged estate graph" : "this repo's graph only";
      checks.push({
        id: "doc-symbol-drift",
        severity: "info",
        ok: s.problems.length === 0,
        label: "doc symbols resolve",
        detail: config.graphPath
          ? `${s.planCount} pages, ${s.problems.length} unresolved identifiers (${graph})`
          : `${s.planCount} pages, skipped — no graph (run graphify update .)`,
      });
    } catch (err) {
      checks.push({
        id: "doc-symbol-drift",
        severity: "info",
        ok: true,
        label: "doc symbols resolve",
        detail: `skipped: ${err instanceof Error ? err.message : String(err)}`,
      });
    }
  }
  return checks;
}

async function checkLayerPins(ctx: CheckContext): Promise<DoctorCheck[]> {
  const { cwd, opts, runDeps } = ctx;
  const checks: DoctorCheck[] = [];

  // ── Layer-pin drift (the umbrella control-plane surface: is the stack pinned to what's on disk?) ──
  // A warn, never an error: a lagging pin is a chore that's due, not a broken kit (LOOP.md §2). Only
  // meaningful in the umbrella host (the one that pins the layers); an ordinary repo has no @tjakoen/*
  // pins and gets an info.
  if (runDeps) {
    try {
      const d = await checkPantryDeps({ cwd, layersRoot: opts.layersRoot });
      if (d.deps.length === 0) {
        checks.push({ id: "deps-drift", severity: "info", ok: true, label: "layer pins", detail: "no @tjakoen/* pins in this repo" });
      } else {
        const behind = d.deps.filter((x) => x.state === "behind");
        checks.push({
          id: "deps-drift",
          severity: "warn",
          ok: behind.length === 0,
          label: "layer pins current",
          detail:
            behind.length === 0
              ? `${d.deps.length} pins, none behind`
              : `${behind.length} behind: ${behind.map((b) => `${b.name.replace("@tjakoen/", "")} ${b.pinned}<${b.available}`).join(", ")} — run deps:refresh`,
        });
      }
    } catch (err) {
      checks.push({ id: "deps-drift", severity: "info", ok: true, label: "layer pins", detail: `deps check skipped: ${err instanceof Error ? err.message : String(err)}` });
    }
    const pin = await standardsPinAge(cwd, opts.layersRoot);
    if (pin) {
      const ok = pin.days <= PIN_MAX_DAYS;
      checks.push({ id: "standards-pin-age", severity: "warn", ok, label: "standards pin current", detail: `pinned at ${pin.sha}, ${pin.days} day(s) behind the canon${ok ? "" : " — run deps:refresh"}` });
    }
  }
  return checks;
}

async function checkSkills(ctx: CheckContext): Promise<DoctorCheck[]> {
  const { cwd, opts, config, runSkills } = ctx;
  const claudeMd = existsSync(join(cwd, "CLAUDE.md"));
  const checks: DoctorCheck[] = [];

  // ── Skills freshness (S2: a standard the harness never lists is a standard that never fires) ──
  // Warn, never error: an out-of-date mount is one `pantry skills sync` away, and a repo that has
  // simply never mounted them is not broken. Absence only reads as due in a KIT repo (one carrying a
  // CLAUDE.md) — a bare repo gets an info, so this can never become a false alarm in a host that
  // never opted in. No standards package at all is an info for the same reason graphify-out is.
  if (runSkills) {
    try {
      const s = await listSkills({ cwd, config, canonDir: opts.canonDir });
      const stale = s.skills.filter((x) => x.state === "stale");
      const missing = s.skills.filter((x) => x.state === "missing");
      const shadowed = s.skills.filter((x) => x.state === "shadowed");
      if (s.canonDir === null) {
        checks.push({ id: "skills-freshness", severity: "info", ok: true, label: "skills mounted", detail: "no standards package installed — nothing to mount here" });
      } else if (s.skills.length === 0) {
        // The package resolves but no standard in it carries a `when:` key: the pin predates S1.
        // Worth naming rather than folding into "no package", because the fix is a pin bump, not an
        // install, and the two read identically from the outside.
        checks.push({ id: "skills-freshness", severity: "info", ok: true, label: "skills mounted", detail: `standards package has no skill-shaped standards (pin predates when: keys) — ${s.canonDir}` });
      } else if (stale.length === 0 && missing.length === 0 && shadowed.length === 0) {
        checks.push({ id: "skills-freshness", severity: "info", ok: true, label: "skills mounted", detail: `${s.skills.length} standards mounted and current` });
      } else if (missing.length === s.skills.length && !claudeMd) {
        checks.push({ id: "skills-freshness", severity: "info", ok: true, label: "skills mounted", detail: "not a kit repo — run pantry init --kit to mount the standards" });
      } else {
        const parts: string[] = [];
        if (stale.length > 0) parts.push(`${stale.length} stale (${stale.map((x) => x.slug).join(", ")})`);
        if (missing.length > 0) parts.push(`${missing.length} unmounted (${missing.map((x) => x.slug).join(", ")})`);
        // Shadowed gets its own remedy: sync refuses to write through a file it did not generate, so
        // pointing at sync here would name a fix that cannot work.
        if (shadowed.length > 0) parts.push(`${shadowed.length} shadowed by a hand-authored SKILL.md (${shadowed.map((x) => x.slug).join(", ")}), remove it to let sync own the slot`);
        const fix = stale.length > 0 || missing.length > 0 ? " — run pantry skills sync" : "";
        checks.push({
          id: "skills-freshness",
          severity: "warn",
          ok: false,
          label: "skills mounted",
          detail: `${parts.join(", ")}${fix}`,
        });
      }
    } catch (err) {
      checks.push({ id: "skills-freshness", severity: "info", ok: true, label: "skills mounted", detail: `skills check skipped: ${err instanceof Error ? err.message : String(err)}` });
    }
  }
  return checks;
}

function checkRunLedger(ctx: CheckContext): DoctorCheck[] {
  const { config, runsPayload } = ctx;
  const checks: DoctorCheck[] = [];

  // ── Run-ledger evidence (11c: LOOP.md §9 made checkable) ─────────────────
  // Warn, never error: a report missing its diffstat is a report to finish, not a broken kit, and the
  // cognitive tier is what fixes it (LOOP.md §2). A repo with no runs dir at all gets an info — the
  // convention is opt-in per host and an unstarted ledger is not a failure. This check reads only the
  // host's own files, so it needs no package to resolve and cannot reach outside cwd.
  try {
    const r = runsPayload;
    if (!r.available || r.count === 0) {
      checks.push({
        id: "run-report-evidence",
        severity: "info",
        ok: true,
        label: "run ledger",
        detail: `no run reports yet — a run closes with one at ${config.runsDir} (LOOP.md §4a)`,
      });
    } else if (r.incompleteCount === 0) {
      checks.push({ id: "run-report-evidence", severity: "info", ok: true, label: "run ledger", detail: `${r.count} run reports, all carry their evidence` });
    } else {
      // Name the two most recent offenders in full rather than every one: the detail is a terminal
      // line, and the oldest incomplete report is the least likely to be the one worth fixing now.
      const named = r.runs
        .filter((x) => x.gaps.length > 0)
        .slice(0, 2)
        .map((x) => `${x.id} (${x.gaps.map((g) => g.label).join("; ")})`);
      const rest = r.incompleteCount - named.length;
      checks.push({
        id: "run-report-evidence",
        severity: "warn",
        ok: false,
        label: "run ledger",
        detail: `${r.incompleteCount} of ${r.count} run reports missing evidence: ${named.join(", ")}${rest > 0 ? `, and ${rest} more` : ""}`,
      });
    }
  } catch (err) {
    checks.push({ id: "run-report-evidence", severity: "info", ok: true, label: "run ledger", detail: `run-ledger check skipped: ${err instanceof Error ? err.message : String(err)}` });
  }
  return checks;
}

type HygieneState = Awaited<ReturnType<typeof readHygieneState>>;
const UNMEASURABLE = "not a git repo, or git could not answer — nothing measured";

function remoteRows(h: HygieneState): DoctorCheck[] {
  const checks: DoctorCheck[] = [];

  // no-remote: info in BOTH directions, so it can never read as a failure.
  checks.push({
    id: "no-remote",
    severity: "info",
    ok: true,
    label: "remote configured",
    detail: !h.isRepo
      ? UNMEASURABLE
      : h.remotes.length === 0
        ? "no remote — this repo is local only, which is a deliberate state in some repos and never a failure here"
        : h.upstream
          ? `${h.remotes.join(", ")}, this branch tracks ${h.upstream}`
          : `${h.remotes.join(", ")}, but this branch has no upstream — push it once to set one`,
  });
  return checks;
}

function uncommittedRows(h: HygieneState, t: HygieneThresholds, now: Date): DoctorCheck[] {
  const checks: DoctorCheck[] = [];

  // uncommitted-age: the oldest dirty path, by mtime. See hygiene.ts's oldestDirty for what that
  // age is and is not — it is a floor, so this under-reports and cannot cry wolf.
  if (!h.isRepo) {
    checks.push({ id: "uncommitted-age", severity: "info", ok: true, label: "uncommitted work", detail: UNMEASURABLE });
  } else if (!h.oldestDirty) {
    checks.push({
      id: "uncommitted-age",
      severity: "warn",
      ok: true,
      label: "uncommitted work",
      detail: h.dirty.length === 0 ? "working tree clean" : `${plural(h.dirty.length, "dirty path")}, none with a readable age`,
    });
  } else {
    const age = daysBetween(now, h.oldestDirty.at);
    const set = isSet(t.uncommittedMaxAgeDays);
    const over = set && age > t.uncommittedMaxAgeDays;
    const where = `oldest is ${h.oldestDirty.path}, ${plural(age, "day")} old`;
    checks.push({
      id: "uncommitted-age",
      severity: set ? "warn" : "info",
      ok: !over,
      label: "uncommitted work",
      detail: `${plural(h.dirty.length, "dirty path")}, ${where}` +
        (over
          ? ` — over ${t.uncommittedMaxAgeDays}d, commit it or name it as deliberately dirty in the run report (LOOP.md §9)`
          : set ? "" : " (no line set: hygiene.uncommittedMaxAgeDays)"),
    });
  }
  return checks;
}

function unpushedRows(h: HygieneState, t: HygieneThresholds, now: Date): DoctorCheck[] {
  const checks: DoctorCheck[] = [];

  // unpushed-age: ahead by too many commits, or ahead for too long. Either one alone is a pile-up.
  if (!h.isRepo) {
    checks.push({ id: "unpushed-age", severity: "info", ok: true, label: "unpushed work", detail: UNMEASURABLE });
  } else if (h.remotes.length === 0) {
    checks.push({ id: "unpushed-age", severity: "info", ok: true, label: "unpushed work", detail: "no remote — nothing to be ahead of" });
  } else if (!h.upstream) {
    // A branch that has never been pushed has no baseline to count against, and counting its whole
    // history as unpushed would report a number that is technically true and useless.
    checks.push({ id: "unpushed-age", severity: "info", ok: true, label: "unpushed work", detail: "this branch has no upstream — push it once to make this measurable" });
  } else if (h.unpushedCount === 0) {
    checks.push({ id: "unpushed-age", severity: "warn", ok: true, label: "unpushed work", detail: `up to date with ${h.upstream}` });
  } else {
    const age = h.oldestUnpushed ? daysBetween(now, h.oldestUnpushed) : null;
    // Commits use >= (the Nth commit is the one that crosses), age uses > (a change is not "over
    // five days old" on its fifth day). Both said out loud because a boundary nobody wrote down is
    // a boundary two readers disagree about.
    const byCount = isSet(t.unpushedMaxCommits) && h.unpushedCount >= t.unpushedMaxCommits;
    const byAge = isSet(t.unpushedMaxAgeDays) && age !== null && age > t.unpushedMaxAgeDays;
    const anySet = isSet(t.unpushedMaxCommits) || isSet(t.unpushedMaxAgeDays);
    const head = `${plural(h.unpushedCount, "commit")} ahead of ${h.upstream}` + (age === null ? "" : `, oldest ${plural(age, "day")} old`);
    const why = [byCount ? `over ${t.unpushedMaxCommits} commits` : null, byAge ? `over ${t.unpushedMaxAgeDays}d` : null].filter(Boolean).join(" and ");
    checks.push({
      id: "unpushed-age",
      severity: anySet ? "warn" : "info",
      ok: !(byCount || byAge),
      label: "unpushed work",
      detail: head + (byCount || byAge ? ` — ${why}, push or say in the run report why not` : anySet ? "" : " (no line set: hygiene.unpushedMaxCommits, hygiene.unpushedMaxAgeDays)"),
    });
  }
  return checks;
}

async function runReportRows(h: HygieneState, t: HygieneThresholds, ctx: CheckContext): Promise<DoctorCheck[]> {
  const { cwd, git, config, runsPayload } = ctx;
  const checks: DoctorCheck[] = [];

  // run-report-presence: commits with no ledger entry behind them (LOOP.md §4a). Measured from the
  // newest DATED report, so it scales with work rather than with the calendar. A repo with no runs
  // dir is silent, exactly as run-report-evidence above is: the convention is opt-in per host.
  const newestRunDate = runsPayload.available ? (runsPayload.runs.find((r) => !!r.date)?.date ?? null) : null;
  if (!runsPayload.available) {
    checks.push({ id: "run-report-presence", severity: "info", ok: true, label: "run reports keeping up", detail: `no runs dir — a run closes with a report at ${config.runsDir} (LOOP.md §4a)` });
  } else if (!h.isRepo) {
    checks.push({ id: "run-report-presence", severity: "info", ok: true, label: "run reports keeping up", detail: UNMEASURABLE });
  } else {
    const since = await commitsSince(cwd, git, newestRunDate);
    const set = isSet(t.runReportMaxCommits);
    if (since === null) {
      checks.push({ id: "run-report-presence", severity: "info", ok: true, label: "run reports keeping up", detail: "commit count since the last report unmeasurable (no git history)" });
    } else {
      const over = set && since >= t.runReportMaxCommits;
      const head = newestRunDate
        ? `${plural(since, "commit")} since the newest run report (${newestRunDate})`
        : `${plural(since, "commit")} and no dated run report`;
      checks.push({
        id: "run-report-presence",
        severity: set ? "warn" : "info",
        ok: !over,
        label: "run reports keeping up",
        detail: head + (over ? ` — over ${t.runReportMaxCommits}, close a run with a report` : set ? "" : " (no line set: hygiene.runReportMaxCommits)"),
      });
    }
  }
  return checks;
}

async function checkLoopHygiene(ctx: CheckContext): Promise<DoctorCheck[]> {
  const { cwd, opts, now, config, git } = ctx;
  const checks: DoctorCheck[] = [];

  // ── Loop hygiene: work that is finished, green, and still sitting (S3a) ──
  //
  // LOOP.md §8 names uncommitted and unpushed pile-up as the one thing this estate actually breaks,
  // and until now nothing measured it — it was visible only to whoever happened to run git status
  // and think about what they were looking at. These four make it a line in the report a session
  // already reads at start.
  //
  // All warns, never errors, for the reason every other due-chore check here is: a pile-up is work
  // that has not been delivered yet, not a broken kit, and failing CI on it would mean nobody can
  // push while somebody else's branch is behind. `no-remote` is the exception and is INFO by design:
  // a repo with no remote is a legitimate state, not a lesser one, and warning about it would put a
  // permanent yellow line under every local-only repo until someone muted the whole check.
  //
  // Every threshold is the host's (pantry.config `hygiene`), every age is measured against the
  // injected `now`, and a git that cannot answer produces an info saying so rather than a pass.
  try {
    const t: HygieneThresholds = { ...config.hygiene, ...opts.hygiene };
    const h = await readHygieneState(cwd, git);
    checks.push(...remoteRows(h));
    checks.push(...uncommittedRows(h, t, now));
    checks.push(...unpushedRows(h, t, now));
    checks.push(...(await runReportRows(h, t, ctx)));
  } catch (err) {
    checks.push({ id: "loop-hygiene", severity: "info", ok: true, label: "loop hygiene", detail: `hygiene checks skipped: ${err instanceof Error ? err.message : String(err)}` });
  }
  return checks;
}

async function checkUnactedAnswers(ctx: CheckContext): Promise<DoctorCheck[]> {
  const { config } = ctx;
  const checks: DoctorCheck[] = [];

  // ── Unacted answers (DECISIONS §4 made a loop step rather than a habit) ──
  //
  // The answer channel worked before this check existed and nothing obliged anyone to look at it,
  // which DECISIONS §4 said out loud: "a channel that works and is not yet one that is always
  // checked". A sentence in a standard does not make a session read a file. Doctor runs at session
  // start (LOOP.md §2, tier 1), so putting the count here is what turns the habit into a step.
  //
  // WARN, never error, and the distinction is the whole design. An unacted answer is work that is
  // due, not a broken kit, and CI has no session to act on it: failing the build would mean a
  // pending decision blocks every push by everyone, which is how a check gets muted inside a week
  // (LOOP.md §2's baseline rule, same lesson). An ack is itself an entry, so deferring is one
  // command and the count goes down honestly rather than by editing the log.
  try {
    if (!existsSync(config.answersLog)) {
      checks.push({ id: "unacted-answers", severity: "info", ok: true, label: "answer log", detail: `no answer log yet — one appears at ${config.answersLog} the first time a question is answered (DECISIONS §4)` });
    } else {
      const log = await readAnswerLog(config.answersLog);
      const pending = unacked(log);
      if (log.readError) {
        checks.push({ id: "unacted-answers", severity: "error", ok: false, label: "answer log", detail: `cannot read ${log.path}: ${log.readError}; unread answers are unknown` });
      } else if (log.malformed) {
        checks.push({ id: "unacted-answers", severity: "warn", ok: false, label: "answer log", detail: `${log.malformed} unparseable line(s) skipped in ${log.path}; ${pending.length} valid unread answers${pending.length ? `: ${pending.slice(0, 3).map((a) => a.request.ref).join(", ")}` : ""}; repair the log before waiting or acknowledging` });
      } else if (pending.length === 0) {
        checks.push({ id: "unacted-answers", severity: "info", ok: true, label: "answer log", detail: `${answers(log).length} answers, all acted on` });
      } else {
        // Named, not just counted. A number tells a session there is something to read and nothing
        // about whether it touches the work in front of it; the ref is what makes it actionable in
        // the one line a terminal gives this check.
        const named = pending.slice(0, 3).map((a) => a.request.ref);
        const rest = pending.length - named.length;
        checks.push({
          id: "unacted-answers",
          severity: "warn",
          ok: false,
          label: "answer log",
          detail: `${pending.length} answers no session has acted on: ${named.join(", ")}${rest > 0 ? `, and ${rest} more` : ""} — read them with pantry answers; act on the ones about your work, and offer the owner a separate session (its own worktree if it changes files) for the rest`,
        });
      }
    }
  } catch (err) {
    checks.push({ id: "unacted-answers", severity: "error", ok: false, label: "answer log", detail: `answer-log check failed: ${err instanceof Error ? err.message : String(err)}` });
  }
  return checks;
}

async function checkSessionEvents(ctx: CheckContext): Promise<DoctorCheck[]> {
  const { now, config } = ctx;
  const checks: DoctorCheck[] = [];

  // ── Session events: has anything observed this repo? (C0) ────────────────
  //
  // What this measures is the LOG, not the mounting. A hook this doctor cannot see lives in the
  // harness config and is wired in a settings file PANTRY has no business reading, so the honest
  // claim is "no events have arrived here", and the reason may be that nothing is mounted or that
  // nobody has worked here today. Naming the path is what makes the difference checkable by hand.
  //
  // INFO and not warn in that state, deliberately (LOOP §2's baseline rule): PANTRY ships into
  // projects where this emitter will never exist, and a check that is red forever in the normal case
  // is one everyone learns to skip. Two states do earn a warn, because both are defects rather than
  // quiet days: a log that exists and cannot be read, and a malformed line that is NOT the last one.
  // A bad final line is a read that raced an append, which sessions.ts calls normal and means it.
  try {
    if (!existsSync(config.sessionsLog)) {
      checks.push({ id: "session-events", severity: "info", ok: true, label: "session events", detail: `nothing has observed this repo — events appear at ${config.sessionsLog} once the harness emitter is mounted` });
    } else {
      const log = await readSessionLog(config.sessionsLog);
      if (log.readError) {
        checks.push({ id: "session-events", severity: "warn", ok: false, label: "session events", detail: `${config.sessionsLog} exists and could not be read: ${log.readError}` });
      } else {
        const rows = summarizeSessions(log, now.toISOString(), config.cwd);
        const alive = rows.filter((r) => r.state === "alive").length;
        const notes = [`${rows.length} session(s) recorded here, ${alive} alive now`];
        if (log.truncated) notes.push(`only the last ${MAX_LOG_BYTES} bytes were read`);
        if (log.unknownKinds > 0) notes.push(`${log.unknownKinds} line(s) carry a kind this version does not know, skipped`);
        const realDefect = log.malformed > (log.malformedTail ? 1 : 0);
        if (realDefect) {
          checks.push({ id: "session-events", severity: "warn", ok: false, label: "session events", detail: `${notes.join(", ")}, and ${log.malformed} line(s) this reader could not parse — the emitter and sessions.ts disagree about the schema` });
        } else {
          checks.push({ id: "session-events", severity: "info", ok: true, label: "session events", detail: notes.join(", ") });
        }
      }
    }
  } catch (err) {
    checks.push({ id: "session-events", severity: "info", ok: true, label: "session events", detail: `session-event check skipped: ${err instanceof Error ? err.message : String(err)}` });
  }
  return checks;
}

async function checkScopeRadius(ctx: CheckContext): Promise<DoctorCheck[]> {
  const { config, runsPayload, runSymbols } = ctx;
  const checks: DoctorCheck[] = [];

  // ── Scope growth, diagnosed rather than just reported (S4) ───────────────
  //
  // The run ledger above already says a run grew past its declared scope. This says whether the graph
  // SAW IT COMING, which is the part a session can act on. For each report that grew, the growth is
  // split against the blast radius of what it declared: files the graph already connected to the
  // declared scope were predictable, and the session could have widened its scope up front by asking.
  // Files outside the radius are the interesting ones, because the run reached somewhere structurally
  // unconnected.
  //
  // Measured over all three run reports in pantry before this was written: 11 of 11 growth files were
  // inside the radius, 0 surprising. So on every piece of evidence we have, scope growth here has been
  // predictable and the answer was one query away. Info severity: the run ledger already carries the
  // warn, and saying the same thing twice at warn would just teach people to skim both.
  //
  // Deliberately NOT the check the plan first specified ("flag a plan whose declared touches are
  // narrower than the blast radius"). Measured, that rule demands the whole repo: the radius of a
  // single config file is 22 of pantry's files, of which 12 went untouched. Requiring scope to cover
  // the radius would make every declaration meaningless, so it was rejected on the numbers.
  if (runSymbols) {
    try {
      // This repo's OWN graph, deliberately not `config.graphPath`. A run report's scope names files in
      // THIS repo, and the merged estate graph relabels and cross-links them, so it silently reports
      // local files as "outside any blast radius" — which is exactly what it did on the first run here.
      const graph = await loadGraph(join(config.graphDir, "graph.json"));
      const r = runsPayload;
      const grew = r.available ? r.runs.filter((x) => x.outOfScope.length > 0) : [];
      if (!graph) {
        checks.push({ id: "scope-radius", severity: "info", ok: true, label: "scope growth vs the graph", detail: "no graph — run graphify update ." });
      } else if (grew.length === 0) {
        checks.push({ id: "scope-radius", severity: "info", ok: true, label: "scope growth vs the graph", detail: `${r.count ?? 0} run reports, none grew past its declared scope` });
      } else {
        let predictable = 0;
        const surprising = new Set<string>(); // deduped: the same file often grows two reports
        for (const run of grew) {
          const radius = new Set(affectedBy(graph, run.scope.map((s) => basename(s))));
          for (const f of run.outOfScope) {
            if (radius.has(f) || radius.has(basename(f))) predictable++;
            else surprising.add(f);
          }
        }
        checks.push({
          id: "scope-radius",
          severity: "info",
          ok: true,
          label: "scope growth vs the graph",
          detail: surprising.size === 0
            ? `${predictable} growth files across ${grew.length} report${grew.length === 1 ? "" : "s"}, all inside the declared scope's blast radius — ask the graph before declaring`
            : `${predictable} predictable, ${surprising.size} outside any blast radius: ${[...surprising].slice(0, 4).join(", ")}`,
        });
      }
    } catch (err) {
      checks.push({ id: "scope-radius", severity: "info", ok: true, label: "scope growth vs the graph", detail: `skipped: ${err instanceof Error ? err.message : String(err)}` });
    }
  }
  return checks;
}

async function checkDesignAlignment(ctx: CheckContext): Promise<DoctorCheck[]> {
  const { cwd, config } = ctx;
  const checks: DoctorCheck[] = [];

  // ── Design alignment (DESIGN-STANDARD contract v0) ─────────────────────────
  // Only in a project with a design/ folder: a project that has not adopted the standard is not
  // misaligned with it. Each rule is its own row, so a failure names the rule that broke.
  if (existsSync(join(cwd, "design"))) {
    try {
      const dm = await loadDesign(cwd, { project: config.projectName, plansDir: config.plansDir });
      for (const r of await checkAlignment(cwd, dm)) checks.push({ id: r.id, severity: "error", ok: r.ok, label: r.label, detail: r.detail });
      if (dm.errors.length) checks.push({ id: "design-parse", severity: "error", ok: false, label: "design: files parse", detail: dm.errors.map((x) => `${x.file}: ${x.message}`).join("; ") });
    } catch (err) {
      checks.push({ id: "design-parse", severity: "error", ok: false, label: "design: files parse", detail: err instanceof Error ? err.message : String(err) });
    }
  }
  return checks;
}

/** Report order is this list's order. */
const CHECKS: ReadonlyArray<(ctx: CheckContext) => DoctorCheck[] | Promise<DoctorCheck[]>> = [
  checkClaudeMd,
  checkContextBudget,
  checkWorktreeIsolation,
  checkAgentsSymlink,
  checkForkedStandards,
  checkContract,
  checkAuditFreshness,
  checkGraphFreshness,
  checkE2ePresence,
  checkLocalHooks,
  checkDocDrift,
  checkSymbolDrift,
  checkLayerPins,
  checkSkills,
  checkRunLedger,
  checkLoopHygiene,
  checkUnactedAnswers,
  checkSessionEvents,
  checkScopeRadius,
  checkDesignAlignment,
];

/**
 * Run the mechanical-tier checks against the host at `cwd`. Pure reads + stats; no model, no writes.
 * Deterministic when `now` is injected. Returns a report whose `ok` is false only on an error-severity
 * failure, so the CLI can exit nonzero on a broken kit while still surfacing what's merely due.
 */
export async function runDoctor(opts: DoctorOptions = {}): Promise<DoctorReport> {
  const ctx = await checkContext(opts);
  const checks: DoctorCheck[] = [];
  for (const check of CHECKS) checks.push(...(await check(ctx)));

  const tiered = applyTiers(checks, opts.ownerLayer ?? ctx.config.ownerLayer ?? false);
  const ok = !tiered.some((c) => !c.ok && !c.silenced && c.severity === "error");
  return { ok, checks: tiered };
}

// Plain-text report for a terminal / CI log — same posture as formatDriftReport: no backticks, no ANSI
// (color is a UI signal, not stdout). Each line is one check; the tail is a count + pass/fail.
export function formatDoctorReport(report: DoctorReport): string {
  const mark = (c: DoctorCheck): string => {
    if (c.ok) return c.severity === "info" ? "info" : "ok  ";
    if (c.severity === "error") return "FAIL";
    if (c.severity === "warn") return "warn";
    return "info";
  };
  const shown = report.checks.filter((c) => !c.silenced);
  const lines = shown.map((c) => `[${mark(c)}] ${c.label}: ${c.detail}`);
  const failing = shown.filter((c) => !c.ok && c.severity === "error").length;
  const due = shown.filter((c) => !c.ok && c.severity === "warn").length;
  const quiet = report.checks.length - shown.length;
  if (quiet > 0) lines.push(`${quiet} owner-layer check(s) silent; set "ownerLayer": true in pantry.config.json to see them`);
  lines.push(`${shown.length} checks, ${failing} failing, ${due} due`);
  lines.push(report.ok ? "OK" : "FAIL");
  return lines.join("\n");
}
