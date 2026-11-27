import { D, parseDecimal, compareDecimal } from './numbers.mjs';

/**
 * Distribute `amount` integer units by weights. Floors are proportional; the
 * dust units are awarded one each in ascending commitment-hash order.
 *
 * @returns {Map<string, bigint>}
 */
export function distributeProRata(amountInput, bids) {
  const amount = D(amountInput);
  /** @type {Map<string, bigint>} */
  const result = new Map(bids.map((b) => [b.commitId, 0n]));
  if (amount <= 0n || bids.length === 0) return result;

  const totalWeight = bids.reduce((sum, b) => sum + D(b.weight ?? b.quantity), 0n);
  if (totalWeight <= 0n) return result;

  // No scarcity: callers normally cap the requested amount, but keep this safe.
  if (amount >= totalWeight) {
    for (const b of bids) result.set(b.commitId, D(b.weight ?? b.quantity));
    return result;
  }

  let allocated = 0n;
  for (const b of bids) {
    const weight = D(b.weight ?? b.quantity);
    const share = (amount * weight) / totalWeight;
    result.set(b.commitId, share);
    allocated += share;
  }

  let dust = amount - allocated;
  const ordered = [...bids].sort((a, b) => {
    const ha = a.hash ?? a.commitId;
    const hb = b.hash ?? b.commitId;
    if (ha < hb) return -1;
    if (ha > hb) return 1;
    return a.commitId < b.commitId ? -1 : a.commitId > b.commitId ? 1 : 0;
  });
  for (const b of ordered) {
    if (dust <= 0n) break;
    result.set(b.commitId, (result.get(b.commitId) ?? 0n) + 1n);
    dust -= 1n;
  }
  return result;
}

function groupByBeneficiary(bids) {
  const groups = new Map();
  for (const bid of bids) {
    const list = groups.get(bid.beneficiary) ?? [];
    list.push(bid);
    groups.set(bid.beneficiary, list);
  }
  return groups;
}

/**
 * Allocate one equal-price level. Beneficiary caps are hard constraints. If a
 * proportional award would pass a beneficiary's remaining cap, that
 * beneficiary receives exactly its cap and the freed units are re-pro-rated
 * among the remaining same-price demand.
 */
export function allocatePriceLevel({ remaining: initialRemaining, bids, beneficiaryAllocated, maxPerBeneficiary }) {
  const cap = D(maxPerBeneficiary);
  /** @type {Map<string, bigint>} */
  const allocations = new Map(bids.map((b) => [b.commitId, 0n]));
  let remaining = D(initialRemaining);
  let active = [...bids];

  while (remaining > 0n && active.length > 0) {
    const totalQuantity = active.reduce((sum, b) => sum + D(b.quantity), 0n);

    if (totalQuantity <= remaining) {
      for (const [beneficiary, group] of groupByBeneficiary(active)) {
        const already = beneficiaryAllocated.get(beneficiary) ?? 0n;
        const room = cap > already ? cap - already : 0n;
        const wanted = group.reduce((s, b) => s + D(b.quantity), 0n);
        const allowed = wanted < room ? wanted : room;
        const shares = distributeProRata(allowed, group);
        for (const [id, value] of shares) allocations.set(id, value);
        remaining -= allowed;
      }
      return { allocations, remaining, exhausted: remaining === 0n };
    }

    const tentative = distributeProRata(remaining, active);
    const groups = groupByBeneficiary(active);
    /** @type {string[]} */
    const violators = [];
    for (const [beneficiary, group] of groups) {
      const already = beneficiaryAllocated.get(beneficiary) ?? 0n;
      const atThisLevel = group.reduce((s, b) => s + (tentative.get(b.commitId) ?? 0n), 0n);
      if (already + atThisLevel > cap) violators.push(beneficiary);
    }

    if (violators.length === 0) {
      for (const [id, value] of tentative) allocations.set(id, value);
      remaining = 0n;
      return { allocations, remaining, exhausted: true };
    }

    const violatingSet = new Set(violators);
    for (const beneficiary of violators) {
      const group = groups.get(beneficiary);
      const already = beneficiaryAllocated.get(beneficiary) ?? 0n;
      const room = cap > already ? cap - already : 0n;
      const shares = distributeProRata(room, group);
      for (const [id, value] of shares) allocations.set(id, value);
      remaining -= room;
    }
    active = active.filter((b) => !violatingSet.has(b.beneficiary));
  }

  return { allocations, remaining, exhausted: remaining === 0n };
}

/**
 * Uniform-price call auction. Input bids must already be cryptographically,
 * temporally and collateral eligible. Prices are decimal strings/BigInts.
 */
export function allocateSale({ supply, reservePrice, maxPerBeneficiary, bids }) {
  const available = D(supply);
  const reserve = parseDecimal(reservePrice);
  const normalized = bids.map((b) => ({ ...b, priceDecimal: parseDecimal(b.price), quantity: D(b.quantity) }));

  const priceGroups = new Map();
  for (const bid of normalized) {
    const key = bid.priceDecimal.text;
    const group = priceGroups.get(key) ?? [];
    group.push(bid);
    priceGroups.set(key, group);
  }
  const descendingPrices = [...priceGroups.keys()]
    .map((key) => ({ key, decimal: parseDecimal(key) }))
    .sort((a, b) => compareDecimal(b.decimal, a.decimal));

  /** @type {Map<string, bigint>} */
  const allocations = new Map(normalized.map((b) => [b.commitId, 0n]));
  /** @type {Map<string, bigint>} */
  const beneficiaryAllocated = new Map();
  let remaining = available;
  /** @type {{text:string,numerator:bigint,denominator:bigint}|null} */
  let clearingPriceDecimal = null;
  /** @type {Array<object>} */
  const levels = [];

  for (const { key, decimal: price } of descendingPrices) {
    if (remaining === 0n) break;
    const group = priceGroups.get(key);
    const before = remaining;
    const result = allocatePriceLevel({
      remaining,
      bids: group,
      beneficiaryAllocated,
      maxPerBeneficiary,
    });
    for (const [id, value] of result.allocations) allocations.set(id, value);
    for (const bid of group) {
      const value = result.allocations.get(bid.commitId) ?? 0n;
      beneficiaryAllocated.set(bid.beneficiary, (beneficiaryAllocated.get(bid.beneficiary) ?? 0n) + value);
    }
    remaining = result.remaining;
    levels.push({
      price: price.text,
      availableBefore: before.toString(),
      allocated: (before - remaining).toString(),
      remaining: remaining.toString(),
    });
    if (remaining === 0n) {
      clearingPriceDecimal = price;
      break;
    }
  }

  if (clearingPriceDecimal === null) clearingPriceDecimal = reserve;
  const allocatedSupply = available - remaining;
  return {
    allocations,
    clearingPrice: clearingPriceDecimal.text,
    clearingPriceString: clearingPriceDecimal.text,
    clearingPriceDecimal,
    clearingPriceBigInt: clearingPriceDecimal.denominator === 1n ? clearingPriceDecimal.numerator : null,
    allocatedSupply,
    allocatedSupplyString: allocatedSupply.toString(),
    unsold: remaining,
    unsoldString: remaining.toString(),
    beneficiaryAllocated,
    levels,
  };
}
