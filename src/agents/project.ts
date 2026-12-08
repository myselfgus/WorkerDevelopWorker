import { Think, type ChatResponseResult, type PrepareStepContext, type StepConfig, type StepContext, type ThinkSession, type ToolCallResultContext, type TurnConfig, type TurnContext } from "@cloudflare/think";
import type { AgentToolLifecycleResult, AgentToolRunInfo } from "agents";
import type { ContextConfig } from "agents/context";
import { createCompactFunction } from "agents/sessions";
import { anthropic } from "@ai-sdk/anthropic";
import { generateText, tool, type ToolSet } from "ai";
import { z } from "zod";
import type { Env } from "../types";
import {
  ADVISOR_MODEL,
  COMPACTION_MODEL,
  DEFAULT_PROJECT_MODEL,
  hasAdvisor,
  isAnthropic,
  isKnownModel,
  MODELS,
  PROJECT_THINKING,
  resolveModel,
  ROLE_DEFAULT_MODELS,
  SPECIALIST_ROLES,
  type SpecialistRole,
} from "../models";
import { agentBranch, agentDir, MAIN, runBranch, runDir } from "../lib/git";
import { blocoDeArquivo, MemoriaArquivos, memoriaSchemaPlano, paraComando, type ComandoMemoria } from "./memoria";
import { CLAUDE_CODE_MODELOS, CLAUDE_CODE_PADRAO, type ResultadoClaudeCode } from "../lib/claude-code";
import { estadoClaudeCode, iniciarClaudeCode, novoJobId, type EstadoClaudeCode } from "./claude-code-tool";
import { traceAgent, traceModel, traceTool } from "../lib/tracing";
import { semAdvisor } from "./historico";
import { configDoPasso } from "./passos";
import { escolherComClef } from "../lib/clef";
import { esquemaDaEntrada, lerEntrada, ultimoValor, type FerramentaAlias } from "./alias";
import { computerTools, ProjectComputer, type WorkContext } from "./tools";
import { SPECIALIST_CLASSES, type SpecialistInput } from "./specialists";
import { TNT_RULE, tntTools } from "./tnt";

type ProjectAgentState = {
  projectId: string | null;
  slug: string | null;
  workerName: string | null;
  activeRunId: string | null;
  /**
   * Run a que a conversa atual pertence (null: sem run). Quando o run ativo muda de fora ou o modelo muda,
   * a conversa recomeça. Ausente: conversa de antes desta versão ou modelo trocado, que recomeça no próximo pedido.
   */
  conversationRunId?: string | null;
  updatedAt: string;
};

/** Andamento do turno mais recente (o que `inspect` mostra). */
type Andamento = {
  inicio: string;
  fim?: string;
  modelo: string;
  passos: number;
  ferramentas: { em: string; nome: string; ok: boolean; ms: number }[];
  uso: { entrada: number; cacheLido: number; saida: number };
};

/** Job do Claude Code acompanhado por este agente (do próprio agente ou disparado pelo MCP). */
type JobClaudeCode = {
  jobId: string;
  runId: string;
  modelo: string;
  origem: "agente" | "mcp";
  por: string;
  iniciadoEm: string;
  terminadoEm?: string;
  resultado?: EstadoClaudeCode;
  commit?: unknown;
  /** O resultado já chegou ao modelo (pela ferramenta ou por mensagem nova na conversa). */
  entregue?: boolean;
  /** Até quando a ferramenta claude_code está esperando o resultado dentro do turno (aí ela entrega, não a mensagem nova). */
  ferramentaEsperaAte?: string;
};

/** Ferramentas do agente que só leem (pelo MCP funcionam mesmo com um turno do agente rodando). */
const FERRAMENTAS_DE_LEITURA = new Set(["read_file", "list_files", "grep", "git_status", "git_diff", "recall", "tnt_find_agent", "delegacao_andamento"]);

/** Ferramentas do turno que trocam o run ou publicam: esperam as ferramentas que estiverem rodando pelo MCP. */
const TROCAM_O_RUN = new Set(["start_run", "use_run", "merge_run"]);

/** Ferramentas que alteram a pasta do run: ficam travadas enquanto um Claude Code roda nele. */
const FERRAMENTAS_QUE_ALTERAM = new Set(["bash", "write_file", "edit_file", "commit"]);

/** Quanto a ferramenta claude_code espera dentro do turno; depois o job segue e o resultado chega por mensagem nova. */
const ESPERA_NO_TURNO_MS = 8 * 60_000;
/** Intervalo entre leituras do estado do Claude Code. */
const INTERVALO_CLAUDE_CODE_S = 60;
/** Por quanto tempo um job que não termina continua sendo acompanhado. */
const ACOMPANHAR_POR_MS = 24 * 3_600_000;
/** Tamanho máximo de projeto.md e estado.md no prompt (cerca de 1.500 tokens). */
const MAX_BLOCO = 6_000;
/** Arquivos que só mudam por set_context (são os blocos do prompt). */
const ARQUIVOS_DE_BLOCO = ["/memories/projeto.md", "/memories/estado.md"];
/** Quantos andamentos de turno ficam guardados. */
const ANDAMENTOS_GUARDADOS = 50;

const andamentoChave = (requestId: string) => `andamento:${requestId}`;
const respostaChave = (requestId: string) => `resposta:${requestId}`;
/** Corte da compactação: abaixo dos 100 mil tokens em que o Haiku 5.5 passa a custar 5 vezes mais. */
const COMPACTAR_ACIMA = 80_000;

type ProjectAgentConfig = {
  model?: string;
  roleModels?: Partial<Record<SpecialistRole, string>>;
};

const CONTROL_TOOLS = ["start_run", "use_run", "merge_run", "remember", "recall"] as const;

/**
 * Agente de cada projeto (instância = slug). Conversa com o usuário pelo WebSocket do Think,
 * decide com o modelo escolhido para o projeto e trabalha no computador do projeto (SandboxV1),
 * sempre no worktree do run ativo (branch run/<id>). Integrar em main pede aprovação.
 */
export class WorkerProjectAgent extends Think<Env, ProjectAgentState> {
  initialState: ProjectAgentState = {
    projectId: null,
    slug: null,
    workerName: null,
    activeRunId: null,
    updatedAt: new Date().toISOString(),
  };

  /** No máximo 10 passos por mensagem; o prompt avisa o agente do limite. */
  maxSteps = 10;
  // truncationStep fica no padrão do Think (8): saídas antigas de ferramenta acima de 500 caracteres são cortadas.
  workspaceBash = false;
  private toolNames: string[] = [];
  /** Andamento do turno em curso (os turnos do Think rodam um de cada vez). */
  private andamento: { requestId: string; dados: Andamento } | null = null;
  /** Jobs do Claude Code sendo finalizados agora (evita commit duplo entre leituras simultâneas). */
  private finalizando = new Set<string>();
  /** Runs com um Claude Code sendo iniciado agora (a checagem de "um job por run" e a reserva acontecem juntas). */
  private iniciandoNoRun = new Set<string>();
  /** Ferramentas que alteram algo rodando agora pelo MCP: o turno do agente não altera nada enquanto houver alguma. */
  private aliasEmCurso = 0;

  // ── Identidade e memória (usados pela API /v1 e pelo RPC) ──────────────────

  async bootstrap(project: { id: string; slug: string; workerName?: string | null }) {
    this.setState({
      projectId: project.id,
      slug: project.slug,
      workerName: project.workerName ?? null,
      activeRunId: this.state.activeRunId,
      updatedAt: new Date().toISOString(),
    });
    return this.state;
  }

  async beginRun(runId: string, intent: string) {
    if (!this.state.projectId || !this.state.slug) throw new Error("Project agent is not initialized");
    this.setState({ ...this.state, activeRunId: runId, updatedAt: new Date().toISOString() });
    const profile = await this.env.MEMORY.getProfile(this.state.slug);
    await profile.remember({ content: `Development run ${runId} started. Intent: ${intent}`, sessionId: runId });
    return this.state;
  }

  async remember(content: string, sessionId?: string) {
    if (!this.state.slug) throw new Error("Project agent is not initialized");
    const profile = await this.env.MEMORY.getProfile(this.state.slug);
    return profile.remember({ content, sessionId: sessionId ?? this.state.activeRunId ?? undefined });
  }

  async recall(query: string) {
    if (!this.state.slug) throw new Error("Project agent is not initialized");
    const profile = await this.env.MEMORY.getProfile(this.state.slug);
    return profile.recall(query, { thinkingLevel: "high", responseLength: "long" });
  }

  async status() {
    return { ...this.state, models: this.models() };
  }

  // ── Memória e conversa ─────────────────────────────────────────────────────

  /** Arquivos de memória do projeto: projects/<slug>/memoria/ no R2 wdw-workspaces (a pasta que o container monta). */
  private memoria(): MemoriaArquivos | null {
    return this.state.slug ? new MemoriaArquivos(this.env.WORKSPACES, this.state.slug) : null;
  }

  /** Resumo da conversa pelo Haiku quando passa de COMPACTAR_ACIMA tokens; os 20 mil mais recentes ficam inteiros. */
  configureSession(session: ThinkSession) {
    return session
      .onCompaction(
        createCompactFunction({
          summarize: async (prompt) => {
            const { text } = await generateText({ model: (await resolveModel(this.env, COMPACTION_MODEL)) as never, prompt });
            return text;
          },
          keepRecentTokens: 20_000,
        }),
      )
      .compactAfter(COMPACTAR_ACIMA);
  }

  /** Prompt: instruções + memória curta do projeto (projeto.md e estado.md), que o agente atualiza com set_context. */
  configureContext(): ContextConfig[] {
    const arquivo = (nome: string) => ({
      // O arquivo pode crescer por fora (Claude Code, edição direta): no prompt vai no máximo MAX_BLOCO caracteres.
      get: async () => {
        const texto = (await this.memoria()?.ler(nome)) ?? null;
        return texto && texto.length > MAX_BLOCO ? `${texto.slice(0, MAX_BLOCO)}\n[... cortado: o arquivo tem ${texto.length} caracteres; resuma com set_context]` : texto;
      },
      set: async (texto: string) => {
        const memoria = this.memoria();
        if (!memoria) throw new Error("Agente do projeto sem projeto associado");
        await blocoDeArquivo(memoria, nome).set(texto);
      },
    });
    return [
      { label: "instrucoes", provider: { get: async () => this.getSystemPrompt() } },
      // Run ativo e consultor: relido a cada turno; quando muda, o valor novo vai junto da mensagem até o prompt ser refeito.
      { label: "agora", whenChanged: "remind", provider: { get: async () => this.agora() } },
      { label: "projeto", description: "o que é este Worker, decisões e regras do Dr. Gustavo (arquivo /memories/projeto.md)", maxTokens: 1500, provider: arquivo("projeto.md") },
      { label: "estado", description: "o que está feito, o que falta e o run em andamento (arquivo /memories/estado.md)", maxTokens: 1500, provider: arquivo("estado.md") },
    ];
  }

  /**
   * Uma conversa por run. Chamado só fora de um turno (no começo de ask e submit): se o run ativo mudou
   * desde a última conversa, apaga a conversa e refaz o prompt (o que importa está em projeto.md, estado.md
   * e /memories/runs/). Com um turno rodando ou na fila, não mexe.
   */
  private async garantirConversaDoRun() {
    const atual = this.state.activeRunId ?? null;
    if (this.state.conversationRunId !== undefined && this.state.conversationRunId === atual) return;
    const emCurso = await this.listSubmissions({ status: ["pending", "running"] }).catch(() => []);
    if (emCurso.length) return;
    // Nenhum turno rodando (ask, WebSocket, continuação): limpar a conversa cancela turnos em curso.
    // Uma aprovação sem resposta (merge_run) não segura a conversa: ela é do run anterior.
    if (await this.turnoOcupado()) return;
    await this.clearMessages();
    await this.context.refreshSystemPrompt();
    this.setState({ ...this.state, conversationRunId: atual, updatedAt: new Date().toISOString() });
  }

  /**
   * Há turno rodando ou na fila? É o começo de waitUntilStable sem a espera por interação do cliente
   * (que só o WebSocket responde). Lê a fila do Think; se a forma interna mudar, usa waitUntilStable inteiro.
   */
  private async turnoOcupado(): Promise<boolean> {
    const interno = this as unknown as {
      _submitConcurrency?: { waitForIdle?: (depois: () => Promise<void>) => Promise<void> };
      _turnQueue?: { waitForIdle?: () => Promise<void> };
    };
    const fila = interno._turnQueue;
    const envio = interno._submitConcurrency;
    if (typeof fila?.waitForIdle !== "function" || typeof envio?.waitForIdle !== "function") return !(await this.waitUntilStable({ timeout: 0 }));
    const ocioso = await Promise.race([
      envio.waitForIdle(() => fila.waitForIdle!()).then(() => true),
      new Promise<boolean>((resolve) => setTimeout(() => resolve(false), 0)),
    ]);
    return !ocioso;
  }

  // ── Modelos ────────────────────────────────────────────────────────────────

  models() {
    const config = this.getConfig<ProjectAgentConfig>() ?? {};
    // Modelo gravado que saiu do catálogo volta ao padrão.
    const known = (id: string | undefined) => (id && isKnownModel(id) ? id : undefined);
    return {
      model: known(config.model) ?? DEFAULT_PROJECT_MODEL,
      roles: Object.fromEntries(SPECIALIST_ROLES.map((role) => [role, known(config.roleModels?.[role]) ?? ROLE_DEFAULT_MODELS[role]])) as Record<SpecialistRole, string>,
      available: MODELS,
    };
  }

  async setModel(model: string) {
    if (!isKnownModel(model)) throw new Error(`Modelo desconhecido: ${model}`);
    const anterior = this.models().model;
    this.configure<ProjectAgentConfig>({ ...(this.getConfig<ProjectAgentConfig>() ?? {}), model });
    // Outro modelo começa conversa nova no próximo pedido (histórico de um provedor, com consultor e
    // raciocínio próprios, não serve para outro). O que importa está nos arquivos de memória.
    if (anterior !== model) this.setState({ ...this.state, conversationRunId: undefined, updatedAt: new Date().toISOString() });
    return this.models();
  }

  async setRoleModel(role: SpecialistRole, model: string) {
    if (!SPECIALIST_ROLES.includes(role)) throw new Error(`Papel desconhecido: ${role}`);
    if (!isKnownModel(model)) throw new Error(`Modelo desconhecido: ${model}`);
    const config = this.getConfig<ProjectAgentConfig>() ?? {};
    this.configure<ProjectAgentConfig>({ ...config, roleModels: { ...(config.roleModels ?? {}), [role]: model } });
    return this.models();
  }

  getModel() {
    // Valor de partida; o modelo do projeto é resolvido em beforeTurn (precisa das chaves do Secrets Store).
    return "@cf/moonshotai/kimi-k2.7-code";
  }

  /** No último passo do turno, sem ferramentas: o agente fecha com a resposta em texto. */
  beforeStep(ctx: PrepareStepContext): StepConfig | void {
    return configDoPasso(ctx.stepNumber, this.maxSteps);
  }

  async beforeTurn(ctx: TurnContext): Promise<TurnConfig> {
    const { model } = this.models();
    const requestId = ctx.requestId ?? crypto.randomUUID();
    this.andamento = { requestId, dados: { inicio: new Date().toISOString(), modelo: model, passos: 0, ferramentas: [], uso: { entrada: 0, cacheLido: 0, saida: 0 } } };
    await this.guardarAndamento(true);
    // Sem consultor neste modelo: tira do histórico as chamadas ao advisor (a Anthropic recusa o histórico com
    // resultados do advisor quando a ferramenta não vem na requisição, e os outros provedores não as entendem).
    const semConsultor = hasAdvisor(model) ? null : semAdvisor(ctx.messages);
    return {
      model: await resolveModel(this.env, model, PROJECT_THINKING),
      // set_context é do Think (blocos projeto e estado); as outras ferramentas embutidas do Think ficam de fora.
      activeTools: [...this.toolNames, "set_context"],
      ...(semConsultor ? { messages: semConsultor } : {}),
      // Claude: cache de prompt na requisição inteira (o prefixo estável é lido do cache a 1/10 do preço).
      ...(isAnthropic(model) ? { providerOptions: { anthropic: { cacheControl: { type: "ephemeral" } } } } : {}),
    };
  }

  async afterToolCall(ctx: ToolCallResultContext) {
    if (!this.andamento) return;
    const { dados } = this.andamento;
    dados.ferramentas = [...dados.ferramentas, { em: new Date().toISOString(), nome: String(ctx.toolName), ok: ctx.success, ms: ctx.toolExecutionMs }].slice(-60);
    await this.guardarAndamento();
  }

  async onStepFinish(ctx: StepContext) {
    if (!this.andamento) return;
    const { dados } = this.andamento;
    // No AI SDK 7, inputTokens já inclui o que veio do cache; cacheLido é a parte de inputTokens lida do cache.
    const u = (ctx.usage ?? {}) as { inputTokens?: number; outputTokens?: number; cachedInputTokens?: number; inputTokenDetails?: { cacheReadTokens?: number } };
    dados.passos += 1;
    dados.uso.entrada += u.inputTokens ?? 0;
    dados.uso.saida += u.outputTokens ?? 0;
    dados.uso.cacheLido += u.inputTokenDetails?.cacheReadTokens ?? u.cachedInputTokens ?? 0;
    await this.guardarAndamento();
  }

  async onChatResponse(result: ChatResponseResult) {
    const requestId = result.requestId ?? this.andamento?.requestId;
    if (!requestId) return;
    if (this.andamento?.requestId === requestId) {
      this.andamento.dados.fim = new Date().toISOString();
      await this.guardarAndamento();
    }
    // A resposta fica guardada: a conversa pode ser apagada (run novo) antes de alguém ler o pedido.
    const texto = ((result.message?.parts ?? []) as { type: string; text?: string }[])
      .map((part) => (part.type === "text" && typeof part.text === "string" ? part.text : ""))
      .join("");
    await this.ctx.storage.put(respostaChave(requestId), { status: result.status, texto, erro: result.error });
  }

  /** Grava o andamento do turno em curso; no começo do turno, registra o pedido e apaga os mais antigos. */
  private async guardarAndamento(novo = false) {
    if (!this.andamento) return;
    const { requestId, dados } = this.andamento;
    await this.ctx.storage.put(andamentoChave(requestId), dados);
    if (!novo) return;
    const lista = [...((await this.ctx.storage.get<string[]>("andamento:lista")) ?? []).filter((id) => id !== requestId), requestId];
    const sobra = lista.slice(0, Math.max(0, lista.length - ANDAMENTOS_GUARDADOS));
    if (sobra.length) await this.ctx.storage.delete(sobra.flatMap((id) => [andamentoChave(id), respostaChave(id)]));
    await this.ctx.storage.put("andamento:lista", lista.slice(-ANDAMENTOS_GUARDADOS));
  }

  // ── Trabalho no computador do projeto ──────────────────────────────────────

  private work(): WorkContext | null {
    const { slug, activeRunId } = this.state;
    if (!slug || !activeRunId) return null;
    return { slug, dir: runDir(activeRunId), branch: runBranch(activeRunId), base: `artifacts/${MAIN}` };
  }

  /** Bloco AGORA: o run ativo e se há consultor (muda durante a conversa, por isso fica fora das instruções). */
  private agora(): string {
    const { activeRunId } = this.state;
    return [
      activeRunId
        ? `Run ativo: ${activeRunId} (branch ${runBranch(activeRunId)}, pasta ${runDir(activeRunId)}).`
        : `Não há run ativo.`,
      hasAdvisor(this.models().model)
        ? `Consultor: a ferramenta advisor consulta o Claude Opus 5.5 com a conversa inteira. Use antes de decisões difíceis (arquitetura, mudança grande, erro que não cede) e antes de dizer que terminou um trabalho grande.`
        : `Sem consultor com o modelo atual.`,
    ].join("\n");
  }

  getSystemPrompt(): string {
    const { slug, workerName } = this.state;
    return [
      `Você é o agente de desenvolvimento do projeto "${slug}" (Worker Cloudflare "${workerName ?? slug}") no WDW.`,
      `Você tem um computador Linux próprio para este projeto, com shell, git, rede, node/npm/bun, python/uv, wrangler e gh.`,
      `O fonte oficial é o branch main do repositório Artifacts do projeto. Um push em main faz build e deploy do Worker.`,
      `Todo trabalho acontece num run: um branch run/<id> com uma pasta própria no computador.`,
      `O bloco AGORA abaixo diz o run ativo; suas ferramentas de arquivo, shell, subagentes e claude_code trabalham na pasta desse run, e cada alteração vira commit no branch dele. Sem run ativo, chame start_run com a intenção (para só ler também); depois dele as ferramentas já apontam para o run novo.`,
      `Para integrar o run em main (o que publica o Worker), use merge_run; isso pede aprovação do usuário. Em pedidos que chegam pelo Gemini Enterprise não há botão de aprovação: o merge_run só publica quando a mensagem do Dr. Gustavo pede ou autoriza a publicação; se ele não pediu, termine dizendo o que está pronto e pergunte se pode publicar.`,
      `Você é quem coordena e dispara o trabalho deste projeto: planeja, divide, entrega a quem faz e confere o que voltou. Subagentes: builder (escreve código), reviewer (revisa o diff), tester (escreve e roda testes), researcher (lê documentação atual com fontes) e optimizer (mede e otimiza). Cada um trabalha em um branch próprio a partir do run; o resultado de builder, tester e optimizer é integrado no run quando terminam. Use-os para dividir trabalho e rode tarefas independentes em paralelo.`,
      `claude_code: entrega uma tarefa de código ao Claude Code, que roda na pasta do run, no computador do projeto, e faz o commit no branch do run quando termina. Use para escrever ou alterar código quando a tarefa tem várias etapas; passe a sessão devolvida (sessao) para continuar a mesma conversa com ele. Se ele passar de 8 minutos, a ferramenta devolve o jobId e o resultado chega depois como mensagem nova nesta conversa. Enquanto um Claude Code roda num run, não altere arquivos desse run.`,
      `Memória do projeto (arquivos em /memories, guardados no R2 do projeto): os blocos PROJETO e ESTADO abaixo são /memories/projeto.md e /memories/estado.md; mantenha os dois curtos e atualizados com set_context (projeto: o que é o Worker, decisões e regras do Dr. Gustavo; estado: o que está feito, o que falta, o run em andamento). Para o resto use a ferramenta memory: ao terminar o trabalho de um run, grave /memories/runs/<id do run>.md com o que foi feito, os arquivos alterados e o que falta; antes de começar algo, veja /memories/runs/ se o histórico importar. Esta conversa recomeça quando outro run fica ativo: o que precisar continuar tem de estar nesses arquivos.`,
      `Leia arquivos por trechos (read_file com offset e limit) e só o que precisa: cada leitura fica na conversa.`,
      `Limite: no máximo ${this.maxSteps} passos por mensagem. Cada chamada de ferramenta é um passo, e cada passo reenvia ao modelo toda a conversa. Planeje antes de agir para caber nesse limite: deixe o trabalho de código, testes e pesquisa com os subagentes (cada um tem os próprios passos), leia só o que precisa e não repita leituras. Guarde o último passo para responder em texto com o que foi feito, o que falta e o que pedir em seguida. Se o trabalho não couber, pare antes do limite e diga onde parou; o que já foi feito fica no branch do run.`,
      `Antes de afirmar algo sobre o código, leia o código. Rode build e testes antes de dizer que terminou. Responda em português, de forma direta.`,
      `Use recall para buscar decisões anteriores registradas no Agent Memory do projeto e remember para registrar decisões novas.`,
      TNT_RULE,
    ].filter(Boolean).join("\n");
  }

  getTools(): ToolSet {
    const tools = this.montarFerramentas(false);
    this.toolNames = Object.keys(tools);
    return tools;
  }

  /**
   * Ferramentas do agente (sem mexer em toolNames, que é do turno: o MCP também monta a lista). No turno
   * (peloAlias false), as que alteram algo também esperam as ferramentas que estiverem rodando pelo MCP.
   */
  private montarFerramentas(peloAlias: boolean): ToolSet {
    const control = this.controlTools();
    // As ferramentas resolvem o run ativo quando rodam: depois de start_run ou use_run, no mesmo turno, já trabalham no run novo.
    const computer = this.state.slug ? computerTools(new ProjectComputer(this.env, () => this.work())) : {};
    const delegation = this.state.slug ? this.delegationTools() : {};
    const worker = this.state.workerName ?? this.state.slug;
    const tnt = worker ? tntTools(this.env, worker) : {};
    const tools: ToolSet = { ...computer, ...delegation, ...tnt, ...control, ...this.memoryTools(), ...(this.state.slug ? this.claudeCodeTools() : {}) };
    for (const nome of Object.keys(tools)) {
      const alteraPasta = FERRAMENTAS_QUE_ALTERAM.has(nome) || nome.startsWith("delegate_");
      if (alteraPasta || (!peloAlias && TROCAM_O_RUN.has(nome))) tools[nome] = this.travadaDuranteClaudeCode(tools[nome], { claudeCode: alteraPasta, mcp: !peloAlias });
    }
    return tools;
  }

  /** Mensagem de bloqueio quando um Claude Code está rodando no run ativo; null quando a pasta está livre. */
  private async claudeCodeNoRunAtivo(): Promise<string | null> {
    const runId = this.state.activeRunId;
    if (!runId) return null;
    const jobId = await this.ctx.storage.get<string>(`cc:run:${runId}`);
    if (!jobId) return null;
    const job = await this.verificarClaudeCode(jobId);
    if (!job || job.terminadoEm) return null;
    return `Claude Code ${jobId} está rodando neste run e alterando a pasta dele. Espere terminar (claude_code_andamento) antes de alterar arquivos, fazer commit ou delegar.`;
  }

  /**
   * Mesma ferramenta, recusada enquanto um Claude Code roda no run ativo e, no turno do agente, enquanto uma
   * ferramenta que altera algo roda pelo MCP (comandos com saída contínua continuam assim).
   */
  private travadaDuranteClaudeCode(original: ToolSet[string], o: { claudeCode?: boolean; mcp?: boolean } = { claudeCode: true }): ToolSet[string] {
    const execute = original.execute as ((input: unknown, options: unknown) => unknown) | undefined;
    if (!execute) return original;
    const ocupado = async () => {
      if (o.mcp && this.aliasEmCurso > 0) return "Uma ferramenta do agente está rodando agora pelo MCP (o Claude no chat atuando como o agente). Espere ela terminar e tente de novo.";
      return o.claudeCode === false ? null : this.claudeCodeNoRunAtivo();
    };
    const gerador = Object.prototype.toString.call(execute) === "[object AsyncGeneratorFunction]";
    const travado = gerador
      ? async function* (input: unknown, options: unknown) {
          const motivo = await ocupado();
          if (motivo) {
            yield { error: motivo };
            return;
          }
          yield* execute(input, options) as AsyncIterable<unknown>;
        }
      : async (input: unknown, options: unknown) => {
          const motivo = await ocupado();
          return motivo ? { error: motivo } : execute(input, options);
        };
    return { ...original, execute: travado } as ToolSet[string];
  }

  /** memory: memory_20250818 da Anthropic quando o modelo é Claude; as mesmas operações como ferramenta comum nos outros. Consultor no Sonnet e no Haiku. */
  private memoryTools(nativo = true): ToolSet {
    const memoria = this.memoria();
    if (!memoria) return {};
    const { model } = this.models();
    const executar = async (comando: ComandoMemoria) => {
      // projeto.md e estado.md são os blocos do prompt: mudam só por set_context (o Think guarda o valor deles).
      const caminhos = "path" in comando ? [comando.path] : [comando.old_path, comando.new_path];
      if (comando.command !== "view" && caminhos.some((c) => ARQUIVOS_DE_BLOCO.includes(c.replace(/\/+$/, "")))) {
        return "Erro: /memories/projeto.md e /memories/estado.md mudam só por set_context (blocos projeto e estado).";
      }
      return memoria.executar(comando);
    };
    const tools: ToolSet = isAnthropic(model) && nativo
      ? { memory: anthropic.tools.memory_20250818({ execute: executar }) }
      : {
          memory: tool({
            description: "Memória do projeto em arquivos sob /memories (view, create, str_replace, insert, delete, rename). Comece com view /memories.",
            inputSchema: memoriaSchemaPlano,
            execute: async (entrada) => {
              const comando = paraComando(entrada);
              return typeof comando === "string" ? comando : executar(comando);
            },
          }),
        };
    if (nativo && hasAdvisor(model)) tools.advisor = anthropic.tools.advisor_20260301({ model: ADVISOR_MODEL, maxTokens: 2048, caching: { type: "ephemeral", ttl: "5m" } });
    return tools;
  }

  /** Claude Code na pasta do run ativo: inicia, espera até 8 min e, se passar disso, avisa por mensagem nova quando terminar. */
  private claudeCodeTools(): ToolSet {
    return {
      claude_code: tool({
        description:
          "Entrega uma tarefa de código ao Claude Code (claude -p) na pasta do run ativo, no computador do projeto. Ele lê, altera e testa o código sozinho; quando termina, as alterações vão em commit para o branch do run. Devolve a resposta dele, a sessão (para continuar depois com sessao), o custo e os tokens. Se passar de 8 minutos, devolve o jobId e o resultado chega depois como mensagem nova nesta conversa.",
        inputSchema: z.object({
          tarefa: z.string().min(10).describe("Tarefa completa e autossuficiente para o Claude Code."),
          modelo: z.enum(CLAUDE_CODE_MODELOS).optional().describe(`Modelo do Claude Code (padrão ${CLAUDE_CODE_PADRAO}).`),
          sessao: z.string().optional().describe("Sessão devolvida por uma chamada anterior, para continuar a mesma conversa."),
        }),
        execute: async ({ tarefa, modelo, sessao }, { abortSignal }) => {
          const runId = this.state.activeRunId;
          if (!runId) return { error: "Sem run ativo: chame start_run antes do claude_code." };
          const fim = Date.now() + ESPERA_NO_TURNO_MS;
          const job = await this.iniciarClaudeCode({ prompt: tarefa, runId, modelo, sessao, origem: "agente", por: "agente do projeto", ferramentaEsperaAte: new Date(fim + 60_000).toISOString() });
          for (;;) {
            await new Promise((resolve) => setTimeout(resolve, 15_000));
            const atual = await this.verificarClaudeCode(job.jobId);
            if (atual?.terminadoEm) {
              await this.marcarEntregue(job.jobId);
              return atual;
            }
            if (abortSignal?.aborted || Date.now() > fim) {
              await this.pararDeEsperar(job.jobId);
              return { ...atual, aviso: "Continua rodando no computador do projeto; quando terminar, o resultado chega como mensagem nova nesta conversa (ou veja com claude_code_andamento)." };
            }
          }
        },
      }),
      claude_code_andamento: tool({
        description: "Estado de um job do Claude Code (jobId devolvido por claude_code). Quando terminou, já fez o commit no branch do run.",
        inputSchema: z.object({ jobId: z.string().regex(/^cc-[a-z0-9]{10}$/) }),
        execute: async ({ jobId }) => {
          const atual = await this.verificarClaudeCode(jobId);
          if (!atual) return { error: "Job do Claude Code não encontrado neste projeto." };
          if (atual.terminadoEm) await this.marcarEntregue(jobId);
          return atual;
        },
      }),
    };
  }

  // ── Ferramentas do agente pelo MCP (o Claude no chat atuando como o agente do projeto) ─────────────

  /**
   * As ferramentas do agente como o MCP as usa. Mesmo código e mesmas regras das ferramentas do turno, com três
   * diferenças: delegate_* e claude_code devolvem o id na hora (o MCP não espera minutos), set_context grava o
   * arquivo do bloco, e não há consultor (quem chama já é o Opus).
   */
  private ferramentasDoAlias(por: string): ToolSet {
    if (!this.state.slug) return {};
    const tools: ToolSet = { ...this.montarFerramentas(true), ...this.memoryTools(false) };
    delete tools.advisor;
    for (const role of SPECIALIST_ROLES) {
      tools[`delegate_${role}`] = this.travadaDuranteClaudeCode(
        tool({
          description: `Inicia um subagente ${role} no run ativo e devolve o taskId na hora; acompanhe com delegacao_andamento. O resultado de builder, tester e optimizer é integrado no run quando terminam.`,
          inputSchema: z.object({ task: z.string().min(5).describe("Tarefa completa e autossuficiente para o subagente.") }),
          execute: async ({ task }) => this.delegate(role, task),
        }),
      );
    }
    tools.delegacao_andamento = tool({
      description: "Estado e resultado de um subagente iniciado por delegate_*.",
      inputSchema: z.object({ taskId: z.string().min(1) }),
      execute: async ({ taskId }) => this.getTask(taskId),
    });
    tools.claude_code = tool({
      description:
        "Inicia o Claude Code (claude -p) na pasta do run ativo e devolve o jobId na hora; acompanhe com claude_code_andamento, que mostra a resposta, a sessão, o custo e os tokens quando termina. O commit no branch do run é feito pelo agente.",
      inputSchema: z.object({
        tarefa: z.string().min(10).describe("Tarefa completa e autossuficiente para o Claude Code."),
        modelo: z.enum(CLAUDE_CODE_MODELOS).optional().describe(`Modelo do Claude Code (padrão ${CLAUDE_CODE_PADRAO}).`),
        sessao: z.string().optional().describe("Sessão devolvida por uma chamada anterior, para continuar a mesma conversa."),
      }),
      execute: async ({ tarefa, modelo, sessao }) => this.iniciarClaudeCode({ prompt: tarefa, modelo, sessao, origem: "mcp", por }),
    });
    tools.claude_code_andamento = tool({
      description: "Estado de um job do Claude Code (jobId devolvido por claude_code): rodando, ou a resposta, a sessão, o custo, os tokens e o commit no branch do run quando terminou.",
      inputSchema: z.object({ jobId: z.string().regex(/^cc-[a-z0-9]{10}$/) }),
      // Só lê: um job do próprio agente continua sendo entregue a ele como mensagem nova.
      execute: async ({ jobId }) => (await this.verificarClaudeCode(jobId)) ?? { error: "Job do Claude Code não encontrado neste projeto." },
    });
    tools.set_context = tool({
      description: "Reescreve (replace) ou acrescenta (append) o bloco projeto (/memories/projeto.md) ou estado (/memories/estado.md), até 1.500 tokens cada. São os blocos que o agente recebe no prompt.",
      inputSchema: z.object({
        label: z.enum(["projeto", "estado"]),
        content: z.string(),
        action: z.enum(["replace", "append"]).optional(),
      }),
      // Pelo mesmo caminho do set_context do agente: grava o arquivo, confere o limite e mantém o valor do bloco em dia.
      execute: async ({ label, content, action }) => {
        // append parte do arquivo como está agora (ele pode ter mudado por fora, pelo Claude Code ou pela memory).
        const atual = action === "append" ? ((await this.memoria()?.ler(`${label}.md`)) ?? "").replace(/\s+$/, "") : "";
        const bloco = await this.context.setBlock(label, atual ? `${atual}\n${content}` : content);
        await this.context.refreshSystemPrompt().catch(() => null);
        return { ok: true, label, tokens: bloco.tokens, maxTokens: bloco.maxTokens };
      },
    });
    tools.start_run = tool({
      description: "Cria um run (branch run/<id> a partir de main, pasta própria no computador do projeto) e o torna o run ativo do agente.",
      inputSchema: z.object({ intent: z.string().min(3).describe("O que vai ser feito neste run.") }),
      execute: async ({ intent }) => {
        // Igual a createDevelopmentRun: a conversa do agente recomeça no próximo pedido, no run novo.
        const run = await this.createRunViaApi(intent, por);
        await this.context.refreshSystemPrompt().catch(() => null);
        return { runId: run.id, branch: runBranch(run.id) };
      },
    });
    tools.use_run = tool({
      description: "Torna ativo um run existente deste projeto.",
      inputSchema: z.object({ runId: z.string().min(1) }),
      execute: async ({ runId }) => {
        const row = await this.env.CONTROL.prepare("SELECT id,status,project_id FROM runs WHERE id=?1").bind(runId).first<{ id: string; status: string; project_id: string }>();
        if (!row || row.project_id !== this.state.projectId) return { error: "Run não encontrado neste projeto" };
        this.setState({ ...this.state, activeRunId: runId, updatedAt: new Date().toISOString() });
        await this.context.refreshSystemPrompt().catch(() => null);
        return { runId, status: row.status };
      },
    });
    const merge = tools.merge_run as { execute?: (input: unknown, options: unknown) => unknown } | undefined;
    if (merge?.execute) {
      const executarMerge = merge.execute;
      tools.merge_run = tool({
        description:
          "Integra o run ativo em main AGORA, sem pedir aprovação a ninguém: o push em main faz build e deploy do Worker (publica). Só chame com o sim do Dr. Gustavo nesta conversa, e passe confirmar: true.",
        inputSchema: z.object({
          summary: z.string().min(3).describe("Resumo do que vai para main."),
          confirmar: z.literal(true).describe("true: o Dr. Gustavo pediu para publicar."),
        }),
        execute: async ({ summary }, options) => executarMerge({ summary }, options),
      });
    }
    return tools;
  }

  /** Lista das ferramentas do agente para o MCP (nome, descrição e JSON Schema da entrada). */
  async ferramentasAlias(): Promise<FerramentaAlias[]> {
    return Object.entries(this.ferramentasDoAlias("mcp")).map(([nome, t]) => ({
      nome,
      descricao: String((t as { description?: string }).description ?? ""),
      parametros: esquemaDaEntrada((t as { inputSchema?: unknown }).inputSchema),
    }));
  }

  /** Executa uma ferramenta do agente para quem está no MCP. Erros voltam como { error }, como no turno. */
  async executarFerramentaAlias(nome: string, entrada: unknown, por: string) {
    const ferramenta = this.ferramentasDoAlias(por)[nome] as { inputSchema?: unknown; execute?: (input: unknown, options: unknown) => unknown } | undefined;
    if (!ferramenta?.execute) return { error: `Ferramenta desconhecida: ${nome}` };
    const lida = lerEntrada(ferramenta.inputSchema, entrada);
    if (!lida.ok) return { error: `Entrada inválida para ${nome}: ${lida.erro}` };
    // Com um turno do agente rodando, só leitura: duas mãos no mesmo run (ou trocando o run no meio do turno) se atropelam.
    const comando = (lida.valor as { command?: string } | null)?.command;
    const soLeitura = FERRAMENTAS_DE_LEITURA.has(nome) || (nome === "memory" && comando === "view");
    if (!soLeitura && (await this.turnoOcupado())) {
      return { error: `O agente do projeto está no meio de um turno. Espere terminar (andamento) para usar ${nome}; as ferramentas de leitura funcionam.` };
    }
    const runId = this.state.activeRunId;
    if (!soLeitura) this.aliasEmCurso += 1;
    try {
      return await traceAgent("WorkerProjectAgent", this.state.slug ?? "sem-projeto", runId, `mcp:${nome}`, () =>
        traceTool(nome, async () => {
          try {
            return await ultimoValor(ferramenta.execute!(lida.valor, { toolCallId: `mcp-${crypto.randomUUID()}`, messages: [] }));
          } catch (error) {
            return { error: error instanceof Error ? error.message : String(error) };
          }
        }),
      );
    } finally {
      if (!soLeitura) this.aliasEmCurso -= 1;
    }
  }

  /** Instruções do agente, o bloco AGORA e a memória curta do projeto, para quem assume o agente pelo MCP. */
  async instrucoesAlias() {
    const memoria = this.memoria();
    const [projeto, estado] = await Promise.all([memoria?.ler("projeto.md"), memoria?.ler("estado.md")]);
    return {
      projeto: this.state.slug,
      activeRunId: this.state.activeRunId,
      texto: [
        `# Você está atuando como o agente do projeto "${this.state.slug}" pelo MCP do WDW`,
        `As ferramentas agente_* são as do agente, executadas nele, no run ativo, com as mesmas regras: cada alteração vira commit no branch do run, e enquanto um Claude Code roda no run as ferramentas que alteram arquivos recusam; com um turno do agente rodando, só as de leitura funcionam. Diferenças pelo MCP: agente_delegate_* e agente_claude_code devolvem o id na hora (acompanhe com agente_delegacao_andamento e agente_claude_code_andamento); agente_merge_run publica na hora, sem pedir aprovação (só com o sim do Dr. Gustavo); não há consultor (a linha do consultor no bloco AGORA vale só para o agente); o limite de passos do agente não vale aqui. Ao terminar um trabalho, atualize o bloco estado (agente_set_context) e grave /memories/runs/<id do run>.md com o que foi feito, os arquivos alterados e o que falta (agente_memory): é assim que o agente sabe, depois, o que aconteceu.`,
        ``,
        `## AGORA`,
        this.agora(),
        ``,
        `## Instruções do agente`,
        this.getSystemPrompt(),
        ``,
        `## PROJETO (/memories/projeto.md)`,
        projeto?.trim() || "(vazio)",
        ``,
        `## ESTADO (/memories/estado.md)`,
        estado?.trim() || "(vazio)",
      ].join("\n"),
    };
  }

  // ── Claude Code (usado pela ferramenta claude_code e pela API /v1/projects/:id/claude-code) ─────────

  /**
   * Inicia o Claude Code na pasta de um run deste projeto e passa a acompanhar o job (a cada minuto, por até 24 h):
   * quando termina, faz o commit no branch do run e registra o uso no trace. Um job por run de cada vez.
   */
  async iniciarClaudeCode(o: {
    prompt: string;
    runId?: string | null;
    modelo?: string;
    sessao?: string;
    origem: "agente" | "mcp";
    por: string;
    ferramentaEsperaAte?: string;
  }): Promise<JobClaudeCode> {
    const { slug, projectId } = this.state;
    if (!slug || !projectId) throw new Error("Agente do projeto sem projeto associado");
    const modelo = o.modelo ?? CLAUDE_CODE_PADRAO;
    if (!(CLAUDE_CODE_MODELOS as readonly string[]).includes(modelo)) throw new Error(`Modelo do Claude Code desconhecido: ${modelo}`);
    const runId = o.runId ?? this.state.activeRunId;
    if (!runId) throw new Error("Sem run ativo: crie um run (createDevelopmentRun ou start_run) ou passe runId.");
    if (this.iniciandoNoRun.has(runId)) throw new Error("Já há um Claude Code sendo iniciado neste run.");
    this.iniciandoNoRun.add(runId);
    let reservado: string | null = null;
    try {
      const run = await this.env.CONTROL.prepare("SELECT id,status,project_id FROM runs WHERE id=?1").bind(runId).first<{ id: string; status: string; project_id: string }>();
      if (!run || run.project_id !== projectId) throw new Error("Run não encontrado neste projeto.");
      if (run.status === "cancelled") throw new Error("Run cancelado.");
      const emCurso = await this.ctx.storage.get<string>(`cc:run:${runId}`);
      if (emCurso) {
        const anterior = await this.verificarClaudeCode(emCurso);
        if (anterior && !anterior.terminadoEm) throw new Error(`Já há um Claude Code rodando neste run (${emCurso}). Espere terminar ou acompanhe com o jobId.`);
      }
      // Reserva o run antes de iniciar: quem chegar enquanto o container sobe vê o job como rodando.
      const jobId = novoJobId();
      const job: JobClaudeCode = { jobId, runId, modelo, origem: o.origem, por: o.por, iniciadoEm: new Date().toISOString(), ferramentaEsperaAte: o.ferramentaEsperaAte };
      await this.ctx.storage.put({ [`cc:job:${jobId}`]: job, [`cc:run:${runId}`]: jobId });
      reservado = jobId;
      await traceAgent("ClaudeCode", `${slug}:${runId}`, runId, "claude_code_start", () =>
        iniciarClaudeCode(this.computadorDoRun(runId), { jobId, prompt: o.prompt, modelo, sessao: o.sessao || undefined }),
      );
      reservado = null;
      await this.schedule(INTERVALO_CLAUDE_CODE_S, "acompanharClaudeCode", { jobId });
      return job;
    } catch (error) {
      if (reservado) {
        await this.ctx.storage.delete(`cc:job:${reservado}`);
        if ((await this.ctx.storage.get<string>(`cc:run:${runId}`)) === reservado) await this.ctx.storage.delete(`cc:run:${runId}`);
      }
      throw error;
    } finally {
      this.iniciandoNoRun.delete(runId);
    }
  }

  /** Lê o estado de um job; na primeira leitura em que ele aparece terminado, faz o commit e registra o uso. */
  async verificarClaudeCode(jobId: string): Promise<JobClaudeCode | null> {
    const job = await this.ctx.storage.get<JobClaudeCode>(`cc:job:${jobId}`);
    if (!job || job.terminadoEm) return job ?? null;
    const computer = this.computadorDoRun(job.runId);
    const resultado = await estadoClaudeCode(computer, jobId);
    if (resultado.status === "rodando" || this.finalizando.has(jobId)) return { ...job, resultado };
    // Outra leitura pode ter finalizado enquanto esta esperava o container.
    const releitura = await this.ctx.storage.get<JobClaudeCode>(`cc:job:${jobId}`);
    if (releitura?.terminadoEm || this.finalizando.has(jobId)) return releitura ?? null;
    this.finalizando.add(jobId);
    try {
      const commit =
        resultado.status === "concluido"
          ? await computer.commit(`claude-code ${jobId}`).catch((e: unknown) => ({ erro: e instanceof Error ? e.message : String(e) }))
          : null;
      const atual = (await this.ctx.storage.get<JobClaudeCode>(`cc:job:${jobId}`)) ?? job;
      const fim: JobClaudeCode = { ...atual, resultado, commit, terminadoEm: new Date().toISOString() };
      await this.ctx.storage.put(`cc:job:${jobId}`, fim);
      if ((await this.ctx.storage.get<string>(`cc:run:${job.runId}`)) === jobId) await this.ctx.storage.delete(`cc:run:${job.runId}`);
      await traceAgent("ClaudeCode", `${this.state.slug}:${job.runId}`, job.runId, "claude_code", () =>
        traceModel(job.modelo, async () => resultado, (r) => ({ entrada: r.uso?.entrada, saida: r.uso?.saida, cacheLido: r.uso?.cacheLido, custoUsd: r.custoUsd })),
      ).catch(() => null);
      return fim;
    } finally {
      this.finalizando.delete(jobId);
    }
  }

  /** Agendado a cada minuto enquanto o job roda. Job do agente que terminou sem a ferramenta ver: mensagem nova na conversa. */
  async acompanharClaudeCode(payload: { jobId: string }) {
    const job = await this.verificarClaudeCode(payload.jobId);
    if (!job) return;
    if (!job.terminadoEm) {
      if (Date.now() - Date.parse(job.iniciadoEm) < ACOMPANHAR_POR_MS) await this.schedule(INTERVALO_CLAUDE_CODE_S, "acompanharClaudeCode", payload);
      return;
    }
    if (job.origem !== "agente" || job.entregue) return;
    // A ferramenta ainda está esperando dentro do turno: ela entrega. Confere de novo depois do prazo dela.
    if (job.ferramentaEsperaAte && Date.now() < Date.parse(job.ferramentaEsperaAte)) {
      await this.schedule(INTERVALO_CLAUDE_CODE_S, "acompanharClaudeCode", payload);
      return;
    }
    await this.marcarEntregue(job.jobId);
    const r = job.resultado;
    const texto = [
      `[Claude Code ${job.jobId} terminou no run ${job.runId}: ${r?.status}]`,
      r?.resposta ? `Resposta: ${r.resposta.slice(0, 6_000)}` : "",
      r?.erro ? `Erro: ${r.erro.slice(0, 2_000)}` : "",
      r?.sessao ? `Sessão (para continuar): ${r.sessao}` : "",
      `Commit: ${JSON.stringify(job.commit ?? null)}`,
      `Confira o resultado e continue o trabalho.`,
    ].filter(Boolean).join("\n");
    await this.runTurn({ mode: "submit", input: texto });
  }

  /** A ferramenta claude_code devolveu sem o resultado: a entrega passa a ser por mensagem nova. */
  private async pararDeEsperar(jobId: string) {
    const job = await this.ctx.storage.get<JobClaudeCode>(`cc:job:${jobId}`);
    if (job) await this.ctx.storage.put(`cc:job:${jobId}`, { ...job, ferramentaEsperaAte: undefined });
  }

  private async marcarEntregue(jobId: string) {
    const job = await this.ctx.storage.get<JobClaudeCode>(`cc:job:${jobId}`);
    if (job && !job.entregue) await this.ctx.storage.put(`cc:job:${jobId}`, { ...job, entregue: true });
  }

  private computadorDoRun(runId: string) {
    const slug = this.state.slug;
    if (!slug) throw new Error("Agente do projeto sem projeto associado");
    return new ProjectComputer(this.env, { slug, dir: runDir(runId), branch: runBranch(runId), base: `artifacts/${MAIN}` });
  }

  private controlTools(): ToolSet {
    return {
      start_run: tool({
        description: "Começa um run novo (branch run/<id> a partir de main) para a intenção descrita e o torna ativo.",
        inputSchema: z.object({ intent: z.string().min(3).describe("O que vai ser feito neste run.") }),
        execute: async ({ intent }) => {
          const run = await this.createRunViaApi(intent);
          // O run nasceu nesta conversa: ela continua (não recomeça no próximo pedido).
          this.setState({ ...this.state, conversationRunId: run.id });
          await this.context.refreshSystemPrompt().catch(() => null);
          return { runId: run.id, branch: runBranch(run.id), message: "Run criado e ativo. As ferramentas de arquivo, shell, subagentes e claude_code já apontam para ele." };
        },
      }),
      use_run: tool({
        description: "Torna ativo um run existente deste projeto.",
        inputSchema: z.object({ runId: z.string() }),
        execute: async ({ runId }) => {
          const row = await this.env.CONTROL.prepare("SELECT id,status,project_id FROM runs WHERE id=?1").bind(runId).first<{ id: string; status: string; project_id: string }>();
          if (!row || row.project_id !== this.state.projectId) return { error: "Run não encontrado neste projeto" };
          this.setState({ ...this.state, activeRunId: runId, conversationRunId: runId, updatedAt: new Date().toISOString() });
          await this.context.refreshSystemPrompt().catch(() => null);
          return { runId, status: row.status };
        },
      }),
      merge_run: tool({
        description: "Integra o run ativo em main e publica o Worker (push em main → build e deploy). Pede aprovação do usuário.",
        inputSchema: z.object({ summary: z.string().describe("Resumo do que muda, para o usuário aprovar.") }),
        // Pelo Gemini Enterprise (A2A) não há quem clique em aprovar: a autorização é a própria mensagem dele.
        needsApproval: async () => !(await this.turnoDoA2A()),
        execute: async ({ summary }) => {
          const runId = this.state.activeRunId;
          if (!runId) return { error: "Não há run ativo" };
          if ((await this.turnoDoA2A()) && !(await this.publicacaoAutorizada())) {
            return {
              error:
                "Publicar precisa do sim do Dr. Gustavo, e a mensagem dele não pede nem autoriza a publicação. Termine dizendo o que está pronto no run e pergunte se pode publicar; quando ele disser que sim, chame merge_run de novo.",
            };
          }
          const { commitRun } = await import("../lib/workspace");
          const result = await commitRun(this.env, runId);
          await this.remember(`Run ${runId} enviado para integração em main: ${summary}`, runId).catch(() => null);
          const memoria = this.memoria();
          if (memoria) {
            const anterior = (await memoria.ler(`runs/${runId}.md`).catch(() => null)) ?? `# Run ${runId}\n`;
            await memoria.gravar(`runs/${runId}.md`, `${anterior.replace(/\s+$/, "")}\n\n## Integrado em main em ${new Date().toISOString()}\n\n${summary}\n`).catch(() => null);
          }
          return {
            ...result,
            message:
              "Integração iniciada: o WDW integra o run em main e publica o Worker (wrangler deploy no computador do projeto, ou o build ligado ao repositório). Leva alguns minutos; diga que a publicação foi iniciada, não que já está no ar.",
          };
        },
      }),
      remember: tool({
        description: "Registra uma decisão ou fato do projeto na memória do projeto.",
        inputSchema: z.object({ content: z.string().min(3) }),
        execute: async ({ content }) => {
          await this.remember(content);
          return { saved: true };
        },
      }),
      recall: tool({
        description: "Busca decisões e fatos anteriores na memória do projeto.",
        inputSchema: z.object({ query: z.string().min(2) }),
        execute: async ({ query }) => this.recall(query),
      }),
    };
  }

  private delegationTools(): ToolSet {
    const descriptions: Record<SpecialistRole, string> = {
      builder: "Delega a escrita ou alteração de código a um subagente builder, que trabalha num branch próprio a partir do run e tem o trabalho integrado no run ao terminar.",
      reviewer: "Pede a um subagente reviewer a revisão do diff atual do run (correção, segurança, clareza). Não altera arquivos.",
      tester: "Pede a um subagente tester que escreva e rode testes para um comportamento e devolva o diagnóstico das falhas. O que ele escrever é integrado no run.",
      researcher: "Pede a um subagente researcher que pesquise documentação atual (com busca) e devolva respostas com fontes. Não altera arquivos.",
      optimizer: "Pede a um subagente optimizer que meça (bundle, CPU, chamadas de modelo) e otimize com números de antes e depois. O que ele mudar é integrado no run.",
    };
    const tools: ToolSet = {};
    for (const role of SPECIALIST_ROLES) {
      tools[`delegate_${role}`] = tool({
        description: descriptions[role],
        inputSchema: z.object({ task: z.string().min(5).describe("Tarefa completa e autossuficiente para o subagente.") }),
        execute: async ({ task }, { toolCallId, abortSignal }) => {
          const work = this.work();
          if (!work) return { error: "Sem run ativo: chame start_run antes de delegar." };
          return this.runSpecialist(role, task, work, { parentToolCallId: toolCallId, signal: abortSignal });
        },
      });
    }
    return tools;
  }

  /** Roda um subagente real (Think com modelo próprio) e, se ele escreve código, integra o branch dele no run. */
  /** Prepara a entrada do subagente (pasta e branch próprios para quem escreve código). */
  private async prepareSpecialist(role: SpecialistRole, task: string, work: WorkContext) {
    const agentRunId = `${role}-${crypto.randomUUID().slice(0, 8)}`;
    const writes = role === "builder" || role === "tester" || role === "optimizer";
    const input: SpecialistInput = {
      task,
      slug: work.slug,
      model: this.models().roles[role],
      work: writes
        ? { slug: work.slug, dir: agentDir(agentRunId), branch: agentBranch(agentRunId), base: `artifacts/${work.branch}` }
        : work,
    };
    // O branch do run precisa existir no Artifacts antes do subagente partir dele.
    if (writes) await new ProjectComputer(this.env, work).commit(`run: ponto de partida para ${role}`).catch(() => null);
    return { agentRunId, writes, input };
  }

  /** Integra no run o branch de um subagente que escreve código. */
  private async integrateSpecialist(role: SpecialistRole, work: WorkContext, branch: string) {
    const computer = new ProjectComputer(this.env, work);
    const merged = await computer.run(
      `git fetch -q artifacts && if git rev-parse -q --verify refs/remotes/artifacts/${branch} >/dev/null; then git merge -q --no-ff -m "integra ${branch}" artifacts/${branch} && echo merged; else echo "sem commits"; fi`,
      { timeoutMs: 120_000 },
    );
    if (!merged.success) {
      await computer.run("git merge --abort || true", { timeoutMs: 30_000 });
      return { conflict: (merged.stderr || merged.stdout).slice(0, 1500) };
    }
    await computer.commit(`run: integra ${role}`).catch(() => null);
    return merged.stdout.trim();
  }

  /** Roda um subagente e espera o fim (usado dentro de um turno do agente do projeto). */
  async runSpecialist(role: SpecialistRole, task: string, work: WorkContext, options: { parentToolCallId?: string; signal?: AbortSignal } = {}) {
    const { agentRunId, writes, input } = await this.prepareSpecialist(role, task, work);
    const result = await this.runAgentTool(SPECIALIST_CLASSES[role], {
      input,
      runId: agentRunId,
      parentToolCallId: options.parentToolCallId,
      signal: options.signal,
      display: { name: role },
    });
    const integration = writes && result.status === "completed" ? await this.integrateSpecialist(role, work, input.work.branch) : null;
    return { role, agentRunId, status: result.status, summary: result.summary, error: result.error, branch: writes ? input.work.branch : null, integration };
  }

  /**
   * Fim de um subagente delegado (run destacado). O SDK chama este método pelo nome quando o subagente
   * termina, mesmo que este Durable Object tenha sido desligado e religado no meio. Pode ser chamado
   * mais de uma vez (um "interrupted" seguido de "completed"): grava sempre o último estado.
   */
  async onDelegationFinish(run: AgentToolRunInfo, result: AgentToolLifecycleResult) {
    const link = await this.ctx.storage.get<{ taskId: string; role: SpecialistRole; work: WorkContext; branch: string | null }>(`delegation:${run.runId}`);
    if (!link) return;
    const task = await this.ctx.storage.get<Record<string, unknown>>(`task:${link.taskId}`);
    if (!task || task.status === "completed") return;
    const integration =
      link.branch && result.status === "completed" ? await this.integrateSpecialist(link.role, link.work, link.branch).catch((e) => ({ error: String(e) })) : null;
    await this.ctx.storage.put(`task:${link.taskId}`, {
      ...task,
      status: result.status === "completed" ? "completed" : "failed",
      result: { role: link.role, agentRunId: run.runId, status: result.status, summary: result.summary, error: result.error, reason: result.reason, branch: link.branch, integration },
      finishedAt: new Date().toISOString(),
    });
  }

  /** Envia uma mensagem ao agente (sem WebSocket) e espera a resposta do turno. */
  async ask(message: string) {
    await this.garantirConversaDoRun();
    const result = await this.runTurn({ input: message });
    const text = (result.message?.parts ?? [])
      .map((part) => (part.type === "text" && "text" in part ? String(part.text) : ""))
      .join("");
    return { status: result.status, text, error: "error" in result ? result.error : undefined, activeRunId: this.state.activeRunId };
  }

  /** Pedido sem esperar: o turno roda em segundo plano e o id volta na hora. Acompanhe com inspect. */
  async submit(message: string, idempotencyKey?: string) {
    await this.garantirConversaDoRun();
    const result = await this.runTurn({ mode: "submit", input: message, ...(idempotencyKey ? { idempotencyKey } : {}) });
    return { submissionId: result.submissionId, status: result.status, accepted: result.accepted, activeRunId: this.state.activeRunId };
  }

  /** O turno em curso veio do Gemini Enterprise (A2A)? O A2A manda os pedidos com chave de idempotência "a2a:". */
  private async turnoDoA2A(): Promise<boolean> {
    const id = this.activeTurn?.requestId;
    if (!id) return false;
    const pedido = await this.inspectSubmission(id).catch(() => null);
    return !!pedido?.idempotencyKey?.startsWith("a2a:");
  }

  /** A última mensagem do Dr. Gustavo pede ou autoriza publicar? Decisão do Clef. */
  private async publicacaoAutorizada(): Promise<boolean> {
    const ultima = [...this.messages].reverse().find((m) => m.role === "user");
    const texto = (ultima?.parts ?? [])
      .map((p) => (p.type === "text" ? p.text : ""))
      .join("\n")
      .trim();
    if (!texto) return false;
    const escolha = await escolherComClef(
      this.env,
      `Mensagem do Dr. Gustavo ao agente do projeto ${this.state.slug}, que tem um run pronto para publicar: ${texto}`,
      "Nesta mensagem o Dr. Gustavo pede ou autoriza publicar (integrar o run em main e fazer o deploy do Worker)?",
      { sim: "Pede ou autoriza publicar agora", nao: "Não pede nem autoriza publicar (só pede para fazer, ver, testar ou perguntar)" },
      0.7,
    );
    return escolha === "sim";
  }

  /** Cancela um pedido feito com submit (o turno em curso recebe o sinal de parar). */
  async cancelar(submissionId: string) {
    return this.cancelSubmission(submissionId, "cancelado por quem pediu");
  }

  /** Estado de um pedido: status, resposta (quando terminou) e o andamento do turno dele. */
  async inspect(submissionId: string) {
    const submission = await this.inspectSubmission(submissionId);
    if (!submission) return null;
    const requestId = submission.requestId;
    const [andamento, guardada] = requestId
      ? await Promise.all([
          this.ctx.storage.get<Andamento>(andamentoChave(requestId)),
          this.ctx.storage.get<{ status: string; texto: string; erro?: string }>(respostaChave(requestId)),
        ])
      : [undefined, undefined];
    let resposta = guardada?.texto;
    if (resposta === undefined && submission.messageId) {
      const message = await this.session.getMessage(submission.messageId);
      if (message) {
        resposta = ((message.parts ?? []) as { type: string; text?: string }[])
          .map((part) => (part.type === "text" && typeof part.text === "string" ? part.text : ""))
          .join("");
      }
    }
    return { ...submission, resposta, erroDoTurno: guardada?.erro, andamento, activeRunId: this.state.activeRunId };
  }

  /** Usado pela API /v1 e pelo RPC: inicia um subagente no run ativo e retorna imediatamente o taskId. */
  async delegate(role: SpecialistRole, brief: string) {
    const work = this.work();
    if (!work) throw new Error("Não há run ativo neste projeto. Crie um run antes de delegar.");
    const taskId = `task-${role}-${crypto.randomUUID().slice(0, 8)}`;
    const now = new Date().toISOString();
    const taskRecord = {
      taskId,
      role,
      brief,
      runId: this.state.activeRunId!,
      status: "running" as const,
      startedAt: now,
    };
    // Run destacado do SDK: o subagente segue depois que esta requisição acaba, e o fim chega por
    // onDelegationFinish (callback durável, pelo nome do método), que sobrevive ao desligamento deste objeto.
    const { agentRunId, writes, input } = await this.prepareSpecialist(role, brief, work);
    await this.ctx.storage.put(`delegation:${agentRunId}`, { taskId, role, work, branch: writes ? input.work.branch : null });
    await this.ctx.storage.put(`task:${taskId}`, { ...taskRecord, agentRunId });
    const dispatched = await this.runAgentTool(SPECIALIST_CLASSES[role], {
      input,
      runId: agentRunId,
      display: { name: role },
      detached: { onFinish: "onDelegationFinish" },
    });
    if (dispatched.status === "error") {
      await this.ctx.storage.put(`task:${taskId}`, { ...taskRecord, agentRunId, status: "failed", error: dispatched.error, finishedAt: new Date().toISOString() });
      return { taskId, role, status: "failed", error: dispatched.error };
    }

    return {
      taskId,
      role,
      status: "running",
      runId: this.state.activeRunId,
      startedAt: now,
      message: "Subagente iniciado no run ativo. Consulte o andamento com o taskId (get_task_status no DWD, delegacao_andamento ou getDelegationTask no WDW).",
    };
  }

  async getTask(taskId: string) {
    const task = await this.ctx.storage.get(`task:${taskId}`);
    if (!task) return { error: `Tarefa ${taskId} não encontrada ou expirada.` };
    return task;
  }

  private async createRunViaApi(intent: string, por?: string) {
    const { insertRun } = await import("../lib/workspace");
    if (!this.state.projectId) throw new Error("Project agent is not initialized");
    const { run } = await insertRun(this.env, this.state.projectId, intent, { subject: por ? `mcp:${por}` : `agent:${this.state.slug}`, source: "system" });
    await this.beginRun(run.id, intent);
    return run;
  }
}
