import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";

import { createMcpServer, deleteMcpServer, listMcpServers, testMcpServer, updateMcpServer } from "../lib/api/mcp";
import type { McpServerCreateBody, McpServerUpdateBody } from "../lib/types/wire";
import { useApiClient } from "../providers/api";

export const MCP_SERVERS_QUERY_KEY = ["mcp", "servers"] as const;

export function useMcpServers() {
  const api = useApiClient();
  return useQuery({
    queryKey: MCP_SERVERS_QUERY_KEY,
    queryFn: () => listMcpServers(api),
  });
}

export function useCreateMcpServer() {
  const api = useApiClient();
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (body: McpServerCreateBody) => createMcpServer(api, body),
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: MCP_SERVERS_QUERY_KEY });
    },
  });
}

export function useUpdateMcpServer() {
  const api = useApiClient();
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: ({ id, body }: { id: string; body: McpServerUpdateBody }) => updateMcpServer(api, id, body),
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: MCP_SERVERS_QUERY_KEY });
    },
  });
}

export function useDeleteMcpServer() {
  const api = useApiClient();
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (id: string) => deleteMcpServer(api, id),
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: MCP_SERVERS_QUERY_KEY });
    },
  });
}

export function useTestMcpServer() {
  const api = useApiClient();
  return useMutation({
    mutationFn: (id: string) => testMcpServer(api, id),
  });
}
