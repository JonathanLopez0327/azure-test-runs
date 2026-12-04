import WDIOReporter from '@wdio/reporter';
import type { HookStats, RunnerStats, SuiteStats, TestStats } from '@wdio/reporter';
import { FileRegistry, REGISTRY_ENV } from '../live/file-registry.js';
import { readPackageName } from '../live/package-name.js';
import type { RunRegistry } from '../live/registry.js';
import type { LiveSession, LiveTestEvent } from '../live/session.js';
import { createLiveSetup } from '../live/setup.js';
import { printSummary } from '../live/summary.js';

type BaseOptions = ConstructorParameters<typeof WDIOReporter>[0];

export interface AzureTestRunsWdioOptions {
  /** `platformName` (sin distinguir mayúsculas) → nombre de la configuración en Azure. */
  configurations?: Record<string, string>;
  /**
   * Tope para vaciar la cola al terminar el worker (60 s por defecto). WebdriverIO espera al
   * reporter solo `reporterSyncTimeout` ms (5 s por defecto), así que se recorta a
   * `reporterSyncTimeout - 1,5 s`: para dar más tiempo hay que subir `reporterSyncTimeout`.
   */
  finishTimeoutMs?: number;
  /** Internos, solo para pruebas. */
  _fetchImpl?: typeof fetch;
  _env?: NodeJS.ProcessEnv;
  _cwd?: string;
}

export type AzureTestRunsReporterOptions = BaseOptions & AzureTestRunsWdioOptions;

const DEFAULT_CONFIGURATIONS: Record<string, string> = { android: 'Android', ios: 'iOS' };
const DEFAULT_FINISH_TIMEOUT_MS = 60_000;
/** Valor por defecto de `reporterSyncTimeout` en WebdriverIO 9. */
const DEFAULT_REPORTER_SYNC_TIMEOUT_MS = 5_000;
/** Margen para guardar pendientes y marcar el registro antes de que WebdriverIO deje de esperar. */
const SYNC_MARGIN_MS = 1_500;
const MIN_FINISH_TIMEOUT_MS = 1_000;

/** Un paso (test) o hook del escenario, reducido a lo que se publica. */
interface StepRecord {
  title: string;
  state: string;
  error?: Error;
}

interface ScenarioRecord {
  steps: Map<string, StepRecord>;
  hookFailures: StepRecord[];
}

function tagNames(tags: SuiteStats['tags']): string[] {
  if (!Array.isArray(tags)) return [];
  return tags
    .map((t: unknown) => (typeof t === 'string' ? t : (t as { name?: unknown } | null)?.name))
    .filter((t): t is string => typeof t === 'string');
}

function errorOf(stats: { error?: Error; errors?: Error[] } | undefined): Error | undefined {
  return stats?.error ?? stats?.errors?.[0];
}

/**
 * Reporter de WebdriverIO (uno por worker): publica un resultado por escenario de Cucumber
 * en Azure DevOps Test Plans mientras corre la suite.
 *
 * Con @wdio/cucumber-framework (modo por defecto) cada escenario llega como una suite de tipo
 * `scenario` y cada paso como un test cuyo `parent` es el uid del escenario.
 */
export default class AzureTestRunsReporter extends WDIOReporter {
  private session: LiveSession | null = null;
  private readonly azureOptions: AzureTestRunsWdioOptions;
  private configuration: string | undefined;
  private finished = true;
  private readonly scenarios = new Map<string, ScenarioRecord>();
  /** Último escenario terminado: se envía cuando se sabe que no habrá reintento. */
  private buffered?: { uid: string; event: LiveTestEvent };
  private warnedOrphanHook = false;

  constructor(options: AzureTestRunsReporterOptions) {
    super(options);
    this.azureOptions = options ?? {};
  }

  /** WebdriverIO espera a que esto sea `true` tras `runner:end`. */
  override get isSynchronised(): boolean {
    return this.finished;
  }

  override onRunnerStart(runner: RunnerStats): void {
    try {
      const env = this.azureOptions._env ?? process.env;
      const cwd = this.azureOptions._cwd ?? process.cwd();
      const log = (line: string) => console.log(line);

      let registry: RunRegistry | undefined;
      let closeRuns = true;
      const registryPath = env[REGISTRY_ENV];
      if (registryPath) {
        registry = new FileRegistry(registryPath);
        closeRuns = false;
      }

      const setup: Parameters<typeof createLiveSetup>[0] = {
        cwd,
        env,
        packageName: readPackageName(cwd),
        log,
        closeRuns,
      };
      if (registry) setup.registry = registry;
      if (this.azureOptions._fetchImpl) setup.fetchImpl = this.azureOptions._fetchImpl;
      const budget = this.finishBudget(runner);
      setup.finishTimeoutMs = budget.effective;
      this.session = createLiveSetup(setup);
      if (!this.session) return;
      this.finished = false;

      if (budget.clamped) {
        log(
          `azure-testruns: reporterSyncTimeout es ${budget.syncTimeout} ms; se esperará a Azure DevOps hasta ${budget.effective} ms al terminar el worker (no ${budget.requested} ms). Para dar más tiempo, sube reporterSyncTimeout en wdio.conf.`,
        );
      }

      if (!registryPath) {
        log(
          `azure-testruns: falta ${REGISTRY_ENV} (¿falta el servicio azure-testruns en services?). Este worker crea y cierra sus propios runs.`,
        );
      }
      this.configuration = this.configurationFor(runner?.capabilities, log);
    } catch {
      // Nada del reporter debe llegar a WebdriverIO.
    }
  }

  override onSuiteStart(suite: SuiteStats): void {
    try {
      if (suite?.type !== 'scenario') return;
      this.flush();
      this.scenarios.set(suite.uid, { steps: new Map(), hookFailures: [] });
    } catch {
      // idem
    }
  }

  /** Cucumber reintenta el escenario: se descarta el intento anterior. */
  override onSuiteRetry(suite: SuiteStats): void {
    try {
      if (!suite) return;
      if (this.buffered?.uid === suite.uid) this.buffered = undefined;
      this.scenarios.set(suite.uid, { steps: new Map(), hookFailures: [] });
    } catch {
      // idem
    }
  }

  override onTestPass(test: TestStats): void {
    this.record(test);
  }

  override onTestFail(test: TestStats): void {
    this.record(test);
  }

  override onTestSkip(test: TestStats): void {
    this.record(test);
  }

  override onTestPending(test: TestStats): void {
    this.record(test);
  }

  // @wdio/cucumber-framework no emite test:end; se mantiene por robustez ante otros emisores.
  override onTestEnd(test: TestStats): void {
    this.record(test);
  }

  override onHookEnd(hook: HookStats): void {
    try {
      const error = errorOf(hook);
      if (!hook || !error) return;
      const title = String(hook.title ?? '').trim() || 'Hook';
      const scenario = this.scenarios.get(hook.parent ?? '');
      if (scenario) {
        scenario.hookFailures.push({ title, state: 'failed', error });
        return;
      }
      // BeforeAll/AfterAll globales: no pertenecen a ningún escenario ni caso.
      if (this.session && !this.warnedOrphanHook) {
        this.warnedOrphanHook = true;
        console.log(`azure-testruns: falló un hook fuera de un escenario (${title}): ${error.message}. No se asocia a ningún caso de prueba.`);
      }
    } catch {
      // idem
    }
  }

  override onSuiteEnd(suite: SuiteStats): void {
    try {
      if (!this.session) return;
      if (suite?.type !== 'scenario') {
        this.flush();
        return;
      }
      this.flush();
      const event = this.buildEvent(suite);
      if (event) this.buffered = { uid: suite.uid, event };
    } catch {
      // idem
    }
  }

  override onRunnerEnd(_runner: RunnerStats): void {
    try {
      this.flush();
      const session = this.session;
      if (!session) {
        this.finished = true;
        return;
      }
      void session
        .finish()
        .then((summary) => printSummary(summary))
        .catch(() => undefined)
        .finally(() => {
          this.finished = true;
        });
    } catch {
      this.finished = true;
    }
  }

  private record(test: TestStats): void {
    try {
      if (!this.session || !test) return;
      const scenario = this.scenarios.get(test.parent);
      if (!scenario) return;
      const step: StepRecord = { title: String(test.title ?? ''), state: String(test.state ?? '') };
      const error = errorOf(test);
      if (error) step.error = error;
      scenario.steps.set(test.uid, step);
    } catch {
      // idem
    }
  }

  private flush(): void {
    const pending = this.buffered;
    this.buffered = undefined;
    if (pending) this.session?.onTestEnd(pending.event);
  }

  private buildEvent(suite: SuiteStats): LiveTestEvent | undefined {
    const scenario = this.scenarios.get(suite.uid);
    this.scenarios.delete(suite.uid);
    const steps = scenario ? [...scenario.steps.values()] : [];
    const failed = [...(scenario?.hookFailures ?? []), ...steps.filter((s) => s.state === 'failed')];
    let status: string;
    if (failed.length > 0) status = 'failed';
    else if (steps.length > 0 && steps.every((s) => s.state === 'skipped' || s.state === 'pending')) status = 'skipped';
    else status = 'passed';

    const start = suite.start instanceof Date ? suite.start.getTime() : Date.now();
    const stop = suite.end instanceof Date ? suite.end.getTime() : Date.now();
    const event: LiveTestEvent = {
      title: String(suite.title ?? ''),
      tags: tagNames(suite.tags),
      status,
      start,
      stop,
      failedSteps: failed.map((s) => s.title),
    };
    const firstError = failed.find((s) => s.error)?.error;
    if (firstError?.message) event.errorMessage = firstError.message;
    if (firstError?.stack) event.stackTrace = firstError.stack;
    if (this.configuration !== undefined) event.configuration = this.configuration;
    return event;
  }

  private finishBudget(runner: RunnerStats | undefined): {
    effective: number;
    requested: number;
    syncTimeout: number;
    clamped: boolean;
  } {
    const configured = (runner?.config as { reporterSyncTimeout?: unknown } | undefined)?.reporterSyncTimeout;
    const syncTimeout =
      typeof configured === 'number' && Number.isFinite(configured) && configured > 0 ? configured : DEFAULT_REPORTER_SYNC_TIMEOUT_MS;
    const requested = this.azureOptions.finishTimeoutMs ?? DEFAULT_FINISH_TIMEOUT_MS;
    const effective = Math.max(MIN_FINISH_TIMEOUT_MS, Math.min(requested, syncTimeout - SYNC_MARGIN_MS));
    return { effective, requested, syncTimeout, clamped: effective < requested };
  }

  private configurationFor(capabilities: unknown, log: (line: string) => void): string | undefined {
    const caps = (capabilities ?? {}) as Record<string, unknown>;
    const platform = caps.platformName ?? caps['appium:platformName'];
    if (typeof platform !== 'string' || !platform) return undefined;
    const map = this.azureOptions.configurations ?? DEFAULT_CONFIGURATIONS;
    const wanted = platform.toLowerCase();
    const entry = Object.entries(map).find(([key]) => key.toLowerCase() === wanted);
    if (!entry) {
      log(`azure-testruns: platformName "${platform}" sin configuración en el mapa; se usará la configuración por defecto de la suite.`);
    }
    return entry?.[1];
  }
}
