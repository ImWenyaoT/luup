import type { McpProbeResult, McpServerCreateBody, McpServerUpdateBody, McpServerView } from "../types/wire";
import { withAuth, type ApiClient } from "./client";

export function listMcpServers(client: ApiClient): Promise<{ servers: McpServerView[] }> {
  return client.get<{ servers: McpServerView[] }>("/api/mcp/servers", withAuth(client));
}

export function createMcpServer(client: ApiClient, body: McpServerCreateBody): Promise<McpServerView> {
  return client.post<McpServerView>("/api/mcp/servers", body, withAuth(client));
}

export function updateMcpServer(client: ApiClient, id: string, body: McpServerUpdateBody): Promise<McpServerView> {
  return client.put<McpServerView>(`/api/mcp/servers/${encodeURIComponent(id)}`, body, withAuth(client));
}

export function deleteMcpServer(client: ApiClient, id: string): Promise<{ deleted: boolean; id: string }> {
  return client.del<{ deleted: boolean; id: string }>(`/api/mcp/servers/${encodeURIComponent(id)}`, withAuth(client));
}

export function testMcpServer(client: ApiClient, id: string): Promise<McpProbeResult> {
  return client.post<McpProbeResult>(`/api/mcp/servers/${encodeURIComponent(id)}/test`, {}, withAuth(client));
}
