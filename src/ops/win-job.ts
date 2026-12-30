import path from "node:path";

export interface WinJobHandle {
  assignPid(pid: number): boolean;
  terminate(exitCode?: number): boolean;
  close(): void;
  isClosed(): boolean;
}

export interface WinProcessIdentityCheck {
  alive: boolean;
  verified: boolean;
  reason?: string;
}

const JOB_OBJECT_EXTENDED_LIMIT_INFORMATION_CLASS = 9;
const JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE = 0x00002000;
const PROCESS_SET_QUOTA = 0x0100;
const PROCESS_TERMINATE = 0x0001;
const PROCESS_QUERY_LIMITED_INFORMATION = 0x1000;
const STILL_ACTIVE = 259;
const WINDOWS_EPOCH_OFFSET_MS = 11_644_473_600_000n;

// 64-bit Windows JOBOBJECT_EXTENDED_LIMIT_INFORMATION layout:
// - BasicLimitInformation (64 bytes on x64/arm64):
//   - PerProcessUserTimeLimit: i64 (0)
//   - PerJobUserTimeLimit: i64 (8)
//   - LimitFlags: u32 (16)
//   - ...
// - IoInfo (48 bytes)
// - ProcessMemoryLimit / JobMemoryLimit / PeakProcessMemoryUsed / PeakJobMemoryUsed (32 bytes)
// Total = 144 bytes on 64-bit Windows.
const EXTENDED_LIMIT_INFO_SIZE_64 = 144;
const LIMIT_FLAGS_OFFSET = 16;

interface Kernel32Symbols {
  CreateJobObjectW: (lpJobAttributes: number | bigint | null, lpName: number | bigint | null) => number | bigint | null;
  SetInformationJobObject: (
    hJob: number | bigint,
    jobObjectInformationClass: number,
    lpJobObjectInformation: Uint8Array,
    cbJobObjectInformationLength: number,
  ) => number;
  OpenProcess: (dwDesiredAccess: number, bInheritHandle: number, dwProcessId: number) => number | bigint | null;
  AssignProcessToJobObject: (hJob: number | bigint, hProcess: number | bigint) => number;
  TerminateJobObject: (hJob: number | bigint, uExitCode: number) => number;
  GetExitCodeProcess: (hProcess: number | bigint, lpExitCode: Uint32Array) => number;
  GetProcessTimes: (
    hProcess: number | bigint,
    lpCreationTime: BigUint64Array,
    lpExitTime: BigUint64Array,
    lpKernelTime: BigUint64Array,
    lpUserTime: BigUint64Array,
  ) => number;
  QueryFullProcessImageNameW: (
    hProcess: number | bigint,
    dwFlags: number,
    lpExeName: Uint16Array,
    lpdwSize: Uint32Array,
  ) => number;
  CloseHandle: (hObject: number | bigint) => number;
  GetLastError: () => number;
}

let cachedKernel32: Kernel32Symbols | null | undefined;

function isSupportedWin64(): boolean {
  return process.platform === "win32" && (process.arch === "x64" || process.arch === "arm64");
}

function isNullHandle(handle: number | bigint | null | undefined): boolean {
  if (handle === null || handle === undefined) return true;
  if (typeof handle === "bigint") return handle === 0n;
  return handle === 0;
}

function loadKernel32(): Kernel32Symbols | null {
  if (cachedKernel32 !== undefined) return cachedKernel32;
  if (!isSupportedWin64()) {
    cachedKernel32 = null;
    return null;
  }
  try {
    // Dynamic require so non-Windows / non-Bun environments never fail at module load.
    const ffi = require("bun:ffi") as typeof import("bun:ffi");
    const lib = ffi.dlopen("kernel32.dll", {
      CreateJobObjectW: { args: ["ptr", "ptr"], returns: "ptr" },
      SetInformationJobObject: { args: ["ptr", "u32", "ptr", "u32"], returns: "i32" },
      OpenProcess: { args: ["u32", "i32", "u32"], returns: "ptr" },
      AssignProcessToJobObject: { args: ["ptr", "ptr"], returns: "i32" },
      TerminateJobObject: { args: ["ptr", "u32"], returns: "i32" },
      GetExitCodeProcess: { args: ["ptr", "ptr"], returns: "i32" },
      GetProcessTimes: { args: ["ptr", "ptr", "ptr", "ptr", "ptr"], returns: "i32" },
      QueryFullProcessImageNameW: { args: ["ptr", "u32", "ptr", "ptr"], returns: "i32" },
      CloseHandle: { args: ["ptr"], returns: "i32" },
      GetLastError: { args: [], returns: "u32" },
    });
    cachedKernel32 = lib.symbols as unknown as Kernel32Symbols;
    return cachedKernel32;
  } catch {
    cachedKernel32 = null;
    return null;
  }
}

/**
 * Creates a fresh Windows Job Object configured with JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE
 * (without breakaway flags) so the OS kernel deterministically terminates the assigned
 * worker and all of its descendants when the job handle is terminated or closed.
 *
 * Returns `null` cleanly on POSIX, 32-bit Windows, or if Win32 FFI fails.
 */
export function createWinJobObject(): WinJobHandle | null {
  const k32 = loadKernel32();
  if (!k32) return null;

  let jobHandle: number | bigint | null = null;
  try {
    jobHandle = k32.CreateJobObjectW(null, null);
    if (isNullHandle(jobHandle)) {
      return null;
    }

    const info = new Uint8Array(EXTENDED_LIMIT_INFO_SIZE_64);
    const view = new DataView(info.buffer);
    view.setUint32(LIMIT_FLAGS_OFFSET, JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE, true);

    const configured = k32.SetInformationJobObject(
      jobHandle!,
      JOB_OBJECT_EXTENDED_LIMIT_INFORMATION_CLASS,
      info,
      EXTENDED_LIMIT_INFO_SIZE_64,
    );
    if (configured === 0) {
      try {
        k32.CloseHandle(jobHandle!);
      } catch {
        // ignore
      }
      return null;
    }
  } catch {
    if (!isNullHandle(jobHandle)) {
      try {
        k32.CloseHandle(jobHandle!);
      } catch {
        // ignore
      }
    }
    return null;
  }

  let closed = false;
  const activeHandle = jobHandle!;

  return {
    assignPid(pid: number): boolean {
      if (closed || !Number.isInteger(pid) || pid <= 0) return false;
      let procHandle: number | bigint | null = null;
      try {
        procHandle = k32.OpenProcess(PROCESS_SET_QUOTA | PROCESS_TERMINATE, 0, pid);
        if (isNullHandle(procHandle)) return false;
        const ok = k32.AssignProcessToJobObject(activeHandle, procHandle!);
        return ok !== 0;
      } catch {
        return false;
      } finally {
        if (!isNullHandle(procHandle)) {
          try {
            k32.CloseHandle(procHandle!);
          } catch {
            // ignore
          }
        }
      }
    },

    terminate(exitCode = 1): boolean {
      if (closed) return false;
      try {
        return k32.TerminateJobObject(activeHandle, exitCode >>> 0) !== 0;
      } catch {
        return false;
      }
    },

    close(): void {
      if (closed) return;
      closed = true;
      try {
        k32.CloseHandle(activeHandle);
      } catch {
        // ignore
      }
    },

    isClosed(): boolean {
      return closed;
    },
  };
}

/**
 * Verifies process lifetime (STILL_ACTIVE) and identity (creation timestamp and
 * executable image path when provided) on 64-bit Windows before invoking a
 * degraded fallback PID-tree termination.
 */
export function verifyWinProcessIdentity(
  pid: number,
  expected?: { startedAtMs?: number; execPath?: string; clockSkewMs?: number },
): WinProcessIdentityCheck {
  if (!Number.isInteger(pid) || pid <= 0) {
    return { alive: false, verified: false, reason: "invalid_pid" };
  }
  const k32 = loadKernel32();
  if (!k32) {
    return { alive: false, verified: false, reason: "win32_unavailable" };
  }

  let procHandle: number | bigint | null = null;
  try {
    procHandle = k32.OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, 0, pid);
    if (isNullHandle(procHandle)) {
      return { alive: false, verified: false, reason: "open_process_failed" };
    }

    const exitCodeBuf = new Uint32Array(1);
    if (k32.GetExitCodeProcess(procHandle!, exitCodeBuf) === 0) {
      return { alive: false, verified: false, reason: "exit_code_query_failed" };
    }
    if (exitCodeBuf[0] !== STILL_ACTIVE) {
      return { alive: false, verified: false, reason: `exited_${exitCodeBuf[0]}` };
    }

    if (expected?.startedAtMs !== undefined) {
      const creation = new BigUint64Array(1);
      const exit = new BigUint64Array(1);
      const kernel = new BigUint64Array(1);
      const user = new BigUint64Array(1);
      if (k32.GetProcessTimes(procHandle!, creation, exit, kernel, user) === 0) {
        return { alive: true, verified: false, reason: "process_times_query_failed" };
      }
      const createdMs = Number(creation[0]! / 10_000n - WINDOWS_EPOCH_OFFSET_MS);
      const skew = Math.max(1_000, expected.clockSkewMs ?? 15_000);
      if (createdMs < expected.startedAtMs - skew || createdMs > expected.startedAtMs + skew) {
        return { alive: true, verified: false, reason: "creation_time_mismatch" };
      }
    }

    if (expected?.execPath) {
      const buf = new Uint16Array(1024);
      const size = new Uint32Array([buf.length]);
      if (k32.QueryFullProcessImageNameW(procHandle!, 0, buf, size) === 0 || size[0]! === 0) {
        return { alive: true, verified: false, reason: "image_query_failed" };
      }
      const actualPath = Buffer.from(buf.buffer, 0, size[0]! * 2).toString("utf16le");
      const actualBase = path.basename(actualPath).toLowerCase();
      const expectedBase = path.basename(expected.execPath).toLowerCase();
      const expectedWithExe = expectedBase.endsWith(".exe") ? expectedBase : `${expectedBase}.exe`;
      if (actualBase !== expectedBase && actualBase !== expectedWithExe) {
        return { alive: true, verified: false, reason: `image_mismatch:${actualBase}` };
      }
    }

    return { alive: true, verified: true };
  } catch {
    return { alive: false, verified: false, reason: "identity_check_exception" };
  } finally {
    if (!isNullHandle(procHandle)) {
      try {
        k32.CloseHandle(procHandle!);
      } catch {
        // ignore
      }
    }
  }
}
