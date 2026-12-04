import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

export interface ToolConfig {
  organization: string;
  project: string;
  areaPath?: string;
  automatedTestType?: 'Playwright' | 'WebdriverIO';
}

export const CONFIG_FILE = 'azure-testruns.config.json';

export class MissingPatError extends Error {
  constructor() {
    super('Falta la variable de entorno AZURE_DEVOPS_PAT.');
    this.name = 'MissingPatError';
  }
}

/** Lee `azure-testruns.config.json` desde el directorio indicado. */
export function loadConfig(cwd: string): ToolConfig {
  const file = join(cwd, CONFIG_FILE);
  if (!existsSync(file)) {
    throw new Error(`No se encontró ${CONFIG_FILE} en ${cwd}.`);
  }
  let raw: Partial<ToolConfig>;
  try {
    raw = JSON.parse(readFileSync(file, 'utf8')) as Partial<ToolConfig>;
  } catch {
    throw new Error(`${CONFIG_FILE} no es un JSON válido.`);
  }
  for (const key of ['organization', 'project'] as const) {
    if (typeof raw[key] !== 'string' || raw[key] === '') {
      throw new Error(`${CONFIG_FILE} debe definir "${key}".`);
    }
  }
  return raw as ToolConfig;
}

/** El PAT solo se lee de AZURE_DEVOPS_PAT. */
export function readPat(env: NodeJS.ProcessEnv): string {
  const pat = env.AZURE_DEVOPS_PAT;
  if (!pat) throw new MissingPatError();
  return pat;
}
