// The hub's /open/<project> and /report routes. A malformed percent escape is a client error, not a
// crash; an unknown project is a 404; and building a report never stalls the rest of the hub.
import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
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
