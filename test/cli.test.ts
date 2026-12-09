import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cpSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { main } from '../src/cli.js';
import { writePending } from '../src/live/pending.js';

const allure = fileURLToPath(new URL('./fixtures/allure-playwright', import.meta.url));
const features = fileURLToPath(new URL('./fixtures/features', import.meta.url));
const PAT = 'super-secret-pat';

let cwd: string;
let lines: string[];
const log = (l: string): void => void lines.push(l);
const text = (): string => lines.join('\n');

beforeEach(() => {
  cwd = mkdtempSync(join(tmpdir(), 'cli-'));
  writeFileSync(join(cwd, 'azure-testruns.config.json'), JSON.stringify({ organization: 'org', project: 'proj' }));
  writeFileSync(join(cwd, 'package.json'), JSON.stringify({ name: 'mi-suite' }));
  lines = [];
});
afterEach(() => rmSync(cwd, { recursive: true, force: true }));

describe('cli', () => {
  it('sin PAT devuelve 1 y no llama a fetch', async () => {
    const fetchImpl = vi.fn();
    const code = await main(['publish', 'x'], { env: {}, cwd, log, fetchImpl: fetchImpl as unknown as typeof fetch });
    expect(code).toBe(1);
    expect(text()).toContain('Falta la variable de entorno AZURE_DEVOPS_PAT.');
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it('publish --dry-run devuelve 0', async () => {
    const fetchImpl = vi.fn(async () => new Response(JSON.stringify({ value: [{ id: 7, configuration: { name: 'Default' } }] }), { status: 200 }));
    const code = await main(['publish', allure, '--dry-run'], {
      env: { AZURE_DEVOPS_PAT: PAT },
      cwd,
      log,
      fetchImpl: fetchImpl as unknown as typeof fetch,
    });
    expect(code).toBe(0);
    expect(text()).toContain('dry-run');
  });

  it('sync-cases sin --apply informa cuántos casos crearía', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'cli-feat-'));
    cpSync(features, dir, { recursive: true });
    const fetchImpl = vi.fn(async () => new Response(JSON.stringify({ value: [] }), { status: 200 }));
    const code = await main(['sync-cases', dir], {
      env: { AZURE_DEVOPS_PAT: PAT },
      cwd,
      log,
      fetchImpl: fetchImpl as unknown as typeof fetch,
    });
    rmSync(dir, { recursive: true, force: true });
    expect(code).toBe(0);
    expect(text()).toMatch(/crearía: [1-9]/);
  });

  it('sync-cases sin --apply no exige el PAT ni llama a fetch', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'cli-feat-'));
    cpSync(features, dir, { recursive: true });
    const fetchImpl = vi.fn();
    const code = await main(['sync-cases', dir], { env: {}, cwd, log, fetchImpl: fetchImpl as unknown as typeof fetch });
    rmSync(dir, { recursive: true, force: true });
    expect(code).toBe(0);
    expect(text()).not.toContain('AZURE_DEVOPS_PAT');
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it('sync-cases --apply sin PAT devuelve 1', async () => {
    const code = await main(['sync-cases', features, '--apply'], { env: {}, cwd, log });
    expect(code).toBe(1);
    expect(text()).toContain('AZURE_DEVOPS_PAT');
  });

  it('comando desconocido devuelve 1 con la ayuda', async () => {
    expect(await main(['nada'], { env: {}, cwd, log })).toBe(1);
    expect(text()).toContain('Uso:');
  });

  it('--help devuelve 0', async () => {
    expect(await main(['--help'], { env: {}, cwd, log })).toBe(0);
    expect(text()).toContain('publish');
    expect(text()).toContain('sync-cases');
  });

  it('un 401 de Azure devuelve 1 sin filtrar el PAT', async () => {
    const fetchImpl = vi.fn(async () => new Response('no autorizado', { status: 401 }));
    const code = await main(['publish', allure], {
      env: { AZURE_DEVOPS_PAT: PAT },
      cwd,
      log,
      fetchImpl: fetchImpl as unknown as typeof fetch,
    });
    expect(code).toBe(1);
    expect(text()).toContain('401');
    expect(text()).not.toContain(PAT);
  });

  describe('publish-pending', () => {
    const pendingFile = () => ({
      version: 1 as const,
      createdAt: '2026-12-04T10:20:30.000Z',
      packageName: 'mi-suite',
      runComment: '[azure-testruns:live-x]',
      runs: [{ planId: 1, runId: 100, name: 'run' }],
      results: [
        {
          planId: 1,
          suiteId: 11,
          testCaseId: 101,
          testCaseTitle: 'Caso',
          outcome: 'Passed' as const,
          startedDate: '2026-12-04T10:00:00.000Z',
          completedDate: '2026-12-04T10:00:02.000Z',
          durationInMs: 2000,
        },
      ],
    });

    it('sin carpeta de pendientes devuelve 0 con el mensaje y sin llamar a fetch', async () => {
      const fetchImpl = vi.fn();
      const code = await main(['publish-pending'], {
        env: { AZURE_DEVOPS_PAT: PAT },
        cwd,
        log,
        fetchImpl: fetchImpl as unknown as typeof fetch,
      });
      expect(code).toBe(0);
      expect(text()).toBe('No hay resultados pendientes.');
      expect(fetchImpl).not.toHaveBeenCalled();
    });

    it('con pendientes y sin PAT devuelve 1 sin llamar a fetch', async () => {
      writePending(join(cwd, 'azure-testruns-pending'), pendingFile());
      const fetchImpl = vi.fn();
      const code = await main(['publish-pending'], { env: {}, cwd, log, fetchImpl: fetchImpl as unknown as typeof fetch });
      expect(code).toBe(1);
      expect(text()).toContain('AZURE_DEVOPS_PAT');
      expect(fetchImpl).not.toHaveBeenCalled();
    });

    it('sube los pendientes, borra el archivo y devuelve 0; --dir cambia la carpeta', async () => {
      const dir = join(cwd, 'otra');
      const path = writePending(dir, pendingFile());
      const fetchImpl = vi.fn(async (url: string | URL | Request, init?: RequestInit) =>
        String(url).includes('/wit/workitems?')
          ? new Response(JSON.stringify({ value: [{ id: 101, rev: 1 }] }), { status: 200 })
          : String(url).includes('/TestPoint')
            ? new Response(JSON.stringify({ value: [{ id: 1010 }] }), { status: 200 })
            : init?.method === 'POST'
            ? new Response(JSON.stringify({ value: [{ id: 5 }] }), { status: 200 })
            : new Response('{}', { status: 200 }),
      );
      const code = await main(['publish-pending', '--dir', dir], {
        env: { AZURE_DEVOPS_PAT: PAT },
        cwd,
        log,
        fetchImpl: fetchImpl as unknown as typeof fetch,
      });
      expect(code).toBe(0);
      expect(existsSync(path)).toBe(false);
      expect(text()).not.toContain(PAT);
    });

    it('si quedó algo sin subir devuelve 1', async () => {
      writePending(join(cwd, 'azure-testruns-pending'), pendingFile());
      const fetchImpl = vi.fn(async () => new Response('caído', { status: 503 }));
      const code = await main(['publish-pending'], {
        env: { AZURE_DEVOPS_PAT: PAT },
        cwd,
        log,
        fetchImpl: fetchImpl as unknown as typeof fetch,
      });
      expect(code).toBe(1);
      expect(text()).not.toContain(PAT);
    });
  
    it('solo archivos inválidos: mensaje distinto y 1', async () => {
      const dir = join(cwd, 'azure-testruns-pending');
      mkdirSync(dir);
      writeFileSync(join(dir, 'roto.json'), '{x');
      const code = await main(['publish-pending'], { env: { AZURE_DEVOPS_PAT: PAT }, cwd, log });
      expect(code).toBe(1);
      expect(text()).toContain('inválido');
      expect(text()).not.toContain('No hay resultados pendientes.');
    });
  });
});
