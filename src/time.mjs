export function ms(value) {
  if (value instanceof Date) return value.getTime();
  if (typeof value === 'number') return value;
  const t = Date.parse(value);
  if (!Number.isFinite(t)) throw new TypeError(`invalid time: ${String(value)}`);
  return t;
}

export function iso(value) {
  return new Date(ms(value)).toISOString();
}

/** UTC calendar day as YYYY-MM-DD. Accepts a date or timestamp. */
export function day(value) {
  if (typeof value === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(value)) return value;
  return iso(value).slice(0, 10);
}

export function atOrBefore(value, deadline) {
  return ms(value) <= ms(deadline);
}

export function strictlyAfterAndAtOrBefore(value, startExclusive, endInclusive) {
  const t = ms(value);
  return t > ms(startExclusive) && t <= ms(endInclusive);
}
