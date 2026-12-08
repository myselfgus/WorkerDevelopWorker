import { describe, expect, it } from "vitest";
import { authorize, logout, startLogin } from "../src/lib/auth";

const env = {
  WORKER_URL: "https://wdw.example.workers.dev",
  ACCESS_AUTH_BASE: "https://team.cloudflareaccess.com/cdn-cgi/access/sso/oidc/client-id",
  ACCESS_CLIENT_ID: "client-id",
  ACCESS_CLIENT_SECRET: { get: async () => "test-secret" },
} as never;

describe("ES/ID auth", () => {
  it("redirects /login to the Access OIDC authorization endpoint with a signed state", async () => {
    const res = await startLogin(new Request("https://wdw.example.workers.dev/login?next=/agents"), env);
    expect(res.status).toBe(302);
    const location = new URL(res.headers.get("location")!);
    expect(location.origin + location.pathname).toBe("https://team.cloudflareaccess.com/cdn-cgi/access/sso/oidc/client-id/authorization");
    expect(location.searchParams.get("client_id")).toBe("client-id");
    expect(location.searchParams.get("redirect_uri")).toBe("https://wdw.example.workers.dev/callback");
    expect(location.searchParams.get("scope")).toBe("openid email profile");
    expect(location.searchParams.get("state")).toMatch(/^[\w-]+\.[\w-]+$/);
  });

  it("requires an ES/ID session cookie for HTTP routes", async () => {
    await expect(authorize(new Request("https://wdw.example.workers.dev/v1/status"), env)).rejects.toMatchObject({ status: 401 });
  });

  it("clears the session on logout", () => {
    const res = logout();
    expect(res.headers.get("location")).toBe("/login");
    expect(res.headers.get("set-cookie")).toContain("workerdeveloper_session=; ");
    expect(res.headers.get("set-cookie")).toContain("Max-Age=0");
  });
});
