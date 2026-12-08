import { getAgentByName } from "agents";
import type { Env, RequestActor } from "../types";
import { authorize } from "../lib/auth";
import { getProject, getRun, listProjects, listResources, publicProject, publicResource, publicRun } from "../lib/db";
import { errorResponse, HttpError, json, readJson } from "../lib/http";
import { executeInProjectSandbox, type SandboxExecInput } from "../lib/sandbox";
import {
  cancelRun,
  commitRun,
  createProject,
  createRun,
  getProjectContext,
  getRunDiff,
  listRuns,
  listTree,
  readFile,
  upsertResource,
  writeFile,
} from "../lib/workspace";
import { deployStatus } from "../lib/deploys";
import { CLAUDE_CODE_MODELOS } from "../lib/claude-code";
import { SPECIALIST_ROLES, type SpecialistRole } from "../models";

type ProjectAgentRpc = {
  recall(query: string): Promise<unknown>;
  remember(content: string, sessionId?: string): Promise<unknown>;
  delegate(role: SpecialistRole, brief: string): Promise<unknown>;
  getTask(taskId: string): Promise<unknown>;
  status(): Promise<unknown>;
  models(): Promise<unknown>;
  setModel(model: string): Promise<unknown>;
  setRoleModel(role: SpecialistRole, model: string): Promise<unknown>;
  beginRun(runId: string, intent: string): Promise<unknown>;
  ask(message: string): Promise<unknown>;
  submit(message: string): Promise<unknown>;
  inspect(submissionId: string): Promise<unknown>;
  iniciarClaudeCode(o: { prompt: string; runId?: string | null; modelo?: string; sessao?: string; origem: "agente" | "mcp"; por: string }): Promise<unknown>;
  verificarClaudeCode(jobId: string): Promise<unknown>;
  ferramentasAlias(): Promise<unknown>;
  executarFerramentaAlias(nome: string, entrada: unknown, por: string): Promise<unknown>;
  instrucoesAlias(): Promise<unknown>;
};

type OrchestratorRpc = {
  connectCloudflareApi(callbackHost?: string): Promise<unknown>;
  cloudflareStatus(): Promise<unknown>;
  callCloudflareTool(name: "search" | "execute", args: { code: string }): Promise<unknown>;
};

function match(pathname: string, pattern: RegExp): string[] | null {
  const found = pathname.match(pattern);
  return found ? found.slice(1).map(decodeURIComponent) : null;
}

async function projectAgent(env: Env, projectId: string): Promise<ProjectAgentRpc> {
  const project = await getProject(env, projectId);
  return (await getAgentByName(env.WorkerProjectAgent, project.slug)) as unknown as ProjectAgentRpc;
}

async function orchestrator(env: Env): Promise<OrchestratorRpc> {
  return (await getAgentByName(env.WorkerDeveloperOrchestrator, "primary")) as unknown as OrchestratorRpc;
}

/** actorOverride: chamadas internas do MCP já autenticadas pelo OAuthProvider; HTTP direto exige sessão ES/ID. */
export async function handleApiRequest(request: Request, env: Env, actorOverride?: RequestActor): Promise<Response> {
  try {
    const actor = actorOverride ?? (await authorize(request, env));
    const url = new URL(request.url);
    const path = url.pathname;

    if (request.method === "GET" && path === "/v1/status") {
      const [projects, metadata] = await Promise.all([
        env.CONTROL.prepare("SELECT COUNT(*) AS count FROM projects").first<{ count: number }>(),
        env.CONTROL.prepare("SELECT key,value_json,updated_at FROM platform_metadata ORDER BY key").all(),
      ]);
      return json({
        ok: true,
        name: env.WDW_NAME,
        version: env.WDW_VERSION,
        worker: "wdw",
        mcp: {
          name: "WDW Code Mode",
          route: "/mcp",
          tools: ["code", "projetos", "pedir", "andamento", "modelos", "definir_modelo", "diff_do_run", "claude_code", "claude_code_andamento", "agente_instrucoes", "agente_<ferramenta do agente do projeto>"],
          resources: ["platform", "projects", "workspace-conventions", "project-context", "project-tree"],
          prompts: ["build-worker", "inspect-and-fix-worker", "deploy-worker"],
        },
        projects: projects?.count ?? 0,
        resources: {
          r2: env.WDW_WORKSPACE_BUCKET,
          d1: "wdw-control",
          kv: "wdw-cache",
          queue: "wdw-jobs",
          workflow: "wdw-development",
          agentMemory: env.WDW_AGENT_MEMORY_NAMESPACE,
          sandbox: true,
          workerLoader: true,
        },
        metadata: metadata.results,
      });
    }

    if (request.method === "POST" && path === "/v1/cloudflare/connect") {
      const agent = await orchestrator(env);
      return json(await agent.connectCloudflareApi(env.WORKER_URL));
    }
    if (request.method === "GET" && path === "/v1/cloudflare/status") {
      return json(await (await orchestrator(env)).cloudflareStatus());
    }
    if (request.method === "POST" && (path === "/v1/cloudflare/search" || path === "/v1/cloudflare/execute")) {
      const body = await readJson<{ code?: string }>(request);
      if (!body.code?.trim()) throw new HttpError(400, "code is required");
      const tool = path.endsWith("/search") ? "search" : "execute";
      return json(await (await orchestrator(env)).callCloudflareTool(tool, { code: body.code }));
    }

    if (request.method === "GET" && path === "/v1/projects") {
      return json({ projects: (await listProjects(env)).map(publicProject) });
    }
    if (request.method === "POST" && path === "/v1/projects") {
      return json(await createProject(env, await readJson(request)), { status: 201 });
    }

    const projectMatch = match(path, /^\/v1\/projects\/([^/]+)$/);
    if (request.method === "GET" && projectMatch) {
      return json(publicProject(await getProject(env, projectMatch[0])));
    }

    const contextMatch = match(path, /^\/v1\/projects\/([^/]+)\/context$/);
    if (request.method === "GET" && contextMatch) {
      return json(await getProjectContext(env, contextMatch[0]));
    }

    const resourcesMatch = match(path, /^\/v1\/projects\/([^/]+)\/resources$/);
    if (request.method === "GET" && resourcesMatch) {
      return json({ resources: (await listResources(env, resourcesMatch[0])).map(publicResource) });
    }
    if (request.method === "PUT" && resourcesMatch) {
      const body = await readJson<{
        bindingName?: string;
        resourceType?: string;
        resourceId?: string | null;
        environment?: string;
        config?: Record<string, unknown>;
      }>(request);
      return json(await upsertResource(env, resourcesMatch[0], {
        bindingName: body.bindingName ?? "",
        resourceType: body.resourceType ?? "",
        resourceId: body.resourceId,
        environment: body.environment,
        config: body.config,
      }));
    }

    const treeMatch = match(path, /^\/v1\/projects\/([^/]+)\/tree$/);
    if (request.method === "GET" && treeMatch) {
      return json({ files: await listTree(env, treeMatch[0], url.searchParams.get("prefix") ?? "", url.searchParams.get("runId") ?? undefined) });
    }

    const fileMatch = match(path, /^\/v1\/projects\/([^/]+)\/files$/);
    if (request.method === "GET" && fileMatch) {
      return json(await readFile(
        env,
        fileMatch[0],
        url.searchParams.get("path") ?? "",
        url.searchParams.get("runId") ?? undefined,
      ));
    }
    if (request.method === "PUT" && fileMatch) {
      const body = await readJson<{ path?: string; content?: string; contentType?: string; runId?: string }>(request);
      return json(await writeFile(env, fileMatch[0], body.path ?? "", body.content ?? "", body.contentType, body.runId));
    }

    const projectRuns = match(path, /^\/v1\/projects\/([^/]+)\/runs$/);
    if (request.method === "POST" && projectRuns) {
      const body = await readJson<{ intent?: string }>(request);
      return json(await createRun(env, projectRuns[0], body.intent ?? "", actor), { status: 202 });
    }

    const runMatch = match(path, /^\/v1\/runs\/([^/]+)$/);
    if (request.method === "GET" && runMatch) return json(publicRun(await getRun(env, runMatch[0])));
    const commitMatch = match(path, /^\/v1\/runs\/([^/]+)\/commit$/);
    if (request.method === "POST" && commitMatch) return json(await commitRun(env, commitMatch[0]), { status: 202 });
    const cancelMatch = match(path, /^\/v1\/runs\/([^/]+)\/cancel$/);
    if (request.method === "POST" && cancelMatch) return json(await cancelRun(env, cancelMatch[0]));

    const sandboxMatch = match(path, /^\/v1\/projects\/([^/]+)\/sandbox\/exec$/);
    if (request.method === "POST" && sandboxMatch) {
      try {
        return json(await executeInProjectSandbox(env, sandboxMatch[0], await readJson<SandboxExecInput>(request)));
      } catch (error) {
        const cause = error instanceof Error
          ? { name: error.name, message: error.message, stack: error.stack?.split("\n").slice(0, 5) }
          : { message: String(error) };
        throw new HttpError(502, "Sandbox execution failed", cause);
      }
    }

    const recallMatch = match(path, /^\/v1\/projects\/([^/]+)\/memory\/recall$/);
    if (request.method === "POST" && recallMatch) {
      const body = await readJson<{ query?: string }>(request);
      if (!body.query?.trim()) throw new HttpError(400, "query is required");
      return json(await (await projectAgent(env, recallMatch[0])).recall(body.query));
    }
    const rememberMatch = match(path, /^\/v1\/projects\/([^/]+)\/memory\/remember$/);
    if (request.method === "POST" && rememberMatch) {
      const body = await readJson<{ content?: string; sessionId?: string }>(request);
      if (!body.content?.trim()) throw new HttpError(400, "content is required");
      return json(await (await projectAgent(env, rememberMatch[0])).remember(body.content, body.sessionId));
    }
    const delegateMatch = match(path, /^\/v1\/projects\/([^/]+)\/agents\/delegate$/);
    if (request.method === "POST" && delegateMatch) {
      const body = await readJson<{ role?: SpecialistRole; brief?: string }>(request);
      if (!body.role || !body.brief?.trim()) throw new HttpError(400, "role and brief are required");
      if (!SPECIALIST_ROLES.includes(body.role)) throw new HttpError(400, "Unknown role", { allowed: SPECIALIST_ROLES });
      return json(await (await projectAgent(env, delegateMatch[0])).delegate(body.role, body.brief));
    }
    const taskMatch = match(path, /^\/v1\/projects\/([^/]+)\/agents\/tasks\/([^/]+)$/);
    if (request.method === "GET" && taskMatch) {
      return json(await (await projectAgent(env, taskMatch[0])).getTask(taskMatch[1]));
    }

    const runsListMatch = match(path, /^\/v1\/projects\/([^/]+)\/runs$/);
    if (request.method === "GET" && runsListMatch) {
      return json({ runs: await listRuns(env, runsListMatch[0], Number(url.searchParams.get("limit") ?? "50")) });
    }
    const diffMatch = match(path, /^\/v1\/runs\/([^/]+)\/diff$/);
    if (request.method === "GET" && diffMatch) return json(await getRunDiff(env, diffMatch[0]));

    const agentMatch = match(path, /^\/v1\/projects\/([^/]+)\/agent$/);
    if (request.method === "GET" && agentMatch) return json(await (await projectAgent(env, agentMatch[0])).status());
    const askMatch = match(path, /^\/v1\/projects\/([^/]+)\/agent\/messages$/);
    if (request.method === "POST" && askMatch) {
      const body = await readJson<{ message?: string }>(request);
      if (!body.message?.trim()) throw new HttpError(400, "message is required");
      return json(await (await projectAgent(env, askMatch[0])).ask(body.message));
    }
    const submitMatch = match(path, /^\/v1\/projects\/([^/]+)\/agent\/submissions$/);
    if (request.method === "POST" && submitMatch) {
      const body = await readJson<{ message?: string }>(request);
      if (!body.message?.trim()) throw new HttpError(400, "message is required");
      return json(await (await projectAgent(env, submitMatch[0])).submit(body.message), { status: 202 });
    }
    const submissionMatch = match(path, /^\/v1\/projects\/([^/]+)\/agent\/submissions\/([^/]+)$/);
    if (request.method === "GET" && submissionMatch) {
      const found = await (await projectAgent(env, submissionMatch[0])).inspect(submissionMatch[1]);
      if (!found) throw new HttpError(404, "Submission not found");
      return json(found);
    }

    // Claude Code na pasta de um run: o agente do projeto inicia, acompanha, faz o commit e registra o uso.
    const claudeCodeMatch = match(path, /^\/v1\/projects\/([^/]+)\/claude-code$/);
    if (request.method === "POST" && claudeCodeMatch) {
      const body = await readJson<{ prompt?: string; runId?: string; model?: string; session?: string }>(request);
      if (!body.prompt?.trim()) throw new HttpError(400, "prompt is required");
      if (body.model && !(CLAUDE_CODE_MODELOS as readonly string[]).includes(body.model)) throw new HttpError(400, "Unknown Claude Code model", { allowed: CLAUDE_CODE_MODELOS });
      const agent = await projectAgent(env, claudeCodeMatch[0]);
      try {
        const job = await agent.iniciarClaudeCode({ prompt: body.prompt, runId: body.runId, modelo: body.model, sessao: body.session, origem: "mcp", por: actor.subject });
        return json({ ...(job as object), status: "rodando" }, { status: 202 });
      } catch (error) {
        throw new HttpError(409, error instanceof Error ? error.message : String(error));
      }
    }
    const claudeCodeJobMatch = match(path, /^\/v1\/projects\/([^/]+)\/claude-code\/(cc-[a-z0-9]{10})$/);
    if (request.method === "GET" && claudeCodeJobMatch) {
      const job = await (await projectAgent(env, claudeCodeJobMatch[0])).verificarClaudeCode(claudeCodeJobMatch[1]);
      if (!job) throw new HttpError(404, "Claude Code job not found");
      return json(job);
    }

    // Ferramentas do agente do projeto para quem atua como ele pelo MCP (executadas no agente, no run ativo).
    const agentToolsMatch = match(path, /^\/v1\/projects\/([^/]+)\/agent\/tools$/);
    if (request.method === "GET" && agentToolsMatch) return json({ tools: await (await projectAgent(env, agentToolsMatch[0])).ferramentasAlias() });
    const agentToolMatch = match(path, /^\/v1\/projects\/([^/]+)\/agent\/tools\/([a-z_]+)$/);
    if (request.method === "POST" && agentToolMatch) {
      const body = await readJson<{ input?: unknown }>(request);
      return json(await (await projectAgent(env, agentToolMatch[0])).executarFerramentaAlias(agentToolMatch[1], body.input ?? {}, actor.subject));
    }
    const instructionsMatch = match(path, /^\/v1\/projects\/([^/]+)\/agent\/instructions$/);
    if (request.method === "GET" && instructionsMatch) return json(await (await projectAgent(env, instructionsMatch[0])).instrucoesAlias());

    const activeRunMatch = match(path, /^\/v1\/projects\/([^/]+)\/agent\/run$/);
    if (request.method === "PUT" && activeRunMatch) {
      const body = await readJson<{ runId?: string }>(request);
      const run = await getRun(env, body.runId ?? "");
      const project = await getProject(env, activeRunMatch[0]);
      if (run.project_id !== project.id) throw new HttpError(409, "Run belongs to another project");
      return json(await (await projectAgent(env, project.id)).beginRun(run.id, run.intent));
    }

    const modelsMatch = match(path, /^\/v1\/projects\/([^/]+)\/models$/);
    if (request.method === "GET" && modelsMatch) return json(await (await projectAgent(env, modelsMatch[0])).models());
    if (request.method === "PUT" && modelsMatch) {
      const body = await readJson<{ model?: string; role?: SpecialistRole }>(request);
      if (!body.model) throw new HttpError(400, "model is required");
      const agent = await projectAgent(env, modelsMatch[0]);
      return json(body.role ? await agent.setRoleModel(body.role, body.model) : await agent.setModel(body.model));
    }

    const computerMatch = match(path, /^\/v1\/projects\/([^/]+)\/computer$/);
    if (request.method === "GET" && computerMatch) {
      const project = await getProject(env, computerMatch[0]);
      return json(await env.SANDBOX.getByName(`wdw-${project.slug}`).status());
    }

    const deploysMatch = match(path, /^\/v1\/projects\/([^/]+)\/deploys$/);
    if (request.method === "GET" && deploysMatch) {
      const project = await getProject(env, deploysMatch[0]);
      return json(await deployStatus(env, project.worker_name ?? project.slug));
    }

    throw new HttpError(404, "Route not found");
  } catch (error) {
    return errorResponse(error);
  }
}
