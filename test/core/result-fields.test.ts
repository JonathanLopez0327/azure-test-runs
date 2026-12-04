import { describe, expect, it } from 'vitest';
import { limitResultText, truncate } from '../../src/core/result-fields.js';

describe('truncate', () => {
  it('recorta al máximo y termina en …', () => {
    const out = truncate('x'.repeat(5000), 1000);
    expect(out.length).toBe(1000);
    expect(out.endsWith('…')).toBe(true);
  });
  it('no toca textos cortos', () => {
    expect(truncate('hola', 10)).toBe('hola');
  });
});

describe('limitResultText', () => {
  it('aplica 4000 al mensaje y 1000 a stack y comentario', () => {
    const r = limitResultText({
      errorMessage: 'e'.repeat(5000),
      stackTrace: 's'.repeat(5000),
      comment: 'c'.repeat(5000),
    });
    expect(r.errorMessage?.length).toBe(4000);
    expect(r.stackTrace?.length).toBe(1000);
    expect(r.comment?.length).toBe(1000);
  });
  it('omite los campos ausentes', () => {
    expect(limitResultText({})).toEqual({});
  });
});
