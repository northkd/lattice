import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {
  buildRoundPrompt, computeReviewMaterialsDigest, gateReview, parseReview, readMemory, recordRound,
} from '../src/reviewer.mjs';
import { charterHash, configureResearch } from '../src/adoption.mjs';
import { createReceiptStore } from '../../../tests/fixtures/claim-receipts.mjs';

const AUTHOR_MODEL = 'cliproxy/cc-claude-opus-5-5[1m]';
const REVIEWER_MODEL = 'cliproxy/gpt-6.2-sol(max)[1m]';
const REVIEWER_PROVIDER = 'cliproxy';
const MATERIALS_DIGEST = computeReviewMaterialsDigest([]);

function setup(t) {
  const store = createReceiptStore(t, 'reviewer-');
  const cwd = path.join(store.root, 'project');
  fs.mkdirSync(cwd, { recursive: true });
  configureResearch(cwd, { objective: 'Synthetic review verification', successCriteria: ['Reviewer loop converges on evidence'] });
  return { cwd, receiptsDir: store.receiptsDir, receipts: store.receipts, hash: charterHash(cwd) };
}

const response = (score, verdict, extra = '') => `
Score: ${score}
Verdict: ${verdict}

Remaining Weaknesses
- the ablation is missing

Minimum Fixes
- add the ablation

Memory Update
Round ${score}: ablation still missing.
${extra}`;

// Drive one complete host-attested review run: author binding first, then the
// signed delivery/round receipts per round, then the run-manager termination.
function attestedRun(f, { runId, maxRounds, rounds, authorModel = AUTHOR_MODEL, terminalState, terminationReason }) {
  f.receipts.recordReviewAuthors({
    cwd: f.cwd,
    charterHash: f.hash,
    runId,
    materialsDigest: MATERIALS_DIGEST,
    authors: [{ childRunId: `author-${runId}`, observedProvider: 'cliproxy', observedModel: authorModel }],
  });
  let previousMemoryRaw = null;
  const roundReceipts = [];
  for (let index = 0; index < rounds.length; index += 1) {
    const round = index + 1;
    const spec = rounds[index];
    const childRunId = spec.childRunId ?? `child-${runId}-${round}`;
    const observedProvider = Object.hasOwn(spec, 'observedProvider') ? spec.observedProvider : REVIEWER_PROVIDER;
    const observedModel = Object.hasOwn(spec, 'observedModel') ? spec.observedModel : REVIEWER_MODEL;
    f.receipts.recordReviewInputDelivery({
      cwd: f.cwd,
      charterHash: f.hash,
      runId,
      round,
      childRunId,
      materialsDigest: MATERIALS_DIGEST,
      inputDeliveryMode: 'immutable_bundle',
      materials: [],
      ...(previousMemoryRaw === null ? {} : { previousMemoryRaw }),
    });
    const recorded = recordRound(f.cwd, 'review-stage', {
      runId,
      round,
      childRunId,
      observedProvider,
      observedModel,
      materialsDigest: MATERIALS_DIGEST,
      response: spec.response,
    }, { hostReceiptsDir: f.receiptsDir });
    previousMemoryRaw = recorded.memory;
    const receipt = f.receipts.recordReviewRoundReceipt({
      cwd: f.cwd,
      charterHash: f.hash,
      runId,
      round,
      childRunId,
      ok: true,
      observedProvider,
      observedModel,
      materialsDigest: MATERIALS_DIGEST,
      responseFormat: 'text/plain;charset=utf-8',
      rawResponse: spec.response,
      producedMemoryRaw: recorded.memory,
    });
    roundReceipts.push({
      round,
      childRunId,
      receiptDigest: receipt.receiptDigest,
      rawResponseDigest: receipt.rawResponseDigest,
    });
  }
  const termination = f.receipts.recordReviewRunTermination({
    cwd: f.cwd,
    charterHash: f.hash,
    runId,
    stageDir: 'review-stage',
    maxRounds,
    completedRounds: rounds.length,
    roundReceiptDigests: roundReceipts,
    terminalState,
    terminationReason,
  });
  return { termination, roundReceipts };
}

test('round 1 does not require memory; later rounds do', (t) => {
  const first = buildRoundPrompt({ round: 1, task: 'review the plan' });
  assert.match(first, /There is no prior reviewer memory/);
  assert.throws(() => buildRoundPrompt({ round: 2, task: 'review the plan' }), /requires the previous/);

  const second = buildRoundPrompt({
    round: 2, task: 'review the plan', previousMemory: '# REVIEWER MEMORY\nRound 1...',
    changedFiles: ['paper/plan.tex'],
  });
  assert.match(second, /paper\/plan\.tex/);
  assert.match(second, /Previous reviewer memory/);
});

test('a response without a valid score or verdict is rejected', (t) => {
  const { cwd } = setup(t);
  assert.throws(() => recordRound(cwd, 'review-stage', {
    round: 1, observedModel: 'cliproxy/gpt-6.1-sol(max)[1m]', response: 'Looks fine to me.',
  }), /invalid review response \(missing_score, missing_verdict\)/);
});

test('rounds write a continuous memory artifact and distinct traces', (t) => {
  const { cwd } = setup(t);
  const one = recordRound(cwd, 'review-stage', {
    round: 1, observedModel: 'cliproxy/gpt-6.1-sol(max)[1m]', response: response(4, 'not_ready'),
  });
  const memoryAfterOne = readMemory(cwd, 'review-stage');
  assert.match(memoryAfterOne, /Score: 4/);

  const two = recordRound(cwd, 'review-stage', {
    round: 2, observedModel: 'cliproxy/gpt-6.1-sol(max)[1m]', response: response(7, 'ready'),
    changedFiles: ['analysis/ablation.csv'], previousDigest: one.digest,
  });
  assert.notEqual(one.digest, two.digest);
  const memoryAfterTwo = readMemory(cwd, 'review-stage');
  assert.match(memoryAfterTwo, /Round: 2/);
  assert.match(memoryAfterTwo, /Score: 7/);
});

test('gate blocks when the reviewer model was not observed', (t) => {
  const f = setup(t);
  const runId = 'review-run-missing-model';
  attestedRun(f, {
    runId,
    maxRounds: 1,
    rounds: [{ response: response(8, 'ready'), observedProvider: null, observedModel: null }],
    terminalState: 'converged',
    terminationReason: 'reviewer converged',
  });
  const result = gateReview({ authorModel: AUTHOR_MODEL, hostReceiptsDir: f.receiptsDir, maxRounds: 1 })({ cwd: f.cwd, stageDir: 'review-stage', runId });
  assert.equal(result.verdict, 'blocked');
  assert.match(result.diagnostics.join(' '), /host receipt missing observedModel/);
});

test('gate blocks when reviewer and author share a model family', (t) => {
  const f = setup(t);
  const runId = 'review-run-shared-family';
  const sharedAuthor = 'cliproxy/gpt-6.3-astra(high)[1m]';
  attestedRun(f, {
    runId,
    maxRounds: 1,
    authorModel: sharedAuthor,
    rounds: [{ response: response(8, 'ready'), observedModel: 'cliproxy/gpt-6.2-sol(max)[1m]' }],
    terminalState: 'converged',
    terminationReason: 'reviewer converged',
  });
  const result = gateReview({ authorModel: sharedAuthor, hostReceiptsDir: f.receiptsDir, maxRounds: 1 })({ cwd: f.cwd, stageDir: 'review-stage', runId });
  assert.equal(result.verdict, 'blocked');
  assert.match(result.diagnostics.join(' '), /reviewer model family \(openai\) matches author family \(openai\)/);
});

test('an unbroken loop that converges is accepted; an unconverged one is provisional', (t) => {
  const f = setup(t);
  const provisionalRunId = 'review-run-provisional';
  attestedRun(f, {
    runId: provisionalRunId,
    maxRounds: 1,
    rounds: [{ response: response(4, 'not_ready') }],
    terminalState: 'max_rounds_reached',
    terminationReason: 'reviewer did not converge within max rounds',
  });
  const notYet = gateReview({ authorModel: AUTHOR_MODEL, hostReceiptsDir: f.receiptsDir, maxRounds: 1 })({ cwd: f.cwd, stageDir: 'review-stage', runId: provisionalRunId });
  assert.equal(notYet.verdict, 'provisional');
  assert.equal(notYet.accepted, false);
  assert.equal(notYet.rounds, 1);

  const convergedRunId = 'review-run-converged';
  attestedRun(f, {
    runId: convergedRunId,
    maxRounds: 2,
    rounds: [{ response: response(4, 'not_ready') }, { response: response(7, 'ready') }],
    terminalState: 'converged',
    terminationReason: 'final round met the convergence threshold',
  });
  const converged = gateReview({ authorModel: AUTHOR_MODEL, hostReceiptsDir: f.receiptsDir, maxRounds: 2 })({ cwd: f.cwd, stageDir: 'review-stage', runId: convergedRunId });
  assert.equal(converged.verdict, 'accepted');
  assert.equal(converged.accepted, true);
  assert.equal(converged.rounds, 2);
});

test('parseReview extracts sections and ignores unrelated prose', () => {
  const parsed = parseReview(`${response(6, 'almost')}\nSome trailing note.`);
  assert.equal(parsed.score, 6);
  assert.equal(parsed.verdict, 'almost');
  assert.match(parsed.weaknesses, /ablation/);
  assert.match(parsed.memory, /ablation still missing/);
  assert.equal(parsed.valid, true);
});
