// The transport around handleRpc: what a browser page, a malformed body and a batch can do to it.
import { describe, expect, test } from "bun:test";
import { handleMcpRequest } from "./mcp.ts";

const reg = { hubPort: 4400, projects: [{ name: "site", path: "/w/site", port: 4401 }] };
const deps = { status: async (p: { name: string }) => ({ ...p, up: true }) };
const call = (id: number) => ({ jsonrpc: "2.0", id, method: "tools/call", params: { name: "pantry_projects", arguments: {} } });
const post = (body: unknown, headers: Record<string, string> = {}) =>
  new Request("http://127.0.0.1:4400/mcp", {
    method: "POST",
    headers: { "content-type": "application/json", host: "127.0.0.1:4400", ...headers },
    body: typeof body === "string" ? body : JSON.stringify(body),
  });

describe("POST /mcp trust boundary", () => {
  test("a text/plain body is refused, the shape a cross-origin page can send without a preflight", async () => {
    const res = await handleMcpRequest(post(call(1), { "content-type": "text/plain" }), reg, deps);
    expect(res.status).toBe(415);
  });
  test("a foreign Origin is refused", async () => {
    const res = await handleMcpRequest(post(call(1), { origin: "https://evil.example" }), reg, deps);
    expect(res.status).toBe(403);
  });
  test("a foreign Host is refused, which is what DNS rebinding sends", async () => {
    const res = await handleMcpRequest(post(call(1), { host: "evil.example:4400" }), reg, deps);
    expect(res.status).toBe(403);
  });
  test("a loopback Origin and an MCP client with no Origin are served", async () => {
    expect((await handleMcpRequest(post(call(1), { origin: "http://localhost:4401" }), reg, deps)).status).toBe(200);
    expect((await handleMcpRequest(post(call(1)), reg, deps)).status).toBe(200);
  });
});

describe("POST /mcp malformed bodies", () => {
  for (const body of ["null", "5", '"x"']) {
    test(`body ${body} is a JSON-RPC Invalid Request`, async () => {
      const res = await handleMcpRequest(post(body), reg, deps);
      expect(res.status).toBe(400);
      expect(((await res.json()) as { error: { code: number } }).error.code).toBe(-32600);
    });
  }
  test("invalid JSON is a parse error", async () => {
    const res = await handleMcpRequest(post("{"), reg, deps);
    expect(((await res.json()) as { error: { code: number } }).error.code).toBe(-32700);
  });
  test("a tool that throws becomes a JSON-RPC internal error, not a bare 500", async () => {
    const boom = { status: async () => { throw new Error("status blew up"); } };
    const res = await handleMcpRequest(post(call(7)), reg, boom);
    const j = (await res.json()) as { id: number; error: { code: number; message: string } };
    expect(j.id).toBe(7);
    expect(j.error.code).toBe(-32603);
    expect(j.error.message).toContain("status blew up");
  });
  test("a batch answers in request order", async () => {
    const res = await handleMcpRequest(post([call(1), call(2), call(3)]), reg, deps);
    expect(((await res.json()) as { id: number }[]).map((r) => r.id)).toEqual([1, 2, 3]);
  });
  test("a notification-only body is 202 with no body", async () => {
    const res = await handleMcpRequest(post({ jsonrpc: "2.0", method: "notifications/initialized" }), reg, deps);
    expect(res.status).toBe(202);
  });
  test("GET is 405", async () => {
    expect((await handleMcpRequest(new Request("http://127.0.0.1:4400/mcp"), reg, deps)).status).toBe(405);
  });
});
