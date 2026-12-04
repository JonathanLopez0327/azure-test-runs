import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { createClient, isAuthFailure, type AzureClient } from '../azure/client.js';
import { completeRun } from '../azure/test-runs.js';
import { loadConfig, readPat } from '../config.js';
import { emptyRegistryData, FileRegistry, REGISTRY_ENV } from '../live/file-registry.js';
import { isRunClean, type RegisteredRun } from '../live/registry.js';
import { STAMP_ENV } from '../live/setup.js';

// Sin imports de WebdriverIO en tiempo de ejecución: este módulo corre en el proceso lanzador.

export interface AzureTestRunsServiceOptions {
  /** Internos, solo para pruebas. */
  _fetchImpl?: typeof fetch;
  _env?: NodeJS.ProcessEnv;
  _cwd?: string;
}

function describeError(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/**
 * Servicio lanzador de WebdriverIO: crea el registro de runs compartido por los workers
 * (`onPrepare`) y, al final (`onComplete`), cierra los runs sin resultados pendientes.
 * Nunca lanza: la corrida termina igual que sin el servicio.
 */
export default class AzureTestRunsService {
  private readonly options: AzureTestRunsServiceOptions;
  private registryPath: string | undefined;
  private stamp: string | undefined;

  // WebdriverIO construye los servicios con (opciones, capabilities, config); aquí solo se guardan las opciones.
  constructor(options: AzureTestRunsServiceOptions = {}, _capabilities?: unknown, _config?: unknown) {
    this.options = options ?? {};
  }

  private get env(): NodeJS.ProcessEnv {
    return this.options._env ?? process.env;
  }

  private log(line: string): void {
    try {
      console.log(line);
    } catch {
      // nada
    }
  }

  onPrepare(): void {
    try {
      if (this.env.AZURE_TESTRUNS !== 'on') return;
      // Misma hora para todos los workers: un solo nombre y comentario de run por corrida.
      const stamp = new Date().toISOString();
      this.stamp = stamp;
      this.env[STAMP_ENV] = stamp;
      process.env[STAMP_ENV] = stamp;
      const dir = mkdtempSync(join(tmpdir(), 'azure-testruns-'));
      const path = join(dir, 'runs.json');
      writeFileSync(path, JSON.stringify(emptyRegistryData()));
      this.registryPath = path;
      // Los workers heredan process.env del lanzador.
      this.env[REGISTRY_ENV] = path;
      process.env[REGISTRY_ENV] = path;
    } catch (err) {
      this.log(`azure-testruns: no se pudo crear el registro de runs (${describeError(err)}); cada worker cerrará sus propios runs.`);
    }
  }

  async onComplete(): Promise<void> {
    try {
      if (this.env.AZURE_TESTRUNS !== 'on') return;
      const path = this.registryPath ?? this.env[REGISTRY_ENV];
      if (!path) {
        this.removeStamp();
        return;
      }
      try {
        await this.closeRuns(path);
      } finally {
        this.removeRegistry(path);
        this.removeStamp();
      }
    } catch (err) {
      this.log(`azure-testruns: error inesperado al cerrar los runs (${describeError(err)}).`);
    }
  }

  private async closeRuns(path: string): Promise<void> {
    let runs: RegisteredRun[];
    try {
      runs = await new FileRegistry(path).list();
    } catch (err) {
      this.log(`azure-testruns: no se pudo leer el registro de runs (${describeError(err)}); los runs quedan InProgress.`);
      return;
    }
    if (runs.length === 0) return;

    // Solo se cierra un run si todos los workers que lo usaron confirmaron que subieron todo.
    // Un worker caído o que no pudo confirmar deja el run InProgress: nunca se cierra incompleto.
    for (const run of runs.filter((r) => !isRunClean(r))) {
      const missing = run.touchedBy.filter((w) => !run.cleanBy.includes(w)).length;
      this.log(
        `azure-testruns: Plan ${run.planId}: el run ${run.runId} queda InProgress porque ${missing} worker(s) no confirmaron que subieron todo (resultados pendientes o worker interrumpido); súbelos con npx azure-testruns publish-pending.`,
      );
    }
    const toClose = runs.filter(isRunClean);
    if (toClose.length === 0) return;

    let client: AzureClient;
    try {
      const cwd = this.options._cwd ?? process.cwd();
      const config = loadConfig(cwd);
      const clientConfig: Parameters<typeof createClient>[0] = {
        organization: config.organization,
        project: config.project,
        pat: readPat(this.env),
      };
      if (this.options._fetchImpl) clientConfig.fetchImpl = this.options._fetchImpl;
      client = createClient(clientConfig);
    } catch (err) {
      // Los mensajes de loadConfig/readPat no incluyen el PAT.
      this.log(`azure-testruns: ${describeError(err)} Los runs quedan InProgress.`);
      return;
    }

    for (const run of toClose) {
      try {
        await completeRun(client, run.runId, 'Completed');
        this.log(`azure-testruns: Plan ${run.planId}: run ${run.runId} cerrado.`);
      } catch (err) {
        if (isAuthFailure(err)) {
          this.log('azure-testruns: Azure DevOps rechazó las credenciales al cerrar los runs; quedan InProgress.');
          return;
        }
        this.log(`azure-testruns: Plan ${run.planId}: no se pudo cerrar el run ${run.runId} (${describeError(err)}).`);
      }
    }
  }

  private removeStamp(): void {
    if (this.stamp === undefined) return;
    if (process.env[STAMP_ENV] === this.stamp) delete process.env[STAMP_ENV];
    if (this.env[STAMP_ENV] === this.stamp) delete this.env[STAMP_ENV];
    this.stamp = undefined;
  }

  private removeRegistry(path: string): void {
    // Solo se borra la carpeta temporal que creó este servicio, nunca una ruta ajena.
    if (path !== this.registryPath) return;
    try {
      rmSync(dirname(path), { recursive: true, force: true });
    } catch {
      // Es un temporal: si no se puede borrar, no afecta a la corrida.
    }
    this.registryPath = undefined;
    if (process.env[REGISTRY_ENV] === path) delete process.env[REGISTRY_ENV];
    if (this.env[REGISTRY_ENV] === path) delete this.env[REGISTRY_ENV];
  }
}

/** WebdriverIO busca el servicio lanzador en el export `launcher` cuando se carga por ruta. */
export { AzureTestRunsService as launcher };
