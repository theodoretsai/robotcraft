/**
 * Opens an in-process MCP session (client <-> low-level server) for one robot.
 *
 * Uses a linked pair of InMemoryTransports, so the runner exercises the real MCP
 * protocol (initialize, tools/list, tools/call) without any network or subprocess.
 */
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import type { IWorldSim, McpSession, McpToolInfo } from "../contracts.ts";
import { createRobotMcpServer } from "./server.ts";

export async function openInProcessMcp(robotId: string, world: IWorldSim): Promise<McpSession> {
  const server = createRobotMcpServer(robotId, world);
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();

  await server.connect(serverTransport);
  const client = new Client({ name: "robot-runner", version: "0.1.0" });
  await client.connect(clientTransport);

  let closed = false;

  return {
    async listTools(): Promise<McpToolInfo[]> {
      const res = await client.listTools();
      return res.tools.map((t) => ({
        name: t.name,
        description: t.description ?? "",
        inputSchema: (t.inputSchema ?? {}) as Record<string, unknown>,
      }));
    },

    async callTool(name: string, args: Record<string, unknown>): Promise<{ text: string }> {
      const res = await client.callTool({ name, arguments: args ?? {} });
      const content = (res as { content?: unknown }).content;
      if (Array.isArray(content)) {
        for (const item of content) {
          if (
            item &&
            typeof item === "object" &&
            (item as { type?: unknown }).type === "text" &&
            typeof (item as { text?: unknown }).text === "string"
          ) {
            return { text: (item as { text: string }).text };
          }
        }
      }
      return { text: "" };
    },

    async close(): Promise<void> {
      if (closed) return;
      closed = true;
      try {
        await client.close();
      } catch {
        // Ignore close errors; we still try to close the server side below.
      }
      try {
        await server.close();
      } catch {
        // Already closed via the linked transport.
      }
    },
  };
}
