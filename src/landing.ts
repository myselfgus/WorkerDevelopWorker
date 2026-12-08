import type { Env } from "./types";

export const FAVICON_URL = "https://imagedelivery.net/ZSVIzNe6GQZrE_DQQqHAyw/wdw-favicon/public";
const LOGO_URL = "https://imagedelivery.net/ZSVIzNe6GQZrE_DQQqHAyw/wdw-logo-light/public";

/** Página exibida em GET / e GET /mcp por navegador (Accept: text/html, sem Authorization). */
export function renderHtmlLanding(env: Pick<Env, "WDW_VERSION" | "WORKER_URL">): Response {
  const html = `<!DOCTYPE html>
<html lang="pt-BR">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>WDW — WorkerDeveloper Code Mode</title>
  <link rel="icon" type="image/png" href="${FAVICON_URL}">
  <link rel="shortcut icon" href="${FAVICON_URL}">
  <link rel="apple-touch-icon" href="${FAVICON_URL}">
  <style>
    :root {
      --bg: #ffffff;
      --fg: #1a1d24;
      --muted: #5c6570;
      --border: #e2e6ec;
      --code-bg: #f7f8fa;
    }
    * { box-sizing: border-box; margin: 0; padding: 0; }
    body {
      background: var(--bg);
      color: var(--fg);
      font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, "Helvetica Neue", sans-serif;
      min-height: 100vh;
      display: flex;
      flex-direction: column;
      align-items: center;
      justify-content: center;
      padding: 2rem 1.5rem;
    }
    .card {
      max-width: 620px;
      width: 100%;
      text-align: center;
      border: 1px solid var(--border);
      border-radius: 1.25rem;
      padding: 3rem 2.5rem;
      box-shadow: 0 4px 30px rgba(0,0,0,0.03);
    }
    .logo {
      max-width: 240px;
      height: auto;
      margin-bottom: 2rem;
    }
    h1 {
      font-size: 1.75rem;
      font-weight: 600;
      letter-spacing: -0.02em;
      margin-bottom: 0.5rem;
    }
    p.subtitle {
      color: var(--muted);
      font-size: 1rem;
      margin-bottom: 2rem;
      line-height: 1.5;
    }
    .endpoint {
      background: var(--code-bg);
      border: 1px solid var(--border);
      border-radius: 0.75rem;
      padding: 0.875rem 1.25rem;
      font-family: ui-monospace, Menlo, Monaco, monospace;
      font-size: 0.875rem;
      color: var(--fg);
      margin-bottom: 1.5rem;
      word-break: break-all;
    }
    .badge {
      display: inline-flex;
      align-items: center;
      gap: 0.5rem;
      background: #e6f9f0;
      color: #0d824d;
      font-size: 0.8125rem;
      font-weight: 500;
      padding: 0.35rem 0.8rem;
      border-radius: 9999px;
      margin-bottom: 1.5rem;
    }
    .dot {
      width: 8px;
      height: 8px;
      background: #10b981;
      border-radius: 50%;
    }
    .desc {
      font-size: 0.875rem;
      color: var(--muted);
      line-height: 1.6;
    }
  </style>
</head>
<body>
  <div class="card">
    <img src="${LOGO_URL}" alt="WDW Logo" class="logo">
    <div><span class="badge"><span class="dot"></span> Servidor MCP Online (v${env?.WDW_VERSION || "0.1.0"})</span></div>
    <h1>WorkerDeveloper</h1>
    <p class="subtitle">Plataforma de Desenvolvimento Edge-Native em Code Mode para Cloudflare Workers.</p>
    <div class="endpoint">
      ${env?.WORKER_URL || "https://wdw.exemplo.dev"}/mcp
    </div>
    <p class="desc">Endpoint compatível com Model Context Protocol (MCP) com autenticação OAuth 2.0. Conecte ao Manus, Claude Desktop, Cursor ou qualquer cliente MCP suportado.</p>
  </div>
</body>
</html>`;
  return new Response(html, {
    headers: {
      "content-type": "text/html; charset=utf-8",
      "cache-control": "public, max-age=3600",
    },
  });
}

/** Mesmo comportamento da produção: favicon e landing antes do OAuthProvider. */
export function landingResponse(request: Request, env: Env): Response | null {
  const url = new URL(request.url);
  if (url.pathname === "/favicon.ico" || url.pathname === "/favicon.png") {
    return Response.redirect(FAVICON_URL, 302);
  }
  const accept = request.headers.get("accept") || "";
  if (
    (url.pathname === "/" || url.pathname === "/mcp") &&
    request.method === "GET" &&
    accept.includes("text/html") &&
    !request.headers.get("authorization")
  ) {
    return renderHtmlLanding(env);
  }
  return null;
}
