import { D } from './numbers.mjs';

/**
 * Unlocked integer units. Schedule bps are per-tranche increments; callers
 * pass the cumulative bps already reached. The final tranche unlocks all
 * remaining units, as required by the business contract.
 */
export function unlockedQuantity(totalAllocationInput, unlocks, currentDay) {
  const total = D(totalAllocationInput);
  if (!currentDay || !Array.isArray(unlocks) || unlocks.length === 0) return 0n;

  const schedule = [...unlocks].sort((a, b) => (a.at < b.at ? -1 : a.at > b.at ? 1 : 0));
  let cumulativeBps = 0n;
  let finalReached = false;

  schedule.forEach((item, index) => {
    if (item.at <= currentDay) {
      cumulativeBps += BigInt(item.bps);
      if (index === schedule.length - 1) finalReached = true;
    }
  });

  if (finalReached) return total;
  return (total * cumulativeBps) / 10_000n;
}

export function vestingView(totalAllocation, unlocks, currentDay, claimed) {
  const total = D(totalAllocation);
  const unlocked = unlockedQuantity(total, unlocks, currentDay);
  const already = D(claimed ?? 0);
  const claimable = unlocked > already ? unlocked - already : 0n;
  const locked = total > unlocked ? total - unlocked : 0n;
  return {
    totalAllocation: total.toString(),
    currentDay: currentDay ?? null,
    unlocked: unlocked.toString(),
    claimed: already.toString(),
    claimable: claimable.toString(),
    locked: locked.toString(),
  };
}
