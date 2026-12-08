import { tool, type ToolSet } from "ai";
import { z } from "zod";
import type { Env } from "../types";

/**
 * Ferramentas do agente do projeto para o TNT (fábrica de agentes da conta).
 * Regra: quando o Worker do projeto precisa de um agente de IA, o agente é do TNT, não do Worker.
 * O WDW chama o TNT pelo binding TNT (props.quem = "wdw"), listado como operador no TNT.
 */
export function tntTools(env: Env, worker: string): ToolSet {
  const QUEM = "wdw";
  return {
    tnt_find_agent: tool({
      description:
        "Primeiro passo quando o Worker deste projeto precisa de um agente de IA em produção (que atende quem usa o Worker). Descreva o que o agente deve fazer: devolve um agente do TNT que já sirva (reusar) ou o molde, o motor e um rascunho de spec para criar um novo, mais a lista de agentes existentes e os Workers de cada um.",
      inputSchema: z.object({ need: z.string().min(10).describe("o que o agente deve fazer, para quem e com quais dados") }),
      execute: async ({ need }) => {
        const [guide, agents] = await Promise.all([env.TNT.orientar(`${need}\nWorker: ${worker}`), env.TNT.listarAgentes()]);
        return { worker, guide, agents };
      },
    }),
    tnt_create_agent_for_worker: tool({
      description:
        "Cria (ou atualiza) um agente no TNT e associa o Worker deste projeto a ele. Devolve o binding para o wrangler.jsonc, os tipos e a chamada em TypeScript que o Worker usa. Use depois de tnt_find_agent, quando nenhum agente existente servir.",
      inputSchema: z.object({
        id: z.string().regex(/^[a-z0-9][a-z0-9-]{0,46}[a-z0-9]$/).describe("id do agente: minúsculas, dígitos e hífen; descreva a função, não o Worker (o agente pode servir a outros Workers)"),
        categoria: z.enum(["construcao", "conversa", "orquestracao", "memoria", "decisao"]),
        descricao: z.string().min(10).describe("para que serve; é o que outros Workers leem para reusar"),
        instrucoes: z.string().min(10),
        motor: z.enum(["gemini", "adk", "cloudflare", "decisao"]).default("gemini"),
        modelo: z.string().optional().describe("gemini-4-argon | gemini-3.8-flash (gemini/adk); @cf/... (cloudflare); @cf/cloudflare/clef (decisao)"),
        mcp: z.array(z.object({ nome: z.string(), url: z.string().url() })).optional().describe("servidores MCP extras (https)"),
        perguntas: z.record(z.string(), z.any()).optional().describe("só motor decisao: perguntas fechadas do Clef"),
        limiar: z.number().min(0).max(1).optional().describe("só motor decisao"),
      }),
      execute: async (spec) => {
        const saved = await env.TNT.salvarAgente(QUEM, { ...spec, modelo: spec.modelo ?? "" }, [worker]);
        if (!saved?.ok) return saved;
        return { ...saved, integration: await env.TNT.integracaoWorker(worker, spec.id) };
      },
    }),
    tnt_attach_agent: tool({
      description: "Associa o Worker deste projeto a um agente que já existe no TNT (reuso) e devolve o binding, os tipos e a chamada para o Worker.",
      inputSchema: z.object({ agent: z.string().min(2).describe("id do agente no TNT") }),
      execute: async ({ agent }) => {
        const attached = await env.TNT.associarWorker(QUEM, worker, agent);
        if (!attached?.ok) return attached;
        return { ...attached, integration: await env.TNT.integracaoWorker(worker, agent) };
      },
    }),
    tnt_try_agent: tool({
      description: "Manda um texto de teste para um agente do TNT e devolve a resposta (para conferir antes de integrar).",
      inputSchema: z.object({ agent: z.string().min(2), text: z.string().min(1) }),
      execute: async ({ agent, text }) => env.TNT.usarAgente(QUEM, agent, text),
    }),
  };
}

export const TNT_RULE = [
  "Agentes de produção: quando o Worker deste projeto precisar, em produção, de um agente de IA que atenda quem usa o Worker",
  "(uma pessoa ou um sistema consumidor), o agente é do TNT, a fábrica de agentes da conta, e não é implementado dentro do Worker:",
  "1) tnt_find_agent com a necessidade; se houver um agente que sirva (reusar), use tnt_attach_agent;",
  "2) senão, tnt_create_agent_for_worker (id pela função, não pelo Worker, para outros Workers poderem reusar);",
  "3) aplique no Worker o binding e a chamada devolvidos em integration (env.TNT.usarAgente), rode typecheck, testes e build;",
  "4) teste o agente com tnt_try_agent.",
  "Agentes de desenvolvimento (escrever, revisar, testar, pesquisar, otimizar código) não são do TNT: são os seus subagentes",
  "(builder, reviewer, tester, researcher, optimizer). Lógica que não é agente de IA (regras, consultas, parsers) continua no Worker.",
].join(" ");
