import { mkdtempSync, readdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { createLiveSetup } from '../../src/live/setup.js';

const SECRET = 'pat-super-secreto-123';

function dir(config?: string): string {
  const d = mkdtempSync(join(tmpdir(), 'live-setup-'));
  if (config !== undefined) writeFileSync(join(d, 'azure-testruns.config.json'), config);
  return d;
}

const validConfig = JSON.stringify({ organization: 'org', project: 'proj' });

describe('createLiveSetup', () => {
  it('sin AZURE_TESTRUNS=on devuelve null sin red ni archivos', () => {
    const cwd = dir(validConfig);
    const fetchImpl = vi.fn();
    const lines: string[] = [];
    for (const value of [undefined, 'off', '1']) {
      const env: NodeJS.ProcessEnv = { AZURE_DEVOPS_PAT: SECRET };
      if (value !== undefined) env.AZURE_TESTRUNS = value;
      expect(
        createLiveSetup({ cwd, env, packageName: 'pkg', log: (l) => lines.push(l), fetchImpl: fetchImpl as unknown as typeof fetch }),
      ).toBeNull();
    }
    expect(fetchImpl).not.toHaveBeenCalled();
    expect(lines).toEqual([]);
    expect(readdirSync(cwd)).toEqual(['azure-testruns.config.json']);
  });

  it('con on y sin PAT: sesión sin cliente y un aviso sin secretos', async () => {
    const lines: string[] = [];
    const fetchImpl = vi.fn();
    const session = createLiveSetup({
      cwd: dir(validConfig),
      env: { AZURE_TESTRUNS: 'on' },
      packageName: 'pkg',
      log: (l) => lines.push(l),
      fetchImpl: fetchImpl as unknown as typeof fetch,
    });
    expect(session).not.toBeNull();
    expect(session!.online).toBe(false);
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain('AZURE_DEVOPS_PAT');
    session!.onTestEnd({ title: 't', tags: ['@plan-1', '@suite-2', '@TC-3'], status: 'passed', start: 0, stop: 1, failedSteps: [] });
    const summary = await session!.finish();
    expect(summary.pendingCount).toBe(1);
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it('con config JSON inválido: sesión sin cliente y un aviso sin el PAT', () => {
    const lines: string[] = [];
    const session = createLiveSetup({
      cwd: dir('{ no es json'),
      env: { AZURE_TESTRUNS: 'on', AZURE_DEVOPS_PAT: SECRET },
      packageName: 'pkg',
      log: (l) => lines.push(l),
    });
    expect(session).not.toBeNull();
    expect(session!.online).toBe(false);
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain('no es un JSON válido');
    expect(lines.join('\n')).not.toContain(SECRET);
  });

  it('con config y PAT: sesión con cliente, nombre y comentario del run', async () => {
    const requests: { url: string; body?: string }[] = [];
    const fetchImpl = (async (url: string, init: RequestInit) => {
      requests.push({ url, body: init.body as string | undefined });
      if (url.includes('/wit/workitems?')) return new Response(JSON.stringify({ value: (new URL(url).searchParams.get('ids') ?? '').split(',').map((id) => ({ id: Number(id), rev: 1 })) }), { status: 200 });
      if (url.includes('/TestPoint')) return new Response(JSON.stringify({ value: [{ id: 30 }] }), { status: 200 });
      if (url.includes('test/runs?')) return new Response(JSON.stringify({ id: 5 }), { status: 200 });
      if (url.includes('/results?')) return new Response(JSON.stringify({ value: [{ id: 50 }] }), { status: 200 });
      return new Response('{}', { status: 200 });
    }) as unknown as typeof fetch;
    const session = createLiveSetup({
      cwd: dir(validConfig),
      env: { AZURE_TESTRUNS: 'on', AZURE_DEVOPS_PAT: SECRET, CI_PIPELINE_URL: 'https://ci/1' },
      packageName: 'pkg',
      log: () => undefined,
      fetchImpl,
    });
    expect(session!.online).toBe(true);
    session!.onTestEnd({ title: 't', tags: ['@plan-1', '@suite-2', '@TC-3'], status: 'passed', start: 0, stop: 1, failedSteps: [] });
    const summary = await session!.finish();
    expect(summary.pendingCount).toBe(0);
    const run = JSON.parse(requests.find((r) => r.url.includes('test/runs?'))!.body!) as { name: string; comment: string };
    expect(run.name).toMatch(/^pkg · Plan 1 · \d{4}-\d{2}-\d{2} \d{2}:\d{2}$/);
    expect(run.comment).toMatch(/^\[azure-testruns:live-[^\]]+\] https:\/\/ci\/1$/);
    expect(requests.at(-1)!.url).toContain('test/Runs/5?');
  });

  it('con AZURE_TESTRUNS_STAMP usa esa hora en el comentario del run (sin ella, la hora actual)', async () => {
    const comments: string[] = [];
    const fetchImpl = (async (url: string, init: RequestInit) => {
      if (url.includes('test/runs?')) {
        comments.push((JSON.parse(init.body as string) as { comment: string }).comment);
        return new Response(JSON.stringify({ id: 5 }), { status: 200 });
      }
      if (url.includes('/wit/workitems?')) return new Response(JSON.stringify({ value: (new URL(url).searchParams.get('ids') ?? '').split(',').map((id) => ({ id: Number(id), rev: 1 })) }), { status: 200 });
      if (url.includes('/TestPoint')) return new Response(JSON.stringify({ value: [{ id: 30 }] }), { status: 200 });
      if (url.includes('/results?')) return new Response(JSON.stringify({ value: [{ id: 50 }] }), { status: 200 });
      return new Response('{}', { status: 200 });
    }) as unknown as typeof fetch;
    const run = async (env: NodeJS.ProcessEnv) => {
      const session = createLiveSetup({
        cwd: dir(validConfig),
        env: { AZURE_TESTRUNS: 'on', AZURE_DEVOPS_PAT: SECRET, ...env },
        packageName: 'pkg',
        log: () => undefined,
        fetchImpl,
        now: () => new Date('2026-12-04T15:00:00.000Z'),
      });
      session!.onTestEnd({ title: 't', tags: ['@plan-1', '@suite-2', '@TC-3'], status: 'passed', start: 0, stop: 1, failedSteps: [] });
      await session!.finish();
    };
    await run({ AZURE_TESTRUNS_STAMP: '2026-12-04T10:00:00.000Z' });
    await run({});
    await run({ AZURE_TESTRUNS_STAMP: 'no-es-fecha' });
    expect(comments).toEqual([
      '[azure-testruns:live-2026-12-04T10:00:00.000Z]',
      '[azure-testruns:live-2026-12-04T15:00:00.000Z]',
      '[azure-testruns:live-2026-12-04T15:00:00.000Z]',
    ]);
  });
});
