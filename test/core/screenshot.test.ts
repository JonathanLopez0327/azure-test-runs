import { mkdirSync, mkdtempSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { safeScreenshot } from '../../src/core/screenshot.js';

const PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.from('datos')]);

function setup(): { root: string; outside: string } {
  const base = mkdtempSync(join(tmpdir(), 'shot-'));
  const root = join(base, 'root');
  const outside = join(base, 'outside');
  mkdirSync(root);
  mkdirSync(outside);
  return { root, outside };
}

describe('safeScreenshot', () => {
  it('acepta una ruta relativa dentro de root', () => {
    const { root } = setup();
    writeFileSync(join(root, 'a.png'), PNG);
    expect(safeScreenshot(root, 'a.png')).toMatch(/a\.png$/);
  });
  it('rechaza .. y archivos que no son PNG', () => {
    const { root, outside } = setup();
    writeFileSync(join(outside, 'o.png'), PNG);
    writeFileSync(join(root, 'x.png'), 'no es png');
    expect(safeScreenshot(root, '../outside/o.png')).toBeUndefined();
    expect(safeScreenshot(root, 'x.png')).toBeUndefined();
  });
  it('rechaza una ruta absoluta fuera de root', () => {
    const { root, outside } = setup();
    writeFileSync(join(outside, 'o.png'), PNG);
    expect(safeScreenshot(root, '/abs/fuera.png')).toBeUndefined();
    expect(safeScreenshot(root, join(outside, 'o.png'))).toBeUndefined();
  });
  it('acepta una ruta absoluta dentro de root', () => {
    const { root } = setup();
    const file = join(root, 'in.png');
    writeFileSync(file, PNG);
    expect(safeScreenshot(root, file)).toMatch(/in\.png$/);
  });
  it('rechaza un enlace simbólico que escapa de root', () => {
    const { root, outside } = setup();
    writeFileSync(join(outside, 'o.png'), PNG);
    symlinkSync(join(outside, 'o.png'), join(root, 'link.png'));
    expect(safeScreenshot(root, join(root, 'link.png'))).toBeUndefined();
    expect(safeScreenshot(root, 'link.png')).toBeUndefined();
  });
});
