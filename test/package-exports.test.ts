import { existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

// Playwright resuelve los reporters con require.resolve(id, { paths: [rootDir] }) y las suites son CommonJS.
const repo = resolve(import.meta.dirname, '..');
const built = existsSync(join(repo, 'dist', 'adapters', 'playwright.js'));

describe.skipIf(!built)('paquete compilado cargado desde una suite CommonJS', () => {
  let fixture: string;
  let req: NodeJS.Require;

  beforeAll(() => {
    fixture = mkdtempSync(join(tmpdir(), 'cjs-suite-'));
    writeFileSync(join(fixture, 'package.json'), JSON.stringify({ name: 'suite', type: 'commonjs' }));
    mkdirSync(join(fixture, 'node_modules'));
    symlinkSync(repo, join(fixture, 'node_modules', 'azure-testruns'), 'dir');
    req = createRequire(join(fixture, 'index.js'));
  });

  afterAll(() => rmSync(fixture, { recursive: true, force: true }));

  it.each(['azure-testruns/playwright', 'azure-testruns/wdio-reporter', 'azure-testruns/wdio-service'])(
    '%s se resuelve con require.resolve y require() devuelve la clase por defecto',
    (id) => {
      const path = req.resolve(id, { paths: [fixture] });
      expect(path.endsWith('.js')).toBe(true);
      const mod = req(id) as { default?: unknown };
      expect(typeof mod.default).toBe('function');
    },
  );

  it('azure-testruns (raíz) se resuelve y se carga sin ejecutar el CLI', () => {
    expect(req.resolve('azure-testruns', { paths: [fixture] }).endsWith('cli.js')).toBe(true);
    const mod = req('azure-testruns') as { main?: unknown };
    expect(typeof mod.main).toBe('function');
  });
});
