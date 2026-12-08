import { describe, expect, it } from "vitest";
import {
  cartaoDoAgente,
  estadoDoPedido,
  idDaTarefa,
  lerIdDaTarefa,
  linhaDeAndamento,
  projetoCitado,
  textoDa,
  TERMINAIS,
} from "../src/a2a/protocol";

const projetos = [
  { slug: "dr-doctor", nome: "dr-doctor — página do médico (doctor.exemplo.com)" },
  { slug: "dr-mcp", nome: "dr-mcp — MCP do ecossistema exemplo.com" },
  { slug: "wls", nome: "WLS — WorkerLinguisticSurface" },
  { slug: "wds", nome: "WDS — WhiteSpace Design System (Universal MCP & Artifacts)" },
  { slug: "tnt", nome: "TNT — TrainingNewTrainees" },
];

describe("A2A: cartão e mensagens", () => {
  it("cartão 0.3 com JSON-RPC, streaming e a URL do /a2a", () => {
    const c = cartaoDoAgente("https://wdw.exemplo.dev", "https://x/icone.png");
    expect(c.protocolVersion).toBe("0.3.0");
    expect(c.preferredTransport).toBe("JSONRPC");
    expect(c.url).toBe("https://wdw.exemplo.dev/a2a");
    expect(c.capabilities.streaming).toBe(true);
    expect(c.iconUrl).toBe("https://x/icone.png");
    expect(c.skills.length).toBeGreaterThan(0);
    expect(c.defaultInputModes).toEqual(["text/plain"]);
  });

  it("texto das partes de texto (kind ou type), ignorando as outras", () => {
    expect(textoDa({ parts: [{ kind: "text", text: " oi " }, { kind: "file", file: {} }, { kind: "text", text: "tudo" }] })).toBe("oi \ntudo");
    expect(textoDa({ parts: [{ type: "text", text: "antigo" } as never] })).toBe("antigo");
    expect(textoDa(undefined)).toBe("");
  });

  it("estados do pedido viram estados do A2A; terminais certos", () => {
    expect(estadoDoPedido("pending")).toBe("submitted");
    expect(estadoDoPedido("running")).toBe("working");
    expect(estadoDoPedido("completed")).toBe("completed");
    expect(estadoDoPedido("error")).toBe("failed");
    expect(estadoDoPedido("aborted")).toBe("canceled");
    expect(estadoDoPedido(undefined)).toBe("unknown");
    expect(TERMINAIS.has("completed") && TERMINAIS.has("failed") && !TERMINAIS.has("working")).toBe(true);
  });

  it("id da tarefa leva projeto e pedido, e só aceita o formato", () => {
    const id = idDaTarefa("dr-doctor", "799fe834-e1d1-4d0b-8d39-da1c576a8d27");
    expect(lerIdDaTarefa(id)).toEqual({ slug: "dr-doctor", submissionId: "799fe834-e1d1-4d0b-8d39-da1c576a8d27" });
    expect(lerIdDaTarefa("../x~y")).toBeNull();
    expect(lerIdDaTarefa("pergunta~abc")).toEqual({ slug: "pergunta", submissionId: "abc" });
    expect(lerIdDaTarefa(42)).toBeNull();
  });

  it("linha de andamento só quando há passos ou ferramentas", () => {
    expect(linhaDeAndamento(null)).toBeNull();
    expect(linhaDeAndamento({ passos: 0, ferramentas: [] })).toBeNull();
    expect(linhaDeAndamento({ passos: 2, ferramentas: [{ nome: "a" }, { nome: "b" }, { nome: "c" }, { nome: "d" }] })).toBe(
      "Trabalhando: 2 passo(s); últimas ferramentas: b, c, d.",
    );
  });
});

describe("A2A: projeto citado no texto", () => {
  it("pelo slug, como palavra inteira", () => {
    expect(projetoCitado("No wls, o que mudou?", projetos)).toBe("wls");
    expect(projetoCitado("corrige o dr-doctor", projetos)).toBe("dr-doctor");
    expect(projetoCitado("abre o dr-doctor-novo", projetos)).toBeNull();
    expect(projetoCitado("tntx e wlsy", projetos)).toBeNull();
  });

  it("pelo nome antes do travessão, sem diferença de maiúsculas", () => {
    expect(projetoCitado("no TrainingNewTrainees cria um agente", projetos)).toBeNull();
    expect(projetoCitado("No WDS troca a cor", projetos)).toBe("wds");
  });

  it("com dois citados, o que aparece primeiro", () => {
    expect(projetoCitado("leva do tnt para o wls", projetos)).toBe("tnt");
  });

  it("sem citação: null (aí vale a conversa ou o Clef)", () => {
    expect(projetoCitado("corrige a página do médico", projetos)).toBeNull();
  });
});
