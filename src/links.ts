export type Outcome = 'Passed' | 'Failed' | 'NotExecuted' | 'Inconclusive';

export interface Link {
  planId: number;
  suiteId: number;
  testCaseId: number;
}

/** Quita el `@` inicial y pasa a minúsculas. */
export function normalizeTag(tag: string): string {
  return tag.replace(/^@/, '').toLowerCase();
}

/**
 * Resuelve plan, suite y caso desde los tags (orden feature → escenario).
 * El último `plan-`/`suite-`/`tc-` gana. Devuelve null si falta alguno.
 */
export function resolveLink(tags: string[]): Link | null {
  let planId: number | undefined;
  let suiteId: number | undefined;
  let testCaseId: number | undefined;
  for (const raw of tags) {
    const m = /^(plan|suite|tc)-(\d+)$/.exec(normalizeTag(raw));
    if (!m) continue;
    const id = Number(m[2]);
    if (m[1] === 'plan') planId = id;
    else if (m[1] === 'suite') suiteId = id;
    else testCaseId = id;
  }
  if (planId === undefined || suiteId === undefined || testCaseId === undefined) return null;
  return { planId, suiteId, testCaseId };
}
