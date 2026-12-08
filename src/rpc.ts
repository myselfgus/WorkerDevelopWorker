import { WorkerEntrypoint } from "cloudflare:workers";
import { routeAgentRequest } from "agents";
import type { RequestOptions } from "@cloudflare/codemode/mcp";
import type { Env } from "./types";
import { invokeWdwApi } from "./mcp/server";
import { getProject } from "./lib/db";
import type { SpecialistRole } from "./models";

/**
 * Contrato do WDW para clientes por service binding (DWD, WSA) com entrypoint "WdwRPC".
 * Mesmas operações da API /v1, chamadas internamente com o ator { subject: "rpc", source: "rpc" }.
 * fetch() encaminha /agents/* (WebSocket e HTTP do chat dos agentes de projeto) e
 * /preview/<slug>/<porta>/... (servidor de teste aberto pelo agente no computador do projeto).
 * O service binding é a confiança: quem tem o binding fala com o WDW.
 */
export class WdwRPC extends WorkerEntrypoint<Env> {
  #call(method: RequestOptions["method"], path: string, body?: unknown, query?: Record<string, string | undefined>) {
    return invokeWdwApi({ method, path, body, query } as RequestOptions, this.env, { subject: "rpc", source: "rpc" });
  }
  #project(id: string) {
    return `/v1/projects/${encodeURIComponent(id)}`;
  }

  async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url);
    if (url.pathname.startsWith("/agents/")) {
      return (await routeAgentRequest(request, this.env)) ?? new Response("Not found", { status: 404 });
    }
    const openCodeProject = request.headers.get("x-wdw-opencode-project");
    if (openCodeProject) {
      // OpenCode web do projeto (enquanto existir a interface do OpenCode no DWD).
      const project = await getProject(this.env, openCodeProject);
      const sandbox = this.env.SANDBOX.getByName(`wdw-${project.slug}`);
      await sandbox.openCode();
      const headers = new Headers(request.headers);
      headers.delete("x-wdw-opencode-project");
      return sandbox.fetch(new Request(request, { headers }));
    }
    const preview = url.pathname.match(/^\/preview\/([a-z0-9-]+)\/(\d{2,5})(\/.*)?$/);
    if (preview) {
      const project = await getProject(this.env, preview[1]);
      return this.env.SANDBOX.getByName(`wdw-${project.slug}`).fetchPort(Number(preview[2]), request, preview[3] ?? "/");
    }
    return new Response("Not found", { status: 404 });
  }

  // Plataforma e projetos
  platformStatus() { return this.#call("GET", "/v1/status"); }
  listProjects() { return this.#call("GET", "/v1/projects"); }
  createProject(input: unknown) { return this.#call("POST", "/v1/projects", input); }
  getProject(id: string) { return this.#call("GET", this.#project(id)); }
  getProjectContext(id: string) { return this.#call("GET", `${this.#project(id)}/context`); }
  listProjectResources(id: string) { return this.#call("GET", `${this.#project(id)}/resources`); }
  upsertProjectResource(id: string, input: unknown) { return this.#call("PUT", `${this.#project(id)}/resources`, input); }

  // Fonte (Artifacts: main ou branch do run)
  listProjectTree(id: string, options?: { prefix?: string; runId?: string }) {
    return this.#call("GET", `${this.#project(id)}/tree`, undefined, { prefix: options?.prefix, runId: options?.runId });
  }
  readProjectFile(id: string, path: string, runId?: string) {
    return this.#call("GET", `${this.#project(id)}/files`, undefined, { path, runId });
  }
  writeProjectFile(id: string, input: unknown) { return this.#call("PUT", `${this.#project(id)}/files`, input); }

  // Runs
  listRuns(id: string, limit?: number) { return this.#call("GET", `${this.#project(id)}/runs`, undefined, { limit: limit ? String(limit) : undefined }); }
  createDevelopmentRun(id: string, intent: string) { return this.#call("POST", `${this.#project(id)}/runs`, { intent }); }
  getDevelopmentRun(runId: string) { return this.#call("GET", `/v1/runs/${encodeURIComponent(runId)}`); }
  getRunDiff(runId: string) { return this.#call("GET", `/v1/runs/${encodeURIComponent(runId)}/diff`); }
  commitDevelopmentRun(runId: string) { return this.#call("POST", `/v1/runs/${encodeURIComponent(runId)}/commit`); }
  cancelDevelopmentRun(runId: string) { return this.#call("POST", `/v1/runs/${encodeURIComponent(runId)}/cancel`); }
  setActiveRun(id: string, runId: string) { return this.#call("PUT", `${this.#project(id)}/agent/run`, { runId }); }

  // Computador do projeto
  executeProjectCommand(id: string, input: unknown) { return this.#call("POST", `${this.#project(id)}/sandbox/exec`, input); }
  getComputerStatus(id: string) { return this.#call("GET", `${this.#project(id)}/computer`); }

  // Agente, modelos, memória, subagentes
  getAgentStatus(id: string) { return this.#call("GET", `${this.#project(id)}/agent`); }
  askAgent(id: string, message: string) { return this.#call("POST", `${this.#project(id)}/agent/messages`, { message }); }
  /** Pedido ao agente sem esperar: devolve o submissionId na hora; acompanhe com getAgentSubmission. */
  submitAgentMessage(id: string, message: string) { return this.#call("POST", `${this.#project(id)}/agent/submissions`, { message }); }
  getAgentSubmission(id: string, submissionId: string) {
    return this.#call("GET", `${this.#project(id)}/agent/submissions/${encodeURIComponent(submissionId)}`);
  }
  /** Claude Code na pasta de um run (o ativo, se runId não vier); acompanhe com getClaudeCode. */
  startClaudeCode(id: string, input: { prompt: string; runId?: string; model?: string; session?: string }) {
    return this.#call("POST", `${this.#project(id)}/claude-code`, input);
  }
  getClaudeCode(id: string, jobId: string) { return this.#call("GET", `${this.#project(id)}/claude-code/${encodeURIComponent(jobId)}`); }
  /** Ferramentas do agente do projeto, executadas nele (quem chama atua como o agente). */
  listAgentTools(id: string) { return this.#call("GET", `${this.#project(id)}/agent/tools`); }
  callAgentTool(id: string, name: string, input: unknown) {
    return this.#call("POST", `${this.#project(id)}/agent/tools/${encodeURIComponent(name)}`, { input });
  }
  getAgentInstructions(id: string) { return this.#call("GET", `${this.#project(id)}/agent/instructions`); }
  listModels(id: string) { return this.#call("GET", `${this.#project(id)}/models`); }
  setProjectModel(id: string, model: string) { return this.#call("PUT", `${this.#project(id)}/models`, { model }); }
  setRoleModel(id: string, role: SpecialistRole, model: string) { return this.#call("PUT", `${this.#project(id)}/models`, { role, model }); }
  recallProjectMemory(id: string, query: string) {
    return this.#call("POST", `${this.#project(id)}/memory/recall`, { query });
  }
  rememberProjectDecision(id: string, content: string, sessionId?: string) {
    return this.#call("POST", `${this.#project(id)}/memory/remember`, { content, sessionId });
  }
  delegateProjectTask(id: string, role: string, brief: string) {
    return this.#call("POST", `${this.#project(id)}/agents/delegate`, { role, brief });
  }
  getDelegationTask(id: string, taskId: string) {
    return this.#call("GET", `${this.#project(id)}/agents/tasks/${encodeURIComponent(taskId)}`);
  }

  // Deploy
  getDeployStatus(id: string) { return this.#call("GET", `${this.#project(id)}/deploys`); }
}
