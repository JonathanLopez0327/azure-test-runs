import { copyFileSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { beforeEach, describe, expect, it } from 'vitest';
import { AzureError, type AzureClient } from '../src/azure/client.js';
import { publish, type PublishOptions } from '../src/publish.js';

function writeResult(dir: string, uuid: string, tags: string[], status = 'passed', shot?: string): void {
  const body = {
    uuid,
    name: `Escenario ${uuid}`,
    historyId: `h-${uuid}`,
    status,
    labels: tags.map((value) => ({ name: 'tag', value })),
    start: 1000,
    stop: 2000,
    ...(shot ? { attachments: [{ source: shot, type: 'image/png' }] } : {}),
  };
  writeFileSync(join(dir, `${uuid}-result.json`), JSON.stringify(body));
}

interface Call {
  method: string;
  path: string;
  body?: unknown;
  query?: Record<string, unknown>;
}

function fakeClient(opts: { missingCases?: number[]; failUpdate?: boolean; failAttachment?: boolean } = {}) {
  const calls: Call[] = [];
  const runs: { id: number; state: string; comment: string }[] = [];
  const runPoints = new Map<number, number[]>();
  let nextRun = 100;
  const client: AzureClient = {
    baseUrl: 'https://dev.azure.com/o/p',
    async requestWithHeaders() {
      throw new Error('no usado');
    },
    async request<T>(method: string, path: string, o: { body?: unknown; query?: Record<string, unknown> } = {}) {
      calls.push({ method, path, body: o.body, query: o.query });
      if (method === 'GET' && path === 'test/runs') return { value: runs } as T;
      if (method === 'GET' && path.includes('/TestPoint')) {
        const tc = Number(o.query?.testCaseId);
        if (opts.missingCases?.includes(tc)) return { value: [] } as T;
        return {
          value: [
            { id: tc * 10, configuration: { name: 'Android' } },
            { id: tc * 10 + 1, configuration: { name: 'iOS' } },
          ],
        } as T;
      }
      if (method === 'POST' && path === 'test/runs') {
        const body = o.body as { comment: string; pointIds: number[] };
        const id = nextRun++;
        runs.push({ id, state: 'InProgress', comment: body.comment });
        runPoints.set(id, body.pointIds);
        return { id } as T;
      }
      if (method === 'GET' && /^test\/Runs\/\d+\/results$/.test(path)) {
        const id = Number(path.split('/')[2]);
        return { value: runPoints.get(id)!.map((p, i) => ({ id: 500 + i, testPoint: { id: String(p) } })) } as T;
      }
      if (method === 'PATCH' && /results$/.test(path) && opts.failUpdate) throw new AzureError(500, 'boom');
      if (method === 'POST' && /attachments$/.test(path) && opts.failAttachment) throw new AzureError(500, 'adjunto');
      return {} as T;
    },
  };
  return { client, calls };
}

let dir: string;
const logs: string[] = [];

function options(client: AzureClient, over: Partial<PublishOptions> = {}): PublishOptions {
  return {
    dirs: [dir],
    force: false,
    dryRun: false,
    packageName: 'pkg',
    client,
    env: {},
    now: new Date(2026, 11, 4, 9, 5),
    log: (l) => logs.push(l),
    ...over,
  };
}

const completes = (calls: Call[]) => calls.filter((c) => c.method === 'PATCH' && /^test\/Runs\/\d+$/.test(c.path));
const creates = (calls: Call[]) => calls.filter((c) => c.method === 'POST' && c.path === 'test/runs');

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'publish-'));
  logs.length = 0;
  writeResult(dir, 'a', ['plan-1', 'suite-2', 'TC-3']);
  writeResult(dir, 'b', ['plan-1', 'suite-2', 'TC-4'], 'failed');
  writeResult(dir, 'c', ['plan-5', 'suite-6', 'TC-7']);
  writeResult(dir, 'd', ['ui']);
});

describe('publish', () => {
  it('crea un run por plan, los completa y resume las URLs', async () => {
    const { client, calls } = fakeClient();
    const s = await publish(options(client));
    expect(s.runs).toHaveLength(2);
    expect(s.runs.every((r) => r.url && r.published > 0)).toBe(true);
    expect(s.unlinked).toEqual(['Escenario d']);
    expect(creates(calls)).toHaveLength(2);
    expect(completes(calls).map((c) => (c.body as { state: string }).state)).toEqual(['Completed', 'Completed']);
    expect((creates(calls)[0]!.body as { name: string }).name).toBe('pkg · Plan 1 · 2026-12-04 09:05');
  });

  it('la segunda publicación se omite y con force se vuelve a crear', async () => {
    const { client, calls } = fakeClient();
    await publish(options(client));
    const s2 = await publish(options(client));
    expect(s2.runs.every((r) => r.skippedReason === 'already-published')).toBe(true);
    expect(creates(calls)).toHaveLength(2);
    await publish(options(client, { force: true }));
    expect(creates(calls)).toHaveLength(4);
  });

  it('un caso sin point va a linkErrors y el run se crea con los demás', async () => {
    const { client, calls } = fakeClient({ missingCases: [4] });
    const s = await publish(options(client));
    expect(s.linkErrors).toEqual(['TC-4 no está en la suite 2']);
    expect((creates(calls)[0]!.body as { pointIds: number[] }).pointIds).toEqual([30]);
    expect(s.runs[0]!.published).toBe(1);
  });

  it('un plan sin casos publicables no crea run', async () => {
    const { client, calls } = fakeClient({ missingCases: [7] });
    const s = await publish(options(client));
    expect(s.runs.find((r) => r.planId === 5)).toEqual({ planId: 5, published: 0 });
    expect(creates(calls)).toHaveLength(1);
  });

  it('si updateResults falla marca Aborted y rechaza', async () => {
    const { client, calls } = fakeClient({ failUpdate: true });
    await expect(publish(options(client))).rejects.toThrow(/500/);
    expect(completes(calls).map((c) => (c.body as { state: string }).state)).toEqual(['Aborted']);
  });

  it('usa la configuración pedida y la huella difiere entre configuraciones', async () => {
    const a = fakeClient();
    await publish(options(a.client, { configuration: 'Android' }));
    expect(a.calls.filter((c) => c.path.includes('/TestPoint')).length).toBeGreaterThan(0);
    const b = fakeClient();
    await publish(options(b.client, { configuration: 'iOS' }));
    expect(creates(a.calls)[0]!.body).toMatchObject({ pointIds: [30, 40] });
    expect(creates(b.calls)[0]!.body).toMatchObject({ pointIds: [31, 41] });
    const fp = (calls: Call[]) => (creates(calls)[0]!.body as { comment: string }).comment;
    expect(fp(a.calls)).not.toBe(fp(b.calls));
    expect(fp(a.calls)).toMatch(/^\[azure-testruns:[0-9a-f]{16}\]/);
  });

  it('dryRun no hace ningún POST ni PATCH', async () => {
    const { client, calls } = fakeClient();
    const s = await publish(options(client, { dryRun: true }));
    expect(calls.filter((c) => c.method === 'POST' || c.method === 'PATCH')).toHaveLength(0);
    expect(s.runs).toHaveLength(2);
    expect(logs.some((l) => l.includes('[dry-run]'))).toBe(true);
  });

  describe('capturas y variables de CI', () => {
    const png = new URL('./fixtures/allure-playwright/22222222-2222-4222-8222-222222222222-attachment.png', import.meta.url).pathname;
    const attachments = (calls: Call[]) => calls.filter((c) => c.method === 'POST' && /attachments$/.test(c.path));
    beforeEach(() => {
      dir = mkdtempSync(join(tmpdir(), 'publish-shot-'));
      copyFileSync(png, join(dir, 'f.png'));
      copyFileSync(png, join(dir, 'p.png'));
      writeResult(dir, 'f', ['plan-1', 'suite-2', 'TC-3'], 'failed', 'f.png');
      writeResult(dir, 'p', ['plan-1', 'suite-2', 'TC-4'], 'passed', 'p.png');
    });

    it('sube una sola captura: la del caso fallido', async () => {
      const { client, calls } = fakeClient();
      await publish(options(client));
      const posts = attachments(calls);
      expect(posts).toHaveLength(1);
      expect(posts[0]!.path).toMatch(/^test\/Runs\/\d+\/Results\/500\/attachments$/);
    });

    it('si falla la subida, marca Aborted y rechaza con el error original', async () => {
      const { client, calls } = fakeClient({ failAttachment: true });
      await expect(publish(options(client))).rejects.toThrow(/adjunto/);
      expect(completes(calls).map((c) => (c.body as { state: string }).state)).toEqual(['Aborted']);
    });

    it('incluye CI_PIPELINE_URL tras la huella y el buildId', async () => {
      const { client, calls } = fakeClient();
      await publish(options(client, { env: { CI_PIPELINE_URL: 'https://ci/pipe/1', BUILD_BUILDID: '77' } }));
      const body = creates(calls)[0]!.body as { comment: string; build: { id: number } };
      expect(body.comment).toMatch(/^\[azure-testruns:[0-9a-f]{16}\] https:\/\/ci\/pipe\/1$/);
      expect(body.build).toEqual({ id: 77 });
    });

    it('con force no consulta la huella', async () => {
      const { client, calls } = fakeClient();
      await publish(options(client, { force: true }));
      expect(calls.some((c) => c.method === 'GET' && c.path === 'test/runs')).toBe(false);
    });
  });

  it('con --configuration el error de vínculo nombra la configuración', async () => {
    const { client } = fakeClient({ missingCases: [4] });
    const s = await publish(options(client, { configuration: 'Android' }));
    expect(s.linkErrors).toEqual(['TC-4 no tiene punto con la configuración "Android" en la suite 2']);
  });

  it('trunca stackTrace, errorMessage y comment antes del PATCH y agrega los pasos fallidos', async () => {
    const d = mkdtempSync(join(tmpdir(), 'publish-long-'));
    writeFileSync(
      join(d, 'x-result.json'),
      JSON.stringify({
        uuid: 'x',
        name: 'Largo',
        historyId: 'hx',
        status: 'failed',
        labels: ['plan-1', 'suite-2', 'TC-3'].map((value) => ({ name: 'tag', value })),
        statusDetails: { message: 'm'.repeat(5000), trace: 't'.repeat(5000) },
        steps: [{ name: 'Paso roto', status: 'failed' }],
        start: 1,
        stop: 2,
      }),
    );
    const { client, calls } = fakeClient();
    await publish(options(client, { dirs: [d] }));
    const patch = calls.find((c) => c.method === 'PATCH' && /results$/.test(c.path))!;
    const [u] = patch.body as { stackTrace: string; errorMessage: string; comment: string }[];
    expect(u!.stackTrace).toHaveLength(1000);
    expect(u!.stackTrace.endsWith('…')).toBe(true);
    expect(u!.errorMessage).toHaveLength(4000);
    expect(u!.comment).toBe('Pasos fallidos: Paso roto');
  });
});
