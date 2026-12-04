const MAX_COMMENT = 1000;
const MAX_STACK = 1000;
const MAX_ERROR = 4000;

export function truncate(text: string, max: number): string {
  return text.length > max ? `${text.slice(0, max - 1)}…` : text;
}

/** Aplica los límites de Azure a los textos del resultado (mensaje 4000, stack y comentario 1000). */
export function limitResultText<T extends { errorMessage?: string; stackTrace?: string; comment?: string }>(f: T): T {
  const out = { ...f };
  if (out.errorMessage) out.errorMessage = truncate(out.errorMessage, MAX_ERROR);
  if (out.stackTrace) out.stackTrace = truncate(out.stackTrace, MAX_STACK);
  if (out.comment) out.comment = truncate(out.comment, MAX_COMMENT);
  return out;
}
