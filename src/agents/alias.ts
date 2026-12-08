/**
 * Ferramentas do agente do projeto para quem usa o WDW pelo MCP (o Claude no chat): as mesmas ferramentas,
 * executadas no próprio agente, no run ativo, com as mesmas regras (commit no branch do run, trava durante o
 * Claude Code). Este arquivo tem só as partes puras (testadas em test/alias.test.ts); a execução fica em
 * WorkerProjectAgent (executarFerramentaAlias) e o registro das ferramentas em src/mcp/server.ts.
 */
import { z } from "zod";

/** Descrição de uma ferramenta do agente para o MCP. */
export type FerramentaAlias = { nome: string; descricao: string; parametros: Record<string, unknown> };

/** Prefixo das ferramentas do agente no MCP: agente_bash, agente_read_file... */
export const PREFIXO_ALIAS = "agente_";

/** Ferramentas que só leem (as outras gravam, criam ou disparam algo). */
const SO_LEITURA = new Set([
  "read_file",
  "list_files",
  "grep",
  "git_status",
  "git_diff",
  "recall",
  "tnt_find_agent",
  "delegacao_andamento",
]);

/** Ferramentas que publicam ou não têm volta. */
const DESTRUTIVAS = new Set(["merge_run"]);

export function anotacoesAlias(nome: string) {
  if (SO_LEITURA.has(nome)) return { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false };
  return { readOnlyHint: false, destructiveHint: DESTRUTIVAS.has(nome), idempotentHint: false, openWorldHint: true };
}

/** JSON Schema da entrada de uma ferramenta do AI SDK (zod ou jsonSchema()); objeto vazio quando não dá para ler. */
export function esquemaDaEntrada(schema: unknown): Record<string, unknown> {
  if (schema && typeof schema === "object") {
    if ("_zod" in schema) {
      try {
        return z.toJSONSchema(schema as z.ZodType, { io: "input", unrepresentable: "any" }) as Record<string, unknown>;
      } catch {
        return { type: "object" };
      }
    }
    const json = (schema as { jsonSchema?: unknown }).jsonSchema;
    if (json && typeof json === "object") return json as Record<string, unknown>;
  }
  return { type: "object" };
}

/** Confere a entrada com o schema zod da ferramenta, quando ele é zod. Devolve a entrada lida ou a mensagem de erro. */
export function lerEntrada(schema: unknown, entrada: unknown): { ok: true; valor: unknown } | { ok: false; erro: string } {
  if (schema && typeof schema === "object" && "_zod" in schema) {
    const lido = (schema as z.ZodType).safeParse(entrada ?? {});
    if (lido.success) return { ok: true, valor: lido.data };
    return { ok: false, erro: lido.error.issues.map((i) => `${i.path.join(".") || "entrada"}: ${i.message}`).join("; ") };
  }
  return { ok: true, valor: entrada ?? {} };
}

/** Resultado de execute(): o valor, ou o último valor de uma ferramenta que devolve andamento (como o bash). */
export async function ultimoValor(resultado: unknown): Promise<unknown> {
  const valor = await resultado;
  if (valor && typeof valor === "object" && Symbol.asyncIterator in valor) {
    let ultimo: unknown;
    for await (const parte of valor as AsyncIterable<unknown>) ultimo = parte;
    return ultimo;
  }
  return valor;
}

/**
 * Schema zod da ferramenta no MCP: a entrada da ferramenta mais `projeto`. Quando o JSON Schema não vira um objeto
 * zod, aceita a entrada como veio (o agente confere de novo antes de executar).
 */
export function entradaNoMcp(parametros: Record<string, unknown>, projeto: z.ZodString): z.ZodObject {
  try {
    const convertido = z.fromJSONSchema(parametros as never);
    if (convertido instanceof z.ZodObject) {
      if ("projeto" in convertido.shape) throw new Error("campo projeto já existe");
      return convertido.extend({ projeto });
    }
  } catch {
    // segue para o objeto aberto
  }
  return z.object({ projeto }).passthrough();
}
