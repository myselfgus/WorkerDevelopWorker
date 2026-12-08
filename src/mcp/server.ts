import { DynamicWorkerExecutor } from "@cloudflare/codemode";
import { codeMcpServer, type RequestOptions } from "@cloudflare/codemode/mcp";
import { McpServer, ResourceTemplate } from "@modelcontextprotocol/sdk/server/mcp.js";
import { createLegacyMcpHandler } from "agents/mcp";
import { z } from "zod";
import type { Env, RequestActor } from "../types";
import { responseValue } from "../lib/http";
import { handleApiRequest } from "../api/router";
import { MODELS, SPECIALIST_ROLES, type SpecialistRole } from "../models";
import { CLAUDE_CODE_MODELOS } from "../lib/claude-code";
import { anotacoesAlias, entradaNoMcp, PREFIXO_ALIAS, type FerramentaAlias } from "../agents/alias";

const MODEL_IDS = MODELS.map((m) => m.id) as [string, ...string[]];

function internalRequest(options: RequestOptions): Request {
  const url = new URL(options.path, "https://wdw.internal");
  for (const [key, value] of Object.entries(options.query ?? {})) {
    if (value !== undefined) url.searchParams.set(key, String(value));
  }
  const headers = new Headers();
  let body: BodyInit | undefined;
  if (options.body !== undefined) {
    if (options.rawBody && typeof options.body === "string") {
      body = options.body;
      headers.set("content-type", options.contentType ?? "application/octet-stream");
    } else {
      body = JSON.stringify(options.body);
      headers.set("content-type", options.contentType ?? "application/json");
    }
  }
  return new Request(url, { method: options.method, headers, body });
}

/** Chama a API /v1 internamente, já com o ator autenticado pelo OAuth do MCP. */
export async function invokeWdwApi(options: RequestOptions, env: Env, actor: RequestActor): Promise<unknown> {
  const response = await handleApiRequest(internalRequest(options), env, actor);
  const value = await responseValue(response);
  if (!response.ok) {
    const message = typeof value === "object" && value && "error" in value ? String(value.error) : `HTTP ${response.status}`;
    throw new Error(message);
  }
  return value;
}

const textResult = (value: unknown) => ({ content: [{ type: "text" as const, text: JSON.stringify(value) }] });

function createWdwToolServer(env: Env, actor: RequestActor): McpServer {
  const server = new McpServer({ name: "WDW operations", version: env.WDW_VERSION });
  const call = async (method: RequestOptions["method"], path: string, body?: unknown, query?: RequestOptions["query"]) =>
    textResult(await invokeWdwApi({ method, path, body, query }, env, actor));

  server.registerTool(
    "platformStatus",
    { description: "Inspect WDW production health, bindings, execution services, and MCP capabilities.", annotations: { readOnlyHint: true, openWorldHint: false } },
    () => call("GET", "/v1/status"),
  );
  server.registerTool(
    "cloudflareSearch",
    {
      description: "Search the global Cloudflare OpenAPI specification with JavaScript. Use before cloudflareExecute when an API shape is unknown.",
      inputSchema: { code: z.string().min(1) },
      annotations: { readOnlyHint: true, openWorldHint: true },
    },
    ({ code }) => call("POST", "/v1/cloudflare/search", { code }),
  );
  server.registerTool(
    "cloudflareExecute",
    {
      description: "Execute JavaScript against the authenticated global Cloudflare API MCP after discovering the endpoint with cloudflareSearch.",
      inputSchema: { code: z.string().min(1) },
      annotations: { openWorldHint: true },
    },
    ({ code }) => call("POST", "/v1/cloudflare/execute", { code }),
  );
  server.registerTool(
    "cloudflareConnectionStatus",
    { description: "Inspect the WDW connection to the global Cloudflare API MCP.", annotations: { readOnlyHint: true, openWorldHint: true } },
    () => call("GET", "/v1/cloudflare/status"),
  );
  server.registerTool(
    "connectCloudflare",
    { description: "Start or refresh the WDW OAuth connection to the global Cloudflare API MCP.", annotations: { openWorldHint: true } },
    () => call("POST", "/v1/cloudflare/connect"),
  );
  server.registerTool(
    "listProjects",
    { description: "List complete multi-file Worker projects managed by WDW.", annotations: { readOnlyHint: true, openWorldHint: false } },
    () => call("GET", "/v1/projects"),
  );
  server.registerTool(
    "createProject",
    {
      description: "Create a complete multi-file Worker project with persistent source and an owner agent.",
      inputSchema: {
        slug: z.string().regex(/^[a-z0-9][a-z0-9-]{1,62}[a-z0-9]$/),
        displayName: z.string().min(1),
        workerName: z.string().optional(),
        sourceMode: z.enum(["r2", "git", "hybrid"]).optional(),
      },
      annotations: { idempotentHint: true, openWorldHint: false },
    },
    (input) => call("POST", "/v1/projects", input),
  );

  const projectId = z.string().min(1).describe("WDW project ID");
  const runId = z.string().min(1).describe("WDW development run ID");

  server.registerTool(
    "getProject",
    { description: "Read project identity, target Worker, source mode, owner agent, and architecture.", inputSchema: { projectId }, annotations: { readOnlyHint: true, openWorldHint: false } },
    ({ projectId: id }) => call("GET", `/v1/projects/${encodeURIComponent(id)}`),
  );
  server.registerTool(
    "getProjectContext",
    { description: "Recover a project manifest, binding inventory, architecture, and complete source tree in one call.", inputSchema: { projectId }, annotations: { readOnlyHint: true, openWorldHint: false } },
    ({ projectId: id }) => call("GET", `/v1/projects/${encodeURIComponent(id)}/context`),
  );
  server.registerTool(
    "listProjectResources",
    { description: "List production Cloudflare resources and environment-specific bindings registered for a project.", inputSchema: { projectId }, annotations: { readOnlyHint: true, openWorldHint: false } },
    ({ projectId: id }) => call("GET", `/v1/projects/${encodeURIComponent(id)}/resources`),
  );
  server.registerTool(
    "upsertProjectResource",
    {
      description: "Register or update one Cloudflare resource binding in a project manifest.",
      inputSchema: {
        projectId,
        bindingName: z.string().regex(/^[A-Z_][A-Z0-9_]{0,127}$/),
        resourceType: z.enum([
          "ai", "agent_memory", "browser", "d1", "durable_object_namespace", "hyperdrive", "kv_namespace",
          "queue", "r2_bucket", "secrets_store_secret", "service", "vectorize", "worker_loader", "workflow",
        ]),
        resourceId: z.string().nullable().optional(),
        environment: z.string().optional(),
        config: z.record(z.string(), z.unknown()).optional(),
      },
      annotations: { idempotentHint: true, openWorldHint: false },
    },
    ({ projectId: id, ...body }) => call("PUT", `/v1/projects/${encodeURIComponent(id)}/resources`, body),
  );
  server.registerTool(
    "listProjectTree",
    {
      description: "List the source tree of main, or of a run branch, from the project's Cloudflare Artifacts repository (path, git hash, mode, commit).",
      inputSchema: { projectId, prefix: z.string().optional(), runId: z.string().optional() },
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    ({ projectId: id, prefix, runId: run }) => call("GET", `/v1/projects/${encodeURIComponent(id)}/tree`, undefined, { prefix, runId: run }),
  );
  server.registerTool(
    "readProjectFile",
    {
      description: "Read a UTF-8 file from main, or from a run branch, in the project's Cloudflare Artifacts repository.",
      inputSchema: { projectId, path: z.string().min(1), runId: z.string().optional() },
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    ({ projectId: id, path, runId: run }) => call("GET", `/v1/projects/${encodeURIComponent(id)}/files`, undefined, { path, runId: run }),
  );
  server.registerTool(
    "writeProjectFile",
    {
      description: "Create or replace a file and commit it: on the run branch when runId is given, otherwise on main (a push to main builds and deploys the Worker).",
      inputSchema: { projectId, path: z.string().min(1), content: z.string(), contentType: z.string().optional(), runId: z.string().optional() },
      annotations: { idempotentHint: true, openWorldHint: false },
    },
    ({ projectId: id, ...body }) => call("PUT", `/v1/projects/${encodeURIComponent(id)}/files`, body),
  );
  server.registerTool(
    "createDevelopmentRun",
    { description: "Create a development run: a branch run/<id> from main, with its own folder in the project computer, made the active run of the project agent.", inputSchema: { projectId, intent: z.string().min(1) }, annotations: { openWorldHint: false } },
    ({ projectId: id, intent }) => call("POST", `/v1/projects/${encodeURIComponent(id)}/runs`, { intent }),
  );
  server.registerTool(
    "getDevelopmentRun",
    { description: "Inspect the durable state and outputs of a WDW development run.", inputSchema: { runId }, annotations: { readOnlyHint: true, openWorldHint: false } },
    ({ runId: id }) => call("GET", `/v1/runs/${encodeURIComponent(id)}`),
  );
  server.registerTool(
    "commitDevelopmentRun",
    { description: "Merge the run branch into main (the push to main builds and deploys the Worker), mirror main to GitHub, copy main to R2 and record a release in D1.", inputSchema: { runId }, annotations: { idempotentHint: true, openWorldHint: false } },
    ({ runId: id }) => call("POST", `/v1/runs/${encodeURIComponent(id)}/commit`),
  );
  server.registerTool(
    "cancelDevelopmentRun",
    { description: "Cancel an active WDW development run.", inputSchema: { runId }, annotations: { destructiveHint: true, idempotentHint: true, openWorldHint: false } },
    ({ runId: id }) => call("POST", `/v1/runs/${encodeURIComponent(id)}/cancel`),
  );
  server.registerTool(
    "executeProjectCommand",
    {
      description: "Run a shell command in the project computer, in the clone of main or in a run folder. With syncBack (default) the changes are committed and pushed to Artifacts; on main this builds and deploys the Worker.",
      inputSchema: {
        projectId,
        command: z.string().min(1),
        runId: z.string().optional(),
        cwd: z.string().optional(),
        timeoutMs: z.number().int().min(1e3).max(18e5).optional(),
        syncBack: z.boolean().optional(),
        acknowledgeRisk: z.literal(true),
      },
      annotations: { openWorldHint: true },
    },
    ({ projectId: id, ...body }) => call("POST", `/v1/projects/${encodeURIComponent(id)}/sandbox/exec`, body),
  );
  server.registerTool(
    "recallProjectMemory",
    { description: "Recall architectural decisions and project experience from the project's Agent Memory profile.", inputSchema: { projectId, query: z.string().min(1) }, annotations: { readOnlyHint: true, openWorldHint: false } },
    ({ projectId: id, query }) => call("POST", `/v1/projects/${encodeURIComponent(id)}/memory/recall`, { query }),
  );
  server.registerTool(
    "rememberProjectDecision",
    {
      description: "Persist an explicit architectural or operational decision in the project's Agent Memory profile.",
      inputSchema: { projectId, content: z.string().min(1), sessionId: z.string().optional() },
      annotations: { openWorldHint: false },
    },
    ({ projectId: id, content, sessionId }) => call("POST", `/v1/projects/${encodeURIComponent(id)}/memory/remember`, { content, sessionId }),
  );
  server.registerTool(
    "delegateProjectTask",
    {
      description: "Start a specialist subagent (builder, reviewer, tester, researcher or optimizer) on the project's active run. Returns a task id at once; the result arrives when the subagent finishes.",
      inputSchema: { projectId, role: z.enum(["builder", "reviewer", "tester", "researcher", "optimizer"]), brief: z.string().min(1) },
      annotations: { openWorldHint: false },
    },
    ({ projectId: id, role, brief }) => call("POST", `/v1/projects/${encodeURIComponent(id)}/agents/delegate`, { role, brief }),
  );
  server.registerTool(
    "getDelegationTask",
    { description: "Status and result of a specialist task started by delegateProjectTask.", inputSchema: { projectId, taskId: z.string().min(1) }, annotations: { readOnlyHint: true, openWorldHint: false } },
    ({ projectId: id, taskId }) => call("GET", `/v1/projects/${encodeURIComponent(id)}/agents/tasks/${encodeURIComponent(taskId)}`),
  );
  server.registerTool(
    "submitAgentMessage",
    {
      description: "Send a request to the project agent without waiting. Returns submissionId at once; the turn runs in the background (one conversation per active run). Follow it with getAgentSubmission.",
      inputSchema: { projectId, message: z.string().min(1) },
      annotations: { openWorldHint: true },
    },
    ({ projectId: id, message }) => call("POST", `/v1/projects/${encodeURIComponent(id)}/agent/submissions`, { message }),
  );
  server.registerTool(
    "getAgentSubmission",
    {
      description: "Status of a request sent with submitAgentMessage: pending/running/completed/error, the agent's reply when done, and progress of the latest turn (steps, tools, tokens input/cache/output).",
      inputSchema: { projectId, submissionId: z.string().min(1) },
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    ({ projectId: id, submissionId }) => call("GET", `/v1/projects/${encodeURIComponent(id)}/agent/submissions/${encodeURIComponent(submissionId)}`),
  );
  server.registerTool(
    "askProjectAgent",
    {
      description: "Send a request to the project agent and wait for the reply. Long turns exceed the Code Mode time limit: prefer submitAgentMessage + getAgentSubmission.",
      inputSchema: { projectId, message: z.string().min(1) },
      annotations: { openWorldHint: true },
    },
    ({ projectId: id, message }) => call("POST", `/v1/projects/${encodeURIComponent(id)}/agent/messages`, { message }),
  );
  server.registerTool(
    "getAgentStatus",
    { description: "Project agent state: project, active run, conversation run and models.", inputSchema: { projectId }, annotations: { readOnlyHint: true, openWorldHint: false } },
    ({ projectId: id }) => call("GET", `/v1/projects/${encodeURIComponent(id)}/agent`),
  );
  server.registerTool(
    "listModels",
    { description: "Models of the project agent and of each specialist role, and the model catalog.", inputSchema: { projectId }, annotations: { readOnlyHint: true, openWorldHint: false } },
    ({ projectId: id }) => call("GET", `/v1/projects/${encodeURIComponent(id)}/models`),
  );
  server.registerTool(
    "setModel",
    {
      description: "Set the model of the project agent, or of one specialist role when role is given. Changing the agent's model starts a new conversation on its next request (memory files carry over).",
      inputSchema: { projectId, model: z.enum(MODEL_IDS), role: z.enum(SPECIALIST_ROLES as [SpecialistRole, ...SpecialistRole[]]).optional() },
      annotations: { idempotentHint: true, openWorldHint: false },
    },
    ({ projectId: id, model, role }) => call("PUT", `/v1/projects/${encodeURIComponent(id)}/models`, role ? { role, model } : { model }),
  );
  server.registerTool(
    "listRuns",
    { description: "Development runs of a project, newest first.", inputSchema: { projectId, limit: z.number().int().min(1).max(200).optional() }, annotations: { readOnlyHint: true, openWorldHint: false } },
    ({ projectId: id, limit }) => call("GET", `/v1/projects/${encodeURIComponent(id)}/runs`, undefined, { limit: limit ? String(limit) : undefined }),
  );
  server.registerTool(
    "getRunDiff",
    { description: "Diff of a run branch against main.", inputSchema: { runId }, annotations: { readOnlyHint: true, openWorldHint: false } },
    ({ runId: id }) => call("GET", `/v1/runs/${encodeURIComponent(id)}/diff`),
  );
  server.registerTool(
    "getDeployStatus",
    { description: "Latest Workers Builds and deployments of the project's Worker.", inputSchema: { projectId }, annotations: { readOnlyHint: true, openWorldHint: true } },
    ({ projectId: id }) => call("GET", `/v1/projects/${encodeURIComponent(id)}/deploys`),
  );
  server.registerTool(
    "listAgentTools",
    { description: "Tools of the project agent (name, description, JSON Schema), to act as the agent with callAgentTool.", inputSchema: { projectId }, annotations: { readOnlyHint: true, openWorldHint: false } },
    ({ projectId: id }) => call("GET", `/v1/projects/${encodeURIComponent(id)}/agent/tools`),
  );
  server.registerTool(
    "callAgentTool",
    {
      description: "Run one of the project agent's tools inside the agent, on its active run, with the agent's rules (commit on the run branch, lock while Claude Code runs).",
      inputSchema: { projectId, name: z.string().regex(/^[a-z_]+$/), input: z.record(z.string(), z.unknown()).optional() },
      annotations: { openWorldHint: true },
    },
    ({ projectId: id, name, input }) => call("POST", `/v1/projects/${encodeURIComponent(id)}/agent/tools/${encodeURIComponent(name)}`, { input: input ?? {} }),
  );
  server.registerTool(
    "getAgentInstructions",
    { description: "The project agent's instructions, current run and short project memory (projeto.md, estado.md), to act as the agent.", inputSchema: { projectId }, annotations: { readOnlyHint: true, openWorldHint: false } },
    ({ projectId: id }) => call("GET", `/v1/projects/${encodeURIComponent(id)}/agent/instructions`),
  );
  server.registerTool(
    "startClaudeCode",
    {
      description: "Start Claude Code (claude -p) in a run folder of the project computer (the active run when runId is omitted). Returns jobId at once; follow with getClaudeCode, which commits to the run branch when it finishes.",
      inputSchema: { projectId, prompt: z.string().min(1), runId: z.string().optional(), model: z.enum(CLAUDE_CODE_MODELOS).optional(), session: z.string().optional() },
      annotations: { openWorldHint: true },
    },
    ({ projectId: id, ...body }) => call("POST", `/v1/projects/${encodeURIComponent(id)}/claude-code`, body),
  );
  server.registerTool(
    "getClaudeCode",
    {
      description: "Status of a Claude Code job: running, or its reply, session, cost and tokens when finished (plus the commit on the run branch).",
      inputSchema: { projectId, jobId: z.string().regex(/^cc-[a-z0-9]{10}$/) },
      annotations: { openWorldHint: false },
    },
    ({ projectId: id, jobId }) => call("GET", `/v1/projects/${encodeURIComponent(id)}/claude-code/${encodeURIComponent(jobId)}`),
  );
  return server;
}

/**
 * Ferramentas diretas, ao lado da ferramenta code: o dia a dia com o agente do projeto sem escrever código.
 * Todas passam pela mesma API /v1 (e pelos mesmos spans) que a ferramenta code usa.
 */
function registerDirectTools(server: McpServer, env: Env, actor: RequestActor): void {
  const call = async (method: RequestOptions["method"], path: string, body?: unknown, query?: RequestOptions["query"]) =>
    textResult(await invokeWdwApi({ method, path, body, query }, env, actor));
  const projeto = z.string().min(1).describe("Slug ou ID do projeto no WDW");
  const p = (id: string) => `/v1/projects/${encodeURIComponent(id)}`;

  server.registerTool(
    "projetos",
    { description: "Lista os projetos do WDW (slug, nome, Worker).", annotations: { readOnlyHint: true, openWorldHint: false } },
    () => call("GET", "/v1/projects"),
  );
  server.registerTool(
    "pedir",
    {
      description:
        "Manda um pedido ao agente do projeto, que coordena o trabalho (subagentes, Claude Code, consultor Opus) e não espera a resposta: devolve submissionId na hora. Acompanhe com andamento. A conversa é a do run ativo.",
      inputSchema: { projeto, mensagem: z.string().min(1) },
      annotations: { openWorldHint: true },
    },
    ({ projeto: id, mensagem }) => call("POST", `${p(id)}/agent/submissions`, { message: mensagem }),
  );
  server.registerTool(
    "andamento",
    {
      description: "Estado de um pedido feito com pedir: pending, running, completed ou error; a resposta do agente quando terminou; e o andamento do turno (passos, ferramentas, tokens de entrada, cache e saída).",
      inputSchema: { projeto, submissionId: z.string().min(1) },
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    ({ projeto: id, submissionId }) => call("GET", `${p(id)}/agent/submissions/${encodeURIComponent(submissionId)}`),
  );
  server.registerTool(
    "modelos",
    { description: "Modelo do agente do projeto, de cada papel de subagente e o catálogo de modelos.", inputSchema: { projeto }, annotations: { readOnlyHint: true, openWorldHint: false } },
    ({ projeto: id }) => call("GET", `${p(id)}/models`),
  );
  server.registerTool(
    "definir_modelo",
    {
      description: "Define o modelo do agente do projeto ou, com papel, de um subagente. Trocar o modelo do agente começa conversa nova no próximo pedido (os arquivos de memória continuam).",
      inputSchema: { projeto, modelo: z.enum(MODEL_IDS), papel: z.enum(SPECIALIST_ROLES as [SpecialistRole, ...SpecialistRole[]]).optional() },
      annotations: { idempotentHint: true, openWorldHint: false },
    },
    ({ projeto: id, modelo, papel }) => call("PUT", `${p(id)}/models`, papel ? { role: papel, model: modelo } : { model: modelo }),
  );
  server.registerTool(
    "diff_do_run",
    { description: "Diff do branch de um run contra main.", inputSchema: { runId: z.string().min(1) }, annotations: { readOnlyHint: true, openWorldHint: false } },
    ({ runId }) => call("GET", `/v1/runs/${encodeURIComponent(runId)}/diff`),
  );
  server.registerTool(
    "claude_code",
    {
      description:
        "Roda o Claude Code (claude -p) direto na pasta de um run, no computador do projeto (o run ativo se runId não vier). Devolve jobId na hora; acompanhe com claude_code_andamento, que faz o commit no branch do run quando termina. Passe sessao para continuar uma conversa anterior com ele.",
      inputSchema: { projeto, tarefa: z.string().min(1), runId: z.string().optional(), modelo: z.enum(CLAUDE_CODE_MODELOS).optional(), sessao: z.string().optional() },
      annotations: { openWorldHint: true },
    },
    ({ projeto: id, tarefa, runId, modelo, sessao }) => call("POST", `${p(id)}/claude-code`, { prompt: tarefa, runId, model: modelo, session: sessao }),
  );
  server.registerTool(
    "claude_code_andamento",
    {
      description: "Estado de um job do Claude Code: rodando, ou a resposta, a sessão, o custo e os tokens quando terminou (e o commit no branch do run).",
      inputSchema: { projeto, jobId: z.string().regex(/^cc-[a-z0-9]{10}$/) },
      annotations: { openWorldHint: false },
    },
    ({ projeto: id, jobId }) => call("GET", `${p(id)}/claude-code/${encodeURIComponent(jobId)}`),
  );
}

const jsonContent = (uri: string, value: unknown) => ({
  contents: [{ uri, mimeType: "application/json", text: JSON.stringify(value, null, 2) }],
});

function registerWdwContent(server: McpServer, env: Env, actor: RequestActor): void {
  server.registerResource(
    "wdw-platform",
    "wdw://platform/overview",
    { title: "WDW platform overview", description: "Live production identity, capabilities, connected Cloudflare services, and MCP surface.", mimeType: "application/json" },
    async (uri) => jsonContent(uri.href, await invokeWdwApi({ method: "GET", path: "/v1/status" }, env, actor)),
  );
  server.registerResource(
    "wdw-projects",
    "wdw://projects/index",
    { title: "WDW project index", description: "Live index of complete Worker projects managed by WDW.", mimeType: "application/json" },
    async (uri) => jsonContent(uri.href, await invokeWdwApi({ method: "GET", path: "/v1/projects" }, env, actor)),
  );
  server.registerResource(
    "wdw-workspace-conventions",
    "wdw://platform/workspace-conventions",
    { title: "WDW workspace conventions", description: "Canonical source, worktree, run, release, resource, and deployment semantics.", mimeType: "application/json" },
    async (uri) =>
      jsonContent(uri.href, {
        sourceOfTruth: "Complete multi-file project source in the project's Cloudflare Artifacts repository (namespace myselfgus, repository = project slug). Branch main is the official source and a push to main builds and deploys the Worker (Workers Builds). Never assume a one-file Worker.",
        copies: "main is mirrored to a private GitHub repository and copied to R2 (wdw-workspaces, projects/<slug>/source/current). Neither copy is the source of truth.",
        projectState: "D1 (wdw-control) stores project, run, resource, release, and event metadata.",
        worktrees: "Every development run has its own branch run/<id> and folder in the project computer before any change. Builder, tester and optimizer subagents work on agent/<id> branches that are merged into the run.",
        execution: "Code Mode uses Worker Loader for fast isolated JavaScript orchestration; Sandbox provides filesystem, terminal, dependency, build, and coding-agent execution.",
        memory: "Each project has a persistent owner agent and a distinct Agent Memory profile for decisions and experience.",
        release: "Commit merges the run branch into main, which builds and deploys the Worker, then mirrors to GitHub, copies main to R2 and records a release in D1 with the commit hash.",
        identity: "The MCP endpoint uses ES/ID OAuth; downstream Cloudflare credentials remain in trusted host code.",
        productionEndpoint: `${env.WORKER_URL}/mcp`,
      }),
  );
  server.registerResource(
    "wdw-project-context",
    new ResourceTemplate("wdw://projects/{projectId}/context", {
      list: async () => {
        const index = (await invokeWdwApi({ method: "GET", path: "/v1/projects" }, env, actor)) as {
          projects?: Array<{ id: string; displayName?: string; display_name?: string }>;
        };
        return {
          resources: (index.projects ?? []).map((p) => ({
            name: p.displayName ?? p.display_name ?? p.id,
            uri: `wdw://projects/${encodeURIComponent(p.id)}/context`,
            mimeType: "application/json",
            description: "Complete WDW project context",
          })),
        };
      },
    }),
    { title: "WDW project context", description: "Manifest, architecture, binding inventory, and source tree for one project.", mimeType: "application/json" },
    async (uri, variables) => {
      const id = String(variables.projectId);
      return jsonContent(uri.href, await invokeWdwApi({ method: "GET", path: `/v1/projects/${encodeURIComponent(id)}/context` }, env, actor));
    },
  );
  server.registerResource(
    "wdw-project-tree",
    new ResourceTemplate("wdw://projects/{projectId}/tree", { list: undefined }),
    { title: "WDW project source tree", description: "Complete current multi-file source tree for one WDW project.", mimeType: "application/json" },
    async (uri, variables) => {
      const id = String(variables.projectId);
      return jsonContent(uri.href, await invokeWdwApi({ method: "GET", path: `/v1/projects/${encodeURIComponent(id)}/tree` }, env, actor));
    },
  );

  server.registerPrompt(
    "build-worker",
    {
      title: "Build or evolve a Worker",
      description: "Use WDW Code Mode to create or evolve a complete production Worker project.",
      argsSchema: { objective: z.string().min(1), projectId: z.string().optional(), constraints: z.string().optional() },
    },
    ({ objective, projectId, constraints }) => ({
      messages: [{
        role: "user",
        content: {
          type: "text",
          text: `Use the WDW code tool to ${projectId ? `work on project ${projectId}` : "create the appropriate complete Worker project"}. Objective: ${objective}.${constraints ? ` Constraints: ${constraints}.` : ""} Recover existing context and memory first when a project exists. Work in an isolated run, treat the full source tree and bindings as one unit, use the Sandbox when filesystem or build execution is required, and finish with a production-ready release.`,
        },
      }],
    }),
  );
  server.registerPrompt(
    "inspect-and-fix-worker",
    {
      title: "Inspect and fix a Worker",
      description: "Recover the complete project and resolve a production Worker issue without reducing it to one file.",
      argsSchema: { projectId: z.string().min(1), issue: z.string().min(1) },
    },
    ({ projectId, issue }) => ({
      messages: [{
        role: "user",
        content: {
          type: "text",
          text: `Use the WDW code tool for project ${projectId}. Recover project context, resources, source tree, recent run state, and relevant Agent Memory. Investigate this issue: ${issue}. Make the smallest coherent multi-file change in an isolated run, preserve bindings and stateful resources, build it in the Sandbox, then prepare the production release.`,
        },
      }],
    }),
  );
  server.registerPrompt(
    "deploy-worker",
    {
      title: "Deploy a Worker release",
      description: "Prepare and execute a production deployment with live Cloudflare verification.",
      argsSchema: { projectId: z.string().min(1), releaseIntent: z.string().optional() },
    },
    ({ projectId, releaseIntent }) => ({
      messages: [{
        role: "user",
        content: {
          type: "text",
          text: `Use the WDW code tool to deploy project ${projectId} to production${releaseIntent ? ` for: ${releaseIntent}` : ""}. Recover the complete committed source and resource inventory, inspect the current Cloudflare API schema before mutations, preserve Durable Object identity and bindings, deploy through the authenticated Cloudflare connection, and verify the active version, endpoint, observability, and attached resources.`,
        },
      }],
    }),
  );
}

/** Lista das ferramentas do agente do projeto (igual para todos os projetos), guardada por 10 minutos. */
let listaDoAgente: { em: number; lista: FerramentaAlias[] } | null = null;

async function ferramentasDoAgente(env: Env, actor: RequestActor): Promise<FerramentaAlias[]> {
  if (listaDoAgente && Date.now() - listaDoAgente.em < 600_000) return listaDoAgente.lista;
  const index = (await invokeWdwApi({ method: "GET", path: "/v1/projects" }, env, actor)) as { projects?: Array<{ slug: string }> };
  // A lista vem de um agente com projeto associado (sem projeto ele não monta as ferramentas do computador).
  for (const p of (index.projects ?? []).slice(0, 6)) {
    try {
      const r = (await invokeWdwApi({ method: "GET", path: `/v1/projects/${encodeURIComponent(p.slug)}/agent/tools` }, env, actor)) as { tools?: FerramentaAlias[] };
      const lista = r.tools ?? [];
      if (lista.some((f) => f.nome === "bash")) {
        listaDoAgente = { em: Date.now(), lista };
        return lista;
      }
    } catch {
      // tenta o próximo projeto
    }
  }
  return listaDoAgente?.lista ?? [];
}

/**
 * Ferramentas do agente do projeto no MCP, como agente_<nome>: quem está no MCP atua como o agente, com as
 * ferramentas, as instruções e a memória dele. Cada chamada roda no agente do projeto indicado, no run ativo.
 */
async function registerAgentTools(server: McpServer, env: Env, actor: RequestActor): Promise<void> {
  const projeto = z.string().min(1).describe("Slug ou ID do projeto no WDW");
  const call = async (method: RequestOptions["method"], path: string, body?: unknown) => {
    const value = await invokeWdwApi({ method, path, body }, env, actor);
    const erro = !!value && typeof value === "object" && "error" in value;
    return { ...textResult(value), ...(erro ? { isError: true } : {}) };
  };
  const registradas = (server as unknown as { _registeredTools?: Record<string, unknown> })._registeredTools ?? {};
  server.registerTool(
    `${PREFIXO_ALIAS}instrucoes`,
    {
      description:
        "Comece por aqui para atuar como o agente do projeto: devolve as instruções dele, o run ativo e a memória curta do projeto (projeto.md e estado.md). Depois use as ferramentas agente_*, que rodam no agente, no run ativo.",
      inputSchema: { projeto },
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    ({ projeto: id }) => call("GET", `/v1/projects/${encodeURIComponent(id)}/agent/instructions`),
  );
  let lista: FerramentaAlias[] = [];
  try {
    lista = await ferramentasDoAgente(env, actor);
  } catch {
    lista = [];
  }
  for (const f of lista) {
    const nome = `${PREFIXO_ALIAS}${f.nome}`;
    // Um nome repetido ou um schema estranho não pode derrubar o MCP inteiro: essa ferramenta fica de fora.
    if (nome in registradas) continue;
    try {
      server.registerTool(
        nome,
        {
          description: `Ferramenta "${f.nome}" do agente do projeto, executada nele, no run ativo. ${f.descricao}`,
          inputSchema: entradaNoMcp(f.parametros, projeto),
          annotations: anotacoesAlias(f.nome),
        },
        (async (args: Record<string, unknown>) => {
          const { projeto: id, ...input } = args;
          return call("POST", `/v1/projects/${encodeURIComponent(String(id))}/agent/tools/${encodeURIComponent(f.nome)}`, { input });
        }) as never,
      );
    } catch (error) {
      console.error("agente_ferramenta", nome, error instanceof Error ? error.message : String(error));
    }
  }
}

const CODE_TOOL_DESCRIPTION = `Execute JavaScript to develop, inspect, repair, build, release, and deploy complete Cloudflare Worker projects through WDW. The sandbox exposes typed WDW methods for projects, full source trees, files, bindings and resources, durable runs, Sandbox commands, persistent project agents, Agent Memory, and the authenticated global Cloudflare API MCP. Prefer parallel reads with Promise.all, recover project context before mutation, use cloudflareSearch before cloudflareExecute when an API shape is unknown, preserve stateful resource identity, and return concise results.

Available:
{{types}}

Write an async JavaScript arrow function that returns the result. Do not use TypeScript syntax.

{{example}}`;

/** MCP em modo code: uma ferramenta "code" que expõe todos os métodos WDW tipados. */
export async function handleMcp(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
  // props vem do grant concluído em completeMcpGrant (e-mail do ES/ID).
  const props = ctx.props as { email?: string } | undefined;
  const actor: RequestActor = { subject: props?.email ?? "mcp", source: "mcp" };
  const server = await codeMcpServer({
    server: createWdwToolServer(env, actor),
    executor: new DynamicWorkerExecutor({ loader: env.LOADER as never, timeout: 60_000 }),
    description: CODE_TOOL_DESCRIPTION,
  });
  const codeTool = (server as unknown as { _registeredTools: Record<string, { update(input: unknown): void }> })._registeredTools.code;
  if (!codeTool) throw new Error("WDW Code Mode tool was not registered");
  codeTool.update({ annotations: { readOnlyHint: false, openWorldHint: true, destructiveHint: true } });
  registerWdwContent(server, env, actor);
  registerDirectTools(server as unknown as McpServer, env, actor);
  await registerAgentTools(server as unknown as McpServer, env, actor);
  return createLegacyMcpHandler(server as never, { route: "/mcp" })(request, env, ctx);
}
