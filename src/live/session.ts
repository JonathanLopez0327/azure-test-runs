import { basename } from 'node:path';
import { isAuthFailure, type AzureClient } from '../azure/client.js';
import {
  addResults,
  addResultScreenshot,
  completeRun,
  createRun,
  getTestPoints,
  listRunResults,
  updateResults,
  type NewResult,
  type ResultUpdate,
} from '../azure/test-runs.js';
import { limitResultText } from '../core/result-fields.js';
import { resolveLink, type Link, type Outcome } from '../links.js';
import { writePending, type PendingFile, type PendingResult } from './pending.js';
import type { RunRegistry } from './registry.js';

export interface LiveTestEvent {
  title: string;
  tags: string[];
  status: 'passed' | 'failed' | 'broken' | 'timedOut' | 'interrupted' | 'skipped' | string;
  start: number;
  stop: number;
  errorMessage?: string;
  stackTrace?: string;
  failedSteps: string[];
  /** Capturas en orden (por step y de fallo); ya validadas por el adaptador. */
  screenshots?: string[];
  configuration?: string;
}

export type { PendingFile, PendingResult } from './pending.js';

export interface LiveSessionOptions {
  /** `null` = sin PAT o sin config: todo va a pendientes. */
  client: AzureClient | null;
  registry: RunRegistry;
  runName: (planId: number) => string;
  runComment: string;
  pendingDir: string;
  finishTimeoutMs?: number;
  closeRuns: boolean;
  log: (line: string) => void;
  now?: () => Date;
  packageName?: string;
  /** Guarda los pendientes y devuelve la ruta del archivo; por defecto escribe en `pendingDir`. */
  writePending?: (file: PendingFile) => string | undefined;
}

export interface LiveSummary {
  runs: { planId: number; runId: number; url: string; uploaded: number }[];
  pendingFile?: string;
  pendingCount: number;
  unlinked: string[];
  linkErrors: string[];
  authFailure: boolean;
}

const MAX_ATTEMPTS = 3;
const DEFAULT_FINISH_TIMEOUT_MS = 60_000;

export const AUTH_FAILURE_WARNING =
  'Azure DevOps rechazó el PAT (inválido, vencido o sin permisos). No se harán más llamadas; los resultados se guardarán para subirlos después con npx azure-testruns publish-pending.';

/** Corte abierto: se usa para abandonar la operación en curso sin llamar más a Azure. */
class BreakerOpen extends Error {}

interface CaseState {
  link: Link;
  configuration?: string;
  title: string;
  events: { outcome: Outcome; title: string; event: LiveTestEvent }[];
  /** Sube con cada evento nuevo; `synced` guarda la última versión subida completa. */
  version: number;
  synced: number;
  resultVersion: number;
  resultId?: number;
  /** Capturas ya adjuntadas (o descartadas tras un error) al resultado. */
  shotsDone: Set<string>;
  /**
   * Un `addResults` de este caso no tuvo respuesta clara (en vuelo, 5xx, conexión cortada o sin id):
   * el resultado pudo crearse en Azure, así que antes de volver a agregarlo se busca en el run.
   */
  addInFlight: boolean;
  attempts: number;
  exhausted: boolean;
  linkError: boolean;
}

interface Merged {
  outcome: Outcome;
  start: number;
  stop: number;
  errorMessage?: string;
  stackTrace?: string;
  comment?: string;
  screenshots?: string[];
}

/** Tope de capturas por resultado: cada una es una llamada a Azure. */
export const MAX_SCREENSHOTS = 50;

export function toOutcome(status: string): Outcome {
  switch (status) {
    case 'passed':
      return 'Passed';
    case 'failed':
    case 'broken':
    case 'timedOut':
    case 'interrupted':
      return 'Failed';
    case 'skipped':
      return 'NotExecuted';
    default:
      return 'Inconclusive';
  }
}

/** Mismo criterio que v1: `Failed` si alguno falla, si no `Passed` si alguno pasó; una línea por prueba. */
function merge(state: CaseState): Merged {
  const items = state.events;
  const firstFailed = items.find((i) => i.outcome === 'Failed');
  const outcome: Outcome = firstFailed
    ? 'Failed'
    : items.some((i) => i.outcome === 'Passed')
      ? 'Passed'
      : items[0]!.outcome;
  const merged: Merged = {
    outcome,
    start: Math.min(...items.map((i) => i.event.start)),
    stop: Math.max(...items.map((i) => i.event.stop)),
  };
  const lines = items.length > 1 ? items.map((i) => `${i.outcome} · ${i.title}`) : [];
  const failedSteps = firstFailed?.event.failedSteps ?? [];
  if (failedSteps.length) lines.push(`Pasos fallidos: ${failedSteps.join('; ')}`);
  if (lines.length) merged.comment = lines.join('\n');
  if (firstFailed?.event.errorMessage) merged.errorMessage = firstFailed.event.errorMessage;
  if (firstFailed?.event.stackTrace) merged.stackTrace = firstFailed.event.stackTrace;
  // Si falló, la evidencia es la de la prueba que falló; si no, la de todas.
  const source = firstFailed ? [firstFailed] : items;
  const shots = [...new Set(source.flatMap((i) => i.event.screenshots ?? []))].slice(0, MAX_SCREENSHOTS);
  if (shots.length) merged.screenshots = shots;
  return merged;
}

function resultFields(m: Merged): Omit<ResultUpdate, 'id'> {
  const fields: Omit<ResultUpdate, 'id'> = {
    outcome: m.outcome,
    startedDate: new Date(m.start).toISOString(),
    completedDate: new Date(m.stop).toISOString(),
    durationInMs: Math.max(0, m.stop - m.start),
  };
  if (m.errorMessage) fields.errorMessage = m.errorMessage;
  if (m.stackTrace) fields.stackTrace = m.stackTrace;
  if (m.comment) fields.comment = m.comment;
  return limitResultText(fields);
}

/** Aviso cuando el caso tiene un punto por configuración y no se indicó cuál usar. */
export function severalPointsWarning(testCaseId: number, points: { configurationName: string }[]): string {
  const names = points.map((p) => p.configurationName || '(sin nombre)').join(', ');
  return `TC-${testCaseId} tiene varios puntos (${names}); se usó "${points[0]!.configurationName}". Indique la configuración.`;
}

function describeError(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/**
 * Sube cada resultado a Azure DevOps mientras corre la suite.
 * Todas las llamadas van en una cola serie; ningún error llega al framework.
 */
export class LiveSession {
  private readonly opts: LiveSessionOptions;
  private readonly cases = new Map<string, CaseState>();
  private readonly points = new Map<string, number | null>();
  private readonly runIds = new Map<number, number>();
  private readonly runNames = new Map<number, string>();
  /** Planes cuyo run ya se cerró en esta sesión. */
  private readonly closedPlans = new Set<number>();
  private readonly unlinked: string[] = [];
  private readonly linkErrors: string[] = [];
  private chain: Promise<void> = Promise.resolve();
  private passQueued = false;
  private authFailure = false;
  private stopped = false;
  private finishing?: Promise<LiveSummary>;

  constructor(opts: LiveSessionOptions) {
    this.opts = opts;
  }

  /** `false` si no hay cliente (falta el PAT o la config): todo va a pendientes. */
  get online(): boolean {
    return this.opts.client !== null;
  }

  /** Síncrono para el framework: encola y devuelve; nunca lanza. */
  onTestEnd(e: LiveTestEvent): void {
    try {
      if (this.finishing) return;
      const link = resolveLink(Array.isArray(e.tags) ? e.tags : []);
      const title = String(e.title ?? '');
      if (!link) {
        this.unlinked.push(title);
        return;
      }
      const key = `${link.planId}|${link.suiteId}|${link.testCaseId}|${e.configuration ?? ''}`;
      let state = this.cases.get(key);
      if (!state) {
        state = {
          link,
          title,
          events: [],
          version: 0,
          synced: 0,
          resultVersion: 0,
          shotsDone: new Set(),
          addInFlight: false,
          attempts: 0,
          exhausted: false,
          linkError: false,
        };
        if (e.configuration !== undefined) state.configuration = e.configuration;
        this.cases.set(key, state);
      }
      state.events.push({ outcome: toOutcome(String(e.status)), title, event: e });
      state.version++;
      this.schedulePass();
    } catch {
      // Un evento malformado no debe afectar a la corrida.
    }
  }

  /** Vacía la cola (con tope `finishTimeoutMs`), cierra los runs sin pendientes y guarda los pendientes. */
  finish(): Promise<LiveSummary> {
    this.finishing ??= this.doFinish().catch((err: unknown) => {
      this.safeLog(`azure-testruns: error inesperado al terminar: ${describeError(err)}`);
      return this.summary(undefined, this.pendingItems().length);
    });
    return this.finishing;
  }

  private schedulePass(): void {
    if (this.passQueued) return;
    this.passQueued = true;
    this.chain = this.chain
      .then(() => {
        this.passQueued = false;
        return this.pass();
      })
      .catch(() => undefined);
  }

  private canCall(): boolean {
    return this.opts.client !== null && !this.authFailure && !this.stopped;
  }

  /** Toda llamada a Azure pasa por aquí: con el corte abierto no sale ninguna. */
  private guard(): AzureClient {
    if (!this.canCall()) throw new BreakerOpen();
    return this.opts.client!;
  }

  private openBreaker(): void {
    if (this.authFailure) return;
    this.authFailure = true;
    this.safeLog(AUTH_FAILURE_WARNING);
  }

  private needsSync(s: CaseState): boolean {
    return !s.linkError && !s.exhausted && s.synced !== s.version;
  }

  private async pass(): Promise<void> {
    for (const state of [...this.cases.values()]) {
      if (!this.canCall()) return;
      if (!this.needsSync(state)) continue;
      try {
        await this.sync(state);
        state.attempts = 0;
      } catch (err) {
        if (err instanceof BreakerOpen) return;
        if (isAuthFailure(err)) {
          this.openBreaker();
          return;
        }
        state.attempts++;
        if (state.attempts >= MAX_ATTEMPTS) {
          state.exhausted = true;
          this.safeLog(
            `Plan ${state.link.planId}: TC-${state.link.testCaseId} no se pudo subir tras ${MAX_ATTEMPTS} intentos (${describeError(err)}); queda pendiente.`,
          );
        }
      }
    }
  }

  private runNameFor(planId: number): string {
    let name = this.runNames.get(planId);
    if (name === undefined) {
      name = this.opts.runName(planId);
      this.runNames.set(planId, name);
    }
    return name;
  }

  private async sync(state: CaseState): Promise<void> {
    const version = state.version;
    const { planId, suiteId, testCaseId } = state.link;

    const runId = await this.opts.registry.getOrCreate(planId, async () => {
      const run = await createRun(this.guard(), {
        name: this.runNameFor(planId),
        planId,
        pointIds: [],
        comment: this.opts.runComment,
      });
      this.safeLog(`Plan ${planId}: run ${run.id} creado (${run.webUrl}).`);
      return run.id;
    });
    this.runIds.set(planId, runId);

    const pointKey = `${suiteId}|${testCaseId}|${state.configuration ?? ''}`;
    let pointId = this.points.get(pointKey);
    if (pointId === undefined) {
      const points = await getTestPoints(this.guard(), planId, suiteId, testCaseId, state.configuration);
      pointId = points[0]?.id ?? null;
      if (state.configuration === undefined && points.length > 1) {
        this.safeLog(severalPointsWarning(testCaseId, points));
      }
      this.points.set(pointKey, pointId);
    }
    if (pointId === null) {
      state.linkError = true;
      const msg = state.configuration
        ? `TC-${testCaseId} no tiene punto con la configuración "${state.configuration}" en la suite ${suiteId}`
        : `TC-${testCaseId} no está en la suite ${suiteId}`;
      this.linkErrors.push(msg);
      this.safeLog(`Plan ${planId}: ${msg}`);
      return;
    }

    const merged = merge(state);
    if (state.resultVersion !== version) {
      const fields = resultFields(merged);
      if (state.resultId === undefined && state.addInFlight) {
        // Un intento anterior pudo crear el resultado: se reutiliza en vez de duplicarlo.
        const existing = (await listRunResults(this.guard(), runId)).find((r) => r.pointId === pointId);
        if (existing) state.resultId = existing.id;
      }
      if (state.resultId === undefined) {
        const result: NewResult = { testPointId: pointId, testCaseId, testCaseTitle: state.title, ...fields };
        const client = this.guard();
        state.addInFlight = true;
        let id: number | undefined;
        try {
          [id] = await addResults(client, runId, [result]);
        } catch (err) {
          // Con 401/403 Azure no guardó nada; cualquier otro fallo es ambiguo y addInFlight sigue en true.
          if (isAuthFailure(err)) state.addInFlight = false;
          throw err;
        }
        if (id === undefined) throw new Error(`Azure DevOps no devolvió el id del resultado de TC-${testCaseId}.`);
        state.addInFlight = false;
        state.resultId = id;
      } else {
        state.addInFlight = false;
        await updateResults(this.guard(), runId, [{ id: state.resultId, ...fields }]);
      }
      state.resultVersion = version;
    }

    // El resultado ya está guardado: las capturas son de mejor esfuerzo y no dejan el caso pendiente.
    for (const shot of merged.screenshots ?? []) {
      if (state.shotsDone.has(shot)) continue;
      try {
        await addResultScreenshot(this.guard(), runId, state.resultId!, shot);
      } catch (err) {
        if (err instanceof BreakerOpen || isAuthFailure(err)) throw err;
        this.safeLog(`Plan ${planId}: no se pudo adjuntar la captura ${basename(shot)} de TC-${testCaseId} (${describeError(err)}); el resultado sí se subió.`);
      }
      state.shotsDone.add(shot);
    }
    state.synced = version;
  }

  private pendingCases(): CaseState[] {
    return [...this.cases.values()].filter((s) => !s.linkError && s.synced !== s.version);
  }

  private pendingItems(): PendingResult[] {
    return this.pendingCases().map((s) => {
      const m = merge(s);
      const item: PendingResult = {
        planId: s.link.planId,
        suiteId: s.link.suiteId,
        testCaseId: s.link.testCaseId,
        testCaseTitle: s.title,
        ...resultFields(m),
      };
      if (s.configuration !== undefined) item.configuration = s.configuration;
      if (s.resultId !== undefined) item.resultId = s.resultId;
      if (s.addInFlight) item.addInFlight = true;
      // Solo las que faltan: si el resultado ya existe en Azure, publish-pending no las repite.
      const shots = (m.screenshots ?? []).filter((x) => !s.shotsDone.has(x));
      if (shots.length) item.screenshots = shots;
      return item;
    });
  }

  private async closeRuns(): Promise<void> {
    if (!this.opts.closeRuns) return;
    const withPending = new Set(this.pendingCases().map((s) => s.link.planId));
    for (const [planId, runId] of this.runIds) {
      if (withPending.has(planId) || !this.canCall()) continue;
      try {
        await completeRun(this.guard(), runId, 'Completed');
        this.closedPlans.add(planId);
      } catch (err) {
        if (err instanceof BreakerOpen) return;
        if (isAuthFailure(err)) {
          this.openBreaker();
          return;
        }
        this.safeLog(`Plan ${planId}: no se pudo cerrar el run ${runId} (${describeError(err)}).`);
      }
    }
  }

  private async doFinish(): Promise<LiveSummary> {
    const timeoutMs = this.opts.finishTimeoutMs ?? DEFAULT_FINISH_TIMEOUT_MS;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<'timeout'>((resolve) => {
      timer = setTimeout(() => resolve('timeout'), timeoutMs);
    });
    this.schedulePass();
    const work = this.chain.then(() => this.closeRuns()).then(() => 'done' as const);
    let outcome: 'done' | 'timeout';
    try {
      outcome = await Promise.race([work, timeout]);
    } finally {
      clearTimeout(timer);
    }
    if (outcome === 'timeout') {
      // La operación colgada puede terminar después: desde aquí no sale ninguna llamada más.
      this.stopped = true;
      this.safeLog(
        `azure-testruns: Azure DevOps no respondió en ${Math.round(timeoutMs / 1000)} s; lo que falte se guarda como pendiente.`,
      );
    }

    const results = this.pendingItems();
    const pendingPlans = new Set(results.map((r) => r.planId));
    // Tras el tope, los runs sin pendientes que no se alcanzaron a cerrar van al archivo (sin resultados)
    // para que publish-pending los cierre.
    const unclosed =
      outcome === 'timeout' && this.opts.closeRuns
        ? [...this.runIds.keys()].filter((planId) => !pendingPlans.has(planId) && !this.closedPlans.has(planId))
        : [];
    if (unclosed.length > 0) {
      const ids = unclosed.map((planId) => this.runIds.get(planId)).join(', ');
      this.safeLog(
        `azure-testruns: no se alcanzaron a cerrar los runs ${ids}; quedan InProgress y npx azure-testruns publish-pending los cerrará.`,
      );
    }
    let pendingFile: string | undefined;
    if (results.length > 0 || unclosed.length > 0) {
      const plans = [...pendingPlans, ...unclosed];
      const runs = plans.map((planId) => {
        const runId = this.runIds.get(planId);
        const name = this.runNameFor(planId);
        return runId === undefined ? { planId, name } : { planId, runId, name };
      });
      try {
        const file: PendingFile = {
          version: 1,
          createdAt: (this.opts.now ?? (() => new Date()))().toISOString(),
          packageName: this.opts.packageName ?? 'suite',
          runComment: this.opts.runComment,
          runs,
          results,
        };
        pendingFile = this.opts.writePending ? this.opts.writePending(file) : writePending(this.opts.pendingDir, file);
      } catch (err) {
        this.safeLog(`azure-testruns: no se pudieron guardar los pendientes (${describeError(err)}).`);
      }
    }
    // Solo se confirma el plan si a este worker no le queda nada pendiente en él; sin confirmación
    // el servicio de WebdriverIO deja el run InProgress.
    for (const planId of this.runIds.keys()) {
      if (pendingPlans.has(planId)) continue;
      try {
        await this.opts.registry.markClean(planId);
      } catch (err) {
        this.safeLog(`Plan ${planId}: no se pudo confirmar el run en el registro (${describeError(err)}); quedará InProgress.`);
      }
    }
    return this.summary(pendingFile, results.length);
  }

  private summary(pendingFile: string | undefined, pendingCount: number): LiveSummary {
    const pending = new Set(this.pendingCases());
    const runs = [...this.runIds].map(([planId, runId]) => ({
      planId,
      runId,
      url: `${this.opts.client?.baseUrl ?? ''}/_testManagement/runs?_a=runCharts&runId=${runId}`,
      uploaded: [...this.cases.values()].filter(
        (s) => s.link.planId === planId && s.resultId !== undefined && !s.linkError && !pending.has(s),
      ).length,
    }));
    const summary: LiveSummary = {
      runs,
      pendingCount,
      unlinked: [...this.unlinked],
      linkErrors: [...this.linkErrors],
      authFailure: this.authFailure,
    };
    if (pendingFile !== undefined) summary.pendingFile = pendingFile;
    return summary;
  }

  private safeLog(line: string): void {
    try {
      this.opts.log(line);
    } catch {
      // El log del framework tampoco debe romper la corrida.
    }
  }
}
