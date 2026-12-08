import { describe, expect, it } from "vitest";
import { geminiModel, ASSINATURA_IGNORADA, VERTEX_PAUSA_MS, pausarVertex, vertexPausado } from "../src/models";

/** Gateway falso: o Vertex responde 429; o AI Studio responde e guarda o corpo do pedido. */
function gatewayFalso() {
  const pedidos: { provider: string; query: any }[] = [];
  const AI = {
    aiGatewayLogId: null,
    gateway: () => ({
      run: async (req: { provider: string; query: any }) => {
        pedidos.push({ provider: req.provider, query: req.query });
        if (req.provider === "google-vertex-ai")
          return new Response(JSON.stringify({ error: { code: 429, message: "Resource exhausted", status: "RESOURCE_EXHAUSTED" } }), { status: 429, headers: { "content-type": "application/json" } });
        return new Response(JSON.stringify({ candidates: [{ content: { role: "model", parts: [{ text: "ok" }] }, finishReason: "STOP" }], usageMetadata: { promptTokenCount: 1, candidatesTokenCount: 1, totalTokenCount: 2 } }), { status: 200, headers: { "content-type": "application/json" } });
      },
    }),
  };
  return { AI, pedidos };
}

describe("reserva pelo AI Studio no meio de um turno", () => {
  it("vai sem as assinaturas do Vertex e com o valor do Google na primeira chamada do passo", async () => {
    const { AI, pedidos } = gatewayFalso();
    const modelo: any = geminiModel({ AI } as any, "gemini-4-hydrogen", "high");
    const sig = { google: { thoughtSignature: "assinatura-do-vertex" } };
    await modelo.doGenerate({
      prompt: [
        { role: "user", content: [{ type: "text", text: "faça" }] },
        {
          role: "assistant",
          content: [
            { type: "reasoning", text: "pensando", providerOptions: sig },
            { type: "tool-call", toolCallId: "1", toolName: "ler", input: { a: 1 }, providerOptions: sig },
            { type: "tool-call", toolCallId: "2", toolName: "ler", input: { a: 2 } },
          ],
        },
        {
          role: "tool",
          content: [
            { type: "tool-result", toolCallId: "1", toolName: "ler", output: { type: "json", value: { ok: 1 } } },
            { type: "tool-result", toolCallId: "2", toolName: "ler", output: { type: "json", value: { ok: 2 } } },
          ],
        },
      ],
    });
    const studio = pedidos.find((p) => p.provider === "google-ai-studio");
    expect(studio).toBeTruthy();
    const corpo = typeof studio!.query === "string" ? JSON.parse(studio!.query) : studio!.query;
    const partes = corpo.contents.filter((c: any) => c.role === "model").flatMap((c: any) => c.parts);
    expect(partes.some((p: any) => p.thought)).toBe(false);
    expect(JSON.stringify(corpo)).not.toContain("assinatura-do-vertex");
    const chamadas = partes.filter((p: any) => p.functionCall);
    expect(chamadas[0].thoughtSignature).toBe(ASSINATURA_IGNORADA);
    expect(chamadas[1].thoughtSignature).toBeUndefined();
  }, 20000);

  it("depois de uma recusa do Vertex, as chamadas seguintes vão direto ao AI Studio até acabar a pausa", async () => {
    pausarVertex(Date.now() - VERTEX_PAUSA_MS - 1); // sem pausa
    const { AI, pedidos } = gatewayFalso();
    const modelo: any = geminiModel({ AI } as any, "gemini-4-hydrogen", "high");
    const prompt = [{ role: "user", content: [{ type: "text", text: "oi" }] }];
    await modelo.doGenerate({ prompt });
    const primeira = pedidos.map((p) => p.provider);
    expect(primeira[0]).toBe("google-vertex-ai");
    expect(primeira.at(-1)).toBe("google-ai-studio");
    expect(vertexPausado()).toBe(true);
    pedidos.length = 0;
    await modelo.doGenerate({ prompt });
    expect(pedidos.map((p) => p.provider)).toEqual(["google-ai-studio"]);
    pausarVertex(Date.now() - VERTEX_PAUSA_MS - 1);
    expect(vertexPausado()).toBe(false);
  }, 20000);
});
