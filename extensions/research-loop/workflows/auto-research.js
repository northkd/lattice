// End-to-end research workflow: Stage 1 -> direction -> Stage 2 -> Stage 3.
//
// One launch replaces the manual stage-by-stage calls. The caller supplies the
// memory-gated explorer count and the task directory; the workflow never reads
// /proc or guesses resources.
//
// Stage 3 checks real per-round execution success, immutable material binding,
// exact UTF-8 previous-memory and raw-response binding, and strict score/verdict
// parsing. Without a trusted host run-manager termination receipt, this workflow
// NEVER reports `converged` or `accepted` — it returns an explicit unverified
// candidate (`candidate_pending_host_verification` / `max_rounds_reached_pending_host_verification`)
// or `blocked`.
//
// Expected args:
//   topic              string  required
//   taskDir            string  required for experiments
//   runId              string  optional host-assigned run ID
//   maxExplorers       number  caller-computed admission, default 1
//   maxMilestones      number  default 2
//   maxRounds          number  default 4
//   stopAfter          'plan' | 'experiment' | 'review'  default 'review'
//   authorModel        string  optional, for reporting
//   reviewerModel      string  optional override (may be ignored for pinned agents)
//   materialBundle     object  optional immutable review material bundle
//   immutableMaterials array   optional immutable material entries
//   verifyMaterials    fn      optional async verifier to catch same-path swap after launch

const SHA256_RE = /^sha256:[a-f0-9]{64}$/;

// Pure synchronous ES UTF-8 + FIPS 180-4 SHA-256: pi-subagents workflow VM
// exposes only { runs, Promise, emit, console, args } (no TextEncoder, no
// crypto.subtle) and rejects nested async functions before launch.
function utf8Bytes(value) {
  if (value instanceof Uint8Array) return value;
  const str = String(value);
  const out = [];
  for (let i = 0; i < str.length; i += 1) {
    let cp = str.charCodeAt(i);
    if (cp < 0x80) {
      out.push(cp);
    } else if (cp < 0x800) {
      out.push(0xc0 | (cp >> 6), 0x80 | (cp & 0x3f));
    } else if (cp >= 0xd800 && cp <= 0xdbff) {
      const next = i + 1 < str.length ? str.charCodeAt(i + 1) : 0;
      if (next >= 0xdc00 && next <= 0xdfff) {
        cp = 0x10000 + (((cp - 0xd800) << 10) | (next - 0xdc00));
        i += 1;
        out.push(
          0xf0 | (cp >> 18),
          0x80 | ((cp >> 12) & 0x3f),
          0x80 | ((cp >> 6) & 0x3f),
          0x80 | (cp & 0x3f),
        );
      } else {
        out.push(0xef, 0xbf, 0xbd);
      }
    } else if (cp >= 0xdc00 && cp <= 0xdfff) {
      out.push(0xef, 0xbf, 0xbd);
    } else {
      out.push(0xe0 | (cp >> 12), 0x80 | ((cp >> 6) & 0x3f), 0x80 | (cp & 0x3f));
    }
  }
  return new Uint8Array(out);
}

const SHA256_K = [
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
  0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
  0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
  0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
  0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
  0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
  0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
  0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
];

function sha256Prefixed(value) {
  const bytes = utf8Bytes(value);
  const len = bytes.length;
  const paddedLen = ((len + 9 + 63) >> 6) << 6;
  const buf = new Uint8Array(paddedLen);
  buf.set(bytes);
  buf[len] = 0x80;
  const bitLen = len * 8;
  const bitHi = Math.floor(bitLen / 0x100000000);
  const bitLo = bitLen >>> 0;
  buf[paddedLen - 8] = (bitHi >>> 24) & 0xff;
  buf[paddedLen - 7] = (bitHi >>> 16) & 0xff;
  buf[paddedLen - 6] = (bitHi >>> 8) & 0xff;
  buf[paddedLen - 5] = bitHi & 0xff;
  buf[paddedLen - 4] = (bitLo >>> 24) & 0xff;
  buf[paddedLen - 3] = (bitLo >>> 16) & 0xff;
  buf[paddedLen - 2] = (bitLo >>> 8) & 0xff;
  buf[paddedLen - 1] = bitLo & 0xff;

  let h0 = 0x6a09e667;
  let h1 = 0xbb67ae85;
  let h2 = 0x3c6ef372;
  let h3 = 0xa54ff53a;
  let h4 = 0x510e527f;
  let h5 = 0x9b05688c;
  let h6 = 0x1f83d9ab;
  let h7 = 0x5be0cd19;
  const w = new Int32Array(64);

  for (let offset = 0; offset < paddedLen; offset += 64) {
    for (let i = 0; i < 16; i += 1) {
      const j = offset + i * 4;
      w[i] = ((buf[j] << 24) | (buf[j + 1] << 16) | (buf[j + 2] << 8) | buf[j + 3]) | 0;
    }
    for (let i = 16; i < 64; i += 1) {
      const s0 = ((w[i - 15] >>> 7) | (w[i - 15] << 25)) ^ ((w[i - 15] >>> 18) | (w[i - 15] << 14)) ^ (w[i - 15] >>> 3);
      const s1 = ((w[i - 2] >>> 17) | (w[i - 2] << 15)) ^ ((w[i - 2] >>> 19) | (w[i - 2] << 13)) ^ (w[i - 2] >>> 10);
      w[i] = (w[i - 16] + s0 + w[i - 7] + s1) | 0;
    }
    let a = h0;
    let b = h1;
    let c = h2;
    let d = h3;
    let e = h4;
    let f = h5;
    let g = h6;
    let h = h7;
    for (let i = 0; i < 64; i += 1) {
      const S1 = ((e >>> 6) | (e << 26)) ^ ((e >>> 11) | (e << 21)) ^ ((e >>> 25) | (e << 7));
      const ch = (e & f) ^ (~e & g);
      const temp1 = (h + S1 + ch + SHA256_K[i] + w[i]) | 0;
      const S0 = ((a >>> 2) | (a << 30)) ^ ((a >>> 13) | (a << 19)) ^ ((a >>> 22) | (a << 10));
      const maj = (a & b) ^ (a & c) ^ (b & c);
      const temp2 = (S0 + maj) | 0;
      h = g;
      g = f;
      f = e;
      e = (d + temp1) | 0;
      d = c;
      c = b;
      b = a;
      a = (temp1 + temp2) | 0;
    }
    h0 = (h0 + a) | 0;
    h1 = (h1 + b) | 0;
    h2 = (h2 + c) | 0;
    h3 = (h3 + d) | 0;
    h4 = (h4 + e) | 0;
    h5 = (h5 + f) | 0;
    h6 = (h6 + g) | 0;
    h7 = (h7 + h) | 0;
  }

  return 'sha256:' + [h0, h1, h2, h3, h4, h5, h6, h7]
    .map(word => (word >>> 0).toString(16).padStart(8, '0'))
    .join('');
}

function canonicalJson(value) {
  if (value === null) return 'null';
  const type = typeof value;
  if (type === 'boolean') return value ? 'true' : 'false';
  if (type === 'number') {
    if (!Number.isFinite(value)) throw new Error('non_finite_json_number');
    return Object.is(value, -0) ? '0' : JSON.stringify(value);
  }
  if (type === 'string') return JSON.stringify(value);
  if (Array.isArray(value)) return '[' + value.map(item => (item === undefined ? 'null' : canonicalJson(item))).join(',') + ']';
  const keys = Object.keys(value).sort();
  return '{' + keys.filter(k => value[k] !== undefined).map(k => JSON.stringify(k) + ':' + canonicalJson(value[k])).join(',') + '}';
}

function parseStrictJsonObject(source) {
  if (typeof source !== 'string') throw new Error('invalid_json_artifact');
  let i = 0;
  const len = source.length;
  const skipWs = () => {
    while (i < len) {
      const c = source.charCodeAt(i);
      if (c === 0x20 || c === 0x09 || c === 0x0a || c === 0x0d) i += 1;
      else break;
    }
  };
  const parseString = () => {
    if (source[i] !== '"') throw new Error('invalid_json_artifact');
    const start = i;
    i += 1;
    while (i < len) {
      const ch = source[i];
      if (ch === '"') { i += 1; return JSON.parse(source.slice(start, i)); }
      if (ch === '\\') { i += 2; if (i > len) throw new Error('invalid_json_artifact'); continue; }
      if (source.charCodeAt(i) < 0x20) throw new Error('invalid_json_artifact');
      i += 1;
    }
    throw new Error('invalid_json_artifact');
  };
  const parseNumber = () => {
    const start = i;
    if (source[i] === '-') i += 1;
    if (i >= len) throw new Error('invalid_json_artifact');
    if (source[i] === '0') i += 1;
    else if (source[i] >= '1' && source[i] <= '9') { while (i < len && source[i] >= '0' && source[i] <= '9') i += 1; }
    else throw new Error('invalid_json_artifact');
    if (source[i] === '.') {
      i += 1;
      if (i >= len || source[i] < '0' || source[i] > '9') throw new Error('invalid_json_artifact');
      while (i < len && source[i] >= '0' && source[i] <= '9') i += 1;
    }
    if (source[i] === 'e' || source[i] === 'E') {
      i += 1;
      if (source[i] === '+' || source[i] === '-') i += 1;
      if (i >= len || source[i] < '0' || source[i] > '9') throw new Error('invalid_json_artifact');
      while (i < len && source[i] >= '0' && source[i] <= '9') i += 1;
    }
    const num = Number(source.slice(start, i));
    if (!Number.isFinite(num)) throw new Error('non_finite_json_number');
    return num;
  };
  const parseValue = () => {
    skipWs();
    if (i >= len) throw new Error('invalid_json_artifact');
    const ch = source[i];
    if (ch === '{') return parseObject();
    if (ch === '[') return parseArray();
    if (ch === '"') return parseString();
    if (ch === '-' || (ch >= '0' && ch <= '9')) return parseNumber();
    if (source.startsWith('true', i)) { i += 4; return true; }
    if (source.startsWith('false', i)) { i += 5; return false; }
    if (source.startsWith('null', i)) { i += 4; return null; }
    throw new Error('invalid_json_artifact');
  };
  const parseArray = () => {
    i += 1;
    const arr = [];
    skipWs();
    if (source[i] === ']') { i += 1; return arr; }
    while (true) {
      arr.push(parseValue());
      skipWs();
      if (source[i] === ',') { i += 1; continue; }
      if (source[i] === ']') { i += 1; return arr; }
      throw new Error('invalid_json_artifact');
    }
  };
  const parseObject = () => {
    i += 1;
    const obj = Object.create(null);
    const seen = new Set();
    skipWs();
    if (source[i] === '}') { i += 1; return { ...obj }; }
    while (true) {
      skipWs();
      const key = parseString();
      if (seen.has(key)) throw new Error(`duplicate_json_key:${key}`);
      seen.add(key);
      skipWs();
      if (source[i] !== ':') throw new Error('invalid_json_artifact');
      i += 1;
      obj[key] = parseValue();
      skipWs();
      if (source[i] === ',') { i += 1; continue; }
      if (source[i] === '}') { i += 1; return { ...obj }; }
      throw new Error('invalid_json_artifact');
    }
  };
  const value = parseValue();
  skipWs();
  if (i !== len) throw new Error('invalid_json_artifact');
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('structured_review_must_be_json_object');
  return value;
}

function parseStrictScore(value, { allowString = false } = {}) {
  if (typeof value === 'number') {
    if (!Number.isFinite(value) || value < 0 || value > 10) return null;
    return Object.is(value, -0) ? 0 : value;
  }
  if (!allowString || typeof value !== 'string' || /[\r\n]/.test(value)) return null;
  const trimmed = value.trim();
  if (!trimmed) return null;
  const match = /^(10(?:\.0+)?|[0-9](?:\.\d+)?)(?:\s*\/\s*10)?$/.exec(trimmed);
  if (!match) return null;
  const num = Number(match[1]);
  return Number.isFinite(num) && num >= 0 && num <= 10 ? num : null;
}

function parseStrictVerdict(value) {
  if (typeof value !== 'string' || /[\r\n]/.test(value)) return null;
  const match = /^(ready|almost|not_ready)$/i.exec(value.trim());
  return match ? match[1].toLowerCase() : null;
}

function pickUniqueField(obj, primary, alias, errors, label) {
  const hasPrimary = Object.prototype.hasOwnProperty.call(obj, primary);
  const hasAlias = Object.prototype.hasOwnProperty.call(obj, alias);
  if (hasPrimary && hasAlias) {
    errors.push(`conflicting_duplicate_field:${label}`);
    return undefined;
  }
  return hasPrimary ? obj[primary] : hasAlias ? obj[alias] : undefined;
}

function extractUniqueSection(lines, title) {
  const headerRe = new RegExp(`^\\s*(?:#{1,6}\\s*)?${title}\\s*[:：]?\\s*(.*)$`, 'i');
  const anySectionRe = /^\s*(?:#{1,6}\s*)?(?:Score|Verdict|Remaining Weaknesses|Minimum Fixes|Memory Update)\s*(?:[:：]|$)/i;
  const hits = [];
  for (let idx = 0; idx < lines.length; idx += 1) {
    const m = headerRe.exec(lines[idx]);
    if (m) hits.push({ idx, inline: m[1].trim() });
  }
  if (hits.length === 0) return { text: '', duplicate: false };
  if (hits.length > 1) return { text: '', duplicate: true };
  const collected = [];
  if (hits[0].inline) collected.push(hits[0].inline);
  for (let idx = hits[0].idx + 1; idx < lines.length; idx += 1) {
    if (anySectionRe.test(lines[idx])) break;
    collected.push(lines[idx]);
  }
  return { text: collected.join('\n').trim(), duplicate: false };
}

function parseReviewPayload(review) {
  const hasStructured = review?.structuredOutput !== undefined && review?.structuredOutput !== null;
  if (hasStructured) {
    if (typeof review.structuredOutput !== 'object' || Array.isArray(review.structuredOutput)) {
      return { valid: false, parseErrors: ['structured_review_must_be_json_object'], responseFormat: 'application/json;canonical=rfc8785', rawResponse: '' };
    }
    let rawResponse;
    try { rawResponse = canonicalJson(review.structuredOutput); }
    catch (err) { return { valid: false, parseErrors: [err?.message ?? 'invalid_json_artifact'], responseFormat: 'application/json;canonical=rfc8785', rawResponse: '' }; }
    const errors = [];
    const rawScore = pickUniqueField(review.structuredOutput, 'score', 'Score', errors, 'score');
    const rawVerdict = pickUniqueField(review.structuredOutput, 'verdict', 'Verdict', errors, 'verdict');
    const rawWeaknesses = pickUniqueField(review.structuredOutput, 'weaknesses', 'remainingWeaknesses', errors, 'weaknesses');
    const rawFixes = pickUniqueField(review.structuredOutput, 'fixes', 'minimumFixes', errors, 'fixes');
    const rawMemory = pickUniqueField(review.structuredOutput, 'memory', 'memoryUpdate', errors, 'memory');
    const score = parseStrictScore(rawScore, { allowString: false });
    if (score === null) errors.push('invalid_or_missing_score');
    const verdict = parseStrictVerdict(rawVerdict);
    if (verdict === null) errors.push('invalid_or_missing_verdict');
    for (const [name, val] of [['weaknesses', rawWeaknesses], ['fixes', rawFixes], ['memory', rawMemory]]) {
      if (val !== undefined && typeof val !== 'string') errors.push(`invalid_field_type:${name}`);
    }
    const valid = errors.length === 0 && score !== null && verdict !== null;
    return {
      valid,
      parseErrors: errors,
      responseFormat: 'application/json;canonical=rfc8785',
      rawResponse,
      score: valid ? score : null,
      verdict: valid ? verdict : null,
      weaknesses: typeof rawWeaknesses === 'string' ? rawWeaknesses : '',
      fixes: typeof rawFixes === 'string' ? rawFixes : '',
      memory: typeof rawMemory === 'string' ? rawMemory : '',
    };
  }

  const rawText = typeof review?.output === 'string' ? review.output : '';
  if (!rawText.trim()) {
    return { valid: false, parseErrors: ['empty_review_output'], responseFormat: 'text/plain;charset=utf-8', rawResponse: rawText };
  }
  const trimmed = rawText.trim();
  const looksJson = trimmed.startsWith('{') || trimmed.startsWith('[') || ((trimmed.endsWith('}') || trimmed.endsWith(']')) && /"\s*:\s*/.test(trimmed));
  if (looksJson) {
    let parsedObj;
    try { parsedObj = parseStrictJsonObject(trimmed); }
    catch (err) {
      // NEVER silently downgrade malformed JSON into plain text!
      return { valid: false, parseErrors: [err?.message ?? 'invalid_json_artifact'], responseFormat: 'application/json;canonical=rfc8785', rawResponse: rawText };
    }
    return parseReviewPayload({ structuredOutput: parsedObj });
  }

  const lines = rawText.replace(/\r\n/g, '\n').split('\n');
  const scoreLines = [];
  const verdictLines = [];
  for (const line of lines) {
    const sm = /^\s*(?:#{1,6}\s*)?Score\s*[:：](.*)$/i.exec(line);
    if (sm) { scoreLines.push(sm[1]); continue; }
    if (/^\s*(?:#{1,6}\s*)?Score\s*$/i.test(line)) { scoreLines.push(''); continue; }
    const vm = /^\s*(?:#{1,6}\s*)?Verdict\s*[:：](.*)$/i.exec(line);
    if (vm) { verdictLines.push(vm[1]); continue; }
    if (/^\s*(?:#{1,6}\s*)?Verdict\s*$/i.test(line)) { verdictLines.push(''); }
  }
  const errors = [];
  let score = null;
  if (scoreLines.length === 0) errors.push('missing_score');
  else if (scoreLines.length > 1) errors.push('duplicate_score_field');
  else {
    score = parseStrictScore(scoreLines[0], { allowString: true });
    if (score === null) errors.push('invalid_score_format');
  }
  let verdict = null;
  if (verdictLines.length === 0) errors.push('missing_verdict');
  else if (verdictLines.length > 1) errors.push('duplicate_verdict_field');
  else {
    verdict = parseStrictVerdict(verdictLines[0]);
    if (verdict === null) errors.push('invalid_verdict_format');
  }
  const weakSec = extractUniqueSection(lines, 'Remaining Weaknesses');
  const fixSec = extractUniqueSection(lines, 'Minimum Fixes');
  const memSec = extractUniqueSection(lines, 'Memory Update');
  if (weakSec.duplicate) errors.push('duplicate_section:weaknesses');
  if (fixSec.duplicate) errors.push('duplicate_section:fixes');
  if (memSec.duplicate) errors.push('duplicate_section:memory');
  const valid = errors.length === 0 && score !== null && verdict !== null;
  return {
    valid,
    parseErrors: errors,
    responseFormat: 'text/plain;charset=utf-8',
    rawResponse: rawText,
    score: valid ? score : null,
    verdict: valid ? verdict : null,
    weaknesses: weakSec.text,
    fixes: fixSec.text,
    memory: memSec.text,
  };
}

function normalizeImmutableMaterials(rawMaterials) {
  if (!Array.isArray(rawMaterials) || rawMaterials.length === 0) return [];
  const out = [];
  for (const item of rawMaterials) {
    if (!item || typeof item !== 'object') return null;
    const p = typeof item.path === 'string' && item.path.trim() ? item.path.trim() : null;
    const h = typeof item.sha256 === 'string' && SHA256_RE.test(item.sha256) ? item.sha256 : null;
    const bytes = Number(item.bytes);
    if (!p || !h || !Number.isSafeInteger(bytes) || bytes < 0) return null;
    out.push({
      path: p,
      role: typeof item.role === 'string' && item.role.trim() ? item.role.trim() : 'artifact',
      sha256: h,
      bytes,
      ...(typeof item.snapshotPath === 'string' && item.snapshotPath ? { snapshotPath: item.snapshotPath } : {}),
      ...(typeof item.content === 'string' ? { content: item.content } : {}),
    });
  }
  out.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : a.role < b.role ? -1 : a.role > b.role ? 1 : 0));
  return out;
}

function finish(value) {
  if (typeof emit === 'function') {
    emit({ type: 'workflow-result', outcome: value.status, ...(typeof value.reason === 'string' ? { reason: value.reason.slice(0, 2048) } : {}) });
  }
  return value;
}

function reportStep(key, phase, agent, result) {
  if (!result || typeof result !== 'object' || typeof emit !== 'function') return;
  const structured = result.structuredOutput;
  const summary = typeof structured === 'object' && structured !== null ? JSON.stringify(structured) : String(result.output ?? result.error ?? '');
  const { observedModel: stepObservedModel } = extractObservedIdentity(result);
  const executionStatus = result.state === 'running' ? 'running' : result.stopped ? 'stopped' : result.detached ? 'paused' : result.ok === true ? 'completed' : 'failed';
  emit({
    type: 'step-result', key, phase, agent, executionStatus,
    ...(typeof result.runId === 'string' ? { childRunId: result.runId } : {}),
    ...(stepObservedModel ? { observedModel: stepObservedModel } : {}),
    ...(typeof structured?.status === 'string' ? { businessStatus: structured.status } : {}),
    ...(summary ? { summary: summary.slice(0, 2048) } : {}),
    evidence: [...(Array.isArray(structured?.evidence) ? structured.evidence : []), ...(Array.isArray(result.artifactPaths) ? result.artifactPaths : [])].filter(value => typeof value === 'string').slice(0, 20),
  });
}

function extractObservedIdentity(result) {
  // Read ONLY from host-observed assistant runtime telemetry (`executionObservation`
  // / `resolvedModel` populated by `run-child-session` `message_end`). Never fall back
  // to `row.model` (which carries the launch `candidate` from `subagent-runner.js`).
  const singleRow = Array.isArray(result?.results) && result.results.length === 1 ? result.results[0] : null;
  const obs = result?.executionObservation ?? singleRow?.executionObservation ?? null;
  const resolved = obs?.resolvedModel ?? result?.resolvedModel ?? singleRow?.resolvedModel ?? null;
  const rawProvider = typeof resolved?.provider === 'string' && resolved.provider.trim()
    ? resolved.provider.trim()
    : typeof obs?.observedProvider === 'string' && obs.observedProvider.trim()
      ? obs.observedProvider.trim()
      : typeof result?.observedProvider === 'string' && result.observedProvider.trim()
        ? result.observedProvider.trim()
        : null;
  const rawModel = typeof resolved?.model === 'string' && resolved.model.trim()
    ? resolved.model.trim()
    : typeof obs?.observedModel === 'string' && obs.observedModel.trim()
      ? obs.observedModel.trim()
      : typeof result?.observedModel === 'string' && result.observedModel.trim()
        ? result.observedModel.trim()
        : null;
  const observedModel = rawModel
    ? (rawProvider && !rawModel.includes('/') ? `${rawProvider}/${rawModel}` : rawModel)
    : null;
  const observedProvider = rawProvider ?? (observedModel && observedModel.includes('/') ? observedModel.split('/')[0] : null);
  return { observedProvider, observedModel };
}

// Older callers may explicitly supply a scoped quota adapter. Routine launches
// use the native workflow host directly and do not require one.
const researchBudget = args?.researchBudget;
if (researchBudget !== undefined && (researchBudget?.version !== 1 || typeof researchBudget.scopeId !== 'string' || typeof researchBudget.extension !== 'string' || !researchBudget.extension.endsWith('/extension.mjs'))) {
  return finish({ status: 'blocked', verified: false, converged: false, accepted: false, reason: 'research-budget-bridge-unavailable-open-new-session' });
}
// pi-subagents 0.79.2 requires runs.run / runs.all children to omit `async`
// so prepareWorkflowLaunchParams enables workflowAwaitAsync and waits for
// settled child results instead of returning an unfinished launch receipt.
const childInput = input => {
  const { async: _ignoredAsync, ...rest } = input;
  return { ...rest, ...(researchBudget ? { extensions: [...(rest.extensions ?? []), researchBudget.extension] } : {}) };
};
const workflowRuns = { run: (key, input) => runs.run(key, childInput(input)), all: inputs => runs.all(inputs.map(childInput)) };

const topic = String(args?.topic ?? '').trim();
if (!topic) return finish({ status: 'blocked', verified: false, converged: false, accepted: false, reason: 'topic is required' });
const taskDir = String(args?.taskDir ?? '').trim();
const runId = typeof args?.runId === 'string' && args.runId.trim() ? args.runId.trim() : null;
const MAX_EXPLORERS = Math.min(Math.max(Number(args?.maxExplorers ?? 1), 1), 8);
const MAX_MILESTONES = Math.min(Math.max(Number(args?.maxMilestones ?? 2), 1), 6);
const MAX_ROUNDS = Math.min(Math.max(Number(args?.maxRounds ?? 4), 1), 4);
const stopAfter = ['plan', 'experiment', 'review'].includes(args?.stopAfter) ? args.stopAfter : 'review';
const reviewerModel = typeof args?.reviewerModel === 'string' && args.reviewerModel.trim()
  ? args.reviewerModel.trim()
  : undefined;

const ANGLE_POOL = [
  'mechanism and physical constraint',
  'cross-domain analogy',
  'counterexample and boundary condition',
  'measurement and falsification path',
  'prior-art collision',
  'scale and regime transfer',
];

const CARD_SCHEMA = {
  type: 'object', additionalProperties: false, required: ['cards'],
  properties: {
    cards: {
      type: 'array', minItems: 1, maxItems: 5,
      items: {
        type: 'object', additionalProperties: false,
        required: ['hypothesisId', 'claim', 'angle', 'falsification', 'minimalTest', 'cost'],
        properties: {
          hypothesisId: { type: 'string' }, claim: { type: 'string' }, angle: { type: 'string' },
          whyNow: { type: 'string' }, falsification: { type: 'string' },
          minimalTest: { type: 'string' }, cost: { type: 'string' },
          evidence: { type: 'array', items: { type: 'string' } },
          uncertainties: { type: 'array', items: { type: 'string' } },
        },
      },
    },
  },
};

const PLAN_SCHEMA = {
  type: 'object', additionalProperties: false,
  required: ['chosen', 'reason', 'milestones', 'killCriteria'],
  properties: {
    chosen: { type: 'string' },
    reason: { type: 'string' },
    milestones: {
      type: 'array', minItems: 1, maxItems: 6,
      items: {
        type: 'object', additionalProperties: false,
        required: ['id', 'task', 'executor'],
        properties: {
          id: { type: 'string' }, task: { type: 'string' },
          executor: { type: 'string', enum: ['numerics', 'ssh'] },
        },
      },
    },
    killCriteria: { type: 'array', items: { type: 'string' } },
  },
};

const EXPERIMENT_SCHEMA = {
  type: 'object', additionalProperties: false, required: ['status', 'commands', 'evidence', 'notes'],
  properties: {
    status: { type: 'string', enum: ['completed', 'blocked', 'failed'] },
    commands: { type: 'array', items: { type: 'string' } },
    evidence: { type: 'array', items: { type: 'string' } },
    notes: { type: 'string' },
  },
};

const REVIEW_SCHEMA = {
  type: 'object', additionalProperties: false, required: ['score', 'verdict', 'weaknesses', 'fixes', 'memory'],
  properties: {
    score: { type: 'number', minimum: 0, maximum: 10 },
    verdict: { type: 'string', enum: ['ready', 'almost', 'not_ready'] },
    weaknesses: { type: 'string' }, fixes: { type: 'string' }, memory: { type: 'string' },
  },
};

// ── Stage 1: independent exploration ─────────────────────────────────────
const angles = ANGLE_POOL.slice(0, MAX_EXPLORERS);
const explorations = await workflowRuns.all(angles.map((angle, index) => ({
  key: `explorer-${index + 1}`,
  agent: 'research-explorer',
  phase: '1-idea', label: `独立探索 ${index + 1}`,
  context: 'fresh',
  outputSchema: CARD_SCHEMA,
  task: [
    `Broad direction: ${topic}`,
    `Your angle: ${angle}`,
    'Return 2-5 hypothesis cards. No ranking, no confidence scores, no comparison with other angles.',
  ].join('\n'),
})));

explorations.forEach((result, index) => reportStep(`explorer-${index + 1}`, '1-idea', 'research-explorer', result));
const cards = explorations.flatMap((r, i) => (r?.ok === true ? (r?.structuredOutput?.cards ?? []) : []).map((c) => ({ ...c, angle: c.angle || angles[i] })));
if (!cards.length) return finish({ status: 'blocked', verified: false, converged: false, accepted: false, reason: 'no hypothesis cards produced', explorations: explorations.map((r) => ({ ok: r?.ok, error: r?.error })) });

const screen = await workflowRuns.run('screen', {
  agent: 'research-critic', phase: '1-idea', label: '新颖性与可证伪性筛选',
  context: 'fresh',
  task: [
    `Direction: ${topic}`,
    'Screen these candidate cards. Treat them as unverified.',
    'Identify which are falsifiable, which lack evidence, and which are obviously incremental.',
    JSON.stringify(cards, null, 2),
  ].join('\n'),
});

reportStep('screen', '1-idea', 'research-critic', screen);

// ── Direction choice and milestone plan ──────────────────────────────────
const plan = await workflowRuns.run('plan', {
  agent: 'research-strategist', phase: '1-idea', label: '方向选择与里程碑规划',
  context: 'fresh',
  outputSchema: PLAN_SCHEMA,
  task: [
    `Direction: ${topic}`,
    'Choose one direction worth executing now and turn it into at most '
      + `${MAX_MILESTONES} minimal, decidable experiment milestones.`,
    'Each milestone must have a concrete task and an executor: numerics (local) or ssh (one scheduler node).',
    'Include kill criteria. Do not claim results.',
    'Cards:',
    JSON.stringify(cards, null, 2),
    'Critic screen:',
    String(screen?.output ?? '').slice(0, 12000),
  ].join('\n'),
});

reportStep('plan', '1-idea', 'research-strategist', plan);
const chosenPlan = plan?.ok === true ? (plan?.structuredOutput ?? null) : null;
if (!chosenPlan) return finish({ status: 'blocked', verified: false, converged: false, accepted: false, reason: 'strategist failed or produced no structured plan', cards, screen: screen?.output });
if (stopAfter === 'plan') return finish({ status: 'planned', cards, screen: screen?.output, plan: chosenPlan });

// ── Stage 2: sequential experiments ─────────────────────────────────────
const experiments = [];
let stage2Bundle = null;
for (const [index, milestone] of chosenPlan.milestones.slice(0, MAX_MILESTONES).entries()) {
  const run = await workflowRuns.run(`experiment-${index + 1}`, {
    agent: milestone.executor === 'ssh' ? 'research-ssh' : 'research-numerics',
    phase: '2-experiment', label: `实验 ${index + 1} · ${milestone.id}`,
    context: 'fresh',
    outputSchema: EXPERIMENT_SCHEMA,
    task: [
      `Milestone: ${milestone.id}`,
      `Task: ${milestone.task}`,
      taskDir ? `Write all outputs under: ${taskDir}` : 'Write outputs under the current task directory.',
      'Save raw stdout/stderr. Report evidence as project-relative paths. Do not overwrite raw data.',
      ...(Array.isArray(args?.stage2OutputPaths) ? [`New outputs approved for review (use only paths for this milestone): ${JSON.stringify(args.stage2OutputPaths)}`] : []),
      'Return completed only if the command ran and evidence was saved.',
    ].filter(Boolean).join('\n'),
  });
  if (run?.executionReceipt?.kind === 'stage2-materials') stage2Bundle = run.executionReceipt;
  else if (stopAfter === 'review' && args?.stage2OutputPaths) return finish({ status: 'blocked', accepted: false, reason: 'stage2_material_receipt_missing' });
  const runExecutionOk = run?.ok === true
    && run?.stopped !== true
    && run?.detached !== true
    && !['failed', 'error', 'stopped', 'aborted', 'blocked'].includes(run?.state);
  const structured = run?.structuredOutput ?? { status: 'failed', commands: [], evidence: [], notes: 'no structured result' };
  experiments.push({ id: milestone.id, executor: milestone.executor, ok: runExecutionOk, ...structured });
  reportStep(`experiment-${index + 1}`, '2-experiment', milestone.executor === 'ssh' ? 'research-ssh' : 'research-numerics', { ...run, structuredOutput: structured });
  if (!runExecutionOk || structured.status !== 'completed') {
    return finish({
      status: 'blocked',
      verified: false,
      converged: false,
      accepted: false,
      reason: `milestone ${milestone.id} ${!runExecutionOk ? 'execution_failed' : structured.status}`,
      cards,
      screen: screen?.output,
      plan: chosenPlan,
      experiments,
    });
  }
}
if (stopAfter === 'experiment') return finish({ status: 'experiments_completed', cards, screen: screen?.output, plan: chosenPlan, experiments });

// ── Stage 3: review loop with immutable input binding & memory chain ─────
const reviewBundle = stage2Bundle ?? args?.materialBundle;
const rawImmutable = reviewBundle?.materials ?? args?.immutableMaterials ?? null;
const immutableMaterials = rawImmutable ? normalizeImmutableMaterials(rawImmutable) : [];
if (immutableMaterials === null) {
  return finish({
    ...(runId ? { runId } : {}),
    status: 'blocked',
    verified: false,
    converged: false,
    accepted: false,
    hostTerminationVerified: false,
    hostTerminationRequired: true,
    reason: 'invalid_immutable_materials_bundle',
    cards,
    plan: chosenPlan,
    experiments,
  });
}

// Always freeze the Stage 2 structured experiment record bytes alongside any immutable files.
const frozenStage2Json = canonicalJson({ topic, chosenPlan, experiments });
const stage2SnapshotDigest = sha256Prefixed(frozenStage2Json);
const materialsDigest = immutableMaterials.length > 0
  ? sha256Prefixed(canonicalJson({
      schema: 'pi-research-loop.review-materials.v2',
      version: 2,
      files: immutableMaterials.map(m => ({ path: m.path, role: m.role, sha256: m.sha256, bytes: m.bytes })),
    }))
  : (typeof args?.materialsDigest === 'string' && SHA256_RE.test(args.materialsDigest) ? args.materialsDigest : stage2SnapshotDigest);

if (reviewBundle && (stage2Bundle || SHA256_RE.test(reviewBundle.materialsDigest))
  && (!immutableMaterials.length || reviewBundle.materialsDigest !== materialsDigest)) {
  return finish({
    ...(runId ? { runId } : {}),
    status: 'blocked',
    verified: false,
    converged: false,
    accepted: false,
    hostTerminationVerified: false,
    hostTerminationRequired: true,
    reason: 'materials_digest_mismatch_at_launch',
    cards,
    plan: chosenPlan,
    experiments,
  });
}

for (const m of immutableMaterials) {
  if (typeof m.content === 'string') {
    const contentDigest = sha256Prefixed(m.content);
    const contentBytes = utf8Bytes(m.content).length;
    if (contentDigest !== m.sha256 || contentBytes !== m.bytes) {
      return finish({
        ...(runId ? { runId } : {}),
        status: 'blocked',
        verified: false,
        converged: false,
        accepted: false,
        hostTerminationVerified: false,
        hostTerminationRequired: true,
        reason: `immutable_material_content_mismatch:${m.path}`,
        cards,
        plan: chosenPlan,
        experiments,
      });
    }
  }
}

const immutableInputsBound = immutableMaterials.length > 0;
const rounds = [];
const seenRawDigests = new Set();
let memory = '';
let lastProducedMemoryDigest = null;

for (let round = 1; round <= MAX_ROUNDS; round += 1) {
  if (typeof args?.verifyMaterials === 'function') {
    const matCheck = await args.verifyMaterials(immutableMaterials, materialsDigest, round);
    if (!matCheck || matCheck.ok !== true) {
      return finish({
        ...(runId ? { runId } : {}),
        status: 'blocked',
        verified: false,
        converged: false,
        accepted: false,
        hostTerminationVerified: false,
        hostTerminationRequired: true,
        reason: matCheck?.reason ?? 'material_mutated_after_launch',
        mutatedPaths: Array.isArray(matCheck?.mutatedPaths) ? matCheck.mutatedPaths : [],
        materialsDigest,
        cards,
        plan: chosenPlan,
        experiments,
        rounds,
      });
    }
  }

  const previousMemoryRaw = round === 1 ? null : memory;
  const previousMemoryDigest = round === 1 ? null : sha256Prefixed(previousMemoryRaw);
  if (round > 1 && previousMemoryDigest !== lastProducedMemoryDigest) {
    return finish({
      ...(runId ? { runId } : {}),
      status: 'blocked',
      verified: false,
      converged: false,
      accepted: false,
      hostTerminationVerified: false,
      hostTerminationRequired: true,
      reason: `round ${round}: previous memory digest drifted from round ${round - 1} produced memory`,
      materialsDigest,
      cards,
      plan: chosenPlan,
      experiments,
      rounds,
    });
  }

  const promptParts = [
    'You are an independent scientific reviewer. This is one round of a multi-round loop.',
    `Direction: ${topic}`,
    `Chosen plan: ${chosenPlan.chosen}`,
    `Frozen Stage 2 snapshot (${stage2SnapshotDigest}): ${frozenStage2Json}`,
  ];
  if (immutableMaterials.length > 0) {
    promptParts.push(`Immutable versioned materials (${materialsDigest}):`);
    for (const m of immutableMaterials) {
      promptParts.push(`- path=${m.path} role=${m.role} bytes=${m.bytes} sha256=${m.sha256}${m.snapshotPath ? ` immutableSnapshot=${m.snapshotPath}` : ''}`);
      if (typeof m.content === 'string') {
        promptParts.push(`<<<IMMUTABLE_MATERIAL:${m.path}@${m.sha256}>>>`);
        promptParts.push(m.content);
        promptParts.push(`<<<END_IMMUTABLE_MATERIAL:${m.path}>>>`);
      }
    }
  }
  promptParts.push(round === 1 ? 'Round 1: establish the baseline.' : `Previous reviewer memory:\n${previousMemoryRaw}`);
  promptParts.push('Judge whether the evidence supports the claim. Be strict about scope, controls and reproducibility.');

  const deliveredPrompt = promptParts.join('\n');
  const inputDigest = sha256Prefixed(deliveredPrompt);

  const review = await workflowRuns.run(`review-${round}`, {
    agent: 'research-critic', phase: '3-review', label: `对抗评审 · 第 ${round} 轮`,
    context: 'fresh',
    ...(reviewerModel ? { model: reviewerModel } : {}),
    outputSchema: REVIEW_SCHEMA,
    task: deliveredPrompt,
  });
  reportStep(`review-${round}`, '3-review', 'research-critic', review);

  const executionOk = review?.ok === true
    && review?.stopped !== true
    && review?.detached !== true
    && !['failed', 'error', 'stopped', 'aborted', 'blocked'].includes(review?.state);
  const parsed = parseReviewPayload(review);
  const rawResponseDigest = parsed.rawResponse ? sha256Prefixed(parsed.rawResponse) : null;
  const { observedProvider, observedModel } = extractObservedIdentity(review);

  const hostBindingErrors = [];
  if (review?.inputDeliveryReceipt) {
    const hd = review.inputDeliveryReceipt;
    if (hd.materialsDigest !== materialsDigest) hostBindingErrors.push('host_delivery_materials_digest_mismatch');
    if (hd.inputDigest && hd.inputDigest !== inputDigest) hostBindingErrors.push('host_delivery_input_digest_mismatch');
    if (round === 1 && hd.previousMemoryDigest !== null) hostBindingErrors.push('round_1_host_delivery_memory_must_be_empty');
    if (round > 1 && hd.previousMemoryDigest !== previousMemoryDigest) hostBindingErrors.push('host_delivery_previous_memory_mismatch');
  }
  if (review?.roundReceipt) {
    const hr = review.roundReceipt;
    if (hr.ok !== true) hostBindingErrors.push('host_round_receipt_ok_false');
    if (rawResponseDigest && hr.rawResponseDigest && hr.rawResponseDigest !== rawResponseDigest) hostBindingErrors.push('host_round_raw_response_digest_mismatch');
    if (hr.materialsDigest && hr.materialsDigest !== materialsDigest) hostBindingErrors.push('host_round_materials_digest_mismatch');
  }

  const duplicateResponse = Boolean(rawResponseDigest && seenRawDigests.has(rawResponseDigest));
  if (rawResponseDigest) seenRawDigests.add(rawResponseDigest);

  // Use the canonical REVIEWER_MEMORY markdown format shared with stage3-review.js,
  // review-attestation-bridge.mjs, and reviewer.mjs so previousMemoryDigest stays consistent.
  const nextMemory = parsed.valid ? [
    '# REVIEWER MEMORY',
    `Round: ${round}`,
    `Reviewer model: ${observedModel ?? 'UNOBSERVED'}`,
    `Score: ${parsed.score}`,
    `Verdict: ${parsed.verdict}`,
    '',
    '## Remaining Weaknesses',
    parsed.weaknesses || '(none reported)',
    '',
    '## Minimum Fixes',
    parsed.fixes || '(none reported)',
    '',
    '## Memory Update',
    parsed.memory || '(none reported)',
    '',
  ].join('\n') : null;
  const producedMemoryDigest = nextMemory !== null ? sha256Prefixed(nextMemory) : null;

  const entry = {
    ...(runId ? { runId } : {}),
    round,
    childRunId: typeof review?.runId === 'string' ? review.runId : null,
    ok: executionOk,
    requestedModel: reviewerModel ?? null,
    observedProvider,
    observedModel,
    materialsDigest,
    immutableInputsBound,
    inputDigest,
    previousMemoryDigest,
    producedMemoryDigest,
    score: parsed.score ?? null,
    verdict: parsed.verdict ?? null,
    weaknesses: parsed.weaknesses ?? '',
    fixes: parsed.fixes ?? '',
    memory: parsed.memory ?? '',
    parseErrors: parsed.parseErrors ?? [],
    hostBindingErrors,
    responseFormat: parsed.responseFormat,
    responseFormatVersion: '1',
    rawResponse: parsed.rawResponse,
    rawResponseDigest,
    output: parsed.rawResponse,
  };
  rounds.push(entry);

  if (!executionOk || !parsed.valid || duplicateResponse || hostBindingErrors.length > 0) {
    const reasons = [];
    if (!executionOk) reasons.push(`round ${round} execution did not complete cleanly (ok=${String(review?.ok)})`);
    if (!parsed.valid) reasons.push(`round ${round} invalid review format (${(parsed.parseErrors ?? []).join(', ')})`);
    if (duplicateResponse) reasons.push(`round ${round} duplicate response content`);
    if (hostBindingErrors.length) reasons.push(...hostBindingErrors);
    return finish({
      ...(runId ? { runId } : {}),
      status: 'blocked',
      verified: false,
      converged: false,
      accepted: false,
      hostTerminationVerified: false,
      hostTerminationRequired: true,
      reason: reasons.join('; '),
      materialsDigest,
      cards,
      plan: chosenPlan,
      experiments,
      rounds,
    });
  }

  memory = nextMemory;
  lastProducedMemoryDigest = producedMemoryDigest;

  if (entry.score >= 6 && (entry.verdict === 'ready' || entry.verdict === 'almost')) {
    const verificationGaps = ['host_termination_receipt_required'];
    if (!immutableInputsBound) verificationGaps.push('immutable_input_bundle_missing');
    if (rounds.some(r => !r.observedModel)) verificationGaps.push('host_observed_model_missing');
    if (!runId) verificationGaps.push('host_run_id_missing');
    return finish({
      ...(runId ? { runId } : {}),
      // Never report converged/accepted without trusted host termination & review-gate verification.
      status: 'candidate_pending_host_verification',
      candidateOutcome: 'convergence_candidate',
      verified: false,
      converged: false,
      accepted: false,
      hostTerminationVerified: false,
      hostTerminationRequired: true,
      immutableInputsBound,
      materialsDigest,
      verificationGaps,
      cards,
      screen: screen?.output,
      plan: chosenPlan,
      experiments,
      rounds,
      finalMemory: memory,
      finalMemoryDigest: lastProducedMemoryDigest,
      note: 'Unverified convergence candidate only. Requires signed host delivery, round, and termination receipts plus review-gate evaluation before acceptance.',
    });
  }
}

const provisionalGaps = ['host_termination_receipt_required'];
if (!immutableInputsBound) provisionalGaps.push('immutable_input_bundle_missing');
if (rounds.some(r => !r.observedModel)) provisionalGaps.push('host_observed_model_missing');
if (!runId) provisionalGaps.push('host_run_id_missing');

return finish({
  ...(runId ? { runId } : {}),
  status: 'max_rounds_reached_pending_host_verification',
  candidateOutcome: 'provisional_candidate',
  verified: false,
  converged: false,
  accepted: false,
  hostTerminationVerified: false,
  hostTerminationRequired: true,
  immutableInputsBound,
  materialsDigest,
  verificationGaps: provisionalGaps,
  cards,
  screen: screen?.output,
  plan: chosenPlan,
  experiments,
  rounds,
  finalMemory: memory,
  finalMemoryDigest: lastProducedMemoryDigest,
});
