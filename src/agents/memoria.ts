import { z } from "zod";
import { requireSlug } from "../lib/ids";

/**
 * Memória do projeto em arquivos no R2, em `projects/<slug>/memoria/`.
 * O modelo enxerga essa pasta como `/memories` (mesmas operações da ferramenta
 * `memory_20250818` da Anthropic). Os blocos de contexto (`projeto.md`, `estado.md`)
 * usam `ler`/`gravar` pelo nome relativo à pasta.
 */

/** Raiz que o modelo enxerga. */
const RAIZ = "/memories";
/** Tamanho máximo de um arquivo de memória, em caracteres. */
const MAX_ARQUIVO = 100_000;
/** Máximo de caracteres do conteúdo devolvido por um `view` de arquivo. */
const MAX_VIEW = 20_000;
/** Tamanho máximo do caminho recebido do modelo. */
const MAX_CAMINHO = 512;
/** O R2 apaga no máximo 1.000 chaves por chamada. */
const LOTE_DELETE = 1000;

/** Entrada da ferramenta de memória (igual à de `memory_20250818`). */
export type ComandoMemoria =
  | { command: "view"; path: string; view_range?: [number, number] }
  | { command: "create"; path: string; file_text: string }
  | { command: "str_replace"; path: string; old_str: string; new_str: string }
  | { command: "insert"; path: string; insert_line: number; insert_text: string }
  | { command: "delete"; path: string }
  | { command: "rename"; old_path: string; new_path: string };

const caminho = z.string().describe("Caminho começando com /memories, ex.: /memories/runs/abc.md");

/** Esquema da mesma entrada, para a ferramenta comum (modelos que não são Claude). */
export const memoriaSchema = z.discriminatedUnion("command", [
  z.object({
    command: z.literal("view"),
    path: caminho,
    // Lista de 2 números em vez de tupla: o JSON Schema de tupla (items como lista) não é aceito por todo provedor.
    view_range: z
      .array(z.number().int())
      .length(2)
      .transform((v) => v as [number, number])
      .optional()
      .describe("[início, fim] das linhas, contando de 1; fim -1 = até o fim"),
  }),
  z.object({ command: z.literal("create"), path: caminho, file_text: z.string().describe("Conteúdo do arquivo novo") }),
  z.object({
    command: z.literal("str_replace"),
    path: caminho,
    old_str: z.string().describe("Texto exato que aparece uma única vez no arquivo"),
    new_str: z.string().describe("Texto que entra no lugar"),
  }),
  z.object({
    command: z.literal("insert"),
    path: caminho,
    insert_line: z.number().int().describe("Inserir depois desta linha (0 = no começo)"),
    insert_text: z.string().describe("Texto a inserir"),
  }),
  z.object({ command: z.literal("delete"), path: caminho }),
  z.object({ command: z.literal("rename"), old_path: caminho, new_path: caminho }),
]);

/**
 * Mesmos comandos num objeto só, para modelos que não são Claude: o Gemini e outros pedem um objeto na raiz
 * do schema das ferramentas (memoriaSchema vira oneOf na raiz). `paraComando` confere e converte.
 */
export const memoriaSchemaPlano = z.object({
  command: z.enum(["view", "create", "str_replace", "insert", "delete", "rename"]),
  path: z.string().optional().describe("Caminho sob /memories (todos os comandos menos rename)"),
  view_range: z.array(z.number().int()).optional().describe("view: [início, fim] das linhas, contando de 1; fim -1 = até o fim"),
  file_text: z.string().optional().describe("create: conteúdo do arquivo novo"),
  old_str: z.string().optional().describe("str_replace: texto exato que aparece uma única vez no arquivo"),
  new_str: z.string().optional().describe("str_replace: texto que entra no lugar"),
  insert_line: z.number().int().optional().describe("insert: inserir depois desta linha (0 = no começo)"),
  insert_text: z.string().optional().describe("insert: texto a inserir"),
  old_path: z.string().optional().describe("rename: caminho atual"),
  new_path: z.string().optional().describe("rename: caminho novo"),
});

/** Converte a entrada plana em ComandoMemoria, ou devolve a mensagem `Erro:` com o que falta. */
export function paraComando(entrada: z.infer<typeof memoriaSchemaPlano>): ComandoMemoria | string {
  const lido = memoriaSchema.safeParse({ new_str: entrada.command === "str_replace" ? "" : undefined, ...entrada });
  if (lido.success) return lido.data as ComandoMemoria;
  const campos = lido.error.issues.map((i) => i.path.join(".") || i.message).join(", ");
  return `Erro: comando ${entrada.command} incompleto ou inválido (${campos})`;
}

/** Prefixo das chaves da memória de um projeto no R2. */
export function prefixoMemoria(slug: string): string {
  return `projects/${slug}/memoria/`;
}

/** Caminho já validado: como o modelo escreve e relativo à pasta da memória ("" = raiz). */
type Caminho = { modelo: string; rel: string };

/** Valida o caminho do modelo. Devolve o caminho ou uma mensagem `Erro:`. Não toca no R2. */
function lerCaminho(path: unknown): Caminho | string {
  if (typeof path !== "string" || !path) return "Erro: caminho vazio; use /memories ou /memories/<arquivo>";
  if (path.length > MAX_CAMINHO) return `Erro: caminho com mais de ${MAX_CAMINHO} caracteres`;
  const mostrar = JSON.stringify(path);
  if (path.includes("\0")) return `Erro: caminho inválido ${mostrar}: caractere nulo`;
  if (path.includes("\\")) return `Erro: caminho inválido ${mostrar}: barra invertida não é aceita`;
  if (/%(2e|2f|5c|00)/i.test(path)) return `Erro: caminho inválido ${mostrar}: sequência codificada (%2e, %2f, %5c, %00) não é aceita`;
  // Uma barra no fim é aceita (/memories/runs/ = /memories/runs).
  const p = path.length > 1 && path.endsWith("/") ? path.slice(0, -1) : path;
  if (p === RAIZ) return { modelo: RAIZ, rel: "" };
  if (!p.startsWith(`${RAIZ}/`)) return `Erro: caminho inválido ${mostrar}: precisa ser /memories ou começar com /memories/`;
  const rel = p.slice(RAIZ.length + 1);
  if (rel.split("/").some((parte) => parte === "" || parte === "." || parte === "..")) {
    return `Erro: caminho inválido ${mostrar}: sem "..", "." ou "//"`;
  }
  return { modelo: `${RAIZ}/${rel}`, rel };
}

/** Linhas de um texto; a quebra de linha final não conta como linha a mais. */
function dividir(texto: string): { linhas: string[]; quebraFinal: boolean } {
  if (!texto) return { linhas: [], quebraFinal: false };
  const quebraFinal = texto.endsWith("\n");
  return { linhas: (quebraFinal ? texto.slice(0, -1) : texto).split("\n"), quebraFinal };
}

/** Posições de `trecho` em `texto`, contando sobreposições (para saber se é único). */
function posicoes(texto: string, trecho: string): number[] {
  const achadas: number[] = [];
  for (let i = texto.indexOf(trecho); i !== -1; i = texto.indexOf(trecho, i + 1)) achadas.push(i);
  return achadas;
}

function linhaDaPosicao(texto: string, posicao: number): number {
  let linha = 1;
  for (let i = 0; i < posicao; i++) if (texto.charCodeAt(i) === 10) linha++;
  return linha;
}

function arquivos(n: number) {
  return n === 1 ? "1 arquivo" : `${n} arquivos`;
}

function erroTamanho(modelo: string, tamanho: number) {
  return `Erro: ${modelo} ficaria com ${tamanho} caracteres; o máximo é ${MAX_ARQUIVO}`;
}

/** Arquivos da memória de um projeto no R2. */
export class MemoriaArquivos {
  private readonly prefixo: string;

  constructor(private readonly bucket: R2Bucket, slug: string) {
    this.prefixo = prefixoMemoria(requireSlug(slug));
  }

  /** Lê um arquivo pelo nome relativo à pasta da memória (ex.: "estado.md"). `null` se não existe. */
  async ler(nome: string): Promise<string | null> {
    const c = this.caminhoDoNome(nome);
    const objeto = await this.bucket.get(this.chave(c.rel));
    return objeto ? objeto.text() : null;
  }

  /** Grava (cria ou substitui) um arquivo pelo nome relativo à pasta da memória. */
  async gravar(nome: string, texto: string): Promise<void> {
    const c = this.caminhoDoNome(nome);
    if (texto.length > MAX_ARQUIVO) throw new Error(erroTamanho(c.modelo, texto.length));
    await this.bucket.put(this.chave(c.rel), texto);
  }

  /** Executa um comando da ferramenta de memória. Sempre devolve texto; erros começam com `Erro:`. */
  async executar(c: ComandoMemoria): Promise<string> {
    try {
      switch (c.command) {
        case "view":
          return await this.view(c.path, c.view_range);
        case "create":
          return await this.create(c.path, c.file_text);
        case "str_replace":
          return await this.strReplace(c.path, c.old_str, c.new_str);
        case "insert":
          return await this.insert(c.path, c.insert_line, c.insert_text);
        case "delete":
          return await this.delete(c.path);
        case "rename":
          return await this.rename(c.old_path, c.new_path);
        default:
          return `Erro: comando desconhecido ${JSON.stringify((c as { command?: unknown }).command)}; use view, create, str_replace, insert, delete ou rename`;
      }
    } catch (e) {
      return `Erro: ${e instanceof Error ? e.message : String(e)}`;
    }
  }

  // ── comandos ────────────────────────────────────────────────────

  private async view(path: string, intervalo?: [number, number]): Promise<string> {
    const c = lerCaminho(path);
    if (typeof c === "string") return c;
    if (c.rel) {
      const objeto = await this.bucket.get(this.chave(c.rel));
      if (objeto) return this.mostrarArquivo(c.modelo, await objeto.text(), intervalo);
    }
    const objetos = await this.listar(c.rel);
    if (!c.rel || objetos.length) return this.mostrarPasta(c, objetos);
    return `Erro: ${c.modelo} não existe`;
  }

  private async create(path: string, texto: string): Promise<string> {
    const c = lerCaminho(path);
    if (typeof c === "string") return c;
    if (!c.rel) return `Erro: ${RAIZ} é a pasta raiz; dê um nome de arquivo, ex.: ${RAIZ}/notas.md`;
    if (typeof texto !== "string") return "Erro: file_text precisa ser texto";
    if (texto.length > MAX_ARQUIVO) return erroTamanho(c.modelo, texto.length);
    if (await this.bucket.head(this.chave(c.rel))) {
      return `Erro: ${c.modelo} já existe; para mudar use str_replace ou insert (ou delete antes)`;
    }
    if (await this.existePasta(c.rel)) return `Erro: ${c.modelo} é uma pasta`;
    await this.bucket.put(this.chave(c.rel), texto);
    return `Arquivo criado: ${c.modelo}`;
  }

  private async strReplace(path: string, antigo: string, novo: string | undefined): Promise<string> {
    const c = lerCaminho(path);
    if (typeof c === "string") return c;
    if (!c.rel) return `Erro: ${RAIZ} é uma pasta`;
    if (typeof antigo !== "string" || !antigo) return "Erro: old_str vazio";
    // A Anthropic permite omitir new_str (apaga old_str).
    const troca = typeof novo === "string" ? novo : "";
    const objeto = await this.bucket.get(this.chave(c.rel));
    if (!objeto) return this.naoEArquivo(c);
    const texto = await objeto.text();
    const achadas = posicoes(texto, antigo);
    if (achadas.length === 0) return `Erro: old_str não aparece em ${c.modelo} (0 vezes); nada foi trocado`;
    if (achadas.length > 1) {
      const linhas = [...new Set(achadas.map((p) => linhaDaPosicao(texto, p)))].join(", ");
      return `Erro: old_str aparece ${achadas.length} vezes em ${c.modelo} (linhas ${linhas}); precisa aparecer exatamente 1 vez, inclua mais texto em volta; nada foi trocado`;
    }
    // Troca por fatias: String.replace interpretaria "$&", "$1" etc. em new_str.
    const resultado = texto.slice(0, achadas[0]) + troca + texto.slice(achadas[0] + antigo.length);
    if (resultado.length > MAX_ARQUIVO) return erroTamanho(c.modelo, resultado.length);
    await this.bucket.put(this.chave(c.rel), resultado);
    return `Arquivo editado: ${c.modelo}`;
  }

  private async insert(path: string, depoisDe: number, inserir: string): Promise<string> {
    const c = lerCaminho(path);
    if (typeof c === "string") return c;
    if (!c.rel) return `Erro: ${RAIZ} é uma pasta`;
    if (typeof inserir !== "string") return "Erro: insert_text precisa ser texto";
    if (!Number.isInteger(depoisDe)) return `Erro: insert_line ${JSON.stringify(depoisDe)} precisa ser um número inteiro`;
    const objeto = await this.bucket.get(this.chave(c.rel));
    if (!objeto) return this.naoEArquivo(c);
    const { linhas, quebraFinal } = dividir(await objeto.text());
    if (depoisDe < 0 || depoisDe > linhas.length) {
      return `Erro: insert_line ${depoisDe} inválida; ${c.modelo} tem ${linhas.length} linhas (use de 0 a ${linhas.length})`;
    }
    const novas = (inserir.endsWith("\n") ? inserir.slice(0, -1) : inserir).split("\n");
    const resultado = [...linhas.slice(0, depoisDe), ...novas, ...linhas.slice(depoisDe)].join("\n") + (quebraFinal ? "\n" : "");
    if (resultado.length > MAX_ARQUIVO) return erroTamanho(c.modelo, resultado.length);
    await this.bucket.put(this.chave(c.rel), resultado);
    return depoisDe === 0 ? `Texto inserido no começo de ${c.modelo}` : `Texto inserido em ${c.modelo} depois da linha ${depoisDe}`;
  }

  private async delete(path: string): Promise<string> {
    const c = lerCaminho(path);
    if (typeof c === "string") return c;
    if (!c.rel) return `Erro: a raiz ${RAIZ} não pode ser apagada`;
    const chave = this.chave(c.rel);
    if (await this.bucket.head(chave)) {
      await this.bucket.delete(chave);
      return `Arquivo apagado: ${c.modelo}`;
    }
    const chaves = (await this.listar(c.rel)).map((o) => o.key);
    if (!chaves.length) return `Erro: ${c.modelo} não existe`;
    await this.apagarChaves(chaves);
    return `Pasta apagada: ${c.modelo} (${arquivos(chaves.length)})`;
  }

  private async rename(pathAntigo: string, pathNovo: string): Promise<string> {
    const de = lerCaminho(pathAntigo);
    if (typeof de === "string") return de;
    const para = lerCaminho(pathNovo);
    if (typeof para === "string") return para;
    if (!de.rel) return `Erro: a raiz ${RAIZ} não pode ser renomeada`;
    if (!para.rel) return `Erro: o destino não pode ser a raiz ${RAIZ}`;
    if (de.rel === para.rel) return "Erro: origem e destino são o mesmo caminho";
    if (para.rel.startsWith(`${de.rel}/`)) return `Erro: ${para.modelo} fica dentro de ${de.modelo}`;
    if ((await this.bucket.head(this.chave(para.rel))) || (await this.existePasta(para.rel))) {
      return `Erro: ${para.modelo} já existe; rename não sobrescreve`;
    }
    const chaveAntiga = this.chave(de.rel);
    const arquivo = await this.bucket.get(chaveAntiga);
    if (arquivo) {
      await this.copiar(arquivo, this.chave(para.rel));
      await this.bucket.delete(chaveAntiga);
      return `Renomeado: ${de.modelo} → ${para.modelo}`;
    }
    const objetos = await this.listar(de.rel);
    if (!objetos.length) return `Erro: ${de.modelo} não existe`;
    const origem = this.pasta(de.rel);
    const destino = this.pasta(para.rel);
    for (const o of objetos) {
      const corpo = await this.bucket.get(o.key);
      if (corpo) await this.copiar(corpo, destino + o.key.slice(origem.length));
    }
    await this.apagarChaves(objetos.map((o) => o.key));
    return `Pasta renomeada: ${de.modelo} → ${para.modelo} (${arquivos(objetos.length)})`;
  }

  // ── apresentação ────────────────────────────────────────────────

  private mostrarArquivo(modelo: string, texto: string, intervalo?: [number, number]): string {
    const cabecalho = `Conteúdo de ${modelo} com números de linha:`;
    const { linhas } = dividir(texto);
    const total = linhas.length;
    if (!total) return `${cabecalho}\n(arquivo vazio)`;
    let inicio = 1;
    let fim = total;
    if (intervalo) {
      const [a, b] = intervalo;
      const valido = Number.isInteger(a) && Number.isInteger(b) && a >= 1 && a <= total && (b === -1 || b >= a);
      if (!valido) {
        return `Erro: view_range ${JSON.stringify(intervalo)} inválido; ${modelo} tem ${total} linhas (início de 1 a ${total}; fim maior ou igual ao início, ou -1 até o fim)`;
      }
      inicio = a;
      fim = b === -1 ? total : Math.min(b, total);
    }
    const saida: string[] = [];
    let tamanho = 0;
    let ultima = inicio - 1;
    let cortou = false;
    let linhaCortada = false;
    for (let n = inicio; n <= fim; n++) {
      const linha = `${String(n).padStart(6)}\t${linhas[n - 1]}`;
      const custo = linha.length + (saida.length ? 1 : 0);
      if (tamanho + custo > MAX_VIEW) {
        cortou = true;
        if (!saida.length) {
          // Uma linha sozinha maior que o limite: mostra o começo dela.
          saida.push(linha.slice(0, MAX_VIEW));
          ultima = n;
          linhaCortada = true;
        }
        break;
      }
      saida.push(linha);
      tamanho += custo;
      ultima = n;
    }
    let corpo = `${cabecalho}\n${saida.join("\n")}`;
    if (cortou) {
      const resto = ultima < fim ? `; para o resto, use view_range [${ultima + 1}, ${fim === total ? -1 : fim}]` : "";
      corpo += `\n[saída cortada em ${MAX_VIEW} caracteres: linhas ${inicio} a ${ultima} de ${total}${linhaCortada ? `, a linha ${ultima} só em parte` : ""}${resto}]`;
    }
    return corpo;
  }

  /** Lista arquivos e pastas até 2 níveis abaixo da pasta, com tamanho em bytes. */
  private mostrarPasta(c: Caminho, objetos: R2Object[]): string {
    const base = this.pasta(c.rel);
    const arquivos = new Map<string, number>();
    const pastas = new Map<string, number>();
    let total = 0;
    for (const o of objetos) {
      const partes = o.key.slice(base.length).split("/");
      total += o.size;
      // Pastas do 1º e do 2º nível que contêm este objeto (somam o tamanho de tudo dentro delas).
      for (let nivel = 1; nivel <= 2 && nivel < partes.length; nivel++) {
        const pasta = partes.slice(0, nivel).join("/");
        if (pasta && !partes.slice(0, nivel).includes("")) pastas.set(pasta, (pastas.get(pasta) ?? 0) + o.size);
      }
      // Arquivos até o 2º nível; chave terminada em "/" é marcador de pasta, não arquivo.
      if (partes.length <= 2 && partes[partes.length - 1] && !partes.includes("")) arquivos.set(partes.join("/"), o.size);
    }
    const entradas = [
      ...[...arquivos].map(([nome, tamanho]) => ({ nome, linha: `${tamanho}\t${c.modelo}/${nome}` })),
      ...[...pastas].map(([nome, tamanho]) => ({ nome, linha: `${tamanho}\t${c.modelo}/${nome}/` })),
    ].sort((x, y) => (x.nome < y.nome ? -1 : x.nome > y.nome ? 1 : 0));
    return [
      `Arquivos e pastas até 2 níveis abaixo de ${c.modelo} (tamanho em bytes; pastas terminam com /):`,
      `${total}\t${c.modelo}`,
      ...entradas.map((e) => e.linha),
    ].join("\n");
  }

  // ── R2 ──────────────────────────────────────────────────────────

  private caminhoDoNome(nome: string): Caminho {
    const c = lerCaminho(`${RAIZ}/${nome}`);
    if (typeof c === "string") throw new Error(c);
    if (!c.rel) throw new Error("Erro: nome de arquivo vazio");
    return c;
  }

  private chave(rel: string): string {
    return this.prefixo + rel;
  }

  /** Prefixo das chaves dentro de uma pasta ("" = raiz). */
  private pasta(rel: string): string {
    return rel ? `${this.prefixo}${rel}/` : this.prefixo;
  }

  private async listar(rel: string): Promise<R2Object[]> {
    const prefix = this.pasta(rel);
    const objetos: R2Object[] = [];
    let cursor: string | undefined;
    do {
      const pagina = await this.bucket.list({ prefix, cursor, limit: 1000 });
      objetos.push(...pagina.objects);
      cursor = pagina.truncated ? pagina.cursor : undefined;
    } while (cursor);
    return objetos;
  }

  private async existePasta(rel: string): Promise<boolean> {
    const pagina = await this.bucket.list({ prefix: this.pasta(rel), limit: 1 });
    return pagina.objects.length > 0;
  }

  private async naoEArquivo(c: Caminho): Promise<string> {
    return (await this.existePasta(c.rel)) ? `Erro: ${c.modelo} é uma pasta, não um arquivo` : `Erro: ${c.modelo} não existe`;
  }

  private async copiar(objeto: R2ObjectBody, chave: string): Promise<void> {
    await this.bucket.put(chave, await objeto.arrayBuffer(), {
      httpMetadata: objeto.httpMetadata,
      customMetadata: objeto.customMetadata,
    });
  }

  private async apagarChaves(chaves: string[]): Promise<void> {
    for (let i = 0; i < chaves.length; i += LOTE_DELETE) await this.bucket.delete(chaves.slice(i, i + LOTE_DELETE));
  }
}

/** Bloco de contexto (Think) guardado num arquivo da memória: `get` lê, `set` grava. */
export function blocoDeArquivo(m: MemoriaArquivos, nome: string): { get(): Promise<string | null>; set(texto: string): Promise<void> } {
  return {
    get: () => m.ler(nome),
    set: (texto: string) => m.gravar(nome, texto),
  };
}
