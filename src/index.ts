import OAuthProvider from "@cloudflare/workers-oauth-provider";
import { routeAgentRequest } from "agents";
import type { Env, RunJob } from "./types";
import { authorize, completeLogin, logout, startLogin, startMcpAuthorize } from "./lib/auth";
import { errorResponse, json } from "./lib/http";
import { handleApiRequest } from "./api/router";
import { handleMcp } from "./mcp/server";
import { landingResponse } from "./landing";
import { handleA2a } from "./a2a/handler";

export { WorkerDeveloperOrchestrator } from "./agents/orchestrator";
export { WorkerProjectAgent } from "./agents/project";
export { BuilderAgent, ReviewerAgent, TesterAgent, ResearcherAgent, OptimizerAgent } from "./agents/specialists";
export { DevelopmentWorkflow } from "./workflows/development";
export { SandboxV1 } from "./sandbox/class";
// S3Mount assina as requisições do bucket montado por este entrypoint (ctx.exports.S3Gateway).
export { S3Gateway } from "@cloudflare/sandbox";
export { CodemodeRuntime } from "@cloudflare/codemode";
export { WdwRPC } from "./rpc";

async function fetchHandler(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
  const url = new URL(request.url);
  if (request.method === "GET" && url.pathname === "/health") {
    return json({ ok: true, name: "WorkerDeveloper", worker: "wdw", mcp: "WDW Code Mode", tool: "code" });
  }
  if (request.method === "GET" && url.pathname === "/login") return startLogin(request, env);
  if (request.method === "GET" && url.pathname === "/authorize") return startMcpAuthorize(request, env);
  if (request.method === "GET" && url.pathname === "/callback") return completeLogin(request, env);
  if (request.method === "GET" && url.pathname === "/logout") return logout();

  if (url.pathname.startsWith("/agents/") && url.pathname.endsWith("/callback")) {
    return (await routeAgentRequest(request, env)) ?? new Response("Not found", { status: 404 });
  }
  if (url.pathname === "/mcp") return handleMcp(request, env, ctx);
  // A2A (Gemini Enterprise): token OAuth do Google conferido no próprio handler.
  if (url.pathname === "/a2a" || url.pathname.startsWith("/a2a/") || url.pathname === "/.well-known/agent-card.json") return handleA2a(request, env, ctx);
  if (url.pathname.startsWith("/v1/")) return handleApiRequest(request, env);

  await authorize(request, env);
  return (await routeAgentRequest(request, env)) ?? new Response("Not found", { status: 404 });
}

async function queueHandler(batch: MessageBatch<RunJob>, env: Env) {
  const statements = batch.messages.map((message) =>
    env.CONTROL.prepare(
      "INSERT INTO run_events(run_id,event_type,payload_json,created_at) VALUES (?1,?2,?3,?4)",
    ).bind(message.body.runId, message.body.type, JSON.stringify(message.body), message.body.at),
  );
  if (statements.length) await env.CONTROL.batch(statements);
  batch.ackAll();
}

/** Rotas públicas, login ES/ID e API /v1 (sessão HTTP). */
const defaultHandler = {
  async fetch(request: Request, env: Env, ctx: ExecutionContext) {
    try {
      return await fetchHandler(request, env, ctx);
    } catch (error) {
      return errorResponse(error);
    }
  },
};

/** /mcp: só chega aqui com token OAuth válido; ctx.props traz o e-mail do ES/ID. */
const apiHandler = {
  fetch(request: Request, env: Env, ctx: ExecutionContext) {
    return handleMcp(request, env, ctx);
  },
};

// Configuração idêntica à de produção. A tipagem 1.1.0 pede resourceMetadata, mas o provider funciona sem ele.
const provider = new OAuthProvider({
  apiRoute: "/mcp",
  apiHandler,
  defaultHandler,
  authorizeEndpoint: "/authorize",
  tokenEndpoint: "/token",
  clientRegistrationEndpoint: "/register",
} as unknown as ConstructorParameters<typeof OAuthProvider<Env>>[0]);

export default {
  fetch: (request: Request, env: Env, ctx: ExecutionContext) => landingResponse(request, env) ?? provider.fetch(request, env, ctx),
  queue: queueHandler,
};
