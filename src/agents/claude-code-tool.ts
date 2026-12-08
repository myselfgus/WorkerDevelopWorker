/**
 * Claude Code no computador do projeto: iniciar o job em segundo plano e ler o estado dele.
 * Quem acompanha até o fim, faz o commit e avisa é o agente do projeto (WorkerProjectAgent).
 */
import { comandoIniciar, comandoStatus, lerStatus, novoJobId, type ResultadoClaudeCode } from "../lib/claude-code";
export { novoJobId };
import type { ProjectComputer } from "./tools";

export type EstadoClaudeCode = ResultadoClaudeCode & { aviso?: string };

export async function iniciarClaudeCode(computer: ProjectComputer, o: { jobId?: string; prompt: string; modelo: string; sessao?: string }): Promise<string> {
  const jobId = o.jobId ?? novoJobId();
  const script = comandoIniciar({ jobId, modelo: o.modelo, sessao: o.sessao });
  // O prompt vai só pelo env do exec, nunca no texto do script.
  const result = await computer.run(script, { env: { WDW_CC_PROMPT: o.prompt }, timeoutMs: 120_000 });
  if (!result.success) throw new Error(`Não foi possível iniciar o Claude Code: ${(result.stderr || result.stdout).slice(0, 1500)}`);
  return jobId;
}

/**
 * Estado do job. Falha ao ler (container acordando, exec que estourou o tempo) não é fim do job:
 * volta "rodando" com um aviso, e a próxima leitura decide.
 */
export async function estadoClaudeCode(computer: ProjectComputer, jobId: string): Promise<EstadoClaudeCode> {
  try {
    const result = await computer.run(comandoStatus(jobId), { timeoutMs: 60_000 });
    if (!result.success) return { status: "rodando", aviso: `Não foi possível ler o estado agora: ${(result.stderr || result.stdout).slice(0, 500)}` };
    return lerStatus(result.stdout);
  } catch (error) {
    return { status: "rodando", aviso: `Não foi possível ler o estado agora: ${error instanceof Error ? error.message : String(error)}` };
  }
}
