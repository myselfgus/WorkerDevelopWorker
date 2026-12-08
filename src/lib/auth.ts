import type { AuthRequest } from "@cloudflare/workers-oauth-provider";
import type { Env, RequestActor } from "../types";
import { HttpError } from "./http";

/**
 * Login ES/ID: o Cloudflare Access (app OIDC configurado no dashboard) é o provedor de identidade.
 * O WDW faz o fluxo authorization code com o Access, mantém uma sessão HTTP assinada (HMAC) e,
 * para clientes MCP, conclui a concessão OAuth do @cloudflare/workers-oauth-provider.
 */
const SESSION_COOKIE = "workerdeveloper_session";
const SESSION_TTL_SECONDS = 1440 * 60;
const ACCESS_SCOPES = "openid email profile";
const MCP_STATE_PREFIX = "mcp:";

type LoginState = { v: 1; n: string; next: string; exp: number };
type Session = { email: string; sub: string; exp: number };

function callbackUrl(env: Env): string {
  const url = new URL(env.WORKER_URL);
  if (url.protocol !== "https:" || url.pathname !== "/" || url.search || url.hash) {
    throw new HttpError(503, "WORKER_URL is invalid");
  }
  return `${url.origin}/callback`;
}

function accessEndpoint(env: Env, path: "authorization" | "token" | "userinfo"): string {
  const base = new URL(env.ACCESS_AUTH_BASE);
  if (base.protocol !== "https:") throw new HttpError(503, "ACCESS_AUTH_BASE is invalid");
  return `${base.toString().replace(/\/$/, "")}/${path}`;
}

async function accessSecret(env: Env): Promise<string> {
  return env.ACCESS_CLIENT_SECRET.get();
}

async function hmacKey(secret: string): Promise<CryptoKey> {
  return crypto.subtle.importKey("raw", new TextEncoder().encode(secret), { name: "HMAC", hash: "SHA-256" }, false, [
    "sign",
    "verify",
  ]);
}

function b64url(bytes: ArrayBuffer | Uint8Array): string {
  const view = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  let binary = "";
  for (const byte of view) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function fromB64url(value: string): Uint8Array {
  const padded = value.replace(/-/g, "+").replace(/_/g, "/") + "=".repeat((4 - (value.length % 4)) % 4);
  const binary = atob(padded);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return bytes;
}

function encodeText(value: string): string {
  return b64url(new TextEncoder().encode(value));
}

function decodeText(value: string): string {
  return new TextDecoder().decode(fromB64url(value));
}

async function sign(secret: string, value: string): Promise<string> {
  return b64url(await crypto.subtle.sign("HMAC", await hmacKey(secret), new TextEncoder().encode(value)));
}

function equal(a: Uint8Array, b: Uint8Array): boolean {
  if (a.byteLength !== b.byteLength) return false;
  let diff = 0;
  for (let i = 0; i < a.byteLength; i++) diff |= a[i]! ^ b[i]!;
  return diff === 0;
}

function readCookie(request: Request, name: string): string | null {
  const match = (request.headers.get("cookie") ?? "").match(new RegExp(`(?:^|;\\s*)${name}=([^;]+)`));
  return match ? decodeURIComponent(match[1]!) : null;
}

function cookie(value: string, maxAge: number): string {
  return `${SESSION_COOKIE}=${value}; Path=/; Secure; HttpOnly; SameSite=Lax; Max-Age=${maxAge}`;
}

function randomToken(size = 32): string {
  return b64url(crypto.getRandomValues(new Uint8Array(size)));
}

async function packState(secret: string, next: string): Promise<string> {
  const state: LoginState = { v: 1, n: randomToken(16), next, exp: Math.floor(Date.now() / 1000) + 600 };
  const payload = encodeText(JSON.stringify(state));
  return `${payload}.${await sign(secret, payload)}`;
}

async function unpackState(secret: string, packed: string): Promise<LoginState> {
  const dot = packed.lastIndexOf(".");
  if (dot <= 0) throw new HttpError(401, "Invalid ES/ID login state");
  const payload = packed.slice(0, dot);
  const provided = fromB64url(packed.slice(dot + 1));
  const expected = fromB64url(await sign(secret, payload));
  if (!equal(provided, expected)) throw new HttpError(401, "Invalid ES/ID login state");
  const state = JSON.parse(decodeText(payload)) as LoginState;
  if (state.v !== 1 || state.exp < Date.now() / 1000) throw new HttpError(401, "Expired ES/ID login state");
  return state;
}

async function sessionCookie(secret: string, email: string, sub: string): Promise<string> {
  const session: Session = { email, sub, exp: Math.floor(Date.now() / 1000) + SESSION_TTL_SECONDS };
  const payload = encodeText(JSON.stringify(session));
  return cookie(`${payload}.${await sign(secret, payload)}`, SESSION_TTL_SECONDS);
}

function redirectToEsId(env: Env, state: string): Response {
  const url = new URL(accessEndpoint(env, "authorization"));
  url.searchParams.set("client_id", env.ACCESS_CLIENT_ID);
  url.searchParams.set("redirect_uri", callbackUrl(env));
  url.searchParams.set("response_type", "code");
  url.searchParams.set("scope", ACCESS_SCOPES);
  url.searchParams.set("state", state);
  return new Response(null, { status: 302, headers: { location: url.toString(), "cache-control": "no-store" } });
}

/** GET /login — sessão HTTP (navegador). */
export async function startLogin(request: Request, env: Env): Promise<Response> {
  const next = new URL(request.url).searchParams.get("next") ?? "/";
  const safeNext = next.startsWith("/") ? next : "/";
  return redirectToEsId(env, await packState(await accessSecret(env), safeNext));
}

async function completeMcpGrant(env: Env, authRequest: AuthRequest, email: string, setCookie?: string): Promise<Response> {
  const { redirectTo } = await env.OAUTH_PROVIDER.completeAuthorization({
    request: authRequest,
    userId: email,
    metadata: { label: email, identityProvider: "ES/ID" },
    scope: authRequest.scope,
    props: { email, identityProvider: "ES/ID" },
  });
  const headers = new Headers({ location: redirectTo, "cache-control": "no-store" });
  if (setCookie) headers.set("set-cookie", setCookie);
  return new Response(null, { status: 302, headers });
}

/** GET /authorize — autorização OAuth de um cliente MCP; reaproveita a sessão ES/ID se existir. */
export async function startMcpAuthorize(request: Request, env: Env): Promise<Response> {
  const authRequest = await env.OAUTH_PROVIDER.parseAuthRequest(request);
  const principal = await principalFromCookie(request, env);
  if (principal) return completeMcpGrant(env, authRequest, principal.subject);
  const id = randomToken(16);
  await env.OAUTH_KV.put(`oidc-mcp:${id}`, JSON.stringify(authRequest), { expirationTtl: 600 });
  return redirectToEsId(env, await packState(await accessSecret(env), `${MCP_STATE_PREFIX}${id}`));
}

/** GET /callback — troca o code do ES/ID, abre a sessão e conclui a concessão MCP pendente. */
export async function completeLogin(request: Request, env: Env): Promise<Response> {
  const url = new URL(request.url);
  const code = url.searchParams.get("code") ?? "";
  const packed = url.searchParams.get("state") ?? "";
  if (!code || !packed) throw new HttpError(401, "ES/ID did not return an authorization code");

  const secret = await accessSecret(env);
  const state = await unpackState(secret, packed);
  const form = new URLSearchParams({
    grant_type: "authorization_code",
    code,
    client_id: env.ACCESS_CLIENT_ID,
    client_secret: secret,
    redirect_uri: callbackUrl(env),
  });
  const tokenResponse = await fetch(accessEndpoint(env, "token"), {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: form,
  });
  if (!tokenResponse.ok) throw new HttpError(401, "ES/ID token exchange failed");
  const tokens = (await tokenResponse.json()) as { access_token?: string };
  if (!tokens.access_token) throw new HttpError(401, "ES/ID did not return an access token");

  const userResponse = await fetch(accessEndpoint(env, "userinfo"), {
    headers: { authorization: `Bearer ${tokens.access_token}` },
  });
  if (!userResponse.ok) throw new HttpError(401, "ES/ID did not return the user identity");
  const user = (await userResponse.json()) as { email?: string; sub?: string };
  if (!user.email || !user.sub) throw new HttpError(401, "ES/ID returned an incomplete identity");

  const setCookie = await sessionCookie(secret, user.email, user.sub);
  if (state.next.startsWith(MCP_STATE_PREFIX)) {
    const key = `oidc-mcp:${state.next.slice(MCP_STATE_PREFIX.length)}`;
    const pending = await env.OAUTH_KV.get(key);
    await env.OAUTH_KV.delete(key);
    if (!pending) throw new HttpError(401, "The MCP authorization request expired");
    return completeMcpGrant(env, JSON.parse(pending) as AuthRequest, user.email, setCookie);
  }
  return new Response(null, {
    status: 302,
    headers: { location: state.next.startsWith("/") ? state.next : "/", "set-cookie": setCookie, "cache-control": "no-store" },
  });
}

/** GET /logout */
export function logout(): Response {
  return new Response(null, {
    status: 302,
    headers: { location: "/login", "set-cookie": cookie("", 0), "cache-control": "no-store" },
  });
}

async function principalFromCookie(request: Request, env: Env): Promise<RequestActor | null> {
  const raw = readCookie(request, SESSION_COOKIE);
  if (!raw) return null;
  const dot = raw.lastIndexOf(".");
  if (dot <= 0) return null;
  try {
    const payload = raw.slice(0, dot);
    const provided = fromB64url(raw.slice(dot + 1));
    const expected = fromB64url(await sign(await accessSecret(env), payload));
    if (!equal(provided, expected)) return null;
    const session = JSON.parse(decodeText(payload)) as Session;
    return !session.email || session.exp * 1000 < Date.now() ? null : { subject: session.email, source: "http" };
  } catch {
    return null;
  }
}

/** Rotas HTTP fora do /mcp exigem sessão ES/ID. O /mcp é protegido pelo OAuthProvider. */
export async function authorize(request: Request, env: Env): Promise<RequestActor> {
  const principal = await principalFromCookie(request, env);
  if (!principal) throw new HttpError(401, "ES/ID login required");
  return principal;
}
