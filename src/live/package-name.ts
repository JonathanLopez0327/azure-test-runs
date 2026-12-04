import { readFileSync } from 'node:fs';
import { join } from 'node:path';

export function readPackageName(cwd: string): string {
  try {
    const pkg = JSON.parse(readFileSync(join(cwd, 'package.json'), 'utf8')) as { name?: unknown };
    return typeof pkg.name === 'string' && pkg.name ? pkg.name : 'suite';
  } catch {
    return 'suite';
  }
}
