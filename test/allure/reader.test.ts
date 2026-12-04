import { copyFileSync, existsSync, mkdirSync, mkdtempSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { readAllureResults } from '../../src/allure/reader.js';

const pw = new URL('../fixtures/allure-playwright', import.meta.url).pathname;
const wdio = new URL('../fixtures/allure-wdio', import.meta.url).pathname;

describe('readAllureResults', () => {
  it('lee solo los result.json de Playwright', () => {
    const results = readAllureResults([pw]);
    expect(results).toHaveLength(3);
    const passed = results.find((r) => r.outcome === 'Passed')!;
    expect(passed.tags).toEqual(['ui', 'plan-10', 'suite-20', 'tc-30']);
    expect(results.find((r) => r.outcome === 'NotExecuted')).toBeDefined();
  });
  it('el fallido trae error, pasos fallidos y captura existente', () => {
    const failed = readAllureResults([pw]).find((r) => r.outcome === 'Failed')!;
    expect(failed.errorMessage).toContain('TimeoutError');
    expect(failed.stackTrace).toContain('base.page.ts');
    expect(failed.failedSteps).toEqual(['Cuando busco un producto']);
    expect(failed.screenshot).toBeDefined();
    expect(existsSync(failed.screenshot!)).toBe(true);
  });
  it('lee WebdriverIO y mapea broken a Failed', () => {
    const results = readAllureResults([wdio]);
    expect(results.map((r) => r.outcome).sort()).toEqual(['Failed', 'Passed']);
    expect(results[0]!.tags).toContain('plan-10');
  });
  it('por historyId repetido se queda con el de mayor stop', () => {
    const dir = mkdtempSync(join(tmpdir(), 'allure-'));
    const mk = (uuid: string, stop: number) =>
      writeFileSync(
        join(dir, `${uuid}-result.json`),
        JSON.stringify({ uuid, name: 'x', historyId: 'h', status: 'passed', labels: [], start: 1, stop }),
      );
    mk('a', 10);
    mk('b', 20);
    const results = readAllureResults([dir]);
    expect(results).toHaveLength(1);
    expect(results[0]!.uuid).toBe('b');
  });
});

describe('captura de pantalla segura', () => {
  const png = join(pw, '22222222-2222-4222-8222-222222222222-attachment.png');
  function read(source: string, prepare?: (dir: string) => void): string | undefined {
    const dir = mkdtempSync(join(tmpdir(), 'shot-'));
    prepare?.(dir);
    writeFileSync(
      join(dir, 'x-result.json'),
      JSON.stringify({ uuid: 'x', name: 'x', status: 'failed', attachments: [{ source, type: 'image/png' }] }),
    );
    return readAllureResults([dir])[0]!.screenshot;
  }
  it('rechaza un source con ..', () => {
    expect(read('../secreto.png', (d) => copyFileSync(png, join(d, '..', 'secreto.png')))).toBeUndefined();
  });
  it('rechaza un source absoluto', () => {
    expect(read(png)).toBeUndefined();
  });
  it('rechaza un archivo .png que no es PNG', () => {
    expect(read('falso.png', (d) => writeFileSync(join(d, 'falso.png'), 'no soy png'))).toBeUndefined();
  });
  it('rechaza un enlace simbólico que sale del directorio', () => {
    expect(
      read('link.png', (d) => {
        mkdirSync(join(d, 'sub'));
        symlinkSync(png, join(d, 'link.png'));
      }),
    ).toBeUndefined();
  });
  it('acepta un PNG válido dentro del directorio', () => {
    expect(read('ok.png', (d) => copyFileSync(png, join(d, 'ok.png')))).toMatch(/ok\.png$/);
  });

describe('entradas inválidas', () => {
  it('omite un result.json malformado con una advertencia que nombra el archivo', () => {
    const dir = mkdtempSync(join(tmpdir(), 'rd-'));
    writeFileSync(join(dir, 'roto-result.json'), '{no es json');
    writeFileSync(join(dir, 'ok-result.json'), JSON.stringify({ uuid: 'u', name: 'n', status: 'passed' }));
    const warnings: string[] = [];
    const results = readAllureResults([dir], (m) => warnings.push(m));
    expect(results).toHaveLength(1);
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain('roto-result.json');
  });
  it('una carpeta inexistente lanza un error que la nombra', () => {
    expect(() => readAllureResults(['/no/existe/allure'])).toThrow(/\/no\/existe\/allure/);
  });
});
});
