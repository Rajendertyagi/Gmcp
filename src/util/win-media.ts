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

