import { DurableObject } from "cloudflare:workers";
import { Files, S3Mount } from "@cloudflare/sandbox";
import type { Env } from "../types";
import { commandEnv } from "../lib/sandbox-env";
import { commitAndPushScript, ensureRepoScript, ensureWorktreeScript, gitEnv, parseResult, SANDBOX_PROJECT_MOUNT, syncMainToR2Script } from "../lib/git";

/** Encerra o container depois de 30 min sem uso (máximo permitido: 6 h). */
const INACTIVITY_TIMEOUT_MS = 30 * 60 * 1000;
/** Maior tipo de instância disponível: 4 vCPU, 12 GiB, 20 GB de disco. */
const INSTANCE = "standard-4" as const;
/** Prefixo projects/<slug>/ do bucket wdw-workspaces, montado para a cópia de main e os backups. */
const PROJECT_MOUNT = SANDBOX_PROJECT_MOUNT;
/** Porta do `opencode serve` dentro do sandbox. */
const OPENCODE_PORT = 4096;
/** Worktree do OpenCode: separado do clone de main e dos runs, no branch `opencode`. */
const OPENCODE_DIR = "/workspace/opencode";
const OPENCODE_BRANCH = "opencode";

export type SandboxExecResult = {
  success: boolean;
  exitCode: number;
  stdout: string;
  stderr: string;
  timedOut: boolean;
};

export type SandboxExecOptions = {
  cwd?: string;
  env?: Record<string, string>;
  timeoutMs?: number;
};

const BASE_ENV = { HOME: "/root", LANG: "C.UTF-8", TERM: "xterm-256color" };

/**
 * Computador de cada projeto do WDW (Sandbox SDK 1.0, scheduling policy durable_object).
 * O nome do Durable Object é `wdw-<slug>`.
 *   /workspace/<slug>          clone git de main (Artifacts)
 *   /workspace/runs/<runId>    worktree do run (branch run/<runId>)
 *   /workspace/agents/<id>     worktree de cada subagente (branch agent/<id>)
 *   /workspace/opencode        worktree do OpenCode (branch opencode)
 *   /mnt/project               projects/<slug>/ do R2 (source/current = cópia de main)
 */
export class SandboxV1 extends DurableObject<Env> {
  private setup: Promise<void> | null = null;
  private readonly files: Files;
  private readonly mounts: S3Mount;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    this.files = new Files(this.container);
    this.mounts = new S3Mount(this.container, (ctx.exports as unknown as { S3Gateway: ConstructorParameters<typeof S3Mount>[1] }).S3Gateway);
    const container = ctx.container;
    // Um Durable Object reiniciado (ex.: após deploy) define o timeout de novo.
    if (container?.running) {
      void ctx.blockConcurrencyWhile(() => container.setInactivityTimeout(INACTIVITY_TIMEOUT_MS));
    }
  }

  private get container(): Container {
    const container = this.ctx.container;
    if (!container) throw new Error("The container binding is not configured for the SandboxV1 class");
    return container;
  }

  private slug(): string {
    const name = this.ctx.id.name;
    if (!name?.startsWith("wdw-")) throw new Error("Open the sandbox with env.SANDBOX.getByName(`wdw-<slug>`)");
    return name.slice(4);
  }

  private ensureRunning(): Promise<void> {
    if (this.setup === null || !this.container.running) {
      this.setup = this.startContainer().catch((error) => {
        this.setup = null;
        throw error;
      });
    }
    return this.setup;
  }

  private async startContainer(): Promise<void> {
    const fresh = !this.container.running;
    if (fresh) {
      this.container.start({
        image: this.container.images.sandbox,
        instance: INSTANCE,
        enableInternet: true,
        env: BASE_ENV,
        labels: { project: this.slug() },
      });
    }
    try {
      if (fresh) await this.ctx.storage.put("startedAt", Date.now());
      await this.mountProject();
      await this.container.setInactivityTimeout(INACTIVITY_TIMEOUT_MS);
    } catch (error) {
      // A próxima chamada começa um container novo.
      await this.container.destroy();
      throw error;
    }
  }

  /** Monta projects/<slug> do bucket wdw-workspaces; repetir com a mesma configuração reaproveita a montagem. */
  private async mountProject(): Promise<void> {
    const [accessKeyId, secretAccessKey] = await Promise.all([
      this.env.R2_ACCESS_KEY_ID.get(),
      this.env.R2_SECRET_ACCESS_KEY.get(),
    ]);
    await this.mounts.mount({
      mountPath: PROJECT_MOUNT,
      source: {
        type: "s3",
        endpoint: `https://${this.env.CLOUDFLARE_ACCOUNT_ID}.r2.cloudflarestorage.com`,
        region: "auto",
        bucket: this.env.WDW_WORKSPACE_BUCKET,
        credentials: { type: "static", accessKeyId, secretAccessKey },
      },
      keyPrefix: `projects/${this.slug()}/`,
      access: "read-write",
    });
  }

  private command(command: string, timeoutMs: number): string[] {
    const timeoutSeconds = Math.max(1, Math.ceil(timeoutMs / 1000));
    return ["timeout", "--kill-after=10", String(timeoutSeconds), "bash", "-lc", command];
  }

  /** Executa um comando de shell (bash -lc) com cwd, env e tempo limite. */
  async exec(command: string, options: SandboxExecOptions = {}): Promise<SandboxExecResult> {
    await this.ensureRunning();
    const process = await this.container.exec(
      this.command(command, options.timeoutMs ?? 300_000),
      { cwd: options.cwd ?? "/workspace", env: { ...BASE_ENV, ...(options.env ?? {}) } },
    );
    const output = await process.output();
    const decoder = new TextDecoder();
    return {
      success: output.exitCode === 0,
      exitCode: output.exitCode,
      stdout: decoder.decode(output.stdout),
      stderr: decoder.decode(output.stderr),
      timedOut: output.exitCode === 124 || output.exitCode === 137,
    };
  }

  /**
   * Executa um comando e devolve a saída enquanto roda: linhas JSON
   * `{"type":"output","data":"..."}` e, no fim, `{"type":"exit","exitCode":N}`.
   * stdout e stderr chegam combinados, na ordem em que foram escritos.
   */
  async execStream(command: string, options: SandboxExecOptions = {}): Promise<ReadableStream<Uint8Array>> {
    await this.ensureRunning();
    const process = await this.container.exec(
      this.command(command, options.timeoutMs ?? 300_000),
      { cwd: options.cwd ?? "/workspace", env: { ...BASE_ENV, ...(options.env ?? {}) }, stdout: "pipe", stderr: "combined" },
    );
    const encoder = new TextEncoder();
    const decoder = new TextDecoder();
    const source = process.stdout;
    return new ReadableStream<Uint8Array>({
      async start(controller) {
        try {
          if (source) {
            const reader = source.getReader();
            for (;;) {
              const { value, done } = await reader.read();
              if (done) break;
              const data = decoder.decode(value as Uint8Array, { stream: true });
              if (data) controller.enqueue(encoder.encode(`${JSON.stringify({ type: "output", data })}\n`));
            }
          }
          const exitCode = await process.exitCode;
          controller.enqueue(encoder.encode(`${JSON.stringify({ type: "exit", exitCode, timedOut: exitCode === 124 || exitCode === 137 })}\n`));
        } catch (error) {
          controller.enqueue(encoder.encode(`${JSON.stringify({ type: "error", message: error instanceof Error ? error.message : String(error) })}\n`));
        } finally {
          controller.close();
        }
      },
    });
  }

  /** Estado da montagem do projeto (diagnóstico). */
  async inspectMount() {
    await this.ensureRunning();
    return this.mounts.inspect(PROJECT_MOUNT);
  }

  /** Lê um arquivo do sandbox (até o limite de memória do Worker). */
  async readFile(path: string): Promise<ArrayBuffer> {
    await this.ensureRunning();
    return (await this.files.readFile(path)).arrayBuffer();
  }

  /** Copia main do Artifacts para projects/<slug>/source/current no R2. */
  async syncMainToR2(git: Record<string, string>): Promise<{ head: string | null; error?: string }> {
    const slug = this.slug();
    const prepared = await this.exec(ensureRepoScript(slug), { cwd: "/", env: git, timeoutMs: 180_000 });
    if (!prepared.success) return { head: null, error: (prepared.stderr || prepared.stdout).slice(0, 1000) };
    const synced = await this.exec(syncMainToR2Script(slug, PROJECT_MOUNT), { cwd: "/", env: git, timeoutMs: 300_000 });
    if (!synced.success) return { head: null, error: (synced.stderr || synced.stdout).slice(0, 1000) };
    return { head: parseResult<{ head: string }>(synced.stdout)?.head ?? null };
  }

  /**
   * Abre o OpenCode (servidor web) para o projeto no worktree /workspace/opencode (branch `opencode`,
   * criado a partir de main), com as credenciais, e espera a porta. Usado pelo DWD, que encaminha as
   * requisições com fetch(). As edições ficam nesse worktree e são gravadas no branch `opencode` do
   * Artifacts por saveOpenCode() — nenhuma outra operação do WDW escreve nessa pasta.
   */
  async openCode(): Promise<{ directory: string; port: number }> {
    await this.ensureRunning();
    const up = await this.exec(`curl -s -o /dev/null --max-time 2 http://127.0.0.1:${OPENCODE_PORT}/ && echo up || true`, { cwd: "/", timeoutMs: 10_000 });
    if (up.stdout.trim() === "up") return { directory: OPENCODE_DIR, port: OPENCODE_PORT };
    const slug = this.slug();
    const git = (await gitEnv(this.env, slug)).env;
    const prepared = await this.exec(
      `${ensureRepoScript(slug)}\n${ensureWorktreeScript(slug, OPENCODE_DIR, OPENCODE_BRANCH)}`,
      { cwd: "/", env: git, timeoutMs: 180_000 },
    );
    if (!prepared.success) throw new Error(`OpenCode workspace: ${(prepared.stderr || prepared.stdout).slice(0, 500)}`);
    const env = { ...BASE_ENV, ...git, ...(await commandEnv(this.env)) };
    await this.container.exec(
      ["bash", "-lc", `cd ${OPENCODE_DIR} && nohup opencode serve --hostname 0.0.0.0 --port ${OPENCODE_PORT} >/tmp/opencode.log 2>&1 &`],
      { cwd: OPENCODE_DIR, env },
    );
    for (let i = 0; i < 60; i++) {
      const check = await this.exec(`curl -s -o /dev/null --max-time 2 http://127.0.0.1:${OPENCODE_PORT}/ && echo up || true`, { cwd: "/", timeoutMs: 10_000 });
      if (check.stdout.trim() === "up") return { directory: OPENCODE_DIR, port: OPENCODE_PORT };
      await new Promise((resolve) => setTimeout(resolve, 1000));
    }
    const log = await this.exec("tail -c 2000 /tmp/opencode.log", { cwd: "/", timeoutMs: 10_000 });
    throw new Error(`OpenCode não abriu a porta ${OPENCODE_PORT}: ${log.stdout}`);
  }

  /** Grava as edições feitas pelo OpenCode no branch `opencode` do Artifacts (commit + push, se houver mudança). */
  async saveOpenCode(): Promise<{ saved: boolean; head?: string; error?: string }> {
    if (!this.container.running) return { saved: false };
    const exists = await this.exec(`test -e ${OPENCODE_DIR}/.git && echo yes || true`, { cwd: "/", timeoutMs: 10_000 });
    if (exists.stdout.trim() !== "yes") return { saved: false };
    const git = (await gitEnv(this.env, this.slug())).env;
    const stamp = new Date().toISOString();
    const result = await this.exec(commitAndPushScript(OPENCODE_DIR, OPENCODE_BRANCH, `opencode: edições salvas em ${stamp}`), { cwd: "/", env: git, timeoutMs: 120_000 });
    if (!result.success) return { saved: false, error: (result.stderr || result.stdout).slice(0, 500) };
    const parsed = parseResult<{ changed: number; head: string }>(result.stdout);
    return { saved: parsed?.changed === 1, head: parsed?.head };
  }

  /** Encaminha a requisição ao OpenCode que roda no sandbox (abrir antes com openCode()). */
  async fetch(request: Request): Promise<Response> {
    return this.fetchPort(OPENCODE_PORT, request);
  }

  /** Encaminha a requisição para uma porta do container (ex.: servidor de teste aberto pelo agente). */
  async fetchPort(port: number, request: Request, path?: string): Promise<Response> {
    if (!this.container.running) return new Response("sandbox parado", { status: 503 });
    if (!Number.isInteger(port) || port < 1 || port > 65535) return new Response("porta inválida", { status: 400 });
    // A porta do container só aceita http:// (o canal já é privado); mantém caminho e query.
    const url = new URL(request.url);
    const target = new URL(`${path ?? url.pathname}${url.search}`, `http://127.0.0.1:${port}`);
    return this.container.getTcpPort(port).fetch(new Request(target, request));
  }

  /** Estado do computador do projeto, sem ligá-lo. */
  async status(): Promise<{ running: boolean; startedAt: number | null }> {
    return {
      running: this.ctx.container?.running ?? false,
      startedAt: this.ctx.container?.running ? ((await this.ctx.storage.get<number>("startedAt")) ?? null) : null,
    };
  }

  /** Para o container agora (o que não foi enviado ao Artifacts se perde). */
  async stop(): Promise<void> {
    if (this.container.running) {
      await this.saveOpenCode().catch(() => undefined);
      await this.container.destroy();
    }
    this.setup = null;
  }
}

