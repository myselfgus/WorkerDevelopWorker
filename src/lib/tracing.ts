/**
 * Spans de agente (convenção OpenTelemetry gen_ai) para a aba Agents do painel da Cloudflare.
 * O agente do projeto e os subagentes são Think e criam os spans sozinhos; aqui ficam os spans do que roda
 * fora deles, como o Claude Code disparado direto pelo MCP.
 *
 *   traceAgent → um turno de agente (invoke_agent), com nome, id e conversa
 *   traceModel → uma chamada de modelo (chat), com modelo, provedor e tokens
 */
import { tracing } from "cloudflare:workers";
// @ts-ignore: node:async_hooks vem do nodejs_compat.
import { AsyncLocalStorage } from "node:async_hooks";

type Identidade = Record<string, string>;
const contexto = new AsyncLocalStorage<Identidade>();

const WORKER = "wdw";

async function idDe(instancia: string): Promise<string> {
  const d = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(`${WORKER}:${instancia}`));
  return Array.from(new Uint8Array(d), (b) => b.toString(16).padStart(2, "0")).join("");
}

const tipoDoErro = (e: unknown) => (e instanceof Error ? e.name : "Error");

export async function traceAgent<T>(nome: string, instancia: string, conversa: string | null | undefined, operacao: string, fn: () => Promise<T>): Promise<T> {
  const id = await idDe(instancia);
  const identidade: Identidade = { "gen_ai.agent.name": nome, "gen_ai.agent.id": id, "gen_ai.conversation.id": conversa || id };
  return contexto.run(identidade, () =>
    tracing.enterSpan(`invoke_agent ${nome}`, async (span) => {
      span.setAttributes({
        ...identidade,
        "gen_ai.operation.name": "invoke_agent",
        "agent.operation": operacao,
        "cloudflare.agents.operation.name": "invoke_agent",
        "cloudflare.agents.integration.name": "custom",
        "cloudflare.agents.turn.request_id": crypto.randomUUID(),
        "cloudflare.agents.turn.trigger": "programmatic",
        "cloudflare.agents.turn.continuation": false,
      });
      try {
        const r = await fn();
        span.setAttribute("agent.status", "complete");
        return r;
      } catch (e) {
        span.setAttribute("error.type", tipoDoErro(e));
        span.setAttribute("agent.status", "error");
        throw e;
      }
    }),
  );
}

export interface Uso {
  entrada?: number | null;
  saida?: number | null;
  cacheLido?: number | null;
  custoUsd?: number | null;
}

/** Chamada de modelo. `uso` lê os tokens do resultado, quando o resultado traz. */
export function traceModel<T>(modelo: string, fn: () => Promise<T>, uso?: (r: T) => Uso | null | undefined): Promise<T> {
  return tracing.enterSpan(`chat ${modelo}`, async (span) => {
    span.setAttributes({
      ...contexto.getStore(),
      "gen_ai.operation.name": "chat",
      "gen_ai.provider.name": /claude/i.test(modelo) ? "anthropic" : "outro",
      "gen_ai.request.model": modelo,
      "cloudflare.agents.operation.name": "chat",
      "cloudflare.agents.integration.name": "custom",
    });
    try {
      const r = await fn();
      span.setAttribute("gen_ai.response.model", modelo);
      const u = uso?.(r);
      if (u?.entrada != null) span.setAttribute("gen_ai.usage.input_tokens", u.entrada);
      if (u?.saida != null) span.setAttribute("gen_ai.usage.output_tokens", u.saida);
      if (u?.cacheLido != null) span.setAttribute("gen_ai.usage.cache_read.input_tokens", u.cacheLido);
      if (u?.custoUsd != null) span.setAttribute("gen_ai.usage.cost_usd", u.custoUsd);
      return r;
    } catch (e) {
      span.setAttribute("error.type", tipoDoErro(e));
      throw e;
    }
  });
}

/** Execução de uma ferramenta (execute_tool), dentro do invoke_agent em curso. */
export function traceTool<T>(nome: string, fn: () => Promise<T>): Promise<T> {
  return tracing.enterSpan(`execute_tool ${nome}`, async (span) => {
    span.setAttributes({
      ...contexto.getStore(),
      "gen_ai.operation.name": "execute_tool",
      "gen_ai.tool.name": nome,
      "cloudflare.agents.operation.name": "execute_tool",
      "cloudflare.agents.integration.name": "custom",
    });
    try {
      const r = await fn();
      const erro = (r && typeof r === "object" && "error" in (r as object)) || (typeof r === "string" && r.startsWith("Erro:"));
      span.setAttribute("agent.status", erro ? "error" : "complete");
      return r;
    } catch (e) {
      span.setAttribute("error.type", tipoDoErro(e));
      throw e;
    }
  });
}
