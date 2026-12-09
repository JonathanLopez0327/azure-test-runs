import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { AzureError, type AzureClient } from '../src/azure/client.js';
import { readPendingFiles, writePending, type PendingFile, type PendingResult } from '../src/live/pending.js';
import { publishPending } from '../src/publish-pending.js';

interface Call {
  method: string;
  path: string;
  body?: unknown;
  query?: Record<string, unknown>;
}

function fakeClient(
  override?: (call: Call, index: number) => Error | undefined,
  existing: { id: number; testPoint: { id: string } }[] = [],
  runsList: { id: number; state?: string; comment?: string }[] = [],
) {
  const calls: Call[] = [];
  let nextRun = 500;
  let nextResult = 9000;
  const client: AzureClient = {
    baseUrl: 'https://dev.azure.com/o/p',
    async requestWithHeaders() {
      throw new Error('no usado');
    },
    async request<T>(method: string, path: string, o: { body?: unknown; query?: Record<string, unknown> } = {}) {
      const call: Call = { method, path, body: o.body, query: o.query };
      const index = calls.length;
      calls.push(call);
      const err = override?.(call, index);
      if (err) throw err;
      if (method === 'POST' && path === 'test/runs') return { id: nextRun++ } as T;
      if (method === 'GET' && path === 'test/runs') return { value: runsList } as T;
      if (method === 'GET' && path === 'wit/workitems') {
        return { value: String(o.query?.ids).split(',').map((id) => ({ id: Number(id), rev: 1 })) } as T;
      }
      if (method === 'GET' && path.includes('/TestPoint')) return { value: [{ id: Number(o.query?.testCaseId) * 10 }] } as T;
      if (method === 'GET' && /^test\/Runs\/\d+\/results$/.test(path)) return { value: existing } as T;
      if (method === 'POST' && /^test\/Runs\/\d+\/results$/.test(path)) {
        return { value: (o.body as unknown[]).map(() => ({ id: nextResult++ })) } as T;
      }
      return {} as T;
    },
  };
  return { client, calls };
}

const result = (tc: number, extra: Partial<PendingResult> = {}): PendingResult => ({
  planId: 1,
  suiteId: 11,
  testCaseId: tc,
  testCaseTitle: `Caso ${tc}`,
  outcome: 'Passed',
  startedDate: '2026-12-04T10:00:00.000Z',
  completedDate: '2026-12-04T10:00:02.000Z',
  durationInMs: 2000,
  ...extra,
});

const file = (results: PendingResult[], runId?: number): PendingFile => ({
  version: 1,
  createdAt: '2026-12-04T10:20:30.000Z',
  packageName: 'mi-suite',
  runComment: '[azure-testruns:live-x]',
  runs: [runId === undefined ? { planId: 1, name: 'mi run' } : { planId: 1, runId, name: 'mi run' }],
  results,
});

let dir: string;
let lines: string[];
const log = (l: string): void => void lines.push(l);
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'pp-'));
  lines = [];
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

const isAdd = (c: Call): boolean => c.method === 'POST' && /^test\/Runs\/\d+\/results$/.test(c.path);
const isComplete = (c: Call): boolean => c.method === 'PATCH' && /^test\/Runs\/\d+$/.test(c.path);

describe('publishPending', () => {
  it('archivo con 2 resultados sin runId: crea el run, sube 2, lo cierra y borra el archivo', async () => {
    const path = writePending(dir, file([result(101), result(102)]));
    const { client, calls } = fakeClient();
    const out = await publishPending({ dir, root: dir, client, log });
    expect(out).toEqual({ files: 1, uploaded: 2, remaining: 0, unclosedRuns: 0, deleted: [path] });
    expect(existsSync(path)).toBe(false);
    const created = calls.find((c) => c.method === 'POST' && c.path === 'test/runs');
    expect(created?.body).toMatchObject({ name: 'mi run', comment: '[azure-testruns:live-x]' });
    expect(created?.body).not.toHaveProperty('pointIds');
    expect(calls.filter(isAdd)).toHaveLength(2);
    expect(calls.filter(isComplete)).toEqual([expect.objectContaining({ path: 'test/Runs/500', body: { state: 'Completed' } })]);
  });

  it('con runId no crea otro run; con resultId actualiza en vez de agregar', async () => {
    writePending(dir, file([result(101, { resultId: 77 })], 123));
    const { client, calls } = fakeClient();
    const out = await publishPending({ dir, root: dir, client, log });
    expect(out.remaining).toBe(0);
    expect(calls.some((c) => c.method === 'POST' && c.path === 'test/runs')).toBe(false);
    expect(calls.filter(isAdd)).toHaveLength(0);
    expect(calls.find((c) => c.method === 'PATCH' && c.path === 'test/Runs/123/results')?.body).toEqual([
      expect.objectContaining({ id: 77, outcome: 'Passed' }),
    ]);
  });

  it('el segundo addResults falla: reescribe el archivo con 1 resultado y el runId, sin cerrar el run', async () => {
    const path = writePending(dir, file([result(101), result(102)]));
    let adds = 0;
    const { client, calls } = fakeClient((c) => (isAdd(c) && ++adds === 2 ? new AzureError(503, '503') : undefined));
    const out = await publishPending({ dir, root: dir, client, log });
    expect(out).toMatchObject({ files: 1, uploaded: 1, remaining: 1, deleted: [] });
    const [kept] = readPendingFiles(dir, () => undefined);
    expect(kept!.path).toBe(path);
    expect(kept!.file.results.map((r) => r.testCaseId)).toEqual([102]);
    expect(kept!.file.runs).toEqual([{ planId: 1, runId: 500, name: 'mi run' }]);
    expect(calls.some(isComplete)).toBe(false);
  });

  it('addInFlight con runId: si el resultado ya existe para el point, actualiza sin duplicar', async () => {
    writePending(dir, file([result(101, { addInFlight: true })], 123));
    const { client, calls } = fakeClient(undefined, [{ id: 31, testPoint: { id: '1010' } }]);
    const out = await publishPending({ dir, root: dir, client, log });
    expect(out).toMatchObject({ uploaded: 1, remaining: 0 });
    expect(calls.filter(isAdd)).toHaveLength(0);
    expect(calls.find((c) => c.method === 'PATCH' && c.path === 'test/Runs/123/results')?.body).toEqual([
      expect.objectContaining({ id: 31 }),
    ]);
  });

  it('addInFlight sin resultado previo en el run: agrega', async () => {
    writePending(dir, file([result(101, { addInFlight: true })], 123));
    const { client, calls } = fakeClient(undefined, []);
    await publishPending({ dir, root: dir, client, log });
    expect(calls.filter(isAdd)).toHaveLength(1);
  });

  it('401: se detiene, deja los archivos restantes intactos y avisa una sola vez', async () => {
    const first = writePending(dir, { ...file([result(101)]), createdAt: '2026-12-04T10:00:00.000Z' });
    const second = writePending(dir, { ...file([result(102)]), createdAt: '2026-12-04T11:00:00.000Z' });
    const before = readPendingFiles(dir, () => undefined).find((f) => f.path === second)!.file;
    const { client, calls } = fakeClient((c) => (c.method === 'POST' && c.path === 'test/runs' ? new AzureError(401, 'no') : undefined));
    const out = await publishPending({ dir, root: dir, client, log });
    expect(out.uploaded).toBe(0);
    expect(out.remaining).toBe(2);
    expect(out.deleted).toEqual([]);
    // La búsqueda del run por huella y la creación que responde 401; después, nada más.
    expect(calls.map((c) => `${c.method} ${c.path}`)).toEqual(['GET test/runs', 'POST test/runs']);
    expect(lines.filter((l) => l.includes('rechazó el PAT'))).toHaveLength(1);
    expect(existsSync(first)).toBe(true);
    expect(readPendingFiles(dir, () => undefined).find((f) => f.path === second)!.file).toEqual(before);
  });

  it('la captura se sube si existe y es PNG; si falta, el resultado sube sin ella', async () => {
    const png = join(dir, 'shot.png');
    writeFileSync(png, Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.from('x')]));
    const sub = join(dir, 'pend');
    writePending(
      sub,
      file([
        result(101, { outcome: 'Failed', screenshot: png }),
        result(102, { outcome: 'Failed', screenshot: join(dir, 'no-existe.png') }),
      ]),
    );
    const { client, calls } = fakeClient();
    const out = await publishPending({ dir: sub, root: dir, client, log });
    expect(out).toMatchObject({ uploaded: 2, remaining: 0 });
    expect(calls.filter((c) => c.path.includes('/attachments'))).toHaveLength(1);
  });

  it('sube todas las capturas de screenshots, también de un resultado Passed', async () => {
    const png = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.from('x')]);
    writeFileSync(join(dir, '01-a.png'), png);
    writeFileSync(join(dir, '02-b.png'), png);
    const sub = join(dir, 'pend');
    writePending(sub, file([result(101, { outcome: 'Passed', screenshots: [join(dir, '01-a.png'), join(dir, '02-b.png')] })]));
    const { client, calls } = fakeClient();
    const out = await publishPending({ dir: sub, root: dir, client, log });
    expect(out).toMatchObject({ uploaded: 1, remaining: 0 });
    expect(calls.filter((c) => c.path.includes('/attachments')).map((c) => (c.body as { fileName: string }).fileName)).toEqual([
      '01-a.png',
      '02-b.png',
    ]);
  });

  it('carpeta vacía o inexistente: nada que hacer', async () => {
    const { client, calls } = fakeClient();
    expect(await publishPending({ dir: join(dir, 'no'), root: dir, client, log })).toEqual({
      files: 0,
      uploaded: 0,
      remaining: 0,
      unclosedRuns: 0,
      deleted: [],
    });
    expect(calls).toHaveLength(0);
  });

  it('captura fuera de la raíz: no se sube y el resultado sí', async () => {
    const outside = mkdtempSync(join(tmpdir(), 'pp-out-'));
    try {
      const png = join(outside, 'ajena.png');
      writeFileSync(png, Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.from('x')]));
      const root = join(dir, 'raiz');
      const sub = join(root, 'pend');
      writePending(sub, file([result(101, { outcome: 'Failed', screenshot: png })]));
      const { client, calls } = fakeClient();
      const out = await publishPending({ dir: sub, root, client, log });
      expect(out).toMatchObject({ uploaded: 1, remaining: 0 });
      expect(calls.filter((c) => c.path.includes('/attachments'))).toHaveLength(0);
    } finally {
      rmSync(outside, { recursive: true, force: true });
    }
  });

  it('resultado sin point: va a unlinkable, no cuenta como pendiente y el resto sube y cierra el run', async () => {
    const path = writePending(dir, file([result(999), result(102)]));
    const { client, calls } = fakeClient();
    const base = client.request.bind(client);
    client.request = (async (method: string, p: string, o?: { query?: Record<string, unknown> }) =>
      method === 'GET' && p.includes('/TestPoint') && o?.query?.testCaseId === 999 ? { value: [] } : base(method, p, o as never)) as AzureClient['request'];
    const out = await publishPending({ dir, root: dir, client, log });
    expect(out).toMatchObject({ uploaded: 1, remaining: 0, unclosedRuns: 0, deleted: [] });
    expect(calls.some(isComplete)).toBe(true);
    expect(lines.join('\n')).toContain(`TC-999 no tiene punto en la suite 11; no se puede subir. Quedó en ${path} (unlinkable).`);
    const [kept] = readPendingFiles(dir, () => undefined);
    expect(kept!.file.results).toEqual([]);
    expect(kept!.file.runs).toEqual([]);
    expect(kept!.file.unlinkable?.map((r) => r.testCaseId)).toEqual([999]);
  });

  it('dos archivos de la misma corrida sin runId: un solo run, cerrado una vez al final', async () => {
    const a = writePending(dir, { ...file([result(101)]), createdAt: '2026-12-04T10:00:00.000Z' });
    const b = writePending(dir, { ...file([result(102)]), createdAt: '2026-12-04T10:00:01.000Z' });
    const { client, calls } = fakeClient();
    const out = await publishPending({ dir, root: dir, client, log });
    expect(calls.filter((c) => c.method === 'POST' && c.path === 'test/runs')).toHaveLength(1);
    expect(calls.filter(isAdd).map((c) => c.path)).toEqual(['test/Runs/500/results', 'test/Runs/500/results']);
    expect(calls.filter(isComplete)).toEqual([expect.objectContaining({ path: 'test/Runs/500' })]);
    expect(out).toEqual({ files: 2, uploaded: 2, remaining: 0, unclosedRuns: 0, deleted: [a, b] });
  });

  it('dos archivos con el mismo runId: completeRun una sola vez, después de subir los dos', async () => {
    writePending(dir, { ...file([result(101)], 123), createdAt: '2026-12-04T10:00:00.000Z' });
    writePending(dir, { ...file([result(102)], 123), createdAt: '2026-12-04T10:00:01.000Z' });
    const { client, calls } = fakeClient();
    await publishPending({ dir, root: dir, client, log });
    const completes = calls.map((c, i) => ({ c, i })).filter(({ c }) => isComplete(c));
    expect(completes).toHaveLength(1);
    const lastAdd = calls.map((c, i) => ({ c, i })).filter(({ c }) => isAdd(c)).at(-1)!.i;
    expect(calls.filter(isAdd)).toHaveLength(2);
    expect(completes[0]!.i).toBeGreaterThan(lastAdd);
  });

  it('un archivo de la corrida queda con pendientes: el run compartido no se cierra', async () => {
    writePending(dir, { ...file([result(101)], 123), createdAt: '2026-12-04T10:00:00.000Z' });
    const second = writePending(dir, { ...file([result(102)], 123), createdAt: '2026-12-04T10:00:01.000Z' });
    let adds = 0;
    const { client, calls } = fakeClient((c) => (isAdd(c) && ++adds === 2 ? new AzureError(503, '503') : undefined));
    const out = await publishPending({ dir, root: dir, client, log });
    expect(calls.some(isComplete)).toBe(false);
    expect(out).toMatchObject({ uploaded: 1, remaining: 1 });
    const files = readPendingFiles(dir, () => undefined);
    expect(files.find((f) => f.path === second)!.file.results.map((r) => r.testCaseId)).toEqual([102]);
    // El primer archivo conserva el run abierto para cerrarlo en la próxima publicación.
    expect(files.find((f) => f.path !== second)!.file).toMatchObject({ results: [], runs: [{ planId: 1, runId: 123 }] });
  });

  it('sin runId pero con un run de la misma corrida en Azure (huella del comentario): lo reutiliza', async () => {
    writePending(dir, file([result(101)]));
    const { client, calls } = fakeClient(undefined, [], [
      { id: 40, state: 'InProgress', comment: '[azure-testruns:otra]' },
      { id: 41, state: 'InProgress', comment: '[azure-testruns:live-x]' },
    ]);
    await publishPending({ dir, root: dir, client, log });
    expect(calls.find((c) => c.method === 'GET' && c.path === 'test/runs')?.query).toMatchObject({ planId: 1 });
    expect(calls.some((c) => c.method === 'POST' && c.path === 'test/runs')).toBe(false);
    expect(calls.filter(isAdd).map((c) => c.path)).toEqual(['test/Runs/41/results']);
    expect(calls.filter(isComplete).map((c) => c.path)).toEqual(['test/Runs/41']);
  });

  it('la captura que falla (no de credenciales) se avisa y el resultado cuenta como subido', async () => {
    const png = join(dir, 'shot.png');
    writeFileSync(png, Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.from('x')]));
    const sub = join(dir, 'pend');
    const path = writePending(sub, file([result(101, { outcome: 'Failed', screenshot: png })]));
    const { client } = fakeClient((c) => (c.path.includes('/attachments') ? new AzureError(500, 'x') : undefined));
    const out = await publishPending({ dir: sub, root: dir, client, log });
    expect(out).toMatchObject({ uploaded: 1, remaining: 0, deleted: [path] });
    expect(lines.join('\n')).toContain('no se pudo adjuntar la captura shot.png de TC-101');
  });

  it('sin configuración y con varios puntos: avisa cuál usó', async () => {
    writePending(dir, file([result(101)]));
    const { client } = fakeClient();
    const base = client.request.bind(client);
    client.request = (async (method: string, p: string, o?: { query?: Record<string, unknown> }) =>
      method === 'GET' && p.includes('/TestPoint')
        ? { value: [{ id: 1, configuration: { name: 'Android' } }, { id: 2, configuration: { name: 'iOS' } }] }
        : base(method, p, o as never)) as AzureClient['request'];
    await publishPending({ dir, root: dir, client, log });
    expect(lines).toContain('TC-101 tiene varios puntos (Android, iOS); se usó "Android". Indique la configuración.');
  });

  it('un run que no se pudo cerrar se informa aparte de los resultados', async () => {
    writePending(dir, file([result(101)]));
    const { client } = fakeClient((c) => (isComplete(c) ? new AzureError(503, 'x') : undefined));
    const out = await publishPending({ dir, root: dir, client, log });
    expect(out).toMatchObject({ uploaded: 1, remaining: 0, unclosedRuns: 1, deleted: [] });
  });
});
