import { describe, expect, it, vi } from 'vitest';
import { AzureError, createClient, isAuthFailure } from '../../src/azure/client.js';

const base = { organization: 'o', project: 'p', pat: 'secreto' };

function json(status: number, body: unknown, headers: Record<string, string> = {}): Response {
  return new Response(typeof body === 'string' ? body : JSON.stringify(body), { status, headers });
}

describe('createClient', () => {
  it('requestWithHeaders devuelve cuerpo y encabezados', async () => {
    const fetchImpl = vi.fn().mockResolvedValue(json(200, { v: 1 }, { 'x-ms-continuationtoken': 'abc' }));
    const client = createClient({ ...base, fetchImpl });
    const result = await client.requestWithHeaders('GET', 'x');
    expect(result.body).toEqual({ v: 1 });
    expect(result.headers.get('x-ms-continuationtoken')).toBe('abc');
  });

  it('arma la URL, la autenticación y api-version', async () => {
    const fetchImpl = vi.fn().mockResolvedValue(json(200, { ok: true }));
    const client = createClient({ ...base, fetchImpl });
    expect(client.baseUrl).toBe('https://dev.azure.com/o/p');
    await client.request('GET', 'test/runs', { query: { planId: 5 } });
    const [url, init] = fetchImpl.mock.calls[0];
    expect(url).toBe('https://dev.azure.com/o/p/_apis/test/runs?planId=5&api-version=7.1');
    expect(init.headers.Authorization).toBe('Basic ' + Buffer.from(':secreto').toString('base64'));
  });

  it('reintenta ante 429 respetando Retry-After', async () => {
    const fetchImpl = vi
      .fn()
      .mockResolvedValueOnce(json(429, 'lento', { 'Retry-After': '2' }))
      .mockResolvedValueOnce(json(200, { v: 1 }));
    const sleep = vi.fn().mockResolvedValue(undefined);
    const client = createClient({ ...base, fetchImpl, sleep });
    await expect(client.request('GET', 'x')).resolves.toEqual({ v: 1 });
    expect(sleep).toHaveBeenCalledWith(2000);
  });

  it('reintenta como máximo 3 veces', async () => {
    const fetchImpl = vi.fn().mockImplementation(async () => json(503, 'caído'));
    const sleep = vi.fn().mockResolvedValue(undefined);
    const client = createClient({ ...base, fetchImpl, sleep });
    await expect(client.request('GET', 'x')).rejects.toMatchObject({ status: 503 });
    expect(fetchImpl).toHaveBeenCalledTimes(4);
  });

  it('un error 401 no filtra el PAT y acota el cuerpo', async () => {
    const fetchImpl = vi.fn().mockResolvedValue(json(401, 'a'.repeat(1000)));
    const client = createClient({ ...base, fetchImpl });
    const error = await client.request('GET', 'x').catch((e: unknown) => e);
    expect(error).toBeInstanceOf(AzureError);
    const azure = error as AzureError;
    expect(azure.status).toBe(401);
    expect(azure.message.startsWith('Azure DevOps respondió 401')).toBe(true);
    expect(azure.message.length).toBeLessThanOrEqual('Azure DevOps respondió 401: '.length + 300);
    expect(String(error)).not.toContain('secreto');
  });

  it('envía el contentType indicado y el cuerpo JSON', async () => {
    const fetchImpl = vi.fn().mockResolvedValue(json(200, {}));
    const client = createClient({ ...base, fetchImpl });
    await client.request('PATCH', 'wit/workitems/1', {
      body: [{ op: 'add' }],
      contentType: 'application/json-patch+json',
    });
    const init = fetchImpl.mock.calls[0][1];
    expect(init.headers['Content-Type']).toBe('application/json-patch+json');
    expect(init.body).toBe('[{"op":"add"}]');
  });

  it('un 203 con HTML se trata como PAT inválido', async () => {
    const fetchImpl = vi.fn().mockResolvedValue(json(203, '<html>secreto sign in</html>'));
    const client = createClient({ ...base, fetchImpl });
    const error = await client.request('GET', 'x').catch((e: unknown) => e);
    expect(error).toBeInstanceOf(AzureError);
    expect((error as AzureError).status).toBe(203);
    expect((error as AzureError).message).toBe(
      'Azure DevOps no devolvió JSON (status 203): el PAT puede ser inválido o no tener permisos.',
    );
    expect(String(error)).not.toContain('secreto');
    expect(String(error)).not.toContain('html');
  });

  it('un 200 con cuerpo que no es JSON lanza AzureError', async () => {
    const fetchImpl = vi.fn().mockResolvedValue(json(200, '<html>'));
    const client = createClient({ ...base, fetchImpl });
    await expect(client.request('GET', 'x')).rejects.toBeInstanceOf(AzureError);
  });

  it('un 204 vacío resuelve a undefined', async () => {
    const fetchImpl = vi.fn().mockResolvedValue(new Response(null, { status: 204 }));
    const client = createClient({ ...base, fetchImpl });
    await expect(client.request('DELETE', 'x')).resolves.toBeUndefined();
  });

  it('un 203 con cuerpo vacío también lanza AzureError', async () => {
    const fetchImpl = vi.fn().mockResolvedValue(new Response(null, { status: 203 }));
    const client = createClient({ ...base, fetchImpl });
    const error = await client.request('GET', 'x').catch((e: unknown) => e);
    expect(error).toBeInstanceOf(AzureError);
    expect((error as AzureError).status).toBe(203);
  });

  it('POST no reintenta ante 5xx, pero sí ante 429', async () => {
    const sleep = vi.fn().mockResolvedValue(undefined);
    const f500 = vi.fn().mockResolvedValue(json(503, 'caído'));
    await expect(createClient({ ...base, fetchImpl: f500, sleep }).request('POST', 'x', { body: {} })).rejects.toMatchObject({ status: 503 });
    expect(f500).toHaveBeenCalledTimes(1);
    const f429 = vi
      .fn()
      .mockResolvedValueOnce(json(429, 'lento'))
      .mockResolvedValueOnce(json(200, { v: 1 }));
    await expect(createClient({ ...base, fetchImpl: f429, sleep }).request('POST', 'x', { body: {} })).resolves.toEqual({ v: 1 });
  });
});

describe('isAuthFailure', () => {
  it('es true para 401, 403 y 203', () => {
    for (const status of [401, 403, 203]) expect(isAuthFailure(new AzureError(status, 'x'))).toBe(true);
  });
  it('es true para el error de "no devolvió JSON" aunque el status sea 200', () => {
    expect(isAuthFailure(new AzureError(200, '', 'Azure DevOps no devolvió JSON (status 200): x'))).toBe(true);
  });
  it('es false para 500 y errores ajenos', () => {
    expect(isAuthFailure(new AzureError(500, 'x'))).toBe(false);
    expect(isAuthFailure(new Error('x'))).toBe(false);
    expect(isAuthFailure('x')).toBe(false);
  });
});
