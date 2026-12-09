// The hub's browser-facing POST routes must refuse a page from another origin.
import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { runHub, writeRegistry } from "./hub.ts";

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
