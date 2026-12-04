import { existsSync, mkdtempSync, writeFileSync } from 'node:fs';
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
