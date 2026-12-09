import { mkdtempSync, readdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import type { FullConfig, FullResult, Suite, TestCase, TestResult } from '@playwright/test/reporter';
import AzureTestRunsReporter from '../../src/adapters/playwright.js';

const PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(16)]);
const validConfig = JSON.stringify({ organization: 'org', project: 'proj' });

function suiteDir(config: string | null = validConfig): string {
  const d = mkdtempSync(join(tmpdir(), 'pw-reporter-'));
  if (config !== null) writeFileSync(join(d, 'azure-testruns.config.json'), config);
  writeFileSync(join(d, 'package.json'), JSON.stringify({ name: 'mi-suite' }));
  return d;
}

interface Call {
  method: string;
  url: string;
  body?: unknown;
}

function fakeFetch() {
  const calls: Call[] = [];
  let nextResult = 500;
  const impl = async (url: string, init: { method: string; body?: string }) => {
    const body = init.body ? JSON.parse(init.body) : undefined;
    calls.push({ method: init.method, url, body });
    let payload: unknown = {};
    if (init.method === 'POST' && url.includes('/test/runs?')) payload = { id: 77 };
    else if (url.includes('/wit/workitems?'))
      payload = { value: (new URL(url).searchParams.get('ids') ?? '').split(',').map((id) => ({ id: Number(id), rev: 1 })) };
    else if (url.includes('/TestPoint')) payload = { value: [{ id: 9, configuration: { name: 'x' } }] };
    else if (init.method === 'POST' && /results\?/.test(url)) payload = { value: (body as unknown[]).map(() => ({ id: nextResult++ })) };
    return new Response(JSON.stringify(payload), { status: 200 });
  };
  return { calls, impl: impl as unknown as typeof fetch };
}

function config(rootDir: string, outputDir: string): FullConfig {
  return { rootDir, projects: [{ outputDir }] } as unknown as FullConfig;
}

function test_(tags: string[], retries = 0, outputDir = '/nope'): TestCase {
  return {
    id: 'test-1',
    title: 'Escenario',
    tags,
    retries,
    parent: { project: () => ({ outputDir }) },
  } as unknown as TestCase;
}

function result(over: Partial<TestResult> = {}): TestResult {
  return {
    status: 'passed',
    retry: 0,
    startTime: new Date(1000),
    duration: 500,
    attachments: [],
    steps: [],
    ...over,
  } as unknown as TestResult;
}

const tags = ['@ui', '@plan-1', '@suite-2', '@TC-3'];
const end = { status: 'passed' } as FullResult;

function make(cwd: string, env: NodeJS.ProcessEnv, f = fakeFetch()) {
  const logs: string[] = [];
  const spy = vi.spyOn(console, 'log').mockImplementation((...a: unknown[]) => void logs.push(a.join(' ')));
  const reporter = new AzureTestRunsReporter({ _cwd: cwd, _env: env, _fetchImpl: f.impl });
  return { reporter, f, logs, restore: () => spy.mockRestore() };
}

describe('reporter de Playwright', () => {
  it('printsToStdio es false', () => {
    expect(new AzureTestRunsReporter().printsToStdio()).toBe(false);
  });

  it('sin AZURE_TESTRUNS no hay red ni archivos', async () => {
    const cwd = suiteDir();
    const { reporter, f, logs, restore } = make(cwd, { AZURE_DEVOPS_PAT: 'x' });
    reporter.onBegin(config(cwd, cwd), {} as Suite);
    reporter.onTestEnd(test_(tags), result());
    await reporter.onEnd(end);
    restore();
    expect(f.calls).toEqual([]);
    expect(logs).toEqual([]);
    expect(readdirSync(cwd).sort()).toEqual(['azure-testruns.config.json', 'package.json']);
  });

  it('ignora el intento fallido que tendrá reintento y envía el aprobado', async () => {
    const cwd = suiteDir();
    const { reporter, f, restore } = make(cwd, { AZURE_TESTRUNS: 'on', AZURE_DEVOPS_PAT: 'x' });
    reporter.onBegin(config(cwd, cwd), {} as Suite);
    const t = test_(tags, 1);
    reporter.onTestEnd(t, result({ status: 'failed', retry: 0 }));
    await new Promise((r) => setTimeout(r, 20));
    expect(f.calls).toEqual([]);
    reporter.onTestEnd(t, result({ status: 'passed', retry: 1 }));
    await reporter.onEnd(end);
    restore();
    const adds = f.calls.filter((c) => c.method === 'POST' && /results\?/.test(c.url));
    expect(adds).toHaveLength(1);
    expect((adds[0]!.body as { outcome: string }[])[0]!.outcome).toBe('Passed');
  });

  it('el último intento fallido sí se envía como Failed', async () => {
    const cwd = suiteDir();
    const { reporter, f, restore } = make(cwd, { AZURE_TESTRUNS: 'on', AZURE_DEVOPS_PAT: 'x' });
    reporter.onBegin(config(cwd, cwd), {} as Suite);
    reporter.onTestEnd(
      test_(tags, 1),
      result({
        status: 'failed',
        retry: 1,
        error: { message: 'boom', stack: 'stack' },
        steps: [
          { category: 'test.step', title: 'Paso uno', error: { message: 'x' }, steps: [] },
          { category: 'pw:api', title: 'click', error: { message: 'x' }, steps: [] },
        ] as unknown as TestResult['steps'],
      }),
    );
    await reporter.onEnd(end);
    restore();
    const add = f.calls.find((c) => c.method === 'POST' && /results\?/.test(c.url))!;
    const r = (add.body as { outcome: string; errorMessage: string; comment: string }[])[0]!;
    expect(r.outcome).toBe('Failed');
    expect(r.errorMessage).toBe('boom');
    expect(r.comment).toContain('Paso uno');
    expect(r.comment).not.toContain('click');
  });

  it('quita los códigos ANSI de color del mensaje y la traza de Playwright', async () => {
    const cwd = suiteDir();
    const { reporter, f, restore } = make(cwd, { AZURE_TESTRUNS: 'on', AZURE_DEVOPS_PAT: 'x' });
    reporter.onBegin(config(cwd, cwd), {} as Suite);
    reporter.onTestEnd(
      test_(tags),
      result({
        status: 'failed',
        error: {
          message: '\u001b[2mexpect(\u001b[22m\u001b[31mreceived\u001b[39m\u001b[2m).toBe(\u001b[22m\u001b[32mexpected\u001b[39m\u001b[2m)\u001b[22m',
          stack: 'Error: \u001b[31mfallo\u001b[39m\n    at x.ts:1:1',
        },
      }),
    );
    await reporter.onEnd(end);
    restore();
    const add = f.calls.find((c) => c.method === 'POST' && /results\?/.test(c.url))!;
    const r = (add.body as { errorMessage: string; stackTrace: string }[])[0]!;
    expect(r.errorMessage).toBe('expect(received).toBe(expected)');
    expect(r.stackTrace).toBe('Error: fallo\n    at x.ts:1:1');
  });

  it('prueba de API sin tags queda en "sin vínculo" y se imprime', async () => {
    const cwd = suiteDir();
    const { reporter, f, logs, restore } = make(cwd, { AZURE_TESTRUNS: 'on', AZURE_DEVOPS_PAT: 'x' });
    reporter.onBegin(config(cwd, cwd), {} as Suite);
    reporter.onTestEnd(test_(['@api']), result());
    reporter.onTestEnd(test_(tags), result());
    await reporter.onEnd(end);
    restore();
    expect(f.calls.filter((c) => c.method === 'POST' && /results\?/.test(c.url))).toHaveLength(1);
    const text = logs.join('\n');
    expect(text).toContain('Escenario');
    expect(text).toContain('runId=77');
    expect(text.toLowerCase()).toContain('sin vínculo');
  });

  it('config inexistente con on avisa y no lanza; guarda pendientes', async () => {
    const cwd = suiteDir(null);
    const { reporter, f, logs, restore } = make(cwd, { AZURE_TESTRUNS: 'on', AZURE_DEVOPS_PAT: 'x' });
    expect(() => reporter.onBegin(config(cwd, cwd), {} as Suite)).not.toThrow();
    expect(() => reporter.onTestEnd(test_(tags), result())).not.toThrow();
    await expect(reporter.onEnd(end)).resolves.toBeUndefined();
    restore();
    expect(f.calls).toEqual([]);
    expect(logs.join('\n')).toContain('publish-pending');
    expect(readdirSync(join(cwd, 'azure-testruns-pending')).length).toBe(1);
  });

  it('el reporter no lanza aunque lleguen objetos malformados', async () => {
    const cwd = suiteDir();
    const { reporter, restore } = make(cwd, { AZURE_TESTRUNS: 'on', AZURE_DEVOPS_PAT: 'x' });
    expect(() => reporter.onBegin(undefined as unknown as FullConfig, {} as Suite)).not.toThrow();
    expect(() => reporter.onTestEnd(undefined as unknown as TestCase, undefined as unknown as TestResult)).not.toThrow();
    await expect(reporter.onEnd(end)).resolves.toBeUndefined();
    restore();
  });

  it('sube todas las capturas PNG, también las que vienen en memoria, con el nombre del step', async () => {
    const cwd = suiteDir();
    const out = join(cwd, 'test-results');
    const { mkdirSync } = await import('node:fs');
    mkdirSync(out);
    writeFileSync(join(out, 'test-failed-1.png'), PNG);
    const { reporter, f, restore } = make(cwd, { AZURE_TESTRUNS: 'on', AZURE_DEVOPS_PAT: 'x' });
    reporter.onBegin(config(cwd, out), {} as Suite);
    reporter.onTestEnd(
      test_(tags, 0, out),
      result({
        status: 'passed',
        attachments: [
          { name: 'Given que estoy en la pantalla de ingreso', contentType: 'image/png', body: PNG },
          { name: 'notas', contentType: 'text/plain', body: Buffer.from('x') },
          { name: 'Then veo el menú / principal', contentType: 'image/png', body: PNG },
          { name: 'screenshot', contentType: 'image/png', path: join(out, 'test-failed-1.png') },
        ],
      }),
    );
    await reporter.onEnd(end);
    restore();
    const names = f.calls
      .filter((c) => c.url.includes('/attachments'))
      .map((c) => (c.body as { fileName: string }).fileName);
    expect(names).toEqual(['01-Given que estoy en la pantalla de ingreso.png', '02-Then veo el menú _ principal.png', 'test-failed-1.png']);
  });

  it('sube la captura PNG dentro de outputDir y no la de fuera', async () => {
    const cwd = suiteDir();
    const out = join(cwd, 'test-results');
    const outside = mkdtempSync(join(tmpdir(), 'pw-outside-'));
    const { mkdirSync } = await import('node:fs');
    mkdirSync(out);
    writeFileSync(join(out, 'in.png'), PNG);
    writeFileSync(join(outside, 'out.png'), PNG);

    const run = async (path: string) => {
      const { reporter, f, restore } = make(cwd, { AZURE_TESTRUNS: 'on', AZURE_DEVOPS_PAT: 'x' });
      reporter.onBegin(config(cwd, out), {} as Suite);
      reporter.onTestEnd(
        test_(tags, 0, out),
        result({ status: 'failed', attachments: [{ name: 'screenshot', contentType: 'image/png', path }] }),
      );
      await reporter.onEnd(end);
      restore();
      return f.calls.filter((c) => c.url.includes('/attachments'));
    };
    expect((await run(join(out, 'in.png'))).length).toBe(1);
    expect(await run(join(outside, 'out.png'))).toHaveLength(0);
  });
});
