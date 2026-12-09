import { existsSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { basename } from 'node:path';
import type { Outcome } from '../links.js';
import type { AzureClient } from './client.js';

const BATCH_SIZE = 100;
const RUNS_PAGE_SIZE = 100;
const RESULTS_PAGE_SIZE = 1000;

export interface ResultUpdate {
  id: number;
  outcome: Outcome;
  startedDate: string;
  completedDate: string;
  durationInMs: number;
  errorMessage?: string;
  stackTrace?: string;
  comment?: string;
}

export interface NewResult {
  testPointId: number;
  testCaseId: number;
  testCaseTitle: string;
  outcome: Outcome;
  startedDate: string;
  completedDate: string;
  durationInMs: number;
  errorMessage?: string;
  stackTrace?: string;
  comment?: string;
}

interface TestPointDto {
  id: number;
  configuration?: { id?: number; name?: string };
}

export async function getTestPoints(
  client: AzureClient,
  planId: number,
  suiteId: number,
  testCaseId: number,
  configurationName?: string,
): Promise<{ id: number; configurationName: string }[]> {
  const res = await client.request<{ value: TestPointDto[] }>(
    'GET',
    `testplan/Plans/${planId}/Suites/${suiteId}/TestPoint`,
    { query: { testCaseId } },
  );
  const wanted = configurationName?.toLowerCase();
  return res.value
    .map((p) => ({ id: p.id, configurationName: p.configuration?.name ?? '' }))
    .filter((p) => wanted === undefined || p.configurationName.toLowerCase() === wanted);
}

export async function findRunByFingerprint(client: AzureClient, planId: number, fp: string): Promise<number | null> {
  const marker = `[azure-testruns:${fp}]`;
  // Runs-List devuelve los ids en orden ascendente: se recorren todas las páginas.
  for (let skip = 0; ; skip += RUNS_PAGE_SIZE) {
    const res = await client.request<{ value: { id: number; state?: string; comment?: string }[] }>('GET', 'test/runs', {
      query: { planId, automated: true, includeRunDetails: true, $top: RUNS_PAGE_SIZE, $skip: skip },
    });
    const run = res.value.find((r) => r.state !== 'Aborted' && (r.comment ?? '').includes(marker));
    if (run) return run.id;
    if (res.value.length < RUNS_PAGE_SIZE) return null;
  }
}

export async function createRun(
  client: AzureClient,
  input: { name: string; planId: number; pointIds: number[]; comment: string; buildId?: number },
): Promise<{ id: number; webUrl: string }> {
  const body: Record<string, unknown> = {
    name: input.name,
    plan: { id: input.planId },
    comment: input.comment,
    automated: true,
    state: 'InProgress',
  };
  if (input.pointIds.length > 0) body.pointIds = input.pointIds;
  if (input.buildId !== undefined) body.build = { id: input.buildId };
  const res = await client.request<{ id: number }>('POST', 'test/runs', { body });
  return { id: res.id, webUrl: `${client.baseUrl}/_testManagement/runs?_a=runCharts&runId=${res.id}` };
}

export async function listRunResults(client: AzureClient, runId: number): Promise<{ id: number; pointId: number }[]> {
  const out: { id: number; pointId: number }[] = [];
  for (let skip = 0; ; skip += RESULTS_PAGE_SIZE) {
    const res = await client.request<{ value: { id: number; testPoint: { id: string | number } }[] }>(
      'GET',
      `test/Runs/${runId}/results`,
      { query: { $top: RESULTS_PAGE_SIZE, $skip: skip } },
    );
    for (const r of res.value) out.push({ id: r.id, pointId: Number(r.testPoint.id) });
    if (res.value.length < RESULTS_PAGE_SIZE) return out;
  }
}

export async function updateResults(client: AzureClient, runId: number, updates: ResultUpdate[]): Promise<void> {
  for (let i = 0; i < updates.length; i += BATCH_SIZE) {
    const body = updates.slice(i, i + BATCH_SIZE).map((u) => ({ ...u, state: 'Completed' }));
    await client.request('PATCH', `test/Runs/${runId}/results`, { body });
  }
}

/** Revisión actual de cada Test Case: Azure la exige en los resultados de un run con plan. */
async function getTestCaseRevisions(client: AzureClient, ids: number[]): Promise<Map<number, number>> {
  const res = await client.request<{ value?: { id: number; rev: number }[] }>('GET', 'wit/workitems', {
    query: { ids: [...new Set(ids)].join(','), fields: 'System.Rev' },
  });
  return new Map((res?.value ?? []).map((w) => [w.id, w.rev]));
}

/** Agrega resultados a un run (sin points previos); devuelve los ids creados en el mismo orden. */
export async function addResults(client: AzureClient, runId: number, results: NewResult[]): Promise<number[]> {
  const ids: number[] = [];
  for (let i = 0; i < results.length; i += BATCH_SIZE) {
    const batch = results.slice(i, i + BATCH_SIZE);
    const revisions = await getTestCaseRevisions(
      client,
      batch.map((r) => r.testCaseId),
    );
    const body = batch.map(({ testPointId, testCaseId, ...rest }) => {
      const testCaseRevision = revisions.get(testCaseId);
      if (testCaseRevision === undefined) {
        throw new Error(`Azure DevOps no devolvió la revisión del caso TC-${testCaseId}.`);
      }
      return {
        testPoint: { id: String(testPointId) },
        testCase: { id: String(testCaseId) },
        testCaseRevision,
        state: 'Completed',
        ...rest,
      };
    });
    const res = await client.request<{ value: { id: number }[] }>('POST', `test/Runs/${runId}/results`, { body });
    ids.push(...res.value.map((r) => r.id));
  }
  return ids;
}

export async function addResultScreenshot(
  client: AzureClient,
  runId: number,
  resultId: number,
  filePath: string,
): Promise<void> {
  // La ruta puede estar obsoleta: sin archivo no hay nada que subir.
  if (!existsSync(filePath)) return;
  const stream = (await readFile(filePath)).toString('base64');
  await client.request('POST', `test/Runs/${runId}/Results/${resultId}/attachments`, {
    body: { stream, fileName: basename(filePath), attachmentType: 'GeneralAttachment' },
  });
}

export async function completeRun(client: AzureClient, runId: number, state: 'Completed' | 'Aborted'): Promise<void> {
  await client.request('PATCH', `test/Runs/${runId}`, { body: { state } });
}
