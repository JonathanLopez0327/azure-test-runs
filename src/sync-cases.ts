import { readFileSync, writeFileSync } from 'node:fs';
import { relative } from 'node:path';
import type { ToolConfig } from './config.js';
import type { AzureClient } from './azure/client.js';
import { normalizeTag } from './links.js';
import { scanFeatures, type ScenarioInfo } from './gherkin/scanner.js';
import { addTag } from './gherkin/tagger.js';
import { addCaseToSuite, createTestCase, findCaseByTitle, toAzureSteps } from './azure/test-cases.js';

export interface SyncOptions {
  dir: string;
  apply: boolean;
  config: ToolConfig;
  client: AzureClient;
  log: (line: string) => void;
}

export interface SyncSummary {
  created: { file: string; name: string; testCaseId: number }[];
  reused: { file: string; name: string; testCaseId: number }[];
  wouldCreate: { file: string; name: string; planId: number; suiteId: number }[];
  skipped: { file: string; name: string; reason: 'already-tagged' | 'no-plan-or-suite' }[];
}

const LINK_TAG = /^(plan|suite|tc)-\d+$/;

function lastId(tags: string[], kind: 'plan' | 'suite' | 'tc'): number | undefined {
  let id: number | undefined;
  for (const tag of tags) {
    const m = /^(plan|suite|tc)-(\d+)$/.exec(normalizeTag(tag));
    if (m && m[1] === kind) id = Number(m[2]);
  }
  return id;
}

const escapeXml = (text: string): string =>
  text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&apos;');

function buildParametersXml(examples: ScenarioInfo['examples']): string | undefined {
  const tables = examples.flatMap((ex) =>
    ex.rows.map((row) => {
      const cols = ex.header.map((h, i) => `<${h.replace(/[^\w.-]/g, '_')}>${escapeXml(row[i] ?? '')}</${h.replace(/[^\w.-]/g, '_')}>`);
      return `<Table1>${cols.join('')}</Table1>`;
    }),
  );
  return tables.length ? `<NewDataSet>${tables.join('')}</NewDataSet>` : undefined;
}

/** Crea en Azure un Test Case por escenario sin `@TC-<id>` y escribe el tag en el `.feature`. */
export async function syncCases(opts: SyncOptions): Promise<SyncSummary> {
  const { dir, apply, config, client, log } = opts;
  const summary: SyncSummary = { created: [], reused: [], wouldCreate: [], skipped: [] };
  // Líneas insertadas por archivo: los escenarios llegan en orden ascendente dentro de cada archivo.
  const shift = new Map<string, number>();

  for (const sc of scanFeatures(dir)) {
    const file = relative(dir, sc.file).split(/[\\/]/).join('/');
    if (lastId(sc.tags, 'tc') !== undefined) {
      summary.skipped.push({ file, name: sc.name, reason: 'already-tagged' });
      continue;
    }
    const planId = lastId(sc.tags, 'plan');
    const suiteId = lastId(sc.tags, 'suite');
    if (planId === undefined || suiteId === undefined) {
      log(`Omitido (sin @plan o @suite): ${file} :: ${sc.name}`);
      summary.skipped.push({ file, name: sc.name, reason: 'no-plan-or-suite' });
      continue;
    }
    if (!apply) {
      log(`Se crearía: ${file} :: ${sc.name} (plan ${planId}, suite ${suiteId})`);
      summary.wouldCreate.push({ file, name: sc.name, planId, suiteId });
      continue;
    }

    let testCaseId = await findCaseByTitle(client, planId, suiteId, sc.name);
    if (testCaseId !== null) {
      log(`Caso existente reutilizado: ${file} :: ${sc.name} -> TC-${testCaseId}`);
      summary.reused.push({ file, name: sc.name, testCaseId });
    } else {
      const parametersXml = sc.isOutline ? buildParametersXml(sc.examples) : undefined;
      testCaseId = await createTestCase(client, {
        title: sc.name,
        steps: toAzureSteps(sc.steps),
        tags: sc.ownTags.filter((t) => !LINK_TAG.test(t)),
        ...(config.areaPath ? { areaPath: config.areaPath } : {}),
        automatedTestName: `${file}::${sc.name}`,
        automatedTestType: config.automatedTestType ?? 'Playwright',
        ...(parametersXml ? { parametersXml } : {}),
      });
      try {
        await addCaseToSuite(client, planId, suiteId, testCaseId);
      } catch (err) {
        log(`TC-${testCaseId} creado pero no agregado a la suite ${suiteId}`);
        throw err;
      }
      log(`Caso creado: ${file} :: ${sc.name} -> TC-${testCaseId}`);
      summary.created.push({ file, name: sc.name, testCaseId });
    }

    // Se relee el archivo antes de escribir y se compensan las líneas ya insertadas.
    const delta = shift.get(sc.file) ?? 0;
    const content = readFileSync(sc.file, 'utf8');
    const updated = addTag(
      content,
      sc.line + delta,
      sc.tagLine === undefined ? undefined : sc.tagLine + delta,
      `@TC-${testCaseId}`,
    );
    writeFileSync(sc.file, updated);
    if (sc.tagLine === undefined) shift.set(sc.file, delta + 1);
  }

  log(
    `Resumen: ${summary.created.length} creados, ${summary.reused.length} reutilizados, ` +
      `${summary.wouldCreate.length} por crear, ${summary.skipped.length} omitidos.`,
  );
  return summary;
}
