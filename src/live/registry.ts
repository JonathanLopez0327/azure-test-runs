/** Un run del registro: qué workers lo usaron y cuáles confirmaron que no les queda nada pendiente. */
export interface RegisteredRun {
  planId: number;
  runId: number;
  touchedBy: string[];
  cleanBy: string[];
}

/** Registro de los runs de la corrida: un run por plan, compartido entre quienes suben resultados. */
export interface RunRegistry {
  /** Devuelve el run del plan (lo crea si no existe) y anota que este worker lo usó. */
  getOrCreate(planId: number, create: () => Promise<number>): Promise<number>;
  list(): Promise<RegisteredRun[]>;
  /** Este worker terminó sin nada pendiente para el plan. */
  markClean(planId: number): Promise<void>;
}

/** Un run se puede cerrar solo si todos los workers que lo usaron confirmaron que no les queda nada. */
export function isRunClean(run: RegisteredRun): boolean {
  return run.touchedBy.every((w) => run.cleanBy.includes(w));
}

/** Registro en memoria para un solo proceso; una creación fallida no queda guardada. */
export class MemoryRegistry implements RunRegistry {
  private readonly runs = new Map<number, Promise<number>>();
  private readonly created = new Map<number, number>();
  private readonly clean = new Set<number>();
  private readonly worker = String(process.pid);

  getOrCreate(planId: number, create: () => Promise<number>): Promise<number> {
    const existing = this.runs.get(planId);
    if (existing) return existing;
    const promise = create().then(
      (id) => {
        this.created.set(planId, id);
        return id;
      },
      (err: unknown) => {
        this.runs.delete(planId);
        throw err;
      },
    );
    this.runs.set(planId, promise);
    return promise;
  }

  async list(): Promise<RegisteredRun[]> {
    return [...this.created].map(([planId, runId]) => ({
      planId,
      runId,
      touchedBy: [this.worker],
      cleanBy: this.clean.has(planId) ? [this.worker] : [],
    }));
  }

  async markClean(planId: number): Promise<void> {
    this.clean.add(planId);
  }
}
