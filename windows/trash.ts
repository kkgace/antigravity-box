/**
 * AntigravityBox — Windows Recycle Bin delivery via synchronous Win32 SHFileOperationW.
 * Counterpart of macOS `.Trash` moves in gravitybox maintenance:
 * items are first staged to our snapshot dir (restore manifest), then moved
 * synchronously to the Windows Recycle Bin with UTF-8 Base64 path transport
 * (immune to GBK/CP936 console code pages for Chinese paths like `GravityBox-缓存-*`)
 * and reparse-point protection.
 */
import { requirePowerShell } from './shell.js';
import { moveWin32PathToRecycleBin } from './peb-env.js';

/** Move a file or directory into the Recycle Bin synchronously (not a hard delete). */
export async function moveToRecycleBin(path: string): Promise<boolean> {
  if (typeof path !== 'string' || !path.trim()) return false;
  const outcome = await moveWin32PathToRecycleBin(path, 15_000);
  return outcome === 'OK';
}

/** 批量投递多个文件或目录至 Windows 回收站。 */
export async function moveBatchToRecycleBin(paths: string[]): Promise<{ moved: string[] }> {
  const moved: string[] = [];
  for (const p of paths) {
    if (typeof p !== 'string' || !p.trim()) continue;
    const ok = await moveToRecycleBin(p);
    if (ok) moved.push(p);
  }
  return { moved };
}

/** Normalize diagnostics limit into a safe bounded integer. */
export function normalizeRecycleBinLimit(limit: unknown): number {
  const n = Math.floor(Number(limit));
  if (!Number.isFinite(n) || n <= 0) return 50;
  return Math.max(1, Math.min(500, n));
}

/** Item paths currently visible in the Recycle Bin (for diagnostics). */
export async function recycleBinPaths(limit = 50): Promise<string[]> {
  const safeLimit = normalizeRecycleBinLimit(limit);
  const script = `
$ErrorActionPreference='SilentlyContinue'
[Console]::OutputEncoding = [Text.Encoding]::UTF8
$shell = New-Object -ComObject Shell.Application
$bin = $shell.Namespace(10)
if ($bin) {
  $n = 0
  foreach ($item in $bin.Items()) {
    if ($n -ge ${safeLimit}) { break }
    $orig = $bin.GetDetailsOf($item, 1)
    [Console]::Out.Write("ITEM=$orig\`n")
    $n++
  }
}
`.trim();
  const stdout = await requirePowerShell(script, { timeoutMs: 10_000 });
  const items: string[] = [];
  for (const line of stdout.split(/\r?\n/)) {
    if (line.startsWith('ITEM=')) items.push(line.slice(5).trim());
  }
  return items;
}
