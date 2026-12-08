import { describe, expect, it } from "vitest";
import type { ModelMessage } from "ai";
import { semAdvisor } from "../src/agents/historico";
import { memoriaSchemaPlano } from "../src/agents/memoria";
import { z } from "zod";

describe("histórico sem advisor", () => {
  const historico: ModelMessage[] = [
    { role: "user", content: "oi" },
    {
      role: "assistant",
      content: [
        { type: "text", text: "vou consultar" },
        { type: "tool-call", toolCallId: "a1", toolName: "advisor", input: {}, providerExecuted: true },
        { type: "tool-result", toolCallId: "a1", toolName: "advisor", output: { type: "json", value: { type: "advisor_result", text: "faça X" } } },
        { type: "tool-call", toolCallId: "b1", toolName: "read_file", input: { path: "a" } },
      ],
    } as ModelMessage,
    { role: "tool", content: [{ type: "tool-result", toolCallId: "b1", toolName: "read_file", output: { type: "text", value: "conteúdo" } }] } as ModelMessage,
  ];

  it("tira só as partes do advisor e mantém o resto na ordem", () => {
    const limpo = semAdvisor(historico)!;
    expect(limpo).toHaveLength(3);
    const partes = limpo[1].content as { type: string; toolName?: string }[];
    expect(partes.map((p) => `${p.type}:${p.toolName ?? ""}`)).toEqual(["text:", "tool-call:read_file"]);
    expect(limpo[2]).toBe(historico[2]);
  });

  it("devolve null quando não há advisor (o Think segue com as mensagens dele)", () => {
    expect(semAdvisor([historico[0], historico[2]])).toBeNull();
  });

  it("mensagem que só tinha advisor sai do histórico", () => {
    const so: ModelMessage[] = [
      { role: "user", content: "oi" },
      { role: "assistant", content: [{ type: "tool-call", toolCallId: "a1", toolName: "advisor", input: {}, providerExecuted: true }] } as ModelMessage,
    ];
    expect(semAdvisor(so)).toEqual([{ role: "user", content: "oi" }]);
  });
});

describe("schema plano da memória", () => {
  it("é um objeto na raiz (Gemini e outros pedem objeto)", () => {
    const schema = z.toJSONSchema(memoriaSchemaPlano) as { type?: string; oneOf?: unknown };
    expect(schema.type).toBe("object");
    expect(schema.oneOf).toBeUndefined();
  });
});
