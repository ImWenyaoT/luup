import { useEffect, useRef, useState, type CSSProperties } from "react";
import { Button as AstryxButton } from "@astryxdesign/core/Button";
import { Icon } from "@astryxdesign/core/Icon";
import { Card } from "@astryxdesign/core/Card";
import { Text } from "@astryxdesign/core/Text";
import { VStack, HStack } from "@astryxdesign/core/Stack";
import { Cog6ToothIcon, XMarkIcon } from "@heroicons/react/24/outline";

import { useConfig } from "../../hooks/useConfig";
import { useFocusTrap } from "../../hooks/useFocusTrap";
import { fetchSiwcStatus, logoutSiwc, startSiwc } from "../../lib/api/siwc";
import { getDesktopBridge, openExternalUrl } from "../../lib/desktop";
import type { ApiSurface, ConfigSaveBody, ProviderId, SiwcStatus } from "../../lib/types/wire";
import { useApiClient } from "../../providers/api";
import { McpServersSection } from "./McpServersSection";

export type SettingsDialogProps = { open: boolean; onOpenChange: (open: boolean) => void };

const PROVIDER_OPTIONS: { value: ProviderId; label: string }[] = [
  { value: "openai", label: "OpenAI" },
  { value: "deepseek", label: "DeepSeek" },
  { value: "openai-compatible", label: "OpenAI-compatible" },
];

const SURFACE_OPTIONS: { value: ApiSurface; label: string }[] = [
  { value: "responses", label: "Responses API" },
  { value: "chat", label: "Chat Completions" },
];

const CREDENTIAL_LABEL: Record<"override" | "siwc" | "environment" | "absent", string> = {
  environment: "已从环境变量读取",
  override: "已保存在本机设置（重启生效）",
  siwc: "已通过 Sign in with ChatGPT",
  absent: "未配置",
};

const monoFont = "ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace";

const controlStyle: CSSProperties = {
  width: "100%",
  padding: "8px 10px",
  borderRadius: 8,
  border: "1px solid #d0d5dd",
  background: "#ffffff",
  color: "#101828",
  fontSize: 13,
  fontFamily: monoFont,
  boxSizing: "border-box",
};

const labelStyle: CSSProperties = {
  display: "grid",
  gap: 6,
  fontSize: 12,
  fontWeight: 600,
  color: "#344054",
};

const buttonStyle = (primary = false): CSSProperties => ({
  display: "inline-flex",
  alignItems: "center",
  gap: 6,
  padding: "7px 14px",
  borderRadius: 8,
  border: primary ? "1px solid #155eef" : "1px solid #d0d5dd",
  background: primary ? "#155eef" : "#ffffff",
  color: primary ? "#ffffff" : "#101828",
  fontSize: 13,
  fontWeight: 600,
  cursor: "pointer",
});

function apiKeyHint(provider: ProviderId): string {
  if (provider === "deepseek") {
    return "DeepSeek 使用 DEEPSEEK_API_KEY；留空则不更新，密钥只写入本机配置。";
  }
  if (provider === "openai") {
    return "OpenAI 可用 API Key（OPENAI_API_KEY）或下方 Sign in with ChatGPT；留空则不更新。";
  }
  return "OpenAI-compatible 端点使用 API Key（如 LUUP_API_KEY）；留空则不更新，密钥只写入本机配置。";
}

export function SettingsTrigger({ onOpen }: { onOpen: () => void }) {
  return (
    <AstryxButton
      data-testid="open-settings"
      label="设置"
      tooltip="设置"
      isIconOnly
      size="sm"
      variant="ghost"
      icon={<Icon icon={Cog6ToothIcon} size="sm" />}
      onClick={onOpen}
    />
  );
}

export function SettingsDialog({ open, onOpenChange }: SettingsDialogProps) {
  const client = useApiClient();
  const { config, loading, saving, error, save, reload } = useConfig();
  const [runtime, setRuntime] = useState<"live" | "deterministic">("deterministic");
  const [apiKey, setApiKey] = useState("");
  const [modelId, setModelId] = useState("");
  const [baseUrl, setBaseUrl] = useState("");
  const [provider, setProvider] = useState<ProviderId>("openai-compatible");
  const [apiSurface, setApiSurface] = useState<ApiSurface>("chat");
  const [siwc, setSiwc] = useState<SiwcStatus | null>(null);
  const [siwcBusy, setSiwcBusy] = useState(false);
  const [desktopVersion, setDesktopVersion] = useState<string | null>(null);
  const [activeTab, setActiveTab] = useState<"model" | "mcp">("model");
  const [feedback, setFeedback] = useState<{ tone: "ok" | "error"; text: string } | null>(null);
  const boxRef = useRef<HTMLDivElement>(null);
  useFocusTrap({ active: open, containerRef: boxRef, onEscape: () => onOpenChange(false) });

  useEffect(() => {
    if (!open) return;
    setActiveTab("model");
    void reload();
    setApiKey("");
    setFeedback(null);
    setSiwcBusy(false);
    const bridge = getDesktopBridge();
    if (bridge) {
      void bridge
        .getVersion()
        .then((v) => setDesktopVersion(v))
        .catch(() => setDesktopVersion(null));
    } else {
      setDesktopVersion(null);
    }
    void (async () => {
      try {
        setSiwc(await fetchSiwcStatus(client));
      } catch {
        /* 服务端 seam 未就绪时回落到 config.siwc */
      }
    })();
  }, [open, reload, client]);

  useEffect(() => {
    if (!config) return;
    setModelId(config.provider_model_id ?? config.model_id);
    setBaseUrl(config.provider_base_url ?? "");
    setRuntime(config.runtime);
    setProvider(config.provider ?? "openai-compatible");
    setApiSurface(
      config.api_surface ?? (config.provider === "openai" || config.provider === "deepseek" ? "responses" : "chat"),
    );
    setSiwc((prev) => prev ?? config.siwc ?? null);
  }, [config]);

  if (!open) return null;

  const handleSave = async () => {
    const next: ConfigSaveBody = {};
    if (config && runtime !== config.runtime) next.runtime = runtime;
    if (apiKey.trim()) next.api_key = apiKey.trim();
    const currentModel = config?.provider_model_id ?? config?.model_id ?? "";
    const currentBase = config?.provider_base_url ?? "";
    if (modelId.trim() && modelId.trim() !== currentModel) next.model_id = modelId.trim();
    if (baseUrl.trim() && baseUrl.trim() !== currentBase) next.base_url = baseUrl.trim();
    if (provider && provider !== config?.provider) next.provider = provider;
    if (apiSurface && apiSurface !== config?.api_surface) next.api_surface = apiSurface;
    if (next.api_key && !next.provider && provider) next.provider = provider;
    if (!Object.keys(next).length) {
      setFeedback({ tone: "error", text: "没有要保存的改动。" });
      return;
    }
    setFeedback(null);
    try {
      await save(next);
      setApiKey("");
      setFeedback({ tone: "ok", text: "已保存，下一次运行即生效。" });
    } catch (cause) {
      setFeedback({ tone: "error", text: cause instanceof Error ? cause.message : String(cause) });
    }
  };

  const handleSiwcStart = async () => {
    setSiwcBusy(true);
    setFeedback(null);
    try {
      const { authorize_url } = await startSiwc(client);
      await openExternalUrl(authorize_url);
      setFeedback({ tone: "ok", text: "已打开 ChatGPT 登录窗口。" });
    } catch (cause) {
      setFeedback({ tone: "error", text: cause instanceof Error ? cause.message : String(cause) });
    } finally {
      setSiwcBusy(false);
    }
  };

  const handleSiwcLogout = async () => {
    setSiwcBusy(true);
    setFeedback(null);
    try {
      const next = await logoutSiwc(client);
      setSiwc(next);
      setFeedback({ tone: "ok", text: "已退出 ChatGPT 登录。" });
    } catch (cause) {
      setFeedback({ tone: "error", text: cause instanceof Error ? cause.message : String(cause) });
    } finally {
      setSiwcBusy(false);
    }
  };

  const siwcView = siwc ?? config?.siwc ?? null;
  const credential = config?.provider_credential ?? config?.credential;

  return (
    <div
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) onOpenChange(false);
      }}
      style={{
        position: "fixed",
        inset: 0,
        zIndex: 100,
        display: "grid",
        placeItems: "center",
        padding: 16,
        background: "rgba(16, 24, 40, 0.4)",
      }}
    >
      <div
        ref={boxRef}
        role="dialog"
        aria-modal="true"
        aria-labelledby="settings-title"
        aria-describedby="settings-description"
        data-testid="settings-dialog"
        style={{
          width: "min(620px, 100%)",
          maxHeight: "calc(100dvh - 32px)",
          overflow: "auto",
          border: "1px solid #d0d5dd",
          borderRadius: 14,
          background: "#ffffff",
          boxShadow: "0 24px 60px rgba(16, 24, 40, 0.22)",
        }}
      >
        <div
          style={{
            display: "flex",
            alignItems: "center",
            padding: "16px 18px",
            borderBottom: "1px solid #e4e7ec",
          }}
        >
          <h2 id="settings-title" style={{ margin: 0, fontSize: 15, fontFamily: monoFont }}>
            系统与模型设置
            {desktopVersion ? (
              <span style={{ marginLeft: 8, fontSize: 11, fontWeight: 400, color: "#667085" }}>
                Desktop v{desktopVersion}
              </span>
            ) : null}
          </h2>
          <button
            type="button"
            aria-label="关闭设置"
            onClick={() => onOpenChange(false)}
            style={{
              marginLeft: "auto",
              display: "inline-flex",
              alignItems: "center",
              justifyContent: "center",
              padding: 6,
              borderRadius: 8,
              border: "1px solid transparent",
              background: "transparent",
              color: "#344054",
              cursor: "pointer",
            }}
          >
            <XMarkIcon width={16} height={16} aria-hidden="true" />
          </button>
        </div>

        <div
          style={{
            display: "flex",
            gap: 6,
            padding: "10px 18px 0",
            borderBottom: "1px solid #e4e7ec",
          }}
          role="tablist"
          aria-label="设置分类"
        >
          {(
            [
              ["model", "模型与凭据"],
              ["mcp", "MCP 工具"],
            ] as const
          ).map(([id, label]) => {
            const selected = activeTab === id;
            return (
              <button
                key={id}
                type="button"
                role="tab"
                aria-selected={selected}
                data-testid={`settings-tab-${id}`}
                onClick={() => setActiveTab(id)}
                style={{
                  padding: "6px 12px 9px",
                  border: "none",
                  borderBottom: selected ? "2px solid #155eef" : "2px solid transparent",
                  background: "transparent",
                  color: selected ? "#155eef" : "#667085",
                  fontSize: 13,
                  fontWeight: selected ? 600 : 500,
                  cursor: "pointer",
                }}
              >
                {label}
              </button>
            );
          })}
        </div>

        <div style={{ display: "grid", gap: 16, padding: 18 }}>
          {activeTab === "mcp" ? (
            <McpServersSection />
          ) : (
            <>
              <p id="settings-description" style={{ margin: 0, color: "#667085", fontSize: 12 }}>
                选择 provider（OpenAI / DeepSeek / OpenAI-compatible）、模型与端点。OpenAI 亦可 Sign in with ChatGPT。
              </p>
              {loading && <p>加载配置…</p>}
              {error && !feedback && (
                <p role="alert" style={{ color: "#b42318", margin: 0, fontSize: 12 }}>
                  {error.message}
                </p>
              )}
              {config && (
                <div
                  style={{
                    display: "flex",
                    flexWrap: "wrap",
                    gap: 8,
                    padding: "10px 12px",
                    borderRadius: 9,
                    background: "#f2f4f7",
                    fontFamily: monoFont,
                    fontSize: 11,
                    color: "#667085",
                  }}
                >
                  <span>当前 provider:</span>
                  <strong style={{ color: "#101828" }}>{config.provider ?? "—"}</strong>
                  <span>· 模型:</span>
                  <strong style={{ color: "#101828" }}>{config.provider_model_id ?? config.model_id}</strong>
                  {credential && <span>· 凭据：{CREDENTIAL_LABEL[credential]}</span>}
                </div>
              )}

              <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: 12 }}>
                <label style={labelStyle}>
                  本次运行模式
                  <select
                    value={runtime}
                    onChange={(event) => setRuntime(event.target.value === "live" ? "live" : "deterministic")}
                    style={controlStyle}
                  >
                    <option value="live">使用已连接的模型</option>
                    <option value="deterministic">本地流程预览</option>
                  </select>
                </label>
                <label style={labelStyle}>
                  Provider
                  <select
                    data-testid="settings-provider"
                    value={provider}
                    onChange={(e) => setProvider(e.target.value as ProviderId)}
                    style={controlStyle}
                  >
                    {PROVIDER_OPTIONS.map((opt) => (
                      <option key={opt.value} value={opt.value}>
                        {opt.label}
                      </option>
                    ))}
                  </select>
                </label>
                <label style={labelStyle}>
                  API Surface
                  <select
                    data-testid="settings-api-surface"
                    value={apiSurface}
                    onChange={(e) => setApiSurface(e.target.value as ApiSurface)}
                    style={controlStyle}
                  >
                    {SURFACE_OPTIONS.map((opt) => (
                      <option key={opt.value} value={opt.value}>
                        {opt.label}
                      </option>
                    ))}
                  </select>
                </label>
              </div>

              <label style={labelStyle}>
                API Key (只进不出)
                <input
                  data-testid="settings-api-key"
                  type="password"
                  autoComplete="off"
                  placeholder="留空则不更新"
                  value={apiKey}
                  onChange={(e) => setApiKey(e.target.value)}
                  style={controlStyle}
                />
                <small style={{ color: "#667085", fontWeight: 400 }}>{apiKeyHint(provider)}</small>
              </label>

              <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: 12 }}>
                <label style={labelStyle}>
                  模型 ID
                  <input
                    data-testid="settings-model-id"
                    placeholder={config ? `模型 id（当前 ${config.provider_model_id ?? config.model_id}）` : "模型 id"}
                    value={modelId}
                    onChange={(e) => setModelId(e.target.value)}
                    style={controlStyle}
                  />
                </label>
                <label style={labelStyle}>
                  Base URL
                  <input
                    data-testid="settings-base-url"
                    placeholder={
                      config?.provider_base_url ? `端点（当前 ${config.provider_base_url}）` : "留空 = 供应商默认端点"
                    }
                    value={baseUrl}
                    onChange={(e) => setBaseUrl(e.target.value)}
                    style={controlStyle}
                  />
                </label>
              </div>

              <Card padding={3} variant="muted" data-testid="settings-siwc">
                <VStack gap={2}>
                  <Text weight="semibold" size="sm">
                    Sign in with ChatGPT
                  </Text>
                  <Text size="sm" color="secondary">
                    {siwcView?.signed_in
                      ? `已登录${siwcView.email ? ` · ${siwcView.email}` : ""}${
                          siwcView.expires_at ? ` · 过期 ${siwcView.expires_at}` : ""
                        }`
                      : "未登录。OpenAI provider 可用此入口代替 API Key。"}
                  </Text>
                  <HStack gap={2}>
                    <AstryxButton
                      data-testid="siwc-sign-in"
                      label="Sign in with ChatGPT"
                      variant="primary"
                      size="sm"
                      isDisabled={siwcBusy || siwcView?.signed_in === true}
                      onClick={() => void handleSiwcStart()}
                    />
                    <AstryxButton
                      data-testid="siwc-logout"
                      label="退出登录"
                      variant="secondary"
                      size="sm"
                      isDisabled={siwcBusy || !siwcView?.signed_in}
                      onClick={() => void handleSiwcLogout()}
                    />
                  </HStack>
                </VStack>
              </Card>

              {feedback && (
                <p
                  role={feedback.tone === "error" ? "alert" : "status"}
                  aria-live="polite"
                  style={{ margin: 0, color: feedback.tone === "error" ? "#b42318" : "#067647", fontSize: 12 }}
                >
                  {feedback.text}
                </p>
              )}

              <div
                style={{
                  display: "flex",
                  justifyContent: "flex-end",
                  gap: 8,
                  paddingTop: 14,
                  borderTop: "1px solid #e4e7ec",
                }}
              >
                <button type="button" onClick={() => onOpenChange(false)} style={buttonStyle(false)}>
                  关闭
                </button>
                <button
                  type="button"
                  data-testid="save-settings"
                  onClick={() => void handleSave()}
                  disabled={saving}
                  style={buttonStyle(true)}
                >
                  {saving ? "保存中…" : "保存"}
                </button>
              </div>
            </>
          )}
        </div>
      </div>
    </div>
  );
}
