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

export interface RenderedPdfPage {
  page: number;
  path?: string;
  error?: string;
}

export interface RenderPdfPagesResult {
  ok: boolean;
  totalPages?: number;
  rendered: RenderedPdfPage[];
  error?: string;
}

export interface GridTileInput {
  imagePath?: string;
  label: string;
  badge: string;
  error?: string;
}

export interface StitchContactSheetResult {
  ok: boolean;
  bytes?: Uint8Array;
  width?: number;
  height?: number;
  error?: string;
}

/**
 * Render PDF pages to PNGs in outDir using Windows 11 built-in WinRT Windows.Data.Pdf.PdfDocument.
 * If `pages` is empty/omitted, renders 1..min(PageCount, maxPages) in the SAME PowerShell spawn.
 */
export async function renderPdfPagesWindows(
  pdfPath: string,
  outDir: string,
  opts?: { pages?: number[] | undefined; maxPages?: number; tileWidth?: number; timeoutMs?: number },
): Promise<RenderPdfPagesResult> {
  if (process.platform !== "win32") {
    return { ok: false, rendered: [], error: "PDF rendering is only supported on Windows." };
  }
  const ps = getWinPs51Bin();
  if (!ps) {
    return { ok: false, rendered: [], error: "powershell.exe (Windows PowerShell 5.1) not found." };
  }

  const manifestPath = path.join(outDir, `gmcp-pdf-${Bun.randomUUIDv7()}.json`);
  const manifest = {
    pdfPath: path.resolve(pdfPath),
    outDir: path.resolve(outDir),
    pages: opts?.pages ?? [],
    maxPages: Math.max(1, Math.min(24, opts?.maxPages ?? 12)),
    tileWidth: Math.max(160, Math.min(1600, opts?.tileWidth ?? 400)),
  };

  const script = `
[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false)
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.Runtime.WindowsRuntime
$null = [Windows.Data.Pdf.PdfDocument, Windows.Data.Pdf, ContentType = WindowsRuntime]
$null = [Windows.Data.Pdf.PdfPageRenderOptions, Windows.Data.Pdf, ContentType = WindowsRuntime]
$null = [Windows.Storage.StorageFile, Windows.Storage, ContentType = WindowsRuntime]
$null = [Windows.Storage.Streams.InMemoryRandomAccessStream, Windows.Storage.Streams, ContentType = WindowsRuntime]

$getOpAwaiter = [WindowsRuntimeSystemExtensions].GetMember('GetAwaiter', 'Method', 'Public,Static') |
  Where-Object { $_.GetParameters()[0].ParameterType.Name -eq 'IAsyncOperation\`1' } | Select-Object -First 1
$getActionAwaiter = [WindowsRuntimeSystemExtensions].GetMethod('GetAwaiter', [Type[]]@([Windows.Foundation.IAsyncAction]))

function AwaitOp($op, [Type]$t) { $getOpAwaiter.MakeGenericMethod($t).Invoke($null, @($op)).GetResult() }
function AwaitAction($op) { $getActionAwaiter.Invoke($null, @($op)).GetResult() }

$cfg = Get-Content -Raw -Encoding UTF8 -Path $env:GMCP_PDF_MANIFEST | ConvertFrom-Json
$file = AwaitOp ([Windows.Storage.StorageFile]::GetFileFromPathAsync([string]$cfg.pdfPath)) ([Windows.Storage.StorageFile])
$pdf = AwaitOp ([Windows.Data.Pdf.PdfDocument]::LoadFromFileAsync($file)) ([Windows.Data.Pdf.PdfDocument])

if ($pdf.IsPasswordProtected) {
  Write-Output '{"ok":false,"rendered":[],"error":"PDF is password-protected."}'
  exit 0
}

$total = [int]$pdf.PageCount
$reqPages = @()
if ($cfg.pages -and @($cfg.pages).Count -gt 0) {
  $reqPages = @($cfg.pages | ForEach-Object { [int]$_ })
} else {
  $count = [Math]::Min($total, [int]$cfg.maxPages)
  for ($i = 1; $i -le $count; $i++) { $reqPages += $i }
}

$rendered = @()
foreach ($p in $reqPages) {
  if ($p -lt 1 -or $p -gt $total) {
    $rendered += @{ page = $p; error = "Page $p out of range (1..$total)" }
    continue
  }
  $page = $null
  $mem = $null
  $readStream = $null
  $fs = $null
  try {
    $page = $pdf.GetPage([uint32]($p - 1))
    $opts = New-Object Windows.Data.Pdf.PdfPageRenderOptions
    $opts.DestinationWidth = [uint32]$cfg.tileWidth
    $mem = New-Object Windows.Storage.Streams.InMemoryRandomAccessStream
    AwaitAction ($page.RenderToStreamAsync($mem, $opts))
    $mem.Seek(0)
    $outPath = Join-Path ([string]$cfg.outDir) ("pdf-page-$p.png")
    $readStream = [System.IO.WindowsRuntimeStreamExtensions]::AsStreamForRead($mem)
    $fs = [System.IO.File]::Create($outPath)
    $readStream.CopyTo($fs)
    $fs.Flush()
    $rendered += @{ page = $p; path = $outPath }
  } catch {
    $rendered += @{ page = $p; error = [string]$_.Exception.Message }
  } finally {
    if ($fs) { $fs.Dispose() }
    if ($readStream) { $readStream.Dispose() }
    if ($mem) { $mem.Dispose() }
    if ($page) { $page.Dispose() }
  }
}

Write-Output (@{ ok = $true; totalPages = $total; rendered = $rendered } | ConvertTo-Json -Depth 5 -Compress)
`;

  try {
    await Bun.write(manifestPath, JSON.stringify(manifest));
    const res = await runOneShotCommand({
      cmd: [ps, "-NoProfile", "-NonInteractive", "-STA", "-Command", script],
      env: { ...process.env, GMCP_PDF_MANIFEST: manifestPath },
      timeoutMs: opts?.timeoutMs ?? 30_000,
      maxStdoutBytes: 65_536,
      maxStderrBytes: 16_384,
    });
    if (res.timedOut) {
      return { ok: false, rendered: [], error: "PDF rendering timed out." };
    }
    const line = res.stdout.trim().split(/\r?\n/).filter(Boolean).pop();
    if (!line || res.exitCode !== 0) {
      return { ok: false, rendered: [], error: res.stderr.trim() || `PDF render failed (exit ${res.exitCode})` };
    }
    const parsed = JSON.parse(line) as RenderPdfPagesResult;
    return {
      ok: Boolean(parsed.ok),
      ...(parsed.totalPages !== undefined ? { totalPages: parsed.totalPages } : {}),
      rendered: Array.isArray(parsed.rendered) ? parsed.rendered : [],
      ...(parsed.error ? { error: parsed.error } : {}),
    };
  } catch (err) {
    return { ok: false, rendered: [], error: err instanceof Error ? err.message : String(err) };
  } finally {
    await rm(manifestPath, { force: true, maxRetries: 4, retryDelay: 50 }).catch(() => {});
  }
}

/**
 * Stitch pre-decoded PNG tile images into a single numbered dark-neutral contact sheet via System.Drawing.
 * Loads each tile through a MemoryStream and disposes immediately so temp files are never locked.
 */
export async function stitchContactSheetWindows(opts: {
  tiles: GridTileInput[];
  cols: number;
  tileSize: number;
  maxSheetDim?: number;
  timeoutMs?: number;
}): Promise<StitchContactSheetResult> {
  if (process.platform !== "win32") {
    return { ok: false, error: "Contact sheet stitching is only supported on Windows." };
  }
  const ps = getWinPs51Bin();
  if (!ps) {
    return { ok: false, error: "powershell.exe (Windows PowerShell 5.1) not found." };
  }
  if (opts.tiles.length === 0) {
    return { ok: false, error: "No tiles to stitch." };
  }

  const stamp = Bun.randomUUIDv7();
  const manifestPath = path.join(os.tmpdir(), `gmcp-grid-${stamp}.json`);
  const outPng = path.join(os.tmpdir(), `gmcp-grid-${stamp}.png`);
  const manifest = {
    tiles: opts.tiles,
    cols: Math.max(1, Math.min(6, opts.cols)),
    tileSize: Math.max(160, Math.min(800, opts.tileSize)),
    maxSheetDim: Math.max(512, Math.min(2400, opts.maxSheetDim ?? 2400)),
  };

  const script = `
[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false)
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.Drawing

$cfg = Get-Content -Raw -Encoding UTF8 -Path $env:GMCP_GRID_MANIFEST | ConvertFrom-Json
$tiles = @($cfg.tiles)
$count = $tiles.Count
$cols = [Math]::Min([int]$cfg.cols, $count)
if ($cols -lt 1) { $cols = 1 }
$rows = [int][Math]::Ceiling($count / [double]$cols)
$pad = 12
$footerH = 28
$tileSize = [int]$cfg.tileSize
$maxSheet = [int]$cfg.maxSheetDim

$sheetW = $pad + ($cols * ($tileSize + $pad))
$sheetH = $pad + ($rows * ($tileSize + $footerH + $pad))

# Scale tileSize down proportionally if canvas would exceed maxSheetDim
if ($sheetW -gt $maxSheet -or $sheetH -gt $maxSheet) {
  $scaleW = ($maxSheet - $pad * ($cols + 1)) / [double]($cols * $tileSize)
  $scaleH = ($maxSheet - $pad * ($rows + 1) - ($rows * $footerH)) / [double]($rows * $tileSize)
  $scale = [Math]::Min($scaleW, $scaleH)
  if ($scale -lt 0.25) { $scale = 0.25 }
  $tileSize = [int][Math]::Floor($tileSize * $scale)
  $sheetW = $pad + ($cols * ($tileSize + $pad))
  $sheetH = $pad + ($rows * ($tileSize + $footerH + $pad))
}

$bmp = $null; $g = $null
$bgBrush = $null; $tileBrush = $null; $footerBrush = $null; $badgeBrush = $null; $textBrush = $null; $errBrush = $null
$framePen = $null; $labelFont = $null; $badgeFont = $null; $sf = $null; $sfCenter = $null

try {
  $bmp = New-Object System.Drawing.Bitmap($sheetW, $sheetH)
  $g = [System.Drawing.Graphics]::FromImage($bmp)
  $g.InterpolationMode = [System.Drawing.Drawing2D.InterpolationMode]::HighQualityBicubic
  $g.SmoothingMode = [System.Drawing.Drawing2D.SmoothingMode]::HighQuality
  $g.TextRenderingHint = [System.Drawing.Text.TextRenderingHint]::ClearTypeGridFit

  $bgBrush = New-Object System.Drawing.SolidBrush([System.Drawing.Color]::FromArgb(24, 24, 27))
  $tileBrush = New-Object System.Drawing.SolidBrush([System.Drawing.Color]::FromArgb(39, 39, 42))
  $footerBrush = New-Object System.Drawing.SolidBrush([System.Drawing.Color]::FromArgb(30, 30, 34))
  $badgeBrush = New-Object System.Drawing.SolidBrush([System.Drawing.Color]::FromArgb(230, 15, 23, 42))
  $textBrush = New-Object System.Drawing.SolidBrush([System.Drawing.Color]::FromArgb(244, 244, 245))
  $errBrush = New-Object System.Drawing.SolidBrush([System.Drawing.Color]::FromArgb(248, 113, 113))
  $framePen = New-Object System.Drawing.Pen([System.Drawing.Color]::FromArgb(63, 63, 70), 1)
  $labelFont = New-Object System.Drawing.Font('Segoe UI', 9, [System.Drawing.FontStyle]::Regular)
  $badgeFont = New-Object System.Drawing.Font('Segoe UI', 9, [System.Drawing.FontStyle]::Bold)

  $sf = New-Object System.Drawing.StringFormat
  $sf.Trimming = [System.Drawing.StringTrimming]::EllipsisPath
  $sf.FormatFlags = [System.Drawing.StringFormatFlags]::NoWrap
  $sf.LineAlignment = [System.Drawing.StringAlignment]::Center

  $sfCenter = New-Object System.Drawing.StringFormat
  $sfCenter.Alignment = [System.Drawing.StringAlignment]::Center
  $sfCenter.LineAlignment = [System.Drawing.StringAlignment]::Center

  $g.FillRectangle($bgBrush, 0, 0, $sheetW, $sheetH)

  for ($i = 0; $i -lt $count; $i++) {
    $t = $tiles[$i]
    $c = $i % $cols
    $r = [int][Math]::Floor($i / [double]$cols)
    $tx = $pad + ($c * ($tileSize + $pad))
    $ty = $pad + ($r * ($tileSize + $footerH + $pad))

    $g.FillRectangle($tileBrush, $tx, $ty, $tileSize, $tileSize)
    $g.FillRectangle($footerBrush, $tx, $ty + $tileSize, $tileSize, $footerH)

    $drew = $false
    if ($t.imagePath -and (Test-Path -LiteralPath ([string]$t.imagePath))) {
      $ms = $null; $tImg = $null
      try {
        $bytes = [System.IO.File]::ReadAllBytes([string]$t.imagePath)
        $ms = New-Object System.IO.MemoryStream(,$bytes)
        $tImg = [System.Drawing.Image]::FromStream($ms)
        $ratio = [Math]::Min($tileSize / [double]$tImg.Width, $tileSize / [double]$tImg.Height)
        if ($ratio -gt 1) { $ratio = 1 }
        $dw = [int][Math]::Max(1, [Math]::Round($tImg.Width * $ratio))
        $dh = [int][Math]::Max(1, [Math]::Round($tImg.Height * $ratio))
        $dx = $tx + [int][Math]::Floor(($tileSize - $dw) / 2)
        $dy = $ty + [int][Math]::Floor(($tileSize - $dh) / 2)
        $g.DrawImage($tImg, $dx, $dy, $dw, $dh)
        $drew = $true
      } catch {
        $drew = $false
      } finally {
        if ($tImg) { $tImg.Dispose() }
        if ($ms) { $ms.Dispose() }
      }
    }

    if (-not $drew) {
      $errRect = New-Object System.Drawing.RectangleF(($tx + 8), ($ty + 8), ($tileSize - 16), ($tileSize - 16))
      $errMsg = if ($t.error) { [string]$t.error } else { 'Failed to render tile' }
      $g.DrawString($errMsg, $labelFont, $errBrush, $errRect, $sfCenter)
    }

    $g.DrawRectangle($framePen, $tx, $ty, $tileSize, ($tileSize + $footerH))

    # Top-left numbered badge pill
    $badgeText = [string]$t.badge
    $bSize = $g.MeasureString($badgeText, $badgeFont)
    $bw = [Math]::Ceiling($bSize.Width) + 12
    $bh = [Math]::Ceiling($bSize.Height) + 4
    $g.FillRectangle($badgeBrush, ($tx + 6), ($ty + 6), $bw, $bh)
    $g.DrawString($badgeText, $badgeFont, $textBrush, ($tx + 12), ($ty + 8))

    # Bottom footer label
    $lblRect = New-Object System.Drawing.RectangleF(($tx + 8), ($ty + $tileSize), ($tileSize - 16), $footerH)
    $g.DrawString([string]$t.label, $labelFont, $textBrush, $lblRect, $sf)
  }

  $bmp.Save($env:GMCP_GRID_OUT, [System.Drawing.Imaging.ImageFormat]::Png)
  Write-Output (@{ ok = $true; width = $sheetW; height = $sheetH } | ConvertTo-Json -Compress)
} finally {
  if ($sfCenter) { $sfCenter.Dispose() }
  if ($sf) { $sf.Dispose() }
  if ($badgeFont) { $badgeFont.Dispose() }
  if ($labelFont) { $labelFont.Dispose() }
  if ($framePen) { $framePen.Dispose() }
  if ($errBrush) { $errBrush.Dispose() }
  if ($textBrush) { $textBrush.Dispose() }
  if ($badgeBrush) { $badgeBrush.Dispose() }
  if ($footerBrush) { $footerBrush.Dispose() }
  if ($tileBrush) { $tileBrush.Dispose() }
  if ($bgBrush) { $bgBrush.Dispose() }
  if ($g) { $g.Dispose() }
  if ($bmp) { $bmp.Dispose() }
}
`;

  try {
    await Bun.write(manifestPath, JSON.stringify(manifest));
    const res = await runOneShotCommand({
      cmd: [ps, "-NoProfile", "-NonInteractive", "-STA", "-Command", script],
      env: { ...process.env, GMCP_GRID_MANIFEST: manifestPath, GMCP_GRID_OUT: outPng },
      timeoutMs: opts.timeoutMs ?? 30_000,
      maxStdoutBytes: 16_384,
      maxStderrBytes: 16_384,
    });
    if (res.timedOut) {
      return { ok: false, error: "Contact sheet stitching timed out." };
    }
    const line = res.stdout.trim().split(/\r?\n/).filter(Boolean).pop();
    if (!line || res.exitCode !== 0) {
      return { ok: false, error: res.stderr.trim() || `Contact sheet failed (exit ${res.exitCode})` };
    }
    const parsed = JSON.parse(line) as { ok: boolean; width?: number; height?: number; error?: string };
    if (!parsed.ok) {
      return { ok: false, error: parsed.error || "Contact sheet stitching failed." };
    }
    const bytes = new Uint8Array(await Bun.file(outPng).arrayBuffer());
    return {
      ok: true,
      bytes,
      ...(parsed.width !== undefined ? { width: parsed.width } : {}),
      ...(parsed.height !== undefined ? { height: parsed.height } : {}),
    };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  } finally {
    await rm(manifestPath, { force: true, maxRetries: 4, retryDelay: 50 }).catch(() => {});
    await rm(outPng, { force: true, maxRetries: 4, retryDelay: 50 }).catch(() => {});
  }
}

export interface WindowInfo {
  hwnd: string;
  pid: number;
  processName: string;
  title: string;
  minimized: boolean;
  bounds: CaptureBounds;
}

export interface ListWindowsResult {
  ok: boolean;
  windows: WindowInfo[];
  error?: string;
}

export interface WindowCaptureResult {
  ok: boolean;
  bytes?: Uint8Array;
  window?: WindowInfo;
  method?: "print_window" | "screen_copy";
  candidates?: WindowInfo[];
  error?: string;
}

const WIN_ENUM_CSHARP = `
using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Runtime.InteropServices;
using System.Text;

public static class GmcpWinEnum {
  public delegate bool EnumWindowsProc(IntPtr hWnd, IntPtr lParam);

  [StructLayout(LayoutKind.Sequential)]
  public struct RECT { public int Left; public int Top; public int Right; public int Bottom; }

  public class WinEntry {
    public string hwnd;
    public int pid;
    public string processName;
    public string title;
    public bool minimized;
    public int x;
    public int y;
    public int width;
    public int height;
  }

  [DllImport("user32.dll")] public static extern bool SetProcessDpiAwarenessContext(IntPtr value);
  [DllImport("user32.dll")] public static extern bool SetProcessDPIAware();
  [DllImport("user32.dll")] public static extern bool EnumWindows(EnumWindowsProc lpEnumFunc, IntPtr lParam);
  [DllImport("user32.dll")] public static extern IntPtr GetShellWindow();
  [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
  [DllImport("user32.dll")] public static extern bool IsWindow(IntPtr hWnd);
  [DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr hWnd);
  [DllImport("user32.dll")] public static extern bool IsIconic(IntPtr hWnd);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] public static extern int GetWindowTextLengthW(IntPtr hWnd);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] public static extern int GetWindowTextW(IntPtr hWnd, StringBuilder lpString, int nMaxCount);
  [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr hWnd, out uint lpdwProcessId);
  [DllImport("user32.dll")] public static extern bool GetWindowRect(IntPtr hWnd, out RECT rect);
  [DllImport("user32.dll")] public static extern bool PrintWindow(IntPtr hWnd, IntPtr hdcBlt, uint nFlags);
  [DllImport("dwmapi.dll")] public static extern int DwmGetWindowAttribute(IntPtr hWnd, int attr, out RECT pvAttr, int cbAttr);
  [DllImport("dwmapi.dll")] public static extern int DwmGetWindowAttribute(IntPtr hWnd, int attr, out int pvAttr, int cbAttr);

  public static string GetTitle(IntPtr hWnd) {
    int len = GetWindowTextLengthW(hWnd);
    if (len <= 0) return "";
    var sb = new StringBuilder(len + 1);
    GetWindowTextW(hWnd, sb, sb.Capacity);
    return sb.ToString();
  }

  public static int GetPid(IntPtr hWnd) {
    uint pid;
    GetWindowThreadProcessId(hWnd, out pid);
    return unchecked((int)pid);
  }

  public static bool IsCloaked(IntPtr hWnd) {
    int cloaked = 0;
    int hr = DwmGetWindowAttribute(hWnd, 14, out cloaked, sizeof(int));
    return hr == 0 && cloaked != 0;
  }

  public static RECT GetBounds(IntPtr hWnd) {
    RECT r;
    int hr = DwmGetWindowAttribute(hWnd, 9, out r, Marshal.SizeOf(typeof(RECT)));
    if (hr != 0) GetWindowRect(hWnd, out r);
    return r;
  }

  public static string GetProcName(int pid) {
    if (pid <= 0) return "";
    try { return Process.GetProcessById(pid).ProcessName; } catch { return ""; }
  }

  public static List<WinEntry> ListVisible(bool includeMinimized) {
    var shell = GetShellWindow();
    var list = new List<WinEntry>();
    EnumWindows((hWnd, lParam) => {
      if (hWnd == shell) return true;
      if (!IsWindowVisible(hWnd)) return true;
      if (IsCloaked(hWnd)) return true;
      bool min = IsIconic(hWnd);
      if (min && !includeMinimized) return true;
      string title = GetTitle(hWnd);
      if (string.IsNullOrWhiteSpace(title)) return true;
      RECT r = GetBounds(hWnd);
      int w = r.Right - r.Left;
      int h = r.Bottom - r.Top;
      if (!min && (w <= 0 || h <= 0)) return true;
      int pid = GetPid(hWnd);
      list.Add(new WinEntry {
        hwnd = hWnd.ToInt64().ToString(),
        pid = pid,
        processName = GetProcName(pid),
        title = title,
        minimized = min,
        x = r.Left,
        y = r.Top,
        width = w,
        height = h
      });
      return true;
    }, IntPtr.Zero);
    return list;
  }
}
`;

/**
 * List visible, non-cloaked top-level Windows 11 application windows with DPI-aware bounds.
 */
export async function listWindowsWindows(opts?: {
  query?: string | undefined;
  includeMinimized?: boolean | undefined;
  timeoutMs?: number;
}): Promise<ListWindowsResult> {
  if (process.platform !== "win32") {
    return { ok: false, windows: [], error: "list_windows is only supported on Windows." };
  }
  const ps = getWinPs51Bin();
  if (!ps) {
    return { ok: false, windows: [], error: "powershell.exe (Windows PowerShell 5.1) not found." };
  }

  const script = `
[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false)
$ErrorActionPreference = 'Stop'
$code = @'
${WIN_ENUM_CSHARP}
'@
Add-Type -TypeDefinition $code
try { [void][GmcpWinEnum]::SetProcessDpiAwarenessContext([IntPtr](-4)) } catch { [void][GmcpWinEnum]::SetProcessDPIAware() }
$includeMin = $env:GMCP_WIN_MIN -eq '1'
$q = if ($env:GMCP_WIN_QUERY) { $env:GMCP_WIN_QUERY.Trim().ToLowerInvariant() } else { '' }
$items = [GmcpWinEnum]::ListVisible($includeMin)
$out = @()
foreach ($it in $items) {
  if ($q) {
    $t = if ($it.title) { $it.title.ToLowerInvariant() } else { '' }
    $p = if ($it.processName) { $it.processName.ToLowerInvariant() } else { '' }
    if (-not ($t.Contains($q) -or $p.Contains($q))) { continue }
  }
  $out += @{
    hwnd = $it.hwnd
    pid = $it.pid
    processName = $it.processName
    title = $it.title
    minimized = $it.minimized
    bounds = @{ x = $it.x; y = $it.y; width = $it.width; height = $it.height }
  }
}
Write-Output (@{ ok = $true; windows = $out } | ConvertTo-Json -Compress -Depth 4)
`;

  const res = await runOneShotCommand({
    cmd: [ps, "-NoProfile", "-NonInteractive", "-STA", "-Command", script],
    env: {
      ...process.env,
      GMCP_WIN_MIN: opts?.includeMinimized === false ? "0" : "1",
      GMCP_WIN_QUERY: opts?.query ?? "",
    },
    timeoutMs: opts?.timeoutMs ?? 15_000,
    maxStdoutBytes: 524_288,
    maxStderrBytes: 16_384,
  });

  if (res.timedOut) return { ok: false, windows: [], error: "list_windows timed out." };
  const line = res.stdout.trim().split(/\r?\n/).filter(Boolean).pop();
  if (!line || res.exitCode !== 0) {
    return { ok: false, windows: [], error: res.stderr.trim() || `list_windows failed (exit ${res.exitCode})` };
  }
  try {
    const parsed = JSON.parse(line) as { ok: boolean; windows?: WindowInfo[]; error?: string };
    if (!parsed.ok) return { ok: false, windows: [], error: parsed.error || "list_windows failed." };
    const windows = Array.isArray(parsed.windows) ? parsed.windows : parsed.windows ? [parsed.windows] : [];
    return { ok: true, windows };
  } catch {
    return { ok: false, windows: [], error: `Unexpected list_windows output: ${line.slice(0, 120)}` };
  }
}

/**
 * Capture a specific Windows 11 window by hwnd or exact title (+ optional pid/processName),
 * using PrintWindow(PW_RENDERFULLCONTENT) for background/occluded apps and swap protection.
 */
export async function captureWindowWindows(opts: {
  hwnd?: string | undefined;
  title?: string | undefined;
  pid?: number | undefined;
  processName?: string | undefined;
  timeoutMs?: number;
}): Promise<WindowCaptureResult> {
  if (process.platform !== "win32") {
    return { ok: false, error: "window_screenshot is only supported on Windows." };
  }
  const hasHwnd = Boolean(opts.hwnd?.trim());
  const hasTitle = Boolean(opts.title?.trim());
  if (!hasHwnd && !hasTitle) {
    return { ok: false, error: "Provide either `hwnd` or exact `title`." };
  }
  const ps = getWinPs51Bin();
  if (!ps) {
    return { ok: false, error: "powershell.exe (Windows PowerShell 5.1) not found." };
  }

  const tmpPng = path.join(os.tmpdir(), `gmcp-winshot-${Bun.randomUUIDv7()}.png`);
  const script = `
[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false)
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.Drawing
$code = @'
${WIN_ENUM_CSHARP}
'@
Add-Type -TypeDefinition $code
try { [void][GmcpWinEnum]::SetProcessDpiAwarenessContext([IntPtr](-4)) } catch { [void][GmcpWinEnum]::SetProcessDPIAware() }

function To-WinObj($hwndPtr, $pidVal, $procName, $titleVal, $isMin, $rect) {
  return @{
    hwnd = $hwndPtr.ToInt64().ToString()
    pid = $pidVal
    processName = $procName
    title = $titleVal
    minimized = $isMin
    bounds = @{ x = $rect.Left; y = $rect.Top; width = ($rect.Right - $rect.Left); height = ($rect.Bottom - $rect.Top) }
  }
}

$targetHwnd = [IntPtr]::Zero
$reqHwnd = if ($env:GMCP_WS_HWND) { $env:GMCP_WS_HWND.Trim() } else { '' }
$reqTitle = if ($env:GMCP_WS_TITLE) { $env:GMCP_WS_TITLE.Trim() } else { '' }
$reqPid = if ($env:GMCP_WS_PID) { [int]$env:GMCP_WS_PID } else { 0 }
$reqProc = if ($env:GMCP_WS_PROC) { $env:GMCP_WS_PROC.Trim().ToLowerInvariant() } else { '' }

if ($reqHwnd) {
  try {
    $parsedVal = [Int64]::Parse($reqHwnd)
    $targetHwnd = [IntPtr]$parsedVal
  } catch {
    Write-Output (@{ ok = $false; error = ('Invalid hwnd: ' + $reqHwnd) } | ConvertTo-Json -Compress)
    exit 0
  }
  if (-not [GmcpWinEnum]::IsWindow($targetHwnd)) {
    Write-Output (@{ ok = $false; error = ('Window not found for hwnd: ' + $reqHwnd) } | ConvertTo-Json -Compress)
    exit 0
  }
} else {
  $all = [GmcpWinEnum]::ListVisible($true)
  $matches = @()
  $reqTitleLow = $reqTitle.ToLowerInvariant()
  foreach ($it in $all) {
    if ($it.title.ToLowerInvariant() -ne $reqTitleLow) { continue }
    if ($reqPid -gt 0 -and $it.pid -ne $reqPid) { continue }
    if ($reqProc -and $it.processName.ToLowerInvariant() -ne $reqProc) { continue }
    $matches += $it
  }
  if ($matches.Length -eq 0) {
    Write-Output (@{ ok = $false; error = ('No window with exact title: ' + $reqTitle) } | ConvertTo-Json -Compress)
    exit 0
  }
  if ($matches.Length -gt 1) {
    $cands = @()
    foreach ($m in $matches) {
      $cands += @{
        hwnd = $m.hwnd
        pid = $m.pid
        processName = $m.processName
        title = $m.title
        minimized = $m.minimized
        bounds = @{ x = $m.x; y = $m.y; width = $m.width; height = $m.height }
      }
    }
    Write-Output (@{ ok = $false; error = 'Multiple windows match exact title; specify hwnd or pid.'; candidates = $cands } | ConvertTo-Json -Compress -Depth 4)
    exit 0
  }
  $targetHwnd = [IntPtr]([Int64]::Parse($matches[0].hwnd))
}

# Swap protection snapshot BEFORE capture
$pidBefore = [GmcpWinEnum]::GetPid($targetHwnd)
$titleBefore = [GmcpWinEnum]::GetTitle($targetHwnd)
if ($reqPid -gt 0 -and $pidBefore -ne $reqPid) {
  Write-Output (@{ ok = $false; error = 'Window PID does not match requested pid.' } | ConvertTo-Json -Compress)
  exit 0
}
if ($reqTitle -and $titleBefore.ToLowerInvariant() -ne $reqTitle.ToLowerInvariant()) {
  Write-Output (@{ ok = $false; error = 'Window title does not match requested exact title.' } | ConvertTo-Json -Compress)
  exit 0
}
if ([GmcpWinEnum]::IsIconic($targetHwnd)) {
  Write-Output (@{ ok = $false; error = 'Window is minimized; restore it before capturing.' } | ConvertTo-Json -Compress)
  exit 0
}
$rect = [GmcpWinEnum]::GetBounds($targetHwnd)
$w = $rect.Right - $rect.Left
$h = $rect.Bottom - $rect.Top
if ($w -le 0 -or $h -le 0) {
  Write-Output (@{ ok = $false; error = 'Invalid window bounds.' } | ConvertTo-Json -Compress)
  exit 0
}

$bmp = New-Object System.Drawing.Bitmap($w, $h)
$gfx = [System.Drawing.Graphics]::FromImage($bmp)
$method = 'print_window'
try {
  $hdc = $gfx.GetHdc()
  try {
    # PW_RENDERFULLCONTENT = 0x2 renders DirectComposition/Chromium/Electron even when occluded.
    $okPrint = [GmcpWinEnum]::PrintWindow($targetHwnd, $hdc, 2)
  } finally {
    $gfx.ReleaseHdc($hdc)
  }
  if (-not $okPrint) {
    $fg = [GmcpWinEnum]::GetForegroundWindow()
    if ($fg -eq $targetHwnd) {
      $method = 'screen_copy'
      $gfx.CopyFromScreen($rect.Left, $rect.Top, 0, 0, (New-Object System.Drawing.Size($w, $h)))
    } else {
      Write-Output (@{ ok = $false; error = 'PrintWindow failed for background window.' } | ConvertTo-Json -Compress)
      exit 0
    }
  }
  # Swap protection check AFTER capture
  if (-not [GmcpWinEnum]::IsWindow($targetHwnd)) {
    Write-Output (@{ ok = $false; error = 'Window closed during capture (swap protection triggered).' } | ConvertTo-Json -Compress)
    exit 0
  }
  $pidAfter = [GmcpWinEnum]::GetPid($targetHwnd)
  $titleAfter = [GmcpWinEnum]::GetTitle($targetHwnd)
  if ($pidAfter -ne $pidBefore -or $titleAfter -ne $titleBefore) {
    Write-Output (@{ ok = $false; error = 'Window changed identity during capture (swap protection triggered).' } | ConvertTo-Json -Compress)
    exit 0
  }
  $bmp.Save($env:GMCP_WS_OUT, [System.Drawing.Imaging.ImageFormat]::Png)
} finally {
  $gfx.Dispose()
  $bmp.Dispose()
}

$procName = [GmcpWinEnum]::GetProcName($pidBefore)
$winObj = To-WinObj $targetHwnd $pidBefore $procName $titleBefore $false $rect
Write-Output (@{ ok = $true; method = $method; window = $winObj } | ConvertTo-Json -Compress -Depth 4)
`;

  try {
    const res = await runOneShotCommand({
      cmd: [ps, "-NoProfile", "-NonInteractive", "-STA", "-Command", script],
      env: {
        ...process.env,
        GMCP_WS_HWND: opts.hwnd ?? "",
        GMCP_WS_TITLE: opts.title ?? "",
        GMCP_WS_PID: opts.pid ? String(opts.pid) : "",
        GMCP_WS_PROC: opts.processName ?? "",
        GMCP_WS_OUT: tmpPng,
      },
      timeoutMs: opts.timeoutMs ?? 15_000,
      maxStdoutBytes: 65_536,
      maxStderrBytes: 16_384,
    });
    if (res.timedOut) return { ok: false, error: "Window screenshot timed out." };
    const line = res.stdout.trim().split(/\r?\n/).filter(Boolean).pop();
    if (!line || res.exitCode !== 0) {
      return { ok: false, error: res.stderr.trim() || `Window screenshot failed (exit ${res.exitCode})` };
    }
    const parsed = JSON.parse(line) as {
      ok: boolean;
      method?: "print_window" | "screen_copy";
      window?: WindowInfo;
      candidates?: WindowInfo[];
      error?: string;
    };
    if (!parsed.ok || !parsed.window) {
      return {
        ok: false,
        error: parsed.error || "Window screenshot failed.",
        ...(parsed.candidates ? { candidates: parsed.candidates } : {}),
      };
    }
    const bytes = new Uint8Array(await Bun.file(tmpPng).arrayBuffer());
    return {
      ok: true,
      bytes,
      window: parsed.window,
      ...(parsed.method ? { method: parsed.method } : {}),
    };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  } finally {
    await rm(tmpPng, { force: true, maxRetries: 4, retryDelay: 50 }).catch(() => {});
  }
}

