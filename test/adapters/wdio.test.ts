import { existsSync, mkdtempSync, readdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import AzureTestRunsReporter from '../../src/adapters/wdio-reporter.js';
import AzureTestRunsService, { launcher } from '../../src/adapters/wdio-service.js';
import { FileRegistry } from '../../src/live/file-registry.js';

const validConfig = JSON.stringify({ organization: 'org', project: 'proj' });

function suiteDir(config: string | null = validConfig): string {
  const d = mkdtempSync(join(tmpdir(), 'wdio-reporter-'));
  if (config !== null) writeFileSync(join(d, 'azure-testruns.config.json'), config);
  writeFileSync(join(d, 'package.json'), JSON.stringify({ name: 'app-suite' }));
  return d;
}

interface Call {
  method: string;
  url: string;
  body?: unknown;
}

function fakeFetch(opts: { delayMs?: number; gate?: Promise<void> } = {}) {
  const calls: Call[] = [];
  let nextResult = 500;
  const impl = async (url: string, init: { method: string; body?: string }) => {
    const body = init.body ? JSON.parse(init.body) : undefined;
    calls.push({ method: init.method, url, body });
    if (opts.gate) await opts.gate;
    if (opts.delayMs) await new Promise((r) => setTimeout(r, opts.delayMs));
    let payload: unknown = {};
    if (init.method === 'POST' && url.includes('/test/runs?')) payload = { id: 77 };
    else if (url.includes('/wit/workitems?'))
      payload = { value: (new URL(url).searchParams.get('ids') ?? '').split(',').map((id) => ({ id: Number(id), rev: 1 })) };
    else if (url.includes('/TestPoint'))
      payload = {
        value: [
          { id: 9, configuration: { name: 'Android' } },
          { id: 10, configuration: { name: 'iOS' } },
        ],
      };
    else if (init.method === 'GET' && /results\?/.test(url)) payload = { value: [] };
    else if (init.method === 'POST' && /results\?/.test(url)) payload = { value: (body as unknown[]).map(() => ({ id: nextResult++ })) };
    return new Response(JSON.stringify(payload), { status: 200 });
  };
  return { calls, impl: impl as unknown as typeof fetch };
}

type StepState = 'pass' | 'fail' | 'skip' | 'pending';
interface Step {
  title: string;
  state: StepState;
  error?: Error;
}

let seq = 0;

/** Emite los eventos que manda @wdio/cucumber-framework para un escenario (escenario = suite, pasos = tests). */
function scenario(rep: AzureTestRunsReporter, title: string, tags: string[], steps: Step[], uid = `sc-${++seq}`, retry = false) {
  const base = { uid, title, type: 'scenario', file: 'a.feature', parent: 'a.feature:1:1', fullTitle: title, cid: '0-0' };
  const suite = { ...base, tags: tags.map((name, line) => ({ name, line })) };
  rep.emit(retry ? 'suite:retry' : 'suite:start', suite);
  steps.forEach((s, i) => {
    const step = { uid: `${uid}-step-${i}-${retry ? 'r' : 'o'}`, title: s.title, parent: uid, cid: '0-0', fullTitle: s.title, specs: [] };
    if (s.state === 'pending') {
      rep.emit('test:pending', { ...step, state: 'pending' });
      return;
    }
    rep.emit('test:start', step);
    rep.emit(`test:${s.state}`, s.error ? { ...step, error: s.error } : step);
  });
  rep.emit('suite:end', suite);
}

function startRunner(
  rep: AzureTestRunsReporter,
  capabilities: Record<string, unknown> = { platformName: 'Android' },
  config: Record<string, unknown> = {},
) {
  rep.emit('runner:start', {
    cid: '0-0',
    capabilities,
    specs: ['a.feature'],
    config,
    sessionId: 's',
    isMultiremote: false,
    instanceOptions: {},
  });
}

async function endRunner(rep: AzureTestRunsReporter) {
  rep.emit('runner:end', { failures: 0, cid: '0-0', retries: 0 });
  for (let i = 0; i < 400 && !rep.isSynchronised; i++) await new Promise((r) => setTimeout(r, 10));
}

function make(cwd: string, env: NodeJS.ProcessEnv, f: ReturnType<typeof fakeFetch>, extra: Record<string, unknown> = {}) {
  return new AzureTestRunsReporter({
    writeStream: { write: () => true },
    _cwd: cwd,
    _env: env,
    _fetchImpl: f.impl,
    ...extra,
  } as ConstructorParameters<typeof AzureTestRunsReporter>[0]);
}

const tags = ['@android', '@plan-1', '@suite-2', '@TC-3'];
const adds = (calls: Call[]) => calls.filter((c) => c.method === 'POST' && /results\?/.test(c.url));
const created = (calls: Call[]) => calls.filter((c) => c.method === 'POST' && c.url.includes('/test/runs?'));
type ResultBody = { outcome: string; errorMessage?: string; stackTrace?: string; comment?: string; testPoint: { id: string }; testCaseTitle: string }[];

function registryFile(): string {
  return join(mkdtempSync(join(tmpdir(), 'wdio-reg-')), 'runs.json');
}

let logs: string[] = [];
let spies: { mockRestore: () => void }[] = [];
function captureLogs() {
  logs = [];
  const push = (...a: unknown[]) => void logs.push(a.join(' '));
  spies = [vi.spyOn(console, 'log').mockImplementation(push), vi.spyOn(console, 'warn').mockImplementation(push)];
}
afterEach(() => {
  for (const s of spies) s.mockRestore();
  spies = [];
});

describe('reporter de WebdriverIO', () => {
  it('sin AZURE_TESTRUNS no hay red, ni archivos, ni avisos; isSynchronised siempre true', async () => {
    captureLogs();
    const cwd = suiteDir();
    const f = fakeFetch();
    const rep = make(cwd, { AZURE_DEVOPS_PAT: 'x' }, f);
    startRunner(rep);
    scenario(rep, 'Login', tags, [{ title: 'paso', state: 'pass' }]);
    expect(rep.isSynchronised).toBe(true);
    await endRunner(rep);
    expect(rep.isSynchronised).toBe(true);
    expect(f.calls).toEqual([]);
    expect(logs).toEqual([]);
    expect(readdirSync(cwd).sort()).toEqual(['azure-testruns.config.json', 'package.json']);
  });

  it('un resultado por escenario: falla si algún paso falla, con pasos fallidos y error del primero', async () => {
    captureLogs();
    const cwd = suiteDir();
    const f = fakeFetch();
    const rep = make(cwd, { AZURE_TESTRUNS: 'on', AZURE_DEVOPS_PAT: 'x' }, f);
    startRunner(rep, { platformName: 'Android' });
    const err = new Error('no apareció el botón');
    err.stack = 'stack del botón';
    scenario(rep, 'Transferir', tags, [
      { title: 'Dado que inicio sesión', state: 'pass' },
      { title: 'Cuando transfiero', state: 'fail', error: err },
      { title: 'Entonces veo el comprobante', state: 'skip' },
    ]);
    await endRunner(rep);
    const add = adds(f.calls);
    expect(add).toHaveLength(1);
    const r = (add[0]!.body as ResultBody)[0]!;
    expect(r.outcome).toBe('Failed');
    expect(r.testCaseTitle).toBe('Transferir');
    expect(r.errorMessage).toBe('no apareció el botón');
    expect(r.stackTrace).toBe('stack del botón');
    expect(r.comment).toContain('Cuando transfiero');
    expect(r.comment).not.toContain('Dado que inicio sesión');
    expect(r.testPoint.id).toBe('9');
  });

  it('todos los pasos omitidos o pendientes → NotExecuted; todos aprobados → Passed', async () => {
    captureLogs();
    const cwd = suiteDir();
    const f = fakeFetch();
    const rep = make(cwd, { AZURE_TESTRUNS: 'on', AZURE_DEVOPS_PAT: 'x' }, f);
    startRunner(rep);
    scenario(rep, 'Omitido', tags, [
      { title: 'a', state: 'skip' },
      { title: 'b', state: 'pending' },
    ]);
    scenario(rep, 'Aprobado', ['@plan-1', '@suite-2', '@TC-4'], [{ title: 'a', state: 'pass' }]);
    await endRunner(rep);
    const outcomes = adds(f.calls).flatMap((c) => (c.body as ResultBody).map((r) => `${r.testCaseTitle}:${r.outcome}`));
    expect(outcomes.sort()).toEqual(['Aprobado:Passed', 'Omitido:NotExecuted']);
  });

  it('un hook fallido del escenario lo marca como fallido', async () => {
    captureLogs();
    const cwd = suiteDir();
    const f = fakeFetch();
    const rep = make(cwd, { AZURE_TESTRUNS: 'on', AZURE_DEVOPS_PAT: 'x' }, f);
    startRunner(rep);
    const uid = 'sc-hook';
    const suite = { uid, title: 'Con hook', type: 'scenario', file: 'a.feature', parent: 'f', fullTitle: 'Con hook', cid: '0-0', tags: tags.map((name, line) => ({ name, line })) };
    rep.emit('suite:start', suite);
    rep.emit('hook:start', { uid: 'h1', title: 'Before', parent: uid, cid: '0-0' });
    rep.emit('hook:end', { uid: 'h1', title: 'Before', parent: uid, cid: '0-0', error: new Error('la app no abrió') });
    rep.emit('test:pending', { uid: 's1', title: 'paso', parent: uid, cid: '0-0', state: 'skipped' });
    rep.emit('suite:end', suite);
    await endRunner(rep);
    const r = (adds(f.calls)[0]!.body as ResultBody)[0]!;
    expect(r.outcome).toBe('Failed');
    expect(r.errorMessage).toBe('la app no abrió');
  });

  it('un escenario reintentado envía solo el último intento', async () => {
    captureLogs();
    const cwd = suiteDir();
    const f = fakeFetch();
    const rep = make(cwd, { AZURE_TESTRUNS: 'on', AZURE_DEVOPS_PAT: 'x' }, f);
    startRunner(rep);
    scenario(rep, 'Inestable', tags, [{ title: 'a', state: 'fail', error: new Error('x') }], 'sc-retry');
    await new Promise((r) => setTimeout(r, 20));
    scenario(rep, 'Inestable', tags, [{ title: 'a', state: 'pass' }], 'sc-retry', true);
    await endRunner(rep);
    const add = adds(f.calls);
    expect(add).toHaveLength(1);
    expect((add[0]!.body as ResultBody)[0]!.outcome).toBe('Passed');
  });

  it("platformName 'iOS' (o appium:platformName) elige la configuración iOS", async () => {
    captureLogs();
    for (const caps of [{ platformName: 'IOS' }, { 'appium:platformName': 'ios' }]) {
      const cwd = suiteDir();
      const f = fakeFetch();
      const rep = make(cwd, { AZURE_TESTRUNS: 'on', AZURE_DEVOPS_PAT: 'x' }, f);
      startRunner(rep, caps);
      scenario(rep, 'Login', tags, [{ title: 'a', state: 'pass' }]);
      await endRunner(rep);
      expect((adds(f.calls)[0]!.body as ResultBody)[0]!.testPoint.id).toBe('10');
    }
  });

  it('el mapa de configuraciones de las opciones reemplaza al de fábrica', async () => {
    captureLogs();
    const cwd = suiteDir();
    const f = fakeFetch();
    const rep = make(cwd, { AZURE_TESTRUNS: 'on', AZURE_DEVOPS_PAT: 'x' }, f, { configurations: { android: 'iOS' } });
    startRunner(rep, { platformName: 'Android' });
    scenario(rep, 'Login', tags, [{ title: 'a', state: 'pass' }]);
    await endRunner(rep);
    expect((adds(f.calls)[0]!.body as ResultBody)[0]!.testPoint.id).toBe('10');
  });

  it('isSynchronised es false hasta que finish resuelve', async () => {
    captureLogs();
    const cwd = suiteDir();
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const f = fakeFetch({ gate });
    const rep = make(cwd, { AZURE_TESTRUNS: 'on', AZURE_DEVOPS_PAT: 'x' }, f);
    startRunner(rep);
    scenario(rep, 'Login', tags, [{ title: 'a', state: 'pass' }]);
    rep.emit('runner:end', { failures: 0, cid: '0-0', retries: 0 });
    await new Promise((r) => setTimeout(r, 50));
    expect(rep.isSynchronised).toBe(false);
    release();
    for (let i = 0; i < 400 && !rep.isSynchronised; i++) await new Promise((r) => setTimeout(r, 10));
    expect(rep.isSynchronised).toBe(true);
    expect(adds(f.calls)).toHaveLength(1);
  });

  it('sin el servicio (sin AZURE_TESTRUNS_REGISTRY) avisa una vez y cierra sus propios runs', async () => {
    captureLogs();
    const cwd = suiteDir();
    const f = fakeFetch();
    const rep = make(cwd, { AZURE_TESTRUNS: 'on', AZURE_DEVOPS_PAT: 'x' }, f);
    startRunner(rep);
    scenario(rep, 'Login', tags, [{ title: 'a', state: 'pass' }]);
    await endRunner(rep);
    expect(logs.filter((l) => l.includes('AZURE_TESTRUNS_REGISTRY'))).toHaveLength(1);
    expect(f.calls.filter((c) => c.method === 'PATCH' && c.url.includes('/test/Runs/77'))).toHaveLength(1);
  });

  it('con reporterSyncTimeout de 5 s y Azure colgado, guarda pendientes antes de que WebdriverIO deje de esperar', async () => {
    captureLogs();
    const cwd = suiteDir();
    const registryDir = mkdtempSync(join(tmpdir(), 'wdio-reg-'));
    const f = fakeFetch({ gate: new Promise<void>(() => undefined) });
    const env = { AZURE_TESTRUNS: 'on', AZURE_DEVOPS_PAT: 'x', AZURE_TESTRUNS_REGISTRY: join(registryDir, 'runs.json') };
    const rep = make(cwd, env, f);
    startRunner(rep, { platformName: 'Android' }, { reporterSyncTimeout: 5000 });
    scenario(rep, 'Login', tags, [{ title: 'a', state: 'pass' }]);
    const started = Date.now();
    rep.emit('runner:end', { failures: 0, cid: '0-0', retries: 0 });
    while (!rep.isSynchronised && Date.now() - started < 6000) await new Promise((r) => setTimeout(r, 20));
    const elapsed = Date.now() - started;
    expect(rep.isSynchronised).toBe(true);
    expect(elapsed).toBeLessThan(5000);
    expect(readdirSync(join(cwd, 'azure-testruns-pending'))).toHaveLength(1);
    expect(logs.join('\n')).toContain('reporterSyncTimeout');
  }, 10_000);

  it('con reporterSyncTimeout amplio no recorta ni avisa', async () => {
    captureLogs();
    const cwd = suiteDir();
    const f = fakeFetch();
    const rep = make(cwd, { AZURE_TESTRUNS: 'on', AZURE_DEVOPS_PAT: 'x', AZURE_TESTRUNS_REGISTRY: registryFile() }, f);
    startRunner(rep, { platformName: 'Android' }, { reporterSyncTimeout: 120_000 });
    scenario(rep, 'Login', tags, [{ title: 'a', state: 'pass' }]);
    await endRunner(rep);
    expect(logs.join('\n')).not.toContain('reporterSyncTimeout');
  });

  it('platformName desconocido avisa y no usa configuración', async () => {
    captureLogs();
    const cwd = suiteDir();
    const f = fakeFetch();
    const rep = make(cwd, { AZURE_TESTRUNS: 'on', AZURE_DEVOPS_PAT: 'x', AZURE_TESTRUNS_REGISTRY: registryFile() }, f);
    startRunner(rep, { platformName: 'Windows' });
    scenario(rep, 'Login', tags, [{ title: 'a', state: 'pass' }]);
    await endRunner(rep);
    expect(logs).toContain(
      'azure-testruns: platformName "Windows" sin configuración en el mapa; se usará la configuración por defecto de la suite.',
    );
    // Sin configuración se toma el primer point del caso.
    expect((adds(f.calls)[0]!.body as ResultBody)[0]!.testPoint.id).toBe('9');
  });

  it('hook sin título usa "Hook"; un hook global fallido se avisa una sola vez', async () => {
    captureLogs();
    const cwd = suiteDir();
    const f = fakeFetch();
    const rep = make(cwd, { AZURE_TESTRUNS: 'on', AZURE_DEVOPS_PAT: 'x', AZURE_TESTRUNS_REGISTRY: registryFile() }, f);
    startRunner(rep);
    for (const id of ['g1', 'g2']) {
      rep.emit('hook:start', { uid: id, title: 'BeforeAll', parent: 'feature', cid: '0-0' });
      rep.emit('hook:end', { uid: id, title: 'BeforeAll', parent: 'feature', cid: '0-0', error: new Error('global') });
    }
    const uid = 'sc-hook-empty';
    const suite = { uid, title: 'Hook vacío', type: 'scenario', file: 'a.feature', parent: 'f', fullTitle: 'Hook vacío', cid: '0-0', tags: tags.map((name, line) => ({ name, line })) };
    rep.emit('suite:start', suite);
    rep.emit('hook:start', { uid: 'h2', title: '', parent: uid, cid: '0-0' });
    rep.emit('hook:end', { uid: 'h2', title: '', parent: uid, cid: '0-0', error: new Error('falló') });
    rep.emit('suite:end', suite);
    await endRunner(rep);
    expect((adds(f.calls)[0]!.body as ResultBody)[0]!.comment).toContain('Hook');
    expect(logs.filter((l) => l.includes('hook fuera de un escenario'))).toHaveLength(1);
  });

  it('no lanza con eventos malformados', async () => {
    captureLogs();
    const cwd = suiteDir();
    const f = fakeFetch();
    const rep = make(cwd, { AZURE_TESTRUNS: 'on', AZURE_DEVOPS_PAT: 'x' }, f);
    expect(() => rep.onRunnerStart(undefined as never)).not.toThrow();
    expect(() => rep.onSuiteStart(undefined as never)).not.toThrow();
    expect(() => rep.onSuiteEnd({ type: 'scenario' } as never)).not.toThrow();
    expect(() => rep.onTestFail(undefined as never)).not.toThrow();
    expect(() => rep.onHookEnd(undefined as never)).not.toThrow();
    expect(() => rep.onRunnerEnd(undefined as never)).not.toThrow();
    for (let i = 0; i < 400 && !rep.isSynchronised; i++) await new Promise((r) => setTimeout(r, 10));
    expect(rep.isSynchronised).toBe(true);
  });
});

describe('servicio de WebdriverIO + dos workers', () => {
  const saved = process.env.AZURE_TESTRUNS_REGISTRY;
  afterEach(() => {
    if (saved === undefined) delete process.env.AZURE_TESTRUNS_REGISTRY;
    else process.env.AZURE_TESTRUNS_REGISTRY = saved;
    delete process.env.AZURE_TESTRUNS_STAMP;
  });

  it('exporta la clase también como launcher', () => {
    expect(launcher).toBe(AzureTestRunsService);
  });

  it('sin AZURE_TESTRUNS onPrepare no crea nada ni define la variable', async () => {
    delete process.env.AZURE_TESTRUNS_REGISTRY;
    const cwd = suiteDir();
    const f = fakeFetch();
    const service = new AzureTestRunsService({ _env: {}, _cwd: cwd, _fetchImpl: f.impl });
    service.onPrepare();
    expect(process.env.AZURE_TESTRUNS_REGISTRY).toBeUndefined();
    await service.onComplete();
    expect(f.calls).toEqual([]);
  });

  it('dos workers del mismo plan crean un solo run; onComplete lo cierra y borra el registro', async () => {
    captureLogs();
    delete process.env.AZURE_TESTRUNS_REGISTRY;
    const cwd = suiteDir();
    const f = fakeFetch({ delayMs: 20 });
    const env: NodeJS.ProcessEnv = { AZURE_TESTRUNS: 'on', AZURE_DEVOPS_PAT: 'x' };
    const service = new AzureTestRunsService({ _env: env, _cwd: cwd, _fetchImpl: f.impl });
    service.onPrepare();
    const registry = env.AZURE_TESTRUNS_REGISTRY;
    expect(registry).toBeTruthy();
    expect(process.env.AZURE_TESTRUNS_REGISTRY).toBe(registry);

    const w1 = make(cwd, env, f);
    const w2 = make(cwd, env, f);
    startRunner(w1, { platformName: 'Android' });
    startRunner(w2, { platformName: 'iOS' });
    scenario(w1, 'Login', tags, [{ title: 'a', state: 'pass' }]);
    scenario(w2, 'Login', tags, [{ title: 'a', state: 'pass' }]);
    await Promise.all([endRunner(w1), endRunner(w2)]);

    expect(created(f.calls)).toHaveLength(1);
    expect(adds(f.calls)).toHaveLength(2);
    // Los workers no cierran el run: lo hace el servicio.
    expect(f.calls.filter((c) => c.method === 'PATCH')).toEqual([]);

    await service.onComplete();
    const patches = f.calls.filter((c) => c.method === 'PATCH');
    expect(patches).toHaveLength(1);
    expect(patches[0]!.url).toContain('/test/Runs/77');
    expect(patches[0]!.body).toEqual({ state: 'Completed' });
    expect(existsSync(dirname(registry!))).toBe(false);
  });

  it('onComplete deja InProgress los runs que un worker usó y no confirmó, y cierra los confirmados', async () => {
    captureLogs();
    const cwd = suiteDir();
    const f = fakeFetch();
    const env: NodeJS.ProcessEnv = { AZURE_TESTRUNS: 'on', AZURE_DEVOPS_PAT: 'x' };
    const service = new AzureTestRunsService({ _env: env, _cwd: cwd, _fetchImpl: f.impl });
    service.onPrepare();
    const reg = new FileRegistry(env.AZURE_TESTRUNS_REGISTRY!);
    await reg.getOrCreate(1, async () => 101);
    await reg.getOrCreate(2, async () => 102);
    // El plan 2 tiene pendientes (o falló la confirmación): no se confirma.
    await reg.markClean(1);
    await service.onComplete();
    const patched = f.calls.filter((c) => c.method === 'PATCH').map((c) => c.url);
    expect(patched).toHaveLength(1);
    expect(patched[0]).toContain('/test/Runs/101');
    expect(logs.join('\n')).toContain('102');
    expect(logs.join('\n')).toContain('publish-pending');
  });

  it('un worker que usó el run y murió sin confirmar: el run queda InProgress aunque otro confirme', async () => {
    captureLogs();
    const cwd = suiteDir();
    const f = fakeFetch();
    const env: NodeJS.ProcessEnv = { AZURE_TESTRUNS: 'on', AZURE_DEVOPS_PAT: 'x' };
    const service = new AzureTestRunsService({ _env: env, _cwd: cwd, _fetchImpl: f.impl });
    service.onPrepare();
    const alive = new FileRegistry(env.AZURE_TESTRUNS_REGISTRY!, { workerId: 'vivo' });
    const crashed = new FileRegistry(env.AZURE_TESTRUNS_REGISTRY!, { workerId: 'caido' });
    await alive.getOrCreate(1, async () => 101);
    await crashed.getOrCreate(1, async () => 999);
    await alive.markClean(1);
    await service.onComplete();
    expect(f.calls.filter((c) => c.method === 'PATCH')).toEqual([]);
    expect(logs.join('\n')).toContain('el run 101 queda InProgress porque 1 worker(s) no confirmaron');
  });

  it('onPrepare fija AZURE_TESTRUNS_STAMP: los dos workers usan el mismo nombre y comentario de run', async () => {
    captureLogs();
    delete process.env.AZURE_TESTRUNS_REGISTRY;
    const cwd = suiteDir();
    const f = fakeFetch();
    const env: NodeJS.ProcessEnv = { AZURE_TESTRUNS: 'on', AZURE_DEVOPS_PAT: 'x' };
    const service = new AzureTestRunsService({ _env: env, _cwd: cwd, _fetchImpl: f.impl });
    service.onPrepare();
    const stamp = env.AZURE_TESTRUNS_STAMP;
    expect(stamp).toMatch(/^\d{4}-\d{2}-\d{2}T/);
    expect(process.env.AZURE_TESTRUNS_STAMP).toBe(stamp);
    // Sin registro compartido cada worker crea su run, pero con el mismo comentario.
    const w1 = make(cwd, { ...env, AZURE_TESTRUNS_REGISTRY: registryFile() }, f);
    const w2 = make(cwd, { ...env, AZURE_TESTRUNS_REGISTRY: registryFile() }, f);
    startRunner(w1);
    startRunner(w2);
    scenario(w1, 'Login', tags, [{ title: 'a', state: 'pass' }]);
    scenario(w2, 'Login', tags, [{ title: 'a', state: 'pass' }]);
    await Promise.all([endRunner(w1), endRunner(w2)]);
    const bodies = created(f.calls).map((c) => c.body as { name: string; comment: string });
    expect(bodies).toHaveLength(2);
    expect(bodies[0]!.comment).toBe(`[azure-testruns:live-${stamp}]`);
    expect(bodies[1]).toEqual(bodies[0]);
    await service.onComplete();
    expect(env.AZURE_TESTRUNS_STAMP).toBeUndefined();
    expect(process.env.AZURE_TESTRUNS_STAMP).toBeUndefined();
  });

  it('onComplete no lanza sin PAT ni con Azure caído', async () => {
    captureLogs();
    const cwd = suiteDir();
    const env: NodeJS.ProcessEnv = { AZURE_TESTRUNS: 'on' };
    const failing = (async () => new Response('boom', { status: 400 })) as unknown as typeof fetch;
    const s1 = new AzureTestRunsService({ _env: env, _cwd: cwd, _fetchImpl: failing });
    s1.onPrepare();
    await new FileRegistry(env.AZURE_TESTRUNS_REGISTRY!).getOrCreate(1, async () => 5);
    await expect(s1.onComplete()).resolves.toBeUndefined();

    const env2: NodeJS.ProcessEnv = { AZURE_TESTRUNS: 'on', AZURE_DEVOPS_PAT: 'x' };
    const s2 = new AzureTestRunsService({ _env: env2, _cwd: cwd, _fetchImpl: failing });
    s2.onPrepare();
    await new FileRegistry(env2.AZURE_TESTRUNS_REGISTRY!).getOrCreate(1, async () => 5);
    await expect(s2.onComplete()).resolves.toBeUndefined();
    expect(logs.join('\n')).not.toContain('"x"');
  });
});
