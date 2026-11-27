import crypto from 'node:crypto';

/**
 * Deterministic JSON used by commitments. Object keys are recursively sorted
 * lexicographically and output contains no insignificant whitespace.
 */
export function canonicalStringify(value) {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) {
    return `[${value.map((item) => canonicalStringify(item)).join(',')}]`;
  }
  const entries = Object.entries(value)
    .filter(([, v]) => v !== undefined)
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  return `{${entries
    .map(([key, v]) => `${JSON.stringify(key)}:${canonicalStringify(v)}`)
    .join(',')}}`;
}

export const COMMITMENT_FIELDS = [
  'chainId',
  'round',
  'bidder',
  'beneficiary',
  'price',
  'quantity',
  'salt',
];

/** Extract exactly the seven fields covered by the commitment hash. */
export function commitmentPreimage(input) {
  const out = {};
  for (const key of COMMITMENT_FIELDS) {
    if (!Object.prototype.hasOwnProperty.call(input, key)) {
      throw new TypeError(`commitment reveal missing ${key}`);
    }
    out[key] = input[key];
  }
  return out;
}

export function commitmentHash(input) {
  const preimage = commitmentPreimage(input);
  return crypto.createHash('sha256').update(canonicalStringify(preimage), 'utf8').digest('hex');
}

export function timingSafeEqualHex(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string') return false;
  const ba = Buffer.from(a.toLowerCase(), 'hex');
  const bb = Buffer.from(b.toLowerCase(), 'hex');
  if (ba.length === 0 || ba.length !== bb.length) return false;
  return crypto.timingSafeEqual(ba, bb);
}
