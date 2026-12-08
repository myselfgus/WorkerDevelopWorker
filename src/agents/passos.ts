/**
 * Último passo do turno (o Think para em maxSteps): sem ferramentas, para o agente fechar com a resposta em texto
 * (o que fez, o que falta). Sem isso, um turno que gasta todos os passos em ferramentas termina no meio, sem resposta.
 */
export function configDoPasso(stepNumber: number, maxSteps: number): { toolChoice: "none" } | undefined {
  return stepNumber >= maxSteps - 1 ? { toolChoice: "none" } : undefined;
}
