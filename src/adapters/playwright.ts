import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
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

/** Nombre de archivo legible a partir del nombre del adjunto (el título del step, por ejemplo). */
function fileNameFor(index: number, name: string): string {
  const clean = name
    .replace(/[^\p{L}\p{N} ._-]/gu, '_')
    .replace(/\.png$/i, '')
    .trim()
    .slice(0, 80);
  return `${String(index + 1).padStart(2, '0')}-${clean || 'captura'}.png`;
}

/**
 * Todas las imágenes PNG que la prueba adjuntó, en orden: las de archivo (la captura de fallo de
 * Playwright) y las que vienen en memoria (las capturas por step), que se guardan dentro de `root`.
 */
function collectScreenshots(test: TestCase, result: TestResult, root: string): string[] {
  const out: string[] = [];
  const pngs = result.attachments.filter((a) => a.contentType === 'image/png' && (a.path || a.body));
  const dir = join(root, 'azure-testruns', `${test.id}-r${result.retry}`);
  pngs.forEach((a, i) => {
    try {
      let file = a.path;
      if (!file && a.body) {
        mkdirSync(dir, { recursive: true });
        file = join(dir, fileNameFor(i, a.name));
        writeFileSync(file, a.body);
      }
      const safe = file ? safeScreenshot(root, file) : undefined;
      if (safe) out.push(safe);
    } catch {
      // Una captura que no se puede guardar no impide subir las demás.
    }
  });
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

      const root = test.parent?.project()?.outputDir ?? this.config?.projects[0]?.outputDir ?? this.config?.rootDir;
      const screenshots = root ? collectScreenshots(test, result, root) : [];
      if (screenshots.length) event.screenshots = screenshots;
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
