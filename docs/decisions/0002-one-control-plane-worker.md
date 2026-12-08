# ADR 0002 — Um Worker de controle

- Status: aceito
- Data: 2026-09-03 (revisto em 2026-10-18)

## Decisão

Um único Worker `wdw` é o backend de desenvolvimento de todos os projetos.

## Motivo

O objetivo é um ponto de entrada para desenvolver, não um runtime com todas as aplicações. Cada projeto continua um Worker independente, com fonte, recursos e deploy próprios.

O WDW cuida de:
- projetos e runs;
- computadores dos agentes;
- agentes;
- memória;
- integração e deploy.

## Consequência

- Um projeto novo é um registro no D1, um repositório Artifacts e um agente.
- Não é preciso outro servidor MCP por projeto.
- Os clientes (DWD por `WdwRPC`, modelos externos por `/mcp`) falam só com o WDW.
