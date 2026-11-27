#!/usr/bin/env node
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { replaySession } from '../src/replay.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const args = process.argv.slice(2).filter((a) => a !== '--full');
const full = process.argv.includes('--full');
const requested = args.length ? args : ['fixtures/session.json', 'fixtures/alternative.json'];

const outputs = [];
for (const arg of requested) {
  const file = path.isAbsolute(arg) ? arg : path.resolve(root, arg);
  const data = JSON.parse(await readFile(file, 'utf8'));
  const { report } = replaySession(data);
  if (!full) {
    outputs.push({
      file: path.relative(root, file),
      eventResults: report.eventResults.map((e) => ({ id: e.id, type: e.type, code: e.code, ...(e.details ? { details: e.details } : {}) })),
      clearingPrice: report.round.settlement?.clearingPrice ?? null,
      allocatedSupply: report.round.settlement?.allocatedSupply ?? null,
      unsold: report.round.settlement?.unsold ?? null,
      commitments: report.commits.map((c) => ({
        id: c.id,
        beneficiary: c.beneficiary,
        payer: c.payer,
        eligible: c.validity.eligible,
        reasons: c.validity.reasons,
        allocated: c.settlement?.allocatedQuantity ?? '0',
        cost: c.settlement?.cost ?? '0',
        refundDue: c.settlement?.refundDue ?? '0',
        refundPaid: c.refund.paid,
      })),
      beneficiaries: report.beneficiaries.map((b) => ({
        id: b.beneficiary,
        quota: b.quota,
        unlocked: b.unlocked,
        claimed: b.claimed,
        claimable: b.claimable,
      })),
      funds: report.project.funds,
      supply: report.project.supply,
    });
  } else {
    outputs.push({ file: path.relative(root, file), ...report });
  }
}
console.log(JSON.stringify(outputs.length === 1 ? outputs[0] : outputs, null, 2));
