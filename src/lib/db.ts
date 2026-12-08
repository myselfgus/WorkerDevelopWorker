import type { Env, ProjectRecord, RunRecord } from "../types";
import { HttpError } from "./http";

export type ResourceRecord = {
  id: string;
  project_id: string;
  binding_name: string;
  resource_type: string;
  resource_id: string | null;
  config_json: string;
  environment: string;
  created_at: string;
  updated_at: string;
};

export async function listProjects(env: Env): Promise<ProjectRecord[]> {
  const result = await env.CONTROL.prepare(
    "SELECT * FROM projects ORDER BY updated_at DESC LIMIT 200",
  ).all<ProjectRecord>();
  return result.results;
}

export async function getProject(env: Env, idOrSlug: string): Promise<ProjectRecord> {
  const project = await env.CONTROL.prepare(
    "SELECT * FROM projects WHERE id = ?1 OR slug = ?1 LIMIT 1",
  ).bind(idOrSlug).first<ProjectRecord>();
  if (!project) throw new HttpError(404, "Project not found");
  return project;
}

export async function getRun(env: Env, runId: string): Promise<RunRecord> {
  const run = await env.CONTROL.prepare("SELECT * FROM runs WHERE id = ?1")
    .bind(runId)
    .first<RunRecord>();
  if (!run) throw new HttpError(404, "Run not found");
  return run;
}

export async function listResources(env: Env, projectId: string): Promise<ResourceRecord[]> {
  const project = await getProject(env, projectId);
  const result = await env.CONTROL.prepare(
    "SELECT * FROM resources WHERE project_id = ?1 ORDER BY environment,binding_name",
  ).bind(project.id).all<ResourceRecord>();
  return result.results;
}

export function publicResource(resource: ResourceRecord) {
  return {
    id: resource.id,
    projectId: resource.project_id,
    bindingName: resource.binding_name,
    resourceType: resource.resource_type,
    resourceId: resource.resource_id,
    config: JSON.parse(resource.config_json || "{}"),
    environment: resource.environment,
    createdAt: resource.created_at,
    updatedAt: resource.updated_at,
  };
}

export function publicProject(project: ProjectRecord) {
  return {
    id: project.id,
    slug: project.slug,
    workerName: project.worker_name,
    displayName: project.display_name,
    sourcePrefix: project.source_prefix,
    sourceMode: project.source_mode,
    status: project.status,
    architecture: JSON.parse(project.architecture_json || "{}"),
    createdAt: project.created_at,
    updatedAt: project.updated_at,
  };
}

export function publicRun(run: RunRecord) {
  return {
    id: run.id,
    projectId: run.project_id,
    requestedBy: run.requested_by,
    intent: run.intent,
    status: run.status,
    workflowInstanceId: run.workflow_instance_id,
    sandboxId: run.sandbox_id,
    worktreePrefix: run.worktree_prefix,
    baseReleaseId: run.base_release_id,
    result: JSON.parse(run.result_json || "{}"),
    createdAt: run.created_at,
    startedAt: run.started_at,
    finishedAt: run.finished_at,
  };
}
