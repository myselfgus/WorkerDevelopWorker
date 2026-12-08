import { describe, expect, it } from "vitest";
import type { z } from "zod";
import { blocoDeArquivo, MemoriaArquivos, memoriaSchema, prefixoMemoria, type ComandoMemoria } from "../src/agents/memoria";

/** R2 falso em memória (Map). `pagina` limita o tamanho de cada página do list, para testar o cursor. */
class R2Falso {
  readonly dados = new Map<string, string>();
  chamadas = 0;
  constructor(private readonly pagina = 1000) {}

  private objeto(key: string, v: string) {
    const bytes = new TextEncoder().encode(v);
    return { key, size: bytes.byteLength, text: async () => v, arrayBuffer: async () => bytes.slice().buffer };
  }
  async get(key: string) {
    this.chamadas++;
    const v = this.dados.get(key);
    return v === undefined ? null : this.objeto(key, v);
  }
  async head(key: string) {
    this.chamadas++;
    const v = this.dados.get(key);
    return v === undefined ? null : this.objeto(key, v);
  }
  async put(key: string, valor: string | ArrayBuffer) {
    this.chamadas++;
    this.dados.set(key, typeof valor === "string" ? valor : new TextDecoder().decode(valor));
  }
  async delete(keys: string | string[]) {
    this.chamadas++;
    for (const k of Array.isArray(keys) ? keys : [keys]) this.dados.delete(k);
  }
  async list({ prefix = "", cursor, limit = 1000 }: { prefix?: string; cursor?: string; limit?: number }) {
    this.chamadas++;
    const todas = [...this.dados.keys()].filter((k) => k.startsWith(prefix)).sort();
    const inicio = cursor ? Number(cursor) : 0;
    const fim = inicio + Math.min(limit, this.pagina);
    const objects = todas.slice(inicio, fim).map((k) => this.objeto(k, this.dados.get(k)!));
    return fim < todas.length ? { objects, truncated: true, cursor: String(fim) } : { objects, truncated: false };
  }
}

const SLUG = "meu-projeto";
const P = "projects/meu-projeto/memoria/";

function nova(pagina?: number) {
  const r2 = new R2Falso(pagina);
  const m = new MemoriaArquivos(r2 as unknown as R2Bucket, SLUG);
  return { r2, m };
}

describe("prefixo e esquema", () => {
  it("prefixo da memória do projeto", () => {
    expect(prefixoMemoria(SLUG)).toBe(P);
  });

  it("slug inválido é recusado", () => {
    expect(() => new MemoriaArquivos(new R2Falso() as unknown as R2Bucket, "../x")).toThrow();
  });

  it("esquema aceita os seis comandos e recusa o resto", () => {
    const view: ComandoMemoria = memoriaSchema.parse({ command: "view", path: "/memories", view_range: [1, -1] });
    expect(view).toEqual({ command: "view", path: "/memories", view_range: [1, -1] });
    expect(memoriaSchema.safeParse({ command: "rename", old_path: "/memories/a", new_path: "/memories/b" }).success).toBe(true);
    expect(memoriaSchema.safeParse({ command: "insert", path: "/memories/a", insert_line: 0, insert_text: "x" }).success).toBe(true);
    expect(memoriaSchema.safeParse({ command: "view", path: "/memories", view_range: [1, 2, 3] }).success).toBe(false);
    expect(memoriaSchema.safeParse({ command: "insert", path: "/memories/a", insert_line: 1.5, insert_text: "x" }).success).toBe(false);
    expect(memoriaSchema.safeParse({ command: "apagar_tudo", path: "/memories" }).success).toBe(false);
    // Em tipo: a saída do esquema serve como ComandoMemoria.
    const confere = (c: z.output<typeof memoriaSchema>): ComandoMemoria => c;
    expect(confere).toBeTypeOf("function");
  });
});

describe("validação de caminho", () => {
  const ruins = [
    "/memories/../x",
    "/memories/a/../../x",
    "/memories/%2e%2e/x",
    "/memories/%2E%2E/x",
    "/memories/a%2fb",
    "/memories\\x",
    "/memories/a\\..\\x",
    "/memories/a\0b",
    "/memories//x",
    "/memories/./x",
    "/other",
    "/memoriesx",
    "memories/x",
    "",
  ];

  it("recusa com Erro e sem tocar no R2", async () => {
    const { r2, m } = nova();
    for (const path of ruins) {
      for (const c of [
        { command: "view", path },
        { command: "create", path, file_text: "x" },
        { command: "str_replace", path, old_str: "a", new_str: "b" },
        { command: "insert", path, insert_line: 0, insert_text: "x" },
        { command: "delete", path },
        { command: "rename", old_path: path, new_path: "/memories/b.md" },
        { command: "rename", old_path: "/memories/b.md", new_path: path },
      ] as ComandoMemoria[]) {
        const r = await m.executar(c);
        expect(r, `${c.command} ${JSON.stringify(path)}`).toMatch(/^Erro:/);
      }
    }
    expect(r2.chamadas).toBe(0);
    expect(r2.dados.size).toBe(0);
  });

  it("ler e gravar também recusam nomes fora da pasta", async () => {
    const { r2, m } = nova();
    await expect(m.ler("../segredo")).rejects.toThrow(/^Erro:/);
    await expect(m.gravar("a/../../x", "t")).rejects.toThrow(/^Erro:/);
    expect(r2.chamadas).toBe(0);
  });
});

describe("comandos", () => {
  it("create grava na chave do projeto e view mostra linhas numeradas", async () => {
    const { r2, m } = nova();
    expect(await m.executar({ command: "create", path: "/memories/notas.md", file_text: "linha um\nlinha dois\n" })).toBe("Arquivo criado: /memories/notas.md");
    expect(r2.dados.get(`${P}notas.md`)).toBe("linha um\nlinha dois\n");
    const r = await m.executar({ command: "view", path: "/memories/notas.md" });
    expect(r).toBe("Conteúdo de /memories/notas.md com números de linha:\n     1\tlinha um\n     2\tlinha dois");
  });

  it("create de arquivo que já existe falha sem mudar nada", async () => {
    const { r2, m } = nova();
    await m.executar({ command: "create", path: "/memories/a.md", file_text: "original" });
    const r = await m.executar({ command: "create", path: "/memories/a.md", file_text: "outro" });
    expect(r).toMatch(/^Erro: .*já existe/);
    expect(r2.dados.get(`${P}a.md`)).toBe("original");
  });

  it("create acima de 100.000 caracteres é recusado", async () => {
    const { r2, m } = nova();
    expect(await m.executar({ command: "create", path: "/memories/grande.md", file_text: "x".repeat(100_001) })).toMatch(/^Erro:/);
    expect(r2.dados.size).toBe(0);
    expect(await m.executar({ command: "create", path: "/memories/limite.md", file_text: "x".repeat(100_000) })).toMatch(/^Arquivo criado/);
  });

  it("str_replace: 0 vezes, 2 vezes e 1 vez", async () => {
    const { r2, m } = nova();
    await m.executar({ command: "create", path: "/memories/v.md", file_text: "x = 1\ny = 2\nx = 1\n" });
    const zero = await m.executar({ command: "str_replace", path: "/memories/v.md", old_str: "z = 9", new_str: "w" });
    expect(zero).toMatch(/^Erro: .*0 vezes/);
    const duas = await m.executar({ command: "str_replace", path: "/memories/v.md", old_str: "x = 1", new_str: "w" });
    expect(duas).toMatch(/^Erro: .*2 vezes.*linhas 1, 3/);
    expect(r2.dados.get(`${P}v.md`)).toBe("x = 1\ny = 2\nx = 1\n");
    const uma = await m.executar({ command: "str_replace", path: "/memories/v.md", old_str: "y = 2", new_str: "y = $& $1 3" });
    expect(uma).toBe("Arquivo editado: /memories/v.md");
    expect(r2.dados.get(`${P}v.md`)).toBe("x = 1\ny = $& $1 3\nx = 1\n");
  });

  it("str_replace conta ocorrências sobrepostas e não passa de 100.000", async () => {
    const { m } = nova();
    await m.executar({ command: "create", path: "/memories/s.md", file_text: "aaa" });
    expect(await m.executar({ command: "str_replace", path: "/memories/s.md", old_str: "aa", new_str: "b" })).toMatch(/2 vezes/);
    expect(await m.executar({ command: "str_replace", path: "/memories/s.md", old_str: "aaa", new_str: "y".repeat(100_001) })).toMatch(/^Erro: .*100000/);
    expect(await m.executar({ command: "str_replace", path: "/memories/nada.md", old_str: "a", new_str: "b" })).toMatch(/^Erro: .*não existe/);
  });

  it("insert na linha 0, no fim e linha inválida", async () => {
    const { r2, m } = nova();
    await m.executar({ command: "create", path: "/memories/l.md", file_text: "b\nc\n" });
    expect(await m.executar({ command: "insert", path: "/memories/l.md", insert_line: 0, insert_text: "a\n" })).toBe("Texto inserido no começo de /memories/l.md");
    expect(r2.dados.get(`${P}l.md`)).toBe("a\nb\nc\n");
    expect(await m.executar({ command: "insert", path: "/memories/l.md", insert_line: 3, insert_text: "d" })).toMatch(/^Texto inserido/);
    expect(r2.dados.get(`${P}l.md`)).toBe("a\nb\nc\nd\n");
    expect(await m.executar({ command: "insert", path: "/memories/l.md", insert_line: 5, insert_text: "x" })).toMatch(/^Erro: insert_line 5 .*4 linhas/);
    expect(await m.executar({ command: "insert", path: "/memories/l.md", insert_line: -1, insert_text: "x" })).toMatch(/^Erro:/);
    expect(r2.dados.get(`${P}l.md`)).toBe("a\nb\nc\nd\n");
  });

  it("delete de pasta apaga tudo dentro dela; delete da raiz é recusado", async () => {
    const { r2, m } = nova(2);
    await m.executar({ command: "create", path: "/memories/runs/a.md", file_text: "a" });
    await m.executar({ command: "create", path: "/memories/runs/b.md", file_text: "b" });
    await m.executar({ command: "create", path: "/memories/runs/x/c.md", file_text: "c" });
    await m.executar({ command: "create", path: "/memories/runsx.md", file_text: "fica" });
    expect(await m.executar({ command: "delete", path: "/memories/runs" })).toBe("Pasta apagada: /memories/runs (3 arquivos)");
    expect([...r2.dados.keys()]).toEqual([`${P}runsx.md`]);
    expect(await m.executar({ command: "delete", path: "/memories/runs" })).toMatch(/^Erro: .*não existe/);
    expect(await m.executar({ command: "delete", path: "/memories" })).toMatch(/^Erro: .*raiz/);
    expect(await m.executar({ command: "delete", path: "/memories/" })).toMatch(/^Erro: .*raiz/);
    expect(await m.executar({ command: "delete", path: "/memories/runsx.md" })).toBe("Arquivo apagado: /memories/runsx.md");
    expect(r2.dados.size).toBe(0);
  });

  it("rename não sobrescreve, move arquivo e pasta, recusa a raiz", async () => {
    const { r2, m } = nova();
    await m.executar({ command: "create", path: "/memories/a.md", file_text: "A" });
    await m.executar({ command: "create", path: "/memories/b.md", file_text: "B" });
    expect(await m.executar({ command: "rename", old_path: "/memories/a.md", new_path: "/memories/b.md" })).toMatch(/^Erro: .*já existe/);
    expect(r2.dados.get(`${P}a.md`)).toBe("A");
    expect(r2.dados.get(`${P}b.md`)).toBe("B");

    expect(await m.executar({ command: "rename", old_path: "/memories/a.md", new_path: "/memories/notas/c.md" })).toBe("Renomeado: /memories/a.md → /memories/notas/c.md");
    expect(r2.dados.has(`${P}a.md`)).toBe(false);
    expect(r2.dados.get(`${P}notas/c.md`)).toBe("A");

    expect(await m.executar({ command: "rename", old_path: "/memories/notas", new_path: "/memories/arquivo/notas" })).toBe("Pasta renomeada: /memories/notas → /memories/arquivo/notas (1 arquivo)");
    expect(r2.dados.get(`${P}arquivo/notas/c.md`)).toBe("A");
    expect(r2.dados.has(`${P}notas/c.md`)).toBe(false);

    expect(await m.executar({ command: "rename", old_path: "/memories/arquivo", new_path: "/memories/b.md" })).toMatch(/^Erro: .*já existe/);
    expect(await m.executar({ command: "rename", old_path: "/memories/arquivo", new_path: "/memories/arquivo/dentro" })).toMatch(/^Erro:/);
    expect(await m.executar({ command: "rename", old_path: "/memories", new_path: "/memories/novo" })).toMatch(/^Erro: .*raiz/);
    expect(await m.executar({ command: "rename", old_path: "/memories/b.md", new_path: "/memories" })).toMatch(/^Erro: .*raiz/);
    expect(await m.executar({ command: "rename", old_path: "/memories/nada.md", new_path: "/memories/z.md" })).toMatch(/^Erro: .*não existe/);
    expect([...r2.dados.keys()].sort()).toEqual([`${P}arquivo/notas/c.md`, `${P}b.md`]);
  });

  it("view de pasta lista até 2 níveis com tamanho em bytes", async () => {
    const { m } = nova(2);
    expect(await m.executar({ command: "view", path: "/memories" })).toBe("Arquivos e pastas até 2 níveis abaixo de /memories (tamanho em bytes; pastas terminam com /):\n0\t/memories");
    await m.executar({ command: "create", path: "/memories/projeto.md", file_text: "12345" });
    await m.executar({ command: "create", path: "/memories/runs/r1.md", file_text: "abc" });
    await m.executar({ command: "create", path: "/memories/runs/velhos/r0.md", file_text: "xy" });
    await m.executar({ command: "create", path: "/memories/runs/velhos/fundo/z.md", file_text: "z" });
    await m.executar({ command: "create", path: "/memories/ç.md", file_text: "ã" });
    const raiz = await m.executar({ command: "view", path: "/memories" });
    expect(raiz.split("\n")).toEqual([
      "Arquivos e pastas até 2 níveis abaixo de /memories (tamanho em bytes; pastas terminam com /):",
      "13\t/memories",
      "5\t/memories/projeto.md",
      "6\t/memories/runs/",
      "3\t/memories/runs/r1.md",
      "3\t/memories/runs/velhos/",
      "2\t/memories/ç.md",
    ]);
    const runs = await m.executar({ command: "view", path: "/memories/runs/" });
    expect(runs.split("\n").slice(1)).toEqual(["6\t/memories/runs", "3\t/memories/runs/r1.md", "3\t/memories/runs/velhos/", "1\t/memories/runs/velhos/fundo/", "2\t/memories/runs/velhos/r0.md"]);
    expect(await m.executar({ command: "view", path: "/memories/nada" })).toBe("Erro: /memories/nada não existe");
  });

  it("view_range e corte em 20.000 caracteres", async () => {
    const { m } = nova();
    await m.executar({ command: "create", path: "/memories/c.md", file_text: "um\ndois\ntrês\nquatro\ncinco\n" });
    const corpo = async (view_range?: [number, number]) => (await m.executar({ command: "view", path: "/memories/c.md", view_range })).split("\n").slice(1);
    expect(await corpo([2, 3])).toEqual(["     2\tdois", "     3\ttrês"]);
    expect(await corpo([4, -1])).toEqual(["     4\tquatro", "     5\tcinco"]);
    expect(await corpo([5, 99])).toEqual(["     5\tcinco"]);
    for (const ruim of [[0, 2], [3, 2], [6, -1], [1, -2]] as [number, number][]) {
      expect(await m.executar({ command: "view", path: "/memories/c.md", view_range: ruim })).toMatch(/^Erro: view_range/);
    }

    const linhas = Array.from({ length: 3000 }, (_, i) => `linha ${String(i + 1).padStart(4, "0")}`);
    await m.executar({ command: "create", path: "/memories/longo.md", file_text: linhas.join("\n") });
    const r = await m.executar({ command: "view", path: "/memories/longo.md" });
    const partes = r.split("\n");
    const conteudo = partes.slice(1, -1).join("\n");
    expect(conteudo.length).toBeLessThanOrEqual(20_000);
    expect(partes[1]).toBe("     1\tlinha 0001");
    const ultima = Number(partes[partes.length - 2].trim().split("\t")[0]);
    expect(ultima).toBeLessThan(3000);
    expect(partes[partes.length - 1]).toBe(`[saída cortada em 20000 caracteres: linhas 1 a ${ultima} de 3000; para o resto, use view_range [${ultima + 1}, -1]]`);
  });

  it("blocoDeArquivo lê e grava o arquivo da memória", async () => {
    const { r2, m } = nova();
    const estado = blocoDeArquivo(m, "estado.md");
    expect(await estado.get()).toBeNull();
    await estado.set("run ativo: r1");
    expect(r2.dados.get(`${P}estado.md`)).toBe("run ativo: r1");
    expect(await estado.get()).toBe("run ativo: r1");
    expect(await m.executar({ command: "view", path: "/memories/estado.md" })).toContain("     1\trun ativo: r1");
    await estado.set("run ativo: r2");
    expect(await m.ler("estado.md")).toBe("run ativo: r2");
  });
});

describe("memória: entrada plana (modelos que não são Claude)", () => {
  it("converte comandos completos e recusa os incompletos sem lançar", async () => {
    const { paraComando } = await import("../src/agents/memoria");
    expect(paraComando({ command: "view", path: "/memories" })).toEqual({ command: "view", path: "/memories" });
    expect(paraComando({ command: "str_replace", path: "/memories/a.md", old_str: "x" })).toEqual({
      command: "str_replace",
      path: "/memories/a.md",
      old_str: "x",
      new_str: "",
    });
    expect(paraComando({ command: "create", path: "/memories/a.md" })).toMatch(/^Erro: comando create/);
    expect(paraComando({ command: "rename", old_path: "/memories/a.md" })).toMatch(/^Erro: comando rename/);
  });
});
