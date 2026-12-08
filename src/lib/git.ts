import type { Env } from "../types";
import { commandEnv } from "./sandbox-env";
import { projectRemotes, type ProjectRemotes } from "./git-remotes";
import { HttpError } from "./http";

/**
 * Cada projeto do WDW é um repositório git:
 *   artifacts  → Cloudflare Artifacts (fonte oficial; push em main faz build e deploy)
 *   github     → espelho (push depois de cada push em main)
 * No computador do projeto (sandbox) o clone de main fica em /workspace/<slug>;
 * cada run tem um worktree em /workspace/runs/<runId> no branch run/<runId>;
 * cada subagente tem um worktree em /workspace/agents/<agentRunId> no branch agent/<agentRunId>.
 */

export const MAIN = "main";
/** Onde o prefixo projects/<slug>/ do R2 fica montado no computador do projeto. */
export const SANDBOX_PROJECT_MOUNT = "/mnt/project";

export function q(value: string) {
  return `'${value.replaceAll("'", `'"'"'`)}'`;
}

export function repoDir(slug: string) {
  return `/workspace/${slug}`;
}
export function runDir(runId: string) {
  return `/workspace/runs/${runId}`;
}
export function agentDir(agentRunId: string) {
  return `/workspace/agents/${agentRunId}`;
}
export function runBranch(runId: string) {
  return `run/${runId}`;
}
export function agentBranch(agentRunId: string) {
  return `agent/${agentRunId}`;
}

/** Credenciais e remotes do projeto para os comandos git (só no env de cada comando). */
export async function gitEnv(env: Env, slug: string): Promise<{ env: Record<string, string>; remotes: ProjectRemotes }> {
  const [remotes, base] = await Promise.all([projectRemotes(env, slug), commandEnv(env)]);
  if (!remotes.artifacts) {
    throw new HttpError(502, "Artifacts remote unavailable for project", { errors: remotes.errors });
  }
  return {
    remotes,
    env: {
      ...base,
      ARTIFACTS_GIT_TOKEN: remotes.artifacts.token,
      ARTIFACTS_GIT_REMOTE: remotes.artifacts.remote,
      ...(remotes.github ? { GITHUB_GIT_REMOTE: remotes.github.remote } : {}),
    },
  };
}

/** Clona main do Artifacts em /workspace/<slug> (ou atualiza os remotes e busca). Não altera arquivos já clonados. */
export function ensureRepoScript(slug: string): string {
  const dir = repoDir(slug);
  return [
    `set -e`,
    `if [ ! -d ${q(dir)}/.git ]; then`,
    `  rm -rf ${q(dir)}`,
    `  git clone -q --origin artifacts "$ARTIFACTS_GIT_REMOTE" ${q(dir)} 2>/dev/null || { mkdir -p ${q(dir)}; git -C ${q(dir)} init -q -b main; git -C ${q(dir)} remote add artifacts "$ARTIFACTS_GIT_REMOTE"; }`,
    `fi`,
    `cd ${q(dir)}`,
    `git remote set-url artifacts "$ARTIFACTS_GIT_REMOTE"`,
    `if [ -n "$GITHUB_GIT_REMOTE" ]; then git remote get-url github >/dev/null 2>&1 && git remote set-url github "$GITHUB_GIT_REMOTE" || git remote add github "$GITHUB_GIT_REMOTE"; fi`,
    `git fetch -q --prune artifacts || true`,
    `mkdir -p /workspace/runs /workspace/agents`,
  ].join("\n");
}

/**
 * Garante um worktree no branch `branch`. Se o branch já existe no Artifacts, parte dele;
 * senão parte de `base` (padrão: artifacts/main).
 */
export function ensureWorktreeScript(slug: string, dir: string, branch: string, base = `artifacts/${MAIN}`): string {
  const repo = repoDir(slug);
  return [
    `set -e`,
    `cd ${q(repo)}`,
    `if [ -d ${q(dir)}/.git ] || [ -f ${q(dir)}/.git ]; then exit 0; fi`,
    `git worktree prune`,
    `if git rev-parse -q --verify ${q(`refs/remotes/artifacts/${branch}`)} >/dev/null; then`,
    `  git worktree add -q -B ${q(branch)} ${q(dir)} ${q(`artifacts/${branch}`)}`,
    `elif git rev-parse -q --verify ${q(base)} >/dev/null; then`,
    `  git worktree add -q -B ${q(branch)} ${q(dir)} ${q(base)}`,
    `else`,
    `  git worktree add -q --orphan -b ${q(branch)} ${q(dir)}`,
    `fi`,
  ].join("\n");
}

/**
 * Garante o clone do repositório, cria o branch run/<runId> a partir de artifacts/main,
 * faz o push inicial do branch para o Artifacts (para que readFile e listTree funcionem
 * imediatamente no ref do run) e adiciona o worktree em /workspace/runs/<runId>.
 */
export function materializeRunWorktreeScript(slug: string, runId: string): string {
  const repo = repoDir(slug);
  const branch = runBranch(runId);
  const dir = runDir(runId);
  return [
    ensureRepoScript(slug),
    `cd ${q(repo)}`,
    `git worktree prune 2>/dev/null || true`,
    `if ! git rev-parse -q --verify ${q(`refs/remotes/artifacts/${branch}`)} >/dev/null; then`,
    `  git branch -f ${q(branch)} artifacts/${MAIN} 2>/dev/null || git branch -f ${q(branch)} HEAD 2>/dev/null || git checkout -q -b ${q(branch)}`,
    `  git push -q artifacts ${q(branch)}:refs/heads/${q(branch)} 2>/dev/null || true`,
    `fi`,
    ensureWorktreeScript(slug, dir, branch),
  ].join("\n");
}

/**
 * Faz commit de tudo o que mudou em `dir` e push do HEAD para `branch` no Artifacts.
 * Em main: rebase sobre artifacts/main antes do push e espelho no GitHub depois.
 * Imprime uma linha final `WDW_RESULT {...}` com o hash.
 */
export function commitAndPushScript(dir: string, branch: string, message: string): string {
  const isMain = branch === MAIN;
  return [
    `set -e`,
    `cd ${q(dir)}`,
    `git add -A`,
    `changed=0`,
    `if ! git diff --cached --quiet 2>/dev/null || ! git rev-parse -q --verify HEAD >/dev/null; then git commit -q -m ${q(message)} --allow-empty-message && changed=1 || true; fi`,
    ...(isMain ? [`git fetch -q artifacts ${MAIN} 2>/dev/null && git rebase -q artifacts/${MAIN} || true`] : []),
    `pushed=0`,
    `if git rev-parse -q --verify HEAD >/dev/null; then git push -q artifacts HEAD:refs/heads/${branch} && pushed=1; fi`,
    ...(isMain ? [`mirror=0; if git remote get-url github >/dev/null 2>&1; then git push -q github HEAD:refs/heads/${MAIN} && mirror=1 || true; fi`] : [`mirror=0`]),
    `head=$(git rev-parse -q --verify HEAD || echo "")`,
    `echo "WDW_RESULT {\\"changed\\":$changed,\\"pushed\\":$pushed,\\"mirrored\\":$mirror,\\"head\\":\\"$head\\",\\"branch\\":\\"${branch}\\"}"`,
  ].join("\n");
}

/**
 * Integra `branch` em main no clone /workspace/<slug> e faz push para o Artifacts e o GitHub.
 * Se houver conflito, aborta e sai com código 3 sem tocar em main.
 */
export function mergeIntoMainScript(slug: string, branch: string, message: string): string {
  const repo = repoDir(slug);
  return [
    `set -e`,
    `cd ${q(repo)}`,
    `git fetch -q artifacts`,
    `git rev-parse -q --verify ${q(`refs/remotes/artifacts/${branch}`)} >/dev/null || { echo "branch ${branch} não existe no Artifacts" >&2; exit 4; }`,
    `git checkout -q -B ${MAIN} artifacts/${MAIN} 2>/dev/null || git checkout -q -B ${MAIN} ${q(`artifacts/${branch}`)}`,
    `if ! git merge -q --no-ff -m ${q(message)} ${q(`artifacts/${branch}`)}; then git merge --abort || true; echo "conflito ao integrar ${branch} em ${MAIN}" >&2; exit 3; fi`,
    `git push -q artifacts ${MAIN}`,
    `mirror=0; if git remote get-url github >/dev/null 2>&1; then git push -q github ${MAIN} && mirror=1 || true; fi`,
    `echo "WDW_RESULT {\\"head\\":\\"$(git rev-parse HEAD)\\",\\"mirrored\\":$mirror}"`,
  ].join("\n");
}

/**
 * Publica o Worker a partir de main no computador do projeto (wrangler deploy), para projetos sem Workers Builds ligado
 * ao repositório. Instala as dependências só quando faltam ou quando o package-lock.json mudou.
 */
export function deployMainScript(slug: string): string {
  const repo = repoDir(slug);
  return [
    `set -e`,
    `cd ${q(repo)}`,
    `git fetch -q artifacts ${MAIN}`,
    `git checkout -q -B ${MAIN} artifacts/${MAIN}`,
    `if [ -f package-lock.json ] && { [ ! -d node_modules ] || [ package-lock.json -nt node_modules/.package-lock.json ]; }; then npm ci --silent --no-audit --no-fund >/dev/null; elif [ -f package.json ] && [ ! -d node_modules ]; then npm install --silent --no-audit --no-fund >/dev/null; fi`,
    `out=$(npx --yes wrangler deploy 2>&1) || { echo "$out" | tail -40 >&2; exit 5; }`,
    `ver=$(printf '%s\n' "$out" | sed -n 's/.*Current Version ID: \\([0-9a-f-]*\\).*/\\1/p' | tail -1)`,
    `echo "WDW_RESULT {\\"head\\":\\"$(git rev-parse HEAD)\\",\\"version\\":\\"$ver\\"}"`,
  ].join("\n");
}

/** Copia a árvore de main para o prefixo projects/<slug>/source/current do bucket montado. */
export function syncMainToR2Script(slug: string, mount: string): string {
  const repo = repoDir(slug);
  const tmp = `/tmp/wdw-export-${slug}`;
  return [
    `set -e`,
    `cd ${q(repo)}`,
    `git fetch -q artifacts ${MAIN}`,
    `rm -rf ${q(tmp)} && mkdir -p ${q(tmp)}`,
    `git archive artifacts/${MAIN} | tar -x -C ${q(tmp)}`,
    `mkdir -p ${q(`${mount}/source/current`)}`,
    `rsync -a --delete --inplace ${q(`${tmp}/`)} ${q(`${mount}/source/current/`)}`,
    `rm -rf ${q(tmp)}`,
    `echo "WDW_RESULT {\\"head\\":\\"$(git rev-parse artifacts/${MAIN})\\"}"`,
  ].join("\n");
}

/** Lê a linha `WDW_RESULT {...}` impressa pelos scripts acima. */
export function parseResult<T = Record<string, unknown>>(stdout: string): T | null {
  const line = stdout.split("\n").reverse().find((row) => row.startsWith("WDW_RESULT "));
  if (!line) return null;
  try {
    return JSON.parse(line.slice("WDW_RESULT ".length)) as T;
  } catch {
    return null;
  }
}

/** Lê um arquivo do Artifacts sem container. */
export async function readArtifactsFile(env: Env, slug: string, ref: string, path: string) {
  const repo = await env.ARTIFACTS.get(slug);
  try {
    const blob = await repo.readFile({ ref, path });
    if (!blob) return null;
    return { contentType: blob.type || "text/plain; charset=utf-8", size: blob.size, content: await blob.text() };
  } finally {
    repo[Symbol.dispose]?.();
  }
}

/** Lista a árvore de um ref do Artifacts (recursivo, até `limit` arquivos). */
export async function listArtifactsTree(env: Env, slug: string, ref: string, prefix = "", limit = 2000) {
  const repo = await env.ARTIFACTS.get(slug);
  try {
    const [commit] = await repo.log({ ref, limit: 1 });
    if (!commit) return null;
    const files: { path: string; hash: string; mode: string }[] = [];
    const walk = async (treeHash: string, base: string): Promise<void> => {
      if (files.length >= limit) return;
      const entries = (await repo.readTree(treeHash)) ?? [];
      for (const entry of entries) {
        const path = base ? `${base}/${entry.name}` : entry.name;
        if (entry.type === "tree") {
          if (!prefix || path.startsWith(prefix) || prefix.startsWith(`${path}/`)) await walk(entry.hash, path);
        } else if (!prefix || path.startsWith(prefix)) {
          files.push({ path, hash: entry.hash, mode: entry.mode });
          if (files.length >= limit) return;
        }
      }
    };
    await walk(commit.treeHash, "");
    return { commit: commit.hash, files };
  } finally {
    repo[Symbol.dispose]?.();
  }
}

/** Histórico de um ref do Artifacts. */
export async function artifactsLog(env: Env, slug: string, ref: string, limit = 20) {
  const repo = await env.ARTIFACTS.get(slug);
  try {
    return await repo.log({ ref, limit });
  } finally {
    repo[Symbol.dispose]?.();
  }
}
