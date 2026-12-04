import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { cpSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { syncCases } from '../src/sync-cases.js';
import type { AzureClient, RequestOptions } from '../src/azure/client.js';

const fixtures = fileURLToPath(new URL('./fixtures/features', import.meta.url));

interface Call {
  method: string;
  path: string;
  opts?: RequestOptions;
}

function fakeClient(opts: { existing?: { id: number; name: string }[]; failOnCreate?: number; failOnSuite?: boolean } = {}) {
  const calls: Call[] = [];
  let nextId = 100;
  let creates = 0;
  const client: AzureClient = {
    baseUrl: 'https://fake',
    async request<T>(method: string, path: string, o?: RequestOptions): Promise<T> {
      calls.push({ method, path, ...(o ? { opts: o } : {}) });
      if (opts.failOnSuite && method === 'POST' && path.includes('Suites/')) throw new Error('suite caída');
      if (method === 'POST' && path.startsWith('wit/workitems')) {
        creates++;
        if (opts.failOnCreate === creates) throw new Error('boom');
        return { id: nextId++ } as T;
      }
      return undefined as T;
    },
    async requestWithHeaders<T>(method: string, path: string, o?: RequestOptions) {
      calls.push({ method, path, ...(o ? { opts: o } : {}) });
      const value = (opts.existing ?? []).map((e) => ({ workItem: e }));
      return { body: { value } as T, headers: new Headers() };
    },
  };
  return { client, calls };
}

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'sync-cases-'));
  cpSync(fixtures, dir, { recursive: true });
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

const config = { organization: 'org', project: 'proj' };
const read = (name: string) => readFileSync(join(dir, name), 'utf8');

describe('syncCases', () => {
  it('sin apply informa wouldCreate y no cambia archivos ni hace POST', async () => {
    const before = read('basic.feature');
    const { client, calls } = fakeClient();
    const logs: string[] = [];
    const summary = await syncCases({ dir, apply: false, config, client, log: (l) => logs.push(l) });
    expect(summary.wouldCreate.map((w) => w.name)).toEqual(['Sin tags', 'Esquema']);
    expect(summary.wouldCreate[0]).toMatchObject({ planId: 1, suiteId: 2 });
    expect(read('basic.feature')).toBe(before);
    expect(calls.filter((c) => c.method === 'POST')).toHaveLength(0);
    expect(logs.length).toBeGreaterThan(0);
  });

  it('con apply crea los casos y escribe @TC en la línea correcta aunque sean del mismo archivo', async () => {
    const { client, calls } = fakeClient();
    const summary = await syncCases({ dir, apply: true, config, client, log: () => {} });
    expect(summary.created.map((c) => c.testCaseId)).toEqual([100, 101]);
    const text = read('basic.feature');
    expect(text).toContain('  @TC-100\n  Scenario: Sin tags');
    expect(text).toContain('  @TC-101\n  Scenario Outline: Esquema');
    expect(text).toContain('  @TC-5\n  Scenario: Con tag');
    const creates = calls.filter((c) => c.path.startsWith('wit/workitems'));
    const outline = creates[1]!.opts!.body as { path: string; value: string }[];
    const val = (ref: string) => outline.find((f) => f.path === `/fields/${ref}`)?.value;
    expect(val('Microsoft.VSTS.TCM.AutomatedTestName')).toBe('basic.feature::Esquema');
    expect(val('Microsoft.VSTS.TCM.AutomatedTestType')).toBe('Playwright');
    expect(val('Microsoft.VSTS.TCM.LocalDataSource')).toBe(
      '<NewDataSet><Table1><user>a</user></Table1><Table1><user>b</user></Table1></NewDataSet>',
    );
    expect(val('System.Tags')).toBe('');
    expect(calls.filter((c) => c.method === 'POST' && c.path.includes('Suites/2/TestCase'))).toHaveLength(2);
  });

  it('reutiliza un caso con el mismo título sin crear ni agregar a la suite', async () => {
    const { client, calls } = fakeClient({ existing: [{ id: 77, name: 'Sin tags' }] });
    const summary = await syncCases({ dir, apply: true, config, client, log: () => {} });
    expect(summary.reused).toMatchObject([{ name: 'Sin tags', testCaseId: 77 }]);
    expect(summary.created.map((c) => c.name)).toEqual(['Esquema']);
    expect(read('basic.feature')).toContain('  @TC-77\n  Scenario: Sin tags');
    expect(calls.filter((c) => c.path.startsWith('wit/workitems'))).toHaveLength(1);
    expect(calls.filter((c) => c.method === 'POST' && c.path.includes('Suites/2/TestCase'))).toHaveLength(1);
  });

  it('omite escenarios ya etiquetados o sin plan/suite', async () => {
    const { client } = fakeClient();
    const summary = await syncCases({ dir, apply: false, config, client, log: () => {} });
    expect(summary.skipped).toContainEqual(expect.objectContaining({ name: 'Con tag', reason: 'already-tagged' }));
    expect(summary.skipped).toContainEqual(expect.objectContaining({ name: 'En regla', reason: 'no-plan-or-suite' }));
  });

  it('si createTestCase falla en el segundo, el primero ya quedó escrito y rechaza', async () => {
    const { client } = fakeClient({ failOnCreate: 2 });
    await expect(syncCases({ dir, apply: true, config, client, log: () => {} })).rejects.toThrow('boom');
    expect(read('basic.feature')).toContain('  @TC-100\n  Scenario: Sin tags');
    expect(read('basic.feature')).not.toContain('@TC-101');
  });

  it('usa areaPath, automatedTestType y tags propios sin los de vínculo', async () => {
    const { writeFileSync } = await import('node:fs');
    writeFileSync(join(dir, 'x.feature'), '@plan-9 @suite-8\nFeature: X\n\n  @smoke @suite-7\n  Scenario: A & B\n    When algo\n');
    const { client, calls } = fakeClient();
    await syncCases({ dir: join(dir), apply: true, config: { ...config, areaPath: 'P\\A', automatedTestType: 'WebdriverIO' }, client, log: () => {} });
    const c = calls.find((x) => x.path.startsWith('wit/workitems') && JSON.stringify(x.opts).includes('A & B'))!;
    const body = c.opts!.body as { path: string; value: string }[];
    expect(body.find((f) => f.path === '/fields/System.Tags')?.value).toBe('smoke');
    expect(body.find((f) => f.path === '/fields/System.AreaPath')?.value).toBe('P\\A');
    expect(body.find((f) => f.path.endsWith('AutomatedTestType'))?.value).toBe('WebdriverIO');
    expect(calls.some((x) => x.path.includes('Suites/7/TestCase'))).toBe(true);
    expect(read('x.feature')).toContain('@smoke @suite-7 @TC-');
  });

  it('si falla agregar a la suite, registra el TC huérfano y relanza', async () => {
    const { client } = fakeClient({ failOnSuite: true });
    const logs: string[] = [];
    await expect(syncCases({ dir, apply: true, config, client, log: (l) => logs.push(l) })).rejects.toThrow('suite caída');
    expect(logs).toContain('TC-100 creado pero no agregado a la suite 2');
  });
});
