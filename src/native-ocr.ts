import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import type { SnapshotNodeBase } from '@mearl/browser-core';

const exec = promisify(execFile);

export type OcrMode = 'auto' | 'always' | 'off';

export interface OcrBox {
  text: string;
  /** Normalized center X in [0, 1] */
  cx: number;
  /** Normalized center Y in [0, 1] */
  cy: number;
}

export interface OcrRect {
  left: number;
  top: number;
  right: number;
  bottom: number;
}

export interface OcrResult {
  items: OcrBox[];
  warning?: string;
}

export type OcrRunner = (pngBytes: Buffer, signal: AbortSignal) => Promise<OcrResult>;

const MAC_OCR_SWIFT = String.raw`
import Foundation
import Vision
import ImageIO

guard CommandLine.arguments.count >= 2 else {
    fputs("missing image path\n", stderr)
    exit(2)
}
let path = CommandLine.arguments[1]
let url = URL(fileURLWithPath: path)
guard let source = CGImageSourceCreateWithURL(url as CFURL, nil),
      let image = CGImageSourceCreateImageAtIndex(source, 0, nil) else {
    fputs("invalid image\n", stderr)
    exit(3)
}
let request = VNRecognizeTextRequest()
request.recognitionLevel = .accurate
request.usesLanguageCorrection = true
request.automaticallyDetectsLanguage = true
let handler = VNImageRequestHandler(cgImage: image, options: [:])
do {
    try handler.perform([request])
    let observations = request.results ?? []
    var items: [[String: Any]] = []
    for obs in observations {
        guard let candidate = obs.topCandidates(1).first else { continue }
        let text = candidate.string.trimmingCharacters(in: .whitespacesAndNewlines)
        if text.isEmpty { continue }
        let box = obs.boundingBox
        let cx = box.origin.x + box.size.width / 2.0
        let cy = 1.0 - (box.origin.y + box.size.height / 2.0)
        items.append(["text": String(text.prefix(1000)), "cx": cx, "cy": cy])
    }
    let data = try JSONSerialization.data(withJSONObject: items, options: [])
    if let json = String(data: data, encoding: .utf8) {
        print(json)
    }
} catch {
    fputs("ocr failed: \(error.localizedDescription)\n", stderr)
    exit(4)
}
`;

const WIN_OCR_PS = String.raw`
param([string]$Path)
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.Runtime.WindowsRuntime
$null = [Windows.Graphics.Imaging.BitmapDecoder, Windows.Graphics.Imaging, ContentType=WindowsRuntime]
$null = [Windows.Media.Ocr.OcrEngine, Windows.Media.Ocr, ContentType=WindowsRuntime]
$null = [Windows.Storage.StorageFile, Windows.Storage, ContentType=WindowsRuntime]
$asTaskGeneric = ([System.WindowsRuntimeSystemExtensions].GetMethods() | Where-Object {
  $_.Name -eq 'AsTask' -and $_.GetParameters().Count -eq 1 -and $_.GetParameters()[0].ParameterType.Name -eq 'IAsyncOperation` + '`1' + `'
})[0]
function Await($op, $resultType) {
  $task = $asTaskGeneric.MakeGenericMethod($resultType).Invoke($null, @($op))
  $task.Wait()
  return $task.Result
}
$file = Await ([Windows.Storage.StorageFile]::GetFileFromPathAsync($Path)) ([Windows.Storage.StorageFile])
$stream = Await ($file.OpenAsync([Windows.Storage.FileAccessMode]::Read)) ([Windows.Storage.Streams.IRandomAccessStream])
$decoder = Await ([Windows.Graphics.Imaging.BitmapDecoder]::CreateAsync($stream)) ([Windows.Graphics.Imaging.BitmapDecoder])
$bitmap = Await ($decoder.GetSoftwareBitmapAsync()) ([Windows.Graphics.Imaging.SoftwareBitmap])
$engine = [Windows.Media.Ocr.OcrEngine]::TryCreateFromUserProfileLanguages()
if (-not $engine) { Write-Output '[]'; exit 0 }
$result = Await ($engine.RecognizeAsync($bitmap)) ([Windows.Media.Ocr.OcrResult])
$w = [double]$bitmap.PixelWidth
$h = [double]$bitmap.PixelHeight
$items = @()
foreach ($line in $result.Lines) {
  $text = $line.Text.Trim()
  if (-not $text -or $line.Words.Count -eq 0) { continue }
  $minX = [double]::PositiveInfinity; $minY = [double]::PositiveInfinity
  $maxX = 0.0; $maxY = 0.0
  foreach ($word in $line.Words) {
    $r = $word.BoundingRect
    if ($r.X -lt $minX) { $minX = $r.X }
    if ($r.Y -lt $minY) { $minY = $r.Y }
    if (($r.X + $r.Width) -gt $maxX) { $maxX = $r.X + $r.Width }
    if (($r.Y + $r.Height) -gt $maxY) { $maxY = $r.Y + $r.Height }
  }
  $items += @{ text = $text; cx = (($minX + $maxX) / 2.0) / $w; cy = (($minY + $maxY) / 2.0) / $h }
}
ConvertTo-Json -InputObject @($items) -Compress
`;

let macBinaryPromise: Promise<string> | undefined;

async function ensureMacOcrBinary(): Promise<string> {
  const hash = createHash('sha256').update(MAC_OCR_SWIFT).digest('hex').slice(0, 12);
  const cacheDir = join(homedir(), 'Library', 'Caches', 'mearl', 'mobile-ocr');
  const binPath = join(cacheDir, `vision-ocr-${hash}`);
  if (existsSync(binPath)) return binPath;
  if (!macBinaryPromise) {
    macBinaryPromise = (async () => {
      mkdirSync(cacheDir, { recursive: true });
      const srcPath = join(cacheDir, `vision-ocr-${hash}.swift`);
      const tmpBin = `${binPath}.${process.pid}`;
      writeFileSync(srcPath, MAC_OCR_SWIFT, 'utf8');
      try {
        await exec('swiftc', ['-O', srcPath, '-o', tmpBin], { timeout: 30_000 });
        const { renameSync } = await import('node:fs');
        renameSync(tmpBin, binPath);
        return binPath;
      } finally {
        rmSync(tmpBin, { force: true });
      }
    })().catch(error => {
      macBinaryPromise = undefined;
      throw error;
    });
  }
  return macBinaryPromise;
}

function parseOcrJson(stdout: string): OcrBox[] {
  const parsed = JSON.parse(stdout.trim() || '[]') as unknown;
  if (!Array.isArray(parsed)) return [];
  const items: OcrBox[] = [];
  for (const raw of parsed) {
    if (!raw || typeof raw !== 'object') continue;
    const { text, cx, cy } = raw as Record<string, unknown>;
    if (typeof text !== 'string' || !text.trim()) continue;
    if (typeof cx !== 'number' || typeof cy !== 'number' || !Number.isFinite(cx) || !Number.isFinite(cy)) continue;
    if (cx < 0 || cx > 1 || cy < 0 || cy > 1) continue;
    items.push({ text: text.trim().slice(0, 1000), cx, cy });
  }
  return items;
}

function parseTesseractTsv(tsv: string, width: number, height: number): OcrBox[] {
  const groups = new Map<string, { words: string[]; left: number; top: number; right: number; bottom: number }>();
  for (const line of tsv.split(/\r?\n/).slice(1)) {
    const cols = line.split('\t');
    if (cols.length < 12) continue;
    const text = cols[11]?.trim();
    const conf = Number(cols[10]);
    if (!text || !Number.isFinite(conf) || conf < 30) continue;
    const key = `${cols[1]}:${cols[2]}:${cols[3]}:${cols[4]}`;
    const left = Number(cols[6]);
    const top = Number(cols[7]);
    const right = left + Number(cols[8]);
    const bottom = top + Number(cols[9]);
    const entry = groups.get(key);
    if (entry) {
      entry.words.push(text);
      entry.left = Math.min(entry.left, left);
      entry.top = Math.min(entry.top, top);
      entry.right = Math.max(entry.right, right);
      entry.bottom = Math.max(entry.bottom, bottom);
    } else {
      groups.set(key, { words: [text], left, top, right, bottom });
    }
  }
  const items: OcrBox[] = [];
  for (const entry of groups.values()) {
    const cx = (entry.left + entry.right) / 2 / width;
    const cy = (entry.top + entry.bottom) / 2 / height;
    if (cx >= 0 && cx <= 1 && cy >= 0 && cy <= 1) {
      items.push({ text: entry.words.join(' ').slice(0, 1000), cx, cy });
    }
  }
  return items;
}

export const defaultOcrRunner: OcrRunner = async (pngBytes, signal) => {
  const dir = mkdtempSync(join(tmpdir(), 'mearl-mobile-ocr-'));
  const imgPath = join(dir, 'screen.png');
  try {
    writeFileSync(imgPath, pngBytes);
    if (process.platform === 'darwin') {
      try {
        const bin = await ensureMacOcrBinary();
        const { stdout } = await exec(bin, [imgPath], { timeout: 15_000, maxBuffer: 4 * 1024 * 1024, signal });
        return { items: parseOcrJson(stdout) };
      } catch (error) {
        return { items: [], warning: `macOS Vision OCR failed: ${error instanceof Error ? error.message : String(error)}` };
      }
    }
    if (process.platform === 'win32') {
      try {
        const psPath = join(dir, 'ocr.ps1');
        writeFileSync(psPath, WIN_OCR_PS, 'utf8');
        const ps = join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
        const { stdout } = await exec(ps, [
          '-NoLogo', '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', psPath, '-Path', imgPath,
        ], { timeout: 15_000, maxBuffer: 4 * 1024 * 1024, windowsHide: true, signal });
        return { items: parseOcrJson(stdout) };
      } catch (error) {
        return { items: [], warning: `Windows OCR failed: ${error instanceof Error ? error.message : String(error)}` };
      }
    }
    // Linux: optional tesseract if present on host
    try {
      const width = pngBytes.length >= 24 ? pngBytes.readUInt32BE(16) : 0;
      const height = pngBytes.length >= 24 ? pngBytes.readUInt32BE(20) : 0;
      if (!width || !height) return { items: [], warning: 'Invalid PNG dimensions for OCR.' };
      const { stdout } = await exec('tesseract', [imgPath, 'stdout', '--psm', '11', 'tsv'], {
        timeout: 15_000, maxBuffer: 4 * 1024 * 1024, signal,
      });
      return { items: parseTesseractTsv(stdout, width, height) };
    } catch {
      return { items: [], warning: 'Host OCR on Linux requires tesseract in PATH.' };
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
};

export function shouldRunNativeOcr(mode: OcrMode, _totalNodes: number, textNodes: number): boolean {
  if (mode === 'off') return false;
  if (mode === 'always') return true;
  return textNodes === 0;
}

export function dedupeOcrBoxes(
  items: OcrBox[],
  screenWidth: number,
  screenHeight: number,
  axTextRects: OcrRect[],
): OcrBox[] {
  if (!screenWidth || !screenHeight) return items;
  return items.filter(item => {
    const px = item.cx * screenWidth;
    const py = item.cy * screenHeight;
    return !axTextRects.some(rect =>
      px >= rect.left && px <= rect.right && py >= rect.top && py <= rect.bottom
      && (rect.right - rect.left) < screenWidth * 0.85
      && (rect.bottom - rect.top) < screenHeight * 0.35,
    );
  });
}

export function buildOcrGroupNode(
  items: OcrBox[],
  remainingSlots: number,
  nextRef: () => string,
): { group?: SnapshotNodeBase; refs: Map<string, OcrBox>; truncated: boolean } {
  const refs = new Map<string, OcrBox>();
  const children: SnapshotNodeBase[] = [];
  let truncated = false;
  for (const item of items) {
    if (children.length >= remainingSlots) {
      truncated = true;
      break;
    }
    const ref = nextRef();
    refs.set(ref, item);
    children.push({ ref, role: 'ocr_text', name: item.text, children: [] });
  }
  if (!children.length) return { refs, truncated };
  return {
    group: { role: 'group', name: 'OCR fallback', children },
    refs,
    truncated,
  };
}
