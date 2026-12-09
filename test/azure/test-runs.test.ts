import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import type { AzureClient, RequestOptions } from '../../src/azure/client.js';
import {
  addResultScreenshot,
  addResults,
  completeRun,
  createRun,
  findRunByFingerprint,
  getTestPoints,
  listRunResults,
  updateResults,
  type ResultUpdate,
} from '../../src/azure/test-runs.js';

interface Call {
  method: string;
  path: string;
  opts?: RequestOptions;
}

function fakeClient(responses: unknown[] = []): { client: AzureClient; calls: Call[] } {
  const calls: Call[] = [];
  const queue = [...responses];
  const client: AzureClient = {
    baseUrl: 'https://dev.azure.com/org/proj',
    requestWithHeaders: async <T>(method: string, path: string, opts?: RequestOptions) => {
      calls.push({ method, path, opts });
      const next = queue.shift() as { __headers?: Record<string, string> } & Record<string, unknown>;
      const { __headers, ...body } = next ?? {};
      return { body: (next === undefined ? undefined : __headers ? body : next) as T, headers: new Headers(__headers) };
    },
    request: async <T>(method: string, path: string, opts?: RequestOptions) => {
      calls.push({ method, path, opts });
      return queue.shift() as T;
    },
  };
  return { client, calls };
}

describe('getTestPoints', () => {
  it('filtra por configuración sin distinguir mayúsculas', async () => {
    const { client, calls } = fakeClient([
      {
        value: [
          { id: 1, configuration: { id: 10, name: 'Android' }, testCaseReference: { id: 5 } },
          { id: 2, configuration: { id: 11, name: 'iOS' }, testCaseReference: { id: 5 } },
        ],
      },
    ]);
    const points = await getTestPoints(client, 1, 2, 5, 'android');
    expect(points).toEqual([{ id: 1, configurationName: 'Android' }]);
    expect(calls[0]).toMatchObject({
      method: 'GET',
      path: 'testplan/Plans/1/Suites/2/TestPoint',
      opts: { query: { testCaseId: 5 } },
    });
  });

  it('devuelve todos sin configuración', async () => {
    const { client } = fakeClient([
      { value: [{ id: 1, configuration: { id: 10, name: 'A' } }, { id: 2, configuration: { id: 11, name: 'B' } }] },
    ]);
    expect(await getTestPoints(client, 1, 2, 5)).toHaveLength(2);
  });
});

describe('findRunByFingerprint', () => {
  const value = [
    { id: 7, state: 'Aborted', comment: 'x [azure-testruns:abc]' },
    { id: 8, state: 'Completed', comment: 'y [azure-testruns:abc]' },
  ];

  it('encuentra la huella en un run Completed y pide la lista correcta', async () => {
    const { client, calls } = fakeClient([{ value }]);
    expect(await findRunByFingerprint(client, 3, 'abc')).toBe(8);
    expect(calls[0]).toMatchObject({
      method: 'GET',
      path: 'test/runs',
      opts: { query: { planId: 3, automated: true, includeRunDetails: true, $top: 100 } },
    });
  });

  it('ignora runs Aborted', async () => {
    const { client } = fakeClient([{ value: [value[0]] }]);
    expect(await findRunByFingerprint(client, 3, 'abc')).toBeNull();
  });
});

describe('createRun', () => {
  it('crea el run y construye la URL web', async () => {
    const { client, calls } = fakeClient([{ id: 99 }]);
    const run = await createRun(client, { name: 'n', planId: 1, pointIds: [4, 5], comment: 'c', buildId: 12 });
    expect(run).toEqual({ id: 99, webUrl: 'https://dev.azure.com/org/proj/_testManagement/runs?_a=runCharts&runId=99' });
    expect(calls[0].method).toBe('POST');
    expect(calls[0].path).toBe('test/runs');
    expect(calls[0].opts?.body).toMatchObject({
      name: 'n',
      plan: { id: 1 },
      pointIds: [4, 5],
      comment: 'c',
      automated: true,
      state: 'InProgress',
      build: { id: 12 },
    });
  });

  it('omite build sin buildId', async () => {
    const { client, calls } = fakeClient([{ id: 1 }]);
    await createRun(client, { name: 'n', planId: 1, pointIds: [], comment: 'c' });
    expect(calls[0].opts?.body).not.toHaveProperty('build');
  });
});

describe('createRun sin points', () => {
  it('no envía pointIds cuando la lista está vacía', async () => {
    const { client, calls } = fakeClient([{ id: 1 }]);
    await createRun(client, { name: 'n', planId: 1, pointIds: [], comment: 'c' });
    expect(calls[0].opts?.body).not.toHaveProperty('pointIds');
  });
});

describe('addResults', () => {
  it('envía el cuerpo con la revisión de cada caso y devuelve los ids en orden', async () => {
    const { client, calls } = fakeClient([
      { value: [{ id: 100, rev: 3 }, { id: 101, rev: 1 }] },
      { value: [{ id: 11 }, { id: 12 }] },
    ]);
    const ids = await addResults(client, 7, [
      {
        testPointId: 4,
        testCaseId: 100,
        testCaseTitle: 'T',
        outcome: 'Failed',
        startedDate: 's',
        completedDate: 'e',
        durationInMs: 5,
        errorMessage: 'm',
      },
      { testPointId: 5, testCaseId: 101, testCaseTitle: 'U', outcome: 'Passed', startedDate: 's', completedDate: 'e', durationInMs: 1 },
    ]);
    expect(ids).toEqual([11, 12]);
    expect(calls[0]).toMatchObject({ method: 'GET', path: 'wit/workitems', opts: { query: { ids: '100,101', fields: 'System.Rev' } } });
    expect(calls[1].method).toBe('POST');
    expect(calls[1].path).toBe('test/Runs/7/results');
    expect(calls[1].opts?.body).toEqual([
      {
        testPoint: { id: '4' },
        testCase: { id: '100' },
        testCaseRevision: 3,
        testCaseTitle: 'T',
        state: 'Completed',
        outcome: 'Failed',
        startedDate: 's',
        completedDate: 'e',
        durationInMs: 5,
        errorMessage: 'm',
      },
      {
        testPoint: { id: '5' },
        testCase: { id: '101' },
        testCaseRevision: 1,
        testCaseTitle: 'U',
        state: 'Completed',
        outcome: 'Passed',
        startedDate: 's',
        completedDate: 'e',
        durationInMs: 1,
      },
    ]);
  });

  it('falla si Azure no devuelve la revisión de un caso', async () => {
    const { client } = fakeClient([{ value: [] }]);
    await expect(
      addResults(client, 7, [
        { testPointId: 4, testCaseId: 100, testCaseTitle: 'T', outcome: 'Passed', startedDate: 's', completedDate: 'e', durationInMs: 1 },
      ]),
    ).rejects.toThrow('TC-100');
  });
});

describe('listRunResults', () => {
  it('convierte pointId a número', async () => {
    const { client, calls } = fakeClient([{ value: [{ id: 1, testPoint: { id: '123' } }] }]);
    expect(await listRunResults(client, 9)).toEqual([{ id: 1, pointId: 123 }]);
    expect(calls[0]).toMatchObject({ method: 'GET', path: 'test/Runs/9/results' });
  });
});

describe('updateResults', () => {
  const mk = (id: number): ResultUpdate => ({
    id,
    outcome: 'Failed',
    startedDate: 's',
    completedDate: 'e',
    durationInMs: 5,
    errorMessage: 'boom',
  });

  it('envía los campos de cada resultado', async () => {
    const { client, calls } = fakeClient([undefined]);
    await updateResults(client, 4, [mk(1)]);
    expect(calls[0]).toMatchObject({ method: 'PATCH', path: 'test/Runs/4/results' });
    expect(calls[0].opts?.body).toEqual([
      { id: 1, outcome: 'Failed', state: 'Completed', startedDate: 's', completedDate: 'e', durationInMs: 5, errorMessage: 'boom' },
    ]);
  });

  it('parte en lotes de 100', async () => {
    const { client, calls } = fakeClient([undefined, undefined]);
    await updateResults(client, 4, Array.from({ length: 150 }, (_, i) => mk(i)));
    expect(calls).toHaveLength(2);
    expect((calls[0].opts?.body as unknown[]).length).toBe(100);
    expect((calls[1].opts?.body as unknown[]).length).toBe(50);
  });
});

describe('addResultScreenshot', () => {
  it('sube el archivo en base64', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'tr-'));
    const file = join(dir, 'shot.png');
    writeFileSync(file, 'hola');
    const { client, calls } = fakeClient([undefined]);
    await addResultScreenshot(client, 4, 8, file);
    expect(calls[0]).toMatchObject({ method: 'POST', path: 'test/Runs/4/Results/8/attachments' });
    expect(calls[0].opts?.body).toMatchObject({
      stream: Buffer.from('hola').toString('base64'),
      fileName: 'shot.png',
      attachmentType: 'GeneralAttachment',
    });
  });

  it('omite en silencio si el archivo no existe', async () => {
    const { client, calls } = fakeClient();
    await addResultScreenshot(client, 4, 8, '/no/existe.png');
    expect(calls).toHaveLength(0);
  });
});

describe('completeRun', () => {
  it('actualiza el estado del run', async () => {
    const { client, calls } = fakeClient([undefined]);
    await completeRun(client, 4, 'Aborted');
    expect(calls[0]).toMatchObject({ method: 'PATCH', path: 'test/Runs/4', opts: { body: { state: 'Aborted' } } });
  });

describe('paginación', () => {
  it('findRunByFingerprint encuentra el marcador en la segunda página', async () => {
    const page1 = { value: Array.from({ length: 100 }, (_, i) => ({ id: i + 1, state: 'Completed', comment: 'otro' })) };
    const page2 = { value: [{ id: 101, state: 'Completed', comment: '[azure-testruns:abc]' }] };
    const { client, calls } = fakeClient([page1, page2]);
    expect(await findRunByFingerprint(client, 1, 'abc')).toBe(101);
    expect(calls.map((c) => c.opts?.query?.$skip)).toEqual([0, 100]);
  });

  it('findRunByFingerprint devuelve null al agotar las páginas', async () => {
    const { client } = fakeClient([{ value: [{ id: 1, comment: 'x' }] }]);
    expect(await findRunByFingerprint(client, 1, 'abc')).toBeNull();
  });

  it('listRunResults recorre las páginas de 1000', async () => {
    const mk = (from: number, n: number) => ({
      value: Array.from({ length: n }, (_, i) => ({ id: from + i, testPoint: { id: String(from + i) } })),
    });
    const { client, calls } = fakeClient([mk(1, 1000), mk(1001, 5)]);
    const res = await listRunResults(client, 9);
    expect(res).toHaveLength(1005);
    expect(calls.map((c) => [c.opts?.query?.$top, c.opts?.query?.$skip])).toEqual([[1000, 0], [1000, 1000]]);
  });
});
});
