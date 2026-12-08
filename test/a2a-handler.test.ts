import { beforeEach, describe, expect, it, vi } from "vitest";

const agentes = new Map<string, ReturnType<typeof novoAgente>>();
function novoAgente(slug: string) {
  const pedidos = new Map<string, { status: string; resposta?: string; texto: string; chave?: string }>();
  let n = 0;
  return {
    slug,
    pedidos,
    submit: vi.fn(async (texto: string, chave?: string) => {
      for (const [sid, p] of pedidos) if (chave && p.chave === chave) return { submissionId: sid, status: p.status, accepted: false };
      const submissionId = `s${++n}`;
      pedidos.set(submissionId, { status: "completed", resposta: `feito no ${slug}`, texto, chave });
      return { submissionId, status: "pending", accepted: true };
    }),
    inspect: vi.fn(async (sid: string) => {
      const p = pedidos.get(sid);
      return p ? { submissionId: sid, status: p.status, resposta: p.resposta, andamento: null } : null;
    }),
    cancelar: vi.fn(async (sid: string) => {
      const p = pedidos.get(sid);
      if (p) p.status = "aborted";
    }),
  };
}
const agenteDe = (slug: string) => {
  if (!agentes.has(slug)) agentes.set(slug, novoAgente(slug));
  return agentes.get(slug)!;
};

vi.mock("agents", () => ({ getAgentByName: async (_ns: unknown, slug: string) => agenteDe(slug) }));
vi.mock("../src/landing", () => ({ FAVICON_URL: "https://x/icone.png" }));
vi.mock("../src/lib/db", () => ({
  listProjects: async () => [
    { slug: "wls", display_name: "WLS — WorkerLinguisticSurface" },
    { slug: "tnt", display_name: "TNT — TrainingNewTrainees" },
    { slug: "dr-doctor", display_name: "dr-doctor — página do médico" },
  ],
}));

const { handleA2a } = await import("../src/a2a/handler");

const CLIENTE = "cliente.apps.googleusercontent.com";
let respostaDoClef: Record<string, { choice: string; confidence: number } | null> = {};

function ambiente() {
  const kv = new Map<string, string>();
  return {
    A2A_GOOGLE_CLIENT_ID: CLIENTE,
    A2A_EMAILS: "gms@exemplo.org",
    WorkerProjectAgent: {},
    CACHE: {
      get: async (k: string, tipo?: string) => (kv.has(k) ? (tipo === "json" ? JSON.parse(kv.get(k)!) : kv.get(k)) : null),
      put: async (k: string, v: string) => void kv.set(k, v),
      delete: async (k: string) => void kv.delete(k),
    },
    CONTROL: {
      prepare: () => ({ bind: (slug: string) => ({ first: async () => (["wls", "tnt", "dr-doctor"].includes(slug) ? { 1: 1 } : null) }) }),
    },
    AI: {
      run: vi.fn(async (_m: string, entrada: { questions: { escolha: { instructions: string } } }) => {
        const chave = Object.keys(respostaDoClef).find((k) => entrada.questions.escolha.instructions.includes(k));
        const r = chave ? respostaDoClef[chave] : null;
        return { answers: r ? { escolha: { type: "choice", ...r } } : {} };
      }),
    },
  };
}

const ctx = { waitUntil: (p: Promise<unknown>) => void p.catch(() => null), passThroughOnException() {} } as unknown as ExecutionContext;
const rpc = (env: unknown, method: string, params: unknown, token = "ya29.token-valido-de-teste-0000") =>
  handleA2a(
    new Request("https://wdw.test/a2a", {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 7, method, params }),
    }),
    env as never,
    ctx,
  );
const mensagem = (texto: string, contextId?: string, messageId: string = crypto.randomUUID()) => ({
  message: { kind: "message", role: "user", messageId, parts: [{ kind: "text", text: texto }], ...(contextId ? { contextId } : {}) },
});

let tokeninfo: Record<string, unknown>;
beforeEach(() => {
  agentes.clear();
  respostaDoClef = {};
  tokeninfo = { azp: CLIENTE, aud: CLIENTE, email: "gms@exemplo.org", email_verified: "true", expires_in: "3599" };
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string, init: RequestInit) => {
      expect(url).toBe("https://oauth2.googleapis.com/tokeninfo");
      expect(String(init.body)).toMatch(/^access_token=/);
      return new Response(JSON.stringify(tokeninfo), { status: 200 });
    }),
  );
});

describe("A2A: acesso", () => {
  it("sem token, token de outro cliente ou e-mail fora da lista: 401", async () => {
    const env = ambiente();
    const semToken = await handleA2a(new Request("https://wdw.test/a2a", { method: "POST", body: "{}" }), env as never, ctx);
    expect(semToken.status).toBe(401);
    tokeninfo.azp = "outro.apps.googleusercontent.com";
    expect((await rpc(env, "tasks/get", { id: "wls~s1" }, "ya29.token-de-outro-cliente-0000000")).status).toBe(401);
    tokeninfo.azp = CLIENTE;
    tokeninfo.email = "alguem@gmail.com";
    expect((await rpc(env, "tasks/get", { id: "wls~s1" }, "ya29.token-de-outra-pessoa-00000000")).status).toBe(401);
  });

  it("cartão público com a URL do /a2a", async () => {
    const r = await handleA2a(new Request("https://wdw.test/.well-known/agent-card.json"), ambiente() as never, ctx);
    const cartao = (await r.json()) as { url: string; iconUrl: string };
    expect(cartao.url).toBe("https://wdw.test/a2a");
    expect(cartao.iconUrl).toBe("https://x/icone.png");
  });

  it("corpo que não é objeto JSON-RPC: -32600", async () => {
    const r = await handleA2a(
      new Request("https://wdw.test/a2a", { method: "POST", headers: { authorization: "Bearer ya29.token-valido-de-teste-0000" }, body: "[1]" }),
      ambiente() as never,
      ctx,
    );
    expect(((await r.json()) as { error: { code: number } }).error.code).toBe(-32600);
  });
});

describe("A2A: pedidos", () => {
  it("projeto citado: manda ao agente dele e devolve a tarefa concluída com a resposta como artefato", async () => {
    const env = ambiente();
    const r = (await (await rpc(env, "message/send", mensagem("No wls, o que mudou?", "c1", "m1"))).json()) as {
      result: { kind: string; id: string; contextId: string; status: { state: string; message?: unknown }; artifacts: { parts: { text: string }[] }[] };
    };
    expect(r.result.kind).toBe("task");
    expect(r.result.id).toBe("wls~s1");
    expect(r.result.contextId).toBe("c1");
    expect(r.result.status.state).toBe("completed");
    expect(r.result.status.message).toBeUndefined();
    expect(r.result.artifacts[0].parts[0].text).toBe("feito no wls");
    expect(agenteDe("wls").submit).toHaveBeenCalledWith(expect.stringContaining("No wls, o que mudou?"), "a2a:m1");
  });

  it("a mesma mensagem repetida não cria outro pedido", async () => {
    const env = ambiente();
    await rpc(env, "message/send", mensagem("No wls, roda os testes", "c1", "m1"));
    const r = (await (await rpc(env, "message/send", mensagem("No wls, roda os testes", "c1", "m1"))).json()) as { result: { id: string } };
    expect(r.result.id).toBe("wls~s1");
    expect(agenteDe("wls").pedidos.size).toBe(1);
  });

  it("sem projeto e sem certeza do Clef: pergunta (Message); a resposta leva o pedido guardado", async () => {
    const env = ambiente();
    const r1 = (await (await rpc(env, "message/send", mensagem("corrige o erro da agenda", "c2"))).json()) as { result: { kind: string; parts: { text: string }[] } };
    expect(r1.result.kind).toBe("message");
    expect(r1.result.parts[0].text).toContain("De qual projeto");
    const r2 = (await (await rpc(env, "message/send", mensagem("dr-doctor", "c2"))).json()) as { result: { id: string } };
    expect(r2.result.id).toBe("dr-doctor~s1");
    expect(agenteDe("dr-doctor").submit.mock.calls[0][0]).toContain("corrige o erro da agenda\n\ndr-doctor");
  });

  it("pergunta ignorada: pedido novo e diferente vai sozinho, e o guardado sai", async () => {
    const env = ambiente();
    await rpc(env, "message/send", mensagem("corrige o erro da agenda", "c8"));
    respostaDoClef = { "responde à pergunta": { choice: "novo", confidence: 0.9 } };
    await rpc(env, "message/send", mensagem("No tnt, cria um agente novo de triagem de mensagens, com busca na web e memória por paciente", "c8"));
    const enviado = agenteDe("tnt").submit.mock.calls[0][0] as string;
    expect(enviado).not.toContain("agenda");
  });

  it("pedido em curso e mensagem pedindo para parar: cancela o mesmo pedido", async () => {
    const env = ambiente();
    await rpc(env, "message/send", mensagem("No wls, publica", "c9"));
    agenteDe("wls").pedidos.get("s1")!.status = "running";
    respostaDoClef = { "pede para parar": { choice: "parar", confidence: 0.9 } };
    const r = (await (await rpc(env, "message/send", mensagem("para, não publica", "c9"))).json()) as { result: { id: string; status: { state: string } } };
    expect(agenteDe("wls").cancelar).toHaveBeenCalledWith("s1");
    expect(r.result.id).toBe("wls~s1");
    expect(r.result.status.state).toBe("canceled");
    expect(agenteDe("wls").pedidos.size).toBe(1);
  });

  it("a conversa lembra o projeto", async () => {
    const env = ambiente();
    await rpc(env, "message/send", mensagem("No tnt, lista os agentes", "c3"));
    const r = (await (await rpc(env, "message/send", mensagem("agora roda os testes", "c3"))).json()) as { result: { id: string } };
    expect(r.result.id).toBe("tnt~s2");
  });

  it("conversa num projeto e pedido citando outro: o Clef decide; sem certeza, pergunta", async () => {
    const env = ambiente();
    await rpc(env, "message/send", mensagem("No wls, olha o painel", "c4"));
    respostaDoClef = { "O pedido novo cita o projeto tnt": { choice: "wls", confidence: 0.9 } };
    const r1 = (await (await rpc(env, "message/send", mensagem("faz igual ao tnt", "c4"))).json()) as { result: { id: string } };
    expect(r1.result.id).toBe("wls~s2");
    expect(agenteDe("tnt").submit).not.toHaveBeenCalled();
    respostaDoClef = { "O pedido novo cita o projeto tnt": { choice: "tnt", confidence: 0.5 } };
    const r2 = (await (await rpc(env, "message/send", mensagem("e no tnt?", "c4"))).json()) as { result: { kind: string; parts: { text: string }[] } };
    expect(r2.result.kind).toBe("message");
    expect(r2.result.parts[0].text).toContain("Mando para qual dos dois");
  });

  it("pedido em curso e mensagem que só pergunta dele: acompanha o mesmo pedido", async () => {
    const env = ambiente();
    await rpc(env, "message/send", mensagem("No wls, refaz o painel", "c5"));
    agenteDe("wls").pedidos.get("s1")!.status = "running";
    respostaDoClef = { "só quer saber do andamento": { choice: "andamento", confidence: 0.9 } };
    const resposta = rpc(env, "message/stream", mensagem("e aí, como está?", "c5"));
    const texto = await (await resposta).body!.getReader().read();
    const primeiro = JSON.parse(new TextDecoder().decode(texto.value).replace(/^data: /, "")) as { result: { id: string } };
    expect(primeiro.result.id).toBe("wls~s1");
    expect(agenteDe("wls").pedidos.size).toBe(1);
    agenteDe("wls").pedidos.get("s1")!.status = "completed";
  });

  it("stream: tarefa, artefato e fim (final) no mesmo id JSON-RPC", async () => {
    const env = ambiente();
    const r = await rpc(env, "message/stream", mensagem("No dr-doctor, oi", "c6"));
    expect(r.headers.get("content-type")).toContain("text/event-stream");
    const eventos = (await r.text())
      .split("\n\n")
      .filter((b) => b.startsWith("data: "))
      .map((b) => JSON.parse(b.slice(6)) as { id: number; result: { kind: string; final?: boolean; status?: { state: string } } });
    expect(eventos.map((e) => e.result.kind)).toEqual(["task", "artifact-update", "status-update"]);
    expect(eventos.every((e) => e.id === 7)).toBe(true);
    expect(eventos.at(-1)!.result.final).toBe(true);
    expect(eventos.at(-1)!.result.status!.state).toBe("completed");
  });

  it("tasks/get e tasks/cancel: projeto inexistente não existe; contexto certo; concluída não cancela", async () => {
    const env = ambiente();
    expect(((await (await rpc(env, "tasks/get", { id: "naoexiste~s1" })).json()) as { error: { code: number } }).error.code).toBe(-32001);
    await rpc(env, "message/send", mensagem("No wls, oi", "c7"));
    const t = (await (await rpc(env, "tasks/get", { id: "wls~s1" })).json()) as { result: { contextId: string } };
    expect(t.result.contextId).toBe("c7");
    expect(((await (await rpc(env, "tasks/cancel", { id: "wls~s1" })).json()) as { error: { code: number } }).error.code).toBe(-32002);
    agenteDe("wls").pedidos.get("s1")!.status = "running";
    const c = (await (await rpc(env, "tasks/cancel", { id: "wls~s1" })).json()) as { result: { status: { state: string } } };
    expect(c.result.status.state).toBe("canceled");
  });
});
