const ALLOWED_PERMISSIONS = new Set(["clipboard-read", "clipboard-sanitized-write"]);

function tryParseUrl(rawUrl: string | null | undefined): URL | null {
  if (!rawUrl || typeof rawUrl !== "string") return null;
  try {
    return new URL(rawUrl);
  } catch {
    return null;
  }
}

export function isTrustedSenderUrl(rawUrl: string | null | undefined, allowedOrigin: string): boolean {
  const sender = tryParseUrl(rawUrl);
  const allowed = tryParseUrl(allowedOrigin);
  if (!sender || !allowed) return false;
  return sender.origin === allowed.origin;
}

export function isAllowedPermission(permission: string, requestingOrigin: string, allowedOrigin: string): boolean {
  if (!ALLOWED_PERMISSIONS.has(permission)) return false;
  return isTrustedSenderUrl(requestingOrigin, allowedOrigin);
}

export function isAllowedExternalUrl(rawUrl: string): boolean {
  const parsed = tryParseUrl(rawUrl);
  if (!parsed) return false;
  return parsed.protocol === "https:" || parsed.protocol === "http:";
}

export function isAllowedNavigation(targetUrl: string, allowedOrigin: string): boolean {
  return isTrustedSenderUrl(targetUrl, allowedOrigin);
}
