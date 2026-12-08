/// <reference types="node" />
import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  commitAndPushScript,
  deployMainScript,
  ensureRepoScript,
  ensureWorktreeScript,
  mergeIntoMainScript,
  parseResult,
  repoDir,
  runBranch,
  runDir,
} from "../src/lib/git";

const sh = (script: string, env: Record<string, string>) =>
  spawnSync("bash", ["-c", script], {
    env: { ...process.env, GIT_TERMINAL_PROMPT: "0", GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@t", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@t", ...env },
    encoding: "utf8",
  });
const git = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8" }).trim();

describe("scripts git do computador do projeto", () => {
  let canRun = true;
  try {
    mkdirSync("/workspace", { recursive: true });
  } catch {
    canRun = false;
  }

  const slug = `wdw-test-${process.pid}-${Date.now()}`;
  const tmp = mkdtempSync(join(tmpdir(), "wdw-git-"));
  const bare = join(tmp, "artifacts.git");
  const env = { ARTIFACTS_GIT_REMOTE: `file://${bare}` };

  beforeAll(() => {
    if (!canRun) return;
    execFileSync("git", ["init", "-q", "--bare", "-b", "main", bare]);
    const seed = join(tmp, "seed");
    execFileSync("git", ["init", "-q", "-b", "main", seed]);
    writeFileSync(join(seed, "a.txt"), "linha 1\n");
    git(seed, "add", "-A");
    git(seed, "-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "-m", "inicial");
    git(seed, "push", "-q", bare, "main");
  });
  afterAll(() => {
    if (!canRun) return;
    rmSync(tmp, { recursive: true, force: true });
    rmSync(repoDir(slug), { recursive: true, force: true });
    rmSync("/workspace/runs", { recursive: true, force: true });
  });

  it.skipIf(!canRun)("clona main, cria o worktree do run, faz commit/push do branch e integra em main", () => {
    expect(sh(ensureRepoScript(slug), env).status).toBe(0);
    const run = `run-${Date.now()}`;
    const dir = runDir(run);
    const wt = sh(ensureWorktreeScript(slug, dir, runBranch(run)), env);
    expect(wt.status, wt.stderr).toBe(0);
    writeFileSync(join(dir, "b.txt"), "novo\n");
    const pushed = sh(commitAndPushScript(dir, runBranch(run), "adiciona b"), env);
    expect(pushed.status, pushed.stderr).toBe(0);
    const result = parseResult<{ changed: number; pushed: number; head: string }>(pushed.stdout);
    expect(result?.changed).toBe(1);
    expect(result?.pushed).toBe(1);
    expect(git(tmp, "--git-dir", bare, "rev-parse", runBranch(run))).toBe(result?.head);

    const merged = sh(mergeIntoMainScript(slug, runBranch(run), "merge"), env);
    expect(merged.status, merged.stderr).toBe(0);
    expect(git(tmp, "--git-dir", bare, "show", "main:b.txt")).toBe("novo");
  });

  it.skipIf(!canRun)("conflito no merge sai com código 3 e não altera main", () => {
    const before = git(tmp, "--git-dir", bare, "rev-parse", "main");
    const runA = `a-${Date.now()}`;
    const runB = `b-${Date.now()}`;
    for (const [run, text] of [[runA, "versão A\n"], [runB, "versão B\n"]] as const) {
      expect(sh(ensureWorktreeScript(slug, runDir(run), runBranch(run)), env).status).toBe(0);
      writeFileSync(join(runDir(run), "a.txt"), text);
      expect(sh(commitAndPushScript(runDir(run), runBranch(run), `muda a em ${run}`), env).status).toBe(0);
    }
    expect(sh(mergeIntoMainScript(slug, runBranch(runA), "merge A"), env).status).toBe(0);
    const afterA = git(tmp, "--git-dir", bare, "rev-parse", "main");
    expect(afterA).not.toBe(before);
    const conflict = sh(mergeIntoMainScript(slug, runBranch(runB), "merge B"), env);
    expect(conflict.status).toBe(3);
    expect(git(tmp, "--git-dir", bare, "rev-parse", "main")).toBe(afterA);
  });

  it.skipIf(!canRun)("deploy de main: roda o wrangler na pasta de main e devolve a versão; falha sai com código 5", () => {
    expect(sh(ensureRepoScript(slug), env).status).toBe(0);
    const bin = join(tmp, "bin");
    mkdirSync(bin, { recursive: true });
    const npx = join(bin, "npx");
    writeFileSync(npx, '#!/bin/sh\necho "pwd=$(pwd) args=$*"\necho "Uploaded x"\necho "Current Version ID: d33e4100-cbc8-4d6c-881a-0d599e0b6302"\n', { mode: 0o755 });
    const ok = sh(deployMainScript(slug), { ...env, PATH: `${bin}:${process.env.PATH}` });
    expect(ok.status, ok.stderr).toBe(0);
    expect(parseResult<{ head: string; version: string }>(ok.stdout)).toEqual({
      head: git(tmp, "--git-dir", bare, "rev-parse", "main"),
      version: "d33e4100-cbc8-4d6c-881a-0d599e0b6302",
    });
    writeFileSync(npx, '#!/bin/sh\necho "✘ [ERROR] falhou o build"\nexit 1\n', { mode: 0o755 });
    const falha = sh(deployMainScript(slug), { ...env, PATH: `${bin}:${process.env.PATH}` });
    expect(falha.status).toBe(5);
    expect(falha.stderr).toContain("falhou o build");
  });

  it.skipIf(!canRun)("commit sem mudança não cria commit, mas o branch continua enviado", () => {
    const run = `noop-${Date.now()}`;
    expect(sh(ensureWorktreeScript(slug, runDir(run), runBranch(run)), env).status).toBe(0);
    const pushed = sh(commitAndPushScript(runDir(run), runBranch(run), "nada"), env);
    expect(pushed.status, pushed.stderr).toBe(0);
    expect(parseResult<{ changed: number; pushed: number }>(pushed.stdout)).toMatchObject({ changed: 0, pushed: 1 });
  });
});
