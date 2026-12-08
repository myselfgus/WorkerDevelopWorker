import { Think, type PrepareStepContext, type StepConfig, type TurnConfig, type TurnContext } from "@cloudflare/think";
import { configDoPasso } from "./passos";
import { type ToolSet, type UIMessage } from "ai";
import type { Env } from "../types";
import { resolveModel, ROLE_THINKING, type SpecialistRole, isAnthropic } from "../models";
import { webTools } from "./web";
import { computerTools, ProjectComputer, type WorkContext } from "./tools";

/** O que o agente do projeto passa para um subagente. */
export type SpecialistInput = {
  task: string;
  slug: string;
  model: string;
  work: WorkContext;
};

const ROLE_PROMPTS: Record<SpecialistRole, string> = {
  builder: [
    "Você é o builder: escreve e altera código do projeto para cumprir a tarefa.",
    "Leia o código relevante antes de mudar. Faça a menor mudança que resolve a tarefa, no estilo do projeto.",
    "Depois de alterar, rode o typecheck/build e os testes que existirem e corrija o que quebrar.",
    "Termine com um resumo do que mudou (arquivos e motivo) e do que foi verificado.",
  ].join("\n"),
  reviewer: [
    "Você é o reviewer: revisa o diff do run contra main. Não altera arquivos.",
    "Use git_diff e leia os arquivos inteiros quando precisar de contexto. Procure: erros de lógica, casos de borda,",
    "problemas de segurança (segredos, entradas sem validação), tipos errados, código morto e quebra de contrato.",
    "Se puder, rode typecheck/testes para confirmar. Termine com uma lista de problemas (arquivo:linha, gravidade, correção proposta)",
    "e, se não houver problema, diga isso explicitamente.",
  ].join("\n"),
  tester: [
    "Você é o tester: escreve testes para o comportamento pedido e os executa.",
    "Use o framework de testes que o projeto já usa (veja package.json). Rode os testes e leia as falhas.",
    "Termine com: testes escritos, comando usado, resultado e o diagnóstico de cada falha (causa provável e onde está).",
  ].join("\n"),
  researcher: [
    "Você é o researcher: responde perguntas técnicas com documentação atual e cita as fontes. Não altera arquivos.",
    "Use web_search para fatos e documentação atual; para levantamentos amplos, deep_research.",
    "Para ler uma página inteira, bash com curl.",
    "Compare o que a documentação diz com o que o projeto faz hoje (leia o código). Termine com a resposta e a lista de URLs usadas.",
  ].join("\n"),
  optimizer: [
    "Você é o optimizer: mede e reduz custo e tempo do Worker (tamanho do bundle, CPU, chamadas de modelo, consultas).",
    "Meça antes (ex.: wrangler deploy --dry-run --outdir, tamanho do bundle; tempos de testes), faça uma mudança e meça depois.",
    "Só mantenha mudanças que melhoram um número sem quebrar build e testes. Termine com uma tabela antes/depois.",
  ].join("\n"),
};

const READ_ONLY: Record<SpecialistRole, boolean> = {
  builder: false,
  reviewer: true,
  tester: false,
  researcher: true,
  optimizer: false,
};

/** Base dos subagentes: Think com modelo próprio, trabalhando numa pasta/branch do computador do projeto. */
abstract class SpecialistAgent extends Think<Env> {
  abstract readonly role: SpecialistRole;
  /** No máximo 20 passos por mensagem; o prompt avisa o subagente do limite. */
  maxSteps = 20;
  // truncationStep fica no padrão do Think (8): saídas antigas de ferramenta acima de 500 caracteres são cortadas.
  workspaceBash = false;
  private toolNames: string[] = [];

  private input(): SpecialistInput | null {
    return this.getConfig<SpecialistInput>();
  }

  protected formatAgentToolInput(input: unknown): UIMessage {
    const parsed = input as SpecialistInput;
    this.configure<SpecialistInput>(parsed);
    return { id: crypto.randomUUID(), role: "user", parts: [{ type: "text", text: parsed.task }] };
  }

  getModel() {
    return "@cf/moonshotai/kimi-k2.7-code";
  }

  /** No último passo do turno, sem ferramentas: o subagente fecha com a resposta em texto. */
  beforeStep(ctx: PrepareStepContext): StepConfig | void {
    return configDoPasso(ctx.stepNumber, this.maxSteps);
  }

  async beforeTurn(_ctx: TurnContext): Promise<TurnConfig> {
    const input = this.input();
    return {
      ...(input ? { model: await resolveModel(this.env, input.model, ROLE_THINKING[this.role]) } : {}),
      activeTools: this.toolNames,
      // Claude: cache de prompt na requisição inteira (o prefixo estável é lido do cache a 1/10 do preço).
      ...(input && isAnthropic(input.model) ? { providerOptions: { anthropic: { cacheControl: { type: "ephemeral" } } } } : {}),
    };
  }

  getSystemPrompt(): string {
    const input = this.input();
    return [
      ROLE_PROMPTS[this.role],
      input
        ? `Projeto: ${input.slug}. Sua pasta de trabalho no computador do projeto é ${input.work.dir} (branch ${input.work.branch}).`
        : "",
      READ_ONLY[this.role]
        ? "Você não tem ferramentas de escrita; use bash só para ler, rodar verificações e consultar."
        : "Cada alteração de arquivo vira commit no seu branch. O agente do projeto integra o seu branch no run quando você termina.",
      "A sua pasta começa sem dependências instaladas: antes de typecheck, build ou testes, se não existir node_modules, rode npm ci (ou o gerenciador que o projeto usa, pelo lockfile).",
      `Limite: no máximo ${this.maxSteps} passos por mensagem. Cada chamada de ferramenta é um passo, e cada passo reenvia ao modelo toda a conversa. Planeje para caber nesse limite: leia só o necessário, faça as alterações em poucas chamadas e rode a verificação uma vez, no fim. Guarde o último passo para a resposta final em texto; se o trabalho não couber, pare antes do limite e diga o que foi feito e o que falta.`,
      "Responda em português, de forma direta.",
      "Sempre termine com uma resposta final em texto (o resumo pedido no seu papel); nunca termine numa chamada de ferramenta.",
    ].filter(Boolean).join("\n");
  }

  getTools(): ToolSet {
    const input = this.input();
    if (!input) return {};
    const computer = new ProjectComputer(this.env, input.work);
    const tools: ToolSet = {
      ...computerTools(computer, { readOnly: READ_ONLY[this.role] }),
      ...(this.role === "researcher" ? webTools(this.env) : {}),
    };
    this.toolNames = Object.keys(tools);
    return tools;
  }

  /**
   * O resumo que volta para o agente do projeto é o texto final do subagente.
   * Se o turno terminou sem texto (acabou numa ferramenta ou no limite de passos), o resumo diz isso
   * e traz o último texto e as últimas ferramentas usadas, para o agente do projeto não receber vazio.
   */
  override getAgentToolSummary(runId: string, output: unknown): string {
    const summary = super.getAgentToolSummary(runId, output);
    if (summary.trim()) return summary;
    const parts = this.messages.filter((m) => m.role === "assistant").flatMap((m) => m.parts ?? []);
    const texts = parts.filter((p: any) => p.type === "text" && p.text?.trim()).map((p: any) => p.text.trim());
    const tools = parts
      .filter((p: any) => typeof p.type === "string" && p.type.startsWith("tool-"))
      .slice(-8)
      .map((p: any) => `${p.type.slice(5)} (${p.state ?? "?"})`);
    return [
      `O ${this.role} terminou sem resposta final em texto (limite de ${this.maxSteps} passos ou turno encerrado numa ferramenta).`,
      texts.length ? `Último texto: ${texts[texts.length - 1]!.slice(0, 3000)}` : "Nenhum texto produzido.",
      tools.length ? `Últimas ferramentas: ${tools.join(", ")}` : "",
    ].filter(Boolean).join("\n");
  }
}

export class BuilderAgent extends SpecialistAgent {
  readonly role = "builder" as const;
}
export class ReviewerAgent extends SpecialistAgent {
  readonly role = "reviewer" as const;
}
export class TesterAgent extends SpecialistAgent {
  readonly role = "tester" as const;
}
export class ResearcherAgent extends SpecialistAgent {
  readonly role = "researcher" as const;
}
export class OptimizerAgent extends SpecialistAgent {
  readonly role = "optimizer" as const;
}

export const SPECIALIST_CLASSES = {
  builder: BuilderAgent,
  reviewer: ReviewerAgent,
  tester: TesterAgent,
  researcher: ResearcherAgent,
  optimizer: OptimizerAgent,
} as const;
