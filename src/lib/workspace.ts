import { getAgentByName } from "agents";
import type { Env, ProjectRecord, RequestActor, RunRecord } from "../types";
import { getProject, getRun, listResources, publicProject, publicResource, publicRun } from "./db";
import { HttpError } from "./http";
import { newId, requireSlug, safeRelativePath } from "./ids";
import { listArtifactsTree, MAIN, q, readArtifactsFile, runBranch, SANDBOX_PROJECT_MOUNT } from "./git";
import { executeInProjectSandbox } from "./sandbox";

const TEMPLATE_PREFIX = "templates/worker-full/";

type CreateProjectInput = {
  slug: string;
  displayName: string;
  workerName?: string;
  sourceMode?: "r2" | "git" | "hybrid";
};

const RESOURCE_TYPES = new Set([
  "ai",
  "agent_memory",
  "browser",
  "d1",
  "durable_object_namespace",
  "hyperdrive",
  "kv_namespace",
  "queue",
  "r2_bucket",
  "secrets_store_secret",
  "service",
  "vectorize",
  "worker_loader",
  "workflow",
]);

async function allObjects(bucket: R2Bucket, prefix: string): Promise<R2Object[]> {
  const objects: R2Object[] = [];
  let cursor: string | undefined;
  do {
    const page = await bucket.list({ prefix, cursor, limit: 1000 });
    objects.push(...page.objects);
    cursor = page.truncated ? page.cursor : undefined;
  } while (cursor);
  return objects;
}

export async function copyPrefix(bucket: R2Bucket, sourcePrefix: string, targetPrefix: string) {
  const objects = await allObjects(bucket, sourcePrefix);
  let copied = 0;
  for (const item of objects) {
    const source = await bucket.get(item.key);
    if (!source) continue;
    const suffix = item.key.slice(sourcePrefix.length);
    await bucket.put(`${targetPrefix}${suffix}`, source.body, {
      httpMetadata: source.httpMetadata,
      customMetadata: source.customMetadata,
    });
    copied += 1;
  }
  return copied;
}

export async function createProject(env: Env, input: CreateProjectInput) {
  const slug = requireSlug(input.slug);
  const workerName = requireSlug(input.workerName ?? slug, "workerName");
  if (typeof input.displayName !== "string" || !input.displayName.trim()) {
    throw new HttpError(400, "displayName is required");
  }

  const existing = await env.CONTROL.prepare("SELECT * FROM projects WHERE slug = ?1")
    .bind(slug)
    .first<ProjectRecord>();
  if (existing) {
    const agent = await getAgentByName(env.WorkerProjectAgent, slug);
    await (agent as unknown as { bootstrap(p: { id: string; slug: string; workerName: string }): Promise<unknown> })
      .bootstrap({ id: existing.id, slug: existing.slug, workerName: existing.worker_name ?? workerName });
    return { created: false, project: publicProject(existing), agentBootstrapped: true };
  }

  const id = `project-${slug}`;
  const now = new Date().toISOString();
  const projectPrefix = `projects/${slug}/`;
  const sourcePrefix = `${projectPrefix}source/current/`;
  const architecture = {
    schemaVersion: "1.0.0",
    target: { workerName },
    source: { mode: input.sourceMode ?? "git", canonicalPrefix: sourcePrefix, repository: `artifacts:myselfgus/${slug}`, branch: "main" },
    agent: { owner: slug, memoryProfile: slug },
  };

  await copyPrefix(env.WORKSPACES, `${TEMPLATE_PREFIX}source/`, sourcePrefix);
  await copyPrefix(env.WORKSPACES, `${TEMPLATE_PREFIX}agent/`, `${projectPrefix}agent/`);
  await copyPrefix(env.WORKSPACES, `${TEMPLATE_PREFIX}architecture/`, `${projectPrefix}architecture/`);

  const projectManifest = {
    schemaVersion: "1.0.0",
    id,
    slug,
    displayName: input.displayName.trim(),
    source: { mode: input.sourceMode ?? "git", root: sourcePrefix, defaultBranch: "main", gitRemote: `artifacts:myselfgus/${slug}` },
    worker: {
      name: workerName,
      compatibilityDate: new Date().toISOString().slice(0, 10),
      entrypoint: "src/index.ts",
      routes: [],
      observability: true,
    },
    agent: {
      ownerName: slug,
      memoryProfile: slug,
      instructionsKey: `${projectPrefix}agent/instructions.md`,
      specialists: ["builder", "reviewer", "tester", "researcher", "optimizer"],
    },
    environments: { preview: { bindings: [] }, production: { bindings: [] } },
  };
  await env.WORKSPACES.put(`${projectPrefix}project.json`, JSON.stringify(projectManifest, null, 2), {
    httpMetadata: { contentType: "application/json" },
  });
  for (const name of ["worktrees", "artifacts", "releases", "cache"]) {
    await env.WORKSPACES.put(`${projectPrefix}${name}/.keep`, "");
  }

  await env.CONTROL.batch([
    env.CONTROL.prepare(
      `INSERT INTO projects
       (id,slug,worker_name,display_name,source_prefix,source_mode,status,architecture_json,created_at,updated_at)
       VALUES (?1,?2,?3,?4,?5,?6,'active',?7,?8,?8)`,
    ).bind(id, slug, workerName, input.displayName.trim(), sourcePrefix, input.sourceMode ?? "git", JSON.stringify(architecture), now),
    env.CONTROL.prepare(
      `INSERT INTO agents
       (id,project_id,name,kind,durable_object_name,memory_profile,instructions_key,status,created_at,updated_at)
       VALUES (?1,?2,?3,'owner',?3,?3,?4,'active',?5,?5)`,
    ).bind(`agent-${slug}`, id, slug, `${projectPrefix}agent/instructions.md`, now),
  ]);

  const agent = await getAgentByName(env.WorkerProjectAgent, slug);
  await (agent as unknown as { bootstrap(p: { id: string; slug: string; workerName: string }): Promise<unknown> })
    .bootstrap({ id, slug, workerName });

  // Primeiro commit em main no Artifacts (repositório criado na hora) com o modelo copiado para o R2.
  const initial = await executeInProjectSandbox(env, id, {
    command: `if ! git rev-parse -q --verify HEAD >/dev/null; then rsync -a ${q(`${SANDBOX_PROJECT_MOUNT}/source/current/`)} ./; fi`,
    acknowledgeRisk: true,
    syncBack: true,
    message: `wdw: projeto ${slug} criado a partir do modelo worker-full`,
  });

  const project = await getProject(env, id);
  return { created: true, project: publicProject(project), initialCommit: initial.commit };
}

function refFor(runId?: string) {
  return runId ? runBranch(runId) : MAIN;
}

/** Lista os arquivos de main (ou do branch do run) no Artifacts. */
export async function listTree(env: Env, projectId: string, prefix = "", runId?: string) {
  const project = await getProject(env, projectId);
  const relative = prefix ? safeRelativePath(prefix) : "";
  const tree = await listArtifactsTree(env, project.slug, refFor(runId), relative);
  if (!tree) return [];
  return tree.files.map((file) => ({ path: file.path, hash: file.hash, mode: file.mode, ref: refFor(runId), commit: tree.commit }));
}

/** Lê um arquivo de main (ou do branch do run) no Artifacts, sem ligar o computador do projeto. */
export async function readFile(env: Env, projectId: string, path: string, runId?: string) {
  const project = await getProject(env, projectId);
  const relative = safeRelativePath(path);
  const file = await readArtifactsFile(env, project.slug, refFor(runId), relative);
  if (!file) throw new HttpError(404, "File not found");
  if (file.size > 2_000_000) throw new HttpError(413, "File exceeds the direct-read limit; use Sandbox");
  return {
    path: relative,
    runId: runId ?? null,
    ref: refFor(runId),
    contentType: file.contentType,
    content: file.content,
  };
}

/**
 * Grava um arquivo com commit no branch do run (ou em main, o que dispara o deploy do Worker)
 * e push para o Artifacts. O conteúdo vai em base64 pelo env do comando.
 */
export async function writeFile(
  env: Env,
  projectId: string,
  path: string,
  content: string,
  _contentType = "text/plain; charset=utf-8",
  runId?: string,
) {
  const project = await getProject(env, projectId);
  const relative = safeRelativePath(path);
  if (typeof content !== "string" || content.length > 5_000_000) {
    throw new HttpError(413, "Direct writes are limited to 5 MB; use Sandbox for larger files");
  }
  if (runId) {
    const run = await getRun(env, runId);
    if (run.project_id !== project.id) throw new HttpError(409, "Run belongs to another project");
  }
  const bytes = new TextEncoder().encode(content);
  let binary = "";
  for (let i = 0; i < bytes.length; i += 0x8000) binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  const result = await executeInProjectSandbox(env, project.id, {
    command: `mkdir -p "$(dirname ${q(relative)})" && printf '%s' "$WDW_FILE_B64" | base64 -d > ${q(relative)}`,
    runId,
    acknowledgeRisk: true,
    syncBack: true,
    env: { WDW_FILE_B64: btoa(binary) },
    message: `wdw: escreve ${relative}`,
  });
  if (!result.result.success) {
    throw new HttpError(502, "File write failed", { stderr: result.result.stderr.slice(0, 1000) });
  }
  return { path: relative, runId: runId ?? null, ref: result.branch, size: bytes.length, commit: result.commit };
}

/** Registra um run no D1 e inicia o Workflow para materializar o worktree e o branch. */
export async function insertRun(env: Env, projectId: string, intent: string, actor: RequestActor) {
  const project = await getProject(env, projectId);
  if (typeof intent !== "string" || !intent.trim()) throw new HttpError(400, "intent is required");
  const runId = newId("run");
  const now = new Date().toISOString();

  const workflow = await env.WDW_WORKFLOW.create({
    id: `${runId}-prepare-${Date.now()}`,
    params: { action: "prepare", runId, projectId: project.id },
  });

  await env.CONTROL.prepare(
    `INSERT INTO runs
     (id,project_id,requested_by,intent,status,workflow_instance_id,worktree_prefix,result_json,created_at,started_at)
     VALUES (?1,?2,?3,?4,'running',?5,?6,'{}',?7,?7)`,
  ).bind(runId, project.id, actor.subject, intent.trim(), workflow.id, runBranch(runId), now).run();
  await env.JOBS.send({ type: "run-created", runId, projectId: project.id, at: now });
  return { project, run: await getRun(env, runId) };
}

/** Cria um run e o torna o run ativo do agente do projeto. */
export async function createRun(env: Env, projectId: string, intent: string, actor: RequestActor) {
  const { project, run } = await insertRun(env, projectId, intent, actor);
  const agent = await getAgentByName(env.WorkerProjectAgent, project.slug);
  await (agent as unknown as { beginRun(id: string, intent: string): Promise<unknown> }).beginRun(run.id, intent.trim());
  return publicRun(run);
}

/** Integra o branch do run em main (Workflow durável: merge, cópia no R2, release no D1). */
export async function commitRun(env: Env, runId: string) {
  const run = await getRun(env, runId);
  if (run.status === "cancelled") throw new HttpError(409, "Cancelled run cannot be committed");
  if (run.status === "succeeded") throw new HttpError(409, "Run was already merged");
  const workflow = await env.WDW_WORKFLOW.create({
    id: `${runId}-merge-${Date.now()}`,
    params: { action: "commit", runId, projectId: run.project_id },
  });
  await env.CONTROL.prepare("UPDATE runs SET workflow_instance_id=?1,status='running' WHERE id=?2")
    .bind(workflow.id, runId)
    .run();
  return { runId, workflowInstanceId: workflow.id, status: "running" };
}

export async function cancelRun(env: Env, runId: string) {
  const run = await getRun(env, runId);
  if (run.workflow_instance_id && run.status === "running") {
    try {
      const workflow = await env.WDW_WORKFLOW.get(run.workflow_instance_id);
      await workflow.terminate();
    } catch {
      // Instância já terminada.
    }
  }
  const now = new Date().toISOString();
  await env.CONTROL.prepare("UPDATE runs SET status='cancelled',finished_at=?1 WHERE id=?2")
    .bind(now, runId)
    .run();
  return publicRun(await getRun(env, runId));
}

export async function listRuns(env: Env, projectId: string, limit = 50) {
  const project = await getProject(env, projectId);
  const result = await env.CONTROL.prepare(
    "SELECT * FROM runs WHERE project_id=?1 ORDER BY created_at DESC LIMIT ?2",
  ).bind(project.id, Math.min(Math.max(limit, 1), 200)).all<RunRecord>();
  return result.results.map(publicRun);
}

/** Diferença do branch do run contra main, calculada no computador do projeto. */
export async function getRunDiff(env: Env, runId: string) {
  const run = await getRun(env, runId);
  const project = await getProject(env, run.project_id);
  const branch = runBranch(run.id);
  const result = await executeInProjectSandbox(env, project.id, {
    command: [
      `git fetch -q artifacts`,
      `if ! git rev-parse -q --verify ${q(`refs/remotes/artifacts/${branch}`)} >/dev/null; then echo "WDW_RESULT {\\"empty\\":true}"; exit 0; fi`,
      `base=$(git merge-base artifacts/${MAIN} ${q(`artifacts/${branch}`)} 2>/dev/null || echo "")`,
      `echo "---STAT---"; git diff --numstat $base ${q(`artifacts/${branch}`)}`,
      `echo "---PATCH---"; git diff $base ${q(`artifacts/${branch}`)} | head -c 1500000`,
    ].join("\n"),
    acknowledgeRisk: true,
    syncBack: false,
  });
  const out = result.result.stdout;
  if (out.includes('"empty":true')) return { runId, branch, files: [], patch: "" };
  const stat = out.split("---STAT---")[1]?.split("---PATCH---")[0] ?? "";
  const patch = out.split("---PATCH---")[1] ?? "";
  const files = stat.trim().split("\n").filter(Boolean).map((line) => {
    const [added, removed, ...path] = line.split("\t");
    return { path: path.join("\t"), added: Number(added) || 0, removed: Number(removed) || 0 };
  });
  return { runId, branch, files, patch: patch.replace(/^\n/, "") };
}

export async function getProjectContext(env: Env, projectId: string) {
  const project = await getProject(env, projectId);
  const [resources, files, manifest] = await Promise.all([
    listResources(env, project.id),
    listTree(env, project.id),
    env.WORKSPACES.get(`projects/${project.slug}/project.json`),
  ]);
  return {
    project: publicProject(project),
    manifest: manifest ? await manifest.json() : null,
    resources: resources.map(publicResource),
    files,
  };
}

type UpsertResourceInput = {
  bindingName: string;
  resourceType: string;
  resourceId?: string | null;
  environment?: string;
  config?: Record<string, unknown>;
};

export async function upsertResource(env: Env, projectId: string, input: UpsertResourceInput) {
  const project = await getProject(env, projectId);
  const bindingName = typeof input.bindingName === "string" ? input.bindingName.trim() : "";
  if (!/^[A-Z_][A-Z0-9_]{0,127}$/.test(bindingName)) {
    throw new HttpError(400, "bindingName must be an uppercase Worker binding identifier");
  }
  if (!RESOURCE_TYPES.has(input.resourceType)) {
    throw new HttpError(400, "Unsupported resourceType", { allowed: [...RESOURCE_TYPES] });
  }
  const environment = input.environment?.trim() || "production";
  if (!/^[a-z0-9][a-z0-9-]{0,62}$/.test(environment)) {
    throw new HttpError(400, "environment must be a lowercase slug");
  }
  const now = new Date().toISOString();
  const id = `${project.id}:${environment}:${bindingName}`;
  await env.CONTROL.prepare(
    `INSERT INTO resources
     (id,project_id,binding_name,resource_type,resource_id,config_json,environment,created_at,updated_at)
     VALUES (?1,?2,?3,?4,?5,?6,?7,?8,?8)
     ON CONFLICT(id) DO UPDATE SET
       resource_type=excluded.resource_type,
       resource_id=excluded.resource_id,
       config_json=excluded.config_json,
       updated_at=excluded.updated_at`,
  ).bind(
    id,
    project.id,
    bindingName,
    input.resourceType,
    input.resourceId ?? null,
    JSON.stringify(input.config ?? {}),
    environment,
    now,
  ).run();
  const resource = await env.CONTROL.prepare("SELECT * FROM resources WHERE id=?1")
    .bind(id)
    .first<import("./db").ResourceRecord>();
  if (!resource) throw new Error("Resource was not persisted");
  return publicResource(resource);
}
