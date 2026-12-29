// The hub's browser-facing POST routes must refuse a page from another origin.
import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { hungAfter, runHub, WATCH_FAILURES, writeRegistry } from "./hub.ts";

const dir = mkdtempSync(join(tmpdir(), "pantry-hub-guard-"));
const file = join(dir, "hub.json");
const port = 47000 + Math.floor(Math.random() * 1000);
process.env.PANTRY_HOME = dir;
writeRegistry({ hubPort: port, projects: [] }, file);
const server = await runHub({ file });
afterAll(() => { server.stop(true); });

describe("hub POST /launch", () => {
  test("a foreign Origin is refused before anything opens", async () => {
    const res = await fetch(`http://127.0.0.1:${port}/launch`, { method: "POST", headers: { origin: "https://evil.example" } });
    expect(res.status).toBe(403);
  });
  test("a foreign Host is refused", async () => {
    const res = await fetch(`http://127.0.0.1:${port}/launch`, { method: "POST", headers: { host: "evil.example" } });
    expect(res.status).toBe(403);
  });
});

describe("hub reads", () => {
  test("a rebound page's Host is refused on every route", async () => {
    for (const path of ["/health", "/report.json", "/", "/theme.json"]) {
      const res = await fetch(`http://127.0.0.1:${port}${path}`, { headers: { host: "evil.example" } });
      expect(res.status).toBe(403);
    }
  });
  test("/health reports the hub's own CPU time", async () => {
    const body = await (await fetch(`http://127.0.0.1:${port}/health`)).json() as { cpuSeconds: number; uptimeSeconds: number };
    expect(typeof body.cpuSeconds).toBe("number");
    expect(typeof body.uptimeSeconds).toBe("number");
  });
});

test("a child is restarted only after enough silent probes in a row", () => {
  const seen = new Map<string, number>();
  for (let i = 1; i < WATCH_FAILURES; i++) expect(hungAfter(seen, "a", false)).toBe(false);
  expect(hungAfter(seen, "a", true)).toBe(false);
  for (let i = 1; i < WATCH_FAILURES; i++) expect(hungAfter(seen, "a", false)).toBe(false);
  expect(hungAfter(seen, "a", false)).toBe(true);
});
