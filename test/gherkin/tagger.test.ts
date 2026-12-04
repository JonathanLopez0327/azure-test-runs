import { describe, expect, it } from 'vitest';
import { addTag } from '../../src/gherkin/tagger.js';

describe('addTag', () => {
  it('agrega al final de la línea de tags', () => {
    const c = 'Feature: x\n  @a @b\n  Scenario: s\n    Given y\n';
    expect(addTag(c, 3, 2, '@TC-9')).toBe('Feature: x\n  @a @b @TC-9\n  Scenario: s\n    Given y\n');
  });

  it('inserta una línea nueva con la misma sangría', () => {
    const c = 'Feature: x\n    Scenario: s\n      Given y\n';
    expect(addTag(c, 2, undefined, '@TC-9')).toBe('Feature: x\n    @TC-9\n    Scenario: s\n      Given y\n');
  });

  it('conserva CRLF y sangría de tabs', () => {
    const c = 'Feature: x\r\n\tScenario: s\r\n\t\tGiven y\r\n';
    expect(addTag(c, 2, undefined, '@TC-9')).toBe('Feature: x\r\n\t@TC-9\r\n\tScenario: s\r\n\t\tGiven y\r\n');
  });

  it('agrega al final de una línea de tags con CRLF', () => {
    const c = 'Feature: x\r\n  @a\r\n  Scenario: s\r\n';
    expect(addTag(c, 3, 2, '@TC-9')).toBe('Feature: x\r\n  @a @TC-9\r\n  Scenario: s\r\n');
  });

  it('inserta antes de un comentario final y conserva los espacios', () => {
    expect(addTag('F\n  @a @b # nota\n  Scenario: s\n', 3, 2, '@TC-9')).toBe('F\n  @a @b @TC-9 # nota\n  Scenario: s\n');
    expect(addTag('F\n  @a  \n  Scenario: s\n', 3, 2, '@TC-9')).toBe('F\n  @a @TC-9  \n  Scenario: s\n');
  });
});
