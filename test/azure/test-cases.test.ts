import { DOMParser } from '@xmldom/xmldom';
import { describe, expect, it } from 'vitest';
import type { AzureClient, RequestOptions } from '../../src/azure/client.js';
import {
  addCaseToSuite,
  buildStepsXml,
  createTestCase,
  findCaseByTitle,
  toAzureSteps,
} from '../../src/azure/test-cases.js';

interface Call {
  method: string;
  path: string;
  opts?: RequestOptions;
}

function fakeClient(responses: unknown[] = []): { client: AzureClient; calls: Call[] } {
  const calls: Call[] = [];
  const queue = [...responses];
  const client: AzureClient = {
    baseUrl: 'https://dev.azure.com/org/proj',
    requestWithHeaders: async <T>(method: string, path: string, opts?: RequestOptions) => {
      calls.push({ method, path, opts });
      const next = queue.shift() as { __headers?: Record<string, string> } & Record<string, unknown>;
      const { __headers, ...body } = next ?? {};
      return { body: (next === undefined ? undefined : __headers ? body : next) as T, headers: new Headers(__headers) };
    },
    request: async <T>(method: string, path: string, opts?: RequestOptions) => {
      calls.push({ method, path, opts });
      return queue.shift() as T;
    },
  };
  return { client, calls };
}

describe('toAzureSteps', () => {
  it('agrupa Given/And/When/Then/And en 2 pasos', () => {
    const steps = toAzureSteps([
      { keyword: 'Dado ', text: 'un usuario', type: 'Context' },
      { keyword: 'Y ', text: 'una cuenta', type: 'Conjunction' },
      { keyword: 'Cuando ', text: 'transfiere', type: 'Action' },
      { keyword: 'Entonces ', text: 've el saldo', type: 'Outcome' },
      { keyword: 'Y ', text: 've el comprobante', type: 'Conjunction' },
    ]);
    expect(steps).toEqual([
      { action: 'Dado un usuario\nY una cuenta', expected: '' },
      { action: 'Cuando transfiere', expected: 'Entonces ve el saldo\nY ve el comprobante' },
    ]);
  });

  it('un Outcome sin paso previo abre uno con acción vacía', () => {
    expect(toAzureSteps([{ keyword: 'Entonces ', text: 'ok', type: 'Outcome' }])).toEqual([
      { action: '', expected: 'Entonces ok' },
    ]);
  });
});

describe('buildStepsXml', () => {
  it('produce XML válido y conserva el texto original', () => {
    const original = 'Cuando ingreso "<monto>" & confirmo \'ya\'';
    const xml = buildStepsXml([{ action: original, expected: 'Entonces ok' }]);
    const doc = new DOMParser().parseFromString(xml, 'text/xml');
    const root = doc.documentElement!;
    expect(root.getAttribute('last')).toBe('1');
    const strings = doc.getElementsByTagName('parameterizedString');
    expect(strings.length).toBe(2);
    const html = strings[0]!.textContent!;
    const decoded = html
      .replace(/&lt;/g, '<')
      .replace(/&gt;/g, '>')
      .replace(/&quot;/g, '"')
      .replace(/&#39;/g, "'")
      .replace(/&amp;/g, '&');
    expect(decoded).toBe(original);
    expect(xml).toContain('type="ValidateStep"');
  });
});

describe('createTestCase', () => {
  const base = {
    title: 'Mi caso',
    steps: [{ action: 'a', expected: 'b' }],
    tags: ['x', 'y'],
    automatedTestName: 'Mi caso',
    automatedTestType: 'Playwright',
  };

  it('envía JSON Patch con los campos requeridos', async () => {
    const { client, calls } = fakeClient([{ id: 77 }]);
    const id = await createTestCase(client, { ...base, areaPath: 'P\\A', parametersXml: '<p/>' });
    expect(id).toBe(77);
    expect(calls[0]!.method).toBe('POST');
    expect(calls[0]!.path).toBe('wit/workitems/$Test%20Case');
    expect(calls[0]!.opts?.contentType).toBe('application/json-patch+json');
    const body = calls[0]!.opts!.body as { op: string; path: string; value: string }[];
    const map = Object.fromEntries(body.map((o) => [o.path, o.value]));
    expect(body.every((o) => o.op === 'add')).toBe(true);
    expect(map['/fields/System.Title']).toBe('Mi caso');
    expect(map['/fields/System.Tags']).toBe('x; y');
    expect(map['/fields/System.AreaPath']).toBe('P\\A');
    expect(map['/fields/Microsoft.VSTS.TCM.AutomationStatus']).toBe('Automated');
    expect(map['/fields/Microsoft.VSTS.TCM.AutomatedTestName']).toBe('Mi caso');
    expect(map['/fields/Microsoft.VSTS.TCM.AutomatedTestType']).toBe('Playwright');
    expect(map['/fields/Microsoft.VSTS.TCM.Steps']).toContain('<steps');
    expect(map['/fields/Microsoft.VSTS.TCM.LocalDataSource']).toBe('<p/>');
  });

  it('falla si Azure no devuelve el id', async () => {
    const { client } = fakeClient([{}]);
    await expect(createTestCase(client, base)).rejects.toThrow('Azure DevOps no devolvió el id del caso creado.');
  });

  it('sin areaPath ni parametersXml no manda esos campos', async () => {
    const { client, calls } = fakeClient([{ id: 1 }]);
    await createTestCase(client, base);
    const paths = (calls[0]!.opts!.body as { path: string }[]).map((o) => o.path);
    expect(paths).not.toContain('/fields/System.AreaPath');
    expect(paths).not.toContain('/fields/Microsoft.VSTS.TCM.LocalDataSource');
    expect(paths).toHaveLength(6);
  });
});

describe('findCaseByTitle', () => {
  it('sigue la paginación y encuentra el título en la segunda página', async () => {
    const { client, calls } = fakeClient([
      { value: [{ workItem: { id: 1, name: 'Otro' } }], __headers: { 'x-ms-continuationtoken': 'tok' } },
      { value: [{ workItem: { id: 2, name: 'Buscado' } }] },
    ]);
    expect(await findCaseByTitle(client, 5, 6, 'Buscado')).toBe(2);
    expect(calls[0]!.path).toBe('testplan/Plans/5/Suites/6/TestCase');
    expect(calls[1]!.opts?.query?.continuationToken).toBe('tok');
  });

  it('acepta el token en el cuerpo', async () => {
    const { client, calls } = fakeClient([
      { value: [], continuationToken: 'b' },
      { value: [{ workItem: { id: 3, name: 'Z' } }] },
    ]);
    expect(await findCaseByTitle(client, 5, 6, 'Z')).toBe(3);
    expect(calls[1]!.opts?.query?.continuationToken).toBe('b');
  });

  it('devuelve null si no existe', async () => {
    const { client } = fakeClient([{ value: [{ workItem: { id: 1, name: 'Otro' } }] }]);
    expect(await findCaseByTitle(client, 5, 6, 'X')).toBeNull();
  });
});

describe('addCaseToSuite', () => {
  it('publica el work item en la suite', async () => {
    const { client, calls } = fakeClient([{}]);
    await addCaseToSuite(client, 5, 6, 9);
    expect(calls[0]).toMatchObject({
      method: 'POST',
      path: 'testplan/Plans/5/Suites/6/TestCase',
      opts: { body: [{ workItem: { id: 9 } }] },
    });
  });
});
