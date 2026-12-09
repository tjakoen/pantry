// pantry/doctor-report.test.ts — characterisation: the whole DoctorReport for fixture hosts, every row's
// id, order, severity and message. A refactor of doctor.ts must leave this snapshot untouched.
import { test, expect, beforeEach, afterEach } from "bun:test";
import { mkdtemp, writeFile, mkdir, symlink, utimes, rm, realpath } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadPantryConfig } from "./config.ts";
import { runDoctor, type DoctorOptions } from "./doctor.ts";
import type { GitRunner } from "./timeline.ts";

const NOW = new Date("2026-07-26T00:00:00.000Z");
const OLD = new Date("2026-06-01T00:00:00.000Z");

let dir: string;
let home: string;
let realHome: string | undefined;
beforeEach(async () => {
  dir = await realpath(await mkdtemp(join(tmpdir(), "pantry-report-")));
  home = join(dir, "home");
  await mkdir(home);
  // The hook-drift check reads $HOME, so the machine running the suite must not reach the report.
  realHome = process.env.HOME;
  process.env.HOME = home;
});
afterEach(async () => {
  process.env.HOME = realHome;
  await rm(dir, { recursive: true, force: true });
});

async function report(host: string, more: DoctorOptions = {}): Promise<string> {
  const git: GitRunner = async (args) => {
    if (args[0] === "worktree") return `worktree ${host}\n`;
    if (args[0] === "rev-parse" && args[1] === "HEAD") return "b".repeat(40);
    if (args[0] === "diff") return "src/a.ts\n";
    return null;
  };
  const r = await runDoctor({
    cwd: host, now: NOW, config: { ...(await loadPantryConfig(host)), sessionsLog: join(home, "sessions.jsonl") }, runDrift: false, home,
    harnessConfigDir: join(home, ".claude"), registryFile: join(home, "none.json"), canonDir: null,
    layersRoot: dir, gitRunner: git, ownerLayer: true, ...more,
  });
  return JSON.stringify(r, null, 2).replaceAll(dir, "<TMP>");
}

test("an empty host", async () => {
  const host = join(dir, "bare");
  await mkdir(host);
  expect(await report(host, { gitRunner: async () => null })).toMatchSnapshot();
});

test("a host with something for most checks to read", async () => {
  const host = join(dir, "kit");
  for (const d of ["plans/decisions", "e2e", "standards", "artifacts/runs", "graphify-out", "design", "docs"]) {
    await mkdir(join(host, d), { recursive: true });
  }
  await writeFile(join(host, "CLAUDE.md"), "# CLAUDE\n");
  await symlink("CLAUDE.md", join(host, "AGENTS.md"));
  await writeFile(join(host, "pantry.config.json"), "{}\n");
  await writeFile(join(host, "standards", "VOICE.md"), "# forked\n");
  await writeFile(join(host, "AUDIT.md"), "# runbook\n");
  await writeFile(join(host, "docs", "audit-2026-06.md"), "# audit\n");
  await utimes(join(host, "docs", "audit-2026-06.md"), OLD, OLD);
  await writeFile(join(host, "graphify-out", "graph.json"), JSON.stringify({ nodes: [], links: [] }));
  await writeFile(join(host, "graphify-out", "GRAPH_REPORT.md"), "- Built from commit: `aaaaaaaa`\n");
  await writeFile(join(host, "artifacts", "runs", "2026-07-01-a.md"), "---\ndate: 2026-07-01\nscope:\n  - a.ts\ntouched:\n  - b.ts\n---\n");
  await writeFile(join(host, "plans", "decisions", "answers.jsonl"), "not json\n");
  await writeFile(join(host, "package.json"), "{}\n");
  expect(await report(host)).toMatchSnapshot();
});
