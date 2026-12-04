import { describe, expect, it } from 'vitest';
import { fileURLToPath } from 'node:url';
import { scanFeatures } from '../../src/gherkin/scanner.js';

const dir = fileURLToPath(new URL('../fixtures/features', import.meta.url));

describe('scanFeatures', () => {
  const all = scanFeatures(dir);
  const basic = all.filter((s) => s.file.endsWith('basic.feature'));

  it('escanea escenarios y outlines', () => {
    expect(basic).toHaveLength(3);
    const outline = basic[2]!;
    expect(outline.isOutline).toBe(true);
    expect(outline.examples[0]!.rows).toHaveLength(2);
    expect(outline.examples[0]!.header).toEqual(['user']);
  });

  it('hereda tags del feature y reporta tagLine', () => {
    expect(basic[0]!.tags).toEqual(['plan-1', 'suite-2', 'tc-5']);
    expect(basic[0]!.tagLine).toBe(7);
    expect(basic[0]!.line).toBe(8);
    expect(basic[1]!.tags).toEqual(['plan-1', 'suite-2']);
    expect(basic[1]!.tagLine).toBeUndefined();
  });

  it('expone solo los tags propios del escenario en ownTags', () => {
    expect(basic[0]!.ownTags).toEqual(['tc-5']);
    expect(basic[1]!.ownTags).toEqual([]);
  });

  it('incluye el Background al inicio de los pasos', () => {
    expect(basic[0]!.steps.map((s) => s.text)).toEqual(['que abro la app', 'entro', 'veo el menu']);
    expect(basic[0]!.steps[0]).toMatchObject({ keyword: 'Given', type: 'Context' });
    expect(basic[0]!.steps[2]).toMatchObject({ keyword: 'Then', type: 'Outcome' });
  });

  it('escanea features en español', () => {
    const es = all.filter((s) => s.file.endsWith('spanish.feature'));
    expect(es).toHaveLength(1);
    expect(es[0]!.name).toBe('Entrar');
    expect(es[0]!.steps[0]).toMatchObject({ keyword: 'Dado', type: 'Context' });
  });

  it('combina el Background del feature y el de la regla', () => {
    const r = all.filter((s) => s.file.endsWith('rule.feature'));
    expect(r).toHaveLength(1);
    expect(r[0]!.steps.map((s) => s.text)).toEqual(['fondo del feature', 'fondo de la regla', 'actuo']);
  });
});
