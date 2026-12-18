#!/usr/bin/env node
/**
 * Bridge a completed Stage 3 workflow result into the research-loop state.
 *
 * Uses the exact same batch validation, artifact canonicalization, chain
 * hashing, and host-receipt verification functions as the Pi tool entry point.
 *
 * Usage:
 *   node record-review.mjs --input result.json --author-model cliproxy/... \
 *     [--run-id run-1] [--observed-model cliproxy/...] [--materials-digest sha256:...] \
 *     [--cwd /path/to/project] [--stage-dir review-stage] [--max-rounds 4] [--no-gate]
 */
import fs from 'node:fs';
import path from 'node:path';
import { importReviewRun } from '../src/reviewer.mjs';
import { rootDir } from '../src/ledger.mjs';

function args(argv) {
  const out = {};
  for (let i = 0; i < argv.length; i += 1) {
    if (!argv[i].startsWith('--')) continue;
    const key = argv[i].slice(2);
    const next = argv[i + 1];
    if (next && !next.startsWith('--')) { out[key] = next; i += 1; }
    else out[key] = true;
  }
  return out;
}

const opts = args(process.argv.slice(2));
if (!opts.input) {
  console.error('record-review: --input is required');
  process.exit(2);
}
const cwd = path.resolve(opts.cwd ?? process.cwd());
const stageDir = opts['stage-dir'] ?? 'review-stage';
const observedModel = typeof opts['observed-model'] === 'string' ? opts['observed-model'] : undefined;
const authorModel = typeof opts['author-model'] === 'string' ? opts['author-model'] : undefined;
const runId = typeof opts['run-id'] === 'string' ? opts['run-id'] : undefined;
const materialsDigest = typeof opts['materials-digest'] === 'string' ? opts['materials-digest'] : undefined;
const verifyMaterialsOnDisk = opts['verify-materials-on-disk'] === true;

if (!fs.existsSync(path.join(rootDir(cwd), 'state.json'))) {
  console.error(`record-review: no research charter at ${rootDir(cwd)}; call research_loop configure first`);
  process.exit(2);
}

let raw;
try {
  raw = JSON.parse(fs.readFileSync(opts.input, 'utf8'));
} catch (err) {
  console.error(`record-review: failed to parse input JSON: ${err.message}`);
  process.exit(2);
}

const result = importReviewRun(cwd, stageDir, raw, {
  runId,
  observedModel,
  authorModel,
  materialsDigest,
  expectedMaterialsDigest: materialsDigest,
  verifyMaterialsOnDisk,
  maxRounds: Number(opts['max-rounds'] ?? 4),
  noGate: opts['no-gate'] === true,
});

console.log(JSON.stringify(result, null, 2));

if (!result.writtenOk) {
  process.exit(1);
}
if (opts['no-gate'] === true) {
  process.exit(0);
}
if (result.accepted === true && result.gate?.verdict === 'accepted') {
  process.exit(0);
}
if (result.gate?.verdict === 'provisional') {
  // provisional is legitimate non-convergence, not formal acceptance.
  process.exit(3);
}
process.exit(1);
