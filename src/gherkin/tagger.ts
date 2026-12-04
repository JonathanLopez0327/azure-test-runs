/**
 * Agrega `tag` al escenario. Con `tagLine` lo anexa al final de esa línea;
 * sin él inserta una línea nueva antes de `scenarioLine` con su misma sangría.
 * Ambos números son 1-based. El resto del contenido queda intacto.
 */
export function addTag(content: string, scenarioLine: number, tagLine: number | undefined, tag: string): string {
  const eol = content.includes('\r\n') ? '\r\n' : '\n';
  const lines = content.split(eol);
  if (tagLine !== undefined) {
    const i = tagLine - 1;
    lines[i] = `${lines[i]!.replace(/\s+$/, '')} ${tag}`;
  } else {
    const i = scenarioLine - 1;
    const indent = /^[ \t]*/.exec(lines[i]!)![0];
    lines.splice(i, 0, `${indent}${tag}`);
  }
  return lines.join(eol);
}
