import { tool, type ToolSet } from "ai";
import { z } from "zod";
import type { Env } from "../types";
import { commitAndPushScript, ensureRepoScript, ensureWorktreeScript, gitEnv, parseResult, q } from "../lib/git";

/**
 * Onde as ferramentas de um agente trabalham no computador do projeto:
 * uma pasta (worktree) ligada a um branch do Artifacts.
 */
export type WorkContext = {
  slug: string;
  /** Pasta de trabalho no container, ex.: /workspace/runs/<runId>. */
  dir: string;
  /** Branch do Artifacts para onde vão os commits desta pasta. */
  branch: string;
  /** Ref de partida quando o branch ainda não existe (ex.: artifacts/main ou artifacts/run/<id>). */
  base: string;
};

/** Saída de comando que volta ao modelo (caracteres). Saídas antigas ainda são cortadas pelo Think. */
const MAX_OUTPUT = 12_000;
/** Pastas e arquivos que não aparecem na listagem. */
const IGNORED = ["node_modules", ".git", ".wrangler", "dist", ".next", ".turbo"];

function tail(text: string, max = MAX_OUTPUT) {
  return text.length > max ? `[... ${text.length - max} caracteres anteriores omitidos ...]\n${text.slice(-max)}` : text;
}

/** Corta pelo fim (para leituras por trecho: o começo do trecho é o que importa). */
function head(text: string, max: number) {
  return text.length > max ? `${text.slice(0, max)}\n[... ${text.length - max} caracteres omitidos; leia o resto com offset ...]` : text;
}

function safeRelative(path: string) {
  const clean = path.replace(/^\.?\/+/, "");
  if (clean.split("/").some((part) => part === "..") || clean.includes("\0")) throw new Error("Caminho fora da pasta do projeto");
  return clean || ".";
}

function toBase64(text: string) {
  const bytes = new TextEncoder().encode(text);
  let binary = "";
  for (let i = 0; i < bytes.length; i += 0x8000) binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(binary);
}

/** Acesso ao computador do projeto para um contexto de trabalho. */
export class ProjectComputer {
  private prepared: Promise<Record<string, string>> | null = null;
  private preparedFor: string | null = null;

  /**
   * `source` pode ser uma função: o agente do projeto passa `() => this.work()`, e as ferramentas
   * seguem o run ativo quando ele muda no meio do turno (start_run, use_run).
   */
  constructor(private readonly env: Env, private readonly source: WorkContext | (() => WorkContext | null)) {}

  get work(): WorkContext {
    const work = typeof this.source === "function" ? this.source() : this.source;
    if (!work) throw new Error("Sem run ativo: chame start_run (ou use_run) antes de mexer nos arquivos do projeto.");
    return work;
  }

  get sandbox() {
    return this.env.SANDBOX.getByName(`wdw-${this.work.slug}`);
  }

  /** Clona o projeto e cria o worktree do branch (uma vez por instância). Devolve o env com as credenciais git. */
  prepare(): Promise<Record<string, string>> {
    const work = this.work;
    if (!this.prepared || this.preparedFor !== work.dir) {
      this.preparedFor = work.dir;
      this.prepared = (async () => {
        const git = (await gitEnv(this.env, work.slug)).env;
        const script = `${ensureRepoScript(work.slug)}\n${ensureWorktreeScript(work.slug, work.dir, work.branch, work.base)}`;
        const result = await this.sandbox.exec(script, { cwd: "/", env: git, timeoutMs: 240_000 });
        if (!result.success) {
          this.prepared = null;
          throw new Error(`Não foi possível preparar ${work.dir}: ${(result.stderr || result.stdout).slice(0, 1500)}`);
        }
        return git;
      })();
    }
    return this.prepared;
  }

  async run(command: string, options: { cwd?: string; timeoutMs?: number; env?: Record<string, string> } = {}) {
    const git = await this.prepare();
    const cwd = options.cwd ? `${this.work.dir}/${safeRelative(options.cwd)}` : this.work.dir;
    return this.sandbox.exec(command, { cwd, env: { ...git, ...(options.env ?? {}) }, timeoutMs: options.timeoutMs ?? 300_000 });
  }

  async *runStream(command: string, options: { cwd?: string; timeoutMs?: number } = {}) {
    const git = await this.prepare();
    const cwd = options.cwd ? `${this.work.dir}/${safeRelative(options.cwd)}` : this.work.dir;
    const stream = await this.sandbox.execStream(command, { cwd, env: git, timeoutMs: options.timeoutMs ?? 300_000 });
    const reader = stream.getReader();
    const decoder = new TextDecoder();
    let buffer = "";
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      let newline = buffer.indexOf("\n");
      while (newline >= 0) {
        const line = buffer.slice(0, newline);
        buffer = buffer.slice(newline + 1);
        if (line.trim()) yield JSON.parse(line) as { type: "output"; data: string } | { type: "exit"; exitCode: number; timedOut: boolean } | { type: "error"; message: string };
        newline = buffer.indexOf("\n");
      }
    }
  }

  async commit(message: string) {
    const git = await this.prepare();
    const result = await this.sandbox.exec(commitAndPushScript(this.work.dir, this.work.branch, message), { cwd: "/", env: git, timeoutMs: 180_000 });
    if (!result.success) throw new Error(`Commit/push falhou: ${(result.stderr || result.stdout).slice(0, 1500)}`);
    return parseResult<{ changed: number; pushed: number; head: string; branch: string }>(result.stdout);
  }
}

export type ToolOptions = {
  /** Sem ferramentas que alteram arquivos ou fazem commit (revisão, pesquisa). */
  readOnly?: boolean;
  /** Commit e push automáticos depois de cada alteração de arquivo. */
  autoCommit?: boolean;
};

/** Ferramentas do computador do projeto para um agente. */
export function computerTools(computer: ProjectComputer, options: ToolOptions = {}): ToolSet {
  const autoCommit = options.autoCommit !== false;
  const afterWrite = async (message: string) => (autoCommit ? computer.commit(message) : null);

  const tools: ToolSet = {
    bash: tool({
      description:
        "Roda um comando de shell (bash) no computador do projeto, na pasta de trabalho do agente. " +
        "Tem rede, git, node/npm/bun, python/uv, wrangler, gh e as CLIs instaladas. A saída chega enquanto roda. " +
        "Use para instalar dependências, rodar build e testes, subir servidores de teste e inspecionar o projeto.",
      inputSchema: z.object({
        command: z.string().min(1).describe("Comando de shell."),
        cwd: z.string().optional().describe("Subpasta relativa à pasta de trabalho."),
        timeoutSeconds: z.number().int().min(1).max(1800).optional().describe("Tempo limite (padrão 300)."),
      }),
      async *execute({ command, cwd, timeoutSeconds }) {
        let output = "";
        let exitCode: number | null = null;
        let timedOut = false;
        for await (const event of computer.runStream(command, { cwd, timeoutMs: (timeoutSeconds ?? 300) * 1000 })) {
          if (event.type === "output") {
            output += event.data;
            yield { status: "running" as const, output: tail(output, 8_000) };
          } else if (event.type === "exit") {
            exitCode = event.exitCode;
            timedOut = event.timedOut;
          } else {
            output += `\n[erro do sandbox] ${event.message}`;
          }
        }
        if (!options.readOnly && autoCommit) await computer.commit(`agente: ${command.split("\n")[0].slice(0, 100)}`).catch(() => null);
        yield { status: "done" as const, exitCode, timedOut, output: tail(output) };
      },
    }),

    read_file: tool({
      description: "Lê um trecho de um arquivo de texto da pasta de trabalho, com números de linha. Leia por trechos (offset e limit) e só o que precisar: cada leitura fica na conversa.",
      inputSchema: z.object({
        path: z.string().describe("Caminho relativo à pasta de trabalho."),
        offset: z.number().int().min(1).optional().describe("Primeira linha (1 = início)."),
        limit: z.number().int().min(1).max(2000).optional().describe("Número de linhas (padrão 400, máximo 2000)."),
      }),
      async execute({ path, offset, limit }) {
        const file = safeRelative(path);
        const start = offset ?? 1;
        const end = start + (limit ?? 400) - 1;
        const result = await computer.run(`test -f ${q(file)} || { echo "arquivo não encontrado: ${file}" >&2; exit 2; }; wc -l < ${q(file)}; awk 'NR>=${start} && NR<=${end} { printf "%6d\\t%s\\n", NR, $0 }' ${q(file)}`, { timeoutMs: 30_000 });
        if (!result.success) return { error: result.stderr.trim() || result.stdout.trim() };
        const [total, ...lines] = result.stdout.split("\n");
        return { path: file, totalLines: Number(total.trim()) || 0, content: head(lines.join("\n"), 40_000) };
      },
    }),

    list_files: tool({
      description: "Lista arquivos da pasta de trabalho (sem node_modules, .git e saídas de build).",
      inputSchema: z.object({
        path: z.string().optional().describe("Subpasta (padrão: raiz)."),
        maxDepth: z.number().int().min(1).max(20).optional(),
      }),
      async execute({ path, maxDepth }) {
        const base = safeRelative(path ?? ".");
        const prune = IGNORED.map((name) => `-name ${q(name)}`).join(" -o ");
        const result = await computer.run(`find ${q(base)} ${maxDepth ? `-maxdepth ${maxDepth}` : ""} \\( ${prune} \\) -prune -o -type f -print | sed 's|^\\./||' | sort | head -3000`, { timeoutMs: 60_000 });
        if (!result.success) return { error: result.stderr.trim() };
        return { files: result.stdout.split("\n").filter(Boolean) };
      },
    }),

    grep: tool({
      description: "Procura texto (expressão regular) nos arquivos da pasta de trabalho com ripgrep.",
      inputSchema: z.object({
        pattern: z.string().min(1),
        path: z.string().optional(),
        glob: z.string().optional().describe("Filtro de arquivos, ex.: *.ts"),
        ignoreCase: z.boolean().optional(),
      }),
      async execute({ pattern, path, glob, ignoreCase }) {
        const result = await computer.run(
          `rg -n --no-heading --max-count 200 ${ignoreCase ? "-i" : ""} ${glob ? `-g ${q(glob)}` : ""} -e ${q(pattern)} ${q(safeRelative(path ?? "."))} | head -c 60000; true`,
          { timeoutMs: 60_000 },
        );
        return { matches: result.stdout };
      },
    }),

    git_status: tool({
      description: "Mostra o branch, os arquivos alterados e os últimos commits da pasta de trabalho.",
      inputSchema: z.object({}),
      async execute() {
        const result = await computer.run(`git status --short --branch; echo; git log --oneline -10`, { timeoutMs: 30_000 });
        return { output: result.stdout || result.stderr };
      },
    }),

    git_diff: tool({
      description: "Mostra a diferença do branch de trabalho contra a base (ou só o que ainda não foi commitado).",
      inputSchema: z.object({
        uncommittedOnly: z.boolean().optional(),
        path: z.string().optional(),
      }),
      async execute({ uncommittedOnly, path }) {
        const target = path ? ` -- ${q(safeRelative(path))}` : "";
        const command = uncommittedOnly
          ? `git diff HEAD${target}`
          : `git fetch -q artifacts 2>/dev/null; base=$(git merge-base HEAD ${q(computer.work.base)} 2>/dev/null || git rev-list --max-parents=0 HEAD | tail -1); git diff --stat $base${target}; echo; git diff $base${target}`;
        const result = await computer.run(command, { timeoutMs: 60_000 });
        return { diff: tail(result.stdout, 100_000) };
      },
    }),
  };

  if (options.readOnly) return tools;

  return {
    ...tools,
    write_file: tool({
      description: "Cria ou substitui um arquivo inteiro na pasta de trabalho.",
      inputSchema: z.object({
        path: z.string(),
        content: z.string(),
      }),
      async execute({ path, content }) {
        const file = safeRelative(path);
        const result = await computer.run(`mkdir -p "$(dirname ${q(file)})" && printf '%s' "$WDW_FILE_B64" | base64 -d > ${q(file)}`, {
          env: { WDW_FILE_B64: toBase64(content) },
          timeoutMs: 60_000,
        });
        if (!result.success) return { error: result.stderr.trim() };
        const commit = await afterWrite(`agente: escreve ${file}`);
        return { path: file, bytes: new TextEncoder().encode(content).length, commit };
      },
    }),

    edit_file: tool({
      description:
        "Substitui um trecho exato de um arquivo. `oldText` precisa aparecer exatamente uma vez " +
        "(ou use replaceAll). Inclua contexto suficiente para o trecho ser único.",
      inputSchema: z.object({
        path: z.string(),
        oldText: z.string().min(1),
        newText: z.string(),
        replaceAll: z.boolean().optional(),
      }),
      async execute({ path, oldText, newText, replaceAll }) {
        const file = safeRelative(path);
        const read = await computer.run(`base64 -w0 ${q(file)}`, { timeoutMs: 30_000 });
        if (!read.success) return { error: `arquivo não encontrado: ${file}` };
        const binary = atob(read.stdout.trim());
        const current = new TextDecoder().decode(Uint8Array.from(binary, (char) => char.charCodeAt(0)));
        const count = current.split(oldText).length - 1;
        if (count === 0) return { error: "oldText não aparece no arquivo" };
        if (count > 1 && !replaceAll) return { error: `oldText aparece ${count} vezes; inclua mais contexto ou use replaceAll` };
        const next = replaceAll ? current.split(oldText).join(newText) : current.replace(oldText, () => newText);
        const write = await computer.run(`printf '%s' "$WDW_FILE_B64" | base64 -d > ${q(file)}`, {
          env: { WDW_FILE_B64: toBase64(next) },
          timeoutMs: 60_000,
        });
        if (!write.success) return { error: write.stderr.trim() };
        const commit = await afterWrite(`agente: edita ${file}`);
        return { path: file, replacements: replaceAll ? count : 1, commit };
      },
    }),

    commit: tool({
      description: "Faz commit do que mudou na pasta de trabalho e envia o branch para o Artifacts.",
      inputSchema: z.object({ message: z.string().min(1) }),
      async execute({ message }) {
        return computer.commit(message);
      },
    }),
  };
}
