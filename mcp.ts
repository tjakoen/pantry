// mcp.ts: the hub's MCP endpoint, so Claude Code and Codex reach every project's PANTRY as tools.
//
// Both tools speak MCP over Streamable HTTP, so one endpoint on the hub (POST /mcp) serves every
// agent in every project at once. This is the stateless subset of that transport: each POST carries
// one JSON-RPC message and gets one JSON response, with no session id and no server-sent events.
// Nothing here needs a stream, and a stateless server cannot leak one session's state into another.
//
// The tools are reads. They resolve the caller's project from a directory (the agent passes its own
// working directory) and fetch that project's existing machine-readable surfaces from its own
// PANTRY child, so the MCP layer adds no second implementation of anything PANTRY already serves.
// The one exception is `pantry_doctor`, which runs the doctor command in the project's checkout as
// the container sees it; a worktree outside the mounted code root is invisible to it, and the tool
// says so rather than checking the wrong tree.

import { writeExplainer } from "./learn.ts";
import { END_REASONS, writeCard, type EndReason } from "./resume.ts";
import { hostname } from "node:os";
import { join } from "node:path";
import { projectFor, type HubProject, type Registry } from "./hub.ts";
import { PANTRY_PREFIX } from "./preview.ts";
import { refuseNonLoopbackBrowser, requireJson } from "./loopback-guard.ts";
import { homedir } from "node:os";
import {
  claimPlan, claimsFile, foldClaims, listClaims, loadProjectWork, readClaims, readyPlans, ttlMs, updateClaim,
  answerOwner, type ClaimView,
} from "./orchestrator.ts";

export const MCP_PROTOCOL_VERSION = "2025-06-18";

const SURFACES = ["brief", "knowledge", "decisions", "answers", "runs", "timeline", "artifacts", "map", "design", "usage", "report"] as const;

const pathArg = {
  path: { type: "string", description: "An absolute directory inside the project, normally your working directory." },
};

export const TOOLS = [
  {
    name: "pantry_projects",
    description: "List every project the PANTRY hub serves, with its path, port and whether it is answering.",
    inputSchema: { type: "object", properties: {} },
  },
  {
    name: "pantry_orient",
    description: "Read the project's alignment brief (what is in flight, what was written outside its plan, what waits on the owner, what drifted, what is next), then its llms.txt: what an agent should read first to work this project (plans, docs, standards, recent runs). Call this at the start of work in a PANTRY project.",
    inputSchema: { type: "object", properties: pathArg, required: ["path"] },
  },
  {
    name: "pantry_read",
    description: `Read one of the project's machine-readable PANTRY surfaces as JSON: ${SURFACES.join(", ")}. brief is the alignment brief, knowledge the full retrieval payload, decisions the open questions for the owner, answers the owner's recorded answers, runs the run ledger, timeline the plan timeline, artifacts the review artifacts, map the codebase mindmap, design the design/ artifacts (ERD, dictionary, DFD, flows, decisions, traceability) with their alignment rows, usage the token usage by model, plan and area.`,
    inputSchema: {
      type: "object",
      properties: { ...pathArg, surface: { type: "string", enum: [...SURFACES] } },
      required: ["path", "surface"],
    },
  },
  {
    name: "pantry_observe",
    description: "See what the owner's PANTRY window shows for this project right now: the page, its GRAIN manifest (surfaces, the verbs they accept, their readable text) and the moves it allows. Call it before pantry_act.",
    inputSchema: { type: "object", properties: pathArg, required: ["path"] },
  },
  {
    name: "pantry_act",
    description: "Move the owner's PANTRY window to something it shows: a plan, a decision, a view or a tile. Pass `to`, a surface address from pantry_observe (plan:<id>, decision:<id>, view:<name>, tile:<name>), or `href`. This is GRAIN's navigate verb and nothing else: it never answers, claims or edits. A move to something not on screen is refused with the valid moves listed.",
    inputSchema: {
      type: "object",
      properties: { ...pathArg, to: { type: "string", description: "A surface address from pantry_observe, e.g. plan:pantry-app." }, href: { type: "string", description: "A root-relative path the page links to." } },
      required: ["path"],
    },
  },
  {
    name: "pantry_next",
    description: "List the plans in this project an agent may take now (status todo, owner ai, dependencies done, no open decision blocking it, unclaimed, not snoozed by a future `resume:` date, and no `touches` path overlapping a plan another session holds), in board order, then every other todo plan with the reasons it is held. Call this before choosing work in a PANTRY project.",
    inputSchema: { type: "object", properties: pathArg, required: ["path"] },
  },
  {
    name: "pantry_claim",
    description: "Claim a ready plan before starting it, so no other session takes it. A session handed an owner answer claims it the same way with planId answer:<id>. Then set the plan's status to doing in its file. Heartbeat every 10 minutes while working.",
    inputSchema: {
      type: "object",
      properties: {
        ...pathArg, planId: { type: "string" }, sessionId: { type: "string", description: "Your session id." }, tool: { type: "string", enum: ["claude", "codex", "dsh", "opencode"] },
        model: { type: "string", description: "The model you are running as, e.g. claude-opus-5-5. Recorded so the plan's history shows which model did the work." },
        account: { type: "string", description: "Optional: the name of your harness config directory (e.g. .claude or .claude-work), which tells a personal account from a work one." },
      },
      required: ["path", "planId", "sessionId", "tool"],
    },
  },
  {
    name: "pantry_heartbeat",
    description: "Keep your claim alive. Claims expire after 30 minutes without one. The reply carries any answers the owner has recorded that no session has acted on, flagged forYourPlan when they concern this plan: read them every time.",
    inputSchema: { type: "object", properties: { ...pathArg, planId: { type: "string" }, sessionId: { type: "string" } }, required: ["path", "planId", "sessionId"] },
  },
  {
    name: "pantry_release",
    description: "End your claim: outcome done when the plan is finished (also set status: done in the plan file), released when you are handing it back unfinished. When releasing unfinished, leave a resume card (stopped, next, waitingOn, reason) so the next session, on any machine or harness, starts from it. A session ending on a usage limit passes reason limit and resumeAt. When finishing (outcome done), leave an explainer for the owner: topic, changed, why, dropped, remember.",
    inputSchema: {
      type: "object",
      properties: {
        ...pathArg, planId: { type: "string" }, sessionId: { type: "string" }, outcome: { type: "string", enum: ["done", "released"] },
        stopped: { type: "string", description: "Resume card: where the work stopped, one sentence." },
        next: { type: "string", description: "Resume card: the next concrete step." },
        waitingOn: { type: "string", description: "Resume card: what or who it waits on, or nothing." },
        reason: { type: "string", enum: ["limit", "handoff", "blocked", "other"], description: "Resume card: why the session is ending." },
        resumeAt: { type: "string", description: "Resume card: ISO time the work can continue, for reason limit." },
        topic: { type: "string", description: "Explainer, with outcome done: a short topic to group it under, e.g. hub or sync." },
        changed: { type: "string", description: "Explainer: what the plan changed, for the owner, in a sentence or two." },
        why: { type: "string", description: "Explainer: why it was done this way." },
        dropped: { type: "string", description: "Explainer: what was tried or considered and dropped." },
        remember: { type: "string", description: "Explainer: the one thing worth remembering." },
        tool: { type: "string", enum: ["claude", "codex", "dsh", "opencode"] },
        model: { type: "string" },
      },
      required: ["path", "planId", "sessionId", "outcome"],
    },
  },
  {
    name: "pantry_claims",
    description: "List active claims in this project and claims that ended in the last 24 hours.",
    inputSchema: { type: "object", properties: pathArg, required: ["path"] },
  },
  {
    name: "pantry_doctor",
    description: "Run the PANTRY doctor (kit compliance and staleness) on the project's checkout as the hub sees it. Read-only.",
    inputSchema: { type: "object", properties: pathArg, required: ["path"] },
  },
];

type Json = Record<string, unknown>;
const text = (t: string, isError = false) => ({ content: [{ type: "text", text: t }], ...(isError ? { isError: true } : {}) });

async function fetchSurface(p: HubProject, route: string): Promise<string | null> {
  for (const prefix of ["", PANTRY_PREFIX]) {
    try {
      const res = await fetch(`http://127.0.0.1:${p.port}${prefix}${route}`, { signal: AbortSignal.timeout(20_000) });
      if (res.ok) return await res.text();
    } catch { /* try the prefixed route */ }
  }
  return null;
}

/** The owner's unacked answers for a project, the ones touching `planId` first. */
export async function unreadAnswerIds(projectPath: string): Promise<string[]> {
  try {
    const { loadPantryConfig } = await import("./config.ts");
    const { readAnswerLog, unacked } = await import("./answers.ts");
    return unacked(await readAnswerLog((await loadPantryConfig(projectPath)).answersLog)).map((a) => a.id);
  } catch (e) {
    // Ids only feed a filter, so an empty list is safe here; the reply readers below say why.
    console.warn(`[pantry] could not read answers for ${projectPath}: ${e instanceof Error ? e.message : String(e)}`);
    return [];
  }
}

export async function unreadAnswers(projectPath: string, decisions: { id: string; blocks: string[] }[], planId: string, claims: Map<string, ClaimView> = new Map()): Promise<{ answers?: unknown[]; answersNote?: string }> {
  try {
    const { loadPantryConfig } = await import("./config.ts");
    const { readAnswerLog, unacked, answerHandoff, ANSWER_ROUTING } = await import("./answers.ts");
    const pending = unacked(await readAnswerLog((await loadPantryConfig(projectPath)).answersLog));
    if (!pending.length) return {};
    const rows = pending.map((a) => ({
      id: a.id,
      decision: a.request.ref,
      question: a.request.question,
      answer: a.choice,
      ...(a.notes ? { notes: a.notes } : {}),
      forYourPlan: decisions.some((d) => d.id === a.request.ref && d.blocks.includes(planId)),
      owner: answerOwner(a.id, a.request.ref, decisions.map((d) => ({ ...d, status: "open" })), claims),
      handoff: answerHandoff(a),
    })).sort((x, y) => Number(y.forYourPlan) - Number(x.forYourPlan));
    return { answers: rows, answersNote: `The owner answered these. ${ANSWER_ROUTING}` };
  } catch (e) {
    // An empty reply would read as "the owner has not answered", the one thing this reply exists to
    // tell apart from "the answers could not be read".
    const message = e instanceof Error ? e.message : String(e);
    console.warn(`[pantry] could not read answers for ${projectPath}: ${message}`);
    return { answersNote: `answers unavailable: ${message}` };
  }
}

export async function callTool(name: string, args: Json, reg: Registry, deps: {
  status: (p: HubProject) => Promise<Json>;
  cli?: string;
  home?: string;
}): Promise<Json> {
  if (name === "pantry_projects") {
    return text(JSON.stringify(await Promise.all(reg.projects.map(deps.status)), null, 2));
  }
  const dir = typeof args.path === "string" ? args.path : "";
  if (!dir) return text("Pass `path`: an absolute directory inside the project.", true);
  const p = projectFor(reg, dir);
  if (!p) return text(`No registered PANTRY project contains ${dir}. Run \`pantry register\` in the project, or check pantry_projects.`, true);

  if (name === "pantry_orient") {
    // The brief first: what is in flight, what strayed from its plan, what waits on the owner. The
    // agent reads the same account the owner sees on the home page, then the reading list.
    const [brief, body] = await Promise.all([fetchSurface(p, "/brief.txt"), fetchSurface(p, "/llms.txt")]);
    if (!brief && !body) return text(`${p.name}'s PANTRY on port ${p.port} did not answer.`, true);
    return text([brief, body].filter(Boolean).join("\n\n---\n\n"));
  }
  if (name === "pantry_observe" || name === "pantry_act") {
    const act = name === "pantry_act";
    const init: RequestInit = act
      ? { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ to: args.to, href: args.href }) }
      : {};
    // PANTRY_PREFIX first: a project with a preview proxy hands the bare path to its own app, which
    // answers 502 rather than 404 when that app is down, and the fallback would never be reached.
    for (const prefix of [PANTRY_PREFIX, ""]) {
      try {
        const res = await fetch(`http://127.0.0.1:${p.port}${prefix}/_session/${act ? "act" : "observe"}`, { ...init, signal: AbortSignal.timeout(15_000) });
        if (res.status === 404) continue;
        return text(await res.text(), !res.ok);
      } catch { /* try the prefixed route */ }
    }
    return text(`${p.name}'s PANTRY on port ${p.port} did not answer, or predates session control.`, true);
  }
  if (name === "pantry_read") {
    const surface = String(args.surface ?? "");
    if (!(SURFACES as readonly string[]).includes(surface)) return text(`surface must be one of: ${SURFACES.join(", ")}`, true);
    // The report spans every project, so it comes from the hub rather than this project's server.
    if (surface === "report") {
      try {
        const hub = await fetch(`http://127.0.0.1:${reg.hubPort ?? 4400}/report.json?days=7`, { signal: AbortSignal.timeout(30_000) });
        return hub.ok ? text(await hub.text()) : text(`the hub answered ${hub.status} for /report.json`, true);
      } catch { return text("the hub did not answer for /report.json", true); }
    }
    const body = await fetchSurface(p, `/${surface}.json`);
    return body ? text(body) : text(`${p.name} did not serve /${surface}.json (surface off, or PANTRY not answering).`, true);
  }
  if (["pantry_next", "pantry_claim", "pantry_heartbeat", "pantry_release", "pantry_claims"].includes(name)) {
    const home = deps.home ?? process.env.PANTRY_HOME ?? join(homedir(), ".pantry");
    const file = claimsFile(home, p.name);
    const { plans, decisions } = await loadProjectWork(p.path);
    const pendingIds = await unreadAnswerIds(p.path);
    const ctx = { file, project: p.name, plans, decisions, answers: pendingIds };
    const str = (k: string) => (typeof args[k] === "string" ? (args[k] as string) : "");
    const reply = (r: { ok: true; value: unknown } | { ok: false; error: string }) =>
      r.ok ? text(JSON.stringify(r.value, null, 2)) : text(r.error, true);
    if (name === "pantry_next" || name === "pantry_claims") {
      const now = Date.now();
      const doneInFile = new Set(plans.filter((x) => x.status === "done").map((x) => x.id));
      const lines = await readClaims(file);
      if (name === "pantry_claims") return text(JSON.stringify(listClaims(lines, now, ttlMs(), doneInFile), null, 2));
      return text(JSON.stringify({ project: p.name, ...readyPlans(plans, decisions, foldClaims(lines, now, ttlMs(), doneInFile)) }, null, 2));
    }
    // Claim and heartbeat replies carry the owner's unread answers. This is how an answer recorded on
    // the command center reaches a session that is already running, without PANTRY ever pushing: the
    // agent asks every ten minutes anyway, and the reply is where it finds out.
    const withAnswers = async (r: { ok: true; value: unknown } | { ok: false; error: string }, planId: string) => {
      if (!r.ok) return reply(r);
      const doneInFile = new Set(plans.filter((x) => x.status === "done").map((x) => x.id));
      const answers = await unreadAnswers(p.path, decisions, planId, foldClaims(await readClaims(file), Date.now(), ttlMs(), doneInFile));
      const card = plans.find((x) => x.id === planId)?.card;
      return text(JSON.stringify({ ...(r.value as object), ...(card ? { resumeCard: card } : {}), ...answers }, null, 2));
    };
    if (name === "pantry_claim") return withAnswers(await claimPlan(ctx, str("planId"), str("sessionId"), str("tool"), { machine: hostname(), model: str("model"), account: str("account") }), str("planId"));
    if (name === "pantry_heartbeat") return withAnswers(await updateClaim(ctx, str("planId"), str("sessionId"), "heartbeat"), str("planId"));
    const outcome = str("outcome");
    if (outcome !== "done" && outcome !== "released") return text("outcome must be done or released", true);
    const released = await updateClaim(ctx, str("planId"), str("sessionId"), outcome === "done" ? "done" : "release", outcome === "released" ? str("reason") || undefined : undefined);
    // The card is written only after the claim check passes, so a session can leave one only on a
    // plan it held, and only into that plan's own file.
    // A card needs all of its required fields. When some are given and some are not, the reply says
    // which, instead of replying like a success with nothing written.
    const missing = (need: string[]) => need.filter((k) => !str(k));
    const partial = (any: string[], need: string[]) => any.some((k) => str(k)) && missing(need).length > 0 ? missing(need) : [];
    const lacksExplainer = outcome === "done" ? partial(["changed", "why", "dropped", "remember", "topic"], ["changed", "why", "remember"]) : [];
    const lacksCard = outcome === "released" ? partial(["stopped", "next", "waitingOn", "resumeAt"], ["stopped", "next"]) : [];
    if (released.ok && lacksExplainer.length) return text(JSON.stringify({ ...(released.value as object), explainer: `skipped: missing ${lacksExplainer.join(", ")}` }, null, 2));
    if (released.ok && lacksCard.length) return text(JSON.stringify({ ...(released.value as object), card: `skipped: missing ${lacksCard.join(", ")}` }, null, 2));
    if (released.ok && outcome === "done" && str("changed") && str("why") && str("remember")) {
      const plan = plans.find((x) => x.id === str("planId"));
      if (plan?.file) {
        const by = [str("tool") || "a session", str("model") && `(${str("model")})`, `on ${hostname()}`].filter(Boolean).join(" ");
        writeExplainer(plan.file, { topic: str("topic"), changed: str("changed"), why: str("why"), dropped: str("dropped"), remember: str("remember"), at: new Date().toISOString(), by });
        return text(JSON.stringify({ ...(released.value as object), explainer: "written" }, null, 2));
      }
    }
    if (released.ok && outcome === "released" && str("stopped") && str("next")) {
      const plan = plans.find((x) => x.id === str("planId"));
      const reason = (END_REASONS as readonly string[]).includes(str("reason")) ? (str("reason") as EndReason) : "other";
      if (plan?.file) {
        const by = [str("tool") || "a session", str("model") && `(${str("model")})`, `on ${hostname()}`].filter(Boolean).join(" ");
        writeCard(plan.file, { stopped: str("stopped"), next: str("next"), waitingOn: str("waitingOn"), reason, ...(str("resumeAt") ? { resumeAt: str("resumeAt") } : {}), at: new Date().toISOString(), by });
        return text(JSON.stringify({ ...(released.value as object), card: "written" }, null, 2));
      }
    }
    return reply(released);
  }
  if (name === "pantry_doctor") {
    const proc = Bun.spawn(["bun", deps.cli ?? join(import.meta.dir, "cli.ts"), "doctor"], { cwd: p.path, stdout: "pipe", stderr: "pipe" });
    const timer = setTimeout(() => proc.kill(), 120_000);
    const [out, err, code] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
    clearTimeout(timer);
    return text(`${out}${err ? `\n${err}` : ""}\n(exit ${code}; checked ${p.path} as mounted in the hub)`, code !== 0 && !out);
  }
  return text(`Unknown tool: ${name}`, true);
}

/** Handle one JSON-RPC message. Returns null for a notification, which gets 202 and no body. */
export async function handleRpc(msg: Json, reg: Registry, deps: Parameters<typeof callTool>[3]): Promise<Json | null> {
  const id = msg.id ?? null;
  const method = String(msg.method ?? "");
  if (id === null || method.startsWith("notifications/")) return null;
  const ok = (result: Json) => ({ jsonrpc: "2.0", id, result });
  switch (method) {
    case "initialize":
      return ok({
        protocolVersion: MCP_PROTOCOL_VERSION,
        capabilities: { tools: {} },
        serverInfo: { name: "pantry", version: "0.1.0" },
        instructions: "PANTRY serves the owner's projects. In a PANTRY project, call pantry_orient with your working directory before starting work.",
      });
    case "ping":
      return ok({});
    case "tools/list":
      return ok({ tools: TOOLS });
    case "tools/call": {
      const params = (msg.params ?? {}) as Json;
      return ok(await callTool(String(params.name), (params.arguments ?? {}) as Json, reg, deps));
    }
    default:
      return { jsonrpc: "2.0", id, error: { code: -32601, message: `Method not found: ${method}` } };
  }
}

export async function handleMcpRequest(req: Request, reg: Registry, deps: Parameters<typeof callTool>[3]): Promise<Response> {
  if (req.method === "GET") return new Response("This endpoint does not offer a server-sent event stream.", { status: 405, headers: { Allow: "POST" } });
  if (req.method !== "POST") return new Response("Method not allowed", { status: 405 });
  // A browser page can reach this route, and the tools behind it write claim and plan files and spawn
  // a process, so refuse a foreign page before reading the body.
  const refused = refuseNonLoopbackBrowser(req) ?? requireJson(req);
  if (refused) return refused;
  let body: unknown;
  try { body = await req.json(); } catch {
    return Response.json({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "Parse error" } }, { status: 400 });
  }
  const invalid = () => Response.json({ jsonrpc: "2.0", id: null, error: { code: -32600, message: "Invalid Request" } }, { status: 400 });
  const isMsg = (m: unknown): m is Json => typeof m === "object" && m !== null && !Array.isArray(m);
  // handleRpc answers a thrown tool as a JSON-RPC error, so one bad call never becomes a bare 500.
  const safe = async (m: Json): Promise<Json | null> => {
    try { return await handleRpc(m, reg, deps); } catch (e) {
      return { jsonrpc: "2.0", id: m.id ?? null, error: { code: -32603, message: e instanceof Error ? e.message : String(e) } };
    }
  };
  if (Array.isArray(body)) {
    if (!body.length || !body.every(isMsg)) return invalid();
    // In order, one at a time: two claims in one batch must not race each other's answer reads.
    const out: Json[] = [];
    for (const m of body) { const r = await safe(m); if (r) out.push(r); }
    return out.length ? Response.json(out) : new Response(null, { status: 202 });
  }
  if (!isMsg(body)) return invalid();
  const res = await safe(body);
  return res ? Response.json(res) : new Response(null, { status: 202 });
}
