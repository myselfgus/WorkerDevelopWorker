import type { Env } from "../types";

/**
 * Cada projeto do WDW é um repositório git com dois remotes:
 *   artifacts → Cloudflare Artifacts, namespace do binding ARTIFACTS, repo = slug do projeto
 *   github    → github.com/<dono do GITHUB_TOKEN>/<slug> (privado)
 * Os repositórios são criados quando não existem. Tokens só circulam no env de cada comando.
 */
export type ProjectRemotes = {
  artifacts: { remote: string; token: string } | null;
  github: { remote: string } | null;
  errors: string[];
};

const GITHUB_API = "https://api.github.com";

async function artifactsRemote(env: Env, slug: string): Promise<{ remote: string; token: string }> {
  try {
    const repo = await env.ARTIFACTS.get(slug);
    try {
      const [info, token] = await Promise.all([repo.info(), repo.createToken("write", 3600)]);
      return { remote: info.remote, token: token.plaintext };
    } finally {
      repo[Symbol.dispose]?.();
    }
  } catch (error) {
    if ((error as { code?: string })?.code !== "NOT_FOUND") throw error;
    const created = await env.ARTIFACTS.create(slug, { description: `WDW — projeto ${slug}`, setDefaultBranch: "main" });
    return { remote: created.remote, token: created.token };
  }
}

async function github(env: Env, path: string, init: RequestInit = {}): Promise<Response> {
  return fetch(`${GITHUB_API}${path}`, {
    ...init,
    headers: {
      authorization: `Bearer ${env.GITHUB_TOKEN}`,
      accept: "application/vnd.github+json",
      "x-github-api-version": "2022-11-28",
      "user-agent": "wdw",
      ...(init.body ? { "content-type": "application/json" } : {}),
    },
  });
}

async function githubRemote(env: Env, slug: string): Promise<{ remote: string }> {
  const cacheKey = `git:github-owner`;
  let owner = await env.CACHE.get(cacheKey);
  if (!owner) {
    const me = await github(env, "/user");
    if (!me.ok) throw new Error(`GitHub /user: HTTP ${me.status}`);
    owner = ((await me.json()) as { login: string }).login;
    await env.CACHE.put(cacheKey, owner, { expirationTtl: 86_400 });
  }
  const existing = await github(env, `/repos/${owner}/${slug}`);
  if (existing.status === 404) {
    const created = await github(env, "/user/repos", {
      method: "POST",
      body: JSON.stringify({ name: slug, private: true, auto_init: false, description: `WDW — projeto ${slug}` }),
    });
    if (!created.ok && created.status !== 422) throw new Error(`GitHub create ${slug}: HTTP ${created.status}`);
  } else if (!existing.ok) {
    throw new Error(`GitHub ${owner}/${slug}: HTTP ${existing.status}`);
  }
  return { remote: `https://github.com/${owner}/${slug}.git` };
}

export async function projectRemotes(env: Env, slug: string): Promise<ProjectRemotes> {
  const errors: string[] = [];
  const [artifacts, gh] = await Promise.all([
    artifactsRemote(env, slug).catch((error) => {
      errors.push(`artifacts: ${(error as Error).message}`);
      return null;
    }),
    env.GITHUB_TOKEN
      ? githubRemote(env, slug).catch((error) => {
          errors.push(`github: ${(error as Error).message}`);
          return null;
        })
      : Promise.resolve(null),
  ]);
  return { artifacts, github: gh, errors };
}
