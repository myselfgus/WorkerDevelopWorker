import { describe, expect, it } from "vitest";
import { isKnownModel, MODELS, ROLE_DEFAULT_MODELS, DEFAULT_PROJECT_MODEL, COMPACTION_MODEL, isAnthropic, hasAdvisor } from "../src/models";

describe("catálogo de modelos", () => {
  it("Claude, Gemini, Grok 4.7 e Workers AI", () => {
    expect(MODELS.map((m) => m.id).sort()).toEqual(
      ["anthropic/claude-opus-5-5", "anthropic/claude-sonnet-5-5", "anthropic/claude-haiku-5-5", "google/gemini-4-carbon", "google/gemini-4-argon", "google/gemini-4-hydrogen", "google/gemini-3.8-flash", "workers-ai/@cf/deepseek-ai/deepseek-v4-pro-0813", "workers-ai/@cf/zai-org/glm-5.3", "workers-ai/@cf/deepseek-ai/deepseek-v4.1-flash-1017", "workers-ai/@cf/thinkingmachines/inkling-2-small", "xai/grok-4.7"].sort(),
    );
  });
  it("papéis e agente do projeto usam modelos do catálogo", () => {
    for (const id of Object.values(ROLE_DEFAULT_MODELS)) expect(isKnownModel(id)).toBe(true);
    expect(isKnownModel(DEFAULT_PROJECT_MODEL)).toBe(true);
    expect(isKnownModel("workers-ai/@cf/moonshotai/kimi-k2.7-code")).toBe(false);
    expect(isKnownModel(COMPACTION_MODEL)).toBe(true);
  });
  it("Claude: padrão do agente, consultor só em Sonnet e Haiku", () => {
    expect(DEFAULT_PROJECT_MODEL).toBe("anthropic/claude-sonnet-5-5");
    expect(isAnthropic("anthropic/claude-haiku-5-5")).toBe(true);
    expect(isAnthropic("google/gemini-4-argon")).toBe(false);
    expect(hasAdvisor("anthropic/claude-sonnet-5-5")).toBe(true);
    expect(hasAdvisor("anthropic/claude-haiku-5-5")).toBe(true);
    expect(hasAdvisor("anthropic/claude-opus-5-5")).toBe(false);
    expect(hasAdvisor("workers-ai/@cf/zai-org/glm-5.3")).toBe(false);
  });
});

import { withoutPriorSignatures } from "../src/models";

describe("assinaturas do Gemini", () => {
  it("tira assinaturas e raciocínio só antes da última mensagem do usuário", () => {
    const sig = { google: { thoughtSignature: "x", other: 1 } };
    const out = withoutPriorSignatures({
      prompt: [
        { role: "user", content: [{ type: "text", text: "a" }] },
        { role: "assistant", content: [{ type: "reasoning", text: "r" }, { type: "tool-call", providerOptions: sig }] },
        { role: "user", content: [{ type: "text", text: "b" }] },
        { role: "assistant", content: [{ type: "tool-call", providerOptions: sig }] },
      ],
    });
    expect(out.prompt[1].content).toEqual([{ type: "tool-call", providerOptions: { google: { other: 1 } } }]);
    expect(out.prompt[3].content[0].providerOptions).toEqual(sig);
  });
});

import { withSkippedSignatures, ASSINATURA_IGNORADA } from "../src/models";

describe("reserva pelo AI Studio", () => {
  it("no turno atual tira raciocínio e assinaturas e marca a primeira chamada de cada passo", () => {
    const sig = { google: { thoughtSignature: "do-vertex", other: 1 } };
    const out = withSkippedSignatures({
      prompt: [
        { role: "user", content: [{ type: "text", text: "a" }] },
        { role: "assistant", content: [{ type: "tool-call", providerOptions: sig }] },
        { role: "user", content: [{ type: "text", text: "b" }] },
        {
          role: "assistant",
          content: [
            { type: "reasoning", text: "r", providerOptions: sig },
            { type: "text", text: "t", providerOptions: sig },
            { type: "tool-call", toolCallId: "1", providerOptions: sig },
            { type: "tool-call", toolCallId: "2", providerOptions: sig },
          ],
        },
        { role: "tool", content: [] },
        { role: "assistant", content: [{ type: "tool-call", toolCallId: "3", providerOptions: sig }] },
      ],
    });
    expect(out.prompt[1]).toEqual({ role: "assistant", content: [{ type: "tool-call", providerOptions: sig }] });
    expect(out.prompt[3].content).toEqual([
      { type: "text", text: "t", providerOptions: { google: { other: 1 } } },
      { type: "tool-call", toolCallId: "1", providerOptions: { google: { other: 1, thoughtSignature: ASSINATURA_IGNORADA } } },
      { type: "tool-call", toolCallId: "2", providerOptions: { google: { other: 1 } } },
    ]);
    expect(out.prompt[5].content[0].providerOptions.google.thoughtSignature).toBe(ASSINATURA_IGNORADA);
  });
});
