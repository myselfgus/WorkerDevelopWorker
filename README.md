<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/marca/voither-fina-escuro.svg">
    <img src="docs/marca/voither-fina.svg" alt="Voither" width="240">
  </picture>
</p>

<p align="center">
  <img src="docs/marca/wdw.png" alt="WDW" width="520">
</p>

<h1 align="center">WDW · WorkerDevelopWorker</h1>

<p align="center">
  <img alt="Em produção" src="https://img.shields.io/badge/status-em%20produ%C3%A7%C3%A3o-3f3f46?style=flat-square">
  <img alt="Cloudflare Workers" src="https://img.shields.io/badge/Cloudflare-Workers%20%C2%B7%20Agents%20SDK%20%C2%B7%20Containers-27272a?style=flat-square">
  <img alt="Artifacts" src="https://img.shields.io/badge/fonte-Cloudflare%20Artifacts-3f3f46?style=flat-square">
  <img alt="MCP e A2A" src="https://img.shields.io/badge/acesso-MCP%20%C2%B7%20A2A%20%C2%B7%20RPC-27272a?style=flat-square">
</p>

---

O **WDW** é um worker que desenvolve workers. Cada projeto tem o seu **repositório git**, um **agente de desenvolvimento** que conhece o projeto, **subagentes** especialistas e um **computador Linux próprio**, com as ferramentas de trabalho instaladas. Quem pede escreve em linguagem comum; um assistente transforma o pedido em tarefa; o agente do projeto executa no computador, com git de verdade, testes de verdade e publicação de verdade.

Todos os serviços desta plataforma são escritos e mantidos aqui: Ambiance, Praticien, Utente, Sema, WTM, WSM, WSK, WMM, Apotheca e os demais. Não existe cópia local do código em nenhuma máquina pessoal. A fonte oficial de cada projeto é o seu repositório, e o trabalho acontece no computador do projeto.

O que o WDW guarda é o **estado de desenvolvimento**: projetos, fonte, runs, computadores, agentes, modelos, memória e publicação.

## Sumário

- [Na Voither](#na-voither)
- [Como se trabalha](#como-se-trabalha)
- [Arquitetura](#arquitetura)
- [Projetos e fonte](#projetos-e-fonte)
- [Computador do projeto](#computador-do-projeto)
- [Runs](#runs)
- [Integrar e publicar](#integrar-e-publicar)
- [Agente do projeto](#agente-do-projeto)
- [Subagentes](#subagentes)
- [Agente de código em segundo plano](#agente-de-código-em-segundo-plano)
- [Memória do projeto](#memória-do-projeto)
- [Modelos](#modelos)
- [MCP](#mcp)
- [A2A](#a2a)
- [API e RPC](#api-e-rpc)
- [Entrada e credenciais](#entrada-e-credenciais)
- [Decisões registradas](#decisões-registradas)
- [Recursos e dados](#recursos-e-dados)
- [Tecnologia](#tecnologia)
- [Comandos](#comandos)
- [Estrutura do repositório](#estrutura-do-repositório)
- [Testes](#testes)
- [Sobre esta cópia pública](#sobre-esta-cópia-pública)
- [Autoria](#autoria)

## Na Voither

A **Voither** é a plataforma. Cada módulo dela tem um nome, um ícone e uma cor. Este repositório (Worker `wdw`) é infraestrutura comum aos módulos.

| | Módulo | Papel | Cor | Código público |
|---|---|---|---|---|
| <img src="docs/marca/praticien.svg" alt="" height="22"> | Voither Praticien | médico | esmeralda `#00764F` | [StagePraticien](https://github.com/myselfgus/StagePraticien) |
| <img src="docs/marca/utente.svg" alt="" height="22"> | Voither Utente | paciente | safira `#3A58C3` | [WorkerPatientAgent](https://github.com/myselfgus/WorkerPatientAgent) |
| <img src="docs/marca/kalender.svg" alt="" height="22"> | Voither Kalender | agenda | água-marinha `#008399` | [StageSchedular](https://github.com/myselfgus/StageSchedular) |
| <img src="docs/marca/ambiance.svg" alt="" height="22"> | Voither Ambiance | consulta | rubi `#AF283D` | [StageAmbiance](https://github.com/myselfgus/StageAmbiance), [WorkerScribeMeetings](https://github.com/myselfgus/WorkerScribeMeetings) |
| <img src="docs/marca/sema.svg" alt="" height="22"> | Voither Sema | linguagem | ametista `#7945AB` | [StageSemiolex](https://github.com/myselfgus/StageSemiolex) |
| <img src="docs/marca/apotheca.svg" alt="" height="22"> | Voither Apotheca | prescrição | topázio `#AB7306` | [apotheca](https://github.com/myselfgus/apotheca) |
| <img src="docs/marca/ward.svg" alt="" height="22"> | Voither Ward | gestão | cornalina `#B64E10` | — |
| <img src="docs/marca/polypress.svg" alt="" height="22"> | Voither Polypress | mídia | turmalina `#A8347F` | [WorkerMultimodalMedia](https://github.com/myselfgus/WorkerMultimodalMedia) |

Infraestrutura comum aos módulos: [WorkerDevelopWorker](https://github.com/myselfgus/WorkerDevelopWorker), [UsersAccessEntrance](https://github.com/myselfgus/UsersAccessEntrance), [TrainingNewTrainees](https://github.com/myselfgus/TrainingNewTrainees), [LinguisticClinicalCorpus](https://github.com/myselfgus/LinguisticClinicalCorpus), [StageRTT](https://github.com/myselfgus/StageRTT), [StageMCP](https://github.com/myselfgus/StageMCP).

### Com quem este serviço conversa

```mermaid
flowchart LR
  n_wdw(["WDW<br/>wdw"])
  n_tnt["TNT<br/>tnt"]
  n_wdw -->|"TntRpc"| n_tnt
  style n_wdw stroke-width:4px
```

As setas vêm das ligações de serviço declaradas no `wrangler.jsonc` deste repositório e dos outros repositórios públicos da Voither. O rótulo da seta é o ponto de entrada chamado (`fetch` quando a chamada é HTTP).

## Como se trabalha

1. **Escolher o projeto.**
2. **Abrir um run**: um branch a partir de `main`, com a sua própria pasta no computador do projeto.
3. **Pedir ao agente do projeto**, ou delegar direto a um subagente.
4. **Conferir** o andamento e a diferença do run para `main`.
5. **Integrar**, só quando o responsável pedir.

```mermaid
sequenceDiagram
  autonumber
  participant G as Responsável
  participant C as Assistente
  participant W as WDW
  participant A as Agente do projeto
  participant S as Subagentes
  participant PC as Computador do projeto
  participant AR as Artifacts

  G->>C: pedido
  C->>W: abrir run
  W->>PC: prepara a pasta do run
  C->>W: pedir ao agente
  W->>A: turno
  A->>S: delega (builder, tester, reviewer...)
  S->>PC: lê, altera e testa no próprio branch
  S-->>A: resumo, com o branch integrado no run
  A->>PC: comandos e arquivos no run
  PC->>AR: commit e push do run
  A-->>C: o que foi feito e o que falta
  C-->>G: resultado e diferença
  G->>C: pode integrar
  C->>W: integrar
  W->>PC: merge em main, push, cópia e release
```

## Arquitetura

![Arquitetura do WDW](docs/imagens/arquitetura.svg)

```mermaid
flowchart LR
  subgraph entradas[Entradas]
    mcp[MCP<br/>ferramenta code, diretas<br/>e as do agente]
    a2a[A2A]
    rpc[WdwRPC]
    web[Página e sessão]
  end

  subgraph worker[worker wdw]
    api[API /v1]
    pa[WorkerProjectAgent<br/>um por projeto · Think]
    sub[Subagentes<br/>builder, reviewer, tester,<br/>researcher, optimizer]
    wf[[DevelopmentWorkflow]]
    sb[SandboxV1<br/>computador do projeto]
    or[Orquestrador]
    q[Fila de trabalhos]
    loader[Worker Loader<br/>executa a ferramenta code]
  end

  subgraph dados[Dados]
    art[(Artifacts<br/>fonte oficial)]
    r2[(R2<br/>pasta do projeto)]
    d1[(D1<br/>índice)]
    mem[(Agent Memory)]
    kv[(KV)]
  end

  gw{{AI Gateway<br/>todos os modelos}}
  tnt[TNT]

  mcp --> api
  mcp --> loader
  loader --> api
  a2a --> api
  rpc --> api
  web --> api
  api --> pa
  pa --> sub
  pa --> sb
  sub --> sb
  api --> wf
  wf --> sb
  sb --> art
  sb --> r2
  api --> d1
  pa --> mem
  api --> q
  api --> kv
  pa --> gw
  sub --> gw
  pa --> tnt
```

| Recurso | Uso |
|---|---|
| Durable Object `WorkerProjectAgent` (Think) | o agente de cada projeto: conversa, laço e recuperação |
| Subagentes | cinco papéis, cada execução com identificador e branch próprios |
| Durable Object `SandboxV1` | o computador de cada projeto, um container |
| Workflow `DevelopmentWorkflow` | integração de um run em `main` |
| Artifacts | repositórios git dos projetos |
| R2 `wdw-workspaces` | pasta de cada projeto: cópia de `main`, memória, trabalhos do agente de código |
| D1 `wdw-control` | índice de projetos, runs, releases e eventos; não guarda fonte |
| KV | cache e concessões OAuth |
| Queue | trabalhos em segundo plano |
| Worker Loader | execução isolada do código da ferramenta `code` |
| Browser Rendering | pesquisa e leitura de páginas |

## Projetos e fonte

| Onde | O que é |
|---|---|
| Artifacts, branch `main` | fonte oficial; um push aqui pode publicar o worker |
| Artifacts, branches `run/<id>` e `agent/<id>` | trabalho em andamento |
| R2, `projects/<slug>/source/current` | cópia de `main`, escrita só depois de integrar |
| R2, `projects/<slug>/memoria` | memória do projeto em arquivos |
| D1 | índice, sem fonte |
| Agent Memory | decisões e fatos do projeto |

Um projeto novo nasce de um modelo completo de worker (configuração, código inicial, teste, instruções do agente e arquitetura), e o primeiro commit em `main` é feito pelo próprio computador do projeto.

A decisão de usar o Artifacts como fonte, em vez de arquivos soltos no R2, está registrada em `docs/decisions/`. Com git de verdade, cada mudança tem autor, mensagem e diferença, e um run é só um branch.

## Computador do projeto

![Computador do projeto](docs/imagens/computador-do-projeto.svg)

Cada projeto tem um container, que liga na primeira operação e desliga depois de 30 minutos sem uso.

```
/workspace/
├── <slug>/            clone de main
├── runs/<runId>/      pasta de trabalho de cada run (branch run/<runId>)
└── agents/<id>/       pasta de trabalho de cada subagente (branch agent/<id>)
```

- As pastas de run e de subagente são `git worktree` do mesmo clone, então não há cópia repetida do repositório.
- A pasta do projeto no R2 fica montada no container. O que precisa sobreviver a um reinício (memória, saída do agente de código) é gravado ali.
- **Nenhuma credencial fica na imagem.** O token do repositório é criado por comando, com validade de uma hora, e as demais credenciais entram só no ambiente daquele comando.
- **Tudo o que importa vai para o repositório** por commit e push depois de cada alteração. Um container trocado não perde trabalho enviado.
- A imagem é definida pelo [`Dockerfile`](Dockerfile): git, Node, Bun, Python, wrangler, CLIs de nuvem e agentes de código.

```mermaid
sequenceDiagram
  participant A as Agente
  participant W as WDW
  participant S as SandboxV1
  participant R as Artifacts
  A->>W: bash "npm test" (no run ativo)
  W->>W: cria token de repositório de curta duração
  W->>S: exec na pasta do run, com as credenciais só no ambiente
  S-->>W: saída, enviada enquanto roda
  alt arquivos mudaram
    S->>R: commit e push no branch do run
  end
  W-->>A: saída, cortada no tamanho que volta ao modelo
```

Um comando sem run roda na cópia de `main`. Nesse caso, o que mudar vira commit em `main`, com tudo o que isso implica.

## Runs

```mermaid
stateDiagram-v2
  [*] --> running: abrir run
  running --> waiting: comando no run
  waiting --> running: integrar
  running --> succeeded: merge em main, cópia e release
  running --> failed: conflito no merge (main não muda)
  running --> cancelled: cancelar
  waiting --> cancelled: cancelar
  succeeded --> [*]
  failed --> [*]
  cancelled --> [*]
```

O agente tem **uma conversa por run**. Quando o run ativo muda, a conversa recomeça. O que precisa continuar de um run para o outro não fica na conversa: fica na memória do projeto.

## Integrar e publicar

Integrar roda um Workflow durável, com cada passo repetível.

```mermaid
flowchart TD
  ini([Integrar o run]) --> merge[Merge do run em main<br/>no computador do projeto]
  merge -->|conflito| falha[Run marcado como failed<br/>main não muda]
  merge -->|ok| push[Push para o Artifacts]
  push --> espelho[Espelho do repositório]
  push --> build{O projeto tem publicação<br/>automática ligada ao repositório?}
  build -->|sim| auto[O push dispara o build e a publicação]
  build -->|não ou sem resposta| manual[Publicação a partir de main,<br/>no computador do projeto]
  espelho --> copia[Cópia de main no R2]
  auto --> copia
  manual --> copia
  copia --> release[Release registrada, com o hash do commit]
```

Um conflito nunca altera `main`: o run fica como falho, com a mensagem do git. Quando não dá para saber se a publicação automática está ligada, o WDW publica ele mesmo; publicar duas vezes o mesmo commit não causa dano.

O estado dos builds e a versão no ar podem ser consultados por projeto.

## Agente do projeto

Um por projeto, construído sobre a classe **Think** do Agents SDK. O laço do agente, a conversa e a recuperação depois de queda ficam no Durable Object; as ações sobre código são comandos no container.

| Grupo | Ferramentas |
|---|---|
| Computador | `bash`, `read_file`, `list_files`, `grep`, `git_status`, `git_diff`, `write_file`, `edit_file`, `commit` |
| Controle | `start_run`, `use_run`, `merge_run` (pede aprovação) |
| Memória e contexto | `memory`, `set_context`, `remember`, `recall` |
| Consultor | `advisor`, um modelo mais forte para decisões difíceis |
| Agente de código | `claude_code`, `claude_code_andamento` |
| Subagentes | `delegate_builder`, `delegate_reviewer`, `delegate_tester`, `delegate_researcher`, `delegate_optimizer` |
| Fábrica de agentes | encontrar, criar, associar e testar agentes para o worker do projeto |
| Web | busca e pesquisa ampla, com leitura das páginas |

Há um limite de passos por mensagem, e saídas antigas de ferramenta são cortadas automaticamente quando o contexto cresce. A regra para agentes de IA dentro de um worker é fixa: quando o worker do projeto precisa de um agente, o agente vem do [TNT](https://github.com/myselfgus/TrainingNewTrainees), e não é escrito no próprio worker.

## Subagentes

| Papel | O que faz | Escreve? |
|---|---|---|
| builder | escreve código | sim |
| reviewer | revisa a diferença | não |
| tester | escreve e roda testes | sim |
| researcher | lê documentação atual, com busca na web | não |
| optimizer | mede e otimiza | sim |

```mermaid
flowchart LR
  run[Branch do run] -->|parte de| ag[Branch do subagente<br/>pasta própria]
  ag --> trab[Trabalha: até 20 passos por mensagem]
  trab --> escreve{Papel que escreve?}
  escreve -->|sim| integra[Resultado integrado no branch do run]
  escreve -->|não| resumo[Só o resumo volta]
  integra --> agente[Agente do projeto recebe o resumo]
  resumo --> agente
```

Cada execução tem o seu próprio branch, então dois subagentes nunca pisam no trabalho um do outro. Cada papel tem o seu modelo e o seu nível de raciocínio, escolhidos por projeto.

## Agente de código em segundo plano

Para tarefas longas, o agente do projeto pode disparar um agente de código (Claude Code) no computador do projeto. O trabalho roda desligado do comando que o iniciou, e sobrevive ao fim dele.

```mermaid
sequenceDiagram
  participant A as Agente do projeto
  participant S as Computador do projeto
  participant J as Arquivos do trabalho (R2 montado)
  A->>S: inicia o trabalho em segundo plano, na pasta do run
  Note over S: a tarefa vai por variável de ambiente,<br/>nunca no texto do script
  S-->>A: id do trabalho
  loop acompanhamento
    A->>J: há código de saída gravado?
    J-->>A: ainda rodando
  end
  S->>J: saída, erros e código de saída
  A->>J: lê o resultado
  A->>S: commit do que mudou, no branch do run
  A-->>A: avisa na conversa
```

Enquanto o trabalho roda, as ferramentas que escrevem no mesmo run ficam travadas, para não haver duas mãos no mesmo arquivo. Uma falha ao ler o estado (container acordando, por exemplo) não é tratada como fim do trabalho: a leitura seguinte decide.

## Memória do projeto

A memória do projeto fica em arquivos, numa pasta do R2 que o modelo enxerga como `/memories`. Duas partes têm papel especial: os blocos `projeto` e `estado`, com até 1.500 tokens cada, entram no início de toda conversa do agente.

```mermaid
flowchart LR
  subgraph arquivos[Arquivos no R2]
    proj[projeto.md<br/>o que o projeto é]
    est[estado.md<br/>onde o trabalho parou]
    outros[outros arquivos<br/>notas por assunto]
  end
  am[(Agent Memory<br/>decisões e fatos)]
  proj --> prompt[Início de toda conversa]
  est --> prompt
  outros -->|ferramenta memory| agente[Agente do projeto]
  am -->|recall| agente
  agente -->|set_context, memory, remember| arquivos
  agente --> am
```

Assim, uma conversa nova, num run novo, começa sabendo o que o projeto é e em que pé o trabalho está, sem carregar o histórico inteiro.

## Modelos

Nenhuma chave fica no código: o **AI Gateway** troca a credencial. O identificador de um modelo é `provedor/modelo`.

| Provedor | Como chega |
|---|---|
| `google/` | Gemini no Vertex AI, pelo AI Gateway, com reserva quando o provedor responde esgotado |
| `anthropic/` | Claude, pelo AI Gateway |
| `xai/` | Grok, pelo AI Gateway |
| `workers-ai/` | modelos abertos, pelo binding de IA |

O modelo do agente e o de cada papel são escolhidos por projeto e podem ser trocados por ferramenta. Trocar o modelo recomeça a conversa do agente.

## MCP

O servidor MCP dá a um assistente três camadas de ferramentas.

| Camada | Ferramentas | Para quê |
|---|---|---|
| Programável | `code` | roda JavaScript com toda a API do WDW e a API da Cloudflare à mão; serve para o que nenhuma ferramenta direta cobre |
| Diretas | `projetos`, `pedir`, `andamento`, `diff_do_run`, `modelos`, `definir_modelo`, `claude_code`, `claude_code_andamento` | o fluxo comum, sem escrever código |
| Do agente | `agente_bash`, `agente_read_file`, `agente_edit_file`, `agente_commit`, `agente_start_run`, `agente_merge_run`, `agente_delegate_*` e as demais | as mesmas ferramentas do agente do projeto, executadas nele, no run ativo, com as mesmas regras |

```mermaid
flowchart TD
  assistente[Assistente] -->|code: script| loader[Worker Loader<br/>ambiente isolado]
  loader -->|chamadas| api[API /v1<br/>já com o ator autenticado]
  assistente -->|ferramenta direta| api
  assistente -->|agente_*| valida[Confere a entrada<br/>com o esquema da ferramenta]
  valida --> agente[Executa no agente do projeto,<br/>no run ativo]
  agente --> regras[Commit no branch do run<br/>trava durante o agente de código]
```

As ferramentas do agente vêm marcadas: as que só leem, as que gravam e as que publicam ou não têm volta. Isso deixa o assistente e o responsável saberem o peso de cada chamada antes de fazê-la.

## A2A

O WDW também atende como agente, pelo protocolo A2A (JSON-RPC 2.0), com o cartão do agente publicado. Quem chama manda o token do usuário, e o WDW confere o emissor, o cliente, o e-mail verificado e a lista de quem pode.

O ponto delicado de uma conversa A2A é saber **de qual projeto** o pedido fala.

```mermaid
flowchart TD
  msg[Mensagem recebida] --> esp{A conversa estava esperando<br/>a resposta sobre qual projeto?}
  esp -->|sim| citado[Vale o projeto citado na resposta]
  esp -->|não| cita{O texto cita um projeto?}
  cita -->|sim, e é o desta conversa| usa[Usa]
  cita -->|sim, mas é outro| dec[Modelo de decisão escolhe entre os dois]
  cita -->|não| conv{Há projeto<br/>nesta conversa?}
  conv -->|sim| usa
  conv -->|não| lista[Modelo de decisão escolhe pela lista]
  dec --> conf{Confiança suficiente?}
  lista --> conf
  conf -->|sim| usa
  conf -->|não| pergunta[O WDW pergunta qual projeto]
  citado --> usa
  usa --> aviso[Primeiro aviso de andamento:<br/>o projeto escolhido e por quê]
```

## API e RPC

A API `/v1` é a superfície única. O MCP, o A2A e o RPC chamam a mesma API, cada um com o seu ator identificado.

| Área | O que cobre |
|---|---|
| Projetos | listar, criar e inspecionar |
| Fonte | árvore e arquivos, em `main` ou no branch de um run |
| Runs | abrir, usar, integrar, cancelar, diferença e eventos |
| Comandos | executar no computador do projeto |
| Agente | pedir, andamento, conversa e ferramentas |
| Memória | arquivos e blocos de contexto |
| Modelos | catálogo e escolha por projeto e por papel |
| Publicação | builds e versão no ar |

O `WdwRPC` oferece as mesmas operações a outros workers por service binding, e encaminha a conversa dos agentes e os servidores de teste abertos no computador do projeto.

## Entrada e credenciais

```mermaid
sequenceDiagram
  participant U as Pessoa ou cliente MCP
  participant W as WDW
  participant A as Provedor de identidade
  U->>W: acessa
  W-->>U: redireciona para a identidade
  U->>A: entra
  A-->>W: código de autorização
  W->>A: troca por identidade
  W-->>U: sessão assinada
  Note over U,W: para clientes MCP, o WDW conclui<br/>a concessão OAuth com essa identidade
```

- A entrada usa um provedor de identidade por OIDC. O WDW mantém uma sessão assinada e, para clientes MCP, conclui a concessão OAuth.
- As credenciais ficam no Secrets Store. Nenhuma está na imagem do computador nem no código.
- Tokens de repositório são criados por comando, com validade curta.
- Integrar em `main` pede aprovação.
- Um conflito nunca altera `main`.

## Decisões registradas

Em [`docs/decisions/`](docs/decisions):

| Nº | Decisão |
|---|---|
| 0001 | fonte no R2 até o Artifacts existir |
| 0002 | um único worker de controle |
| 0004 | Artifacts como fonte, e builds |
| 0005 | agente de projeto com Think |

A arquitetura está em [`docs/architecture.md`](docs/architecture.md).

## Recursos e dados

Onde este Worker guarda dados e o que ele usa da Cloudflare, lido do `wrangler.jsonc`.

```mermaid
flowchart LR
  W(["Worker<br/>wdw"])
  W --- r1[("D1<br/>wdw-control")]
  W --- r2[("R2<br/>wdw-workspaces")]
  W --- r3[("KV<br/>CACHE")]
  W --- r4[("KV<br/>OAUTH_KV")]
  W --- r5{{"Durable Object<br/>WorkerDeveloperOrchestrator"}}
  W --- r6{{"Durable Object<br/>WorkerProjectAgent"}}
  W --- r7{{"Durable Object<br/>SandboxV1"}}
  W --- r8[/"Workflow<br/>wdw-development"/]
  W --- r9>"Queue<br/>wdw-jobs"]
  W --- r10["Workers AI"]
  W --- r11["Agent Memory"]
  W --- r12["Browser Rendering"]
  W --- r13["Worker Loader"]
  W --- r14["Containers"]
  W --- r15["Artifacts"]
  W --- r16["Secrets Store"]
```

| Recurso | Nome | Binding |
|---|---|---|
| D1 | `wdw-control` | `CONTROL` |
| R2 | `wdw-workspaces` | `WORKSPACES` |
| KV | `CACHE` | `CACHE` |
| KV | `OAUTH_KV` | `OAUTH_KV` |
| Durable Object | `WorkerDeveloperOrchestrator` | `WorkerDeveloperOrchestrator` |
| Durable Object | `WorkerProjectAgent` | `WorkerProjectAgent` |
| Durable Object | `SandboxV1` | `SANDBOX` |
| Workflow | `wdw-development` | `WDW_WORKFLOW` |
| Queue | `wdw-jobs` | `JOBS` |
| Workers AI | — | — |
| Agent Memory | — | — |
| Browser Rendering | — | — |
| Worker Loader | — | — |
| Containers | — | — |
| Artifacts | — | — |
| Secrets Store | — | — |

## Tecnologia

| Camada | Escolha |
|---|---|
| Execução | Cloudflare Workers, TypeScript |
| Agentes | Agents SDK com Think |
| Computador | Containers (Sandbox SDK) |
| Fonte | Cloudflare Artifacts |
| Integração | Workflows |
| Segundo plano | Queues |
| Ferramenta `code` | Worker Loader |
| Pesquisa | Browser Rendering |
| Dados | D1, R2, KV, Agent Memory, Secrets Store |
| Modelos | AI Gateway |

## Comandos

| Comando | O que roda |
|---|---|
| `npm run check` | `tsc --noEmit` |
| `npm run test` | `vitest run` |
| `npm run validate` | `npm run check && npm run test && wrangler deploy --dry-run --containers-rollout=none` |
| `npm run deploy` | `wrangler deploy` |
| `npm run types` | `wrangler types` |

Nesta cópia, os endereços e identificadores do `wrangler.jsonc` são exemplos. Para publicar, é preciso trocar pelos da própria conta Cloudflare.

## Estrutura do repositório

```
src/
  index.ts            entrada do worker
  api/router.ts       API /v1
  mcp/server.ts       servidor MCP
  a2a/                o WDW como agente A2A
  rpc.ts              WdwRPC
  agents/
    project.ts        agente do projeto
    specialists.ts    subagentes
    orchestrator.ts   orquestrador
    tools.ts          ferramentas de computador
    alias.ts          ferramentas do agente expostas no MCP
    memoria.ts        memória em arquivos
    claude-code-tool.ts   agente de código em segundo plano
    tnt.ts            fábrica de agentes
    web.ts            busca e pesquisa
  workflows/development.ts   integração dos runs
  sandbox/class.ts    computador do projeto
  lib/
    git.ts, git-remotes.ts   repositórios, branches e pastas de trabalho
    sandbox.ts, sandbox-env.ts   execução de comandos e credenciais por comando
    workspace.ts      pasta do projeto no R2
    deploys.ts        builds e versão no ar
    auth.ts           entrada e sessão
    claude-code.ts    trabalho do agente de código
    clef.ts           decisão fechada
  models.ts           catálogo de modelos
  landing.ts          página inicial
sandbox/              arquivos da imagem (as skills da imagem não fazem parte desta cópia)
Dockerfile            imagem do computador do projeto
docs/                 arquitetura, decisões e imagens
test/                 testes
```

## Testes

Os testes cobrem o protocolo e o atendimento A2A, as ferramentas do agente no MCP, a entrada, o agente de código em segundo plano, os repositórios e os scripts de git, o histórico da conversa, os identificadores, a memória em arquivos, o catálogo de modelos e a reserva de provedor.

## Sobre esta cópia pública

- **Estado do código:** o da cópia de referência de 08/12/2026.
- **O que muda em relação à referência:** 6 arquivos, em que endereços e identificadores de implantação foram trocados por exemplos, e a pasta de planos internos, que não vem.
- **Uso:** público para leitura; todos os direitos reservados. Veja [LICENSE](LICENSE).

## Autoria

Criado e mantido por **Gustavo Mendes e Silva** (IREAJE). Contato: doctor@drgustavomendes.com.

<p align="center"><sub>WDW · onde a plataforma é construída</sub></p>
