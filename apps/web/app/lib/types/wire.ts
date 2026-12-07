export type ProviderId = "openai" | "deepseek" | "openai-compatible";

export type ApiSurface = "responses" | "chat";

export type SiwcStatus = {
  signed_in: boolean;
  email?: string | null;
  expires_at?: string | null;
  client_id_present?: boolean;
};

export type ProviderCredential = "override" | "siwc" | "environment" | "absent";

export type ConfigStatus = {
  runtime: "live" | "deterministic";
  credential?: "override" | "environment" | "absent";
  model_id: string;
  base_url: string;
  provider?: ProviderId;
  api_surface?: ApiSurface;
  provider_credential?: ProviderCredential;
  provider_model_id?: string;
  provider_base_url?: string | null;
  siwc?: SiwcStatus;
};

export type ConfigSaveBody = {
  runtime?: ConfigStatus["runtime"];
  api_key?: string;
  model_id?: string;
  base_url?: string;
  provider?: ProviderId;
  api_surface?: ApiSurface;
};

/** RFC 9457 Problem Details 子集 + 兼容 detail 字段 */
export type ApiErrorBody = {
  type?: string;
  title?: string;
  status?: number;
  detail?: string;
  code?: string;
  resolution?: string;
  instance?: string;
};

export type McpTransportType = "http" | "sse" | "stdio";

export type McpServerView = {
  id: string;
  name: string;
  transport: McpTransportType;
  enabled: boolean;
  url?: string;
  headerKeys: string[];
  command?: string;
  args: string[];
  envKeys: string[];
};

export type McpServerCreateBody = {
  name: string;
  transport: McpTransportType;
  enabled?: boolean;
  url?: string;
  headers?: Record<string, string>;
  command?: string;
  args?: string[];
  env?: Record<string, string>;
};

export type McpServerUpdateBody = Partial<McpServerCreateBody>;

export type McpProbeResult =
  | { ok: true; tools: string[]; latencyMs: number }
  | { ok: false; tools: string[]; latencyMs: number; error: string };
