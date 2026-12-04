import { existsSync, mkdtempSync, readFileSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { FileRegistry } from '../../src/live/file-registry.js';

function registryPath(): string {
  return join(mkdtempSync(join(tmpdir(), 'file-registry-')), 'runs.json');
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

describe('FileRegistry', () => {
  it('dos instancias en paralelo sobre el mismo archivo: create corre una sola vez', async () => {
    const path = registryPath();
    const a = new FileRegistry(path);
    const b = new FileRegistry(path);
    let calls = 0;
    const create = async () => {
      calls++;
      await sleep(30);
      return 77;
    };
    const [ra, rb] = await Promise.all([a.getOrCreate(1, create), b.getOrCreate(1, create)]);
    expect(calls).toBe(1);
    expect(ra).toBe(77);
    expect(rb).toBe(77);
    expect(existsSync(`${path}.lock`)).toBe(false);
    expect(await new FileRegistry(path).list()).toEqual([{ planId: 1, runId: 77, pending: false }]);
  });

  it('planes distintos tienen runs distintos', async () => {
    const path = registryPath();
    const r = new FileRegistry(path);
    expect(await r.getOrCreate(1, async () => 10)).toBe(10);
    expect(await r.getOrCreate(2, async () => 20)).toBe(20);
    expect(await r.getOrCreate(1, async () => 99)).toBe(10);
    expect((await r.list()).sort((x, y) => x.planId - y.planId)).toEqual([
      { planId: 1, runId: 10, pending: false },
      { planId: 2, runId: 20, pending: false },
    ]);
  });

  it('una creación fallida no queda guardada y suelta el bloqueo', async () => {
    const path = registryPath();
    const r = new FileRegistry(path);
    await expect(
      r.getOrCreate(1, async () => {
        throw new Error('azure caído');
      }),
    ).rejects.toThrow('azure caído');
    expect(existsSync(`${path}.lock`)).toBe(false);
    expect(await r.getOrCreate(1, async () => 5)).toBe(5);
  });

  it('markPending desde otra instancia se ve en list', async () => {
    const path = registryPath();
    await new FileRegistry(path).getOrCreate(3, async () => 30);
    await new FileRegistry(path).markPending(3);
    expect(await new FileRegistry(path).list()).toEqual([{ planId: 3, runId: 30, pending: true }]);
  });

  it('un bloqueo viejo (más de 30 s) se descarta', async () => {
    const path = registryPath();
    writeFileSync(`${path}.lock`, '');
    const old = new Date(Date.now() - 31_000);
    utimesSync(`${path}.lock`, old, old);
    expect(await new FileRegistry(path).getOrCreate(1, async () => 8)).toBe(8);
    expect(existsSync(`${path}.lock`)).toBe(false);
  });

  it('un bloqueo vigente que no se suelta termina en error tras el tope', async () => {
    const path = registryPath();
    writeFileSync(`${path}.lock`, '');
    const r = new FileRegistry(path, { lockTimeoutMs: 200 });
    await expect(r.getOrCreate(1, async () => 1)).rejects.toThrow(/bloqueo/);
    expect(existsSync(`${path}.lock`)).toBe(true);
  });

  it('el archivo guarda solo ids (sin PAT ni otros datos)', async () => {
    const path = registryPath();
    await new FileRegistry(path).getOrCreate(1, async () => 77);
    expect(JSON.parse(readFileSync(path, 'utf8'))).toEqual({ runs: { '1': 77 }, pending: [] });
  });
});
