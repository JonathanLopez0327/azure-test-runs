import { closeSync, existsSync, openSync, readSync, readdirSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { isAbsolute, join, resolve, sep } from 'node:path';
import { normalizeTag, type Outcome } from '../links.js';

export interface NormalizedResult {
  uuid: string;
  historyId: string;
  name: string;
  tags: string[];
  outcome: Outcome;
  start: number;
  stop: number;
  errorMessage?: string;
  stackTrace?: string;
  failedSteps: string[];
  screenshot?: string;
}

interface RawAttachment {
  source?: string;
  type?: string;
}
interface RawStep {
  name?: string;
  status?: string;
  steps?: RawStep[];
  attachments?: RawAttachment[];
}
interface RawResult extends RawStep {
  uuid?: string;
  historyId?: string;
  statusDetails?: { message?: string; trace?: string };
  labels?: { name: string; value: string }[];
  start?: number;
  stop?: number;
}

function toOutcome(status: string | undefined): Outcome {
  switch (status) {
    case 'passed':
      return 'Passed';
    case 'failed':
    case 'broken':
      return 'Failed';
    case 'skipped':
      return 'NotExecuted';
    default:
      return 'Inconclusive';
  }
}

function collectFailedSteps(steps: RawStep[] | undefined, out: string[]): string[] {
  for (const step of steps ?? []) {
    if (step.status === 'failed' || step.status === 'broken') {
      if (step.name) out.push(step.name);
    }
    collectFailedSteps(step.steps, out);
  }
  return out;
}

function findPng(node: RawStep): string | undefined {
  for (const a of node.attachments ?? []) {
    if (a.type === 'image/png' && a.source) return a.source;
  }
  for (const step of node.steps ?? []) {
    const found = findPng(step);
    if (found) return found;
  }
  return undefined;
}

const PNG_MAGIC = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const MAX_SCREENSHOT_BYTES = 5 * 1024 * 1024;

/** Acepta la captura solo si queda dentro del directorio de resultados, es PNG y pesa ≤ 5 MB. */
function safeScreenshot(dir: string, source: string): string | undefined {
  if (isAbsolute(source) || source.split(/[\\/]/).includes('..')) return undefined;
  try {
    const root = realpathSync(dir) + sep;
    const file = realpathSync(resolve(dir, source));
    if (!file.startsWith(root)) return undefined;
    const st = statSync(file);
    if (!st.isFile() || st.size > MAX_SCREENSHOT_BYTES) return undefined;
    const head = Buffer.alloc(PNG_MAGIC.length);
    const fd = openSync(file, 'r');
    try {
      readSync(fd, head, 0, head.length, 0);
    } finally {
      closeSync(fd);
    }
    return head.equals(PNG_MAGIC) ? file : undefined;
  } catch {
    return undefined;
  }
}

function normalize(raw: RawResult, dir: string): NormalizedResult | null {
  if (!raw.uuid) return null;
  const png = findPng(raw);
  const result: NormalizedResult = {
    uuid: raw.uuid,
    historyId: raw.historyId ?? raw.uuid,
    name: raw.name ?? raw.uuid,
    tags: (raw.labels ?? []).filter((l) => l.name === 'tag').map((l) => normalizeTag(l.value)),
    outcome: toOutcome(raw.status),
    start: raw.start ?? 0,
    stop: raw.stop ?? raw.start ?? 0,
    failedSteps: collectFailedSteps(raw.steps, []),
  };
  if (raw.statusDetails?.message) result.errorMessage = raw.statusDetails.message;
  if (raw.statusDetails?.trace) result.stackTrace = raw.statusDetails.trace;
  const shot = png ? safeScreenshot(dir, png) : undefined;
  if (shot) result.screenshot = shot;
  return result;
}

/** Lee los `*-result.json` de los directorios; por `historyId` repetido gana el de mayor `stop`. */
export function readAllureResults(dirs: string[], warn: (msg: string) => void = () => undefined): NormalizedResult[] {
  const byHistory = new Map<string, NormalizedResult>();
  for (const dir of dirs) {
    if (!existsSync(dir) || !statSync(dir).isDirectory()) {
      throw new Error(`No existe la carpeta de resultados de Allure: ${dir}`);
    }
    for (const file of readdirSync(dir).sort()) {
      if (!file.endsWith('-result.json')) continue;
      let raw: RawResult;
      try {
        raw = JSON.parse(readFileSync(join(dir, file), 'utf8')) as RawResult;
      } catch {
        warn(`Archivo de resultado inválido (se omite): ${join(dir, file)}`);
        continue;
      }
      const result = normalize(raw, dir);
      if (!result) continue;
      const previous = byHistory.get(result.historyId);
      if (!previous || result.stop > previous.stop) byHistory.set(result.historyId, result);
    }
  }
  return [...byHistory.values()];
}
