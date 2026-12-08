import type { Agent, AgentNamespace } from "agents";
import type { SandboxV1 } from "./sandbox/class";
import type { OAuthHelpers } from "@cloudflare/workers-oauth-provider";

export interface Env {
  /** Cliente OAuth (projeto Google Workery) cujo token o Gemini Enterprise manda ao /a2a. */
  A2A_GOOGLE_CLIENT_ID?: string;
  /** E-mails que podem usar o /a2a (separados por vírgula). */
  A2A_EMAILS?: string;
  WDW_NAME: string;
  WDW_VERSION: string;
  WDW_WORKSPACE_BUCKET: string;
  WDW_AGENT_MEMORY_NAMESPACE: string;
  CLOUDFLARE_ACCOUNT_ID: string;
  VERTEX_PROJECT_ID?: string;
  /** TNT (fábrica de agentes da conta) pelo RPC TntRpc; o WDW é operador no TNT (props.quem = "wdw"). */
  TNT: Service & {
    orientar(pedido: string): Promise<any>;
    listarAgentes(): Promise<any[]>;
    salvarAgente(quem: string, spec: Record<string, unknown>, workers?: string[]): Promise<any>;
    associarWorker(quem: string, worker: string, agente: string): Promise<any>;
    integracaoWorker(worker: string, agente: string): Promise<any>;
    usarAgente(quem: string, id: string, texto: string): Promise<{ status: string; texto?: string; erro?: string }>;
  };
  /** Origem pública do WDW (callback do ES/ID e do conector Cloudflare). */
  WORKER_URL: string;
  /** App OIDC do Cloudflare Access (ES/ID), configurado no dashboard. */
  ACCESS_AUTH_BASE: string;
  ACCESS_CLIENT_ID: string;
  ACCESS_CLIENT_SECRET: SecretsStoreSecret;
  CF_GLOBAL_API_KEY?: SecretsStoreSecret;
  CF_GLOBAL_API_EMAIL?: SecretsStoreSecret;
  CLOUDFLARE_API_TOKEN?: SecretsStoreSecret;
  /** Chaves passadas aos comandos do sandbox (Claude Code, Antigravity/ADK). */
  GCP_SERVICE_ACCOUNT?: SecretsStoreSecret;
  CF_AIG_TOKEN?: SecretsStoreSecret;
  ANTHROPIC_API_KEY?: SecretsStoreSecret;
  GEMINI_API_KEY?: SecretsStoreSecret;
  /** Chaves S3 do R2 para montar wdw-workspaces no sandbox (S3Mount). */
  R2_ACCESS_KEY_ID: SecretsStoreSecret;
  R2_SECRET_ACCESS_KEY: SecretsStoreSecret;
  /** Cloudflare Artifacts, namespace myselfgus: um repositório por projeto. */
  ARTIFACTS: Artifacts;
  /** Worker secret: push para o GitHub a partir do sandbox. */
  GITHUB_TOKEN?: string;
  OAUTH_KV: KVNamespace;
  /** Injetado pelo @cloudflare/workers-oauth-provider. */
  OAUTH_PROVIDER: OAuthHelpers;
  WORKSPACES: R2Bucket;
  CONTROL: D1Database;
  CACHE: KVNamespace;
  JOBS: Queue<RunJob>;
  AI: Ai;
  BROWSER: Fetcher;
  MEMORY: AgentMemoryNamespace;
  LOADER: unknown;
  /** Sandbox de cada projeto (Sandbox SDK 1.0, classe SandboxV1). */
  SANDBOX: DurableObjectNamespace<SandboxV1>;
  WorkerDeveloperOrchestrator: AgentNamespace<Agent>;
  WorkerProjectAgent: AgentNamespace<Agent>;
  WDW_WORKFLOW: Workflow;
}

export interface ProjectRecord {
  id: string;
  slug: string;
  worker_name: string | null;
  display_name: string;
  source_prefix: string;
  source_mode: "r2" | "git" | "hybrid";
  status: string;
  architecture_json: string;
  created_at: string;
  updated_at: string;
}

export interface RunRecord {
  id: string;
  project_id: string;
  requested_by: string | null;
  intent: string;
  status: "queued" | "running" | "waiting" | "failed" | "succeeded" | "cancelled";
  workflow_instance_id: string | null;
  sandbox_id: string | null;
  worktree_prefix: string;
  base_release_id: string | null;
  result_json: string;
  created_at: string;
  started_at: string | null;
  finished_at: string | null;
}

export interface RunJob {
  type: "run-created" | "run-prepared" | "run-completed" | "run-failed";
  runId: string;
  projectId: string;
  at: string;
}

export interface DevelopmentWorkflowParams {
  action: "prepare" | "commit";
  runId: string;
  projectId: string;
}

export interface RequestActor {
  subject: string;
  source: "mcp" | "http" | "system" | "rpc";
}
