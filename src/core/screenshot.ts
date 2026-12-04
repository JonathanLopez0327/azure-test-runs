import { closeSync, openSync, readSync, realpathSync, statSync } from 'node:fs';
import { isAbsolute, resolve, sep } from 'node:path';

const PNG_MAGIC = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const MAX_SCREENSHOT_BYTES = 5 * 1024 * 1024;

/**
 * Acepta la captura solo si queda dentro de `root`, es PNG y pesa ≤ 5 MB.
 * Una ruta absoluta se acepta únicamente si su realpath queda dentro de `root`.
 */
export function safeScreenshot(root: string, source: string): string | undefined {
  if (source.split(/[\\/]/).includes('..')) return undefined;
  try {
    const base = realpathSync(root) + sep;
    const file = realpathSync(isAbsolute(source) ? source : resolve(root, source));
    if (!file.startsWith(base)) return undefined;
    const st = statSync(file);
    if (!st.isFile() || st.size > MAX_SCREENSHOT_BYTES) return undefined;
    const head = Buffer.alloc(PNG_MAGIC.length);
    const fd = openSync(file, 'r');
    try {
      readSync(fd, head, 0, head.length, 0);
    } finally {
      closeSync(fd);
    }
    return head.equals(PNG_MAGIC) ? file : undefined;
  } catch {
    return undefined;
  }
}
