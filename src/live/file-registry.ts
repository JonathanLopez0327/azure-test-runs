import { closeSync, existsSync, openSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import type { RunRegistry } from './registry.js';

export const REGISTRY_ENV = 'AZURE_TESTRUNS_REGISTRY';

/** Contenido del archivo: solo ids, nunca credenciales. */
interface RegistryData {
  runs: Record<string, number>;
  pending: number[];
}

export interface FileRegistryOptions {
  /** Cada cuánto se reintenta tomar el bloqueo. */
  lockRetryMs?: number;
  /** Tope para tomar el bloqueo; después `getOrCreate`/`markPending` fallan. */
  lockTimeoutMs?: number;
  /** Un bloqueo más viejo que esto se considera abandonado (proceso muerto) y se borra. */
  staleLockMs?: number;
}

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * Registro de runs compartido entre procesos (los workers de WebdriverIO) mediante un archivo JSON.
 * Cada escritura se hace con un bloqueo `<archivo>.lock` creado con `wx` (exclusivo).
 */
export class FileRegistry implements RunRegistry {
  private readonly path: string;
  private readonly lockPath: string;
  private readonly retryMs: number;
  private readonly timeoutMs: number;
  private readonly staleMs: number;
  /** Runs ya conocidos por este proceso: evita releer el archivo en cada resultado. */
  private readonly known = new Map<number, Promise<number>>();

  constructor(path: string, opts: FileRegistryOptions = {}) {
    this.path = path;
    this.lockPath = `${path}.lock`;
    this.retryMs = opts.lockRetryMs ?? 50;
    this.timeoutMs = opts.lockTimeoutMs ?? 10_000;
    this.staleMs = opts.staleLockMs ?? 30_000;
  }

  getOrCreate(planId: number, create: () => Promise<number>): Promise<number> {
    const existing = this.known.get(planId);
    if (existing) return existing;
    const promise = this.withLock(async () => {
      const data = this.read();
      const stored = data.runs[String(planId)];
      if (stored !== undefined) return stored;
      // Se crea con el bloqueo tomado: los demás workers esperan y luego leen el id.
      const id = await create();
      data.runs[String(planId)] = id;
      this.write(data);
      return id;
    }).catch((err: unknown) => {
      this.known.delete(planId);
      throw err;
    });
    this.known.set(planId, promise);
    return promise;
  }

  async list(): Promise<{ planId: number; runId: number; pending: boolean }[]> {
    const data = this.read();
    return Object.entries(data.runs).map(([planId, runId]) => ({
      planId: Number(planId),
      runId,
      pending: data.pending.includes(Number(planId)),
    }));
  }

  async markPending(planId: number): Promise<void> {
    await this.withLock(async () => {
      const data = this.read();
      if (!data.pending.includes(planId)) {
        data.pending.push(planId);
        this.write(data);
      }
    });
  }

  private read(): RegistryData {
    if (!existsSync(this.path)) return { runs: {}, pending: [] };
    const raw = JSON.parse(readFileSync(this.path, 'utf8')) as Partial<RegistryData>;
    const runs: Record<string, number> = {};
    for (const [planId, runId] of Object.entries(raw.runs ?? {})) {
      if (typeof runId === 'number' && Number.isFinite(runId)) runs[planId] = runId;
    }
    const pending = Array.isArray(raw.pending) ? raw.pending.filter((p): p is number => typeof p === 'number') : [];
    return { runs, pending };
  }

  /** Escritura atómica: nadie lee un archivo a medio escribir. */
  private write(data: RegistryData): void {
    const tmp = `${this.path}.${process.pid}.tmp`;
    writeFileSync(tmp, JSON.stringify(data));
    renameSync(tmp, this.path);
  }

  private async withLock<T>(fn: () => Promise<T>): Promise<T> {
    await this.acquire();
    try {
      return await fn();
    } finally {
      try {
        unlinkSync(this.lockPath);
      } catch {
        // Ya no existe (lo borró otro proceso por viejo): nada que soltar.
      }
    }
  }

  private async acquire(): Promise<void> {
    const deadline = Date.now() + this.timeoutMs;
    for (;;) {
      try {
        closeSync(openSync(this.lockPath, 'wx'));
        return;
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== 'EEXIST') throw err;
      }
      if (this.removeIfStale()) continue;
      if (Date.now() >= deadline) {
        throw new Error(`no se pudo tomar el bloqueo del registro de runs (${this.lockPath}) en ${Math.round(this.timeoutMs / 1000)} s.`);
      }
      await sleep(this.retryMs);
    }
  }

  private removeIfStale(): boolean {
    try {
      if (Date.now() - statSync(this.lockPath).mtimeMs <= this.staleMs) return false;
      unlinkSync(this.lockPath);
      return true;
    } catch (err) {
      // ENOENT: lo soltó otro proceso entre medio y se reintenta enseguida.
      return (err as NodeJS.ErrnoException).code === 'ENOENT';
    }
  }
}
