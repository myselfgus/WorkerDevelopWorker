/**
 * A2A (Agent2Agent) 0.3, transporte JSON-RPC, para o Gemini Enterprise falar com os agentes dos projetos do WDW.
 * Este arquivo tem só as partes puras (testadas em test/a2a.test.ts): cartão do agente, formatos de mensagem e
 * tarefa, estados, escolha do projeto pelo texto. Quem atende a requisição é src/a2a/handler.ts.
 */

export const A2A_VERSAO = "0.3.0";

export type Parte = { kind: "text"; text: string } | { kind: string; [k: string]: unknown };
export type MensagemA2A = {
  kind: "message";
  messageId: string;
  role: "user" | "agent";
  parts: Parte[];
  contextId?: string;
  taskId?: string;
};
export type EstadoA2A = "submitted" | "working" | "input-required" | "completed" | "canceled" | "failed" | "rejected" | "auth-required" | "unknown";
export type StatusA2A = { state: EstadoA2A; message?: MensagemA2A; timestamp: string };
export type ArtefatoA2A = { artifactId: string; name?: string; parts: Parte[] };
export type TarefaA2A = { kind: "task"; id: string; contextId: string; status: StatusA2A; artifacts?: ArtefatoA2A[]; metadata?: Record<string, unknown> };

/** Códigos JSON-RPC usados (os de -32001 em diante são do A2A). */
export const ERRO = {
  parse: -32700,
  requisicao: -32600,
  metodo: -32601,
  parametros: -32602,
  interno: -32603,
  tarefaNaoEncontrada: -32001,
  naoCancelavel: -32002,
  naoAutorizado: -32000,
} as const;

export function cartaoDoAgente(origem: string, icone?: string) {
  return {
    protocolVersion: A2A_VERSAO,
    name: "WDW — agentes dos projetos",
    description:
      "Agente de desenvolvimento dos Workers Cloudflare do Dr. Gustavo. Cada projeto (dr-doctor, wls, wrp, tnt...) tem um agente com computador Linux, memória, subagentes e Claude Code: lê, altera, testa e publica o código. Diga no pedido de qual projeto é (o nome ou o slug); depois ele lembra o projeto nesta conversa.",
    url: `${origem}/a2a`,
    preferredTransport: "JSONRPC",
    version: "0.1.0",
    ...(icone ? { iconUrl: icone } : {}),
    capabilities: { streaming: true, pushNotifications: false, stateTransitionHistory: false },
    defaultInputModes: ["text/plain"],
    defaultOutputModes: ["text/plain"],
    skills: [
      {
        id: "projeto",
        name: "Trabalhar num projeto do WDW",
        description: "Pergunte sobre o código, peça uma correção, uma funcionalidade nova, testes, a publicação ou o andamento de um projeto.",
        tags: ["cloudflare", "workers", "código", "deploy"],
        examples: ["No wls, o que mudou no último run?", "No dr-doctor, corrige o erro da agenda e roda os testes."],
      },
    ],
  };
}

/** Texto das partes de texto de uma mensagem. */
export function textoDa(mensagem: { parts?: Parte[] } | undefined): string {
  return (mensagem?.parts ?? [])
    .filter((p): p is { kind: "text"; text: string } => (p.kind ?? (p as { type?: string }).type) === "text" && typeof (p as { text?: unknown }).text === "string")
    .map((p) => p.text)
    .join("\n")
    .trim();
}

export function mensagemDoAgente(texto: string, contextId: string, taskId?: string): MensagemA2A {
  return { kind: "message", messageId: crypto.randomUUID(), role: "agent", parts: [{ kind: "text", text: texto }], contextId, ...(taskId ? { taskId } : {}) };
}

/** Estado de um pedido ao agente do projeto (submissão do Think) em estado do A2A. */
export function estadoDoPedido(status: string | undefined): EstadoA2A {
  switch (status) {
    case "pending":
      return "submitted";
    case "running":
      return "working";
    case "completed":
      return "completed";
    case "error":
      return "failed";
    case "aborted":
    case "skipped":
      return "canceled";
    default:
      return "unknown";
  }
}

export const TERMINAIS: ReadonlySet<EstadoA2A> = new Set(["completed", "canceled", "failed", "rejected"]);

/** Id da tarefa A2A: o projeto e o pedido ao agente dele, para tasks/get achar os dois. */
export function idDaTarefa(slug: string, submissionId: string): string {
  return `${slug}~${submissionId}`;
}

export function lerIdDaTarefa(id: unknown): { slug: string; submissionId: string } | null {
  if (typeof id !== "string") return null;
  const m = id.match(/^([a-z0-9][a-z0-9-]{0,62})~([A-Za-z0-9_-]{1,100})$/);
  return m ? { slug: m[1], submissionId: m[2] } : null;
}

/** Projeto citado no texto pelo slug (palavra inteira) ou pelo nome. Com mais de um citado, o que aparece primeiro. */
export function projetoCitado(texto: string, projetos: { slug: string; nome?: string | null }[]): string | null {
  const t = texto.toLowerCase();
  let melhor: { slug: string; pos: number } | null = null;
  for (const p of projetos) {
    const termos = [p.slug, ...(p.nome ? [p.nome.split(/\s+[—-]\s+/)[0]] : [])].map((x) => x.toLowerCase().trim()).filter((x) => x.length >= 3);
    for (const termo of termos) {
      const re = new RegExp(`(^|[^a-z0-9-])${termo.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}($|[^a-z0-9-])`);
      const m = re.exec(t);
      if (m && (!melhor || m.index < melhor.pos)) melhor = { slug: p.slug, pos: m.index };
    }
  }
  return melhor?.slug ?? null;
}

/** Andamento do turno do agente em uma linha, para o status "working". */
export function linhaDeAndamento(andamento: { passos?: number; ferramentas?: { nome: string }[] } | null | undefined): string | null {
  if (!andamento) return null;
  const ultimas = (andamento.ferramentas ?? []).slice(-3).map((f) => f.nome);
  if (!andamento.passos && !ultimas.length) return null;
  return `Trabalhando: ${andamento.passos ?? 0} passo(s)${ultimas.length ? `; últimas ferramentas: ${ultimas.join(", ")}` : ""}.`;
}

export function rpcResultado(id: unknown, result: unknown) {
  return { jsonrpc: "2.0" as const, id: id ?? null, result };
}

export function rpcErro(id: unknown, code: number, message: string, data?: unknown) {
  return { jsonrpc: "2.0" as const, id: id ?? null, error: { code, message, ...(data === undefined ? {} : { data }) } };
}
