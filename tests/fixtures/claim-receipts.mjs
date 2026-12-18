import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createResearchReceiptService } from '../../extensions/research-host/services/research-receipt-service.mjs';

export const DEFAULT_AUTHOR_MODEL = 'cliproxy/cc-claude-opus-5-5[1m]';
export const DEFAULT_REVIEWER_MODELS = [
  'cliproxy/gpt-6.2-sol(max)[1m]',
  'cliproxy/sqface-gemini-4-hydrogen[1m]',
];

// Create an isolated signed host-receipt store under the temp root and point
// the host-receipt readers/writers at it for the duration of the test.
export function createReceiptStore(t, prefix = 'claim-receipts-') {
  const root = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), prefix));
  const hostDir = path.join(root, 'host');
  const receiptsDir = path.join(hostDir, 'research-receipts');
  const previous = {
    host: process.env.PI_RESEARCH_HOST_DIR,
    receipts: process.env.PI_RESEARCH_RECEIPTS_DIR,
  };
  process.env.PI_RESEARCH_HOST_DIR = hostDir;
  process.env.PI_RESEARCH_RECEIPTS_DIR = receiptsDir;
  t.after(() => {
    if (previous.host === undefined) delete process.env.PI_RESEARCH_HOST_DIR;
    else process.env.PI_RESEARCH_HOST_DIR = previous.host;
    if (previous.receipts === undefined) delete process.env.PI_RESEARCH_RECEIPTS_DIR;
    else process.env.PI_RESEARCH_RECEIPTS_DIR = previous.receipts;
    fs.rmSync(root, { recursive: true, force: true });
  });
  const receipts = createResearchReceiptService({ directory: receiptsDir });
  return { root, hostDir, receiptsDir, receipts };
}

// Record one complete provenance set (author, two reviewers, counterexample)
// bound to the exact claim revision and evidence manifest digest.
export function recordClaimProvenance(receipts, {
  cwd,
  charterHash,
  claimId,
  claimRevision,
  manifestDigest,
  authorModel = DEFAULT_AUTHOR_MODEL,
  reviewerModels = DEFAULT_REVIEWER_MODELS,
  counterexampleScope = 'declared claim scope',
  prefix,
}) {
  const stem = prefix ?? `${claimId}-r${claimRevision}`;
  const author = receipts.recordExecutionReceipt({
    cwd,
    charterHash,
    receiptId: `${stem}-author`,
    kind: 'author',
    claimId,
    claimRevision,
    manifestDigest,
    executionStatus: 'completed',
    observedProvider: 'cliproxy',
    observedModel: authorModel,
  });
  const reviewReceiptIds = reviewerModels.map((model, index) => {
    const receipt = receipts.recordExecutionReceipt({
      cwd,
      charterHash,
      receiptId: `${stem}-review-${index + 1}`,
      kind: 'review',
      claimId,
      claimRevision,
      manifestDigest,
      executionStatus: 'completed',
      observedProvider: 'cliproxy',
      observedModel: model,
      reviewerId: `${stem}-reviewer-${index + 1}`,
      verdict: 'support',
      substantiveObjections: [],
      unresolvedObligations: [],
    });
    return receipt.receiptId;
  });
  const counterexample = receipts.recordExecutionReceipt({
    cwd,
    charterHash,
    receiptId: `${stem}-counterexample`,
    kind: 'counterexample',
    claimId,
    claimRevision,
    manifestDigest,
    executionStatus: 'completed',
    observedProvider: 'cliproxy',
    observedModel: authorModel,
    scope: counterexampleScope,
    scientificOutcome: 'no_counterexample_found',
    counterexamples: [],
  });
  return {
    authorReceiptId: author.receiptId,
    reviewReceiptIds,
    counterexampleReceiptId: counterexample.receiptId,
  };
}
