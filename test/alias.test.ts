import { describe, expect, it } from "vitest";
import { z } from "zod";
import { anotacoesAlias, entradaNoMcp, esquemaDaEntrada, lerEntrada, ultimoValor } from "../src/agents/alias";
import { memoriaSchemaPlano } from "../src/agents/memoria";

describe("ferramentas do agente pelo MCP", () => {
  const schema = z.object({ path: z.string().describe("caminho"), offset: z.number().int().min(1).optional() });

  it("JSON Schema da entrada a partir do zod", () => {
    const json = esquemaDaEntrada(schema) as { type: string; properties: Record<string, unknown>; required?: string[] };
    expect(json.type).toBe("object");
    expect(Object.keys(json.properties)).toEqual(["path", "offset"]);
    expect(json.required).toEqual(["path"]);
    expect(esquemaDaEntrada({ jsonSchema: { type: "object", properties: { a: { type: "string" } } } })).toEqual({ type: "object", properties: { a: { type: "string" } } });
    expect(esquemaDaEntrada(undefined)).toEqual({ type: "object" });
  });

  it("schema no MCP = entrada da ferramenta + projeto", () => {
    const mcp = entradaNoMcp(esquemaDaEntrada(schema), z.string().min(1));
    expect(mcp.safeParse({ projeto: "wds", path: "src/a.ts", offset: 3 }).success).toBe(true);
    expect(mcp.safeParse({ path: "src/a.ts" }).success).toBe(false);
    expect(mcp.safeParse({ projeto: "wds" }).success).toBe(false);
  });

  it("JSON Schema que não vira objeto: aceita a entrada como veio, com projeto", () => {
    const mcp = entradaNoMcp({ oneOf: [{ type: "string" }, { type: "number" }] }, z.string().min(1));
    const lido = mcp.safeParse({ projeto: "wds", qualquer: 1 });
    expect(lido.success).toBe(true);
    expect(lido.data).toEqual({ projeto: "wds", qualquer: 1 });
  });

  it("confere a entrada com o zod da ferramenta", () => {
    expect(lerEntrada(schema, { path: "a" })).toEqual({ ok: true, valor: { path: "a" } });
    const erro = lerEntrada(schema, { offset: 0 });
    expect(erro.ok).toBe(false);
    expect(lerEntrada({ jsonSchema: {} }, { x: 1 })).toEqual({ ok: true, valor: { x: 1 } });
  });

  it("devolve o valor, ou o último valor de quem devolve andamento", async () => {
    expect(await ultimoValor({ a: 1 })).toEqual({ a: 1 });
    expect(await ultimoValor(Promise.resolve(2))).toBe(2);
    async function* bash() {
      yield { status: "running", output: "1" };
      yield { status: "done", exitCode: 0, output: "1\n2" };
    }
    expect(await ultimoValor(bash())).toEqual({ status: "done", exitCode: 0, output: "1\n2" });
  });

  it("anotações: leitura, escrita e merge destrutivo", () => {
    expect(anotacoesAlias("read_file").readOnlyHint).toBe(true);
    expect(anotacoesAlias("write_file").readOnlyHint).toBe(false);
    expect(anotacoesAlias("merge_run").destructiveHint).toBe(true);
  });

  it("schemas reais (memória plana, merge com confirmar) viram objeto no MCP, sem cair no objeto aberto", () => {
    const projeto = z.string().min(1);
    const memoria = entradaNoMcp(esquemaDaEntrada(memoriaSchemaPlano), projeto);
    expect(Object.keys(memoria.shape)).toContain("command");
    expect(memoria.safeParse({ projeto: "wds", command: "apagar_tudo" }).success).toBe(false);
    const merge = entradaNoMcp(esquemaDaEntrada(z.object({ summary: z.string().min(3), confirmar: z.literal(true) })), projeto);
    expect(merge.safeParse({ projeto: "wds", summary: "abc" }).success).toBe(false);
    expect(merge.safeParse({ projeto: "wds", summary: "abc", confirmar: true }).success).toBe(true);
  });
});
