import path from "node:path";

export interface AutostartStatus {
  supported: boolean;
  enabled: boolean;
  taskName: string;
  targetPath: string;
  detail?: string;
}

const TASK_NAME = "GMcp";

function isWindows(): boolean {
  return process.platform === "win32";
}

function getTargetCommand(): string {
  const execBase = path.basename(process.execPath).toLowerCase();
  const isCompiled = execBase !== "bun" && execBase !== "bun.exe";
  return isCompiled ? process.execPath : path.resolve(process.cwd(), "gmcp.exe");
}

async function runCmd(args: string[], timeoutMs = 8000): Promise<{ exitCode: number; stdout: string; stderr: string }> {
  const proc = Bun.spawn(args, {
    stdout: "pipe",
    stderr: "pipe",
    stdin: "ignore",
    windowsHide: true,
  });
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    try {
      proc.kill();
    } catch {
      // ignore
    }
  }, timeoutMs);
  const [stdout, stderr, exitCode] = await Promise.all([
    new Response(proc.stdout).text().catch(() => ""),
    new Response(proc.stderr).text().catch(() => ""),
    proc.exited.catch(() => -1),
  ]);
  clearTimeout(timer);
  return { exitCode, stdout, stderr: timedOut ? "Command timed out" : stderr };
}

export async function getAutostartStatus(): Promise<AutostartStatus> {
  const targetPath = getTargetCommand();
  if (!isWindows()) {
    return { supported: false, enabled: false, taskName: TASK_NAME, targetPath, detail: "Supported on Windows only" };
  }
  const res = await runCmd(["schtasks", "/Query", "/TN", TASK_NAME, "/FO", "LIST"]);
  if (res.exitCode !== 0) {
    return { supported: true, enabled: false, taskName: TASK_NAME, targetPath };
  }
  return { supported: true, enabled: true, taskName: TASK_NAME, targetPath, detail: "Windows Scheduled Task registered" };
}

export async function setAutostartEnabled(enabled: boolean): Promise<{ ok: boolean; status: AutostartStatus; error?: string }> {
  const targetPath = getTargetCommand();
  if (!isWindows()) {
    return {
      ok: false,
      status: { supported: false, enabled: false, taskName: TASK_NAME, targetPath, detail: "Supported on Windows only" },
      error: "Auto-start toggle is supported on Windows only",
    };
  }

  if (!enabled) {
    const del = await runCmd(["schtasks", "/Delete", "/TN", TASK_NAME, "/F"]);
    const status = await getAutostartStatus();
    if (del.exitCode !== 0 && status.enabled) {
      return { ok: false, status, error: del.stderr.trim() || del.stdout.trim() || "Failed to remove scheduled task" };
    }
    return { ok: true, status };
  }

  const workDir = path.dirname(targetPath);
  const escapedExe = targetPath.replaceAll("'", "''");
  const escapedDir = workDir.replaceAll("'", "''");
  const psScript = [
    `$action = New-ScheduledTaskAction -Execute '${escapedExe}' -WorkingDirectory '${escapedDir}';`,
    "$trigger = New-ScheduledTaskTrigger -AtLogOn;",
    "$settings = New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -ExecutionTimeLimit ([TimeSpan]::Zero) -RestartCount 3 -RestartInterval (New-TimeSpan -Minutes 1);",
    `Register-ScheduledTask -TaskName '${TASK_NAME}' -Action $action -Trigger $trigger -Settings $settings -Force | Out-Null;`,
  ].join(" ");

  const res = await runCmd(["powershell", "-NoProfile", "-Command", psScript], 12_000);
  const status = await getAutostartStatus();
  if (res.exitCode !== 0) {
    return { ok: false, status, error: res.stderr.trim() || res.stdout.trim() || "Failed to register scheduled task" };
  }
  return { ok: true, status };
}

export function scheduleSelfRestart(): boolean {
  if (!isWindows()) return false;
  const targetPath = getTargetCommand();
  const workDir = path.dirname(targetPath);
  const escapedExe = targetPath.replaceAll("'", "''");
  const escapedDir = workDir.replaceAll("'", "''");
  // Wait 2.0s for this process to finish teardown & free the port, then launch detached via WMI so it survives exit.
  const psScript = `Start-Sleep -Milliseconds 2000; Invoke-CimMethod -ClassName Win32_Process -MethodName Create -Arguments @{ CommandLine = '"${escapedExe}"'; CurrentDirectory = '${escapedDir}' } | Out-Null`;
  try {
    const proc = Bun.spawn(["powershell", "-NoProfile", "-Command", psScript], {
      stdout: "ignore",
      stderr: "ignore",
      stdin: "ignore",
      windowsHide: true,
    });
    proc.unref();
    return true;
  } catch {
    return false;
  }
}
