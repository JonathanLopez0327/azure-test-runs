const API_VERSION = '7.1';
const MAX_RETRIES = 3;
const MAX_BODY_CHARS = 300;

export class AzureError extends Error {
  constructor(
    public readonly status: number,
    detail: string,
    message?: string,
  ) {
    super(message ?? `Azure DevOps respondió ${status}: ${detail.slice(0, MAX_BODY_CHARS)}`);
    this.name = 'AzureError';
  }
}

const NOT_JSON_PREFIX = 'Azure DevOps no devolvió JSON';

/** Credenciales rechazadas o sin permisos: 401, 403, 203 o respuesta que no es JSON. */
export function isAuthFailure(error: unknown): boolean {
  if (!(error instanceof AzureError)) return false;
  return [401, 403, 203].includes(error.status) || error.message.startsWith(NOT_JSON_PREFIX);
}

export interface RequestOptions {
  query?: Record<string, string | number | boolean>;
  body?: unknown;
  contentType?: string;
}

export interface AzureClient {
  request<T>(method: string, path: string, opts?: RequestOptions): Promise<T>;
  requestWithHeaders<T>(method: string, path: string, opts?: RequestOptions): Promise<{ body: T; headers: Headers }>;
  baseUrl: string;
}

export interface ClientConfig {
  organization: string;
  project: string;
  pat: string;
  fetchImpl?: typeof fetch;
  sleep?: (ms: number) => Promise<void>;
}

const defaultSleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

function retryDelay(response: Response, attempt: number): number {
  const seconds = Number(response.headers.get('Retry-After'));
  if (Number.isFinite(seconds) && seconds > 0) return seconds * 1000;
  return 500 * 2 ** attempt;
}

export function createClient(cfg: ClientConfig): AzureClient {
  const fetchImpl = cfg.fetchImpl ?? fetch;
  const sleep = cfg.sleep ?? defaultSleep;
  const baseUrl = `https://dev.azure.com/${cfg.organization}/${cfg.project}`;
  const authorization = 'Basic ' + Buffer.from(`:${cfg.pat}`).toString('base64');

  async function requestWithHeaders<T>(
    method: string,
    path: string,
    opts: RequestOptions = {},
  ): Promise<{ body: T; headers: Headers }> {
    const params = new URLSearchParams();
    for (const [key, value] of Object.entries(opts.query ?? {})) params.set(key, String(value));
    if (!params.has('api-version')) params.set('api-version', API_VERSION);
    const url = `${baseUrl}/_apis/${path}?${params.toString()}`;

    const headers: Record<string, string> = { Authorization: authorization, Accept: 'application/json' };
    if (opts.body !== undefined) headers['Content-Type'] = opts.contentType ?? 'application/json';
    const body = opts.body === undefined ? undefined : JSON.stringify(opts.body);

    for (let attempt = 0; ; attempt++) {
      const response = await fetchImpl(url, { method, headers, body });
      if (response.ok) {
        const text = await response.text();
        const notJson = (): AzureError =>
          // Azure DevOps responde 203 + HTML de inicio de sesión ante un PAT inválido; no se cita el cuerpo.
          new AzureError(
            response.status,
            '',
            `${NOT_JSON_PREFIX} (status ${response.status}): el PAT puede ser inválido o no tener permisos.`,
          );
        if (response.status === 203) throw notJson();
        if (!text) return { body: undefined as T, headers: response.headers };
        try {
          return { body: JSON.parse(text) as T, headers: response.headers };
        } catch {
          throw notJson();
        }
      }
      // POST solo reintenta ante 429: un 5xx puede haber confirmado la creación y duplicaría runs o casos.
      const retryable = response.status === 429 || (method !== 'POST' && response.status >= 500);
      if (retryable && attempt < MAX_RETRIES) {
        await sleep(retryDelay(response, attempt));
        continue;
      }
      throw new AzureError(response.status, await response.text());
    }
  }

  async function request<T>(method: string, path: string, opts: RequestOptions = {}): Promise<T> {
    return (await requestWithHeaders<T>(method, path, opts)).body;
  }

  return { request, requestWithHeaders, baseUrl };
}
