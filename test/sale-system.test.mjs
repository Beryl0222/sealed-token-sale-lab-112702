import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { commitmentHash } from '../src/canonical.mjs';
import { allocateSale } from '../src/allocation.mjs';
import { compareDecimal, multiplyIntegerByDecimal, parseDecimal } from '../src/numbers.mjs';
import { SaleSystem } from '../src/sale-system.mjs';
import { replaySession } from '../src/replay.mjs';

const readFixture = async (name) => JSON.parse(await readFile(new URL(`../fixtures/${name}`, import.meta.url), 'utf8'));

const TIMES = {
  commitAt: '2025-12-31T23:00:00Z',
  commitEnd: '2026-01-01T00:00:00Z',
  revealAt: '2026-01-01T00:30:00Z',
  revealEnd: '2026-01-01T01:00:00Z',
  clearAt: '2026-01-01T02:00:00Z',
};

function baseConfig(overrides = {}) {
  return {
    id: 'R',
    chainId: 1,
    supply: '100',
    reservePrice: '1',
    commitEnd: TIMES.commitEnd,
    revealEnd: TIMES.revealEnd,
    paymentCurrency: 'USDC',
    maxPerBeneficiary: '1000',
    penaltyBps: 1000,
    unlocks: [{ at: '2026-02-01', bps: 10000 }],
    ...overrides,
  };
}

function revealPayload(overrides = {}) {
  const payload = {
    commit: 'C1',
    chainId: 1,
    round: 'R',
    bidder: 'B1',
    beneficiary: 'U1',
    price: '1',
    quantity: '100',
    salt: 'salt-one',
    ...overrides,
  };
  return payload;
}

function commitAndFund(sys, { deposit = '100', final = true, depositAt = TIMES.commitAt, reveal = true } = {}) {
  const payload = revealPayload();
  const hash = commitmentHash(payload);
  sys.submitCommitment('R', { id: 'C1', bidder: 'B1', hash }, { at: TIMES.commitAt });
  sys.recordDeposit('R', { commit: 'C1', amount: deposit, final }, { at: depositAt });
  if (reveal) sys.submitReveal('R', payload, { at: TIMES.revealAt });
  return payload;
}

test('fixture commitment hashes use sorted canonical JSON and verify', async () => {
  for (const name of ['session.json', 'alternative.json']) {
    const data = await readFixture(name);
    for (const event of data.events.filter((e) => e.type === 'reveal')) {
      assert.equal(commitmentHash(event.payload), data.events.find((e) => e.payload.id === event.payload.commit).payload.hash);
    }
  }
});

test('primary session: same beneficiary, proxy payers, cap-aware clearing and partial vesting', async () => {
  const data = await readFixture('session.json');
  const { system, report } = replaySession(data);

  assert.ok(report.eventResults.every((e) => e.ok !== false), JSON.stringify(report.eventResults.filter((e) => e.ok === false), null, 2));
  assert.equal(report.round.settlement.clearingPrice, '12');
  assert.equal(report.round.settlement.allocatedSupply, '1000');

  const byId = Object.fromEntries(report.commits.map((c) => [c.id, c]));
  assert.equal(byId.C1.settlement.allocatedQuantity, '500');
  assert.equal(byId.C2.settlement.allocatedQuantity, '100');
  assert.equal(byId.C3.settlement.allocatedQuantity, '400');

  const u1 = report.beneficiaries.find((b) => b.beneficiary === 'U1');
  assert.deepEqual(u1.payerIds.sort(), ['P1', 'P2']);
  assert.equal(u1.quota.allocated, '600');
  assert.equal(u1.quota.remaining, '0');
  assert.equal(u1.unlocked, '150');
  assert.equal(u1.claimed, '100');
  assert.equal(u1.claimable, '50');

  assert.equal(byId.C2.settlement.refundDue, '3600');
  assert.equal(byId.C2.refund.paid, '3600');
  const p2 = report.payers.find((p) => p.payer === 'P2');
  assert.equal(p2.refundedTotal, '3600');

  const incomeEvent = report.eventResults.find((e) => e.id === 'e014');
  assert.equal(incomeEvent.code, 'INCOME_WITHDRAWN');
  assert.equal(report.project.funds.cashConservationHolds, true);
  assert.equal(report.project.funds.settlementIdentityHolds, true);
  assert.equal(report.project.supply.tokenIdentityHolds, true);

  // The other 50 units of the first 25% tranche can be claimed.
  const second = system.claimTokens('U1', { quantity: '50' }, { at: '2026-12-02T00:00:00Z' });
  assert.equal(second.code, 'CLAIM_RECORDED');
  assert.equal(second.claimed, '150');
  assert.equal(second.claimable, '0');
  assert.throws(
    () => system.claimTokens('U1', { quantity: '1' }, { at: '2026-12-03T00:00:00Z' }),
    (error) => error.code === 'CLAIM_EXCEEDS_VESTED_AVAILABLE',
  );

  // Neither proxy payer can use the payment record to claim U1's tokens.
  for (const payer of ['P1', 'P2']) {
    assert.throws(
      () => system.claimTokens('U1', { quantity: '1', caller: payer }, { at: '2026-12-03T00:00:00Z' }),
      (error) => error.code === 'UNAUTHORIZED_CLAIM' && /proxy payer/.test(error.message),
    );
  }

  system.advanceClock('2027-01-01');
  const finalPosition = system.getBeneficiaryPosition('U1');
  assert.equal(finalPosition.unlocked, '600');
  assert.equal(finalPosition.claimable, '450');
  const finish = system.claimTokens('U1', { quantity: '450' }, { at: '2027-01-02T00:00:00Z' });
  assert.equal(finish.claimed, '600');
  assert.equal(system.tokenBalance('TOKEN:ROUND1', 'U1'), 600n);
  assert.throws(
    () => system.claimTokens('U1', { quantity: '1' }),
    (error) => error.code === 'CLAIM_EXCEEDS_VESTED_AVAILABLE',
  );
});

test('alternative session: pending finality removes C1 and cap redistributes to C2', async () => {
  const data = await readFixture('alternative.json');
  const { report } = replaySession(data);

  const deposit = report.eventResults.find((e) => e.id === 'e002');
  assert.equal(deposit.code, 'DEPOSIT_PENDING_FINALITY');
  assert.equal(deposit.eligible, false);

  const byId = Object.fromEntries(report.commits.map((c) => [c.id, c]));
  assert.equal(byId.C1.validity.eligible, false);
  assert.ok(byId.C1.validity.reasons.includes('NO_CONFIRMED_TIMELY_DEPOSIT'));
  assert.equal(byId.C2.settlement.allocatedQuantity, '400');
  assert.equal(byId.C3.settlement.allocatedQuantity, '600');

  // C2 is fully filled at the 12 clearing price, so its requested refund is zero.
  const refundEvent = report.eventResults.find((e) => e.id === 'e011');
  assert.equal(refundEvent.ok, false);
  assert.equal(refundEvent.code, 'NOTHING_REFUNDABLE');
  assert.equal(byId.C3.settlement.refundDue, '1200');

  const u1 = report.beneficiaries.find((b) => b.beneficiary === 'U1');
  assert.equal(u1.totalAllocation, '400');
  assert.equal(u1.unlocked, '100');
  assert.equal(u1.claimed, '100');
  assert.equal(u1.claimable, '0');
  assert.equal(report.project.funds.cashConservationHolds, true);
});

test('pro-rata floors and hash-order dust are deterministic', () => {
  const result = allocateSale({
    supply: '1000',
    reservePrice: '10',
    maxPerBeneficiary: '1000000',
    bids: [
      { commitId: 'C3', hash: 'c485f2a963c51b6c128075cd1bbb79822ea923c94174812c2c892589ae14ea74', beneficiary: 'U2', price: '12', quantity: '700' },
      { commitId: 'C2', hash: '915ba3c8a88288f882a8f65733a3956e15c835867cfa9eb6fd9925a8dfdb2fb6', beneficiary: 'U1', price: '12', quantity: '400' },
    ],
  });
  assert.equal(result.clearingPriceString, '12');
  assert.equal(result.allocations.get('C2'), 364n);
  assert.equal(result.allocations.get('C3'), 636n);

  const reversedDust = allocateSale({
    supply: '3',
    reservePrice: '1',
    maxPerBeneficiary: '1000000',
    bids: [
      { commitId: 'z', hash: 'zz', beneficiary: 'UZ', price: '1', quantity: '2' },
      { commitId: 'a', hash: '00', beneficiary: 'UA', price: '1', quantity: '2' },
      { commitId: 'm', hash: 'mm', beneficiary: 'UM', price: '1', quantity: '2' },
    ],
  });
  assert.equal(reversedDust.allocations.get('a'), 1n);
  assert.equal(reversedDust.allocations.get('m'), 1n);
  assert.equal(reversedDust.allocations.get('z'), 1n);
});

test('decimal prices use exact string arithmetic rather than binary floats', () => {
  assert.equal(compareDecimal('12.0', '12.00'), 0);
  assert.equal(compareDecimal('12.01', '12.1'), -1);
  assert.equal(parseDecimal('12.100').text, '12.1');
  assert.deepEqual(multiplyIntegerByDecimal('4', parseDecimal('1.5')).integer, 6n);
  const fractional = multiplyIntegerByDecimal('3', parseDecimal('1.5'));
  assert.equal(fractional.integer, null);
  assert.equal(fractional.exact, '4.5');
});

test('beneficiary cap aggregates multiple same-price commitments and redistributes freed supply', () => {
  const result = allocateSale({
    supply: '1000',
    reservePrice: '1',
    maxPerBeneficiary: '600',
    bids: [
      { commitId: 'C1', hash: '00', beneficiary: 'U1', price: '10', quantity: '700' },
      { commitId: 'C2', hash: '11', beneficiary: 'U1', price: '10', quantity: '700' },
      { commitId: 'C3', hash: '22', beneficiary: 'U2', price: '10', quantity: '700' },
    ],
  });
  assert.equal(result.allocations.get('C1'), 300n);
  assert.equal(result.allocations.get('C2'), 300n);
  assert.equal(result.allocations.get('C3'), 400n);
  assert.equal(result.beneficiaryAllocated.get('U1'), 600n);
});

test('late deposit is traceable and refundable to payer but never gets subscription eligibility', () => {
  const sys = new SaleSystem();
  sys.createRound(baseConfig());
  sys.registerBidder('R', { id: 'B1', beneficiary: 'U1', payer: 'P1' });
  const payload = revealPayload();
  sys.submitCommitment('R', { id: 'C1', bidder: 'B1', hash: commitmentHash(payload) }, { at: TIMES.commitAt });

  const late = sys.recordDeposit('R', { commit: 'C1', amount: '100', final: true }, { at: '2026-01-01T00:30:00Z' });
  assert.equal(late.code, 'LATE_DEPOSIT_REFUNDABLE_NOT_ELIGIBLE');
  assert.equal(late.eligible, false);

  // It may be returned before clearing because it never participated.
  const refund = sys.requestRefundForCommit('C1', {}, { at: '2026-01-01T00:45:00Z' });
  assert.equal(refund.payer, 'P1');
  assert.equal(refund.amount, '100');

  sys.submitReveal('R', payload, { at: TIMES.revealAt });
  sys.clearRound('R', { round: 'R' }, { at: TIMES.clearAt });
  const commit = sys.getCommit('C1');
  assert.equal(commit.validity.eligible, false);
  assert.ok(commit.validity.reasons.includes('NO_CONFIRMED_TIMELY_DEPOSIT'));
  assert.equal(commit.settlement.penaltyAmount, '0');
  assert.equal(commit.settlement.allocatedQuantity, '0');
  assert.equal(commit.refund.paid, '100');
});

test('timely confirmed deposit at deadline is eligible; missing reveal incurs published penalty', () => {
  const sys = new SaleSystem();
  sys.createRound(baseConfig({ supply: '10', maxPerBeneficiary: '10' }));
  sys.registerBidder('R', { id: 'B1', beneficiary: 'U1', payer: 'P1' });
  const payload = revealPayload({ quantity: '10' });
  sys.submitCommitment('R', { id: 'C1', bidder: 'B1', hash: commitmentHash(payload) }, { at: TIMES.commitAt });
  const deposit = sys.recordDeposit('R', { commit: 'C1', amount: '100', final: true }, { at: TIMES.commitEnd });
  assert.equal(deposit.timely, true);
  assert.equal(deposit.eligible, true);

  sys.clearRound('R', { round: 'R' }, { at: TIMES.clearAt });
  const view = sys.getCommit('C1');
  assert.equal(view.settlement.penaltyAmount, '10');
  assert.equal(view.settlement.refundDue, '90');

  const refund = sys.requestRefundForCommit('C1', {}, { at: TIMES.clearAt });
  assert.equal(refund.amount, '90');
  const penalty = sys.withdrawPenalty('R', { amount: '10' }, { at: TIMES.clearAt });
  assert.equal(penalty.code, 'PENALTY_WITHDRAWN');
  assert.equal(sys.getProjectReport('R').funds.cashConservationHolds, true);
});

test('chain, round, bidder and hash domain separators are enforced', () => {
  const sys = new SaleSystem();
  sys.createRound(baseConfig());
  sys.registerBidder('R', { id: 'B1', beneficiary: 'U1', payer: 'P1' });
  const payload = revealPayload();
  sys.submitCommitment('R', { id: 'C1', bidder: 'B1', hash: commitmentHash(payload) }, { at: TIMES.commitAt });

  assert.throws(() => sys.submitReveal('R', { ...payload, chainId: 31333 }, { at: TIMES.revealAt }), (e) => e.code === 'CHAIN_MISMATCH');
  assert.throws(() => sys.submitReveal('R', { ...payload, round: 'OTHER' }, { at: TIMES.revealAt }), (e) => e.code === 'ROUND_MISMATCH');
  assert.throws(() => sys.submitReveal('R', { ...payload, price: '2' }, { at: TIMES.revealAt }), (e) => e.code === 'HASH_MISMATCH');
  assert.equal(sys.getRound('R').counts.acceptedReveals, 0);

  const ok = sys.submitReveal('R', payload, { at: TIMES.revealAt });
  assert.equal(ok.code, 'REVEAL_VERIFIED');
});

test('income withdrawal requires token security but fully reserves outstanding refunds', () => {
  const sys = new SaleSystem({ autoEscrowSupply: false });
  sys.createRound(baseConfig());
  sys.registerBidder('R', { id: 'B1', beneficiary: 'U1', payer: 'P1' });
  commitAndFund(sys, { deposit: '150' });
  sys.clearRound('R', { round: 'R' }, { at: TIMES.clearAt });
  sys.finalizeRound('R', { at: '2026-01-01T03:00:00Z' });

  const reportBefore = sys.getProjectReport('R');
  assert.equal(reportBefore.supply.tokenFullySecured, false);
  assert.throws(() => sys.withdrawIncome('R', { amount: '100' }), (e) => e.code === 'CLAIM_OBLIGATIONS_NOT_TOKEN_SECURED');

  sys.depositSaleTokens('R', { amount: '100' });
  const withdrawal = sys.withdrawIncome('R', { amount: '100' });
  assert.equal(withdrawal.code, 'INCOME_WITHDRAWN');
  assert.equal(withdrawal.coverage.outstandingRefunds, '50');

  const refund = sys.requestRefundForCommit('C1', {}, {});
  assert.equal(refund.amount, '50');
  assert.equal(sys.getProjectReport('R').funds.cashHeld, '0');
  assert.throws(
    () => sys.withdrawIncome('R', { amount: '1' }),
    (error) => error.code === 'INCOME_EXCEEDS_SALE_PROCEEDS',
  );
});

test('pre-lock branch recomputes; post-lock branch preserves allocation and pauses actions', () => {
  const hash = commitmentHash(revealPayload());
  const session = {
    synthetic: true,
    entities: {
      sale: baseConfig(),
      bidders: [{ id: 'B1', beneficiary: 'U1', payer: 'P1' }],
    },
    events: [
      { id: 'e1', sequence: 1, type: 'commit', observedAt: TIMES.commitAt, payload: { id: 'C1', bidder: 'B1', hash } },
      { id: 'e2', sequence: 2, type: 'deposit', observedAt: TIMES.commitAt, payload: { commit: 'C1', amount: '100', final: false } },
      { id: 'e3', sequence: 3, type: 'reveal', observedAt: TIMES.revealAt, payload: revealPayload() },
      { id: 'e4', sequence: 4, type: 'clear', observedAt: TIMES.clearAt, payload: { round: 'R' } },
    ],
  };

  const sys = new SaleSystem().loadSession(session);
  assert.equal(sys.getCommit('C1').settlement.allocatedQuantity, '0');

  const revisedDeposit = { ...session.events[1], payload: { ...session.events[1].payload, final: true } };
  const rebuilt = sys.reviseEvent('e2', revisedDeposit);
  assert.equal(rebuilt.code, 'REBUILT_BEFORE_FINAL_LOCK');
  assert.equal(sys.getCommit('C1').settlement.allocatedQuantity, '100');

  sys.finalizeRound('R', { at: '2026-01-01T03:00:00Z' });
  const branch = sys.reviseEvent('e2', {
    ...revisedDeposit,
    payload: { commit: 'C1', amount: '50', final: true },
  });
  assert.equal(branch.ok, false);
  assert.equal(branch.code, 'POST_LOCK_ANOMALY_RECORDED');
  assert.equal(sys.getCommit('C1').settlement.allocatedQuantity, '100');
  assert.equal(sys.getProjectReport('R').anomalies.length, 1);

  assert.throws(() => sys.claimTokens('U1', { quantity: '1' }, { caller: 'U1' }), (e) => e.code === 'ACTION_PAUSED_FOR_ANOMALY');
  assert.throws(() => sys.withdrawIncome('R', { amount: '1' }), (e) => e.code === 'ACTION_PAUSED_FOR_ANOMALY');
  assert.throws(() => sys.requestRefundForCommit('C1', {}, {}), (e) => e.code === 'ACTION_PAUSED_FOR_ANOMALY');
});
