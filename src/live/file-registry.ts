import { randomUUID } from 'node:crypto';
import {
  closeSync,
  existsSync,
  linkSync,
  openSync,
  readFileSync,
  renameSync,
  statSync,
  unlinkSync,
  utimesSync,
  writeFileSync,
  writeSync,
} from 'node:fs';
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
  /**
   * Un bloqueo sin renovar por más de esto se considera abandonado (proceso muerto) y se borra.
   * Quien lo tiene lo renueva cada `staleLockMs / 3`.
   */
  staleLockMs?: number;
  /** Tope para tomar el bloqueo en `markPending`: corre al cerrar el worker, con poco tiempo. */
  markPendingTimeoutMs?: number;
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
  private readonly markPendingTimeoutMs: number;
  /** Runs ya conocidos por este proceso: evita releer el archivo en cada resultado. */
  private readonly known = new Map<number, Promise<number>>();

  constructor(path: string, opts: FileRegistryOptions = {}) {
    this.path = path;
    this.lockPath = `${path}.lock`;
    this.retryMs = opts.lockRetryMs ?? 50;
    this.timeoutMs = opts.lockTimeoutMs ?? 10_000;
    this.staleMs = opts.staleLockMs ?? 30_000;
    this.markPendingTimeoutMs = opts.markPendingTimeoutMs ?? 1_000;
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
    }, this.markPendingTimeoutMs);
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

  private async withLock<T>(fn: () => Promise<T>, timeoutMs = this.timeoutMs): Promise<T> {
    const token = await this.acquire(timeoutMs);
    // Latido: mientras dure fn() (p. ej. createRun lento) el bloqueo no envejece.
    const heartbeat = setInterval(() => {
      try {
        if (this.lockToken() === token) {
          const now = new Date();
          utimesSync(this.lockPath, now, now);
        }
      } catch {
        // nada
      }
    }, Math.max(10, Math.floor(this.staleMs / 3)));
    heartbeat.unref?.();
    try {
      return await fn();
    } finally {
      clearInterval(heartbeat);
      try {
        // Solo se suelta el bloqueo propio, nunca el que tomó otro.
        if (this.lockToken() === token) unlinkSync(this.lockPath);
      } catch {
        // Ya no existe: nada que soltar.
      }
    }
  }

  private lockToken(path = this.lockPath): string | undefined {
    try {
      return readFileSync(path, 'utf8');
    } catch {
      return undefined;
    }
  }

  /** Toma el bloqueo y devuelve el token único escrito en él. */
  private async acquire(timeoutMs: number): Promise<string> {
    const token = `${process.pid}-${randomUUID()}`;
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      let fd: number | undefined;
      try {
        fd = openSync(this.lockPath, 'wx');
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== 'EEXIST') throw err;
      }
      if (fd !== undefined) {
        try {
          writeSync(fd, token);
        } finally {
          closeSync(fd);
        }
        return token;
      }
      if (this.removeIfStale()) continue;
      if (Date.now() >= deadline) {
        throw new Error(`no se pudo tomar el bloqueo del registro de runs (${this.lockPath}) en ${Math.round(timeoutMs / 1000)} s.`);
      }
      await sleep(this.retryMs);
    }
  }

  /**
   * Borra un bloqueo abandonado. Primero lo renombra a un nombre único (atómico): si entre la
   * lectura y el renombre otro proceso lo reemplazó por uno vigente, se devuelve a su lugar.
   */
  private removeIfStale(): boolean {
    let seen: string | undefined;
    try {
      if (Date.now() - statSync(this.lockPath).mtimeMs <= this.staleMs) return false;
      seen = this.lockToken();
    } catch (err) {
      // ENOENT: lo soltó otro proceso entre medio y se reintenta enseguida.
      return (err as NodeJS.ErrnoException).code === 'ENOENT';
    }
    const aside = `${this.lockPath}.${randomUUID()}.stale`;
    try {
      renameSync(this.lockPath, aside);
    } catch (err) {
      return (err as NodeJS.ErrnoException).code === 'ENOENT';
    }
    try {
      if (this.lockToken(aside) !== seen) {
        // Se movió un bloqueo vigente: se restaura si nadie tomó el lugar (link falla si ya existe).
        try {
          linkSync(aside, this.lockPath);
        } catch {
          // Otro ya tomó el bloqueo; el movido lo pierde su dueño y lo notará al soltar.
        }
      }
      unlinkSync(aside);
    } catch {
      // nada
    }
    return true;
  }
}
