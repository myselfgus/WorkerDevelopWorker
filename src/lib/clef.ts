import type { Env } from "../types";

/**
 * Decisão fechada pelo Clef (Workers AI): uma escolha entre os critérios. Devolve a chave escolhida, ou null se o
 * Clef falhar, escolher fora dos critérios ou ficar abaixo da confiança mínima.
 */
export async function escolherComClef(
  env: Pick<Env, "AI">,
  state: string,
  instrucoes: string,
  criterios: Record<string, string>,
  minimo: number,
): Promise<string | null> {
  try {
    const r = (await env.AI.run("@cf/cloudflare/clef" as never, {
      model: "clef",
      state,
      questions: { escolha: { type: "choice", instructions: instrucoes, criteria: criterios } },
    } as never)) as { answers?: { escolha?: { choice?: string; confidence?: number } } };
    const escolha = r.answers?.escolha;
    if (!escolha?.choice || !(escolha.choice in criterios) || (escolha.confidence ?? 0) < minimo) return null;
    return escolha.choice;
  } catch {
    return null;
  }
}
