#!/usr/bin/env node
import { existsSync, readFileSync, realpathSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { loadConfig, readPat } from './config.js';
import { createClient } from './azure/client.js';
import { publish } from './publish.js';
import { readPendingFiles } from './live/pending.js';
import { PENDING_DIR } from './live/setup.js';
import { publishPending } from './publish-pending.js';
import { syncCases } from './sync-cases.js';

export interface CliDeps {
  env?: NodeJS.ProcessEnv;
  cwd?: string;
  fetchImpl?: typeof fetch;
  log?: (line: string) => void;
}

const HELP = `Uso: azure-testruns <comando> [opciones]

Comandos:
  publish <dir...>      Publica resultados de Allure como test runs de Azure DevOps.
      --configuration <nombre>  Configuración del plan (p. ej. Android, iOS).
      --name <texto>            Nombre del run (por defecto: paquete · Plan · fecha).
      --force                   Publica aunque ya exista un run con la misma huella.
      --dry-run                 Muestra lo que haría sin crear nada.

  sync-cases <dir>      Crea casos de prueba en Azure desde los .feature y escribe @TC-<id>.
      --apply                   Crea los casos y modifica los .feature (sin esto es vista previa).

  publish-pending       Sube los resultados que el reporter en vivo no pudo subir.
      --dir <carpeta>           Carpeta de pendientes (por defecto: azure-testruns-pending).

Opciones generales:
  -h, --help            Muestra esta ayuda.

Requiere azure-testruns.config.json en el directorio actual y la variable AZURE_DEVOPS_PAT.`;

function packageName(cwd: string): string {
  const file = join(cwd, 'package.json');
  if (!existsSync(file)) return 'suite';
  try {
    const name = (JSON.parse(readFileSync(file, 'utf8')) as { name?: unknown }).name;
    return typeof name === 'string' && name ? name : 'suite';
  } catch {
    return 'suite';
  }
}

export async function main(argv: string[], deps: CliDeps = {}): Promise<number> {
  const env = deps.env ?? process.env;
  const cwd = deps.cwd ?? process.cwd();
  const log = deps.log ?? ((l: string) => console.log(l));
  const showHelp = (code: number): number => {
    HELP.split('\n').forEach((l) => log(l));
    return code;
  };

  const [command, ...rest] = argv;
  if (command === '--help' || command === '-h') return showHelp(0);
  if (command !== 'publish' && command !== 'sync-cases' && command !== 'publish-pending') return showHelp(1);

  try {
    const { values, positionals } = parseArgs({
      args: rest,
      allowPositionals: true,
      options: {
        configuration: { type: 'string' },
        name: { type: 'string' },
        force: { type: 'boolean', default: false },
        'dry-run': { type: 'boolean', default: false },
        apply: { type: 'boolean', default: false },
        dir: { type: 'string' },
        help: { type: 'boolean', short: 'h', default: false },
      },
    });
    if (values.help) return showHelp(0);
    if (command === 'publish-pending') {
      const dir = resolve(cwd, values.dir ?? PENDING_DIR);
      let ignored = 0;
      const entries = readPendingFiles(dir, (m) => {
        ignored++;
        log(m);
      });
      if (entries.length === 0) {
        if (ignored > 0) {
          log(`Se ignoraron ${ignored} archivo(s) inválido(s) en ${dir}; no hay nada que subir. Revíselos o bórrelos.`);
          return 1;
        }
        log('No hay resultados pendientes.');
        return 0;
      }
      const config = loadConfig(cwd);
      const client = createClient({
        organization: config.organization,
        project: config.project,
        pat: readPat(env),
        ...(deps.fetchImpl ? { fetchImpl: deps.fetchImpl } : {}),
      });
      const out = await publishPending({ dir, root: cwd, entries, client, log });
      log(
        `Pendientes: ${out.files} archivo(s), ${out.uploaded} resultado(s) subido(s), ${out.remaining} sin subir` +
          (out.unclosedRuns > 0 ? `, runs sin cerrar: ${out.unclosedRuns}` : '') +
          '.',
      );
      return out.remaining === 0 && out.unclosedRuns === 0 && ignored === 0 ? 0 : 1;
    }
    if (positionals.length === 0) {
      log(command === 'publish' ? 'Indique al menos una carpeta de resultados de Allure.' : 'Indique la carpeta de features.');
      return 1;
    }

    const config = loadConfig(cwd);
    // La vista previa de sync-cases no llama a Azure, así que no exige el PAT.
    const needsClient = command === 'publish' || values.apply;
    const client = createClient({
      organization: config.organization,
      project: config.project,
      pat: needsClient ? readPat(env) : '',
      ...(deps.fetchImpl ? { fetchImpl: deps.fetchImpl } : {}),
    });

    if (command === 'publish') {
      const summary = await publish({
        dirs: positionals.map((p) => resolve(cwd, p)),
        ...(values.configuration ? { configuration: values.configuration } : {}),
        ...(values.name ? { name: values.name } : {}),
        force: values.force,
        dryRun: values['dry-run'],
        packageName: packageName(cwd),
        client,
        env,
        now: new Date(),
        log,
      });
      for (const run of summary.runs) if (run.url) log(`Run del plan ${run.planId}: ${run.url}`);
      if (summary.unlinked.length) log(`Sin vincular (${summary.unlinked.length}): ${summary.unlinked.join(', ')}`);
      if (summary.linkErrors.length) log(`Errores de vínculo (${summary.linkErrors.length}): ${summary.linkErrors.join('; ')}`);
      return 0;
    }

    const summary = await syncCases({
      dir: resolve(cwd, positionals[0]!),
      apply: values.apply,
      config,
      client,
      log,
    });
    const already = summary.skipped.filter((s) => s.reason === 'already-tagged').length;
    const noLink = summary.skipped.filter((s) => s.reason === 'no-plan-or-suite').length;
    log(
      `creados: ${summary.created.length}, reutilizados: ${summary.reused.length}, crearía: ${summary.wouldCreate.length}, ` +
        `omitidos: ${summary.skipped.length} (ya con @TC: ${already}, sin plan o suite: ${noLink})`,
    );
    if (!values.apply && summary.wouldCreate.length) log('Vista previa: use --apply para crear los casos y escribir los tags.');
    return 0;
  } catch (error) {
    log(error instanceof Error ? error.message : 'Error desconocido.');
    return 1;
  }
}

// Solo ejecuta al correr como binario (también vía el symlink de node_modules/.bin), no al importarlo.
const entry = process.argv[1] ? realpathSync(process.argv[1]) : '';
if (entry && entry === realpathSync(fileURLToPath(import.meta.url))) {
  // Sin await de nivel superior: el paquete se puede cargar con require() desde suites CommonJS.
  void main(process.argv.slice(2)).then((code) => process.exit(code));
}
