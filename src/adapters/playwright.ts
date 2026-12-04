import type { FullConfig, FullResult, Reporter, Suite, TestCase, TestResult, TestStep } from '@playwright/test/reporter';
import { safeScreenshot } from '../core/screenshot.js';
import { readPackageName } from '../live/package-name.js';
import type { LiveSession, LiveTestEvent } from '../live/session.js';
import { createLiveSetup } from '../live/setup.js';
import { printSummary } from '../live/summary.js';

export interface AzureTestRunsReporterOptions {
  configuration?: string;
  finishTimeoutMs?: number;
  /** Internos, solo para pruebas. */
  _fetchImpl?: typeof fetch;
  _env?: NodeJS.ProcessEnv;
  _cwd?: string;
}

/** Playwright colorea los mensajes de `expect` con códigos ANSI; en Azure se verían como basura. */
function stripAnsi(text: string): string {
  return text.replace(/\u001b\[[0-9;]*m/g, '');
}

/** Títulos de los `test.step` que fallaron, recorriendo el árbol completo. */
function failedSteps(steps: readonly TestStep[] | undefined, out: string[] = []): string[] {
  for (const step of steps ?? []) {
    if (step.category === 'test.step' && step.error) out.push(step.title);
    failedSteps(step.steps, out);
  }
  return out;
}

/** Reporter de Playwright: publica cada resultado en Azure DevOps Test Plans mientras corre la suite. */
export default class AzureTestRunsReporter implements Reporter {
  private session: LiveSession | null = null;
  private config?: FullConfig;
  private readonly options: AzureTestRunsReporterOptions;

  constructor(options: AzureTestRunsReporterOptions = {}) {
    this.options = options ?? {};
  }

  printsToStdio(): boolean {
    return false;
  }

  onBegin(config: FullConfig, _suite: Suite): void {
    try {
      this.config = config;
      const cwd = this.options._cwd ?? process.cwd();
      const setup: Parameters<typeof createLiveSetup>[0] = {
        cwd,
        env: this.options._env ?? process.env,
        packageName: readPackageName(cwd),
        log: (line) => console.log(line),
      };
      if (this.options._fetchImpl) setup.fetchImpl = this.options._fetchImpl;
      if (this.options.finishTimeoutMs !== undefined) setup.finishTimeoutMs = this.options.finishTimeoutMs;
      this.session = createLiveSetup(setup);
    } catch {
      this.session = null;
    }
  }

  onTestEnd(test: TestCase, result: TestResult): void {
    try {
      if (!this.session) return;
      const willRetry = (result.status === 'failed' || result.status === 'timedOut') && result.retry < test.retries;
      if (willRetry) return;

      const start = result.startTime.getTime();
      const event: LiveTestEvent = {
        title: test.title,
        tags: [...(test.tags ?? [])],
        status: result.status,
        start,
        stop: start + result.duration,
        failedSteps: failedSteps(result.steps),
      };
      if (result.error?.message) event.errorMessage = stripAnsi(result.error.message);
      if (result.error?.stack) event.stackTrace = stripAnsi(result.error.stack);
      if (this.options.configuration !== undefined) event.configuration = this.options.configuration;

      const shot = result.attachments.find((a) => a.contentType === 'image/png' && a.path);
      if (shot?.path) {
        const root = test.parent?.project()?.outputDir ?? this.config?.projects[0]?.outputDir ?? this.config?.rootDir;
        const safe = root ? safeScreenshot(root, shot.path) : undefined;
        if (safe) event.screenshot = safe;
      }
      this.session.onTestEnd(event);
    } catch {
      // Nada del reporter debe llegar a Playwright.
    }
  }

  async onEnd(_result?: FullResult): Promise<void> {
    try {
      if (!this.session) return;
      printSummary(await this.session.finish());
    } catch {
      // idem
    }
  }
}
