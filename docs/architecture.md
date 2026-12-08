# Arquitetura do WDW

## Papel

O WDW guarda o estado de desenvolvimento: projetos, fonte, runs, computadores dos agentes, agentes, modelos, memória e deploy.
Clientes (DWD, WSA, clientes MCP) não acessam os recursos do WDW diretamente. Eles usam `WdwRPC` (service binding) ou `/mcp`.

## Fonte

| Onde | O que é |
|---|---|
| Artifacts `myselfgus/<slug>`, branch `main` | fonte oficial; push dispara Workers Builds (deploy) |
| Artifacts `run/<id>`, `agent/<id>`, `opencode` | trabalho em andamento |
| R2 `wdw-workspaces/projects/<slug>/source/current` | cópia de `main`, escrita só depois de integrar ou de um exec sem run |
| GitHub `myselfgus/<slug>` | espelho de `main` |
| D1 `wdw-control` | índice de projetos, runs, releases e eventos (não guarda fonte) |

## Computador do projeto

`SandboxV1` (Sandbox SDK 1.0, scheduling policy `durable_object`), uma instância `wdw-<slug>` por projeto, `standard-4`, desliga após 30 min sem uso.

- Na primeira operação o container clona o Artifacts em `/workspace/<slug>`.
- Runs e subagentes usam `git worktree`.
- As credenciais (token do Artifacts com 1 h de validade, GitHub, chave da Cloudflare, chaves de modelos) entram só no env de cada comando.
- Tudo o que importa vai para o Artifacts por commit e push depois de cada alteração. Um container trocado não perde trabalho enviado.

## Agentes

- `WorkerProjectAgent` estende `Think`. O laço do agente, a conversa e a recuperação ficam no Durable Object. As ações sobre código são comandos no container.
- Subagentes (`BuilderAgent`, `ReviewerAgent`, `TesterAgent`, `ResearcherAgent`, `OptimizerAgent`) são facets do agente do projeto. Rodam por `runAgentTool`, cada execução com id e branch próprios.

## Modelos

AI Gateway `wdw`. Workers AI pelo binding; Gemini e Anthropic com as chaves do Secrets Store.

## Deploy

Workers Builds conectado ao repositório Artifacts de cada Worker (`POST /builds/workers`, `provider_type: cloudflare_artifacts`). Push em `main` executa `npx wrangler deploy`.
