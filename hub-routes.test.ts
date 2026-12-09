// The hub's /open/<project> and /report routes. A malformed percent escape is a client error, not a
// crash; an unknown project is a 404; and building a report never stalls the rest of the hub.
import { afterAll, describe, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { runHub, writeRegistry } from "./hub.ts";

const dir = mkdtempSync(join(tmpdir(), "pantry-hub-routes-"));
const file = join(dir, "hub.json");
const port = 48000 + Math.floor(Math.random() * 1000);
process.env.PANTRY_HOME = dir;
writeRegistry({ hubPort: port, projects: [] }, file);
const server = await runHub({ file });
afterAll(() => { server.stop(true); });
const base = `http://127.0.0.1:${port}`;

describe("hub /open/<project>", () => {
  test("a malformed percent escape answers 400, not a thrown error", async () => {
    const res = await fetch(`${base}/open/%`, { redirect: "manual" });
    expect(res.status).toBe(400);
    expect(await res.text()).toContain("Bad project name");
  });
  test("an unknown project answers 404", async () => {
    const res = await fetch(`${base}/open/no-such-project`, { redirect: "manual" });
    expect(res.status).toBe(404);
  });
});

describe("hub /report", () => {
  test("/report.json answers JSON and /health stays answerable while it builds", async () => {
    const report = fetch(`${base}/report.json`);
    const health = await fetch(`${base}/health`);
    expect(health.ok).toBe(true);
    const res = await report;
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toContain("json");
  });
  test("/report renders a page", async () => {
    const res = await fetch(`${base}/report`);
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toContain("html");
  });
});

// The case above answers instantly, because an empty registry gives git nothing to do. Here one project
// is up and its git log takes three seconds. The hub runs in its own process, so a blocked hub cannot
// also block the clock this test reads.
describe("hub /report with a slow git log", () => {
  test("/health answers while the report is still waiting on git", async () => {
    const root = mkdtempSync(join(tmpdir(), "pantry-hub-slow-"));
    const bin = join(root, "bin");
    const project = join(root, "slow");
    const started = join(root, "git-log-started");
    for (const d of [bin, project]) mkdirSync(d);
    writeFileSync(join(bin, "git"), `#!/bin/sh\ncase " $* " in *" log "*) : > "${started}"; sleep 3; echo slow ;; esac\n`);
    chmodSync(join(bin, "git"), 0o755);

    // Stands in for the project's own server, which is what marks the project up. It has no pantry
    // config, so the hub starts no child for it.
    const fake = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: (req) => new Response("", { status: new URL(req.url).pathname === "/components.css" ? 200 : 404 }) });
    const hubPort = 49000 + Math.floor(Math.random() * 1000);
    const registry = join(root, "projects.json");
    writeRegistry({ hubPort, projects: [{ name: "slow", path: project, port: fake.port! }] }, registry);
    const hub = Bun.spawn([process.execPath, "-e", `const { runHub } = await import(${JSON.stringify(join(import.meta.dir, "hub.ts"))}); await runHub({ file: ${JSON.stringify(registry)} });`], {
      env: { ...process.env, PATH: `${bin}:${process.env.PATH}`, HOME: root, PANTRY_HOME: root },
      stdout: "ignore", stderr: "inherit",
    });
    const url = `http://127.0.0.1:${hubPort}`;
    const until = async (ready: () => boolean | Promise<boolean>) => {
      for (let i = 0; i < 200; i++) {
        if (await ready()) return;
        await Bun.sleep(25);
      }
      throw new Error("timed out waiting");
    };
    try {
      await until(() => fetch(`${url}/health`).then((r) => r.ok, () => false));
      let built = false;
      const report = fetch(`${url}/report.json`).then((r) => { built = true; return r; });
      await until(() => existsSync(started));

      const asked = performance.now();
      const health = await fetch(`${url}/health`);
      const took = performance.now() - asked;
      expect(health.ok).toBe(true);
      expect(took).toBeLessThan(1000);
      expect(built).toBe(false);

      expect((await report).status).toBe(200);
    } finally {
      hub.kill();
      fake.stop(true);
      rmSync(root, { recursive: true, force: true });
    }
  }, 20_000);
});
