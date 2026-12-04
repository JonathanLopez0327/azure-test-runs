/**
 * Agrega `tag` al escenario. Con `tagLine` lo anexa al final de esa línea;
 * sin él inserta una línea nueva antes de `scenarioLine` con su misma sangría.
 * Ambos números son 1-based. El resto del contenido queda intacto; el tag se
 * inserta antes de un comentario final. Insertar una línea nueva desplaza las
 * líneas posteriores: quien llame debe reescanear o aplicar de abajo hacia arriba.
 */
export function addTag(content: string, scenarioLine: number, tagLine: number | undefined, tag: string): string {
  const eol = content.includes('\r\n') ? '\r\n' : '\n';
  const lines = content.split(eol);
  if (tagLine !== undefined) {
    const i = tagLine - 1;
    const line = lines[i]!;
    const comment = /(^|\s)#/.exec(line);
    const code = comment ? line.slice(0, comment.index) : line;
    const at = code.trimEnd().length;
    lines[i] = `${line.slice(0, at)} ${tag}${line.slice(at)}`;
  } else {
    const i = scenarioLine - 1;
    const indent = /^[ \t]*/.exec(lines[i]!)![0];
    lines.splice(i, 0, `${indent}${tag}`);
  }
  return lines.join(eol);
}
