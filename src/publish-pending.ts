import { basename } from 'node:path';
import { rmSync } from 'node:fs';
import { isAuthFailure, type AzureClient } from './azure/client.js';
import {
  addResults,
  addResultScreenshot,
  completeRun,
  createRun,
  findRunByFingerprint,
  getTestPoints,
  listRunResults,
  updateResults,
  type NewResult,
} from './azure/test-runs.js';
import { safeScreenshot } from './core/screenshot.js';
import { readPendingFiles, rewritePending, type PendingFile, type PendingResult } from './live/pending.js';
import { severalPointsWarning } from './live/session.js';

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

/** Huella del comentario del run (`[azure-testruns:<huella>]`), para encontrar un run ya creado. */
function markerOf(runComment: string): string | undefined {
  return /\[azure-testruns:([^\]]+)\]/.exec(runComment)?.[1];
}

/** Los archivos de una misma corrida (mismo comentario) comparten un run por plan. */
const runKey = (runComment: string, planId: number): string => `${planId}|${runComment}`;

interface Processed {
  path: string;
  file: PendingFile;
  runIds: Map<number, number>;
  kept: PendingResult[];
  unlinkable: PendingResult[];
}

/**
 * Sube los archivos de pendientes; borra cada uno solo si todo subió y reescribe lo que falte.
 * Los archivos de la misma corrida (p. ej. uno por worker de WebdriverIO) comparten los runs, y los
 * runs se cierran al final, solo si no les queda nada pendiente en ningún archivo.
 */
export async function publishPending(opts: PublishPendingOptions): Promise<PublishPendingSummary> {
  const { client, log } = opts;
  const entries = opts.entries ?? readPendingFiles(opts.dir, log);
  const summary: PublishPendingSummary = { files: entries.length, uploaded: 0, remaining: 0, unclosedRuns: 0, deleted: [] };
  const points = new Map<string, number | null>();

  // Runs ya conocidos de toda la corrida, aunque los haya creado otro worker u otro archivo.
  const shared = new Map<string, number>();
  for (const { file } of entries) {
    for (const r of file.runs) {
      const key = runKey(file.runComment, r.planId);
      if (r.runId !== undefined && !shared.has(key)) shared.set(key, r.runId);
    }
  }
  /** Corrida y plan con algo sin subir en algún archivo: su run no se cierra. */
  const blocked = new Set<string>();
  const processed: Processed[] = [];
  let authFailed = false;

  for (let i = 0; i < entries.length && !authFailed; i++) {
    const { path, file } = entries[i]!;
    const runIds = new Map<number, number>();
    for (const r of file.runs) if (r.runId !== undefined) runIds.set(r.planId, r.runId);
    const existingByRun = new Map<number, Map<number, number>>();
    const kept: PendingResult[] = [];
    const unlinkable: PendingResult[] = [...(file.unlinkable ?? [])];

    const ensureRun = async (planId: number): Promise<number> => {
      const key = runKey(file.runComment, planId);
      let runId = runIds.get(planId) ?? shared.get(key);
      if (runId === undefined) {
        // El reporter pudo crear el run sin alcanzar a guardar su id: se busca por la huella del comentario.
        const marker = markerOf(file.runComment);
        const found = marker ? await findRunByFingerprint(client, planId, marker) : null;
        if (found !== null) {
          runId = found;
          log(`Plan ${planId}: se reutiliza el run ${found} de la misma corrida.`);
        } else {
          const meta = file.runs.find((r) => r.planId === planId);
          const run = await createRun(client, {
            name: meta?.name ?? `${file.packageName} · Plan ${planId}`,
            planId,
            pointIds: [],
            comment: file.runComment,
          });
          runId = run.id;
          log(`Plan ${planId}: run ${run.id} creado (${run.webUrl}).`);
        }
      }
      runIds.set(planId, runId);
      shared.set(key, runId);
      return runId;
    };

    for (const r of file.results) {
      if (authFailed) {
        kept.push(r);
        continue;
      }
      const keep: PendingResult = { ...r };
      try {
        const runId = await ensureRun(r.planId);

        const key = `${r.planId}|${r.suiteId}|${r.testCaseId}|${r.configuration ?? ''}`;
        let pointId = points.get(key);
        if (pointId === undefined) {
          const found = await getTestPoints(client, r.planId, r.suiteId, r.testCaseId, r.configuration);
          pointId = found[0]?.id ?? null;
          if (r.configuration === undefined && found.length > 1) log(severalPointsWarning(r.testCaseId, found));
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

        // El resultado ya está guardado: las capturas son de mejor esfuerzo.
        for (const file of r.screenshots ?? (r.screenshot ? [r.screenshot] : [])) {
          const shot = safeScreenshot(opts.root, file);
          try {
            if (shot) await addResultScreenshot(client, runId, resultId, shot);
          } catch (err) {
            if (isAuthFailure(err)) throw err;
            log(`Plan ${r.planId}: no se pudo adjuntar la captura ${basename(file)} de TC-${r.testCaseId} (${describe(err)}); el resultado sí se subió.`);
          }
        }
        summary.uploaded++;
      } catch (err) {
        if (isAuthFailure(err)) {
          authFailed = true;
          log(PENDING_AUTH_WARNING);
        } else {
          log(`Plan ${r.planId}: TC-${r.testCaseId} no se pudo subir (${describe(err)}); queda pendiente.`);
        }
        kept.push(keep);
      }
    }
    for (const r of kept) blocked.add(runKey(file.runComment, r.planId));
    processed.push({ path, file, runIds, kept, unlinkable });
  }

  // Cierre al final: un run compartido por varios archivos se cierra una sola vez y solo si no le
  // queda nada en ninguno (tampoco en los archivos que no se procesaron por un 401/403).
  for (const { file } of entries.slice(processed.length)) {
    for (const r of file.runs) blocked.add(runKey(file.runComment, r.planId));
  }
  const toClose = new Map<number, string>();
  for (const { file, runIds } of processed) {
    for (const run of file.runs) {
      const key = runKey(file.runComment, run.planId);
      const runId = runIds.get(run.planId);
      if (runId !== undefined && !blocked.has(key)) toClose.set(runId, key);
    }
  }
  const closed = new Set<number>();
  if (!authFailed) {
    for (const [runId, key] of toClose) {
      try {
        await completeRun(client, runId, 'Completed');
        closed.add(runId);
      } catch (err) {
        if (isAuthFailure(err)) {
          authFailed = true;
          log(PENDING_AUTH_WARNING);
          break;
        }
        log(`Plan ${key.split('|')[0]}: no se pudo cerrar el run ${runId} (${describe(err)}).`);
      }
    }
  }

  const unclosed = new Set<number>();
  for (const { path, file, runIds, kept, unlinkable } of processed) {
    const runs: PendingFile['runs'] = [];
    for (const run of file.runs) {
      const runId = runIds.get(run.planId);
      if (runId !== undefined && closed.has(runId)) continue;
      runs.push(runId === undefined ? { ...run } : { ...run, runId });
      if (runId !== undefined && toClose.has(runId)) unclosed.add(runId);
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
  }
  summary.unclosedRuns += unclosed.size;

  for (const rest of entries.slice(processed.length)) {
    summary.remaining += rest.file.results.length;
    if (rest.file.results.length === 0) summary.unclosedRuns += rest.file.runs.length;
  }
  return summary;
}
