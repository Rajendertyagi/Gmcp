import { afterEach, describe, expect, test } from "bun:test";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { loadConfig } from "../src/config.ts";
import { TokenStore } from "../src/auth/tokens.ts";
import { AuditLog } from "../src/security/audit.ts";
import { createMcpRoutes } from "../src/http/routes-mcp.ts";
import { RepoEventBus } from "../src/mcp/events.ts";
import { TailBuffer, buildShellArgv, killAllManagedProcesses } from "../src/mcp/tools/proc.ts";
import { SnapshotStore } from "../src/store/snapshots.ts";
import { RepoRegistryStore } from "../src/repos/registry.ts";

const tempDirs: string[] = [];
const servers: Array<ReturnType<typeof Bun.serve>> = [];

async function makeTempDir(): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), "gmcp-b3-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  await killAllManagedProcesses();
  while (servers.length > 0) {
    const s = servers.pop();
    if (s) await s.stop(true);
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) await rm(dir, { recursive: true, force: true });
  }
});

function parseSseJson(text: string): unknown[] {
  const trimmed = text.trim();
  if (trimmed.startsWith("{") || trimmed.startsWith("[")) {
    try { return [JSON.parse(trimmed)]; } catch {}
  }
  const messages: unknown[] = [];
  for (const block of text.split(/\r?\n\r?\n/)) {
    const data = block
      .split(/\r?\n/)
      .filter((l) => l.startsWith("data:"))
      .map((l) => l.slice(5).trimStart())
      .join("\n")
      .trim();
    if (!data) continue;
    try {
      messages.push(JSON.parse(data));
    } catch {}
  }
  return messages;
}

async function mcpCall(base: string, route: string, name: string, args: Record<string, unknown>) {
  const res = await fetch(`${base}${route}`, {
    method: "POST",
    headers: { "content-type": "application/json", accept: "application/json, text/event-stream" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }),
  });
  const text = await res.text();
  const msgs = parseSseJson(text) as Array<{ result?: { content?: Array<{ text?: string }>; isError?: boolean } }>;
  const contentText = msgs[0]?.result?.content?.[0]?.text ?? "";
  let json: unknown = null;
  try {
    json = JSON.parse(contentText);
  } catch {}
  return { status: res.status, isError: Boolean(msgs[0]?.result?.isError), text: contentText, json };
}

async function mcpList(base: string, route: string): Promise<string[]> {
  const res = await fetch(`${base}${route}`, {
    method: "POST",
    headers: { "content-type": "application/json", accept: "application/json, text/event-stream" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }),
  });
  const msgs = parseSseJson(await res.text()) as Array<{ result?: { tools?: Array<{ name: string }> } }>;
  return (msgs[0]?.result?.tools ?? []).map((t) => t.name).sort();
}

async function startEnv() {
  const dir = await makeTempDir();
  const dataDir = path.join(dir, "data");
  const repoDir = path.join(dir, "repo");
  await mkdir(dataDir, { recursive: true });
  await mkdir(repoDir, { recursive: true });
  await writeFile(path.join(repoDir, "index.html"), "<h1>Hello</h1>");
  await writeFile(path.join(repoDir, "evil.exe"), "MZ");

  const { config } = await loadConfig(dataDir, { GMCP_BIND_HOST: "127.0.0.1" });
  const tokens = new TokenStore(dataDir);
  await tokens.load();
  const audit = new AuditLog(dataDir, () => config.limits.maxAuditFileBytes);
  const events = new RepoEventBus();
  const snapshots = new SnapshotStore(dataDir);
  const repos = new RepoRegistryStore(dataDir, tokens);
  await repos.load();
  await repos.upsertRepo({
    id: "demo",
    name: "Demo",
    path: repoDir,
    enabled: true,
    profile: "power",
    allowWrite: true,
    allowShell: true,
  });

  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    routes: {
      ...createMcpRoutes({ config, registry: repos, tokens, version: "test", serverName: "gmcp-test", getPublicBaseUrl: () => "", audit, events, snapshots }),
    },
    fetch() {
      return new Response("no", { status: 404 });
    },
  });
  servers.push(server);
  return { base: server.url.toString().replace(/\/$/, ""), repoDir };
}

describe("Batch 3 MCP tools", () => {
  test("TailBuffer preserves head and tail and reports omitted bytes", () => {
    const tb = new TailBuffer(8, 12);
    tb.push(new TextEncoder().encode("HEAD1234"));
    tb.push(new TextEncoder().encode("MIDDLE_SKIPPED_TEXT_"));
    tb.push(new TextEncoder().encode("END_TAIL1234"));
    expect(tb.truncated).toBe(true);
    const out = tb.toString();
    expect(out.startsWith("HEAD1234")).toBe(true);
    expect(out.endsWith("END_TAIL1234")).toBe(true);
    expect(out).toContain("omitted 20 bytes");
  });

  test("run_cmd auto-hands off to proc_manage after waitMs, and supports logs + stop", async () => {
    const { base } = await startEnv();
    const res = await mcpCall(base, "/mcp/demo", "run_cmd", {
      cmd: [process.execPath, "-e", "console.log('started'); setInterval(() => console.log('tick'), 100)"],
      waitMs: 300,
    });
    expect(res.isError).toBe(false);
    const j = res.json as { status: string; handedOff: boolean; processId: string; stdoutSoFar: string };
    expect(j.status).toBe("running");
    expect(j.handedOff).toBe(true);
    expect(j.stdoutSoFar).toContain("started");

    const logs = await mcpCall(base, "/mcp/demo", "proc_manage", { action: "logs", processId: j.processId });
    expect(logs.isError).toBe(false);
    expect((logs.json as { status: string }).status).toBe("running");

    const stopped = await mcpCall(base, "/mcp/demo", "proc_manage", { action: "stop", processId: j.processId });
    expect(stopped.isError).toBe(false);
    expect((stopped.json as { status: string }).status).toBe("exited");
  });

  test("run_cmd shell mode auto-detects shell and runs command", async () => {
    const { base } = await startEnv();
    const res = await mcpCall(base, "/mcp/demo", "run_cmd", {
      command: "echo BATCH3_SHELL_OK",
    });
    expect(res.isError).toBe(false);
    const j = res.json as { ok: boolean; shell: string; stdout: string };
    expect(j.ok).toBe(true);
    expect(j.shell.length).toBeGreaterThan(0);
    expect(j.stdout).toContain("BATCH3_SHELL_OK");
  });

  test("proc_manage supports piped stdin, close_stdin, list, and restart", async () => {
    const { base } = await startEnv();
    const started = await mcpCall(base, "/mcp/demo", "proc_manage", {
      action: "start",
      cmd: [
        process.execPath,
        "-e",
        "let d=''; process.stdin.on('data', c => d += c); process.stdin.on('end', () => console.log('ECHO:' + d.trim()));",
      ],
    });
    expect(started.isError).toBe(false);
    const pid = (started.json as { processId: string }).processId;

    const inp = await mcpCall(base, "/mcp/demo", "proc_manage", {
      action: "input",
      processId: pid,
      input: "hello-gmcp",
      appendNewline: true,
    });
    expect(inp.isError).toBe(false);

    const cl = await mcpCall(base, "/mcp/demo", "proc_manage", { action: "close_stdin", processId: pid });
    expect(cl.isError).toBe(false);

    await Bun.sleep(250);
    const logs = await mcpCall(base, "/mcp/demo", "proc_manage", { action: "logs", processId: pid });
    expect((logs.json as { stdout: string; status: string }).stdout).toContain("ECHO:hello-gmcp");
    expect((logs.json as { status: string }).status).toBe("exited");

    const list = await mcpCall(base, "/mcp/demo", "proc_manage", { action: "list" });
    expect((list.json as { count: number }).count).toBeGreaterThanOrEqual(1);

    const restarted = await mcpCall(base, "/mcp/demo", "proc_manage", { action: "restart", processId: pid });
    expect(restarted.isError).toBe(false);
    const newPid = (restarted.json as { processId: string }).processId;
    expect(newPid).not.toBe(pid);
    await mcpCall(base, "/mcp/demo", "proc_manage", { action: "stop", processId: newPid });
  });

  test("show_in_panel and get_panel_state validate localhost URLs and enforce /ro gating", async () => {
    const { base } = await startEnv();
    const roTools = await mcpList(base, "/mcp/demo/ro");
    expect(roTools).toContain("get_panel_state");
    expect(roTools).not.toContain("show_in_panel");
    expect(roTools).not.toContain("proc_manage");
    expect(roTools).not.toContain("open_file");

    // Non-loopback URL rejected
    const bad = await mcpCall(base, "/mcp/demo", "show_in_panel", { url: "https://evil.example.com" });
    expect(bad.isError).toBe(true);

    // Approved localhost URL works
    const okUrl = await mcpCall(base, "/mcp/demo", "show_in_panel", {
      url: "http://127.0.0.1:3000/app",
      title: "Dev Server",
    });
    expect(okUrl.isError).toBe(false);
    const st1 = await mcpCall(base, "/mcp/demo/ro", "get_panel_state", {});
    expect((st1.json as { active: boolean; panel: { mode: string; url: string } }).active).toBe(true);
    expect((st1.json as { panel: { url: string } }).panel.url).toBe("http://127.0.0.1:3000/app");

    // Workspace file preview works
    const okFile = await mcpCall(base, "/mcp/demo", "show_in_panel", { path: "index.html", note: "Preview" });
    expect(okFile.isError).toBe(false);
    const st2 = await mcpCall(base, "/mcp/demo/ro", "get_panel_state", {});
    expect((st2.json as { panel: { mode: string; path: string } }).panel.path).toBe("index.html");

    // Clear works
    await mcpCall(base, "/mcp/demo", "show_in_panel", { clear: true });
    const st3 = await mcpCall(base, "/mcp/demo/ro", "get_panel_state", {});
    expect((st3.json as { active: boolean }).active).toBe(false);
  });

  test("open_file blocks unsafe executable extensions", async () => {
    const { base } = await startEnv();
    const res = await mcpCall(base, "/mcp/demo", "open_file", { path: "evil.exe", action: "open" });
    expect(res.isError).toBe(true);
    expect(res.text.toLowerCase()).toContain("blocked");
  });

  test("audit regressions: show_in_panel blocks own port & credentials, proc_manage redacts label", async () => {
    const { base } = await startEnv();

    // Default test config port is 8788
    const ownPort = await mcpCall(base, "/mcp/demo", "show_in_panel", { url: "http://127.0.0.1:8788/admin" });
    expect(ownPort.isError).toBe(true);
    expect(ownPort.text).toContain("own port");

    const creds = await mcpCall(base, "/mcp/demo", "show_in_panel", { url: "http://user:pass@127.0.0.1:3000/" });
    expect(creds.isError).toBe(true);
    expect(creds.text.toLowerCase()).toContain("credentials");

    // proc_manage redacts token in command label
    const started = await mcpCall(base, "/mcp/demo", "proc_manage", {
      action: "start",
      cmd: [process.execPath, "-e", "console.log('at_SECRET12345')"],
    });
    expect(started.isError).toBe(false);
    const j = started.json as { processId: string; label: string };
    expect(j.label).not.toContain("at_SECRET12345");
    expect(j.label).toContain("[REDACTED]");
    await mcpCall(base, "/mcp/demo", "proc_manage", { action: "stop", processId: j.processId });
  });

  test("stress-test polish: fs_edit_file verify.command shell string and ENOENT hint, open_file clean Not found", async () => {
    const { base, repoDir } = await startEnv();
    await writeFile(path.join(repoDir, "v.txt"), "hello\n");

    const ok = await mcpCall(base, "/mcp/demo", "fs_edit_file", {
      path: "v.txt",
      target: "hello",
      replacement: "world",
      verify: { command: "echo VERIFY_SHELL_OK" },
    });
    expect(ok.isError).toBe(false);
    expect((ok.json as { verify: { output: string } }).verify.output).toContain("VERIFY_SHELL_OK");

    const bad = await mcpCall(base, "/mcp/demo", "fs_edit_file", {
      path: "v.txt",
      target: "world",
      replacement: "broken",
      verify: { cmd: ["__missing_verify_bin__"] },
      rollbackOnFail: true,
    });
    expect(bad.isError).toBe(true);
    expect((bad.json as { rolledBack: boolean; verify: { output: string } }).rolledBack).toBe(true);
    expect((bad.json as { verify: { output: string } }).verify.output).toContain("verify.command");

    const miss = await mcpCall(base, "/mcp/demo", "open_file", { path: "nope.txt", action: "reveal" });
    expect(miss.isError).toBe(true);
    expect(miss.text).toContain("Not found: nope.txt");
    expect(miss.text).not.toContain("ENOENT:");
  });

  test("buildShellArgv injects UTF-8 preamble for PowerShell and CMD", () => {
    const pwsh = buildShellArgv({ kind: "pwsh", bin: "pwsh.exe" }, "echo hi");
    expect(pwsh[0]).toBe("pwsh.exe");
    expect(pwsh[pwsh.length - 1]).toContain("[Console]::OutputEncoding = [System.Text.Encoding]::UTF8");
    expect(pwsh[pwsh.length - 1]).toContain("$OutputEncoding = [System.Text.Encoding]::UTF8");
    expect(pwsh[pwsh.length - 1]).toContain("echo hi");

    const ps = buildShellArgv({ kind: "powershell", bin: "powershell.exe" }, "Get-Date");
    expect(ps[ps.length - 1]).toContain("[Console]::OutputEncoding = [System.Text.Encoding]::UTF8");

    const cmd = buildShellArgv({ kind: "cmd", bin: "cmd.exe" }, "echo hi");
    expect(cmd[cmd.length - 1]).toBe("chcp 65001 > nul && echo hi");
  });
});
