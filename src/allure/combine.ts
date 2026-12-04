import { createHash } from 'node:crypto';
import { resolveLink, type Link, type Outcome } from '../links.js';
import type { NormalizedResult } from './reader.js';

export interface CaseResult {
  link: Link;
  outcome: Outcome;
  start: number;
  stop: number;
  errorMessage?: string;
  stackTrace?: string;
  comment: string;
  failedSteps: string[];
  screenshot?: string;
  uuids: string[];
}

/** Agrupa por caso de prueba; `Failed` si alguno falla, si no `Passed` si alguno pasó, si no el primero. */
export function combineByCase(results: NormalizedResult[]): { cases: CaseResult[]; unlinked: NormalizedResult[] } {
  const groups = new Map<number, { link: Link; items: NormalizedResult[] }>();
  const unlinked: NormalizedResult[] = [];
  for (const result of results) {
    const link = resolveLink(result.tags);
    if (!link) {
      unlinked.push(result);
      continue;
    }
    const group = groups.get(link.testCaseId);
    if (group) group.items.push(result);
    else groups.set(link.testCaseId, { link, items: [result] });
  }

  const cases: CaseResult[] = [];
  for (const { link, items } of groups.values()) {
    const firstFailed = items.find((r) => r.outcome === 'Failed');
    const outcome: Outcome = firstFailed
      ? 'Failed'
      : items.some((r) => r.outcome === 'Passed')
        ? 'Passed'
        : items[0]!.outcome;
    const merged: CaseResult = {
      link,
      outcome,
      start: Math.min(...items.map((r) => r.start)),
      stop: Math.max(...items.map((r) => r.stop)),
      comment: '',
      failedSteps: firstFailed?.failedSteps ?? [],
      uuids: items.map((r) => r.uuid),
    };
    const lines = items.length > 1 ? items.map((r) => `${r.outcome} · ${r.name}`) : [];
    if (merged.failedSteps.length) lines.push(`Pasos fallidos: ${merged.failedSteps.join('; ')}`);
    merged.comment = lines.join('\n');
    if (firstFailed?.errorMessage) merged.errorMessage = firstFailed.errorMessage;
    if (firstFailed?.stackTrace) merged.stackTrace = firstFailed.stackTrace;
    const screenshot = firstFailed?.screenshot;
    if (screenshot) merged.screenshot = screenshot;
    cases.push(merged);
  }
  return { cases, unlinked };
}

/** Huella estable del conjunto de resultados y la configuración (16 hex). */
export function fingerprint(results: NormalizedResult[], configuration: string): string {
  const uuids = results.map((r) => r.uuid).sort();
  return createHash('sha256').update(`${uuids.join(',')}|${configuration}`).digest('hex').slice(0, 16);
}
