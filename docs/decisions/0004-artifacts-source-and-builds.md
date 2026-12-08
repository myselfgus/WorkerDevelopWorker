# ADR 0004 — Artifacts como fonte oficial, deploy por Workers Builds

- Status: aceito
- Data: 2026-10-18

## Decisão

- `main` do repositório Artifacts de cada projeto é a fonte oficial.
- Runs são branches `run/<id>`. Integrar é merge em `main`.
- Push em `main` faz build e deploy pelo Workers Builds, conectado por API (`POST /builds/workers`, `provider_type: cloudflare_artifacts`).
- O R2 mantém `projects/<slug>/source/current` como cópia de `main`, atualizada depois de cada integração.
- O GitHub é espelho.

## Motivo

O commit de run antigo apagava `source/current` no R2 e depois copiava o worktree; uma falha no meio deixava o projeto sem fonte. No git, o merge é uma atualização de ref: ou acontece inteiro ou não acontece.

O Artifacts lê arquivos sem container (`readFile`, `readTree`), guarda histórico e dispara o deploy no push.

## Verificação feita na migração

Em 2026-10-18, `main` no Artifacts estava igual ou mais novo que `source/current` em todos os projetos ativos:
- iguais: wtm, wsm, wua, wvs, wis, i-agent, sequential-thinking-v2, workusers;
- Artifacts mais novo: wsk, wsa, dwd.
