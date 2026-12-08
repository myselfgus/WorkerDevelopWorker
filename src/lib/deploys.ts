import type { Env } from "../types";

/** Chamada à API da Cloudflare com a chave global (a mesma que o sandbox usa para o wrangler). */
async function cloudflareApi<T>(env: Env, path: string): Promise<T> {
  const [key, email] = await Promise.all([env.CF_GLOBAL_API_KEY?.get(), env.CF_GLOBAL_API_EMAIL?.get()]);
  if (!key || !email) throw new Error("Chave da API da Cloudflare indisponível no WDW");
  const response = await fetch(`https://api.cloudflare.com/client/v4/accounts/${env.CLOUDFLARE_ACCOUNT_ID}${path}`, {
    headers: { "X-Auth-Key": key, "X-Auth-Email": email },
  });
  const body = (await response.json()) as { success: boolean; result: T; errors?: { message: string }[] };
  if (!body.success) throw new Error(body.errors?.map((error) => error.message).join("; ") || `HTTP ${response.status}`);
  return body.result;
}

async function scriptTag(env: Env, workerName: string): Promise<string | null> {
  const key = `script-tag:${workerName}`;
  const cached = await env.CACHE.get(key);
  if (cached) return cached;
  const scripts = await cloudflareApi<{ id: string; tag: string }[]>(env, "/workers/scripts");
  const tag = scripts.find((script) => script.id === workerName)?.tag ?? null;
  if (tag) await env.CACHE.put(key, tag, { expirationTtl: 86_400 });
  return tag;
}

/**
 * O Worker tem Workers Builds ligado ao repositório (o push em main já publica)? true/false, ou null se a API não
 * responder (aí o WDW publica ele mesmo: um deploy a mais do mesmo commit não faz mal).
 */
export async function temWorkersBuilds(env: Env, workerName: string): Promise<boolean | null> {
  try {
    const tag = await scriptTag(env, workerName);
    if (!tag) return false;
    await cloudflareApi(env, `/builds/workers/${tag}`);
    return true;
  } catch (error) {
    return /12040|No build configuration/i.test(String(error)) ? false : null;
  }
}

type BuildRow = {
  build_uuid: string;
  status: string;
  build_outcome: string | null;
  created_on: string;
  stopped_on?: string | null;
  build_trigger_metadata?: { branch?: string; commit_hash?: string; commit_message?: string };
};

/** Últimos builds (Workers Builds) e a versão em produção do Worker do projeto. */
export async function deployStatus(env: Env, workerName: string) {
  const tag = await scriptTag(env, workerName);
  if (!tag) return { workerName, deployed: false, builds: [] };
  const [builds, deployments] = await Promise.all([
    cloudflareApi<BuildRow[]>(env, `/builds/workers/${tag}/builds?per_page=5`).catch(() => [] as BuildRow[]),
    cloudflareApi<{ deployments: { id: string; created_on: string; source: string; versions: { version_id: string; percentage: number }[] }[] }>(
      env,
      `/workers/scripts/${encodeURIComponent(workerName)}/deployments`,
    ).catch(() => ({ deployments: [] })),
  ]);
  return {
    workerName,
    deployed: true,
    current: deployments.deployments[0] ?? null,
    builds: builds.map((build) => ({
      id: build.build_uuid,
      status: build.status,
      outcome: build.build_outcome,
      branch: build.build_trigger_metadata?.branch ?? null,
      commit: build.build_trigger_metadata?.commit_hash ?? null,
      message: build.build_trigger_metadata?.commit_message ?? null,
      createdAt: build.created_on,
      finishedAt: build.stopped_on ?? null,
    })),
  };
}
