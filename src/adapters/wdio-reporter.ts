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
   * Tope para vaciar la cola al terminar el worker. WebdriverIO espera al reporter solo
   * `reporterSyncTimeout` ms (5 s por defecto): conviene subirlo por encima de este valor.
   */
  finishTimeoutMs?: number;
  /** Internos, solo para pruebas. */
  _fetchImpl?: typeof fetch;
  _env?: NodeJS.ProcessEnv;
  _cwd?: string;
}

export type AzureTestRunsReporterOptions = BaseOptions & AzureTestRunsWdioOptions;

const DEFAULT_CONFIGURATIONS: Record<string, string> = { android: 'Android', ios: 'iOS' };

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
      if (this.azureOptions.finishTimeoutMs !== undefined) setup.finishTimeoutMs = this.azureOptions.finishTimeoutMs;
      this.session = createLiveSetup(setup);
      if (!this.session) return;
      this.finished = false;

      if (!registryPath) {
        log(
          `azure-testruns: falta ${REGISTRY_ENV} (¿falta el servicio azure-testruns en services?). Este worker crea y cierra sus propios runs.`,
        );
      }
      this.configuration = this.configurationFor(runner?.capabilities);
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

  override onTestEnd(test: TestStats): void {
    this.record(test);
  }

  override onHookEnd(hook: HookStats): void {
    try {
      const error = errorOf(hook);
      if (!hook || !error) return;
      const scenario = this.scenarios.get(hook.parent ?? '');
      scenario?.hookFailures.push({ title: hook.title, state: 'failed', error });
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

  private configurationFor(capabilities: unknown): string | undefined {
    const caps = (capabilities ?? {}) as Record<string, unknown>;
    const platform = caps.platformName ?? caps['appium:platformName'];
    if (typeof platform !== 'string' || !platform) return undefined;
    const map = this.azureOptions.configurations ?? DEFAULT_CONFIGURATIONS;
    const wanted = platform.toLowerCase();
    const entry = Object.entries(map).find(([key]) => key.toLowerCase() === wanted);
    return entry?.[1];
  }
}
