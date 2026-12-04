import { rmSync } from 'node:fs';
import { isAuthFailure, type AzureClient } from './azure/client.js';
import {
  addResults,
  addResultScreenshot,
  completeRun,
  createRun,
  getTestPoints,
  listRunResults,
  updateResults,
  type NewResult,
} from './azure/test-runs.js';
import { safeScreenshot } from './core/screenshot.js';
import { readPendingFiles, rewritePending, type PendingFile, type PendingResult } from './live/pending.js';

export interface PublishPendingOptions {
  dir: string;
  /** Raíz de la suite: las capturas deben quedar dentro. */
  root: string;
  /** Archivos ya leídos (evita leer y avisar dos veces). */
  entries?: { path: string; file: PendingFile }[];
  client: AzureClient;
  log: (line: string) => void;
}

export interface PublishPendingSummary {
  files: number;
  uploaded: number;
  remaining: number;
  /** Runs que no se pudieron cerrar (aparte de los resultados pendientes). */
  unclosedRuns: number;
  deleted: string[];
}

export const PENDING_AUTH_WARNING =
  'Azure DevOps rechazó el PAT (inválido, vencido o sin permisos). Se detiene la publicación; los archivos restantes quedan intactos.';

const describe = (err: unknown): string => (err instanceof Error ? err.message : String(err));

function fieldsOf(r: PendingResult) {
  const f: {
    outcome: PendingResult['outcome'];
    startedDate: string;
    completedDate: string;
    durationInMs: number;
    errorMessage?: string;
    stackTrace?: string;
    comment?: string;
  } = {
    outcome: r.outcome,
    startedDate: r.startedDate,
    completedDate: r.completedDate,
    durationInMs: r.durationInMs,
  };
  if (r.errorMessage) f.errorMessage = r.errorMessage;
  if (r.stackTrace) f.stackTrace = r.stackTrace;
  if (r.comment) f.comment = r.comment;
  return f;
}

/** Sube los archivos de pendientes; borra cada uno solo si todo subió y reescribe lo que falte. */
export async function publishPending(opts: PublishPendingOptions): Promise<PublishPendingSummary> {
  const { client, log } = opts;
  const entries = opts.entries ?? readPendingFiles(opts.dir, log);
  const summary: PublishPendingSummary = { files: entries.length, uploaded: 0, remaining: 0, unclosedRuns: 0, deleted: [] };
  const points = new Map<string, number | null>();

  for (let i = 0; i < entries.length; i++) {
    const { path, file } = entries[i]!;
    const runIds = new Map<number, number>();
    for (const r of file.runs) if (r.runId !== undefined) runIds.set(r.planId, r.runId);
    const failedPlans = new Set<number>();
    const existingByRun = new Map<number, Map<number, number>>();
    const kept: PendingResult[] = [];
    const unlinkable: PendingResult[] = [...(file.unlinkable ?? [])];
    let authFailed = false;

    const ensureRun = async (planId: number): Promise<number | undefined> => {
      const known = runIds.get(planId);
      if (known !== undefined) return known;
      const meta = file.runs.find((r) => r.planId === planId);
      const run = await createRun(client, {
        name: meta?.name ?? `${file.packageName} · Plan ${planId}`,
        planId,
        pointIds: [],
        comment: file.runComment,
      });
      runIds.set(planId, run.id);
      log(`Plan ${planId}: run ${run.id} creado (${run.webUrl}).`);
      return run.id;
    };

    for (let n = 0; n < file.results.length; n++) {
      const r = file.results[n]!;
      if (authFailed) {
        kept.push(r);
        continue;
      }
      const keep: PendingResult = { ...r };
      try {
        const runId = await ensureRun(r.planId);
        if (runId === undefined) throw new Error('sin run');

        const key = `${r.planId}|${r.suiteId}|${r.testCaseId}|${r.configuration ?? ''}`;
        let pointId = points.get(key);
        if (pointId === undefined) {
          const found = await getTestPoints(client, r.planId, r.suiteId, r.testCaseId, r.configuration);
          pointId = found[0]?.id ?? null;
          points.set(key, pointId);
        }
        if (pointId === null) {
          log(`TC-${r.testCaseId} no tiene punto en la suite ${r.suiteId}; no se puede subir. Quedó en ${path} (unlinkable).`);
          unlinkable.push(r);
          continue;
        }

        let resultId = r.resultId;
        if (resultId === undefined && r.addInFlight) {
          let existing = existingByRun.get(runId);
          if (!existing) {
            existing = new Map((await listRunResults(client, runId)).map((x) => [x.pointId, x.id]));
            existingByRun.set(runId, existing);
          }
          resultId = existing.get(pointId);
        }
        if (resultId === undefined) {
          const fresh: NewResult = {
            testPointId: pointId,
            testCaseId: r.testCaseId,
            testCaseTitle: r.testCaseTitle,
            ...fieldsOf(r),
          };
          const [id] = await addResults(client, runId, [fresh]);
          if (id === undefined) throw new Error(`Azure DevOps no devolvió el id del resultado de TC-${r.testCaseId}.`);
          resultId = id;
        } else {
          await updateResults(client, runId, [{ id: resultId, ...fieldsOf(r) }]);
        }
        keep.resultId = resultId;
        delete keep.addInFlight;

        if (r.outcome === 'Failed' && r.screenshot) {
          const shot = safeScreenshot(opts.root, r.screenshot);
          if (shot) await addResultScreenshot(client, runId, resultId, shot);
        }
        summary.uploaded++;
      } catch (err) {
        if (isAuthFailure(err)) {
          authFailed = true;
          log(PENDING_AUTH_WARNING);
        } else {
          log(`Plan ${r.planId}: TC-${r.testCaseId} no se pudo subir (${describe(err)}); queda pendiente.`);
        }
        failedPlans.add(r.planId);
        kept.push(keep);
        continue;
      }
    }

    // Cierra solo los runs sin nada pendiente; si el cierre falla, el archivo se conserva.
    const runs: PendingFile['runs'] = [];
    for (const run of file.runs) {
      const runId = runIds.get(run.planId);
      const entry = runId === undefined ? { ...run } : { ...run, runId };
      if (runId !== undefined && !failedPlans.has(run.planId) && !authFailed) {
        try {
          await completeRun(client, runId, 'Completed');
          continue;
        } catch (err) {
          if (isAuthFailure(err)) {
            authFailed = true;
            log(PENDING_AUTH_WARNING);
          } else {
            log(`Plan ${run.planId}: no se pudo cerrar el run ${runId} (${describe(err)}).`);
          }
        }
      }
      runs.push(entry);
      if (!failedPlans.has(run.planId)) summary.unclosedRuns++;
    }

    if (kept.length === 0 && runs.length === 0 && unlinkable.length === 0) {
      rmSync(path, { force: true });
      summary.deleted.push(path);
    } else {
      const next: PendingFile = { ...file, runs, results: kept };
      if (unlinkable.length > 0) next.unlinkable = unlinkable;
      else delete next.unlinkable;
      rewritePending(path, next);
      summary.remaining += kept.length;
    }

    if (authFailed) {
      for (const rest of entries.slice(i + 1)) {
        summary.remaining += rest.file.results.length;
        if (rest.file.results.length === 0) summary.unclosedRuns += rest.file.runs.length;
      }
      break;
    }
  }
  return summary;
}
