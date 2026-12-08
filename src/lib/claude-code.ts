import { q } from "./git";
import { HttpError } from "./http";

/**
 * Claude Code no computador do projeto (container).
 *
 * O job roda em segundo plano (nohup + setsid) e sobrevive ao fim do exec que o iniciou.
 * Os arquivos do job ficam no R2 montado, que sobrevive a reinícios do container:
 *   <PASTA_JOBS>/<jobId>.json  saída de `claude -p --output-format json` (stdout)
 *   <PASTA_JOBS>/<jobId>.err   stderr
 *   <PASTA_JOBS>/<jobId>.exit  código de saída, gravado só quando o claude termina
 *
 * O prompt nunca entra no script: vem da variável de ambiente WDW_CC_PROMPT, que quem
 * chama passa no env do exec. O script roda na pasta atual (quem chama define o cwd
 * como a pasta do run), e o processo em segundo plano herda essa pasta.
 */

export const CLAUDE_CODE_MODELOS = ["claude-sonnet-5-5", "claude-haiku-5-5", "claude-opus-5-5"] as const;
export type ModeloClaudeCode = (typeof CLAUDE_CODE_MODELOS)[number];
export const CLAUDE_CODE_PADRAO: ModeloClaudeCode = "claude-sonnet-5-5";

export const PASTA_JOBS = "/mnt/project/.wdw/claude-code";

const JOB_ID = /^cc-[a-z0-9]{10}$/;
const SESSAO = /^[A-Za-z0-9-]{1,100}$/;
/** Código de saída que o status usa quando o processo sumiu sem gravar .exit. */
const PERDIDO = 255;
/** Quantos bytes do fim do stderr o status devolve. */
const FIM_STDERR = 4000;

export type ResultadoClaudeCode = {
  status: "rodando" | "concluido" | "erro";
  resposta?: string;
  sessao?: string;
  custoUsd?: number;
  turnos?: number;
  duracaoMs?: number;
  uso?: { entrada: number; saida: number; cacheLido: number; cacheCriado: number };
  erro?: string;
};

export function novoJobId(): string {
  // UUID sem hífens é hexadecimal minúsculo; os 10 primeiros caracteres não têm bits fixos.
  return `cc-${crypto.randomUUID().replaceAll("-", "").slice(0, 10)}`;
}

function validarJobId(jobId: unknown): string {
  if (typeof jobId !== "string" || !JOB_ID.test(jobId)) {
    throw new HttpError(400, "jobId do Claude Code inválido (esperado cc- seguido de 10 letras minúsculas ou dígitos)");
  }
  return jobId;
}

function validarModelo(modelo: unknown): ModeloClaudeCode {
  if (typeof modelo !== "string" || !(CLAUDE_CODE_MODELOS as readonly string[]).includes(modelo)) {
    throw new HttpError(400, `modelo do Claude Code inválido; use um destes: ${CLAUDE_CODE_MODELOS.join(", ")}`);
  }
  return modelo as ModeloClaudeCode;
}

function validarSessao(sessao: unknown): string {
  if (typeof sessao !== "string" || !SESSAO.test(sessao)) {
    throw new HttpError(400, "sessão do Claude Code inválida (só letras, dígitos e hífens, até 100 caracteres)");
  }
  return sessao;
}

function arquivosDoJob(jobId: string) {
  const base = `${PASTA_JOBS}/${jobId}`;
  return { saida: `${base}.json`, erros: `${base}.err`, codigo: `${base}.exit`, pid: `${base}.pid` };
}

/**
 * Script bash que inicia o Claude Code em segundo plano e imprime o jobId.
 * O prompt vai por último, depois de `--`, para que um prompt que começa com "-"
 * (uma lista em markdown, por exemplo) não seja lido como opção pelo claude.
 */
export function comandoIniciar(o: { jobId: string; modelo: string; sessao?: string }): string {
  const jobId = validarJobId(o.jobId);
  const modelo = validarModelo(o.modelo);
  const sessao = o.sessao === undefined ? undefined : validarSessao(o.sessao);
  const arquivos = arquivosDoJob(jobId);
  // modelo e sessão já validados (só letras, dígitos e hífens): vão sem aspas no script interno.
  const opcoes = [
    "--output-format json",
    "--dangerously-skip-permissions",
    `--model ${modelo}`,
    ...(sessao ? [`--resume ${sessao}`] : []),
  ];
  const job = [
    `IS_SANDBOX=1 claude -p ${opcoes.join(" ")} -- "$WDW_CC_PROMPT" > ${q(arquivos.saida)} 2> ${q(arquivos.erros)} < /dev/null`,
    `echo $? > ${q(arquivos.codigo)}`,
  ].join("\n");
  return [
    `set -e`,
    `mkdir -p ${q(PASTA_JOBS)}`,
    `rm -f ${q(arquivos.saida)} ${q(arquivos.erros)} ${q(arquivos.codigo)} ${q(arquivos.pid)}`,
    // Sem prender stdout/stderr do exec: ele retorna na hora e o job segue sozinho.
    `nohup setsid bash -c ${q(job)} > /dev/null 2>&1 < /dev/null &`,
    // O pid serve para saber se o job morreu sem gravar .exit (o container reiniciou, por exemplo).
    `echo $! > ${q(arquivos.pid)}`,
    `echo ${q(jobId)}`,
  ].join("\n");
}

/**
 * Script bash que imprime uma linha JSON com o estado do job:
 * {"exit": "<código>" | null, "out": "<base64 do .json>", "err": "<base64 do fim do .err>"}.
 * .exit ausente ou ainda vazio dá exit null (job rodando).
 */
export function comandoStatus(id: string): string {
  const jobId = validarJobId(id);
  const arquivos = arquivosDoJob(jobId);
  return [
    `codigo=""`,
    `if [ -f ${q(arquivos.codigo)} ]; then codigo=$(tr -dc '0-9' < ${q(arquivos.codigo)}); fi`,
    // Sem código e sem o processo do job: ele morreu sem terminar. O pid vale só se a linha de comando do processo
    // tiver o jobId (depois de um reinício o mesmo pid pode ser de outro processo; um processo zumbi tem a linha vazia).
    // Relê .exit antes de concluir, para não confundir com um job que acabou de gravar.
    `if [ -z "$codigo" ] && [ -f ${q(arquivos.pid)} ]; then pid=$(tr -dc '0-9' < ${q(arquivos.pid)}); if [ -n "$pid" ] && ! tr '\\0' ' ' < /proc/$pid/cmdline 2>/dev/null | grep -q ${q(jobId)}; then sleep 1; if [ -f ${q(arquivos.codigo)} ]; then codigo=$(tr -dc '0-9' < ${q(arquivos.codigo)}); fi; [ -n "$codigo" ] || codigo=${PERDIDO}; fi; fi`,
    `saida=""`,
    `if [ -f ${q(arquivos.saida)} ]; then saida=$(base64 -w0 < ${q(arquivos.saida)}); fi`,
    `erros=""`,
    `if [ -f ${q(arquivos.erros)} ]; then erros=$(tail -c ${FIM_STDERR} ${q(arquivos.erros)} | base64 -w0); fi`,
    `if [ -n "$codigo" ]; then codigo="\\"$codigo\\""; else codigo=null; fi`,
    `printf '{"exit":%s,"out":"%s","err":"%s"}\\n' "$codigo" "$saida" "$erros"`,
  ].join("\n");
}

function decodificar(base64: string): string {
  if (!base64) return "";
  try {
    const binario = atob(base64);
    return new TextDecoder().decode(Uint8Array.from(binario, (c) => c.charCodeAt(0)));
  } catch {
    return "";
  }
}

function objeto(valor: unknown): Record<string, unknown> | null {
  return valor && typeof valor === "object" && !Array.isArray(valor) ? (valor as Record<string, unknown>) : null;
}

/** JSON de `claude -p --output-format json`: o texto inteiro ou, se não der, a última linha que é um objeto. */
function lerSaidaClaude(texto: string): Record<string, unknown> | null {
  const limpo = texto.trim();
  if (!limpo) return null;
  try {
    return objeto(JSON.parse(limpo));
  } catch {
    const linha = limpo.split("\n").reverse().find((l) => l.trim().startsWith("{"));
    if (!linha) return null;
    try {
      return objeto(JSON.parse(linha));
    } catch {
      return null;
    }
  }
}

const numero = (valor: unknown) => (typeof valor === "number" && Number.isFinite(valor) ? valor : undefined);
const texto = (valor: unknown) => (typeof valor === "string" && valor ? valor : undefined);

/** Sessão, custo, turnos, duração e uso de tokens, quando a saída do claude os trouxer. */
function metricas(saida: Record<string, unknown>): Omit<ResultadoClaudeCode, "status" | "resposta" | "erro"> {
  const uso = objeto(saida.usage);
  const m: Omit<ResultadoClaudeCode, "status" | "resposta" | "erro"> = {};
  const sessao = texto(saida.session_id);
  if (sessao) m.sessao = sessao;
  const custo = numero(saida.total_cost_usd);
  if (custo !== undefined) m.custoUsd = custo;
  const turnos = numero(saida.num_turns);
  if (turnos !== undefined) m.turnos = turnos;
  const duracao = numero(saida.duration_ms);
  if (duracao !== undefined) m.duracaoMs = duracao;
  if (uso) {
    m.uso = {
      entrada: numero(uso.input_tokens) ?? 0,
      saida: numero(uso.output_tokens) ?? 0,
      cacheLido: numero(uso.cache_read_input_tokens) ?? 0,
      cacheCriado: numero(uso.cache_creation_input_tokens) ?? 0,
    };
  }
  return m;
}

/** Lê a linha impressa por `comandoStatus`. Nunca lança exceção. */
export function lerStatus(stdout: string): ResultadoClaudeCode {
  const linhas = (stdout ?? "").split("\n").map((l) => l.trim()).filter(Boolean).reverse();
  let estado: Record<string, unknown> | null = null;
  for (const linha of linhas) {
    if (!linha.startsWith("{")) continue;
    try {
      const lido = objeto(JSON.parse(linha));
      if (lido && "exit" in lido) {
        estado = lido;
        break;
      }
    } catch {
      // linha que não é JSON: segue procurando
    }
  }
  if (!estado) {
    const trecho = (stdout ?? "").trim().slice(0, 200);
    return { status: "erro", erro: `status do Claude Code ilegível${trecho ? `: ${trecho}` : " (saída vazia)"}` };
  }

  const codigo = estado.exit === null || estado.exit === undefined ? null : String(estado.exit);
  if (codigo === null) return { status: "rodando" };

  const saida = lerSaidaClaude(decodificar(typeof estado.out === "string" ? estado.out : ""));
  const fimStderr = decodificar(typeof estado.err === "string" ? estado.err : "").trim();

  if (codigo === "0" && saida && saida.is_error === false) {
    return { status: "concluido", resposta: typeof saida.result === "string" ? saida.result : "", ...metricas(saida) };
  }

  const errosDoClaude = saida && Array.isArray(saida.errors) ? saida.errors.filter((e) => typeof e === "string").join("\n") : "";
  const erro =
    texto(saida?.result) ??
    texto(errosDoClaude) ??
    texto(fimStderr) ??
    (codigo === "0"
      ? "Claude Code terminou sem uma saída JSON válida"
      : codigo === String(PERDIDO)
        ? "Claude Code parou sem terminar (o processo não existe mais; o computador do projeto pode ter reiniciado)"
        : `Claude Code saiu com código ${codigo}`);
  return { status: "erro", erro, ...(saida ? metricas(saida) : {}) };
}
