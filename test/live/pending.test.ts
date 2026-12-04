import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { readPendingFiles, writePending, type PendingFile } from '../../src/live/pending.js';

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'pending-'));
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

const sample = (): PendingFile => ({
  version: 1,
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
      outcome: 'Passed',
      startedDate: '2026-12-04T10:00:00.000Z',
      completedDate: '2026-12-04T10:00:02.000Z',
      durationInMs: 2000,
    },
  ],
});

describe('pending', () => {
  it('ida y vuelta: crea la carpeta, nombra el archivo y lo vuelve a leer', () => {
    const target = join(dir, 'sub', 'pendientes');
    const path = writePending(target, sample());
    expect(path.startsWith(target)).toBe(true);
    expect(path).toMatch(/2026-12-04T10-20-30\.000Z-\d+\.json$/);
    const read = readPendingFiles(target, () => undefined);
    expect(read).toEqual([{ path, file: sample() }]);
  });

  it('el JSON escrito no contiene el PAT', () => {
    const pat = 'super-secret-pat';
    const path = writePending(dir, sample());
    expect(readFileSync(path, 'utf8')).not.toContain(pat);
  });

  it('dos escrituras con el mismo createdAt no se pisan', () => {
    const a = writePending(dir, sample());
    const b = writePending(dir, sample());
    expect(a).not.toBe(b);
    expect(readPendingFiles(dir, () => undefined)).toHaveLength(2);
  });

  it('carpeta inexistente: lista vacía', () => {
    expect(readPendingFiles(join(dir, 'no-existe'), () => undefined)).toEqual([]);
  });

  it('ignora y avisa los archivos inválidos', () => {
    writeFileSync(join(dir, 'roto.json'), '{no es json');
    writeFileSync(join(dir, 'otro.json'), JSON.stringify({ version: 2, results: [] }));
    writeFileSync(join(dir, 'nota.txt'), 'hola');
    const good = writePending(dir, sample());
    const warnings: string[] = [];
    const read = readPendingFiles(dir, (m) => warnings.push(m));
    expect(read.map((r) => r.path)).toEqual([good]);
    expect(warnings).toHaveLength(2);
    expect(warnings.join('\n')).toContain('roto.json');
  });
});
