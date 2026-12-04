import { describe, expect, it } from 'vitest';
import { combineByCase, fingerprint } from '../../src/allure/combine.js';
import type { NormalizedResult } from '../../src/allure/reader.js';

const mk = (over: Partial<NormalizedResult>): NormalizedResult => ({
  uuid: 'u1',
  historyId: 'h1',
  name: 'Escenario',
  tags: ['plan-1', 'suite-2', 'tc-3'],
  outcome: 'Passed',
  start: 100,
  stop: 200,
  failedSteps: [],
  ...over,
});

describe('combineByCase', () => {
  it('los resultados sin tags quedan en unlinked', () => {
    const { cases, unlinked } = combineByCase([mk({ tags: [] })]);
    expect(cases).toHaveLength(0);
    expect(unlinked).toHaveLength(1);
  });
  it('un resultado pasado produce un caso sin comentario', () => {
    const { cases } = combineByCase([mk({})]);
    expect(cases).toHaveLength(1);
    expect(cases[0]).toMatchObject({ link: { planId: 1, suiteId: 2, testCaseId: 3 }, outcome: 'Passed', comment: '', uuids: ['u1'] });
  });
  it('passed + failed del mismo TC dan un caso Failed con comentario de 2 líneas', () => {
    const { cases } = combineByCase([
      mk({ uuid: 'a', name: 'Uno', start: 100, stop: 150 }),
      mk({ uuid: 'b', name: 'Dos', outcome: 'Failed', start: 120, stop: 300, errorMessage: 'boom', stackTrace: 'st', screenshot: '/x.png' }),
    ]);
    expect(cases).toHaveLength(1);
    const c = cases[0]!;
    expect(c.outcome).toBe('Failed');
    expect(c.comment.split('\n')).toEqual(['Passed · Uno', 'Failed · Dos']);
    expect(c).toMatchObject({ start: 100, stop: 300, errorMessage: 'boom', stackTrace: 'st', screenshot: '/x.png' });
    expect(c.uuids).toEqual(['a', 'b']);
  });
  it('sin fallos ni pasados toma el primero', () => {
    const { cases } = combineByCase([mk({ outcome: 'NotExecuted' })]);
    expect(cases[0]!.outcome).toBe('NotExecuted');
  });
});

describe('fingerprint', () => {
  const a = mk({ uuid: 'a' });
  const b = mk({ uuid: 'b' });
  it('es igual con otro orden y distinto con otra configuración', () => {
    expect(fingerprint([a, b], 'cfg')).toBe(fingerprint([b, a], 'cfg'));
    expect(fingerprint([a, b], 'cfg')).not.toBe(fingerprint([a, b], 'otra'));
    expect(fingerprint([a, b], 'cfg')).toMatch(/^[0-9a-f]{16}$/);
  });

describe('pasos fallidos', () => {
  it('un fallo único lleva los pasos fallidos en el comentario', () => {
    const { cases } = combineByCase([mk({ outcome: 'Failed', failedSteps: ['Cuando pulso', 'Entonces veo'] })]);
    expect(cases[0]!.failedSteps).toEqual(['Cuando pulso', 'Entonces veo']);
    expect(cases[0]!.comment).toBe('Pasos fallidos: Cuando pulso; Entonces veo');
  });
  it('con varios resultados se suman las líneas por resultado y los pasos fallidos', () => {
    const { cases } = combineByCase([
      mk({ uuid: 'a', name: 'Uno' }),
      mk({ uuid: 'b', name: 'Dos', outcome: 'Failed', failedSteps: ['Paso X'] }),
    ]);
    expect(cases[0]!.comment).toBe('Passed · Uno\nFailed · Dos\nPasos fallidos: Paso X');
  });
});
});
