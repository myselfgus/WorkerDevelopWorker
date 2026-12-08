import { Agent } from "agents";
import type { Env } from "../types";

type OrchestratorState = {
  initializedAt: string;
  lastCloudflareConnectionAt: string | null;
};

export class WorkerDeveloperOrchestrator extends Agent<Env, OrchestratorState> {
  initialState: OrchestratorState = {
    initializedAt: new Date().toISOString(),
    lastCloudflareConnectionAt: null,
  };

  async connectCloudflareApi(callbackHost?: string) {
    await this.removeMcpServer("cloudflare-api");

    const result = await this.addMcpServer(
      "Cloudflare API",
      "https://mcp.cloudflare.com/mcp",
      {
        id: "cloudflare-api",
        ...(callbackHost ? { callbackHost } : {}),
      },
    );
    this.setState({ ...this.state, lastCloudflareConnectionAt: new Date().toISOString() });
    return result;
  }

  async cloudflareStatus() {
    const server = this.getMcpServers().servers["cloudflare-api"];
    return {
      connected: server?.state === "ready",
      server: server
        ? { id: "cloudflare-api", name: server.name, state: server.state, error: server.error }
        : null,
      tools: this.mcp.listTools().filter((tool) => tool.serverId === "cloudflare-api").map((tool) => tool.name),
    };
  }

  async callCloudflareTool(name: "search" | "execute", args: { code: string }) {
    await this.mcp.waitForConnections({ timeout: 15_000 });
    const connection = this.mcp.mcpConnections["cloudflare-api"];
    if (!connection) {
      throw new Error("Cloudflare API MCP is not connected. Complete OAuth first.");
    }
    return connection.client.callTool({ name, arguments: args });
  }
}
