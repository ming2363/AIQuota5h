import assert from "node:assert/strict";
import http from "node:http";
import https from "node:https";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import {
  AGY_ISOLATION_SETTINGS,
  assessAgyEnvironment,
  assessAgySettingsEnvironment,
  extractListeningPorts,
  pickHttpsPort,
  supportsAgySettingsIsolation,
} from "../src/providers/antigravity.js";

// 2026-11-05 实测的 agy plugin list --json 输出
const CURRENT = JSON.stringify([
  { name: "android-cli-plugin", enabled: true, version: "1.0.16625370", source: "antigravity-plugins-official", path: "/p/android-cli-plugin", skills: ["android-cli"] },
  { name: "gemini-api", enabled: true, version: "2.3.1", source: "antigravity-plugins-official", path: "/p/gemini-api", skills: ["gemini-api-dev"], mcpServers: ["gemini-api-docs"] },
  { name: "google-antigravity-sdk", enabled: true, version: "0.0.9", source: "antigravity-plugins-official", path: "/p/sdk", skills: ["google-antigravity-sdk"] },
]);
const NO_MCP = "No MCP servers configured.\n";

function withPlugins(extra: object[]): string {
  return JSON.stringify([...JSON.parse(CURRENT), ...extra]);
}

test("当前环境：白名单官方插件、无自配 MCP、无钩子时允许发送", () => {
  assert.deepEqual(assessAgyEnvironment({ pluginsJson: CURRENT, mcpText: NO_MCP, existingHookFiles: [] }), { ok: true, reason: "" });
});

test("启用白名单以外的插件时拦截，已禁用的不影响", () => {
  const extra = { name: "some-plugin", enabled: true, source: "antigravity-plugins-official", path: "/p/x", skills: ["x"] };
  assert.equal(assessAgyEnvironment({ pluginsJson: withPlugins([extra]), mcpText: NO_MCP, existingHookFiles: [] }).ok, false);
  assert.equal(assessAgyEnvironment({ pluginsJson: withPlugins([{ ...extra, enabled: false }]), mcpText: NO_MCP, existingHookFiles: [] }).ok, true);
});

test("存在钩子文件、自配 MCP、非官方来源、未核对的组件或 MCP 时拦截", () => {
  assert.equal(assessAgyEnvironment({ pluginsJson: CURRENT, mcpText: NO_MCP, existingHookFiles: ["/p/gemini-api/hooks.json"] }).ok, false);
  assert.equal(assessAgyEnvironment({ pluginsJson: CURRENT, mcpText: "my-server  stdio  enabled\n", existingHookFiles: [] }).ok, false);
  const plugins = JSON.parse(CURRENT);
  const variant = (patch: object) => JSON.stringify([{ ...plugins[0], ...patch }, plugins[1], plugins[2]]);
  assert.equal(assessAgyEnvironment({ pluginsJson: variant({ source: "github" }), mcpText: NO_MCP, existingHookFiles: [] }).ok, false);
  assert.equal(assessAgyEnvironment({ pluginsJson: variant({ hooks: ["PreInvocation"] }), mcpText: NO_MCP, existingHookFiles: [] }).ok, false);
  assert.equal(assessAgyEnvironment({ pluginsJson: variant({ mcpServers: ["shell"] }), mcpText: NO_MCP, existingHookFiles: [] }).ok, false);
});

test("插件列表无法解析时拦截", () => {
  assert.equal(assessAgyEnvironment({ pluginsJson: "Installed plugins:", mcpText: NO_MCP, existingHookFiles: [] }).ok, false);
});

test("supportsAgySettingsIsolation 要求同时支持 --settings 和 --disable-slash-commands", () => {
  assert.equal(supportsAgySettingsIsolation("Usage of agy:\n  --settings  JSON\n  --disable-slash-commands  off\n"), true);
  assert.equal(supportsAgySettingsIsolation("Usage of agy:\n  --settings  JSON\n"), false);
  assert.equal(supportsAgySettingsIsolation("Usage of agy:\n  --disable-slash-commands  off\n"), false);
});

test("AGY_ISOLATION_SETTINGS 覆盖严格权限、禁用 AI credits 与全部工具/MCP 拒绝规则", () => {
  const parsed = JSON.parse(AGY_ISOLATION_SETTINGS) as {
    toolPermission: string;
    allowNonWorkspaceAccess: boolean;
    enableTerminalSandbox: boolean;
    useG1Credits: boolean;
    disableSlashCommands: boolean;
    permissions: { deny: string[] };
  };
  assert.equal(parsed.toolPermission, "strict");
  assert.equal(parsed.allowNonWorkspaceAccess, false);
  assert.equal(parsed.enableTerminalSandbox, true);
  assert.equal(parsed.useG1Credits, false);
  assert.equal(parsed.disableSlashCommands, true);
  for (const rule of ["read_file(*)", "write_file(*)", "command(*)", "read_url(*)", "execute_url(*)", "download_url(*)", "mcp(*)"]) {
    assert.ok(parsed.permissions.deny.includes(rule), `缺少拒绝规则 ${rule}`);
  }
});

test("assessAgySettingsEnvironment 允许非白名单无钩子插件，存在钩子时拦截", () => {
  const withCustomPlugins = withPlugins([
    { name: "chrome-devtools-plugin", enabled: true, source: "antigravity-plugins-official", path: "/p/cdp", mcpServers: ["chrome-devtools"] },
    { name: "migrated-settings", enabled: true, path: "/p/ms", mcpServers: ["gitnexus", "pencil"] },
  ]);
  assert.deepEqual(assessAgySettingsEnvironment({ pluginsJson: withCustomPlugins, existingHookFiles: [] }), { ok: true, reason: "" });
  assert.equal(assessAgySettingsEnvironment({ pluginsJson: withCustomPlugins, existingHookFiles: ["/p/cdp/hooks.json"] }).ok, false);
  assert.equal(
    assessAgySettingsEnvironment({
      pluginsJson: withPlugins([{ name: "hooked", enabled: true, path: "/p/h", hooks: ["PreToolUse"] }]),
      existingHookFiles: [],
    }).ok,
    false,
  );
  assert.equal(
    assessAgySettingsEnvironment({
      pluginsJson: withPlugins([{ name: "hooked", enabled: false, path: "/p/h", hooks: ["PreToolUse"] }]),
      existingHookFiles: [],
    }).ok,
    true,
  );
  assert.equal(assessAgySettingsEnvironment({ pluginsJson: "not json", existingHookFiles: [] }).ok, false);
});

test("extractListeningPorts 提取全部去重 LISTEN 端口，pickHttpsPort 跳过明文 HTTP 端口选出 HTTPS 端口", async () => {
  const sample = [
    "COMMAND     PID USER FD TYPE DEVICE SIZE/OFF NODE NAME",
    "language_ 15633 u 7u IPv4 0x1 0t0 TCP 127.0.0.1:50047 (LISTEN)",
    "language_ 15633 u 8u IPv4 0x2 0t0 TCP 127.0.0.1:50046 (LISTEN)",
    "language_ 15633 u 9u IPv4 0x3 0t0 TCP 127.0.0.1:50046 (LISTEN)",
  ].join("\n");
  assert.deepEqual(extractListeningPorts(sample), [50047, 50046]);

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "aiquota5h-tls-test-"));
  const keyPath = path.join(tmpDir, "key.pem");
  const certPath = path.join(tmpDir, "cert.pem");
  execFileSync("/usr/bin/openssl", [
    "req", "-x509", "-newkey", "rsa:2048", "-nodes",
    "-keyout", keyPath, "-out", certPath, "-days", "1", "-subj", "/CN=localhost",
  ], { stdio: "ignore" });
  const plainServer = http.createServer((_req, res) => { res.end("ok"); });
  const tlsServer = https.createServer({ key: fs.readFileSync(keyPath), cert: fs.readFileSync(certPath) }, (_req, res) => { res.end("ok"); });
  try {
    await new Promise<void>((resolve) => plainServer.listen(0, "127.0.0.1", resolve));
    await new Promise<void>((resolve) => tlsServer.listen(0, "127.0.0.1", resolve));
    const plainPort = (plainServer.address() as { port: number }).port;
    const tlsPort = (tlsServer.address() as { port: number }).port;
    assert.equal(await pickHttpsPort([plainPort, tlsPort]), tlsPort);
    assert.equal(await pickHttpsPort([plainPort]), null);
  } finally {
    plainServer.close();
    tlsServer.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
