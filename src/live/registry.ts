/** Registro de los runs de la corrida: un run por plan, compartido entre quienes suben resultados. */
export interface RunRegistry {
  getOrCreate(planId: number, create: () => Promise<number>): Promise<number>;
  list(): Promise<{ planId: number; runId: number; pending: boolean }[]>;
  markPending(planId: number): Promise<void>;
}

/** Registro en memoria para un solo proceso; una creación fallida no queda guardada. */
export class MemoryRegistry implements RunRegistry {
  private readonly runs = new Map<number, Promise<number>>();
  private readonly created = new Map<number, number>();
  private readonly pending = new Set<number>();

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

  async list(): Promise<{ planId: number; runId: number; pending: boolean }[]> {
    return [...this.created].map(([planId, runId]) => ({ planId, runId, pending: this.pending.has(planId) }));
  }

  async markPending(planId: number): Promise<void> {
    this.pending.add(planId);
  }
}
