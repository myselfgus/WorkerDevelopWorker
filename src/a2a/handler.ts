/**
 * Endpoint A2A do WDW (POST /a2a, JSON-RPC 2.0, A2A 0.3) e cartão do agente (GET /a2a/agent-card.json e
 * /.well-known/agent-card.json). Quem chama é o Gemini Enterprise, em nome do Dr. Gustavo.
 *
 * Acesso: o Gemini Enterprise manda o token OAuth do usuário (cliente OAuth do projeto Google Workery) em
 * Authorization: Bearer. O WDW confere o token no Google (tokeninfo, com o token no corpo do POST): precisa ser do
 * cliente A2A_GOOGLE_CLIENT_ID (azp), com e-mail verificado e na lista A2A_EMAILS. Sem isso, 401.
 *
 * Projeto: se a conversa estava esperando a resposta "qual projeto", vale o projeto citado na resposta. Senão:
 * citado no texto, ou o desta conversa (KV, por contextId); se o citado for outro, o Clef decide entre os dois
 * (ou o WDW pergunta); sem nada, o Clef escolhe pela lista; sem certeza, o WDW pergunta (Message, sem tarefa).
 * O primeiro aviso de andamento diz o projeto escolhido e por quê.
 *
 * Execução: cada mensagem vira um pedido sem esperar ao agente do projeto (submit, com idempotência pelo
 * messageId). Se o último pedido desta conversa ainda roda e a mensagem nova só pergunta dele ou pede para parar
 * (o Clef decide), a resposta acompanha esse pedido (ou o cancela) em vez de criar outro. Andamento e resposta voltam por SSE (message/stream,
 * tasks/resubscribe), na resposta (message/send, até 50 s) ou por tasks/get.
 */
import { getAgentByName } from "agents";
import type { Env } from "../types";
import { listProjects } from "../lib/db";
import { escolherComClef } from "../lib/clef";
import { FAVICON_URL } from "../landing";
import {
  cartaoDoAgente,
  ERRO,
  estadoDoPedido,
  idDaTarefa,
  lerIdDaTarefa,
  linhaDeAndamento,
  mensagemDoAgente,
  projetoCitado,
  rpcErro,
  rpcResultado,
  TERMINAIS,
  textoDa,
  type MensagemA2A,
  type TarefaA2A,
} from "./protocol";

type Pedido = {
  submissionId: string;
  status: string;
  resposta?: string;
  erroDoTurno?: string;
  error?: string;
  andamento?: { passos?: number; ferramentas?: { nome: string }[] } | null;
};

type AgenteRpc = {
  submit(message: string, idempotencyKey?: string): Promise<{ submissionId: string; status: string; accepted: boolean }>;
  inspect(submissionId: string): Promise<Pedido | null>;
  cancelar(submissionId: string): Promise<unknown>;
};

type Projeto = { slug: string; nome: string | null };

const CONVERSA_TTL = 30 * 24 * 3600;
const PENDENTE_TTL = 30 * 60;
const ESPERA_NO_SEND_MS = 50_000;
const DURACAO_MAXIMA_DO_STREAM_MS = 25 * 60_000;
const MAX_CONTEXTO = 200;

const agente = async (env: Env, slug: string) => (await getAgentByName(env.WorkerProjectAgent, slug)) as unknown as AgenteRpc;
const json = (body: unknown, status = 200, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json; charset=utf-8", ...headers } });
const agora = () => new Date().toISOString();
const esperar = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

// ── Acesso ──────────────────────────────────────────────────────────────────

const tokensConferidos = new Map<string, { email: string | null; ate: number }>();
// Token de acesso OAuth do Google (opaco, começa com ya29.).
const FORMATO_DO_TOKEN = /^ya29\.[A-Za-z0-9._~+/=-]{20,4096}$/;

async function hash(texto: string) {
  const d = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(texto));
  return Array.from(new Uint8Array(d), (b) => b.toString(16).padStart(2, "0")).join("");
}

/** E-mail do usuário dono do token, se o token é do cliente OAuth do WDW e o e-mail está liberado; senão null. */
export async function usuarioDoToken(env: Env, authorization: string | null): Promise<string | null> {
  const token = authorization?.match(/^Bearer\s+(.+)$/i)?.[1]?.trim();
  const clientId = env.A2A_GOOGLE_CLIENT_ID?.trim();
  const liberados = (env.A2A_EMAILS ?? "").split(/[\s,]+/).map((e) => e.trim().toLowerCase()).filter(Boolean);
  if (!token || !FORMATO_DO_TOKEN.test(token) || !clientId || !liberados.length) return null;
  const chave = await hash(token);
  const guardado = tokensConferidos.get(chave);
  if (guardado && guardado.ate > Date.now()) return guardado.email;
  if (tokensConferidos.size > 500) tokensConferidos.clear();
  // Token no corpo do POST, nunca na URL (a URL vai para os traces).
  const resposta = await fetch("https://oauth2.googleapis.com/tokeninfo", {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded;charset=UTF-8" },
    body: new URLSearchParams({ access_token: token }),
  });
  // Falha do Google (5xx, 429): nega agora, sem guardar a negação.
  if (!resposta.ok && resposta.status !== 400) return null;
  const info = resposta.ok
    ? ((await resposta.json()) as { azp?: string; email?: string; email_verified?: string | boolean; expires_in?: string | number })
    : null;
  const email = info?.email?.toLowerCase() ?? null;
  const valido =
    !!info && info.azp === clientId && (info.email_verified === true || info.email_verified === "true") && !!email && liberados.includes(email);
  const segundos = valido ? Math.max(0, Math.min(Number(info?.expires_in ?? 0), 600)) : 60;
  tokensConferidos.set(chave, { email: valido ? email : null, ate: Date.now() + segundos * 1000 });
  return valido ? email : null;
}

// ── Projeto da conversa ─────────────────────────────────────────────────────

const clef = escolherComClef;

type Escolha = { slug: string; aviso: string } | { pergunta: string };

async function escolherProjeto(env: Env, contextId: string, texto: string, respostaAPergunta: string | null): Promise<Escolha> {
  const projetos: Projeto[] = (await listProjects(env)).map((p) => ({ slug: p.slug, nome: p.display_name ?? null }));
  const nome = (slug: string) => projetos.find((p) => p.slug === slug)?.nome ?? slug;
  const lista = projetos.map((p) => `- ${p.slug}${p.nome ? ` (${p.nome})` : ""}`).join("\n");

  if (respostaAPergunta !== null) {
    const respondido = projetoCitado(respostaAPergunta, projetos);
    if (respondido) return { slug: respondido, aviso: `Projeto: ${respondido}.` };
  }
  const citado = projetoCitado(texto, projetos);
  const guardado = await env.CACHE.get(`a2a:ctx:${contextId}`);
  const daConversa = guardado && projetos.some((p) => p.slug === guardado) ? guardado : null;

  if (citado && (!daConversa || citado === daConversa)) return { slug: citado, aviso: `Projeto: ${citado}.` };
  if (!citado && daConversa) return { slug: daConversa, aviso: `Projeto: ${daConversa} (o desta conversa).` };
  if (citado && daConversa) {
    const escolha = await clef(
      env,
      `Esta conversa estava no projeto ${daConversa} (${nome(daConversa)}). Pedido novo do Dr. Gustavo: ${texto}`,
      `O pedido novo cita o projeto ${citado}. Ele é para trabalhar no ${citado} ou continua sendo sobre o ${daConversa} (citando o ${citado} só como referência)?`,
      {
        [citado]: `O trabalho pedido é no projeto ${citado} (${nome(citado)})`,
        [daConversa]: `O trabalho continua no projeto ${daConversa} (${nome(daConversa)}); o ${citado} aparece só como referência`,
        perguntar: "Não dá para saber",
      },
      0.75,
    );
    if (escolha === citado) return { slug: citado, aviso: `Projeto: ${citado} (antes, nesta conversa: ${daConversa}).` };
    if (escolha === daConversa) return { slug: daConversa, aviso: `Projeto: ${daConversa} (o ${citado} entrou só como referência).` };
    return { pergunta: `Esta conversa estava no ${daConversa} e o pedido cita o ${citado}. Mando para qual dos dois?` };
  }
  const criterios: Record<string, string> = {};
  for (const p of projetos.slice(0, 60)) criterios[p.slug] = p.nome ? `${p.slug}: ${p.nome}` : p.slug;
  criterios.nenhum = "O pedido não diz, nem deixa claro, de qual projeto é";
  const escolhido = await clef(env, `Pedido do Dr. Gustavo ao agente de desenvolvimento dos Workers dele: ${texto}`, "De qual projeto (Worker) é este pedido?", criterios, 0.6);
  if (escolhido && escolhido !== "nenhum") return { slug: escolhido, aviso: `Projeto: ${escolhido} (escolhido pelo pedido; se não for esse, diga qual).` };
  return { pergunta: `De qual projeto é este pedido? Responda com o nome ou o slug:\n${lista}` };
}

// ── Começo do trabalho ──────────────────────────────────────────────────────

type Acompanhamento = { slug: string; contextId: string; submissionId: string; taskId: string; stub: AgenteRpc; aviso?: string };
type Comeco = { erro: ReturnType<typeof rpcErro> } | { pergunta: MensagemA2A } | Acompanhamento;

/**
 * O último pedido desta conversa, se ainda roda e a mensagem nova é sobre ele (Clef): só pergunta do andamento
 * (acompanha o mesmo pedido) ou pede para parar (cancela). Pedido novo: null.
 */
async function pedidoEmCurso(env: Env, contextId: string, texto: string) {
  const ultima = await env.CACHE.get<{ slug: string; submissionId: string }>(`a2a:ultima:${contextId}`, "json");
  if (!ultima) return null;
  const stub = await agente(env, ultima.slug);
  const pedido = await stub.inspect(ultima.submissionId).catch(() => null);
  if (!pedido || TERMINAIS.has(estadoDoPedido(pedido.status))) return null;
  const escolha = await clef(
    env,
    `O agente do projeto ${ultima.slug} ainda está trabalhando num pedido desta conversa. Mensagem nova do Dr. Gustavo: ${texto}`,
    "A mensagem nova só quer saber do andamento ou do resultado do trabalho em curso, pede para parar esse trabalho, ou traz um pedido novo?",
    {
      andamento: "Só pergunta do andamento ou do resultado do trabalho em curso",
      parar: "Pede para parar, cancelar ou não continuar o trabalho em curso",
      novo: "Traz um pedido, uma correção ou uma instrução nova",
    },
    0.6,
  );
  if (escolha === "parar") await stub.cancelar(ultima.submissionId);
  return escolha === "andamento" || escolha === "parar" ? { ...ultima, stub, parou: escolha === "parar" } : null;
}

async function comecar(env: Env, params: { message?: MensagemA2A }, email: string): Promise<Comeco> {
  const mensagem = params.message;
  const novo = textoDa(mensagem);
  if (!novo) return { erro: rpcErro(null, ERRO.parametros, "A mensagem precisa de uma parte de texto.") };
  if (mensagem?.contextId !== undefined && (typeof mensagem.contextId !== "string" || mensagem.contextId.length > MAX_CONTEXTO)) {
    return { erro: rpcErro(null, ERRO.parametros, "contextId inválido.") };
  }
  const contextId = mensagem?.contextId || crypto.randomUUID();

  const emCurso = await pedidoEmCurso(env, contextId, novo);
  if (emCurso) {
    const taskId = idDaTarefa(emCurso.slug, emCurso.submissionId);
    const aviso = emCurso.parou ? `Pedido anterior cancelado (${emCurso.slug}).` : `Ainda trabalhando no pedido anterior (${emCurso.slug}).`;
    return { slug: emCurso.slug, submissionId: emCurso.submissionId, stub: emCurso.stub, contextId, taskId, aviso };
  }

  // Pedido guardado esperando "qual projeto": vai junto só se a mensagem nova é a resposta (curta, ou o Clef diz).
  const pendente = await env.CACHE.get(`a2a:pend:${contextId}`);
  let texto = novo;
  let respostaAPergunta: string | null = null;
  if (pendente) {
    const responde =
      novo.length <= 80 ||
      (await clef(
        env,
        `O WDW perguntou de qual projeto é este pedido: ${pendente}\nMensagem nova do Dr. Gustavo: ${novo}`,
        "A mensagem nova responde à pergunta (diz o projeto do pedido guardado) ou é um pedido novo, diferente?",
        { resposta: "Responde à pergunta, dizendo o projeto do pedido guardado", novo: "É um pedido novo, diferente do guardado" },
        0.6,
      )) === "resposta";
    if (responde) {
      texto = `${pendente}\n\n${novo}`;
      respostaAPergunta = novo;
    } else {
      await env.CACHE.delete(`a2a:pend:${contextId}`);
    }
  }
  const escolha = await escolherProjeto(env, contextId, texto, respostaAPergunta);
  if ("pergunta" in escolha) {
    await env.CACHE.put(`a2a:pend:${contextId}`, texto, { expirationTtl: PENDENTE_TTL });
    return { pergunta: mensagemDoAgente(escolha.pergunta, contextId) };
  }
  const stub = await agente(env, escolha.slug);
  const chave = typeof mensagem?.messageId === "string" && mensagem.messageId ? `a2a:${mensagem.messageId}`.slice(0, 300) : undefined;
  const enviado = await stub.submit(`[Pedido de ${email} pelo Gemini Enterprise]\n\n${texto}`, chave);
  const taskId = idDaTarefa(escolha.slug, enviado.submissionId);
  await Promise.all([
    env.CACHE.put(`a2a:ctx:${contextId}`, escolha.slug, { expirationTtl: CONVERSA_TTL }),
    env.CACHE.put(`a2a:ultima:${contextId}`, JSON.stringify({ slug: escolha.slug, submissionId: enviado.submissionId }), { expirationTtl: CONVERSA_TTL }),
    env.CACHE.put(`a2a:task:${taskId}`, contextId, { expirationTtl: CONVERSA_TTL }),
    respostaAPergunta !== null ? env.CACHE.delete(`a2a:pend:${contextId}`) : null,
  ]);
  return { slug: escolha.slug, contextId, submissionId: enviado.submissionId, taskId, aviso: escolha.aviso, stub };
}

// ── Tarefas ─────────────────────────────────────────────────────────────────

function tarefaDoPedido(slug: string, contextId: string, pedido: Pedido, aviso?: string): TarefaA2A {
  const id = idDaTarefa(slug, pedido.submissionId);
  const state = estadoDoPedido(pedido.status);
  const tarefa: TarefaA2A = { kind: "task", id, contextId, status: { state, timestamp: agora() }, metadata: { projeto: slug } };
  if (state === "completed") {
    tarefa.artifacts = [{ artifactId: `${id}-resposta`, name: "resposta", parts: [{ kind: "text", text: pedido.resposta || "(o agente terminou sem texto de resposta)" }] }];
  } else if (state === "failed") {
    tarefa.status.message = mensagemDoAgente(`O agente do projeto ${slug} parou com erro: ${pedido.erroDoTurno || pedido.error || "sem detalhe"}`, contextId, id);
  } else if (state === "canceled") {
    tarefa.status.message = mensagemDoAgente(`O pedido no projeto ${slug} foi cancelado.`, contextId, id);
  } else {
    const linha = [aviso, linhaDeAndamento(pedido.andamento)].filter(Boolean).join(" ");
    if (linha) tarefa.status.message = mensagemDoAgente(linha, contextId, id);
  }
  return tarefa;
}

/** Tarefa existente: projeto de verdade (D1) e o contexto em que ela nasceu. */
async function tarefaConhecida(env: Env, id: unknown): Promise<Acompanhamento | null> {
  const tarefa = lerIdDaTarefa(id);
  if (!tarefa) return null;
  const existe = await env.CONTROL.prepare("SELECT 1 FROM projects WHERE slug = ?1 LIMIT 1").bind(tarefa.slug).first();
  if (!existe) return null;
  const taskId = id as string;
  const contextId = (await env.CACHE.get(`a2a:task:${taskId}`)) ?? `projeto:${tarefa.slug}`;
  return { slug: tarefa.slug, submissionId: tarefa.submissionId, contextId, taskId, stub: await agente(env, tarefa.slug) };
}

// ── Streaming ───────────────────────────────────────────────────────────────

type Enviar = (evento: unknown) => Promise<void>;

/** Manda o andamento de um pedido até ele terminar (ou até o limite do stream). */
async function acompanhar(enviar: Enviar, sinal: () => Promise<void>, id: unknown, a: Acompanhamento) {
  let pedido: Pedido | null = (await a.stub.inspect(a.submissionId)) ?? { submissionId: a.submissionId, status: "pending" };
  await enviar(rpcResultado(id, tarefaDoPedido(a.slug, a.contextId, pedido, a.aviso)));
  let ultimaLinha = linhaDeAndamento(pedido.andamento) ?? "";
  let ultimoSinal = Date.now();
  const fim = Date.now() + DURACAO_MAXIMA_DO_STREAM_MS;
  for (;;) {
    if (pedido && TERMINAIS.has(estadoDoPedido(pedido.status))) {
      const tarefa = tarefaDoPedido(a.slug, a.contextId, pedido);
      for (const artefato of tarefa.artifacts ?? []) {
        await enviar(rpcResultado(id, { kind: "artifact-update", taskId: a.taskId, contextId: a.contextId, artifact: artefato, lastChunk: true }));
      }
      await enviar(rpcResultado(id, { kind: "status-update", taskId: a.taskId, contextId: a.contextId, status: tarefa.status, final: true }));
      return;
    }
    if (Date.now() > fim) {
      const aviso = mensagemDoAgente(`O agente do projeto ${a.slug} continua trabalhando. Pergunte o andamento nesta conversa quando quiser.`, a.contextId, a.taskId);
      await enviar(rpcResultado(id, { kind: "status-update", taskId: a.taskId, contextId: a.contextId, status: { state: "working", timestamp: agora(), message: aviso }, final: true }));
      return;
    }
    await esperar(3000);
    pedido = await a.stub.inspect(a.submissionId);
    const state = estadoDoPedido(pedido?.status);
    const linha = linhaDeAndamento(pedido?.andamento) ?? "";
    if (linha && linha !== ultimaLinha && !TERMINAIS.has(state)) {
      ultimaLinha = linha;
      ultimoSinal = Date.now();
      const status = { state, timestamp: agora(), message: mensagemDoAgente(linha, a.contextId, a.taskId) };
      await enviar(rpcResultado(id, { kind: "status-update", taskId: a.taskId, contextId: a.contextId, status, final: false }));
    } else if (Date.now() - ultimoSinal > 15_000) {
      ultimoSinal = Date.now();
      await sinal();
    }
  }
}

function sse(ctx: ExecutionContext, id: unknown, trabalho: (enviar: Enviar, sinal: () => Promise<void>) => Promise<void>): Response {
  const { readable, writable } = new TransformStream<Uint8Array, Uint8Array>();
  const escritor = writable.getWriter();
  const codificador = new TextEncoder();
  const enviar: Enviar = (evento) => escritor.write(codificador.encode(`data: ${JSON.stringify(evento)}\n\n`));
  const sinal = () => escritor.write(codificador.encode(`: trabalhando\n\n`));
  ctx.waitUntil(
    (async () => {
      try {
        await trabalho(enviar, sinal);
      } catch (error) {
        await enviar(rpcErro(id, ERRO.interno, error instanceof Error ? error.message : String(error))).catch(() => null);
      } finally {
        await escritor.close().catch(() => null);
      }
    })(),
  );
  return new Response(readable, { headers: { "content-type": "text/event-stream; charset=utf-8", "cache-control": "no-cache", connection: "keep-alive" } });
}

// ── Métodos ─────────────────────────────────────────────────────────────────

async function messageSend(env: Env, id: unknown, params: Record<string, unknown>, email: string) {
  const r = await comecar(env, params, email);
  if ("erro" in r) return json({ ...r.erro, id });
  if ("pergunta" in r) return json(rpcResultado(id, r.pergunta));
  const fim = Date.now() + ESPERA_NO_SEND_MS;
  let pedido: Pedido | null = null;
  while (Date.now() < fim) {
    pedido = await r.stub.inspect(r.submissionId);
    if (pedido && TERMINAIS.has(estadoDoPedido(pedido.status))) break;
    await esperar(2500);
  }
  return json(rpcResultado(id, tarefaDoPedido(r.slug, r.contextId, pedido ?? { submissionId: r.submissionId, status: "pending" }, r.aviso)));
}

function messageStream(env: Env, ctx: ExecutionContext, id: unknown, params: Record<string, unknown>, email: string): Response {
  return sse(ctx, id, async (enviar, sinal) => {
    const r = await comecar(env, params, email);
    if ("erro" in r) return enviar({ ...r.erro, id });
    if ("pergunta" in r) return enviar(rpcResultado(id, r.pergunta));
    await acompanhar(enviar, sinal, id, r);
  });
}

async function tasksResubscribe(env: Env, ctx: ExecutionContext, id: unknown, params: Record<string, unknown>) {
  const t = await tarefaConhecida(env, params.id);
  const pedido = t ? await t.stub.inspect(t.submissionId).catch(() => null) : null;
  if (!t || !pedido) return json(rpcErro(id, ERRO.tarefaNaoEncontrada, "Tarefa não encontrada"));
  return sse(ctx, id, (enviar, sinal) => acompanhar(enviar, sinal, id, t));
}

async function tasksGet(env: Env, id: unknown, params: Record<string, unknown>) {
  const t = await tarefaConhecida(env, params.id);
  const pedido = t ? await t.stub.inspect(t.submissionId).catch(() => null) : null;
  if (!t || !pedido) return json(rpcErro(id, ERRO.tarefaNaoEncontrada, "Tarefa não encontrada"));
  return json(rpcResultado(id, tarefaDoPedido(t.slug, t.contextId, pedido)));
}

async function tasksCancel(env: Env, id: unknown, params: Record<string, unknown>) {
  const t = await tarefaConhecida(env, params.id);
  const antes = t ? await t.stub.inspect(t.submissionId).catch(() => null) : null;
  if (!t || !antes) return json(rpcErro(id, ERRO.tarefaNaoEncontrada, "Tarefa não encontrada"));
  if (TERMINAIS.has(estadoDoPedido(antes.status))) return json(rpcErro(id, ERRO.naoCancelavel, "A tarefa já terminou"));
  await t.stub.cancelar(t.submissionId);
  const depois = (await t.stub.inspect(t.submissionId)) ?? antes;
  return json(rpcResultado(id, tarefaDoPedido(t.slug, t.contextId, depois)));
}

export async function handleA2a(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
  const url = new URL(request.url);
  if (request.method === "GET" && (url.pathname === "/a2a/agent-card.json" || url.pathname === "/.well-known/agent-card.json" || url.pathname === "/a2a/.well-known/agent-card.json")) {
    return json(cartaoDoAgente(url.origin, FAVICON_URL), 200, { "cache-control": "public, max-age=300" });
  }
  if (url.pathname !== "/a2a") return json({ error: "Not found" }, 404);
  if (request.method !== "POST") return json({ error: "Method not allowed" }, 405, { allow: "POST" });

  const email = await usuarioDoToken(env, request.headers.get("authorization")).catch(() => null);
  if (!email) return json(rpcErro(null, ERRO.naoAutorizado, "Não autorizado"), 401, { "www-authenticate": 'Bearer realm="wdw-a2a"' });

  let rpc: unknown;
  try {
    rpc = await request.json();
  } catch {
    return json(rpcErro(null, ERRO.parse, "JSON inválido"));
  }
  if (!rpc || typeof rpc !== "object" || Array.isArray(rpc)) return json(rpcErro(null, ERRO.requisicao, "Requisição JSON-RPC inválida"));
  const { id = null, method, params } = rpc as { id?: unknown; method?: unknown; params?: unknown };
  const p = (params && typeof params === "object" && !Array.isArray(params) ? params : {}) as Record<string, unknown>;
  try {
    switch (method) {
      case "message/send":
        return await messageSend(env, id, p, email);
      case "message/stream":
        return messageStream(env, ctx, id, p, email);
      case "tasks/get":
        return await tasksGet(env, id, p);
      case "tasks/cancel":
        return await tasksCancel(env, id, p);
      case "tasks/resubscribe":
        return await tasksResubscribe(env, ctx, id, p);
      default:
        return json(rpcErro(id, ERRO.metodo, `Método não suportado: ${String(method)}`));
    }
  } catch (error) {
    return json(rpcErro(id, ERRO.interno, error instanceof Error ? error.message : String(error)));
  }
}
