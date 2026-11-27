import { SaleSystem } from './sale-system.mjs';
import { json } from './errors.mjs';

/** Replay a synthetic session and collect the queries a participant/project needs. */
export function replaySession(data, options = {}) {
  const system = new SaleSystem(options);
  system.loadSession(data);
  const roundId = system.defaultRoundId;
  const round = system.getRound(roundId);

  const commitIds = [...system.rounds.get(roundId).commits.keys()];
  const beneficiaries = new Set();
  const payers = new Set();
  for (const commitId of commitIds) {
    const c = system.getCommit(commitId);
    beneficiaries.add(c.beneficiary);
    payers.add(c.payer);
  }

  const report = {
    session: {
      synthetic: data.synthetic ?? true,
      schemaVersion: data.schemaVersion ?? 1,
      eventCount: data.events?.length ?? 0,
    },
    eventResults: system.eventRecords.map((record) => ({
      id: record.envelope.id,
      sequence: record.envelope.sequence,
      type: record.envelope.type,
      observedAt: record.envelope.observedAt,
      ...record.result,
    })),
    round,
    commits: commitIds.map((id) => system.getCommit(id)),
    beneficiaries: [...beneficiaries].map((id) => system.getBeneficiaryPosition(id, roundId)),
    payers: [...payers].map((id) => system.getPayerPosition(id, roundId)),
    project: system.getProjectReport(roundId),
  };
  return { system, report: json(report) };
}
