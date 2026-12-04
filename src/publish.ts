import { combineByCase, fingerprint, type CaseResult } from './allure/combine.js';
import { readAllureResults, type NormalizedResult } from './allure/reader.js';
import type { AzureClient } from './azure/client.js';
import {
  addResultScreenshot,
  completeRun,
  createRun,
  findRunByFingerprint,
  getTestPoints,
  listRunResults,
  updateResults,
  type ResultUpdate,
} from './azure/test-runs.js';

export interface PublishOptions {
  dirs: string[];
  configuration?: string;
  name?: string;
  force: boolean;
  dryRun: boolean;
  packageName: string;
  client: AzureClient;
  env: NodeJS.ProcessEnv;
  now: Date;
  log: (line: string) => void;
}

export interface PublishSummary {
  runs: { planId: number; runId?: number; url?: string; published: number; skippedReason?: 'already-published' }[];
  unlinked: string[];
  linkErrors: string[];
}

const MAX_COMMENT = 1000;
const MAX_STACK = 1000;
const MAX_ERROR = 4000;

function truncate(text: string, max: number): string {
  return text.length > max ? `${text.slice(0, max - 1)}…` : text;
}

const pad = (n: number): string => String(n).padStart(2, '0');

function localStamp(d: Date): string {
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

function toUpdate(c: CaseResult, resultId: number): ResultUpdate & { id: number } {
  const update: ResultUpdate = {
    id: resultId,
    outcome: c.outcome,
    startedDate: new Date(c.start).toISOString(),
    completedDate: new Date(c.stop).toISOString(),
    durationInMs: c.stop - c.start,
  };
  if (c.errorMessage) update.errorMessage = truncate(c.errorMessage, MAX_ERROR);
  if (c.stackTrace) update.stackTrace = truncate(c.stackTrace, MAX_STACK);
  if (c.comment) update.comment = truncate(c.comment, MAX_COMMENT);
  return update;
}

/** Publica los resultados de Allure como un test run por plan. */
export async function publish(opts: PublishOptions): Promise<PublishSummary> {
  const { client, log } = opts;
  const configuration = opts.configuration ?? 'default';
  const all = readAllureResults(opts.dirs, log);
  const { cases, unlinked } = combineByCase(all);
  const summary: PublishSummary = { runs: [], unlinked: unlinked.map((r) => r.name), linkErrors: [] };
  const byUuid = new Map<string, NormalizedResult>(all.map((r) => [r.uuid, r]));

  const plans = new Map<number, CaseResult[]>();
  for (const c of cases) {
    const list = plans.get(c.link.planId);
    if (list) list.push(c);
    else plans.set(c.link.planId, [c]);
  }
  for (const r of unlinked) log(`Sin vincular (se omite): ${r.name}`);

  for (const [planId, planCases] of plans) {
    const planResults = planCases.flatMap((c) => c.uuids.map((u) => byUuid.get(u)!));
    const fp = fingerprint(planResults, configuration);

    const existing = opts.force ? null : await findRunByFingerprint(client, planId, fp);
    if (existing !== null) {
      log(`Plan ${planId}: ya publicado en el run ${existing}, se omite (use --force para repetir).`);
      summary.runs.push({ planId, runId: existing, published: 0, skippedReason: 'already-published' });
      continue;
    }

    const publishable: { c: CaseResult; pointId: number }[] = [];
    for (const c of planCases) {
      const points = await getTestPoints(client, planId, c.link.suiteId, c.link.testCaseId, opts.configuration);
      const point = points[0];
      if (!point) {
        const msg = opts.configuration
          ? `TC-${c.link.testCaseId} no tiene punto con la configuración "${opts.configuration}" en la suite ${c.link.suiteId}`
          : `TC-${c.link.testCaseId} no está en la suite ${c.link.suiteId}`;
        summary.linkErrors.push(msg);
        log(`Plan ${planId}: ${msg}`);
        continue;
      }
      publishable.push({ c, pointId: point.id });
    }
    if (publishable.length === 0) {
      log(`Plan ${planId}: no hay casos publicables, no se crea el run.`);
      summary.runs.push({ planId, published: 0 });
      continue;
    }

    const name = opts.name ?? `${opts.packageName} · Plan ${planId} · ${localStamp(opts.now)}`;
    const pipelineUrl = opts.env.CI_PIPELINE_URL;
    const comment = `[azure-testruns:${fp}]${pipelineUrl ? ` ${pipelineUrl}` : ''}`;
    const buildIdRaw = Number(opts.env.BUILD_BUILDID);
    const buildId = opts.env.BUILD_BUILDID && Number.isFinite(buildIdRaw) ? buildIdRaw : undefined;

    if (opts.dryRun) {
      log(`[dry-run] Plan ${planId}: crearía el run "${name}" con ${publishable.length} caso(s) y los cerraría como Completed.`);
      summary.runs.push({ planId, published: publishable.length });
      continue;
    }

    const input: Parameters<typeof createRun>[1] = {
      name,
      planId,
      pointIds: publishable.map((p) => p.pointId),
      comment,
    };
    if (buildId !== undefined) input.buildId = buildId;
    const run = await createRun(client, input);
    log(`Plan ${planId}: run ${run.id} creado (${run.webUrl}).`);

    try {
      const runResults = await listRunResults(client, run.id);
      const resultByPoint = new Map(runResults.map((r) => [r.pointId, r.id]));
      const updates: ResultUpdate[] = [];
      const shots: { resultId: number; file: string }[] = [];
      for (const { c, pointId } of publishable) {
        const resultId = resultByPoint.get(pointId);
        if (resultId === undefined) {
          const msg = `TC-${c.link.testCaseId} no tiene resultado en el run ${run.id}`;
          summary.linkErrors.push(msg);
          log(`Plan ${planId}: ${msg}`);
          continue;
        }
        updates.push(toUpdate(c, resultId));
        if (c.outcome === 'Failed' && c.screenshot) shots.push({ resultId, file: c.screenshot });
      }
      await updateResults(client, run.id, updates);
      for (const s of shots) await addResultScreenshot(client, run.id, s.resultId, s.file);
      await completeRun(client, run.id, 'Completed');
      log(`Plan ${planId}: run ${run.id} completado con ${updates.length} resultado(s).`);
      summary.runs.push({ planId, runId: run.id, url: run.webUrl, published: updates.length });
    } catch (err) {
      log(`Plan ${planId}: error, se marca el run ${run.id} como Aborted.`);
      await completeRun(client, run.id, 'Aborted').catch(() => undefined);
      throw err;
    }
  }
  return summary;
}
