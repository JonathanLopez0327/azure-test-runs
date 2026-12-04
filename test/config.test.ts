import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { loadConfig, MissingPatError, readPat } from '../src/config.js';

function tempDir(): string {
  return mkdtempSync(join(tmpdir(), 'azure-testruns-'));
}

describe('loadConfig', () => {
  it('lee azure-testruns.config.json', () => {
    const dir = tempDir();
    writeFileSync(
      join(dir, 'azure-testruns.config.json'),
      JSON.stringify({ organization: 'o', project: 'p', areaPath: 'p\\a', automatedTestType: 'Playwright' }),
    );
    expect(loadConfig(dir)).toEqual({
      organization: 'o',
      project: 'p',
      areaPath: 'p\\a',
      automatedTestType: 'Playwright',
    });
  });

  it('falla si no existe el archivo', () => {
    expect(() => loadConfig(tempDir())).toThrow(/azure-testruns\.config\.json/);
  });

  it('falla si falta organization o project', () => {
    const dir = tempDir();
    writeFileSync(join(dir, 'azure-testruns.config.json'), JSON.stringify({ organization: 'o' }));
    expect(() => loadConfig(dir)).toThrow(/project/);
  });
});

describe('readPat', () => {
  it('lanza MissingPatError si falta', () => {
    expect(() => readPat({})).toThrow(MissingPatError);
    expect(() => readPat({})).toThrow('Falta la variable de entorno AZURE_DEVOPS_PAT.');
  });

  it('devuelve el valor', () => {
    expect(readPat({ AZURE_DEVOPS_PAT: 'x' })).toBe('x');
  });
});
