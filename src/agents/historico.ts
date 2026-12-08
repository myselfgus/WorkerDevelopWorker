import type { ModelMessage } from "ai";

/** Histórico sem as partes do advisor; null quando não há nenhuma (o Think usa as mensagens como montou). */
export function semAdvisor(messages: ModelMessage[]): ModelMessage[] | null {
  let tirou = false;
  const ehAdvisor = (part: unknown) => {
    const p = part as { type?: string; toolName?: string };
    return (p.type === "tool-call" || p.type === "tool-result" || p.type === "tool-error") && p.toolName === "advisor";
  };
  const limpas: ModelMessage[] = [];
  for (const message of messages) {
    if (!Array.isArray(message.content)) {
      limpas.push(message);
      continue;
    }
    const content = (message.content as unknown[]).filter((part) => !ehAdvisor(part));
    if (content.length === message.content.length) {
      limpas.push(message);
      continue;
    }
    tirou = true;
    if (content.length) limpas.push({ ...message, content } as ModelMessage);
  }
  return tirou ? limpas : null;
}
