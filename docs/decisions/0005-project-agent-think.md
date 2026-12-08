# ADR 0005 — Agente do projeto em Think, com o container como computador

- Status: aceito
- Data: 2026-10-18

## Decisão

- O agente de cada projeto (`WorkerProjectAgent`) estende `Think`. O laço do agente e a conversa ficam no Durable Object.
- Toda ação sobre código (shell, arquivos, git, testes, servidores) é executada no container do projeto (`SandboxV1`).
- Os modelos passam pelo AI Gateway `wdw`.
- Subagentes são facets Think chamados por `runAgentTool`, com modelo próprio por papel.

## Motivo

- A conversa precisa sobreviver a um container parado ou trocado.
- O agente precisa de um computador completo (rede, CLIs, build, testes), que o `bash` virtual do Think não oferece.
- A delegação anterior (`WorkerSpecialistAgent.acceptTask`) só gravava estado: nenhum modelo executava a tarefa.
