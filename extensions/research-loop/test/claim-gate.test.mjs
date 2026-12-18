import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {
  authorizePublication, charterFrom, gateClaim, newState, sha256, upsertClaim,
} from '../src/ledger.mjs';
import {
  createReceiptStore, recordClaimProvenance,
} from '../../../tests/fixtures/claim-receipts.mjs';

const SHARED_AUTHOR_MODEL = 'cliproxy/gpt-6.3-astra(high)[1m]';
const PURPOSE = 'Synthetic internal review';
const TARGET = 'Synthetic project report';

function setup(t) {
  const store = createReceiptStore(t, 'claim-gate-');
  const cwd = path.join(store.root, 'project');
  fs.mkdirSync(cwd, { recursive: true });
  const charter = charterFrom({ objective: 'obj', successCriteria: ['s'], nonGoals: [] }, null);
  const state = newState(charter);
  return { ...store, cwd, state, hash: sha256(charter) };
}

function addEvidence(f, rel = 'research/tasks/t1/table.md') {
  const file = path.join(f.cwd, rel);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, 'Synthetic evidence for claim gate\n');
  return rel;
}

function addClaim(f, overrides = {}) {
  return upsertClaim(f.state, {
    id: 'C1',
    status: 'supported',
    statement: 'radius ratio predicts the barrier',
    evidence: ['research/tasks/t1/table.md'],
    ...overrides,
  }, { cwd: f.cwd, hostReceiptsDir: f.receiptsDir });
}

function addProvenance(f, claim, overrides = {}) {
  return recordClaimProvenance(f.receipts, {
    cwd: f.cwd,
    charterHash: f.hash,
    claimId: claim.id,
    claimRevision: claim.revision,
    manifestDigest: claim.evidenceManifest.manifestDigest,
    ...overrides,
  });
}

function gate(f, claim, provenance, overrides = {}) {
  return gateClaim(f.state, {
    claimId: claim.id,
    ...provenance,
    unresolvedObligations: [],
    ...overrides,
  }, { cwd: f.cwd, hostReceiptsDir: f.receiptsDir });
}

function uiBinding(f, claim, purpose = PURPOSE, target = TARGET) {
  return {
    charterHash: f.hash,
    claimId: claim.id,
    claimRevision: claim.revision,
    manifestDigest: claim.evidenceManifest.manifestDigest,
    acceptanceVersion: claim.acceptance.acceptanceVersion,
    purpose,
    target,
  };
}

test('repeating an unchanged supported claim preserves its acceptance and publication evidence', (t) => {
  const f = setup(t);
  addEvidence(f);
  const claim = addClaim(f);
  const accepted = gate(f, claim, addProvenance(f, claim));
  assert.equal(accepted.verdict, 'accepted');

  const publication = authorizePublication(f.state, { claimId: claim.id, purpose: PURPOSE, target: TARGET }, {
    cwd: f.cwd,
    hostReceiptsDir: f.receiptsDir,
    uiConfirmed: true,
    uiConfirmedBinding: uiBinding(f, claim),
  });
  assert.equal(publication.authorized, true);

  const original = f.state.claims[0];
  const replay = upsertClaim(f.state, {
    id: original.id,
    statement: original.statement,
    status: original.status,
    evidence: [...original.evidence],
    limitations: [...original.limitations],
  }, { cwd: f.cwd, hostReceiptsDir: f.receiptsDir });
  assert.equal(replay, original);
  assert.equal(replay.acceptance.verdict, 'accepted');
  assert.equal(replay.publication.authorized, true);
  assert.equal(f.state.claims.length, 1);
});

test('a material change to a claim invalidates its previous acceptance and publication authorization', (t) => {
  const f = setup(t);
  addEvidence(f);
  const claim = addClaim(f);
  const accepted = gate(f, claim, addProvenance(f, claim));
  assert.equal(accepted.verdict, 'accepted');
  const publication = authorizePublication(f.state, { claimId: claim.id, purpose: PURPOSE, target: TARGET }, {
    cwd: f.cwd,
    hostReceiptsDir: f.receiptsDir,
    uiConfirmed: true,
    uiConfirmedBinding: uiBinding(f, claim),
  });
  assert.equal(publication.authorized, true);

  addEvidence(f, 'different.md');
  const changed = upsertClaim(f.state, {
    id: 'C1',
    statement: 'A materially different claim',
    status: 'supported',
    evidence: ['different.md'],
  }, { cwd: f.cwd, hostReceiptsDir: f.receiptsDir });
  assert.equal(changed.acceptance, undefined);
  assert.equal(changed.publication, undefined);
});

test('cross-family jury plus completed counterexample yields internal accepted', (t) => {
  const f = setup(t);
  addEvidence(f);
  const claim = addClaim(f);
  const result = gate(f, claim, addProvenance(f, claim));
  assert.equal(result.verdict, 'accepted');
  assert.equal(result.scope, 'internal');
  assert.equal(result.publicationAuthorized, false);
  assert.equal(f.state.claims[0].status, 'supported');
  assert.equal(f.state.claims[0].acceptance.verdict, 'accepted');
});

test('a jury sharing the author family is blocked', (t) => {
  const f = setup(t);
  addEvidence(f);
  const claim = addClaim(f);
  const provenance = addProvenance(f, claim, { authorModel: SHARED_AUTHOR_MODEL });
  assert.equal(provenance.authorReceiptId, `${claim.id}-r${claim.revision}-author`);
  const result = gate(f, claim, provenance);
  assert.equal(result.verdict, 'blocked');
  assert.match(result.diagnostics.join(' '), /shares author model family/);
});

test('a single-family jury is blocked even with two reviewers', (t) => {
  const f = setup(t);
  addEvidence(f);
  const claim = addClaim(f);
  const provenance = addProvenance(f, claim, {
    reviewerModels: ['cliproxy/gpt-6.3-astra(high)[1m]', 'cliproxy/gpt-6.2-sol(max)[1m]'],
  });
  const result = gate(f, claim, provenance);
  assert.equal(result.verdict, 'blocked');
  assert.match(result.diagnostics.join(' '), /at least two distinct model families/);
});

test('missing counterexample or unresolved obligations block acceptance', (t) => {
  const f = setup(t);
  addEvidence(f);
  const claim = addClaim(f);
  const provenance = addProvenance(f, claim);

  const noCounter = gateClaim(f.state, {
    claimId: claim.id,
    authorReceiptId: provenance.authorReceiptId,
    reviewReceiptIds: provenance.reviewReceiptIds,
    unresolvedObligations: [],
  }, { cwd: f.cwd, hostReceiptsDir: f.receiptsDir });
  assert.equal(noCounter.verdict, 'blocked');
  assert.match(noCounter.diagnostics.join(' '), /counterexample/);

  const obligations = gate(f, claim, provenance, { unresolvedObligations: ['prove boundedness'] });
  assert.equal(obligations.verdict, 'blocked');
  assert.match(obligations.diagnostics.join(' '), /proof obligations/);
});

test('a claim without evidence cannot be accepted', (t) => {
  const f = setup(t);
  assert.throws(() => addClaim(f, { evidence: [] }), /evidence must contain at least one project-relative path/);

  const claim = addClaim(f, {
    id: 'C-missing',
    statement: 'A claim whose declared evidence file is absent',
    evidence: ['research/tasks/t1/missing.md'],
  });
  const result = gate(f, claim, addProvenance(f, claim));
  assert.equal(result.verdict, 'blocked');
  assert.match(result.diagnostics.join(' '), /required evidence verification failed/);
});

test('publication requires internal acceptance and explicit user confirmation', (t) => {
  const f = setup(t);
  addEvidence(f);
  const claim = addClaim(f);

  const beforeAcceptance = authorizePublication(f.state, {
    claimId: claim.id, purpose: PURPOSE, target: TARGET, confirmedByUser: true,
  }, { cwd: f.cwd, hostReceiptsDir: f.receiptsDir, uiConfirmed: true });
  assert.equal(beforeAcceptance.authorized, false);
  assert.equal(beforeAcceptance.status, 'blocked');
  assert.match(beforeAcceptance.diagnostics.join(' '), /not internally accepted/);

  const accepted = gate(f, claim, addProvenance(f, claim));
  assert.equal(accepted.verdict, 'accepted');

  const pending = authorizePublication(f.state, {
    claimId: claim.id, purpose: PURPOSE, target: TARGET, confirmedByUser: true,
  }, { cwd: f.cwd, hostReceiptsDir: f.receiptsDir });
  assert.equal(pending.status, 'pending_user_confirmation');
  assert.equal(pending.authorized, false);
  assert.equal(pending.reason, 'trusted_user_confirmation_required');

  const confirmation = f.receipts.recordPublicationConfirmationReceipt({
    cwd: f.cwd,
    charterHash: f.hash,
    receiptId: 'confirmation-one',
    claimId: claim.id,
    claimRevision: claim.revision,
    manifestDigest: claim.evidenceManifest.manifestDigest,
    acceptanceVersion: accepted.acceptanceVersion,
    purpose: PURPOSE,
    target: TARGET,
    confirmedBy: 'synthetic host operator',
  });
  const publication = authorizePublication(f.state, {
    claimId: claim.id,
    purpose: PURPOSE,
    target: TARGET,
    authorizationReceiptId: confirmation.receiptId,
  }, { cwd: f.cwd, hostReceiptsDir: f.receiptsDir });
  assert.equal(publication.status, 'authorized');
  assert.equal(publication.authorized, true);
  assert.equal(publication.publication.scope, 'external');
});
