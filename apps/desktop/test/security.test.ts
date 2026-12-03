import assert from "node:assert/strict";
import { describe, test } from "vitest";

import { isAllowedExternalUrl, isAllowedNavigation, isAllowedPermission, isTrustedSenderUrl } from "../src/security.js";

const ORIGIN = "http://127.0.0.1:51234";

describe("desktop security guards", () => {
  test("isTrustedSenderUrl 仅放行完全同源的 sender URL", () => {
    assert.equal(isTrustedSenderUrl(`${ORIGIN}/autoresearch`, ORIGIN), true);
    assert.equal(isTrustedSenderUrl(`${ORIGIN}/papers?id=1`, ORIGIN), true);
    assert.equal(isTrustedSenderUrl("http://127.0.0.1:9999/autoresearch", ORIGIN), false);
    assert.equal(isTrustedSenderUrl("https://evil.example/autoresearch", ORIGIN), false);
    assert.equal(isTrustedSenderUrl("file:///etc/passwd", ORIGIN), false);
    assert.equal(isTrustedSenderUrl("not-a-url", ORIGIN), false);
    assert.equal(isTrustedSenderUrl(null, ORIGIN), false);
  });

  test("isAllowedPermission 默认拒绝，仅同源剪贴板权限放行", () => {
    assert.equal(isAllowedPermission("clipboard-read", ORIGIN, ORIGIN), true);
    assert.equal(isAllowedPermission("clipboard-sanitized-write", `${ORIGIN}/autoresearch`, ORIGIN), true);
    assert.equal(isAllowedPermission("clipboard-read", "https://evil.example", ORIGIN), false);
    assert.equal(isAllowedPermission("media", ORIGIN, ORIGIN), false);
    assert.equal(isAllowedPermission("geolocation", ORIGIN, ORIGIN), false);
    assert.equal(isAllowedPermission("notifications", ORIGIN, ORIGIN), false);
  });

  test("isAllowedExternalUrl 仅放行 http/https 外链", () => {
    assert.equal(isAllowedExternalUrl("https://chatgpt.com/auth"), true);
    assert.equal(isAllowedExternalUrl("http://example.com/docs"), true);
    assert.equal(isAllowedExternalUrl("file:///Applications/Calculator.app"), false);
    assert.equal(isAllowedExternalUrl("javascript:alert(1)"), false);
    assert.equal(isAllowedExternalUrl("data:text/html,hi"), false);
    assert.equal(isAllowedExternalUrl("not-a-url"), false);
  });

  test("isAllowedNavigation 仅允许同源内跳转", () => {
    assert.equal(isAllowedNavigation(`${ORIGIN}/autoresearch`, ORIGIN), true);
    assert.equal(isAllowedNavigation("https://external.example/path", ORIGIN), false);
    assert.equal(isAllowedNavigation("file:///etc/passwd", ORIGIN), false);
  });
});
