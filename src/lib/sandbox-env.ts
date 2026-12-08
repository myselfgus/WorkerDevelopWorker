import type { Env } from "../types";

/** Credenciais que os comandos do sandbox recebem (Secrets Store / secret do Worker). Nada fica gravado na imagem. */
export async function commandEnv(env: Env): Promise<Record<string, string>> {
  const read = async (secret?: SecretsStoreSecret) => {
    if (!secret) return undefined;
    try {
      return await secret.get();
    } catch {
      return undefined;
    }
  };
  const [apiKey, email, apiToken, anthropic, gemini, gcpSa, cfAig] = await Promise.all([
    read(env.CF_GLOBAL_API_KEY),
    read(env.CF_GLOBAL_API_EMAIL),
    read(env.CLOUDFLARE_API_TOKEN),
    read(env.ANTHROPIC_API_KEY),
    read(env.GEMINI_API_KEY),
    read(env.GCP_SERVICE_ACCOUNT),
    read(env.CF_AIG_TOKEN),
  ]);
  const values: Record<string, string | undefined> = {
    CLOUDFLARE_ACCOUNT_ID: env.CLOUDFLARE_ACCOUNT_ID,
    // wrangler usa o par chave global + e-mail; o token fica disponível como CF_API_TOKEN para ferramentas que pedem token.
    CLOUDFLARE_API_KEY: apiKey,
    CLOUDFLARE_EMAIL: email,
    CF_API_TOKEN: apiToken,
    GITHUB_TOKEN: env.GITHUB_TOKEN,
    GH_TOKEN: env.GITHUB_TOKEN,
    ANTHROPIC_API_KEY: anthropic,
    GEMINI_API_KEY: gemini,
    GOOGLE_API_KEY: gemini,
    GCP_SERVICE_ACCOUNT: gcpSa,
    CF_AIG_TOKEN: cfAig,
  };
  return Object.fromEntries(Object.entries(values).filter((entry): entry is [string, string] => typeof entry[1] === "string" && entry[1].length > 0));
}
