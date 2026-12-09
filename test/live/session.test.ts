import { describe, expect, it } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { AzureError, type AzureClient } from '../../src/azure/client.js';
import { MemoryRegistry } from '../../src/live/registry.js';
import { readPendingFiles } from '../../src/live/pending.js';
import { LiveSession, MAX_SCREENSHOTS, type LiveSessionOptions, type LiveTestEvent, type PendingFile } from '../../src/live/session.js';

interface Call {
  method: string;
  path: string;
  body?: unknown;
  query?: Record<string, unknown>;
}

type Handler = (call: Call, index: number) => unknown;

/** Cliente simulado con estado: runs, resultados y llamadas registradas. */
function fakeClient(override?: (call: Call, index: number) => 'default' | Promise<unknown> | Error) {
  const calls: Call[] = [];
  const runState = new Map<number, string>();
  /** Resultados guardados por run (lo que devolvería listRunResults). */
  const stored = new Map<number, { id: number; testPoint: { id: string } }[]>();
  let nextRun = 100;
  let nextResult = 1000;
  const handle: Handler = (call) => {
    const { method, path, query, body } = call;
    if (method === 'POST' && path === 'test/runs') {
      const id = nextRun++;
      runState.set(id, 'InProgress');
      return { id };
    }
    if (method === 'GET' && path === 'wit/workitems') {
      return { value: String(query?.ids).split(',').map((id) => ({ id: Number(id), rev: 1 })) };
    }
    if (method === 'GET' && path.includes('/TestPoint')) {
      const tc = Number(query?.testCaseId);
      if (tc === 999) return { value: [] };
      return { value: [{ id: tc * 10, configuration: { name: 'Android' } }] };
    }
    if (method === 'POST' && /^test\/Runs\/\d+\/results$/.test(path)) {
      const runId = Number(path.split('/')[2]);
      const value = (body as { testPoint: { id: string } }[]).map((r) => ({ id: nextResult++, testPoint: r.testPoint }));
      stored.set(runId, [...(stored.get(runId) ?? []), ...value]);
      return { value: value.map(({ id }) => ({ id })) };
    }
    if (method === 'GET' && /^test\/Runs\/\d+\/results$/.test(path)) {
      return { value: stored.get(Number(path.split('/')[2])) ?? [] };
    }
    if (method === 'PATCH' && /^test\/Runs\/\d+$/.test(path)) {
      runState.set(Number(path.split('/')[2]), (body as { state: string }).state);
      return {};
    }
    return {};
  };
  const client: AzureClient = {
    baseUrl: 'https://dev.azure.com/o/p',
    async requestWithHeaders() {
      throw new Error('no usado');
    },
    async request<T>(method: string, path: string, o: { body?: unknown; query?: Record<string, unknown> } = {}) {
      const call: Call = { method, path, body: o.body, query: o.query };
      const index = calls.length;
      calls.push(call);
      const res = override?.(call, index) ?? 'default';
      if (res instanceof Error) throw res;
      if (res !== 'default') return (await res) as T;
      return handle(call, index) as T;
    },
  };
  return { client, calls, runState, handle };
}

function event(tags: string[], status = 'passed', title = 'Escenario'): LiveTestEvent {
  return { title, tags, status, start: 1000, stop: 3000, failedSteps: [] };
}

const tagsFor = (plan: number, suite: number, tc: number): string[] => [`@plan-${plan}`, `@suite-${suite}`, `@TC-${tc}`];

function makeSession(client: AzureClient | null, extra: Partial<LiveSessionOptions> = {}) {
  const lines: string[] = [];
  const written: PendingFile[] = [];
  const session = new LiveSession({
    client,
    registry: new MemoryRegistry(),
    runName: (planId) => `pkg · Plan ${planId} · 2026-12-04 10:00`,
    runComment: '[azure-testruns:live-x]',
    pendingDir: '/tmp/no-se-usa',
    closeRuns: true,
    log: (l) => lines.push(l),
    writePending: (data) => {
      written.push(data);
      return undefined;
    },
    ...extra,
  });
  return { session, lines, written };
}

const isCompleteRun = (c: Call): boolean => c.method === 'PATCH' && /^test\/Runs\/\d+$/.test(c.path);

describe('LiveSession', () => {
  it('crea un run por plan, agrega cada resultado y cierra los runs', async () => {
    const { client, calls, runState } = fakeClient();
    const { session } = makeSession(client);
    session.onTestEnd(event(tagsFor(1, 11, 101)));
    session.onTestEnd(event(tagsFor(2, 21, 201), 'failed'));
    session.onTestEnd(event(tagsFor(1, 11, 102)));
    const summary = await session.finish();

    expect(calls.filter((c) => c.method === 'POST' && c.path === 'test/runs')).toHaveLength(2);
    const created = calls.filter((c) => c.method === 'POST' && c.path === 'test/runs');
    expect(created[0]!.body).not.toHaveProperty('pointIds');
    expect(created[0]!.body).toMatchObject({ name: 'pkg · Plan 1 · 2026-12-04 10:00', comment: '[azure-testruns:live-x]' });
    expect(calls.filter((c) => c.method === 'POST' && /results$/.test(c.path))).toHaveLength(3);
    expect([...runState.values()]).toEqual(['Completed', 'Completed']);
    expect(summary.runs).toEqual([
      { planId: 1, runId: 100, url: 'https://dev.azure.com/o/p/_testManagement/runs?_a=runCharts&runId=100', uploaded: 2 },
      { planId: 2, runId: 101, url: 'https://dev.azure.com/o/p/_testManagement/runs?_a=runCharts&runId=101', uploaded: 1 },
    ]);
    expect(summary.pendingCount).toBe(0);
    expect(summary.authFailure).toBe(false);
  });

  it('dos pruebas del mismo caso: agrega y luego actualiza con Failed y dos líneas', async () => {
    const { client, calls } = fakeClient();
    const { session } = makeSession(client);
    session.onTestEnd(event(tagsFor(1, 11, 101), 'passed', 'Fila 1'));
    await new Promise((r) => setTimeout(r, 10));
    session.onTestEnd({ ...event(tagsFor(1, 11, 101), 'failed', 'Fila 2'), errorMessage: 'boom' });
    const summary = await session.finish();

    const adds = calls.filter((c) => c.method === 'POST' && /results$/.test(c.path));
    const updates = calls.filter((c) => c.method === 'PATCH' && /results$/.test(c.path));
    expect(adds).toHaveLength(1);
    expect(adds[0]!.body).toEqual([
      expect.objectContaining({ testPoint: { id: '1010' }, testCase: { id: '101' }, outcome: 'Passed', testCaseTitle: 'Fila 1' }),
    ]);
    expect(updates).toHaveLength(1);
    const update = (updates[0]!.body as Record<string, unknown>[])[0]!;
    expect(update).toMatchObject({ id: 1000, outcome: 'Failed', errorMessage: 'boom' });
    expect(update.comment).toBe('Passed · Fila 1\nFailed · Fila 2');
    expect(summary.runs[0]!.uploaded).toBe(1);
  });

  it('reutiliza el point en caché por suite, caso y configuración', async () => {
    const { client, calls } = fakeClient();
    const { session } = makeSession(client);
    session.onTestEnd({ ...event(tagsFor(1, 11, 101)), configuration: 'Android' });
    session.onTestEnd({ ...event(tagsFor(1, 11, 101)), configuration: 'Android' });
    await session.finish();
    const points = calls.filter((c) => c.path.includes('/TestPoint'));
    expect(points).toHaveLength(1);
  });

  it('trunca los textos antes de enviarlos', async () => {
    const { client, calls } = fakeClient();
    const { session } = makeSession(client);
    session.onTestEnd({ ...event(tagsFor(1, 11, 101), 'failed'), errorMessage: 'e'.repeat(5000), stackTrace: 's'.repeat(3000) });
    await session.finish();
    const body = (calls.find((c) => c.method === 'POST' && /results$/.test(c.path))!.body as Record<string, string>[])[0]!;
    expect(body.errorMessage).toHaveLength(4000);
    expect(body.stackTrace).toHaveLength(1000);
  });

  it('evento sin vínculo: queda en unlinked y no llama a Azure', async () => {
    const { client, calls } = fakeClient();
    const { session } = makeSession(client);
    session.onTestEnd(event(['@api', '@plan-1'], 'passed', 'Prueba de API'));
    const summary = await session.finish();
    expect(summary.unlinked).toEqual(['Prueba de API']);
    expect(calls).toHaveLength(0);
    expect(summary.pendingCount).toBe(0);
  });

  it('caso sin point: error de vínculo con el mensaje de v1, sin pendientes', async () => {
    const { client } = fakeClient();
    const { session } = makeSession(client);
    session.onTestEnd(event(tagsFor(1, 11, 999)));
    session.onTestEnd({ ...event(tagsFor(1, 11, 999)), configuration: 'iOS' });
    const summary = await session.finish();
    expect(summary.linkErrors).toEqual([
      'TC-999 no está en la suite 11',
      'TC-999 no tiene punto con la configuración "iOS" en la suite 11',
    ]);
    expect(summary.pendingCount).toBe(0);
  });

  it('todo responde 503: finish resuelve, todo queda pendiente y no se cierra ningún run', async () => {
    const { client, calls } = fakeClient(() => new AzureError(503, 'no disponible'));
    const { session, written } = makeSession(client);
    expect(() => {
      session.onTestEnd(event(tagsFor(1, 11, 101)));
      session.onTestEnd(event(tagsFor(1, 11, 102), 'failed'));
      session.onTestEnd(event(tagsFor(2, 21, 201)));
    }).not.toThrow();
    const summary = await session.finish();
    expect(summary.pendingCount).toBe(3);
    expect(summary.authFailure).toBe(false);
    expect(calls.some(isCompleteRun)).toBe(false);
    expect(written).toHaveLength(1);
    expect(written[0]!.results).toHaveLength(3);
    expect(written[0]!.results[0]).toMatchObject({ planId: 1, suiteId: 11, testCaseId: 101, outcome: 'Passed', durationInMs: 2000 });
    expect(written[0]!.runComment).toBe('[azure-testruns:live-x]');
  });

  it('no reintenta un evento más de 3 veces', async () => {
    const { client, calls } = fakeClient((c) => (c.method === 'POST' && /results$/.test(c.path) ? new AzureError(500, 'x') : 'default'));
    const { session } = makeSession(client);
    for (let i = 0; i < 5; i++) {
      session.onTestEnd(event(tagsFor(1, 11, 101 + i)));
      await new Promise((r) => setTimeout(r, 5));
    }
    const summary = await session.finish();
    const addsFor101 = calls.filter(
      (c) => c.method === 'POST' && /results$/.test(c.path) && JSON.stringify(c.body).includes('"testCase":{"id":"101"}'),
    );
    expect(addsFor101).toHaveLength(3);
    expect(summary.pendingCount).toBe(5);
  });

  it('un 503 transitorio se reintenta en el siguiente evento y sube', async () => {
    let failed = false;
    const { client } = fakeClient((c) => {
      if (!failed && c.method === 'POST' && /results$/.test(c.path)) {
        failed = true;
        return new AzureError(503, 'x');
      }
      return 'default';
    });
    const { session } = makeSession(client);
    session.onTestEnd(event(tagsFor(1, 11, 101)));
    await new Promise((r) => setTimeout(r, 5));
    session.onTestEnd(event(tagsFor(1, 11, 102)));
    const summary = await session.finish();
    expect(summary.pendingCount).toBe(0);
    expect(summary.runs[0]!.uploaded).toBe(2);
  });

  it('401 tras dos subidas: corte, un aviso, ninguna llamada más, run InProgress', async () => {
    const { client, calls, runState } = fakeClient((_c, i) => (i >= 7 ? new AzureError(401, 'no autorizado') : 'default'));
    const { session, lines, written } = makeSession(client);
    session.onTestEnd(event(tagsFor(1, 11, 101)));
    session.onTestEnd(event(tagsFor(1, 11, 102)));
    session.onTestEnd(event(tagsFor(1, 11, 103)));
    session.onTestEnd(event(tagsFor(1, 11, 104)));
    await new Promise((r) => setTimeout(r, 10));
    session.onTestEnd(event(tagsFor(1, 11, 105)));
    const summary = await session.finish();

    expect(summary.authFailure).toBe(true);
    expect(calls).toHaveLength(8);
    const warnings = lines.filter((l) => l.includes('rechazó el PAT'));
    expect(warnings).toHaveLength(1);
    expect(summary.pendingCount).toBe(3);
    expect(runState.get(100)).toBe('InProgress');
    expect(written[0]!.runs).toEqual([{ planId: 1, runId: 100, name: 'pkg · Plan 1 · 2026-12-04 10:00' }]);
    expect(summary.runs[0]).toMatchObject({ planId: 1, runId: 100, uploaded: 2 });
  });

  it('con pendientes en el plan no lo confirma en el registro', async () => {
    const { client } = fakeClient((_c, i) => (i >= 3 ? new AzureError(403, 'x') : 'default'));
    const registry = new MemoryRegistry();
    const { session } = makeSession(client, { registry });
    session.onTestEnd(event(tagsFor(1, 11, 101)));
    session.onTestEnd(event(tagsFor(1, 11, 102)));
    await session.finish();
    expect(await registry.list()).toEqual([{ planId: 1, runId: 100, touchedBy: [String(process.pid)], cleanBy: [] }]);
  });

  it('sin pendientes en el plan lo confirma en el registro (markClean)', async () => {
    const { client } = fakeClient();
    const registry = new MemoryRegistry();
    const { session } = makeSession(client, { registry, closeRuns: false });
    session.onTestEnd(event(tagsFor(1, 11, 101)));
    await session.finish();
    expect(await registry.list()).toEqual([{ planId: 1, runId: 100, touchedBy: [String(process.pid)], cleanBy: [String(process.pid)] }]);
  });

  it('addResults ambiguo (500 pero guardado en Azure): el siguiente intento busca el resultado y actualiza sin duplicar', async () => {
    let failed = false;
    const holder: { handle?: (c: Call, i: number) => unknown } = {};
    const { client, calls, handle } = fakeClient((c, i) => {
      if (!failed && c.method === 'POST' && /results$/.test(c.path)) {
        failed = true;
        holder.handle!(c, i); // Azure lo guardó…
        return new AzureError(500, 'conexión cortada'); // …pero la respuesta se perdió.
      }
      return 'default';
    });
    holder.handle = handle;
    const { session } = makeSession(client);
    session.onTestEnd(event(tagsFor(1, 11, 101)));
    await new Promise((r) => setTimeout(r, 10));
    session.onTestEnd(event(tagsFor(1, 11, 102)));
    const summary = await session.finish();
    const addsFor101 = calls.filter(
      (c) => c.method === 'POST' && /results$/.test(c.path) && JSON.stringify(c.body).includes('"testCase":{"id":"101"}'),
    );
    expect(addsFor101).toHaveLength(1);
    expect(calls.some((c) => c.method === 'GET' && c.path === 'test/Runs/100/results')).toBe(true);
    expect(calls.find((c) => c.method === 'PATCH' && c.path === 'test/Runs/100/results')?.body).toEqual([
      expect.objectContaining({ id: 1000, outcome: 'Passed' }),
    ]);
    expect(summary.pendingCount).toBe(0);
  });

  it('addResults ambiguo agotado: el pendiente queda con addInFlight', async () => {
    const { client } = fakeClient((c) => (c.method === 'POST' && /results$/.test(c.path) ? new AzureError(502, 'x') : 'default'));
    const { session, written } = makeSession(client);
    session.onTestEnd(event(tagsFor(1, 11, 101)));
    await session.finish();
    expect(written[0]!.results[0]).toMatchObject({ testCaseId: 101, addInFlight: true });
  });

  it('timeout durante el cierre sin pendientes: guarda un archivo sin resultados con el run sin cerrar', async () => {
    const { client } = fakeClient((c) => (isCompleteRun(c) ? new Promise(() => undefined) : 'default'));
    const { session, written, lines } = makeSession(client, { finishTimeoutMs: 100 });
    session.onTestEnd(event(tagsFor(1, 11, 101)));
    const summary = await session.finish();
    expect(summary.pendingCount).toBe(0);
    expect(written).toHaveLength(1);
    expect(written[0]!.results).toEqual([]);
    expect(written[0]!.runs).toEqual([{ planId: 1, runId: 100, name: 'pkg · Plan 1 · 2026-12-04 10:00' }]);
    expect(lines.join('\n')).toContain('no se alcanzaron a cerrar los runs 100');
  });

  it('la captura que falla (no de credenciales) se avisa y el caso queda subido', async () => {
    const { client, calls } = fakeClient((c) => (c.path.endsWith('/attachments') ? new AzureError(500, 'x') : 'default'));
    const { session, lines } = makeSession(client);
    session.onTestEnd({ ...event(tagsFor(1, 11, 101), 'failed'), screenshots: [import.meta.filename] });
    const summary = await session.finish();
    expect(calls.filter((c) => c.path.endsWith('/attachments'))).toHaveLength(1);
    expect(summary.pendingCount).toBe(0);
    expect(summary.runs[0]!.uploaded).toBe(1);
    expect(lines.join('\n')).toContain('no se pudo adjuntar la captura session.test.ts de TC-101');
  });

  it('sin configuración y con varios puntos: avisa una vez por caso cuál usó', async () => {
    const { client } = fakeClient((c) =>
      c.path.includes('/TestPoint')
        ? Promise.resolve({ value: [{ id: 1, configuration: { name: 'Android' } }, { id: 2, configuration: { name: 'iOS' } }] })
        : 'default',
    );
    const { session, lines } = makeSession(client);
    session.onTestEnd(event(tagsFor(1, 11, 101)));
    session.onTestEnd(event(tagsFor(1, 11, 101)));
    await session.finish();
    expect(lines.filter((l) => l.includes('varios puntos'))).toEqual([
      'TC-101 tiene varios puntos (Android, iOS); se usó "Android". Indique la configuración.',
    ]);
  });

  it('closeRuns false: no cierra los runs', async () => {
    const { client, calls } = fakeClient();
    const { session } = makeSession(client, { closeRuns: false });
    session.onTestEnd(event(tagsFor(1, 11, 101)));
    await session.finish();
    expect(calls.some(isCompleteRun)).toBe(false);
  });

  it('cliente que nunca responde: finish respeta finishTimeoutMs y deja todo pendiente', async () => {
    const { client } = fakeClient(() => new Promise(() => undefined));
    const { session } = makeSession(client, { finishTimeoutMs: 50 });
    session.onTestEnd(event(tagsFor(1, 11, 101)));
    session.onTestEnd(event(tagsFor(1, 11, 102)));
    const t0 = Date.now();
    const summary = await session.finish();
    expect(Date.now() - t0).toBeLessThan(1000);
    expect(summary.pendingCount).toBe(2);
  });

  it('sin cliente: todo a pendientes sin llamadas', async () => {
    const { session, written } = makeSession(null);
    session.onTestEnd(event(tagsFor(1, 11, 101)));
    const summary = await session.finish();
    expect(summary.pendingCount).toBe(1);
    expect(summary.runs).toEqual([]);
    expect(written[0]!.runs).toEqual([{ planId: 1, name: 'pkg · Plan 1 · 2026-12-04 10:00' }]);
  });

  it('sube todas las capturas de cada resultado, también si pasó', async () => {
    const { client, calls } = fakeClient();
    const { session } = makeSession(client);
    const other = join(dirname(import.meta.filename), 'pending.test.ts');
    session.onTestEnd({ ...event(tagsFor(1, 11, 101), 'passed'), screenshots: [import.meta.filename, other] });
    session.onTestEnd({ ...event(tagsFor(1, 11, 102), 'failed'), screenshots: [import.meta.filename] });
    await session.finish();
    const attachments = calls.filter((c) => c.path.endsWith('/attachments'));
    expect(attachments.map((c) => c.path)).toEqual([
      'test/Runs/100/Results/1000/attachments',
      'test/Runs/100/Results/1000/attachments',
      'test/Runs/100/Results/1001/attachments',
    ]);
  });

  it('un segundo evento del mismo caso no repite las capturas ya subidas', async () => {
    const { client, calls } = fakeClient();
    const { session } = makeSession(client);
    session.onTestEnd({ ...event(tagsFor(1, 11, 101), 'passed'), screenshots: [import.meta.filename] });
    await new Promise((r) => setTimeout(r, 10));
    session.onTestEnd({ ...event(tagsFor(1, 11, 101), 'passed'), screenshots: [import.meta.filename] });
    await session.finish();
    expect(calls.filter((c) => c.path.endsWith('/attachments'))).toHaveLength(1);
  });

  it(`si falló solo guarda las capturas de la prueba fallida, hasta ${MAX_SCREENSHOTS}`, async () => {
    const { session, written } = makeSession(null);
    const many = Array.from({ length: MAX_SCREENSHOTS + 5 }, (_, i) => `/shots/${i}.png`);
    session.onTestEnd({ ...event(tagsFor(1, 11, 101), 'passed'), screenshots: ['/shots/ok.png'] });
    session.onTestEnd({ ...event(tagsFor(1, 11, 101), 'failed'), screenshots: many });
    await session.finish();
    expect(written[0]!.results[0]!.screenshots).toEqual(many.slice(0, MAX_SCREENSHOTS));
  });

  it('onTestEnd nunca lanza, ni con un evento malformado', async () => {
    const { client } = fakeClient();
    const { session } = makeSession(client);
    expect(() => session.onTestEnd(undefined as unknown as LiveTestEvent)).not.toThrow();
    expect(() => session.onTestEnd({ title: 'x' } as unknown as LiveTestEvent)).not.toThrow();
    await expect(session.finish()).resolves.toBeDefined();
  });
});

describe('MemoryRegistry', () => {
  it('crea una sola vez por plan aunque se pida en paralelo', async () => {
    const registry = new MemoryRegistry();
    let n = 0;
    const create = async (): Promise<number> => {
      n++;
      await new Promise((r) => setTimeout(r, 5));
      return 7;
    };
    const [a, b] = await Promise.all([registry.getOrCreate(1, create), registry.getOrCreate(1, create)]);
    expect([a, b, n]).toEqual([7, 7, 1]);
  });

  it('si la creación falla, el siguiente intento vuelve a crear', async () => {
    const registry = new MemoryRegistry();
    await expect(registry.getOrCreate(1, () => Promise.reject(new Error('x')))).rejects.toThrow('x');
    await expect(registry.getOrCreate(1, () => Promise.resolve(9))).resolves.toBe(9);
    expect(await registry.list()).toEqual([{ planId: 1, runId: 9, touchedBy: [String(process.pid)], cleanBy: [] }]);
  });

  it('segundo evento del mismo caso con el addResults aún en vuelo: 1 add + 1 update, dos líneas', async () => {
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    let held = false;
    const { client, calls } = fakeClient((c) => {
      if (!held && c.method === 'POST' && /results$/.test(c.path)) {
        held = true;
        return gate.then(() => ({ value: [{ id: 1000 }] }));
      }
      return 'default';
    });
    const { session } = makeSession(client);
    session.onTestEnd(event(tagsFor(1, 11, 101), 'passed', 'Fila 1'));
    await new Promise((r) => setTimeout(r, 10));
    session.onTestEnd({ ...event(tagsFor(1, 11, 101), 'failed', 'Fila 2'), errorMessage: 'boom' });
    await new Promise((r) => setTimeout(r, 10));
    release();
    await session.finish();
    const adds = calls.filter((c) => c.method === 'POST' && /results$/.test(c.path));
    const updates = calls.filter((c) => c.method === 'PATCH' && /results$/.test(c.path));
    expect(adds).toHaveLength(1);
    expect(updates).toHaveLength(1);
    expect(updates[0]!.body).toEqual([expect.objectContaining({ id: 1000, outcome: 'Failed', comment: 'Passed · Fila 1\nFailed · Fila 2' })]);
  });

  it('finish con timeout y addResults en vuelo: el pendiente queda con addInFlight', async () => {
    const { client } = fakeClient((c) => (c.method === 'POST' && /results$/.test(c.path) ? new Promise(() => undefined) : 'default'));
    const { session, written } = makeSession(client, { finishTimeoutMs: 30 });
    session.onTestEnd(event(tagsFor(1, 11, 101)));
    await session.finish();
    expect(written[0]!.results[0]).toMatchObject({ testCaseId: 101, addInFlight: true });
    expect(written[0]!.runs[0]).toMatchObject({ planId: 1, runId: 100 });
  });

  it('escribe el archivo real en pendingDir con createdAt de now() y el runId del run creado', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'live-pend-'));
    try {
      const { client } = fakeClient((c) => (c.method === 'POST' && /results$/.test(c.path) ? new AzureError(503, '503') : 'default'));
      const { session } = makeSession(client, {
        pendingDir: dir,
        writePending: undefined,
        packageName: 'mi-suite',
        now: () => new Date('2026-12-04T10:20:30.000Z'),
      });
      session.onTestEnd(event(tagsFor(1, 11, 101)));
      const summary = await session.finish();
      const files = readPendingFiles(dir, () => undefined);
      expect(files).toHaveLength(1);
      expect(summary.pendingFile).toBe(files[0]!.path);
      expect(files[0]!.file).toMatchObject({
        version: 1,
        createdAt: '2026-12-04T10:20:30.000Z',
        packageName: 'mi-suite',
        runComment: '[azure-testruns:live-x]',
        runs: [{ planId: 1, runId: 100 }],
        results: [{ testCaseId: 101, outcome: 'Passed' }],
      });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
