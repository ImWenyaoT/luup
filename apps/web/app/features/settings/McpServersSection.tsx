import { useForm } from "@tanstack/react-form";
import { useState, type CSSProperties } from "react";
import { z } from "zod";

import {
  useCreateMcpServer,
  useDeleteMcpServer,
  useMcpServers,
  useTestMcpServer,
  useUpdateMcpServer,
} from "../../hooks/useMcp";
import type { McpProbeResult, McpServerCreateBody, McpTransportType } from "../../lib/types/wire";

const monoFont = "ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace";

const inputStyle: CSSProperties = {
  width: "100%",
  padding: "7px 10px",
  borderRadius: 8,
  border: "1px solid #d0d5dd",
  background: "#ffffff",
  color: "#101828",
  fontSize: 12,
  fontFamily: monoFont,
  boxSizing: "border-box",
};

const labelStyle: CSSProperties = {
  display: "grid",
  gap: 4,
  fontSize: 12,
  fontWeight: 600,
  color: "#344054",
};

const smallButtonStyle = (tone: "default" | "primary" | "danger" = "default"): CSSProperties => ({
  display: "inline-flex",
  alignItems: "center",
  gap: 4,
  padding: "5px 10px",
  borderRadius: 7,
  border: tone === "primary" ? "1px solid #155eef" : tone === "danger" ? "1px solid #fda29b" : "1px solid #d0d5dd",
  background: tone === "primary" ? "#155eef" : "#ffffff",
  color: tone === "primary" ? "#ffffff" : tone === "danger" ? "#b42318" : "#101828",
  fontSize: 12,
  fontWeight: 600,
  cursor: "pointer",
});

function isValidHttpUrl(raw: string): boolean {
  try {
    const parsed = new URL(raw);
    return parsed.protocol === "http:" || parsed.protocol === "https:";
  } catch {
    return false;
  }
}

export const mcpFormSchema = z
  .object({
    name: z.string().trim().min(1, "名称不能为空").max(80, "名称最多 80 个字符"),
    transport: z.enum(["http", "sse", "stdio"]),
    url: z.string(),
    headersText: z.string(),
    command: z.string(),
    argsText: z.string(),
    envText: z.string(),
  })
  .superRefine((val, ctx) => {
    if (val.transport === "http" || val.transport === "sse") {
      const trimmedUrl = val.url.trim();
      if (!trimmedUrl || !isValidHttpUrl(trimmedUrl)) {
        ctx.addIssue({
          code: "custom",
          path: ["url"],
          message: "HTTP / SSE 必须填写合法的 http(s):// URL",
        });
      }
    } else if (!val.command.trim()) {
      ctx.addIssue({
        code: "custom",
        path: ["command"],
        message: "Stdio 必须填写启动命令 command",
      });
    }
  });

type McpFormValues = z.infer<typeof mcpFormSchema>;

const DEFAULT_VALUES: McpFormValues = {
  name: "",
  transport: "http",
  url: "",
  headersText: "",
  command: "",
  argsText: "",
  envText: "",
};

function parseKeyValueLines(raw: string, sep: ":" | "="): Record<string, string> | undefined {
  const result: Record<string, string> = {};
  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    const idx = trimmed.indexOf(sep);
    if (idx <= 0) continue;
    const key = trimmed.slice(0, idx).trim();
    const val = trimmed.slice(idx + 1).trim();
    if (key) result[key] = val;
  }
  return Object.keys(result).length > 0 ? result : undefined;
}

function formatErrorItem(err: unknown): string {
  if (typeof err === "string") return err;
  if (typeof err === "object" && err !== null && typeof (err as { message?: unknown }).message === "string") {
    return (err as { message: string }).message;
  }
  return String(err);
}

function firstError(errors: unknown[]): string | null {
  if (!errors || errors.length === 0) return null;
  const first = errors.find((e) => e !== undefined && e !== null);
  return first ? formatErrorItem(first) : null;
}

export function McpServersSection() {
  const serversQuery = useMcpServers();
  const createMutation = useCreateMcpServer();
  const updateMutation = useUpdateMcpServer();
  const deleteMutation = useDeleteMcpServer();
  const testMutation = useTestMcpServer();

  const [probeResults, setProbeResults] = useState<Record<string, McpProbeResult>>({});
  const [actionError, setActionError] = useState<string | null>(null);

  const form = useForm({
    defaultValues: DEFAULT_VALUES,
    validators: {
      onSubmit: mcpFormSchema,
    },
    onSubmit: async ({ value }) => {
      setActionError(null);
      const body: McpServerCreateBody =
        value.transport === "stdio"
          ? {
              name: value.name.trim(),
              transport: "stdio",
              enabled: true,
              command: value.command.trim(),
              args: value.argsText.trim().split(/\s+/).filter(Boolean),
              env: parseKeyValueLines(value.envText, "="),
            }
          : {
              name: value.name.trim(),
              transport: value.transport,
              enabled: true,
              url: value.url.trim(),
              headers: parseKeyValueLines(value.headersText, ":"),
            };
      try {
        await createMutation.mutateAsync(body);
        form.reset();
      } catch (err) {
        setActionError(err instanceof Error ? err.message : String(err));
      }
    },
  });

  const servers = serversQuery.data?.servers ?? [];

  async function handleTest(id: string) {
    setActionError(null);
    try {
      const result = await testMutation.mutateAsync(id);
      setProbeResults((prev) => ({ ...prev, [id]: result }));
    } catch (err) {
      setActionError(err instanceof Error ? err.message : String(err));
    }
  }

  async function handleToggle(id: string, currentEnabled: boolean) {
    setActionError(null);
    try {
      await updateMutation.mutateAsync({ id, body: { enabled: !currentEnabled } });
    } catch (err) {
      setActionError(err instanceof Error ? err.message : String(err));
    }
  }

  async function handleDelete(id: string) {
    setActionError(null);
    try {
      await deleteMutation.mutateAsync(id);
    } catch (err) {
      setActionError(err instanceof Error ? err.message : String(err));
    }
  }

  const listError =
    actionError ??
    (serversQuery.error instanceof Error
      ? serversQuery.error.message
      : serversQuery.error
        ? String(serversQuery.error)
        : null);

  return (
    <div style={{ display: "grid", gap: 14 }} data-testid="mcp-section">
      <p style={{ margin: 0, color: "#667085", fontSize: 12 }}>
        配置外部 MCP Server（HTTP / SSE / Stdio）。已启用的工具会在研究执行时自动注入
        Agent，并把调用结果冻结进证据账本。
      </p>

      {listError ? (
        <p role="alert" style={{ margin: 0, color: "#b42318", fontSize: 12 }}>
          {listError}
        </p>
      ) : null}

      <div style={{ display: "grid", gap: 8 }} data-testid="mcp-server-list">
        {serversQuery.isLoading && servers.length === 0 ? (
          <p style={{ margin: 0, fontSize: 12, color: "#667085" }}>正在加载 MCP Server…</p>
        ) : servers.length === 0 ? (
          <div
            style={{
              padding: "10px 12px",
              borderRadius: 8,
              background: "#f2f4f7",
              fontSize: 12,
              color: "#667085",
            }}
          >
            尚未配置 MCP Server，可在下方添加。
          </div>
        ) : (
          servers.map((server) => {
            const probe = probeResults[server.id];
            return (
              <div
                key={server.id}
                data-testid={`mcp-item-${server.id}`}
                style={{
                  display: "grid",
                  gap: 6,
                  padding: "10px 12px",
                  borderRadius: 9,
                  border: "1px solid #e4e7ec",
                  background: "#f9fafb",
                }}
              >
                <div style={{ display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
                  <strong style={{ fontSize: 13 }}>{server.name}</strong>
                  <span
                    style={{
                      fontSize: 11,
                      fontFamily: monoFont,
                      padding: "1px 6px",
                      borderRadius: 5,
                      background: "#eef4ff",
                      color: "#155eef",
                    }}
                  >
                    {server.transport}
                  </span>
                  <span
                    style={{
                      fontSize: 11,
                      color: server.enabled ? "#067647" : "#667085",
                    }}
                  >
                    {server.enabled ? "已启用" : "已停用"}
                  </span>
                  <div style={{ marginLeft: "auto", display: "flex", gap: 6 }}>
                    <button
                      type="button"
                      data-testid={`mcp-toggle-${server.id}`}
                      style={smallButtonStyle()}
                      onClick={() => void handleToggle(server.id, server.enabled)}
                    >
                      {server.enabled ? "停用" : "启用"}
                    </button>
                    <button
                      type="button"
                      data-testid={`mcp-test-${server.id}`}
                      style={smallButtonStyle()}
                      disabled={testMutation.isPending}
                      onClick={() => void handleTest(server.id)}
                    >
                      测试连接
                    </button>
                    <button
                      type="button"
                      data-testid={`mcp-delete-${server.id}`}
                      style={smallButtonStyle("danger")}
                      onClick={() => void handleDelete(server.id)}
                    >
                      删除
                    </button>
                  </div>
                </div>
                <div style={{ fontSize: 11, fontFamily: monoFont, color: "#475467", wordBreak: "break-all" }}>
                  {server.transport === "stdio"
                    ? `${server.command ?? ""} ${(server.args ?? []).join(" ")}`.trim()
                    : server.url}
                  {server.headerKeys.length > 0 ? ` · headers: ${server.headerKeys.join(", ")}` : ""}
                  {server.envKeys.length > 0 ? ` · env: ${server.envKeys.join(", ")}` : ""}
                </div>
                {probe ? (
                  <div
                    data-testid={`mcp-probe-${server.id}`}
                    style={{
                      fontSize: 11,
                      fontFamily: monoFont,
                      color: probe.ok ? "#067647" : "#b42318",
                    }}
                  >
                    {probe.ok
                      ? `连接成功 (${probe.latencyMs}ms) · tools(${probe.tools.length}): ${probe.tools.join(", ") || "none"}`
                      : `连接失败 (${probe.latencyMs}ms): ${probe.error}`}
                  </div>
                ) : null}
              </div>
            );
          })
        )}
      </div>

      <form
        data-testid="mcp-add-form"
        onSubmit={(e) => {
          e.preventDefault();
          e.stopPropagation();
          void form.handleSubmit();
        }}
        style={{
          display: "grid",
          gap: 10,
          padding: 12,
          borderRadius: 9,
          border: "1px solid #e4e7ec",
          background: "#ffffff",
        }}
      >
        <strong style={{ fontSize: 13 }}>添加 MCP Server</strong>

        <div style={{ display: "grid", gridTemplateColumns: "1fr 140px", gap: 10 }}>
          <form.Field name="name">
            {(field) => {
              const err = firstError(field.state.meta.errors);
              return (
                <label style={labelStyle}>
                  名称
                  <input
                    data-testid="mcp-input-name"
                    placeholder="例如：Zotero / Docs MCP"
                    value={field.state.value}
                    onBlur={field.handleBlur}
                    onChange={(e) => field.handleChange(e.target.value)}
                    style={inputStyle}
                  />
                  {err ? (
                    <span role="alert" style={{ color: "#b42318", fontWeight: 400, fontSize: 11 }}>
                      {err}
                    </span>
                  ) : null}
                </label>
              );
            }}
          </form.Field>

          <form.Field name="transport">
            {(field) => (
              <label style={labelStyle}>
                传输方式
                <select
                  data-testid="mcp-input-transport"
                  value={field.state.value}
                  onChange={(e) => field.handleChange(e.target.value as McpTransportType)}
                  style={inputStyle}
                >
                  <option value="http">HTTP (Streamable)</option>
                  <option value="sse">SSE</option>
                  <option value="stdio">Stdio (本地命令)</option>
                </select>
              </label>
            )}
          </form.Field>
        </div>

        <form.Subscribe selector={(state) => state.values.transport}>
          {(transport) =>
            transport === "stdio" ? (
              <div style={{ display: "grid", gap: 10 }}>
                <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: 10 }}>
                  <form.Field name="command">
                    {(field) => {
                      const err = firstError(field.state.meta.errors);
                      return (
                        <label style={labelStyle}>
                          Command
                          <input
                            data-testid="mcp-input-command"
                            placeholder="例如：npx"
                            value={field.state.value}
                            onBlur={field.handleBlur}
                            onChange={(e) => field.handleChange(e.target.value)}
                            style={inputStyle}
                          />
                          {err ? (
                            <span role="alert" style={{ color: "#b42318", fontWeight: 400, fontSize: 11 }}>
                              {err}
                            </span>
                          ) : null}
                        </label>
                      );
                    }}
                  </form.Field>

                  <form.Field name="argsText">
                    {(field) => (
                      <label style={labelStyle}>
                        Args（空格分隔）
                        <input
                          data-testid="mcp-input-args"
                          placeholder="例如：-y @modelcontextprotocol/server-fetch"
                          value={field.state.value}
                          onBlur={field.handleBlur}
                          onChange={(e) => field.handleChange(e.target.value)}
                          style={inputStyle}
                        />
                      </label>
                    )}
                  </form.Field>
                </div>

                <form.Field name="envText">
                  {(field) => (
                    <label style={labelStyle}>
                      环境变量（可选，每行 KEY=VALUE，只进不出）
                      <textarea
                        data-testid="mcp-input-env"
                        rows={2}
                        placeholder="API_KEY=..."
                        value={field.state.value}
                        onBlur={field.handleBlur}
                        onChange={(e) => field.handleChange(e.target.value)}
                        style={inputStyle}
                      />
                    </label>
                  )}
                </form.Field>
              </div>
            ) : (
              <div style={{ display: "grid", gap: 10 }}>
                <form.Field name="url">
                  {(field) => {
                    const err = firstError(field.state.meta.errors);
                    return (
                      <label style={labelStyle}>
                        Endpoint URL
                        <input
                          data-testid="mcp-input-url"
                          placeholder="https://example.com/mcp"
                          value={field.state.value}
                          onBlur={field.handleBlur}
                          onChange={(e) => field.handleChange(e.target.value)}
                          style={inputStyle}
                        />
                        {err ? (
                          <span role="alert" style={{ color: "#b42318", fontWeight: 400, fontSize: 11 }}>
                            {err}
                          </span>
                        ) : null}
                      </label>
                    );
                  }}
                </form.Field>

                <form.Field name="headersText">
                  {(field) => (
                    <label style={labelStyle}>
                      Headers（可选，每行 Key: Value，只进不出）
                      <textarea
                        data-testid="mcp-input-headers"
                        rows={2}
                        placeholder="Authorization: Bearer ..."
                        value={field.state.value}
                        onBlur={field.handleBlur}
                        onChange={(e) => field.handleChange(e.target.value)}
                        style={inputStyle}
                      />
                    </label>
                  )}
                </form.Field>
              </div>
            )
          }
        </form.Subscribe>

        <div style={{ display: "flex", justifyContent: "flex-end" }}>
          <form.Subscribe selector={(state) => state.isSubmitting}>
            {(isSubmitting) => (
              <button
                type="submit"
                data-testid="mcp-submit"
                disabled={isSubmitting || createMutation.isPending}
                style={smallButtonStyle("primary")}
              >
                {createMutation.isPending ? "添加中…" : "添加 MCP Server"}
              </button>
            )}
          </form.Subscribe>
        </div>
      </form>
    </div>
  );
}
