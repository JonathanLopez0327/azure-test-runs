import { describe, expect, it } from 'vitest';
import { normalizeTag, resolveLink } from '../src/links.js';

describe('links', () => {
  it('normaliza quitando @ y pasando a minúsculas', () => {
    expect(normalizeTag('@TC-3')).toBe('tc-3');
  });
  it('resuelve plan, suite y caso', () => {
    expect(resolveLink(['@plan-1', 'suite-2', '@TC-3'])).toEqual({ planId: 1, suiteId: 2, testCaseId: 3 });
  });
  it('el último plan/suite gana', () => {
    expect(resolveLink(['Plan-1', '@suite-2', '@suite-9', 'tc-3'])?.suiteId).toBe(9);
  });
  it('devuelve null si falta alguno', () => {
    expect(resolveLink(['@plan-1', '@suite-2'])).toBeNull();
    expect(resolveLink([])).toBeNull();
  });
});
