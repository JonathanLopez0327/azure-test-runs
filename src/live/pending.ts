import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Outcome } from '../links.js';

/** Resultado que no se pudo subir; nunca contiene el PAT. */
export interface PendingResult {
  planId: number;
  suiteId: number;
  testCaseId: number;
  testCaseTitle: string;
  configuration?: string;
  resultId?: number;
  outcome: Outcome;
  startedDate: string;
  completedDate: string;
  durationInMs: number;
  errorMessage?: string;
  stackTrace?: string;
  comment?: string;
  screenshot?: string;
  /** Un `addResults` de este caso quedó sin respuesta: el resultado pudo crearse en Azure. */
  addInFlight?: boolean;
}

export interface PendingFile {
  version: 1;
  createdAt: string;
  packageName: string;
  runComment: string;
  runs: { planId: number; runId?: number; name: string }[];
  results: PendingResult[];
}

/** Guarda el archivo (crea la carpeta) y devuelve su ruta. No recibe ni escribe el PAT. */
export function writePending(dir: string, file: PendingFile): string {
  mkdirSync(dir, { recursive: true });
  const base = `${file.createdAt.replace(/:/g, '-')}-${process.pid}`;
  const body = `${JSON.stringify(file, null, 2)}\n`;
  for (let n = 0; ; n++) {
    const path = join(dir, `${base}${n === 0 ? '' : `-${n}`}.json`);
    try {
      writeFileSync(path, body, { flag: 'wx' });
      return path;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'EEXIST') throw err;
    }
  }
}

/** Reescribe un archivo existente (progreso parcial de `publish-pending`). */
export function rewritePending(path: string, file: PendingFile): void {
  writeFileSync(path, `${JSON.stringify(file, null, 2)}\n`);
}

function isPendingFile(v: unknown): v is PendingFile {
  if (typeof v !== 'object' || v === null) return false;
  const f = v as Record<string, unknown>;
  return f.version === 1 && Array.isArray(f.runs) && Array.isArray(f.results) && typeof f.runComment === 'string';
}

/** Lee los archivos de la carpeta en orden cronológico; avisa e ignora los inválidos. */
export function readPendingFiles(dir: string, warn: (m: string) => void): { path: string; file: PendingFile }[] {
  if (!existsSync(dir)) return [];
  const out: { path: string; file: PendingFile }[] = [];
  for (const name of readdirSync(dir).filter((n) => n.endsWith('.json')).sort()) {
    const path = join(dir, name);
    try {
      const parsed: unknown = JSON.parse(readFileSync(path, 'utf8'));
      if (!isPendingFile(parsed)) throw new Error('formato no reconocido');
      out.push({ path, file: parsed });
    } catch (err) {
      warn(`Se ignora ${name}: no es un archivo de pendientes válido (${err instanceof Error ? err.message : String(err)}).`);
    }
  }
  return out;
}
