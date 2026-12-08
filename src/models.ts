import { wrapLanguageModel, type LanguageModel, type LanguageModelMiddleware } from "ai";
import { createGoogleGenerativeAI } from "@ai-sdk/google";
import { createXai } from "@ai-sdk/xai";
import { createAnthropic } from "@ai-sdk/anthropic";
import { createAI } from "agents/models/ai-sdk";
import type { Env } from "./types";

/** Gateway do AI Gateway usado pelos agentes do WDW (Workers AI e xAI, com a chave BYOK grok). */
export const GATEWAY_ID = "wdw";

/** Gateway com a chave BYOK do Vertex AI (google-vertex-ai) usada pelos modelos Gemini. */
export const VERTEX_GATEWAY_ID = "voither";

/**
 * Modelos disponíveis aos agentes. O id é `<provedor>/<modelo>`:
 *   google/<modelo>     → Gemini no Vertex AI pelo AI Gateway "voither" (binding AI, BYOK google-vertex-ai)
 *   xai/<modelo>        → Grok (Responses API da xAI) pelo AI Gateway "wdw" (binding AI, BYOK grok)
 *   workers-ai/@cf/...  → Workers AI pelo binding AI (gateway "wdw")
 *   anthropic/<modelo>  → Claude (API da Anthropic) pelo AI Gateway "wdw", com o token do gateway (CF_AIG_TOKEN)
 * Nenhuma chave fica no código: o gateway troca a credencial.
 */
export const MODELS = [
  { id: "anthropic/claude-opus-5-5", label: "Claude Opus 5.5", provider: "anthropic" },
  { id: "anthropic/claude-sonnet-5-5", label: "Claude Sonnet 5.5", provider: "anthropic" },
  { id: "anthropic/claude-haiku-5-5", label: "Claude Haiku 5.5", provider: "anthropic" },
  { id: "google/gemini-4-carbon", label: "Gemini 4 Carbon", provider: "google" },
  { id: "google/gemini-4-argon", label: "Gemini 4 Argon", provider: "google" },
  { id: "google/gemini-4-hydrogen", label: "Gemini 4 Hydrogen", provider: "google" },
  { id: "google/gemini-3.8-flash", label: "Gemini 3.8 Flash", provider: "google" },
  { id: "xai/grok-4.7", label: "Grok 4.7", provider: "xai" },
  { id: "workers-ai/@cf/deepseek-ai/deepseek-v4-pro-0813", label: "DeepSeek V4 Pro", provider: "workers-ai" },
  { id: "workers-ai/@cf/zai-org/glm-5.3", label: "GLM 5.3", provider: "workers-ai" },
  { id: "workers-ai/@cf/deepseek-ai/deepseek-v4.1-flash-1017", label: "DeepSeek V4.1 Flash", provider: "workers-ai" },
  { id: "workers-ai/@cf/thinkingmachines/inkling-2-small", label: "Inkling 2 Small", provider: "workers-ai" },
] as const;

export type ModelId = (typeof MODELS)[number]["id"] | (string & {});

/** Papéis dos subagentes e o modelo inicial de cada um. */
export const ROLE_DEFAULT_MODELS = {
  builder: "anthropic/claude-sonnet-5-5",
  reviewer: "anthropic/claude-sonnet-5-5",
  tester: "anthropic/claude-haiku-5-5",
  researcher: "anthropic/claude-haiku-5-5",
  optimizer: "anthropic/claude-sonnet-5-5",
} as const;

/** Nível de raciocínio (thinkingLevel do Gemini) de cada papel e do agente do projeto. */
export type ThinkingLevel = "low" | "medium" | "high";
export const ROLE_THINKING: Record<keyof typeof ROLE_DEFAULT_MODELS, ThinkingLevel> = {
  builder: "high",
  reviewer: "high",
  tester: "medium",
  researcher: "high",
  optimizer: "high",
};
export const PROJECT_THINKING: ThinkingLevel = "high";

export type SpecialistRole = keyof typeof ROLE_DEFAULT_MODELS;
export const SPECIALIST_ROLES = Object.keys(ROLE_DEFAULT_MODELS) as SpecialistRole[];

/** Modelo inicial do agente principal do projeto. */
export const DEFAULT_PROJECT_MODEL: ModelId = "anthropic/claude-sonnet-5-5";

/** Modelo de resumo da compactação das conversas (barato e rápido). */
export const COMPACTION_MODEL: ModelId = "anthropic/claude-haiku-5-5";

/** Consultor (advisor_20260301) dos agentes que rodam em Sonnet ou Haiku. */
export const ADVISOR_MODEL = "claude-opus-5-5";

export function isKnownModel(id: string): boolean {
  return MODELS.some((model) => model.id === id);
}

/** Id do catálogo de um modelo Claude (API da Anthropic). */
export function isAnthropic(id: string): boolean {
  return id.startsWith("anthropic/");
}

/** Modelo Claude que pode consultar o Opus 5.5 pelo consultor (Sonnet e Haiku). */
export function hasAdvisor(id: string): boolean {
  return isAnthropic(id) && !id.endsWith(ADVISOR_MODEL);
}

/** Endereço da API da Anthropic pelo AI Gateway "wdw" (a chave da Anthropic também fica no gateway). */
export function anthropicGatewayBase(env: Env): string {
  return `https://gateway.ai.cloudflare.com/v1/${env.CLOUDFLARE_ACCOUNT_ID}/${GATEWAY_ID}/anthropic/v1`;
}

/** Claude pelo AI Gateway "wdw": token do gateway em cf-aig-authorization e a chave da Anthropic do Secrets Store. */
export async function anthropicModel(env: Env, model: string): Promise<LanguageModel> {
  const [token, key] = await Promise.all([env.CF_AIG_TOKEN?.get(), env.ANTHROPIC_API_KEY?.get()]);
  if (!token) throw new Error("CF_AIG_TOKEN ausente: sem ele o AI Gateway wdw recusa o pedido ao Claude.");
  const anthropic = createAnthropic({
    baseURL: anthropicGatewayBase(env),
    apiKey: key?.trim() || "gateway",
    headers: { "cf-aig-authorization": `Bearer ${token.trim()}` },
  });
  return anthropic(model);
}

/** Caminho do Vertex AI coberto pela credencial BYOK google-vertex-ai do gateway voither. */
export function vertexBase(env: Env, version: "v1" | "v1beta1" = "v1"): string {
  const project = env.VERTEX_PROJECT_ID || "gen-lang-client-0826796855";
  return `https://aiplatform.googleapis.com/${version}/projects/${project}/locations/global`;
}

/**
 * Assinaturas de raciocínio (thoughtSignature) do Gemini valem para o modelo que as gerou e só são exigidas
 * no turno atual. O histórico vai sem elas: das mensagens anteriores à última mensagem do usuário saem as
 * partes de raciocínio e as assinaturas; as do turno atual (mesmo modelo, mesma tarefa) continuam.
 */
export function withoutPriorSignatures(params: any) {
  const prompt: any[] = params.prompt ?? [];
  let lastUser = -1;
  prompt.forEach((m, i) => {
    if (m.role === "user") lastUser = i;
  });
  return {
    ...params,
    prompt: prompt.map((m, i) => {
      if (i > lastUser || m.role !== "assistant" || !Array.isArray(m.content)) return m;
      return {
        ...m,
        content: m.content
          .filter((p: any) => p.type !== "reasoning")
          .map((p: any) => {
            if (!p.providerOptions) return p;
            const opts = Object.fromEntries(
              Object.entries(p.providerOptions).map(([k, v]: [string, any]) => {
                if (!v || typeof v !== "object" || !("thoughtSignature" in v)) return [k, v];
                const { thoughtSignature: _drop, ...rest } = v;
                return [k, rest];
              }),
            );
            return { ...p, providerOptions: opts };
          }),
      };
    }),
  };
}

/** Valor que o Google documenta para a chamada de função cuja assinatura não vale neste endpoint. */
export const ASSINATURA_IGNORADA = "skip_thought_signature_validator";

/**
 * Reserva pelo AI Studio: as assinaturas do turno atual foram geradas pelo Vertex e o AI Studio as recusa
 * ("Corrupted thought signature"). No turno atual saem as partes de raciocínio e as assinaturas, e a primeira
 * chamada de função de cada passo leva o valor que o Google documenta para pular a validação.
 * As mensagens antes da última do usuário ficam como estão (o priorSignatures já tirou as assinaturas delas).
 */
export function withSkippedSignatures(params: any) {
  const prompt: any[] = params.prompt ?? [];
  let lastUser = -1;
  prompt.forEach((m, i) => {
    if (m.role === "user") lastUser = i;
  });
  const semAssinatura = (p: any) => {
    if (!p.providerOptions) return p;
    const opts = Object.fromEntries(
      Object.entries(p.providerOptions).map(([k, v]: [string, any]) => {
        if (!v || typeof v !== "object" || !("thoughtSignature" in v)) return [k, v];
        const { thoughtSignature: _drop, ...rest } = v;
        return [k, rest];
      }),
    );
    return { ...p, providerOptions: opts };
  };
  return {
    ...params,
    prompt: prompt.map((m, i) => {
      if (i <= lastUser || m.role !== "assistant" || !Array.isArray(m.content)) return m;
      let primeira = true;
      return {
        ...m,
        content: m.content
          .filter((p: any) => p.type !== "reasoning")
          .map((p: any) => {
            const q = semAssinatura(p);
            if (p.type !== "tool-call" || !primeira) return q;
            primeira = false;
            const google = (q.providerOptions?.google ?? {}) as Record<string, unknown>;
            return { ...q, providerOptions: { ...(q.providerOptions ?? {}), google: { ...google, thoughtSignature: ASSINATURA_IGNORADA } } };
          }),
      };
    }),
  };
}

/**
 * O modelo do AI Studio usado na reserva. A rota do gateway copia o modelo do fornecedor trocando só o fetch
 * (cloneWithFetch do agents/models/ai-sdk) e normaliza qualquer outro embrulho, então o ajuste fica no próprio
 * objeto do fornecedor: antes de montar o pedido, o turno atual perde as assinaturas geradas pelo Vertex.
 */
export function semAssinaturasDoVertex<T extends object>(vendor: T): T {
  const proto = Object.getPrototypeOf(vendor);
  const m = Object.create(vendor);
  Object.defineProperty(m, "doGenerate", {
    enumerable: true,
    value: function (this: any, options: any) {
      return proto.doGenerate.call(this, withSkippedSignatures(options));
    },
  });
  Object.defineProperty(m, "doStream", {
    enumerable: true,
    value: function (this: any, options: any) {
      return proto.doStream.call(this, withSkippedSignatures(options));
    },
  });
  return m;
}

const priorSignatures: LanguageModelMiddleware = {
  transformParams: async ({ params }) => withoutPriorSignatures(params),
};

/** Raciocínio do Gemini em cada chamada (providerOptions.google.thinkingConfig), sem tocar no resto. */
function thinkingMiddleware(level: ThinkingLevel): LanguageModelMiddleware {
  return {
    transformParams: async ({ params }) => {
      const google = (params.providerOptions?.google ?? {}) as Record<string, any>;
      return {
        ...params,
        providerOptions: {
          ...params.providerOptions,
          google: { ...google, thinkingConfig: { includeThoughts: true, ...(google.thinkingConfig ?? {}), thinkingLevel: google.thinkingConfig?.thinkingLevel ?? level } },
        },
      };
    },
  };
}

/**
 * Depois que o Vertex recusa (a chamada caiu na reserva pelo AI Studio), as chamadas seguintes deste isolate vão
 * direto ao AI Studio por VERTEX_PAUSA_MS. Sem isso, com a cota do Vertex esgotada, cada passo de um agente esperava
 * a recusa do Vertex (~13 s no log do gateway) antes da reserva. Passada a pausa, o Vertex volta a ser tentado primeiro.
 */
export const VERTEX_PAUSA_MS = 10 * 60_000;
let vertexPausadoAte = 0;

export function vertexPausado(agora = Date.now()): boolean {
  return agora < vertexPausadoAte;
}

/** Marca o Vertex como recusado: chamada quando o modelo da reserva (AI Studio) entra no lugar dele. */
export function pausarVertex(agora = Date.now()): void {
  vertexPausadoAte = agora + VERTEX_PAUSA_MS;
}

/** O modelo da reserva marca a pausa do Vertex sempre que é usado como reserva. */
function marcaPausa<T extends object>(vendor: T): T {
  const m = Object.create(vendor);
  for (const name of ["doGenerate", "doStream"] as const) {
    Object.defineProperty(m, name, {
      enumerable: true,
      value: function (this: any, options: any) {
        pausarVertex();
        return (vendor as any)[name].call(this, options);
      },
    });
  }
  return m;
}

/**
 * Escolhe, a cada chamada, Vertex-com-reserva ou só AI Studio (durante a pausa). Objeto simples (o modelo do
 * gateway tem campos privados): repete a identidade do primário e encaminha doGenerate/doStream.
 */
function vertexOuStudio(primario: any, studio: any): any {
  return {
    specificationVersion: primario.specificationVersion,
    provider: primario.provider,
    modelId: primario.modelId,
    get supportedUrls() {
      return primario.supportedUrls;
    },
    doGenerate: (options: any) => (vertexPausado() ? studio.doGenerate(options) : primario.doGenerate(options)),
    doStream: (options: any) => (vertexPausado() ? studio.doStream(options) : primario.doStream(options)),
  };
}

/**
 * Gemini pelo AI Gateway "voither": Vertex AI primeiro; se o Vertex falhar antes de responder (cota 429,
 * modelo indisponível no projeto, 5xx), o mesmo modelo pelo Google AI Studio (chave BYOK do mesmo gateway).
 * Depois de uma recusa, o Vertex fica em pausa por VERTEX_PAUSA_MS (chamadas direto no AI Studio).
 * Sem maxOutputTokens: cada chamada usa o limite do próprio modelo.
 */
export function geminiModel(env: Env, model: string, thinking: ThinkingLevel = "high"): LanguageModel {
  const vertex = createGoogleGenerativeAI({ apiKey: "cloudflare", baseURL: `${vertexBase(env)}/publishers/google` });
  const studio = createGoogleGenerativeAI({ apiKey: "cloudflare" });
  const ai = createAI({ binding: env.AI, gateway: { id: VERTEX_GATEWAY_ID, skipCache: true } });
  // O gateway voither tenta 5 vezes com espera exponencial (~75 s num 429 de cota); aqui são 2 tentativas
  // com 1 s, para a reserva pelo AI Studio entrar logo quando o Vertex recusa.
  const primario = ai(vertex(model) as any, {
    retries: { maxAttempts: 2, retryDelayMs: 1000, backoff: "constant" },
    // Na reserva, as assinaturas do Vertex no turno atual saem (withSkippedSignatures).
    fallback: [ai(marcaPausa(semAssinaturasDoVertex(studio(model))) as any)],
  });
  const soStudio = ai(semAssinaturasDoVertex(studio(model)) as any);
  return wrapLanguageModel({
    model: vertexOuStudio(primario, soStudio) as any,
    middleware: [priorSignatures, thinkingMiddleware(thinking)],
  });
}

/**
 * Constrói o modelo do AI SDK para um id do catálogo.
 * Workers AI devolve a string `@cf/...`, que o Think resolve pelo binding AI.
 */
export async function resolveModel(env: Env, id: ModelId, thinking: ThinkingLevel = "high"): Promise<LanguageModel | string> {
  const slash = id.indexOf("/");
  const provider = slash > 0 ? id.slice(0, slash) : "";
  const model = slash > 0 ? id.slice(slash + 1) : id;
  if (provider === "workers-ai" || id.startsWith("@cf/")) {
    return provider === "workers-ai" ? model : id;
  }
  if (provider === "google") return geminiModel(env, model, thinking);
  if (provider === "anthropic") return anthropicModel(env, model);
  if (provider === "xai") {
    // Host api.x.ai → provedor "grok" do AI Gateway; o gateway "wdw" injeta a chave BYOK grok.
    const xai = createXai({ apiKey: "cloudflare" });
    return createAI({ binding: env.AI, gateway: GATEWAY_ID })(xai.responses(model));
  }
  throw new Error(`Provedor desconhecido no id de modelo: ${id}. Modelos: ${MODELS.map((m) => m.id).join(", ")}`);
}

/** Vertex AI cru pelo AI Gateway "voither" (generateContent, Interactions). */
export async function vertexFetch(env: Env, method: "GET" | "POST", path: string, body?: unknown, signal?: AbortSignal): Promise<any> {
  const url = `https://workers-binding.ai/ai-gateway/gateways/${VERTEX_GATEWAY_ID}/google-vertex-ai/${path}`;
  const response = await (env.AI as unknown as { fetch: typeof fetch }).fetch(url, {
    method,
    // Pesquisa na web é sempre fresca: o gateway voither guarda respostas em cache por semanas.
    headers: body === undefined ? { "cf-aig-skip-cache": "true" } : { "content-type": "application/json", "cf-aig-skip-cache": "true" },
    body: body === undefined ? undefined : JSON.stringify(body),
    signal,
  });
  const text = await response.text();
  if (!response.ok) throw new Error(`Vertex AI ${response.status}: ${text.slice(0, 800)}`);
  return JSON.parse(text);
}

/**
 * streamGenerateContent do Vertex AI pelo AI Gateway "voither" (SSE). Para respostas longas: a conexão recebe
 * dados enquanto o modelo trabalha, o que evita o corte por tempo (524) de uma resposta única.
 */
export async function vertexStream(env: Env, path: string, body: unknown, signal?: AbortSignal) {
  const url = `https://workers-binding.ai/ai-gateway/gateways/${VERTEX_GATEWAY_ID}/google-vertex-ai/${path}?alt=sse`;
  const response = await (env.AI as unknown as { fetch: typeof fetch }).fetch(url, {
    method: "POST",
    headers: { "content-type": "application/json", "cf-aig-skip-cache": "true" },
    body: JSON.stringify(body),
    signal,
  });
  if (!response.ok || !response.body) throw new Error(`Vertex AI ${response.status}: ${(await response.text()).slice(0, 800)}`);
  let text = "";
  let grounding: any = null;
  let finishReason: string | undefined;
  let rest = "";
  const reader = response.body.pipeThrough(new TextDecoderStream()).getReader();
  for (;;) {
    const { value, done } = await reader.read();
    if (done) break;
    rest += value;
    const lines = rest.split("\n");
    rest = lines.pop() ?? "";
    for (const line of lines) {
      if (!line.startsWith("data:")) continue;
      const data = line.slice(5).trim();
      if (!data) continue;
      const c = JSON.parse(data)?.candidates?.[0];
      for (const p of c?.content?.parts ?? []) if (typeof p?.text === "string" && !p.thought) text += p.text;
      if (c?.groundingMetadata) grounding = c.groundingMetadata;
      if (c?.finishReason) finishReason = c.finishReason;
    }
  }
  return { text: text.trim(), grounding, finishReason };
}

/** Caminho relativo (sem host) do Vertex AI, para vertexFetch. */
export function vertexPath(env: Env, version: "v1" | "v1beta1", rest: string): string {
  return `${vertexBase(env, version).replace("https://aiplatform.googleapis.com/", "")}/${rest}`;
}
