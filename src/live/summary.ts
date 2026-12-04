import type { LiveSummary } from './session.js';

/** Resumen en español al terminar la corrida (o el worker). */
export function printSummary(summary: LiveSummary, log: (line: string) => void = (l) => console.log(l)): void {
  for (const run of summary.runs) {
    log(`azure-testruns: Plan ${run.planId}: ${run.uploaded} resultado(s) subido(s) al run ${run.runId} (${run.url}).`);
  }
  if (summary.pendingCount > 0) {
    const where = summary.pendingFile ? ` en ${summary.pendingFile}` : '';
    log(`azure-testruns: ${summary.pendingCount} resultado(s) quedaron pendientes${where}.`);
    log('azure-testruns: súbelos después con npx azure-testruns publish-pending.');
  }
  if (summary.unlinked.length > 0) {
    log(`azure-testruns: ${summary.unlinked.length} prueba(s) sin vínculo (@plan-N @suite-N @TC-N): ${summary.unlinked.join('; ')}`);
  }
  for (const err of summary.linkErrors) log(`azure-testruns: error de vínculo: ${err}`);
}
