import { existsSync } from "node:fs";
import { rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { runOneShotCommand } from "../mcp/tools/proc.ts";

export type ImageOutputFormat = "png" | "webp" | "jpeg";

export interface CompressedImageResult {
  bytes: Uint8Array;
  mimeType: string;
  width: number;
  height: number;
  originalWidth: number;
  originalHeight: number;
  format: ImageOutputFormat;
}

export interface WinOcrResult {
  ok: boolean;
  text: string;
  language?: string;
  warning?: string;
}

export interface CaptureBounds {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface CaptureScreenResult {
  ok: boolean;
  bytes?: Uint8Array;
  bounds?: CaptureBounds;
  error?: string;
}

interface BunImageInstance {
  metadata(): Promise<{ width?: number; height?: number; format?: string }>;
  resize(
    width: number,
    height: number,
    opts?: { fit?: "inside" | "cover" | "contain" | "fill"; withoutEnlargement?: boolean },
  ): BunImageInstance;
  png(opts?: { palette?: boolean }): BunImageInstance;
  webp(opts?: { quality?: number }): BunImageInstance;
  jpeg(opts?: { quality?: number }): BunImageInstance;
  toBuffer(): Promise<Buffer>;
}

interface BunImageStatic {
  new (input: Uint8Array | Buffer, opts?: { maxPixels?: number }): BunImageInstance;
  fromClipboard?: () => Promise<BunImageInstance | null> | BunImageInstance | null;
  hasClipboardImage?: () => boolean;
}

export function getBunImage(): BunImageStatic {
  return (Bun as unknown as { Image: BunImageStatic }).Image;
}

const MIME_BY_FORMAT: Record<ImageOutputFormat, string> = {
  png: "image/png",
  webp: "image/webp",
  jpeg: "image/jpeg",
};

/**
 * Compress & downscale an image using Bun's native Bun.Image API (zero npm deps).
 */
export async function compressImage(
  input: Uint8Array,
  opts?: { maxDim?: number; format?: ImageOutputFormat; quality?: number },
): Promise<CompressedImageResult> {
  const maxDim = Math.max(256, Math.min(4096, opts?.maxDim ?? 1600));
  const format: ImageOutputFormat = opts?.format ?? "png";
  const quality = Math.max(10, Math.min(100, opts?.quality ?? 82));

  const ImageCtor = getBunImage();
  const img = new ImageCtor(input, { maxPixels: 64_000_000 });
  const meta = await img.metadata();
  const originalWidth = meta.width ?? 0;
  const originalHeight = meta.height ?? 0;

  let pipeline = img.resize(maxDim, maxDim, { fit: "inside", withoutEnlargement: true });
  if (format === "webp") {
    pipeline = pipeline.webp({ quality });
  } else if (format === "jpeg") {
    pipeline = pipeline.jpeg({ quality });
  } else {
    pipeline = pipeline.png({ palette: true });
  }

  const outBuf = await pipeline.toBuffer();
  const outMeta = await new ImageCtor(outBuf, { maxPixels: 64_000_000 }).metadata();
  return {
    bytes: new Uint8Array(outBuf),
    mimeType: MIME_BY_FORMAT[format],
    width: outMeta.width ?? originalWidth,
    height: outMeta.height ?? originalHeight,
    originalWidth,
    originalHeight,
    format,
  };
}

function getWinPs51Bin(): string | null {
  if (process.platform !== "win32") return null;
  // Must use Windows PowerShell 5.1 (not pwsh 7) for WinRT / System.Runtime.WindowsRuntime projection.
  const sysRoot = process.env.SystemRoot || "C:\\Windows";
  const canonical = path.join(sysRoot, "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
  return existsSync(canonical) ? canonical : Bun.which("powershell.exe") ?? null;
}

/**
 * Extract UTF-8 text from an image file via built-in Windows 11 WinRT OCR (Windows.Media.Ocr).
 */
export async function runWinOcr(
  imagePath: string,
  opts?: { language?: string | undefined; timeoutMs?: number },
): Promise<WinOcrResult> {
  if (process.platform !== "win32") {
    return { ok: false, text: "", warning: "Windows OCR is only available on Windows." };
  }
  const ps = getWinPs51Bin();
  if (!ps) {
    return { ok: false, text: "", warning: "powershell.exe (Windows PowerShell 5.1) not found." };
  }

  const script = [
    "[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false)",
    "$ErrorActionPreference = 'Stop'",
    "Add-Type -AssemblyName System.Runtime.WindowsRuntime",
    "$null = [Windows.Media.Ocr.OcrEngine, Windows.Foundation, ContentType = WindowsRuntime]",
    "$null = [Windows.Graphics.Imaging.SoftwareBitmap, Windows.Foundation, ContentType = WindowsRuntime]",
    "$null = [Windows.Graphics.Imaging.BitmapDecoder, Windows.Foundation, ContentType = WindowsRuntime]",
    "$null = [Windows.Storage.StorageFile, Windows.Storage, ContentType = WindowsRuntime]",
    "$null = [Windows.Globalization.Language, Windows.Globalization, ContentType = WindowsRuntime]",
    "$getAwaiter = [WindowsRuntimeSystemExtensions].GetMember('GetAwaiter', 'Method', 'Public,Static') | Where-Object { $_.GetParameters()[0].ParameterType.Name -eq 'IAsyncOperation`1' } | Select-Object -First 1",
    "function Await($op, [Type]$t) { $getAwaiter.MakeGenericMethod($t).Invoke($null, @($op)).GetResult() }",
    "$file = Await ([Windows.Storage.StorageFile]::GetFileFromPathAsync($env:GMCP_OCR_PATH)) ([Windows.Storage.StorageFile])",
    "$stream = Await ($file.OpenAsync([Windows.Storage.FileAccessMode]::Read)) ([Windows.Storage.Streams.IRandomAccessStream])",
    "$bmp = $null",
    "try {",
    "  $decoder = Await ([Windows.Graphics.Imaging.BitmapDecoder]::CreateAsync($stream)) ([Windows.Graphics.Imaging.BitmapDecoder])",
    "  $bmp = Await ($decoder.GetSoftwareBitmapAsync()) ([Windows.Graphics.Imaging.SoftwareBitmap])",
    "  $engine = $null",
    "  $reqLang = $env:GMCP_OCR_LANG",
    "  if ($reqLang) { try { $langObj = New-Object Windows.Globalization.Language($reqLang); $engine = [Windows.Media.Ocr.OcrEngine]::TryCreateFromLanguage($langObj) } catch { $engine = $null } }",
    "  if (-not $engine) { $engine = [Windows.Media.Ocr.OcrEngine]::TryCreateFromUserProfileLanguages() }",
    "  if (-not $engine) { Write-Output '{\"ok\":false,\"text\":\"\",\"warning\":\"OCR engine unavailable. Install a Windows OCR language pack in Settings > Time & Language.\"}'; exit 0 }",
    "  $res = Await ($engine.RecognizeAsync($bmp)) ([Windows.Media.Ocr.OcrResult])",
    "  $out = @{ ok = $true; text = [string]$res.Text; language = [string]$engine.RecognizerLanguage.LanguageTag } | ConvertTo-Json -Compress",
    "  Write-Output $out",
    "} finally {",
    "  if ($bmp) { $bmp.Dispose() }",
    "  if ($stream) { $stream.Dispose() }",
    "}",
  ].join("; ");

  const res = await runOneShotCommand({
    cmd: [ps, "-NoProfile", "-NonInteractive", "-STA", "-Command", script],
    env: {
      ...process.env,
      GMCP_OCR_PATH: path.resolve(imagePath),
      GMCP_OCR_LANG: opts?.language?.trim() ?? "",
    },
    timeoutMs: opts?.timeoutMs ?? 15_000,
    maxStdoutBytes: 262_144,
    maxStderrBytes: 16_384,
  });

  if (res.timedOut) {
    return { ok: false, text: "", warning: "Windows OCR timed out." };
  }
  const line = res.stdout.trim().split(/\r?\n/).filter(Boolean).pop();
  if (!line || res.exitCode !== 0) {
    return { ok: false, text: "", warning: res.stderr.trim() || `OCR failed (exit ${res.exitCode})` };
  }
  try {
    const parsed = JSON.parse(line) as WinOcrResult;
    return {
      ok: Boolean(parsed.ok),
      text: typeof parsed.text === "string" ? parsed.text : "",
      ...(parsed.language ? { language: parsed.language } : {}),
      ...(parsed.warning ? { warning: parsed.warning } : {}),
    };
  } catch {
    return { ok: false, text: "", warning: `Unexpected OCR output: ${line.slice(0, 120)}` };
  }
}

/**
 * Capture screen / monitor / active window on Windows 11 with DPI awareness and DWM frame bounds.
 */
export async function captureScreenWindows(opts: {
  mode: "primary" | "all" | "monitor" | "active_window";
  monitorIndex?: number | undefined;
  timeoutMs?: number;
}): Promise<CaptureScreenResult> {
  if (process.platform !== "win32") {
    return { ok: false, error: "capture_screenshot is only supported on Windows." };
  }
  const ps = getWinPs51Bin();
  if (!ps) {
    return { ok: false, error: "powershell.exe (Windows PowerShell 5.1) not found." };
  }

  const tmpPng = path.join(os.tmpdir(), `gmcp-shot-${Bun.randomUUIDv7()}.png`);
  const script = `
[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false)
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.Windows.Forms
Add-Type -AssemblyName System.Drawing
$code = @'
using System;
using System.Runtime.InteropServices;
public static class GmcpWin {
  [StructLayout(LayoutKind.Sequential)]
  public struct RECT { public int Left; public int Top; public int Right; public int Bottom; }
  [DllImport("user32.dll")] public static extern bool SetProcessDpiAwarenessContext(IntPtr value);
  [DllImport("user32.dll")] public static extern bool SetProcessDPIAware();
  [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
  [DllImport("user32.dll")] public static extern bool GetWindowRect(IntPtr hWnd, out RECT rect);
  [DllImport("dwmapi.dll")] public static extern int DwmGetWindowAttribute(IntPtr hWnd, int attr, out RECT pvAttr, int cbAttr);
}
'@
Add-Type -TypeDefinition $code
try { [void][GmcpWin]::SetProcessDpiAwarenessContext([IntPtr](-4)) } catch { [void][GmcpWin]::SetProcessDPIAware() }

$mode = $env:GMCP_SHOT_MODE
$x = 0; $y = 0; $w = 0; $h = 0

if ($mode -eq 'all') {
  $b = [System.Windows.Forms.SystemInformation]::VirtualScreen
  $x = $b.X; $y = $b.Y; $w = $b.Width; $h = $b.Height
} elseif ($mode -eq 'monitor') {
  $screens = [System.Windows.Forms.Screen]::AllScreens
  $idx = [int]$env:GMCP_SHOT_MON
  if ($idx -lt 0 -or $idx -ge $screens.Length) {
    Write-Output ('{"ok":false,"error":"monitorIndex ' + $idx + ' out of range (0..' + ($screens.Length - 1) + ')"}')
    exit 0
  }
  $b = $screens[$idx].Bounds
  $x = $b.X; $y = $b.Y; $w = $b.Width; $h = $b.Height
} elseif ($mode -eq 'active_window') {
  $hwnd = [GmcpWin]::GetForegroundWindow()
  if ($hwnd -eq [IntPtr]::Zero) {
    Write-Output '{"ok":false,"error":"No foreground window found"}'
    exit 0
  }
  $rect = New-Object GmcpWin+RECT
  $hr = [GmcpWin]::DwmGetWindowAttribute($hwnd, 9, [ref]$rect, [System.Runtime.InteropServices.Marshal]::SizeOf($rect))
  if ($hr -ne 0) {
    [void][GmcpWin]::GetWindowRect($hwnd, [ref]$rect)
  }
  $x = $rect.Left; $y = $rect.Top; $w = $rect.Right - $rect.Left; $h = $rect.Bottom - $rect.Top
} else {
  $b = [System.Windows.Forms.Screen]::PrimaryScreen.Bounds
  $x = $b.X; $y = $b.Y; $w = $b.Width; $h = $b.Height
}

if ($w -le 0 -or $h -le 0) {
  Write-Output '{"ok":false,"error":"Invalid capture bounds"}'
  exit 0
}

$bmp = New-Object System.Drawing.Bitmap($w, $h)
$gfx = [System.Drawing.Graphics]::FromImage($bmp)
try {
  $gfx.CopyFromScreen($x, $y, 0, 0, (New-Object System.Drawing.Size($w, $h)))
  $bmp.Save($env:GMCP_SHOT_OUT, [System.Drawing.Imaging.ImageFormat]::Png)
} finally {
  $gfx.Dispose()
  $bmp.Dispose()
}
Write-Output (@{ ok = $true; bounds = @{ x = $x; y = $y; width = $w; height = $h } } | ConvertTo-Json -Compress)
`;

  try {
    const res = await runOneShotCommand({
      cmd: [ps, "-NoProfile", "-NonInteractive", "-STA", "-Command", script],
      env: {
        ...process.env,
        GMCP_SHOT_MODE: opts.mode,
        GMCP_SHOT_MON: String(opts.monitorIndex ?? 0),
        GMCP_SHOT_OUT: tmpPng,
      },
      timeoutMs: opts.timeoutMs ?? 15_000,
      maxStdoutBytes: 16_384,
      maxStderrBytes: 16_384,
    });
    if (res.timedOut) {
      return { ok: false, error: "Screenshot capture timed out." };
    }
    const line = res.stdout.trim().split(/\r?\n/).filter(Boolean).pop();
    if (!line || res.exitCode !== 0) {
      return { ok: false, error: res.stderr.trim() || `Screenshot failed (exit ${res.exitCode})` };
    }
    const parsed = JSON.parse(line) as { ok: boolean; bounds?: CaptureBounds; error?: string };
    if (!parsed.ok || !parsed.bounds) {
      return { ok: false, error: parsed.error || "Screenshot capture failed." };
    }
    const bytes = new Uint8Array(await Bun.file(tmpPng).arrayBuffer());
    return { ok: true, bytes, bounds: parsed.bounds };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  } finally {
    await rm(tmpPng, { force: true, maxRetries: 4, retryDelay: 50 }).catch(() => {});
  }
}
