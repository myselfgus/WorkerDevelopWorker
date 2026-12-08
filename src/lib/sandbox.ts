import type { Env } from "../types";
import { getProject, getRun } from "./db";
import { HttpError } from "./http";
import {
  commitAndPushScript,
  ensureRepoScript,
  ensureWorktreeScript,
  gitEnv,
  MAIN,
  parseResult,
  q,
  repoDir,
  runBranch,
  runDir,
} from "./git";

export { commandEnv } from "./sandbox-env";

export type SandboxExecInput = {
  command: string;
  runId?: string;
  cwd?: string;
  timeoutMs?: number;
  syncBack?: boolean;
  acknowledgeRisk: boolean;
  /** Variáveis extras só para o comando. */
  env?: Record<string, string>;
  /** Mensagem do commit quando syncBack (padrão: a primeira linha do comando). */
  message?: string;
};

export function cleanCwd(cwd?: string) {
  if (!cwd) return ".";
  if (cwd.startsWith("/") || cwd.includes("..") || cwd.includes("\0")) {
    throw new HttpError(400, "cwd must be a safe path relative to the project workspace");
  }
  return cwd;
}

/** Deixa a pasta de trabalho igual ao branch no Artifacts (mantém arquivos ignorados, como node_modules). */
function resetToRemoteScript(dir: string, branch: string): string {
  return [
    `cd ${q(dir)}`,
    `if git rev-parse -q --verify ${q(`refs/remotes/artifacts/${branch}`)} >/dev/null; then`,
    `  git checkout -q -B ${q(branch)} ${q(`artifacts/${branch}`)} && git reset -q --hard ${q(`artifacts/${branch}`)} && git clean -fdq`,
    `fi`,
  ].join("\n");
}

/**
 * Roda um comando no computador do projeto.
 * Sem runId: na cópia de main (/workspace/<slug>). Com syncBack (padrão), o que mudou vira commit em main,
 * com push para o Artifacts (o que dispara o build e o deploy do Worker), espelho no GitHub e cópia no R2.
 * Com runId: no worktree do run (branch run/<id>); com syncBack, commit e push do branch do run.
 */
export async function executeInProjectSandbox(env: Env, projectId: string, input: SandboxExecInput) {
  if (!input.acknowledgeRisk) {
    throw new HttpError(409, "acknowledgeRisk=true is required for shell execution");
  }
  if (typeof input.command !== "string" || !input.command.trim() || input.command.length > 50_000) {
    throw new HttpError(400, "A command up to 50,000 characters is required");
  }
  const project = await getProject(env, projectId);
  const run = input.runId ? await getRun(env, input.runId) : null;
  if (run && run.project_id !== project.id) throw new HttpError(409, "Run belongs to another project");

  const sandboxId = `wdw-${project.slug}`;
  const sandbox = env.SANDBOX.getByName(sandboxId);
  const { env: git, remotes } = await gitEnv(env, project.slug);

  // Edições do OpenCode ficam no branch `opencode` antes de qualquer outra operação.
  await sandbox.saveOpenCode().catch(() => undefined);

  const dir = run ? runDir(run.id) : repoDir(project.slug);
  const branch = run ? runBranch(run.id) : MAIN;
  const prepare = [
    ensureRepoScript(project.slug),
    ...(run ? [ensureWorktreeScript(project.slug, dir, branch)] : []),
    resetToRemoteScript(dir, branch),
  ].join("\n");
  const prepared = await sandbox.exec(prepare, { cwd: "/", timeoutMs: 180_000, env: git });
  if (!prepared.success) {
    throw new Error(`Project checkout failed (exit ${prepared.exitCode}): ${(prepared.stderr || prepared.stdout).slice(0, 2000)}`);
  }

  const cwd = `${dir}/${cleanCwd(input.cwd)}`.replace(/\/\.?$/, "");
  const result = await sandbox.exec(input.command, {
    cwd,
    timeoutMs: Math.min(Math.max(input.timeoutMs ?? 300_000, 1_000), 1_800_000),
    env: { ...git, ...(input.env ?? {}) },
  });

  let commit: Record<string, unknown> | null = null;
  let r2: { head: string | null; error?: string } | null = null;
  if (input.syncBack !== false) {
    const message = input.message ?? `wdw: ${input.command.split("\n")[0].slice(0, 120)}`;
    const pushed = await sandbox.exec(commitAndPushScript(dir, branch, message), { cwd: "/", timeoutMs: 180_000, env: git });
    if (!pushed.success) {
      throw new Error(`Project commit/push failed (exit ${pushed.exitCode}): ${(pushed.stderr || pushed.stdout).slice(0, 2000)}`);
    }
    commit = parseResult(pushed.stdout);
    if (!run && commit?.changed === 1) r2 = await sandbox.syncMainToR2(git);
  }

  if (run) {
    await env.CONTROL.prepare("UPDATE runs SET sandbox_id=?1,status='waiting' WHERE id=?2")
      .bind(sandboxId, run.id)
      .run();
  }
  return {
    sandboxId,
    projectId: project.id,
    runId: run?.id ?? null,
    cwd,
    branch,
    syncedBack: input.syncBack !== false,
    commit,
    r2,
    git: {
      artifacts: remotes.artifacts?.remote ?? null,
      github: remotes.github?.remote ?? null,
      errors: remotes.errors,
    },
    result,
  };
}
