const pad = (n: number): string => String(n).padStart(2, '0');

/** Fecha y hora local con formato `AAAA-MM-DD HH:MM`. */
export function localStamp(d: Date): string {
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}
