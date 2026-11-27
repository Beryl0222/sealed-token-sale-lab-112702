/**
 * Decimal helpers. All protocol amounts and quantities are non-negative
 * decimal integer strings; never coerce them through JavaScript Number.
 */

export const TEN_THOUSAND = 10_000n;

/** @param {bigint | string | number} value */
export function D(value) {
  if (typeof value === 'bigint') return value;
  if (typeof value === 'number') {
    if (!Number.isSafeInteger(value) || value < 0) {
      throw new TypeError(`unsafe decimal integer: ${value}`);
    }
    return BigInt(value);
  }
  if (typeof value !== 'string') {
    throw new TypeError(`expected decimal string, got ${typeof value}`);
  }
  const s = value.trim();
  if (!/^\d+$/.test(s)) throw new TypeError(`expected non-negative decimal integer string, got ${JSON.stringify(value)}`);
  return BigInt(s);
}

/** @param {bigint | string | number} value */
export function toDecimal(value) {
  return D(value).toString();
}

/** floor(a * b / denominator), with all operands exact integers. */
export function mulDivFloor(a, b, denominator) {
  const x = D(a);
  const y = D(b);
  const d = D(denominator);
  if (d === 0n) throw new Error('division by zero');
  return (x * y) / d;
}

/** Calculate floor(amount * bps / 10000). */
export function bpsFloor(amount, bps) {
  let b;
  if (typeof bps === 'bigint') b = bps;
  else if (typeof bps === 'number' && Number.isInteger(bps)) b = BigInt(bps);
  else b = D(bps);
  return mulDivFloor(amount, b, TEN_THOUSAND);
}

export function maxBigInt(a, b) {
  return a > b ? a : b;
}

export function minBigInt(a, b) {
  return a < b ? a : b;
}

function gcdBigInt(a, b) {
  let x = a < 0n ? -a : a;
  let y = b < 0n ? -b : b;
  while (y !== 0n) [x, y] = [y, x % y];
  return x || 1n;
}

/**
 * Exact finite decimal parser for protocol prices/rates. It never uses
 * JavaScript floating point. The returned fraction is numerator / denominator
 * where denominator is a power of ten before reduction.
 */
export function parseDecimal(value) {
  if (typeof value === 'bigint') {
    return { numerator: value, denominator: 1n, scale: 0, text: value.toString() };
  }
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) throw new TypeError(`invalid decimal number: ${value}`);
    value = String(value);
  }
  if (typeof value !== 'string') throw new TypeError(`expected decimal string, got ${typeof value}`);
  const s = value.trim();
  const match = /^(\d+)(?:\.(\d+))?$/.exec(s);
  if (!match) throw new TypeError(`expected non-negative decimal string, got ${JSON.stringify(value)}`);
  const wholeRaw = match[1];
  const fractionRaw = match[2] ?? '';
  const scale = fractionRaw.length;
  const numerator = BigInt(wholeRaw + fractionRaw);
  const denominator = 10n ** BigInt(scale);
  const gcd = gcdBigInt(numerator, denominator);
  const whole = wholeRaw.replace(/^0+(?=\d)/, '') || '0';
  const fraction = fractionRaw.replace(/0+$/, '');
  return {
    numerator: numerator / gcd,
    denominator: denominator / gcd,
    rawNumerator: numerator,
    rawDenominator: denominator,
    scale,
    text: fraction ? `${whole}.${fraction}` : whole,
  };
}

/** -1 when a<b, 0 when equal, 1 when a>b. Inputs may be decimal strings. */
export function compareDecimal(a, b) {
  const x = typeof a?.numerator === 'bigint' ? a : parseDecimal(a);
  const y = typeof b?.numerator === 'bigint' ? b : parseDecimal(b);
  const left = x.numerator * y.denominator;
  const right = y.numerator * x.denominator;
  return left < right ? -1 : left > right ? 1 : 0;
}

/** Multiply an integer token/quantity by a decimal price. */
export function multiplyIntegerByDecimal(quantity, decimalValue) {
  const q = D(quantity);
  const d = typeof decimalValue?.numerator === 'bigint' ? decimalValue : parseDecimal(decimalValue);
  const numerator = q * d.numerator;
  const integral = numerator % d.denominator === 0n;
  const integer = integral ? numerator / d.denominator : null;

  // Build the exact finite decimal without floating point. Use the unreduced
  // power-of-ten representation when available.
  const rawDen = d.rawDenominator ?? d.denominator;
  const rawNum = q * (d.rawNumerator ?? d.numerator);
  const whole = rawNum / rawDen;
  const remainder = rawNum % rawDen;
  let exact = whole.toString();
  if (remainder !== 0n) {
    const scale = d.scale ?? rawDen.toString().length - 1;
    const frac = remainder.toString().padStart(scale, '0').replace(/0+$/, '');
    if (frac) exact += `.${frac}`;
  }
  return { integer, exact };
}
