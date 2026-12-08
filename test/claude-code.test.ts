/// <reference types="node" />
import { spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import {
  CLAUDE_CODE_MODELOS,
  CLAUDE_CODE_PADRAO,
  PASTA_JOBS,
  comandoIniciar,
  comandoStatus,
  lerStatus,
  novoJobId,
} from "../src/lib/claude-code";

const JOB = "cc-abc123def4";
const b64 = (texto: string) => Buffer.from(texto, "utf8").toString("base64");
const linhaStatus = (exit: string | null, out = "", err = "") => JSON.stringify({ exit, out: b64(out), err: b64(err) });

/** Prompt com tudo o que quebraria se fosse interpolado no script. */
const PROMPT_DIFICIL = `- item 'um' "dois" $HOME \`whoami\` $(id) \\ ; rm -rf /tmp/nada\nsegunda linha\n\tterceira com acento: ação`;

/** Saída real de `claude -p --output-format json` (campos relevantes). */
const SAIDA_OK = JSON.stringify({
  type: "result",
  subtype: "success",
  is_error: false,
  result: "Pronto: li o README.",
  session_id: "0aaf3810-d79d-447c-907c-0a8a2e2d5034",
  num_turns: 3,
  duration_ms: 12345,
  total_cost_usd: 0.0123,
  usage: { input_tokens: 100, output_tokens: 50, cache_read_input_tokens: 2000, cache_creation_input_tokens: 300 },
});

/** Saída real quando falta autenticação: is_error true, subtype "success", código 1. */
const SAIDA_AUTH = JSON.stringify({
  type: "result",
  subtype: "success",
  is_error: true,
  result: "Authentication error · This may be a temporary network issue, please try again",
  session_id: "528cae32-f955-4681-b088-52bf35ab9973",
  num_turns: 1,
  duration_ms: 98,
  total_cost_usd: 0,
  usage: { input_tokens: 0, output_tokens: 0, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 },
});

describe("Claude Code: validação", () => {
  it("lista de modelos e padrão", () => {
    expect(CLAUDE_CODE_MODELOS).toEqual(["claude-sonnet-5-5", "claude-haiku-5-5", "claude-opus-5-5"]);
    expect(CLAUDE_CODE_PADRAO).toBe("claude-sonnet-5-5");
    expect(PASTA_JOBS).toBe("/mnt/project/.wdw/claude-code");
  });

  it("novoJobId gera cc- + 10 caracteres minúsculos ou dígitos", () => {
    const a = novoJobId();
    const b = novoJobId();
    expect(a).toMatch(/^cc-[a-z0-9]{10}$/);
    expect(b).toMatch(/^cc-[a-z0-9]{10}$/);
    expect(a).not.toBe(b);
  });

  it("recusa modelo fora da lista", () => {
    for (const modelo of ["claude-sonnet-4", "anthropic/claude-sonnet-5-5", "", "claude-haiku-5-5; rm -rf /"]) {
      expect(() => comandoIniciar({ jobId: JOB, modelo })).toThrow(/modelo/);
    }
    for (const modelo of CLAUDE_CODE_MODELOS) {
      expect(comandoIniciar({ jobId: JOB, modelo })).toContain(`--model ${modelo} `);
    }
  });

  it("recusa jobId inválido no iniciar e no status", () => {
    for (const jobId of ["cc-ABCDEFGHIJ", "cc-123", "cc-abc123def45", "abc123def4", "cc-abc123def4; ls", "../cc-abc123def4", "cc-abc12-def4"]) {
      expect(() => comandoIniciar({ jobId, modelo: CLAUDE_CODE_PADRAO })).toThrow(/jobId/);
      expect(() => comandoStatus(jobId)).toThrow(/jobId/);
    }
  });

  it("--resume só aparece com sessão, e sessão inválida é recusada", () => {
    expect(comandoIniciar({ jobId: JOB, modelo: CLAUDE_CODE_PADRAO })).not.toContain("--resume");
    expect(comandoIniciar({ jobId: JOB, modelo: CLAUDE_CODE_PADRAO, sessao: "0aaf3810-d79d-447c-907c-0a8a2e2d5034" })).toContain(
      "--resume 0aaf3810-d79d-447c-907c-0a8a2e2d5034 ",
    );
    for (const sessao of ["", "abc;rm", "abc def", "abc'x", "$(id)", "a".repeat(101)]) {
      expect(() => comandoIniciar({ jobId: JOB, modelo: CLAUDE_CODE_PADRAO, sessao })).toThrow(/sessão/);
    }
  });

  it("o script usa $WDW_CC_PROMPT, roda em segundo plano e grava .json, .err e .exit", () => {
    const script = comandoIniciar({ jobId: JOB, modelo: "claude-haiku-5-5" });
    expect(script).toContain(`"$WDW_CC_PROMPT"`);
    expect(script).toContain("IS_SANDBOX=1 claude -p");
    expect(script).toContain("--output-format json");
    expect(script).toContain("--dangerously-skip-permissions");
    expect(script).toContain("nohup setsid");
    expect(script).toContain(`mkdir -p '${PASTA_JOBS}'`);
    for (const ext of [".json", ".err", ".exit"]) expect(script).toContain(`${PASTA_JOBS}/${JOB}${ext}`);
    expect(script.trim().split("\n").at(-1)).toBe(`echo '${JOB}'`);
    expect(script).not.toContain("whoami");
    expect(script).not.toContain("segunda linha");
  });
});

describe("Claude Code: lerStatus", () => {
  it("exit nulo → rodando", () => {
    expect(lerStatus(linhaStatus(null))).toEqual({ status: "rodando" });
  });

  it("exit 0 + JSON com is_error false → concluido com os campos", () => {
    expect(lerStatus(linhaStatus("0", SAIDA_OK, "aviso qualquer"))).toEqual({
      status: "concluido",
      resposta: "Pronto: li o README.",
      sessao: "0aaf3810-d79d-447c-907c-0a8a2e2d5034",
      custoUsd: 0.0123,
      turnos: 3,
      duracaoMs: 12345,
      uso: { entrada: 100, saida: 50, cacheLido: 2000, cacheCriado: 300 },
    });
  });

  it("lê a última linha JSON mesmo com ruído antes, e decodifica UTF-8", () => {
    const saida = JSON.stringify({ ...JSON.parse(SAIDA_OK), result: "ação concluída — ok" });
    const r = lerStatus(`ruído do shell\n{"não": "é status"}\n${linhaStatus("0", saida)}\n`);
    expect(r.status).toBe("concluido");
    expect(r.resposta).toBe("ação concluída — ok");
  });

  it("exit ≠ 0 com JSON de erro → erro com o texto do result e a sessão", () => {
    const r = lerStatus(linhaStatus("1", SAIDA_AUTH, ""));
    expect(r.status).toBe("erro");
    expect(r.erro).toContain("Authentication error");
    expect(r.sessao).toBe("528cae32-f955-4681-b088-52bf35ab9973");
  });

  it("exit ≠ 0 sem JSON → erro com o fim do stderr", () => {
    const r = lerStatus(linhaStatus("1", "Error: unknown option", "ANTHROPIC_API_KEY ausente\n"));
    expect(r).toEqual({ status: "erro", erro: "ANTHROPIC_API_KEY ausente" });
  });

  it("exit 0 com JSON inválido → erro com o stderr", () => {
    expect(lerStatus(linhaStatus("0", "{meio json", "falha de rede"))).toEqual({ status: "erro", erro: "falha de rede" });
    expect(lerStatus(linhaStatus("0", "", "")).status).toBe("erro");
  });

  it("exit 0 com is_error true → erro com o result", () => {
    const r = lerStatus(linhaStatus("0", JSON.stringify({ ...JSON.parse(SAIDA_OK), is_error: true, result: "limite de turnos" })));
    expect(r.status).toBe("erro");
    expect(r.erro).toBe("limite de turnos");
  });

  it("erro sem result usa errors[] do claude, e sem nada usa o código", () => {
    const semResult = JSON.stringify({ type: "result", subtype: "error_during_execution", is_error: true, errors: ["deu ruim"] });
    expect(lerStatus(linhaStatus("1", semResult, "stderr")).erro).toBe("deu ruim");
    expect(lerStatus(linhaStatus("127", "", ""))).toEqual({ status: "erro", erro: "Claude Code saiu com código 127" });
  });

  it("stdout ilegível → erro, sem exceção", () => {
    expect(lerStatus("").status).toBe("erro");
    expect(lerStatus("bash: base64: command not found").status).toBe("erro");
    expect(lerStatus('{"exit":').status).toBe("erro");
    expect(lerStatus(JSON.stringify({ exit: "0", out: "%%%não-base64%%%", err: 5 })).status).toBe("erro");
    expect(() => lerStatus(undefined as unknown as string)).not.toThrow();
  });
});

describe("Claude Code: scripts no bash", () => {
  const podeRodar = spawnSync("bash", ["-c", "printf x | base64 -w0 && command -v setsid && command -v nohup"]).status === 0;
  const raiz = mkdtempSync(join(tmpdir(), "wdw-cc-"));
  const pasta = join(raiz, "jobs");
  const bin = join(raiz, "bin");
  const pastaDoRun = join(raiz, "run");
  afterAll(() => rmSync(raiz, { recursive: true, force: true }));

  // claude falso: devolve o prompt recebido, a pasta atual, IS_SANDBOX e os argumentos.
  mkdirSync(bin, { recursive: true });
  mkdirSync(pastaDoRun, { recursive: true });
  writeFileSync(
    join(bin, "claude"),
    `#!/usr/bin/env node
const args = process.argv.slice(2);
const prompt = args[args.indexOf("--") + 1];
if (process.env.FAKE_CC === "falha") {
  process.stdout.write("isto não é json");
  process.stderr.write("x".repeat(5000) + "FIM DO STDERR");
  process.exit(2);
}
setTimeout(() => {
  process.stdout.write(JSON.stringify({
    type: "result", subtype: "success", is_error: false, result: prompt, session_id: "sessao-falsa-1",
    num_turns: 1, duration_ms: 10, total_cost_usd: 0.001,
    usage: { input_tokens: 1, output_tokens: 2, cache_read_input_tokens: 3, cache_creation_input_tokens: 4 },
    cwd: process.cwd(), sandbox: process.env.IS_SANDBOX, args,
  }));
}, 800);
`,
  );
  chmodSync(join(bin, "claude"), 0o755);

  // Os scripts usam PASTA_JOBS fixo; no teste ele aponta para uma pasta temporária.
  const naPasta = (script: string) => script.replaceAll(PASTA_JOBS, pasta);
  const sh = (script: string, env: Record<string, string> = {}, cwd = raiz) =>
    spawnSync("bash", ["-c", script], { cwd, encoding: "utf8", env: { ...process.env, PATH: `${bin}:${process.env.PATH}`, ...env } });
  const esperarFim = async (jobId: string) => {
    for (let i = 0; i < 100; i++) {
      const r = lerStatus(sh(naPasta(comandoStatus(jobId))).stdout);
      if (r.status !== "rodando") return r;
      await new Promise((ok) => setTimeout(ok, 100));
    }
    throw new Error("job não terminou");
  };

  it.skipIf(!podeRodar)("status de job inexistente → exit null e campos vazios", () => {
    const r = sh(naPasta(comandoStatus("cc-0000000000")));
    expect(r.status).toBe(0);
    expect(JSON.parse(r.stdout)).toEqual({ exit: null, out: "", err: "" });
  });

  it.skipIf(!podeRodar)("inicia em segundo plano, retorna na hora e o prompt chega intacto pela variável de ambiente", async () => {
    const jobId = novoJobId();
    const script = naPasta(comandoIniciar({ jobId, modelo: "claude-haiku-5-5", sessao: "abc-123" }));
    expect(script).not.toContain(PROMPT_DIFICIL);
    const inicio = sh(script, { WDW_CC_PROMPT: PROMPT_DIFICIL }, pastaDoRun);
    expect(inicio.status, inicio.stderr).toBe(0);
    expect(inicio.stdout.trim()).toBe(jobId);
    expect(lerStatus(sh(naPasta(comandoStatus(jobId))).stdout)).toEqual({ status: "rodando" });

    const fim = await esperarFim(jobId);
    expect(fim.status).toBe("concluido");
    expect(fim.resposta).toBe(PROMPT_DIFICIL);
    expect(fim.sessao).toBe("sessao-falsa-1");
    expect(fim.uso).toEqual({ entrada: 1, saida: 2, cacheLido: 3, cacheCriado: 4 });

    const saida = JSON.parse(readFileSync(join(pasta, `${jobId}.json`), "utf8"));
    expect(saida.cwd).toBe(pastaDoRun);
    expect(saida.sandbox).toBe("1");
    expect(saida.args).toEqual([
      "-p",
      "--output-format",
      "json",
      "--dangerously-skip-permissions",
      "--model",
      "claude-haiku-5-5",
      "--resume",
      "abc-123",
      "--",
      PROMPT_DIFICIL,
    ]);
    expect(readFileSync(join(pasta, `${jobId}.exit`), "utf8").trim()).toBe("0");
  });

  it.skipIf(!podeRodar)("claude que falha sem JSON → erro com os últimos 4000 bytes do stderr", async () => {
    const jobId = novoJobId();
    const inicio = sh(naPasta(comandoIniciar({ jobId, modelo: CLAUDE_CODE_PADRAO })), { WDW_CC_PROMPT: "qualquer", FAKE_CC: "falha" }, pastaDoRun);
    expect(inicio.status, inicio.stderr).toBe(0);
    const fim = await esperarFim(jobId);
    expect(fim.status).toBe("erro");
    expect(fim.erro?.endsWith("FIM DO STDERR")).toBe(true);
    expect(fim.erro?.length).toBe(4000);
  });

  it.skipIf(!podeRodar)("processo que sumiu sem gravar .exit → erro de job perdido", () => {
    const jobId = novoJobId();
    mkdirSync(pasta, { recursive: true });
    // pid que não existe (um processo que terminou pode virar zumbi se ninguém o recolhe, e zumbi responde a kill -0)
    const morto = spawnSync("bash", ["-c", "p=$(( $(cat /proc/sys/kernel/pid_max) - 7 )); while kill -0 $p 2>/dev/null; do p=$((p-1)); done; echo $p"], { encoding: "utf8" }).stdout.trim();
    writeFileSync(join(pasta, `${jobId}.pid`), `${morto}\n`);
    const fim = lerStatus(sh(naPasta(comandoStatus(jobId))).stdout);
    expect(fim.status).toBe("erro");
    expect(fim.erro).toContain("parou sem terminar");
  });

  it.skipIf(!podeRodar)("pid de outro processo (reaproveitado depois de reiniciar) → erro de job perdido", () => {
    const jobId = novoJobId();
    mkdirSync(pasta, { recursive: true });
    const outro = spawnSync("bash", ["-c", "sleep 30 > /dev/null 2>&1 & echo $!"], { encoding: "utf8" }).stdout.trim();
    try {
      writeFileSync(join(pasta, `${jobId}.pid`), `${outro}\n`);
      const fim = lerStatus(sh(naPasta(comandoStatus(jobId))).stdout);
      expect(fim.status).toBe("erro");
      expect(fim.erro).toContain("parou sem terminar");
    } finally {
      spawnSync("kill", [outro]);
    }
  });
});
