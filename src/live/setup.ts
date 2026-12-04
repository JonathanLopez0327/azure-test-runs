import { join } from 'node:path';
import { createClient, type AzureClient } from '../azure/client.js';
import { loadConfig, readPat } from '../config.js';
import { localStamp } from '../core/time.js';
import { MemoryRegistry, type RunRegistry } from './registry.js';
import { LiveSession } from './session.js';

export const PENDING_DIR = 'azure-testruns-pending';
/**
 * Hora de inicio de la corrida (ISO) que fija el servicio de WebdriverIO en `onPrepare`: todos los
 * workers usan el mismo nombre y comentario de run, y publish-pending los reconoce como una sola corrida.
 */
export const STAMP_ENV = 'AZURE_TESTRUNS_STAMP';

/** La hora compartida de `AZURE_TESTRUNS_STAMP` si es válida. */
function sharedStamp(env: NodeJS.ProcessEnv): Date | undefined {
  const raw = env[STAMP_ENV];
  if (!raw) return undefined;
  const date = new Date(raw);
  return Number.isNaN(date.getTime()) ? undefined : date;
}

export interface LiveSetupOptions {
  cwd: string;
  env: NodeJS.ProcessEnv;
  packageName: string;
  log: (l: string) => void;
  registry?: RunRegistry;
  closeRuns?: boolean;
  fetchImpl?: typeof fetch;
  finishTimeoutMs?: number;
  now?: () => Date;
}

/**
 * Prepara la sesión en vivo. `null` si `AZURE_TESTRUNS` no es `on` (ni red ni archivos).
 * Sin PAT o con la config inválida avisa una vez y devuelve una sesión sin cliente (todo a pendientes).
 */
export function createLiveSetup(opts: LiveSetupOptions): LiveSession | null {
  try {
    if (opts.env.AZURE_TESTRUNS !== 'on') return null;
    const now = sharedStamp(opts.env) ?? (opts.now ?? (() => new Date()))();

    let client: AzureClient | null = null;
    try {
      const config = loadConfig(opts.cwd);
      const pat = readPat(opts.env);
      const clientConfig: Parameters<typeof createClient>[0] = {
        organization: config.organization,
        project: config.project,
        pat,
      };
      if (opts.fetchImpl) clientConfig.fetchImpl = opts.fetchImpl;
      client = createClient(clientConfig);
    } catch (err) {
      // Los mensajes de loadConfig/readPat no incluyen el PAT.
      const reason = err instanceof Error ? err.message : String(err);
      opts.log(
        `azure-testruns: ${reason} Los resultados se guardarán en ${PENDING_DIR}/ para subirlos después con npx azure-testruns publish-pending.`,
      );
    }

    const stamp = localStamp(now);
    const pipelineUrl = opts.env.CI_PIPELINE_URL;
    const runComment = `[azure-testruns:live-${now.toISOString()}]${pipelineUrl ? ` ${pipelineUrl}` : ''}`;
    const sessionOptions: ConstructorParameters<typeof LiveSession>[0] = {
      client,
      registry: opts.registry ?? new MemoryRegistry(),
      runName: (planId) => `${opts.packageName} · Plan ${planId} · ${stamp}`,
      runComment,
      packageName: opts.packageName,
      pendingDir: join(opts.cwd, PENDING_DIR),
      closeRuns: opts.closeRuns ?? true,
      log: opts.log,
    };
    if (opts.finishTimeoutMs !== undefined) sessionOptions.finishTimeoutMs = opts.finishTimeoutMs;
    if (opts.now) sessionOptions.now = opts.now;
    return new LiveSession(sessionOptions);
  } catch (err) {
    try {
      opts.log(`azure-testruns: no se pudo preparar la publicación en vivo (${err instanceof Error ? err.message : String(err)}).`);
    } catch {
      // nada
    }
    return null;
  }
}
