import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { createClient, isAuthFailure, type AzureClient } from '../azure/client.js';
import { completeRun } from '../azure/test-runs.js';
import { loadConfig, readPat } from '../config.js';
import { FileRegistry, REGISTRY_ENV } from '../live/file-registry.js';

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
      const dir = mkdtempSync(join(tmpdir(), 'azure-testruns-'));
      const path = join(dir, 'runs.json');
      writeFileSync(path, JSON.stringify({ runs: {}, pending: [] }));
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
      if (!path) return;
      try {
        await this.closeRuns(path);
      } finally {
        this.removeRegistry(path);
      }
    } catch (err) {
      this.log(`azure-testruns: error inesperado al cerrar los runs (${describeError(err)}).`);
    }
  }

  private async closeRuns(path: string): Promise<void> {
    let runs: { planId: number; runId: number; pending: boolean }[];
    try {
      runs = await new FileRegistry(path).list();
    } catch (err) {
      this.log(`azure-testruns: no se pudo leer el registro de runs (${describeError(err)}); los runs quedan InProgress.`);
      return;
    }
    if (runs.length === 0) return;

    for (const run of runs.filter((r) => r.pending)) {
      this.log(
        `azure-testruns: Plan ${run.planId}: el run ${run.runId} queda InProgress porque hay resultados pendientes; súbelos con npx azure-testruns publish-pending.`,
      );
    }
    const toClose = runs.filter((r) => !r.pending);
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
