import crypto from 'node:crypto';
import { D, parseDecimal, compareDecimal, multiplyIntegerByDecimal } from './numbers.mjs';
import { canonicalStringify, commitmentHash, timingSafeEqualHex } from './canonical.mjs';
import { SaleError, json } from './errors.mjs';
import { ms, day as toDay, iso } from './time.mjs';
import { allocateSale } from './allocation.mjs';
import { unlockedQuantity, vestingView } from './vesting.mjs';

const CUSTODY = (roundId) => `custody:${roundId}`;

function positiveAmount(value, code = 'INVALID_AMOUNT', message = 'amount must be a positive decimal integer string') {
  const n = D(value);
  if (n <= 0n) throw new SaleError(code, message, { value: String(value) });
  return n;
}

export class SaleSystem {
  constructor(options = {}) {
    this.options = {
      autoEscrowSupply: options.autoEscrowSupply ?? true,
      autoFinalizeOnClock: options.autoFinalizeOnClock ?? true,
      defaultPaymentCurrency: options.defaultPaymentCurrency ?? 'SYNTH',
      now: options.now,
    };
    /** @type {Map<string, any>} */
    this.rounds = new Map();
    this.defaultRoundId = null;
    /** @type {Array<{envelope:object, result:object}>} */
    this.eventRecords = [];
    /** @type {Map<string, {envelope:object, result:object, roundId:string?}>} */
    this.eventIds = new Map();
    this.sessionData = null;
    /** @type {Map<string, bigint>} */
    this.tokenBalances = new Map();
    this.tokenFlows = [];
    this.cashFlows = [];
    this.flowSequence = 0;
  }

  nowIso(ctx = {}) {
    if (ctx.at) return iso(ctx.at);
    if (typeof this.options.now === 'function') return iso(this.options.now());
    return new Date().toISOString();
  }

  // ---------------------------------------------------------------------------
  // Setup and session replay
  // ---------------------------------------------------------------------------

  createRound(input = {}) {
    const id = input.id ?? input.round ?? input.roundId;
    if (!id || typeof id !== 'string') throw new SaleError('ROUND_ID_REQUIRED', 'round id is required');
    if (this.rounds.has(id)) throw new SaleError('ROUND_EXISTS', `round ${id} already exists`, { id });

    const required = ['chainId', 'supply', 'reservePrice', 'commitEnd', 'revealEnd'];
    for (const key of required) {
      if (input[key] === undefined || input[key] === null) {
        throw new SaleError('ROUND_CONFIG_INVALID', `round config missing ${key}`, { key });
      }
    }
    const supply = positiveAmount(input.supply, 'INVALID_SUPPLY');
    const reservePrice = positiveAmount(input.reservePrice, 'INVALID_RESERVE_PRICE');
    const commitEnd = iso(input.commitEnd);
    const revealEnd = iso(input.revealEnd);
    if (ms(revealEnd) <= ms(commitEnd)) {
      throw new SaleError('INVALID_TIME_WINDOW', 'revealEnd must be after commitEnd', { commitEnd, revealEnd });
    }
    const maxPerBeneficiary = D(input.maxPerBeneficiary ?? input.maxAllocation ?? supply);
    const penaltyBps = input.penaltyBps ?? 0;
    if (Number(penaltyBps) < 0 || Number(penaltyBps) > 10000) {
      throw new SaleError('INVALID_PENALTY_BPS', 'penaltyBps must be between 0 and 10000');
    }
    const unlocks = (input.unlocks ?? []).map((u) => ({ at: u.at, bps: Number(u.bps) }));
    for (const u of unlocks) {
      if (!/^\d{4}-\d{2}-\d{2}$/.test(u.at ?? '')) throw new SaleError('INVALID_UNLOCK_DATE', 'unlock.at must be YYYY-MM-DD', u);
      if (!Number.isInteger(u.bps) || u.bps < 0 || u.bps > 10000) throw new SaleError('INVALID_UNLOCK_BPS', 'unlock.bps must be 0..10000', u);
    }
    const cumulative = unlocks.reduce((s, u) => s + u.bps, 0);
    if (cumulative > 10000) throw new SaleError('INVALID_UNLOCK_SCHEDULE', 'cumulative unlock bps exceeds 10000');

    const paymentCurrency = input.paymentCurrency ?? input.currency ?? input.paymentToken ?? this.options.defaultPaymentCurrency;
    const saleToken = input.saleToken ?? input.tokenAddress ?? input.tokenSymbol ?? `TOKEN:${id}`;
    const config = Object.freeze({
      id,
      chainId: input.chainId,
      supply: supply.toString(),
      reservePrice: reservePrice.toString(),
      commitStart: input.commitStart ? iso(input.commitStart) : null,
      commitEnd,
      revealStart: input.revealStart ? iso(input.revealStart) : commitEnd,
      revealEnd,
      paymentCurrency,
      saleToken,
      maxPerBeneficiary: maxPerBeneficiary.toString(),
      penaltyBps: Number(penaltyBps),
      unlocks: Object.freeze(unlocks.map((u) => Object.freeze({ ...u }))),
      incomeRecipient: input.incomeRecipient ?? input.project ?? 'PROJECT',
    });

    /** @type {any} */
    const round = {
      id,
      config,
      chainId: input.chainId,
      saleToken,
      paymentCurrency,
      phase: 'FROZEN',
      bidders: new Map(),
      commits: new Map(),
      deposits: [],
      depositKeys: new Set(),
      revealAttempts: [],
      acceptedReveals: new Map(),
      settlement: null,
      finalized: false,
      finalLock: null,
      clockDay: null,
      claims: [],
      claimedByBeneficiary: new Map(),
      refunds: new Map(),
      withdrawals: [],
      penaltyWithdrawals: [],
      tokenDeposits: [],
      tokenReclaims: [],
      anomalies: [],
      paused: new Set(),
      cashHeld: 0n,
      sequence: 0,
    };
    this.rounds.set(id, round);
    if (!this.defaultRoundId) this.defaultRoundId = id;

    for (const bidder of input.bidders ?? []) this.registerBidder(id, bidder);

    if (this.options.autoEscrowSupply) {
      this.#creditToken(saleToken, CUSTODY(id), supply, 'SUPPLY_ESCROW', { roundId: id });
      round.tokenDeposits.push({ at: this.nowIso(), amount: supply.toString(), source: 'SYSTEM_SUPPLY', simulated: true });
    }
    return this.getRound(id);
  }

  registerBidder(roundId, bidder = {}) {
    const round = this.#round(roundId);
    const id = bidder.id ?? bidder.bidderId;
    if (!id) throw new SaleError('BIDDER_ID_REQUIRED', 'bidder id is required');
    if (!bidder.beneficiary) throw new SaleError('BENEFICIARY_REQUIRED', 'bidder beneficiary is required');
    const record = Object.freeze({
      id,
      beneficiary: bidder.beneficiary,
      payer: bidder.payer ?? bidder.payerAddress ?? id,
    });
    round.bidders.set(id, record);
    return json(record);
  }

  loadSession(data) {
    this.sessionData = json(data);
    const sale = data.entities?.sale;
    if (!sale) throw new SaleError('SESSION_INVALID', 'entities.sale is required');
    this.createRound({ ...sale, bidders: data.entities.bidders ?? [] });
    const events = [...(data.events ?? [])].sort((a, b) => (a.sequence ?? 0) - (b.sequence ?? 0));
    for (const event of events) this.ingest(event);
    return this;
  }

  // ---------------------------------------------------------------------------
  // Event envelope handling and chain-branch revision
  // ---------------------------------------------------------------------------

  ingest(event) {
    if (!event || typeof event !== 'object') throw new SaleError('EVENT_INVALID', 'event object required');
    const id = event.id ?? `${event.type}:${event.sequence ?? this.eventRecords.length + 1}`;
    const existing = this.eventIds.get(id);
    if (existing) {
      if (canonicalStringify(existing.envelope) === canonicalStringify(event)) return existing.result;
      return this.reviseEvent(id, event);
    }

    const roundId = this.#eventRoundId(event);
    const record = { envelope: json(event), result: null, roundId };
    this.eventRecords.push(record);
    this.eventIds.set(id, record);

    const ctx = {
      at: event.payload?.effective ?? event.payload?.effectiveAt ?? event.payload?.at ?? event.observedAt ?? event.at,
      eventId: id,
      sequence: event.sequence,
    };
    try {
      record.result = this.#dispatch(event.type, event.payload ?? {}, ctx, roundId);
    } catch (error) {
      if (error instanceof SaleError) record.result = error.toJSON();
      else throw error;
    }
    return record.result;
  }

  #dispatch(type, payload, ctx, explicitRoundId) {
    const roundId = explicitRoundId ?? this.defaultRoundId;
    if (type === 'commit') return this.submitCommitment(roundId, payload, ctx);
    if (type === 'deposit') return this.recordDeposit(roundId, payload, ctx);
    if (type === 'reveal') return this.submitReveal(roundId, payload, ctx);
    if (type === 'clear') return this.clearRound(payload.round ?? roundId, payload, ctx);
    if (type === 'refund_request') return this.requestRefundForCommit(payload.commit, payload, ctx);
    if (type === 'unlock_clock') return this.advanceClock(payload.date, { ...ctx, roundId: payload.round ?? roundId });
    if (type === 'claim') return this.claimTokens(payload.beneficiary ?? payload.to, payload, ctx);
    if (type === 'income_withdrawal') return this.withdrawIncome(payload.round ?? roundId, payload, ctx);
    if (type === 'penalty_withdrawal') return this.withdrawPenalty(payload.round ?? roundId, payload, ctx);
    if (type === 'finalize') return this.finalizeRound(payload.round ?? roundId, ctx);
    if (type === 'token_deposit') return this.depositSaleTokens(payload.round ?? roundId, payload, ctx);
    throw new SaleError('UNKNOWN_EVENT_TYPE', `unknown event type ${type}`, { type });
  }

  #eventRoundId(event) {
    const p = event.payload ?? {};
    if (p.round && this.rounds.has(p.round)) return p.round;
    if (p.roundId && this.rounds.has(p.roundId)) return p.roundId;
    if (this.defaultRoundId && this.rounds.has(this.defaultRoundId)) return this.defaultRoundId;
    return [...this.rounds.keys()][0] ?? null;
  }

  reviseEvent(eventId, revisedEvent) {
    const record = this.eventIds.get(eventId);
    if (!record) throw new SaleError('EVENT_NOT_FOUND', `event ${eventId} not found`);
    if (canonicalStringify(record.envelope) === canonicalStringify(revisedEvent)) {
      return record.result ?? { ok: true, code: 'EVENT_UNCHANGED' };
    }
    const round = record.roundId ? this.rounds.get(record.roundId) : null;

    if (round?.finalized && ['commit', 'deposit', 'reveal'].includes(record.envelope.type)) {
      const proposedJson = json(revisedEvent);
      const existing = round.anomalies.find(
        (a) => a.eventId === eventId && canonicalStringify(a.proposed) === canonicalStringify(proposedJson),
      );
      if (existing) return { ok: false, code: 'POST_LOCK_ANOMALY_RECORDED', anomaly: json(existing) };
      const anomaly = this.#recordPostLockRevision(round, record.envelope, revisedEvent);
      return { ok: false, code: 'POST_LOCK_ANOMALY_RECORDED', anomaly: json(anomaly) };
    }

    if (!this.sessionData) {
      // Support systems assembled directly with createRound/registerBidder and
      // then fed through ingest(): synthesize the minimal replayable session.
      const round = record.roundId ? this.rounds.get(record.roundId) : this.rounds.get(this.defaultRoundId);
      if (!round) throw new SaleError('SESSION_REVISION_UNAVAILABLE', 'revision rebuild requires a loaded session or an ingested event log');
      this.sessionData = {
        entities: {
          sale: json(round.config),
          bidders: [...round.bidders.values()].map((b) => json(b)),
        },
        events: this.eventRecords.map((entry) => entry.envelope),
      };
    }
    const index = this.sessionData.events.findIndex((e) => e.id === eventId);
    if (index < 0) throw new SaleError('EVENT_NOT_FOUND_IN_SESSION', eventId);
    this.sessionData.events[index] = json(revisedEvent);
    this.#resetRuntimeState();
    this.loadSession(this.sessionData);
    return { ok: true, code: 'REBUILT_BEFORE_FINAL_LOCK', round: this.getRound(this.defaultRoundId) };
  }

  applyChainBranch(eventId, revisedEvent) {
    return this.reviseEvent(eventId, revisedEvent);
  }

  reviseFact(eventId, revisedEvent) {
    return this.reviseEvent(eventId, revisedEvent);
  }

  #resetRuntimeState() {
    this.rounds.clear();
    this.eventRecords = [];
    this.eventIds.clear();
    this.tokenBalances.clear();
    this.tokenFlows = [];
    this.flowSequence = 0;
  }

  #recordPostLockRevision(round, original, proposed) {
    const p = proposed.payload ?? {};
    const commitId = p.commit ?? (proposed.type === 'commit' ? p.id : original.payload?.commit ?? original.payload?.id);
    const commit = commitId ? round.commits.get(commitId) : null;
    const anomaly = {
      id: `A${round.anomalies.length + 1}`,
      at: this.nowIso({ at: proposed.observedAt ?? proposed.at }),
      code: 'POST_LOCK_ELIGIBILITY_FACT_CHANGED',
      eventId: original.id,
      eventType: original.type,
      commitId: commitId ?? null,
      bidder: commit?.bidderId ?? p.bidder ?? null,
      beneficiary: commit?.beneficiary ?? p.beneficiary ?? null,
      original: json(original),
      proposed: json(proposed),
      resolution: 'PRESERVED_LOCKED_ALLOCATION_PAUSED_AFFECTED_ACTIONS',
    };
    round.anomalies.push(anomaly);
    round.paused.add(`claims:${round.id}`);
    round.paused.add(`income:${round.id}`);
    round.paused.add(`refunds:${round.id}`);
    if (commitId) round.paused.add(`refund:${round.id}:${commitId}`);
    return anomaly;
  }

  #pauseForNewPostLockFact(round, eventType, payload, ctx) {
    const anomaly = {
      id: `A${round.anomalies.length + 1}`,
      at: this.nowIso(ctx),
      code: 'POST_LOCK_ELIGIBILITY_FACT_ARRIVED',
      eventId: ctx.eventId ?? null,
      eventType,
      commitId: payload.commit ?? payload.id ?? null,
      proposed: json(payload),
      resolution: 'HELD_FACT_AND_PAUSED_AFFECTED_ACTIONS',
    };
    round.anomalies.push(anomaly);
    round.paused.add(`claims:${round.id}`);
    round.paused.add(`income:${round.id}`);
    round.paused.add(`refunds:${round.id}`);
    if (anomaly.commitId) round.paused.add(`refund:${round.id}:${anomaly.commitId}`);
    return anomaly;
  }

  #assertNotPaused(round, ...scopes) {
    for (const scope of scopes) {
      if (round.paused.has(scope)) {
        throw new SaleError('ACTION_PAUSED_FOR_ANOMALY', `action paused by recorded chain/finality anomaly: ${scope}`, {
          scope,
          anomalies: round.anomalies.map((a) => a.id),
        });
      }
    }
  }

  // ---------------------------------------------------------------------------
  // Commit / deposit / reveal
  // ---------------------------------------------------------------------------

  submitCommitment(roundId, payload = {}, ctx = {}) {
    const round = this.#round(roundId ?? this.defaultRoundId);
    const at = this.nowIso(ctx);
    const id = payload.id;
    if (!id) throw new SaleError('COMMIT_ID_REQUIRED', 'commit id is required');
    if (round.commits.has(id)) throw new SaleError('COMMIT_EXISTS', `commit ${id} already exists`, { id });
    const bidder = round.bidders.get(payload.bidder);
    if (!bidder) throw new SaleError('BIDDER_NOT_REGISTERED', `bidder ${payload.bidder} is not registered`, { bidder: payload.bidder });

    const t = ms(at);
    if (round.config.commitStart && t < ms(round.config.commitStart)) {
      throw new SaleError('COMMIT_TOO_EARLY', 'commit window has not started', { at, commitStart: round.config.commitStart });
    }
    if (t > ms(round.config.commitEnd)) {
      throw new SaleError('COMMIT_CLOSED', 'commit arrived after commitEnd', { at, commitEnd: round.config.commitEnd });
    }
    if (!payload.hash || typeof payload.hash !== 'string') throw new SaleError('COMMIT_HASH_REQUIRED', 'SHA-256 commitment hash is required');

    if (round.finalized) {
      const anomaly = this.#pauseForNewPostLockFact(round, 'commit', payload, ctx);
      return { ok: false, code: 'POST_LOCK_FACT_QUARANTINED', eligible: false, anomaly: json(anomaly) };
    }

    const commit = {
      id,
      roundId: round.id,
      chainId: round.chainId,
      bidderId: bidder.id,
      beneficiary: bidder.beneficiary,
      payer: bidder.payer,
      hash: payload.hash.toLowerCase(),
      receivedAt: at,
      eventId: ctx.eventId ?? null,
    };
    round.commits.set(id, commit);
    return { ok: true, code: 'COMMIT_ACCEPTED', commitId: id, hash: commit.hash, at };
  }

  recordDeposit(roundId, payload = {}, ctx = {}) {
    const round = this.#round(roundId ?? this.defaultRoundId);
    const commitId = payload.commit;
    const commit = round.commits.get(commitId);
    if (!commit) throw new SaleError('COMMIT_NOT_FOUND', `commit ${commitId} not found`, { commit: commitId });

    const amount = positiveAmount(payload.amount, 'INVALID_DEPOSIT_AMOUNT');
    const at = this.nowIso({ at: payload.at ?? ctx.at });
    const finalized = payload.final === true || payload.final === 'true' || payload.status === 'paid' || payload.status === 'settled';
    const timely = ms(at) <= ms(round.config.commitEnd);
    const depositId = ctx.eventId ?? payload.id ?? `D${round.deposits.length + 1}`;
    const key = `${depositId}:${commitId}`;
    if (round.depositKeys.has(key)) throw new SaleError('DEPOSIT_EXISTS', 'deposit already recorded', { depositId });

    const payer = payload.payer ?? payload.from ?? commit.payer;
    /** @type {any} */
    const deposit = {
      id: depositId,
      commitId,
      payer,
      amount,
      amountString: amount.toString(),
      receivedAt: at,
      finalized,
      timely,
      late: !timely,
      quarantined: false,
      refundedAmount: 0n,
    };

    if (round.finalized && timely && finalized) {
      deposit.quarantined = true;
      const anomaly = this.#pauseForNewPostLockFact(round, 'deposit', payload, ctx);
      deposit.anomalyId = anomaly.id;
    }

    round.depositKeys.add(key);
    round.deposits.push(deposit);
    if (finalized) {
      round.cashHeld += amount;
      this.#cashFlow(round, 'DEPOSIT_CONFIRMED', amount, `external:${payer}`, `round:${round.id}`, {
        commitId,
        depositId,
        at,
      });
    } else {
      this.#cashFlow(round, 'DEPOSIT_OBSERVED_PENDING_FINALITY', 0n, `external:${payer}`, `round:${round.id}`, {
        commitId,
        depositId,
        observedAmount: amount.toString(),
        at,
      });
    }

    if (round.settlement && !round.finalized && !deposit.quarantined) {
      round.settlement = this.computeSettlement(round);
    }

    return {
      ok: true,
      code: !finalized ? 'DEPOSIT_PENDING_FINALITY' : !timely ? 'LATE_DEPOSIT_REFUNDABLE_NOT_ELIGIBLE' : deposit.quarantined ? 'POST_LOCK_FACT_QUARANTINED' : 'DEPOSIT_CONFIRMED_ELIGIBLE',
      commitId,
      depositId,
      payer,
      amount: amount.toString(),
      finalized,
      timely,
      eligible: finalized && timely && !deposit.quarantined,
      quarantined: deposit.quarantined,
      anomalyId: deposit.anomalyId ?? null,
      at,
    };
  }

  submitReveal(roundId, payload = {}, ctx = {}) {
    const round = this.#round(roundId ?? this.defaultRoundId);
    const at = this.nowIso(ctx);
    const commit = round.commits.get(payload.commit);
    if (!commit) throw new SaleError('COMMIT_NOT_FOUND', `commit ${payload.commit} not found`, { commit: payload.commit });

    const attempt = {
      at,
      commitId: payload.commit,
      eventId: ctx.eventId ?? null,
      valid: false,
      code: null,
      reasons: [],
    };

    const fail = (code, message, details = {}) => {
      attempt.code = code;
      attempt.reasons = [code];
      round.revealAttempts.push(attempt);
      throw new SaleError(code, message, { ...details, at, commitEnd: round.config.commitEnd, revealEnd: round.config.revealEnd });
    };

    if (!(ms(at) > ms(round.config.commitEnd) && ms(at) <= ms(round.config.revealEnd))) {
      fail('REVEAL_OUTSIDE_WINDOW', 'reveal must be after commitEnd and at or before revealEnd');
    }
    if (String(payload.chainId) !== String(round.chainId)) {
      fail('CHAIN_MISMATCH', 'reveal chainId does not match frozen round domain', { expected: String(round.chainId), actual: String(payload.chainId) });
    }
    if (payload.round !== round.id) {
      fail('ROUND_MISMATCH', 'reveal round does not match commitment round', { expected: round.id, actual: payload.round });
    }
    if (payload.bidder !== commit.bidderId) {
      fail('BIDDER_MISMATCH', 'reveal bidder does not match commitment bidder', { expected: commit.bidderId, actual: payload.bidder });
    }
    if (payload.beneficiary !== commit.beneficiary) {
      fail('BENEFICIARY_MISMATCH', 'reveal beneficiary does not match registered beneficiary', { expected: commit.beneficiary, actual: payload.beneficiary });
    }

    let expectedHash;
    try {
      expectedHash = commitmentHash(payload);
    } catch (error) {
      fail('REVEAL_FIELD_INVALID', error.message);
    }
    if (!timingSafeEqualHex(expectedHash, commit.hash)) {
      fail('HASH_MISMATCH', 'reveal does not verify against the sealed commitment', { expected: commit.hash, actual: expectedHash });
    }

    let priceDecimal;
    let quantity;
    try {
      priceDecimal = parseDecimal(payload.price);
      quantity = D(payload.quantity);
      if (priceDecimal.numerator <= 0n || quantity <= 0n) throw new Error('non-positive');
    } catch {
      fail('REVEAL_NUMBER_INVALID', 'price must be a non-negative exact decimal string and quantity a positive decimal integer string');
    }

    if (round.acceptedReveals.has(commit.id)) {
      const prior = round.acceptedReveals.get(commit.id);
      if (canonicalStringify(prior.payload) === canonicalStringify(payload)) {
        return { ok: true, code: 'REVEAL_ALREADY_ACCEPTED_IDEMPOTENT', commitId: commit.id };
      }
      fail('REVEAL_ALREADY_ACCEPTED', 'a different valid reveal was already accepted for this commit');
    }

    if (round.finalized) {
      const anomaly = this.#pauseForNewPostLockFact(round, 'reveal', payload, ctx);
      attempt.valid = true;
      attempt.code = 'POST_LOCK_FACT_QUARANTINED';
      attempt.quarantined = true;
      attempt.anomalyId = anomaly.id;
      round.revealAttempts.push(attempt);
      return { ok: false, code: 'POST_LOCK_FACT_QUARANTINED', verified: true, applied: false, anomaly: json(anomaly) };
    }

    const reveal = {
      commitId: commit.id,
      at,
      payload: json(payload),
      hash: expectedHash,
      price: priceDecimal.text,
      priceDecimal,
      quantity,
      beneficiary: payload.beneficiary,
    };
    round.acceptedReveals.set(commit.id, reveal);
    attempt.valid = true;
    attempt.code = 'REVEAL_VERIFIED';
    round.revealAttempts.push(attempt);

    if (round.settlement && !round.finalized) round.settlement = this.computeSettlement(round);

    return {
      ok: true,
      code: 'REVEAL_VERIFIED',
      commitId: commit.id,
      hash: expectedHash,
      price: priceDecimal.text,
      quantity: quantity.toString(),
      at,
    };
  }

  // ---------------------------------------------------------------------------
  // Clearing and settlement
  // ---------------------------------------------------------------------------

  clearRound(roundId, payload = {}, ctx = {}) {
    const id = roundId ?? payload.round ?? this.defaultRoundId;
    const round = this.#round(id);
    const at = this.nowIso({ at: payload.at ?? ctx.at });
    if (ms(at) <= ms(round.config.revealEnd)) {
      throw new SaleError('CLEAR_TOO_EARLY', 'clear must occur after revealEnd', { at, revealEnd: round.config.revealEnd });
    }
    if (round.settlement && (round.finalized || payload.force !== true)) {
      return { ok: true, code: 'CLEAR_ALREADY_COMPUTED', settlement: this.#settlementJson(round.settlement) };
    }
    round.settlement = this.computeSettlement(round, { clearedAt: at });
    round.phase = 'CLEARED_PROVISIONAL';
    return { ok: true, code: 'ROUND_CLEARED', settlement: this.#settlementJson(round.settlement) };
  }

  finalizeRound(roundId, ctx = {}) {
    const round = this.#round(roundId ?? this.defaultRoundId);
    if (!round.settlement) {
      const at = this.nowIso(ctx);
      if (ms(at) <= ms(round.config.revealEnd)) throw new SaleError('NOT_CLEARED', 'round must be cleared before final lock');
      round.settlement = this.computeSettlement(round, { clearedAt: at });
    }
    if (round.finalized) return { ok: true, code: 'ALREADY_FINALIZED', finalLock: json(round.finalLock) };
    const at = this.nowIso(ctx);
    round.finalized = true;
    round.phase = 'FINAL_LOCKED';
    round.finalLock = {
      at,
      settlementHash: crypto.createHash('sha256').update(canonicalStringify(json(round.settlement))).digest('hex'),
    };
    return { ok: true, code: 'ROUND_FINAL_LOCKED', finalLock: json(round.finalLock) };
  }

  computeSettlement(round, options = {}) {
    const commitViews = [];
    /** @type {Map<string, any>} */
    const byCommit = new Map();

    for (const commit of round.commits.values()) {
      const deposits = round.deposits.filter((d) => d.commitId === commit.id && !d.quarantined);
      let confirmedTimely = 0n;
      let confirmedLate = 0n;
      let pendingTimely = 0n;
      let pendingLate = 0n;
      for (const d of deposits) {
        if (d.finalized) {
          if (d.timely) confirmedTimely += d.amount;
          else confirmedLate += d.amount;
        } else if (d.timely) pendingTimely += d.amount;
        else pendingLate += d.amount;
      }

      const reveal = round.acceptedReveals.get(commit.id) ?? null;
      const reasons = [];
      let priceDecimal = null;
      let quantity = null;
      let maxBidCostInfo = { integer: 0n, exact: '0' };
      if (!reveal) {
        reasons.push('NO_VALID_REVEAL');
      } else {
        priceDecimal = reveal.priceDecimal ?? parseDecimal(reveal.price);
        quantity = reveal.quantity;
        if (compareDecimal(priceDecimal, parseDecimal(round.config.reservePrice)) < 0) reasons.push('BELOW_RESERVE_PRICE');
        maxBidCostInfo = multiplyIntegerByDecimal(quantity, priceDecimal);
        const rationalCovered = confirmedTimely * priceDecimal.denominator >= quantity * priceDecimal.numerator;
        if (confirmedTimely <= 0n) reasons.push('NO_CONFIRMED_TIMELY_DEPOSIT');
        else if (!rationalCovered) reasons.push('INSUFFICIENT_DEPOSIT_FOR_REVEAL');
      }
      const eligible = reveal !== null && reasons.length === 0;
      const penaltyAmount = reveal ? 0n : (confirmedTimely * BigInt(round.config.penaltyBps)) / 10000n;
      const depositCapacityAtBidPrice = priceDecimal && priceDecimal.numerator > 0n
        ? (confirmedTimely * priceDecimal.denominator) / priceDecimal.numerator
        : 0n;

      const view = {
        commitId: commit.id,
        hash: commit.hash,
        bidder: commit.bidderId,
        beneficiary: commit.beneficiary,
        payer: commit.payer,
        revealAt: reveal?.at ?? null,
        revealPrice: priceDecimal?.text ?? null,
        revealQuantity: quantity?.toString() ?? null,
        confirmedTimelyDeposit: confirmedTimely,
        confirmedLateDeposit: confirmedLate,
        pendingTimelyDeposit: pendingTimely,
        pendingLateDeposit: pendingLate,
        eligible,
        ineligibleReasons: reasons,
        maxBidCost: maxBidCostInfo.exact,
        maxBidCostIntegral: maxBidCostInfo.integer !== null,
        depositCapacityAtBidPrice: depositCapacityAtBidPrice.toString(),
        depositCoversReveal: reveal !== null && confirmedTimely * priceDecimal.denominator >= quantity * priceDecimal.numerator,
        penaltyAmount,
        allocatedQuantity: 0n,
        clearingPrice: '0',
        cost: 0n,
        refundDue: confirmedTimely + confirmedLate - penaltyAmount,
      };
      commitViews.push(view);
      byCommit.set(commit.id, view);
    }

    const bids = commitViews
      .filter((v) => v.eligible)
      .map((v) => ({
        commitId: v.commitId,
        hash: v.hash,
        beneficiary: v.beneficiary,
        price: v.revealPrice,
        quantity: D(v.revealQuantity),
      }));

    const allocation = allocateSale({
      supply: round.config.supply,
      reservePrice: round.config.reservePrice,
      maxPerBeneficiary: round.config.maxPerBeneficiary,
      bids,
    });

    let salesIncome = 0n;
    let refundDueTotal = 0n;
    let penaltyTotal = 0n;
    let confirmedDepositTotal = 0n;
    let pendingDepositTotal = 0n;

    for (const view of commitViews) {
      const allocated = allocation.allocations.get(view.commitId) ?? 0n;
      const clearingPrice = allocation.clearingPriceString;
      const costInfo = multiplyIntegerByDecimal(allocated, allocation.clearingPriceDecimal);
      if (costInfo.integer === null) {
        throw new SaleError(
          'CLEARING_PRICE_PRECISION_NOT_SETTLEABLE',
          'allocated quantity times the decimal clearing price is not an integral payment amount; configure a payment precision/rounding rule',
          { clearingPrice, allocated: allocated.toString(), exactCost: costInfo.exact },
        );
      }
      const cost = costInfo.integer;
      const deposits = round.deposits.filter((d) => d.commitId === view.commitId && !d.quarantined);
      let confirmed = 0n;
      let pending = 0n;
      for (const d of deposits) {
        if (d.finalized) confirmed += d.amount;
        else pending += d.amount;
      }
      const refundDue = confirmed - view.penaltyAmount - cost;
      if (refundDue < 0n) throw new SaleError('SETTLEMENT_INVARIANT_FAILED', `negative refund for ${view.commitId}`);

      view.allocatedQuantity = allocated;
      view.clearingPrice = clearingPrice;
      view.cost = cost;
      view.refundDue = refundDue;
      salesIncome += cost;
      refundDueTotal += refundDue;
      penaltyTotal += view.penaltyAmount;
      confirmedDepositTotal += confirmed;
      pendingDepositTotal += pending;
    }

    const quarantinedCash = round.deposits.filter((d) => d.quarantined && d.finalized).reduce((s, d) => s + d.amount, 0n);
    const settlement = {
      roundId: round.id,
      clearedAt: options.clearedAt ?? round.settlement?.clearedAt ?? (options.preview ? null : this.nowIso()),
      clearingPrice: allocation.clearingPriceString,
      supply: D(round.config.supply).toString(),
      allocatedSupply: allocation.allocatedSupplyString,
      unsold: allocation.unsoldString,
      levels: allocation.levels,
      commitments: commitViews,
      totals: {
        bidCount: round.commits.size,
        eligibleBidCount: bids.length,
        confirmedDepositTotal: confirmedDepositTotal.toString(),
        pendingDepositTotal: pendingDepositTotal.toString(),
        salesIncome: salesIncome.toString(),
        refundDue: refundDueTotal.toString(),
        penalty: penaltyTotal.toString(),
        quarantinedCash: quarantinedCash.toString(),
      },
      identityHolds: confirmedDepositTotal === salesIncome + refundDueTotal + penaltyTotal,
    };
    settlement.allocationView = allocation;
    return settlement;
  }

  #settlementJson(s) {
    if (!s) return null;
    return json({ ...s, allocationView: undefined });
  }

  // ---------------------------------------------------------------------------
  // Refunds, claims, token and income operations
  // ---------------------------------------------------------------------------

  requestRefundForCommit(commitId, payload = {}, ctx = {}) {
    if (!commitId) throw new SaleError('COMMIT_REQUIRED', 'refund_request requires commit');
    const round = this.#roundForCommit(commitId);
    this.#assertNotPaused(round, `refunds:${round.id}`, `refund:${round.id}:${commitId}`);

    let due;
    let payer;
    if (round.settlement) {
      const view = round.settlement.commitments.find((c) => c.commitId === commitId);
      if (!view) throw new SaleError('COMMIT_NOT_FOUND', commitId);
      due = view.refundDue;
      payer = view.payer;
    } else {
      const commit = round.commits.get(commitId);
      payer = commit?.payer;
      due = round.deposits
        .filter((d) => d.commitId === commitId && d.finalized && d.late && !d.quarantined)
        .reduce((s, d) => s + d.amount, 0n);
      if (due <= 0n) throw new SaleError('SETTLEMENT_OR_LATE_DEPOSIT_REQUIRED', 'refunds open after clearing; only confirmed late deposits are refundable earlier');
    }

    const state = round.refunds.get(commitId) ?? { paid: 0n, payments: [] };
    const already = state.paid;
    const outstanding = due > already ? due - already : 0n;
    const requested = payload.amount === undefined ? outstanding : positiveAmount(payload.amount, 'INVALID_REFUND_AMOUNT');
    if (requested <= 0n || outstanding <= 0n) {
      throw new SaleError('NOTHING_REFUNDABLE', 'no outstanding refund for commit', {
        commitId,
        due: due.toString(),
        paid: already.toString(),
      });
    }
    if (requested > outstanding) {
      throw new SaleError('REFUND_EXCEEDS_DUE', 'refund amount exceeds outstanding due', {
        requested: requested.toString(),
        outstanding: outstanding.toString(),
      });
    }

    const at = this.nowIso(ctx);
    const payment = {
      id: ctx.eventId ?? `R${round.refunds.size + 1}-${state.payments.length + 1}`,
      at,
      amount: requested.toString(),
      payer,
      commitId,
    };
    state.paid += requested;
    state.payments.push(payment);
    round.refunds.set(commitId, state);
    round.cashHeld -= requested;
    this.#cashFlow(round, 'REFUND', requested, `round:${round.id}`, `external:${payer}`, { commitId, refundId: payment.id, at });

    return {
      ok: true,
      code: 'REFUND_PAID',
      commitId,
      payer,
      amount: requested.toString(),
      totalPaid: state.paid.toString(),
      due: due.toString(),
      outstanding: (due - state.paid > 0n ? due - state.paid : 0n).toString(),
      at,
    };
  }

  advanceClock(dateInput, options = {}) {
    const dayString = toDay(dateInput ?? options.at ?? this.nowIso());
    const roundIds = options.roundId ? [options.roundId] : [...this.rounds.keys()];
    const out = [];
    for (const roundId of roundIds) {
      const round = this.rounds.get(roundId);
      if (!round) continue;
      round.clockDay = dayString;
      if (round.settlement && !round.finalized && this.options.autoFinalizeOnClock) {
        out.push(this.finalizeRound(roundId, { at: options.at ?? `${dayString}T00:00:00Z` }));
      }
      out.push({ ok: true, code: 'CLOCK_ADVANCED', roundId, date: dayString });
    }
    return out.at(-1) ?? { ok: true, date: dayString };
  }

  claimTokens(beneficiary, payload = {}, ctx = {}) {
    const roundId = payload.round ?? this.defaultRoundId;
    const round = this.#round(roundId);
    this.#assertNotPaused(round, `claims:${round.id}`, `claim:${round.id}:${beneficiary}`);
    if (!round.settlement) throw new SaleError('SETTLEMENT_NOT_READY', 'cannot claim before clearing');
    if (!round.finalized) {
      // A claim is irreversible: it takes the final allocation lock at its
      // effective time if an operator has not already done so.
      this.finalizeRound(roundId, { at: ctx.at ?? this.nowIso() });
    }

    const caller = ctx.caller ?? payload.caller ?? payload.from;
    if (caller && caller !== beneficiary && !round.config.authorizedClaimants?.includes(caller)) {
      const bidderRecord = round.bidders.get(caller);
      const isRegisteredBidderForBeneficiary = bidderRecord?.beneficiary === beneficiary;
      if (!isRegisteredBidderForBeneficiary) {
        const isPayer = [...round.bidders.values()].some((b) => b.payer === caller);
        throw new SaleError(
          'UNAUTHORIZED_CLAIM',
          isPayer ? 'proxy payer cannot claim tokens using payment history' : 'caller is not the beneficiary or its registered bidder',
          { caller, beneficiary },
        );
      }
    }

    const quantity = positiveAmount(payload.quantity, 'INVALID_CLAIM_QUANTITY');
    const allocated = this.#allocationForBeneficiary(round, beneficiary);
    const currentDay = round.clockDay ?? toDay(ctx.at ?? this.nowIso());
    const unlocked = unlockedQuantity(allocated, round.config.unlocks, currentDay);
    const claimed = round.claimedByBeneficiary.get(beneficiary) ?? 0n;
    const claimable = unlocked > claimed ? unlocked - claimed : 0n;
    if (quantity > claimable) {
      throw new SaleError('CLAIM_EXCEEDS_VESTED_AVAILABLE', 'requested quantity exceeds currently claimable unlocked balance', {
        beneficiary,
        requested: quantity.toString(),
        allocated: allocated.toString(),
        unlocked: unlocked.toString(),
        claimed: claimed.toString(),
        claimable: claimable.toString(),
        day: currentDay,
      });
    }

    const at = this.nowIso(ctx);
    const claim = {
      id: ctx.eventId ?? `CL${round.claims.length + 1}`,
      at,
      beneficiary,
      quantity: quantity.toString(),
      token: round.saleToken,
    };
    round.claims.push(claim);
    round.claimedByBeneficiary.set(beneficiary, claimed + quantity);
    this.#transferToken(round.saleToken, CUSTODY(round.id), beneficiary, quantity, 'CLAIM', {
      roundId: round.id,
      claimId: claim.id,
      beneficiary,
    });

    return {
      ok: true,
      code: 'CLAIM_RECORDED',
      ...vestingView(allocated, round.config.unlocks, currentDay, claimed + quantity),
      beneficiary,
      claimedThisTime: quantity.toString(),
      claimId: claim.id,
      at,
    };
  }

  depositSaleTokens(roundId, payload = {}, ctx = {}) {
    const round = this.#round(roundId ?? payload.round ?? this.defaultRoundId);
    const amount = positiveAmount(payload.amount, 'INVALID_TOKEN_AMOUNT');
    const source = payload.from ?? payload.source ?? 'PROJECT_TOKEN_RESERVE';
    this.#creditToken(round.saleToken, CUSTODY(round.id), amount, 'TOKEN_DEPOSIT', { roundId: round.id, source, eventId: ctx.eventId });
    round.tokenDeposits.push({ at: this.nowIso(ctx), amount: amount.toString(), source, eventId: ctx.eventId ?? null });
    return { ok: true, code: 'TOKENS_DEPOSITED', roundId: round.id, amount: amount.toString(), custodyBalance: this.tokenBalance(round.saleToken, CUSTODY(round.id)).toString() };
  }

  reclaimUnsoldTokens(roundId, payload = {}, ctx = {}) {
    const round = this.#round(roundId ?? this.defaultRoundId);
    if (!round.finalized) throw new SaleError('ROUND_NOT_FINAL_LOCKED', 'unsold tokens can be reclaimed only after final lock');
    const amount = positiveAmount(payload.amount, 'INVALID_TOKEN_AMOUNT');
    const unsold = D(round.settlement.unsold);
    const reclaimed = round.tokenReclaims.reduce((s, r) => s + D(r.amount), 0n);
    if (amount > unsold - reclaimed) throw new SaleError('EXCEEDS_UNSOLD_SUPPLY', 'reclaim exceeds unsold tokens', { unsold: unsold.toString(), reclaimed: reclaimed.toString() });
    const to = payload.to ?? round.config.incomeRecipient;
    this.#transferToken(round.saleToken, CUSTODY(round.id), to, amount, 'UNSOLD_RECLAIM', { roundId: round.id });
    const record = { at: this.nowIso(ctx), amount: amount.toString(), to };
    round.tokenReclaims.push(record);
    return { ok: true, code: 'UNSOLD_TOKENS_RECLAIMED', ...record };
  }

  withdrawIncome(roundId, payload = {}, ctx = {}) {
    const round = this.#round(roundId ?? payload.round ?? this.defaultRoundId);
    this.#assertNotPaused(round, `income:${round.id}`);
    if (!round.settlement) throw new SaleError('SETTLEMENT_NOT_READY', 'cannot withdraw sales income before clearing');
    const amount = positiveAmount(payload.amount, 'INVALID_WITHDRAWAL_AMOUNT');

    const incomeTotal = D(round.settlement.totals.salesIncome);
    const withdrawn = round.withdrawals.reduce((s, w) => s + D(w.amount), 0n);
    if (amount > incomeTotal - withdrawn) {
      throw new SaleError('INCOME_EXCEEDS_SALE_PROCEEDS', 'withdrawal exceeds remaining sales income', {
        salesIncome: incomeTotal.toString(),
        withdrawn: withdrawn.toString(),
        remaining: (incomeTotal - withdrawn).toString(),
      });
    }

    const refundDue = D(round.settlement.totals.refundDue);
    const refundPaid = [...round.refunds.values()].reduce((s, r) => s + r.paid, 0n);
    const outstandingRefunds = refundDue > refundPaid ? refundDue - refundPaid : 0n;
    const quarantinedCash = D(round.settlement.totals.quarantinedCash ?? 0);
    const cashAfter = round.cashHeld - amount;
    if (cashAfter < outstandingRefunds + quarantinedCash) {
      throw new SaleError('REFUNDS_NOT_FULLY_FUNDED', 'withdrawal would leave insufficient funds for refunds and held branch facts', {
        cashAfter: cashAfter.toString(),
        outstandingRefunds: outstandingRefunds.toString(),
        quarantinedCash: quarantinedCash.toString(),
      });
    }

    const allocated = D(round.settlement.allocatedSupply);
    const claimed = [...round.claimedByBeneficiary.values()].reduce((s, v) => s + v, 0n);
    const outstandingTokens = allocated - claimed;
    const custody = this.tokenBalance(round.saleToken, CUSTODY(round.id));
    if (custody < outstandingTokens) {
      throw new SaleError('CLAIM_OBLIGATIONS_NOT_TOKEN_SECURED', 'deposit the fixed sale tokens before withdrawing sales income', {
        custody: custody.toString(),
        outstandingTokens: outstandingTokens.toString(),
      });
    }

    const to = payload.to ?? ctx.caller ?? round.config.incomeRecipient;
    const record = {
      id: ctx.eventId ?? `W${round.withdrawals.length + 1}`,
      at: this.nowIso(ctx),
      amount: amount.toString(),
      to,
      coverage: {
        cashAfter: cashAfter.toString(),
        outstandingRefunds: outstandingRefunds.toString(),
        outstandingTokens: outstandingTokens.toString(),
        tokenCustody: custody.toString(),
      },
    };
    round.withdrawals.push(record);
    round.cashHeld -= amount;
    this.#cashFlow(round, 'INCOME_WITHDRAWAL', amount, `round:${round.id}`, `external:${to}`, { withdrawalId: record.id, at: record.at });
    return { ok: true, code: 'INCOME_WITHDRAWN', ...json(record) };
  }

  withdrawPenalty(roundId, payload = {}, ctx = {}) {
    const round = this.#round(roundId ?? this.defaultRoundId);
    this.#assertNotPaused(round, `income:${round.id}`);
    if (!round.settlement) throw new SaleError('SETTLEMENT_NOT_READY', 'cannot withdraw penalties before clearing');
    const amount = positiveAmount(payload.amount, 'INVALID_WITHDRAWAL_AMOUNT');
    const penaltyTotal = D(round.settlement.totals.penalty);
    const withdrawn = round.penaltyWithdrawals.reduce((s, w) => s + D(w.amount), 0n);
    if (amount > penaltyTotal - withdrawn) throw new SaleError('PENALTY_EXCEEDS_BALANCE', 'withdrawal exceeds penalty total');
    const refundDue = D(round.settlement.totals.refundDue);
    const refundPaid = [...round.refunds.values()].reduce((s, r) => s + r.paid, 0n);
    const outstandingRefunds = refundDue > refundPaid ? refundDue - refundPaid : 0n;
    if (round.cashHeld - amount < outstandingRefunds) throw new SaleError('REFUNDS_NOT_FULLY_FUNDED', 'penalty withdrawal would impair refunds');

    const to = payload.to ?? round.config.incomeRecipient;
    const record = { id: ctx.eventId ?? `P${round.penaltyWithdrawals.length + 1}`, at: this.nowIso(ctx), amount: amount.toString(), to };
    round.penaltyWithdrawals.push(record);
    round.cashHeld -= amount;
    this.#cashFlow(round, 'PENALTY_WITHDRAWAL', amount, `round:${round.id}`, `external:${to}`, { withdrawalId: record.id, at: record.at });
    return { ok: true, code: 'PENALTY_WITHDRAWN', ...record };
  }

  // ---------------------------------------------------------------------------
  // Queries
  // ---------------------------------------------------------------------------

  getRound(roundId = this.defaultRoundId) {
    const round = this.#round(roundId);
    return json({
      id: round.id,
      phase: round.phase,
      finalized: round.finalized,
      finalLock: round.finalLock,
      clockDay: round.clockDay,
      config: round.config,
      paused: [...round.paused],
      anomalies: round.anomalies,
      settlement: this.#settlementJson(round.settlement),
      cashHeld: round.cashHeld.toString(),
      tokenCustody: this.tokenBalance(round.saleToken, CUSTODY(round.id)).toString(),
      counts: {
        bidders: round.bidders.size,
        commits: round.commits.size,
        deposits: round.deposits.length,
        acceptedReveals: round.acceptedReveals.size,
        claims: round.claims.length,
        anomalies: round.anomalies.length,
      },
    });
  }

  getCommit(commitId) {
    const round = this.#roundForCommit(commitId);
    const commit = round.commits.get(commitId);
    if (!commit) throw new SaleError('COMMIT_NOT_FOUND', commitId);
    const previewSettlement = round.settlement ?? this.computeSettlement(round, { preview: true });
    const settlementView = previewSettlement.commitments.find((c) => c.commitId === commitId) ?? null;
    const settlementIsPreliminary = !round.settlement;
    const refund = round.refunds.get(commitId);
    const deposits = round.deposits.filter((d) => d.commitId === commitId).map((d) => ({
      ...d,
      amount: d.amount.toString(),
      refundedAmount: d.refundedAmount.toString(),
    }));
    const reveal = round.acceptedReveals.get(commitId) ?? null;
    const currentDay = round.clockDay;
    const allocated = settlementView ? D(settlementView.allocatedQuantity) : 0n;
    const claimedByBen = round.claimedByBeneficiary.get(commit.beneficiary) ?? 0n;
    const benAllocated = this.#allocationForBeneficiary(round, commit.beneficiary);
    return json({
      ...commit,
      deposits,
      reveal: reveal ? { ...reveal, price: reveal.price.toString(), quantity: reveal.quantity.toString() } : null,
      latestAttempt: round.revealAttempts.filter((a) => a.commitId === commitId).at(-1) ?? null,
      validity: {
        eligible: settlementView?.eligible ?? false,
        reasons: settlementView?.ineligibleReasons ?? ['COMMIT_NOT_SETTLED'],
        depositConfirmed: settlementView ? D(settlementView.confirmedTimelyDeposit) > 0n : deposits.some((d) => d.finalized && d.timely),
        revealVerified: reveal !== null,
        preliminary: settlementIsPreliminary,
      },
      settlement: settlementView ? { ...settlementView, preliminary: settlementIsPreliminary } : null,
      refund: refund ? { due: settlementView?.refundDue ?? null, paid: refund.paid.toString(), payments: refund.payments } : { due: settlementView?.refundDue ?? '0', paid: '0', payments: [] },
      beneficiaryVesting: vestingView(benAllocated, round.config.unlocks, currentDay, claimedByBen),
      commitClaimableNote: 'claimable balance is beneficiary-wide; use getBeneficiaryPosition',
    });
  }

  getBeneficiaryPosition(beneficiary, roundId = this.defaultRoundId) {
    const round = this.#round(roundId);
    const allocated = this.#allocationForBeneficiary(round, beneficiary);
    const claimed = round.claimedByBeneficiary.get(beneficiary) ?? 0n;
    const currentDay = round.clockDay;
    const commitIds = [...round.commits.values()].filter((c) => c.beneficiary === beneficiary).map((c) => c.id);
    const payerIds = [...round.bidders.values()].filter((b) => b.beneficiary === beneficiary).map((b) => b.payer);
    const view = vestingView(allocated, round.config.unlocks, currentDay, claimed);
    const cap = D(round.config.maxPerBeneficiary);
    return json({
      roundId: round.id,
      beneficiary,
      commitIds,
      payerIds,
      quota: {
        maxPerBeneficiary: cap.toString(),
        allocated: allocated.toString(),
        remaining: cap > allocated ? (cap - allocated).toString() : '0',
      },
      ...view,
      claims: round.claims.filter((c) => c.beneficiary === beneficiary),
      tokenBalance: this.tokenBalance(round.saleToken, beneficiary).toString(),
      paused: [...round.paused].some((s) => s === `claims:${round.id}` || s === `claim:${round.id}:${beneficiary}`),
    });
  }

  getPayerPosition(payer, roundId = this.defaultRoundId) {
    const round = this.#round(roundId);
    const deposits = round.deposits.filter((d) => d.payer === payer);
    const commitIds = new Set(deposits.map((d) => d.commitId));
    let paid = 0n;
    const refunds = [];
    for (const commitId of commitIds) {
      const state = round.refunds.get(commitId);
      if (state) {
        paid += state.paid;
        refunds.push(...state.payments.filter((p) => p.payer === payer));
      }
    }
    const total = deposits.filter((d) => d.finalized).reduce((s, d) => s + d.amount, 0n);
    return json({
      roundId: round.id,
      payer,
      commitIds: [...commitIds],
      confirmedDepositTotal: total.toString(),
      pendingDepositTotal: deposits.filter((d) => !d.finalized).reduce((s, d) => s + d.amount, 0n).toString(),
      refundedTotal: paid.toString(),
      refunds,
      note: 'refunds route to original payer; token claims remain beneficiary-only',
    });
  }

  getProjectReport(roundId = this.defaultRoundId) {
    const round = this.#round(roundId);
    const s = round.settlement;
    const allocated = s ? D(s.allocatedSupply) : 0n;
    const claimed = [...round.claimedByBeneficiary.values()].reduce((a, b) => a + b, 0n);
    const custody = this.tokenBalance(round.saleToken, CUSTODY(round.id));
    const incomeTotal = s ? D(s.totals.salesIncome) : 0n;
    const incomeWithdrawn = round.withdrawals.reduce((a, w) => a + D(w.amount), 0n);
    const refundDue = s ? D(s.totals.refundDue) : 0n;
    const refundPaid = [...round.refunds.values()].reduce((a, r) => a + r.paid, 0n);
    const penaltyTotal = s ? D(s.totals.penalty) : 0n;
    const penaltyWithdrawn = round.penaltyWithdrawals.reduce((a, w) => a + D(w.amount), 0n);
    const confirmedDeposits = round.deposits.filter((d) => d.finalized).reduce((a, d) => a + d.amount, 0n);
    const outstandingRefunds = refundDue > refundPaid ? refundDue - refundPaid : 0n;
    const quarantinedCash = round.deposits.filter((d) => d.quarantined && d.finalized).reduce((a, d) => a + d.amount, 0n);
    const outstandingTokens = allocated > claimed ? allocated - claimed : 0n;
    const reclaimedUnsold = round.tokenReclaims.reduce((a, r) => a + D(r.amount), 0n);

    const cashConservationHolds = round.cashHeld + refundPaid + incomeWithdrawn + penaltyWithdrawn === confirmedDeposits;

    const tokenSource = this.tokenFlows
      .filter((f) => f.roundId === round.id && f.type === 'SUPPLY_ESCROW')
      .reduce((a, f) => a + D(f.amount), 0n);
    const extraTokenDeposits = this.tokenFlows
      .filter((f) => f.roundId === round.id && f.type === 'TOKEN_DEPOSIT')
      .reduce((a, f) => a + D(f.amount), 0n);
    const tokenIdentityHolds = custody + claimed + reclaimedUnsold === tokenSource + extraTokenDeposits;

    const maxIncomeNow = (() => {
      const byIncome = incomeTotal - incomeWithdrawn;
      const byCash = round.cashHeld - outstandingRefunds - quarantinedCash;
      const max = byIncome < byCash ? byIncome : byCash;
      return max > 0n ? max : 0n;
    })();

    return json({
      roundId: round.id,
      chainId: round.chainId,
      paymentCurrency: round.paymentCurrency,
      saleToken: round.saleToken,
      phase: round.phase,
      finalized: round.finalized,
      frozenConfig: round.config,
      supply: {
        fixed: round.config.supply,
        allocated: allocated.toString(),
        unsold: s?.unsold ?? round.config.supply,
        reclaimedUnsold: reclaimedUnsold.toString(),
        claimed: claimed.toString(),
        outstandingClaimObligation: outstandingTokens.toString(),
        tokenCustody: custody.toString(),
        tokenFullySecured: custody >= outstandingTokens,
        tokenIdentityHolds,
      },
      funds: {
        confirmedDeposits: confirmedDeposits.toString(),
        cashHeld: round.cashHeld.toString(),
        salesIncome: incomeTotal.toString(),
        incomeWithdrawn: incomeWithdrawn.toString(),
        incomeRemaining: (incomeTotal - incomeWithdrawn).toString(),
        refundDue: refundDue.toString(),
        refundPaid: refundPaid.toString(),
        refundOutstanding: outstandingRefunds.toString(),
        refundFullyFunded: round.cashHeld >= outstandingRefunds + quarantinedCash,
        penaltyTotal: penaltyTotal.toString(),
        penaltyWithdrawn: penaltyWithdrawn.toString(),
        quarantinedCash: quarantinedCash.toString(),
        maxIncomeWithdrawableNow: maxIncomeNow.toString(),
        cashConservationHolds,
        settlementIdentityHolds: s?.identityHolds ?? null,
      },
      withdrawals: round.withdrawals,
      penaltyWithdrawals: round.penaltyWithdrawals,
      tokenReclaims: round.tokenReclaims,
      anomalies: round.anomalies,
      paused: [...round.paused],
      cashFlows: this.#flowsForRound(round.id, this.cashFlows),
      tokenFlows: this.#flowsForRound(round.id, this.tokenFlows),
    });
  }

  query(identifier, roundId = this.defaultRoundId) {
    if (this.rounds.has(identifier)) return this.getRound(identifier);
    const round = this.rounds.get(roundId ?? this.defaultRoundId);
    if (round?.commits.has(identifier)) return this.getCommit(identifier);
    if (round?.bidders.has(identifier)) {
      const b = round.bidders.get(identifier);
      return { bidder: json(b), beneficiary: this.getBeneficiaryPosition(b.beneficiary, round.id), payer: this.getPayerPosition(b.payer, round.id) };
    }
    if (round) {
      const asBeneficiary = this.getBeneficiaryPosition(identifier, round.id);
      if (D(asBeneficiary.totalAllocation) > 0n || asBeneficiary.commitIds.length) return asBeneficiary;
      return this.getPayerPosition(identifier, round.id);
    }
    throw new SaleError('IDENTIFIER_NOT_FOUND', identifier);
  }

  // ---------------------------------------------------------------------------
  // Internal helpers
  // ---------------------------------------------------------------------------

  #round(roundId) {
    const id = roundId ?? this.defaultRoundId;
    const round = this.rounds.get(id);
    if (!round) throw new SaleError('ROUND_NOT_FOUND', `round ${id} not found`, { roundId: id });
    return round;
  }

  #roundForCommit(commitId) {
    for (const round of this.rounds.values()) {
      if (round.commits.has(commitId)) return round;
    }
    throw new SaleError('COMMIT_NOT_FOUND', `commit ${commitId} not found`);
  }

  #allocationForBeneficiary(round, beneficiary) {
    const settlement = round.settlement ?? this.computeSettlement(round, { preview: true });
    return settlement.commitments
      .filter((c) => c.beneficiary === beneficiary)
      .reduce((sum, c) => sum + D(c.allocatedQuantity), 0n);
  }

  tokenBalance(token, account) {
    return this.tokenBalances.get(`${token}\u0000${account}`) ?? 0n;
  }

  #setTokenBalance(token, account, value) {
    this.tokenBalances.set(`${token}\u0000${account}`, value);
  }

  #creditToken(token, account, amount, type, extra = {}) {
    const n = D(amount);
    const key = `${token}\u0000${account}`;
    this.#setTokenBalance(token, account, this.tokenBalance(token, account) + n);
    this.tokenFlows.push({ sequence: ++this.flowSequence, type, token, to: account, amount: n.toString(), ...extra });
  }

  #transferToken(token, from, to, amount, type, extra = {}) {
    const n = D(amount);
    const before = this.tokenBalance(token, from);
    if (before < n) throw new SaleError('TOKEN_LEDGER_INSUFFICIENT', 'local token custody has insufficient balance', { token, from, before: before.toString(), amount: n.toString() });
    this.#setTokenBalance(token, from, before - n);
    this.#setTokenBalance(token, to, this.tokenBalance(token, to) + n);
    this.tokenFlows.push({ sequence: ++this.flowSequence, type, token, from, to, amount: n.toString(), ...extra });
  }

  #cashFlow(round, type, amount, from, to, extra = {}) {
    this.flowSequence += 1;
    round.sequence += 1;
    const { at, ...rest } = extra;
    const flow = {
      sequence: this.flowSequence,
      roundId: round.id,
      type,
      asset: round.paymentCurrency,
      amount: D(amount).toString(),
      from,
      to,
      at: at ?? this.nowIso(),
      ...rest,
    };
    this.cashFlows.push(flow);
    return flow;
  }

  #flowsForRound(roundId, flows) {
    return flows.filter((f) => f.roundId === roundId);
  }
}
