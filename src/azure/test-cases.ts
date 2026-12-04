import type { AzureClient } from './client.js';
import type { GherkinStep } from '../gherkin/scanner.js';

export interface AzureStep {
  action: string;
  expected: string;
}

export interface CreateTestCaseInput {
  title: string;
  steps: AzureStep[];
  tags: string[];
  areaPath?: string;
  automatedTestName: string;
  automatedTestType: string;
  parametersXml?: string;
}

/** Agrupa los pasos Gherkin: Context/Action abren paso; Outcome (y sus Conjunction) van a "expected". */
export function toAzureSteps(steps: (GherkinStep & { type: string })[]): AzureStep[] {
  const result: AzureStep[] = [];
  let inOutcome = false;
  for (const step of steps) {
    const line = `${step.keyword.trim()} ${step.text}`;
    const last = result[result.length - 1];
    if (step.type === 'Outcome') {
      if (!last) result.push({ action: '', expected: line });
      else last.expected = last.expected ? `${last.expected}\n${line}` : line;
      inOutcome = true;
    } else if (step.type === 'Conjunction' && last) {
      if (inOutcome) last.expected = `${last.expected}\n${line}`;
      else last.action = `${last.action}\n${line}`;
    } else {
      // Context, Action, Unknown (como Action) o Conjunction sin paso previo abren un paso nuevo.
      result.push({ action: line, expected: '' });
      inOutcome = false;
    }
  }
  return result;
}

function escapeHtml(text: string): string {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

// Azure guarda el texto como HTML escapado dentro del XML: primero HTML y luego XML.
function escapeXml(text: string): string {
  return text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

function param(text: string): string {
  return `<parameterizedString isformatted="true">${escapeXml(escapeHtml(text))}</parameterizedString>`;
}

export function buildStepsXml(steps: AzureStep[]): string {
  const body = steps
    .map(
      (step, index) =>
        `<step id="${index + 1}" type="ValidateStep">${param(step.action)}${param(step.expected)}<description/></step>`,
    )
    .join('');
  return `<steps id="0" last="${steps.length}">${body}</steps>`;
}

interface SuiteCasePage {
  value?: { workItem: { id: number; name: string } }[];
  continuationToken?: string;
}

/**
 * Busca un caso por título exacto dentro de la suite. Azure DevOps entrega el token
 * de paginación en el encabezado `x-ms-continuationtoken`; si no viene, se usa el
 * campo `continuationToken` del cuerpo. Se reenvía como query `continuationToken`.
 */
export async function findCaseByTitle(
  client: AzureClient,
  planId: number,
  suiteId: number,
  title: string,
): Promise<number | null> {
  let token: string | undefined;
  do {
    const { body: page, headers } = await client.requestWithHeaders<SuiteCasePage>(
      'GET',
      `testplan/Plans/${planId}/Suites/${suiteId}/TestCase`,
      token ? { query: { continuationToken: token } } : undefined,
    );
    const found = (page.value ?? []).find((entry) => entry.workItem.name === title);
    if (found) return found.workItem.id;
    token = headers.get('x-ms-continuationtoken') || page.continuationToken || undefined;
  } while (token);
  return null;
}

export async function createTestCase(client: AzureClient, input: CreateTestCaseInput): Promise<number> {
  const fields: [string, string][] = [
    ['System.Title', input.title],
    ['Microsoft.VSTS.TCM.Steps', buildStepsXml(input.steps)],
    ['System.Tags', input.tags.join('; ')],
    ['Microsoft.VSTS.TCM.AutomationStatus', 'Automated'],
    ['Microsoft.VSTS.TCM.AutomatedTestName', input.automatedTestName],
    ['Microsoft.VSTS.TCM.AutomatedTestType', input.automatedTestType],
  ];
  if (input.areaPath) fields.push(['System.AreaPath', input.areaPath]);
  if (input.parametersXml) fields.push(['Microsoft.VSTS.TCM.LocalDataSource', input.parametersXml]);
  const body = fields.map(([ref, value]) => ({ op: 'add', path: `/fields/${ref}`, value }));
  const created = await client.request<{ id: number }>('POST', 'wit/workitems/$Test%20Case', {
    body,
    contentType: 'application/json-patch+json',
  });
  if (typeof created?.id !== 'number') throw new Error('Azure DevOps no devolvió el id del caso creado.');
  return created.id;
}

export async function addCaseToSuite(
  client: AzureClient,
  planId: number,
  suiteId: number,
  testCaseId: number,
): Promise<void> {
  await client.request('POST', `testplan/Plans/${planId}/Suites/${suiteId}/TestCase`, {
    body: [{ workItem: { id: testCaseId } }],
  });
}
