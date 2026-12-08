import { tool, type ToolSet } from "ai";
import { z } from "zod";
import type { Env } from "../types";
import { vertexFetch, vertexPath, vertexStream } from "../models";

/** Busca na web com Google Search (grounding do Gemini no Vertex AI, pelo AI Gateway). */
export async function webSearch(env: Env, query: string, signal?: AbortSignal) {
  const j = await vertexFetch(
    env,
    "POST",
    vertexPath(env, "v1", "publishers/google/models/gemini-3.8-flash:generateContent"),
    {
      systemInstruction: {
        parts: [{ text: "Pesquise com a ferramenta de busca e responda só com o que as páginas dizem, com datas, versões e números exatos. Não complete com conhecimento próprio." }],
      },
      contents: [{ role: "user", parts: [{ text: query }] }],
      tools: [{ googleSearch: {} }],
      generationConfig: { temperature: 0, thinkingConfig: { thinkingLevel: "low" } },
    },
    signal,
  );
  const cand = j?.candidates?.[0];
  const answer = (cand?.content?.parts ?? []).map((p: any) => p?.text ?? "").join("").trim();
  const sources = (cand?.groundingMetadata?.groundingChunks ?? [])
    .map((c: any) => ({ title: c?.web?.title ?? c?.web?.domain, url: c?.web?.uri }))
    .filter((s: any) => s.url);
  return { answer, sources, queries: cand?.groundingMetadata?.webSearchQueries ?? [] };
}

/** Pesquisa ampla: Gemini 4 Argon com Google Search e leitura das páginas (url_context), raciocínio alto. */
export async function deepResearch(env: Env, question: string, signal?: AbortSignal) {
  const r = await vertexStream(
    env,
    vertexPath(env, "v1", "publishers/google/models/gemini-4-argon:streamGenerateContent"),
    {
      systemInstruction: {
        parts: [
          {
            text:
              "Faça uma pesquisa ampla na web: várias buscas com ângulos diferentes, leia as páginas mais relevantes e compare as fontes. " +
              "Escreva um relatório organizado só com o que as fontes dizem, com datas, versões e números exatos, e diga onde as fontes discordam. Não complete com conhecimento próprio.",
          },
        ],
      },
      contents: [{ role: "user", parts: [{ text: question }] }],
      tools: [{ googleSearch: {} }, { urlContext: {} }],
      generationConfig: { temperature: 0, thinkingConfig: { thinkingLevel: "high" } },
    },
    signal,
  );
  const sources = (r.grounding?.groundingChunks ?? [])
    .map((c: any) => ({ title: c?.web?.title ?? c?.web?.domain, url: c?.web?.uri }))
    .filter((s: any) => s.url);
  if (!r.text) throw new Error(`a pesquisa terminou sem texto (finishReason: ${r.finishReason ?? "desconhecido"})`);
  return { report: r.text, sources, queries: r.grounding?.webSearchQueries ?? [] };
}

/** Ferramentas de pesquisa na web (AI SDK). */
export function webTools(env: Env): ToolSet {
  return {
    web_search: tool({
      description: "Busca na web (Google Search) e devolve o resumo do que as páginas dizem, com as URLs das fontes. Para fatos atuais e documentação.",
      inputSchema: z.object({ query: z.string().min(2).describe("o que buscar, em linguagem natural") }),
      execute: async ({ query }, { abortSignal }) => webSearch(env, query, abortSignal),
    }),
    deep_research: tool({
      description:
        "Pesquisa ampla na web (Gemini 4 Argon com Google Search e leitura das páginas): várias buscas, comparação de fontes e relatório com as fontes. Para levantamentos; para fato pontual use web_search. Leva de 1 a 3 minutos.",
      inputSchema: z.object({ question: z.string().min(10).describe("o que pesquisar, com escopo e formato do relatório") }),
      execute: async ({ question }, { abortSignal }) => deepResearch(env, question, abortSignal),
    }),
  };
}
