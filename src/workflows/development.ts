import { WorkflowEntrypoint, type WorkflowEvent, type WorkflowStep } from "cloudflare:workers";
import type { DevelopmentWorkflowParams, Env } from "../types";
import { getProject, getRun } from "../lib/db";
import { deployMainScript, gitEnv, MAIN, materializeRunWorktreeScript, mergeIntoMainScript, parseResult, runBranch } from "../lib/git";
import { temWorkersBuilds } from "../lib/deploys";

/**
 * Integração de um run em main:
 *   1. merge de run/<id> em main no computador do projeto e push para o Artifacts
 *      e espelho no GitHub; depois o deploy do Worker (Workers Builds pelo push, ou wrangler deploy no computador);
 *   2. cópia de main para projects/<slug>/source/current no R2;
 *   3. release no D1 com o hash do commit.
 * Um conflito não altera main: o run fica "failed" com a mensagem do git.
 */
export class DevelopmentWorkflow extends WorkflowEntrypoint<Env, DevelopmentWorkflowParams> {
  async run(event: WorkflowEvent<DevelopmentWorkflowParams>, step: WorkflowStep) {
    const { action, runId, projectId } = event.payload;

    if (action === "prepare") {
      const project = await step.do("load project", () => getProject(this.env, projectId));
      const run = await step.do("load run", () => getRun(this.env, runId));

      await step.do("materialize worktree", { retries: { limit: 2, delay: "5 seconds" } }, async () => {
        const git = (await gitEnv(this.env, project.slug)).env;
        const sandbox = this.env.SANDBOX.getByName(`wdw-${project.slug}`);
        const result = await sandbox.exec(
          materializeRunWorktreeScript(project.slug, run.id),
          { cwd: "/", env: git, timeoutMs: 120_000 },
        );
        return { ok: result.success, stdout: result.stdout.slice(0, 1000), stderr: result.stderr.slice(0, 1000) };
      });

      await step.do("mark running", async () => {
        const now = new Date().toISOString();
        await this.env.CONTROL.prepare("UPDATE runs SET status='running',started_at=?1 WHERE id=?2")
          .bind(now, runId)
          .run();
        await this.env.JOBS.send({ type: "run-prepared", runId, projectId: project.id, at: now });
      });

      return { action, runId, ready: true };
    }

    if (action !== "commit") return { action, runId, skipped: true };
    const project = await step.do("load project", () => getProject(this.env, projectId));
    const run = await step.do("load run", () => getRun(this.env, runId));
    const branch = runBranch(run.id);

    const merged = await step.do("merge run into main", { retries: { limit: 2, delay: "10 seconds", backoff: "linear" } }, async () => {
      const git = (await gitEnv(this.env, project.slug)).env;
      const sandbox = this.env.SANDBOX.getByName(`wdw-${project.slug}`);
      const result = await sandbox.exec(
        mergeIntoMainScript(project.slug, branch, `merge ${branch}: ${run.intent.split("\n")[0].slice(0, 160)}`),
        { cwd: "/", env: git, timeoutMs: 300_000 },
      );
      const parsed = parseResult<{ head: string; mirrored: number }>(result.stdout);
      return {
        ok: result.success && Boolean(parsed?.head),
        exitCode: result.exitCode,
        head: parsed?.head ?? null,
        mirrored: parsed?.mirrored === 1,
        error: result.success ? null : (result.stderr || result.stdout).slice(0, 2000),
      };
    });

    if (!merged.ok) {
      await step.do("record failure", async () => {
        const now = new Date().toISOString();
        await this.env.CONTROL.prepare("UPDATE runs SET status='failed',finished_at=?1,result_json=?2 WHERE id=?3")
          .bind(now, JSON.stringify({ merge: merged }), runId)
          .run();
        await this.env.JOBS.send({ type: "run-failed", runId, projectId: project.id, at: now });
      });
      return { action, runId, merged };
    }

    const r2 = await step.do("copy main to R2", { retries: { limit: 2, delay: "10 seconds", backoff: "linear" } }, async () => {
      const git = (await gitEnv(this.env, project.slug)).env;
      const synced = await this.env.SANDBOX.getByName(`wdw-${project.slug}`).syncMainToR2(git);
      return { head: synced.head, error: synced.error ?? null };
    });

    // Publicar: quem tem Workers Builds ligado ao repositório já publica pelo push em main; os outros, o WDW publica
    // com wrangler deploy no computador do projeto.
    const deploy = await step.do("deploy worker", { retries: { limit: 1, delay: "20 seconds" }, timeout: "15 minutes" }, async () => {
      const workerName = project.worker_name ?? project.slug;
      if ((await temWorkersBuilds(this.env, workerName)) === true) return { ok: true, by: "workers-builds", version: null, error: null };
      const git = (await gitEnv(this.env, project.slug)).env;
      const result = await this.env.SANDBOX.getByName(`wdw-${project.slug}`).exec(deployMainScript(project.slug), {
        cwd: "/",
        env: git,
        timeoutMs: 600_000,
      });
      const parsed = parseResult<{ head: string; version: string }>(result.stdout);
      return {
        ok: result.success && Boolean(parsed),
        by: "wrangler",
        version: parsed?.version || null,
        error: result.success ? null : (result.stderr || result.stdout).slice(-2000),
      };
    });

    const releaseId = await step.do("record release", async () => {
      const now = new Date().toISOString();
      const id = `release-${merged.head!.slice(0, 12)}-${Date.now()}`;
      await this.env.CONTROL.batch([
        this.env.CONTROL.prepare(
          `INSERT INTO releases
           (id,project_id,source_snapshot_prefix,manifest_key,status,created_by_run_id,created_at)
           VALUES (?1,?2,?3,?4,'candidate',?5,?6)`,
        ).bind(id, project.id, `artifacts:${project.slug}@${merged.head}`, `artifacts:${project.slug}/${MAIN}`, runId, now),
        this.env.CONTROL.prepare(
          "UPDATE runs SET status='succeeded',finished_at=?1,result_json=?2 WHERE id=?3",
        ).bind(now, JSON.stringify({ releaseId: id, head: merged.head, mirrored: merged.mirrored, r2, deploy }), runId),
        this.env.CONTROL.prepare("UPDATE projects SET updated_at=?1 WHERE id=?2").bind(now, project.id),
      ]);
      await this.env.JOBS.send({ type: "run-completed", runId, projectId: project.id, at: now });
      return id;
    });

    return { action, runId, releaseId, head: merged.head, r2, deploy };
  }
}
