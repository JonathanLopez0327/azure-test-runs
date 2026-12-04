import { existsSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { basename } from 'node:path';
import type { Outcome } from '../links.js';
import type { AzureClient } from './client.js';

const BATCH_SIZE = 100;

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
  const res = await client.request<{ value: { id: number; state?: string; comment?: string }[] }>('GET', 'test/runs', {
    query: { planId, automated: true, includeRunDetails: true, $top: 100 },
  });
  const marker = `[azure-testruns:${fp}]`;
  const run = res.value.find((r) => r.state !== 'Aborted' && (r.comment ?? '').includes(marker));
  return run ? run.id : null;
}

export async function createRun(
  client: AzureClient,
  input: { name: string; planId: number; pointIds: number[]; comment: string; buildId?: number },
): Promise<{ id: number; webUrl: string }> {
  const body: Record<string, unknown> = {
    name: input.name,
    plan: { id: input.planId },
    pointIds: input.pointIds,
    comment: input.comment,
    automated: true,
    state: 'InProgress',
  };
  if (input.buildId !== undefined) body.build = { id: input.buildId };
  const res = await client.request<{ id: number }>('POST', 'test/runs', { body });
  return { id: res.id, webUrl: `${client.baseUrl}/_testManagement/runs?_a=runCharts&runId=${res.id}` };
}

export async function listRunResults(client: AzureClient, runId: number): Promise<{ id: number; pointId: number }[]> {
  const res = await client.request<{ value: { id: number; testPoint: { id: string | number } }[] }>(
    'GET',
    `test/Runs/${runId}/results`,
  );
  return res.value.map((r) => ({ id: r.id, pointId: Number(r.testPoint.id) }));
}

export async function updateResults(client: AzureClient, runId: number, updates: ResultUpdate[]): Promise<void> {
  for (let i = 0; i < updates.length; i += BATCH_SIZE) {
    const body = updates.slice(i, i + BATCH_SIZE).map((u) => ({ ...u, state: 'Completed' }));
    await client.request('PATCH', `test/Runs/${runId}/results`, { body });
  }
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
