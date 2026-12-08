/// <reference types="node" />
import { execFileSync } from "node:child_process";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

const helper = join(process.cwd(), "sandbox", "git-credential-wdw");
const ask = (host: string, env: Record<string, string>) =>
  execFileSync("sh", [helper, "get"], { input: `protocol=https\nhost=${host}\n\n`, env: { PATH: process.env.PATH ?? "", ...env } }).toString();

describe("git-credential-wdw", () => {
  it("answers Artifacts hosts with the repo token, without the expiry suffix", () => {
    const out = ask("1a48.artifacts.cloudflare.net", { ARTIFACTS_GIT_TOKEN: "art_v2_x_abc?expires=1792278291" });
    expect(out).toBe("username=x\npassword=art_v2_x_abc\n");
  });
  it("answers github.com with GITHUB_TOKEN, falling back to GH_TOKEN", () => {
    expect(ask("github.com", { GITHUB_TOKEN: "ghp_1" })).toBe("username=x-access-token\npassword=ghp_1\n");
    expect(ask("github.com", { GH_TOKEN: "ghp_2" })).toBe("username=x-access-token\npassword=ghp_2\n");
  });
  it("prints nothing for other hosts or missing tokens", () => {
    expect(ask("gitlab.com", { GITHUB_TOKEN: "ghp_1" })).toBe("");
    expect(ask("github.com", {})).toBe("");
  });
});
