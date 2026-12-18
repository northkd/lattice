/**
 * Controlled model identity normalization and family mapping.
 *
 * Family independence is computed ONLY from observed provider/model identities
 * mapped through an explicit, controlled table. Arbitrary strings, missing
 * values, requested-only models, and test-marked receipts fail closed.
 */
import fs from 'node:fs';

const FAMILY_RULES = Object.freeze([
  { family: 'openai', pattern: /^(?:gpt|o1|o3|o4|chatgpt|codex)(?:[-._0-9]|$)/i },
  { family: 'anthropic', pattern: /^claude(?:[-._0-9]|$)/i },
  { family: 'google', pattern: /^gemini(?:[-._0-9]|$)/i },
  { family: 'zhipu', pattern: /^(?:glm|chatglm)(?:[-._0-9]|$)/i },
  { family: 'deepseek', pattern: /^deepseek(?:[-._0-9]|$)/i },
  { family: 'qwen', pattern: /^qwen(?:[-._0-9]|$)/i },
  { family: 'tencent', pattern: /^(?:hy|hunyuan)(?:[-._0-9]|$)/i },
  { family: 'hungerg', pattern: /^hungerg(?:[-._0-9]|$)/i },
  { family: 'meta', pattern: /^llama(?:[-._0-9]|$)/i },
  { family: 'mistral', pattern: /^(?:mistral|mixtral)(?:[-._0-9]|$)/i },
  { family: 'xai', pattern: /^grok(?:[-._0-9]|$)/i },
  { family: 'moonshot', pattern: /^(?:kimi|moonshot)(?:[-._0-9]|$)/i },
  { family: 'minimax', pattern: /^minimax(?:[-._0-9]|$)/i },
]);

const SYNTHETIC_MODEL_MARKER = /^(?:test|mock|fake|dummy|placeholder|stub|juror)[-_/.]/i;
const CHANNEL_PREFIX = /^(?:oc|cc|sqface|coarena|official|proxy|router)-/i;

function loadPolicyAliasSet() {
  const known = new Set();
  try {
    const policy = JSON.parse(fs.readFileSync(new URL('../model-policy.json', import.meta.url), 'utf8'));
    for (const tier of Object.values(policy?.tiers ?? {})) {
      for (const list of [tier?.models, tier?.fallbackChain, tier?.imageModels]) {
        if (Array.isArray(list)) for (const item of list) if (typeof item === 'string') known.add(item.trim());
      }
    }
    for (const role of Object.values(policy?.roles ?? {})) {
      if (typeof role?.model === 'string') known.add(role.model.trim());
      if (typeof role?.externalTool === 'string') known.add(role.externalTool.trim());
    }
  } catch { /* Controlled regex mapping still applies; unknown strings fail closed. */ }
  return known;
}

const POLICY_MODELS = loadPolicyAliasSet();

function stripQualifiers(modelId) {
  let cleaned = modelId.trim();
  // Remove trailing context window tags like [1m] and reasoning effort tags like (xhigh).
  cleaned = cleaned.replace(/\[[^\]]+\]/g, '').replace(/\([^)]+\)/g, '').trim();
  // Strip repeated channel routing prefixes like OC-, cc-, sqface-, coarena-.
  while (CHANNEL_PREFIX.test(cleaned)) cleaned = cleaned.replace(CHANNEL_PREFIX, '');
  return cleaned.trim().toLowerCase();
}

export function normalizeModelIdentity(rawModel, rawProvider = undefined) {
  let provider = typeof rawProvider === 'string' && rawProvider.trim() ? rawProvider.trim().toLowerCase() : null;
  let modelString = '';
  if (rawModel && typeof rawModel === 'object' && !Array.isArray(rawModel)) {
    if (typeof rawModel.provider === 'string' && rawModel.provider.trim()) provider = rawModel.provider.trim().toLowerCase();
    modelString = typeof rawModel.model === 'string' ? rawModel.model : typeof rawModel.modelId === 'string' ? rawModel.modelId : '';
  } else if (typeof rawModel === 'string') {
    modelString = rawModel;
  }
  const trimmed = modelString.trim();
  if (!trimmed || trimmed.length > 256 || /[\x00-\x1f\x7f\s]/.test(trimmed)) {
    return { raw: trimmed || null, provider, modelId: null, canonicalModel: null, family: null, known: false, inPolicy: false };
  }
  const slash = trimmed.indexOf('/');
  let modelId = trimmed;
  if (slash > 0) {
    const parsedProvider = trimmed.slice(0, slash).toLowerCase();
    if (!provider) provider = parsedProvider;
    modelId = trimmed.slice(slash + 1);
  }
  if (!modelId || SYNTHETIC_MODEL_MARKER.test(modelId) || SYNTHETIC_MODEL_MARKER.test(trimmed)) {
    return { raw: trimmed, provider, modelId: modelId || null, canonicalModel: null, family: null, known: false, inPolicy: false };
  }
  const canonicalModel = stripQualifiers(modelId);
  let family = null;
  for (const rule of FAMILY_RULES) {
    if (rule.pattern.test(canonicalModel)) {
      family = rule.family;
      break;
    }
  }
  const qualified = provider && !trimmed.includes('/') ? `${provider}/${trimmed}` : trimmed;
  return {
    raw: trimmed,
    provider,
    modelId,
    canonicalModel: canonicalModel || null,
    family,
    known: family !== null,
    inPolicy: POLICY_MODELS.has(trimmed) || POLICY_MODELS.has(qualified),
  };
}

export function isTestMarkedReceipt(receipt) {
  if (!receipt || typeof receipt !== 'object') return false;
  if (receipt.testOnly === true || receipt.isTest === true || receipt.synthetic === true || receipt.mock === true) return true;
  const source = String(receipt.receiptSource ?? receipt.source ?? receipt.trustedWriter ?? '').toLowerCase();
  if (source === 'test' || source.startsWith('test-') || source.startsWith('test:') || source.includes('synthetic-test')) return true;
  const schema = String(receipt.schema ?? '').toLowerCase();
  if (schema.includes('.test.') || schema.endsWith('.test')) return true;
  return false;
}

export function modelsMatchIdentity(requested, observed) {
  const a = normalizeModelIdentity(requested);
  const b = normalizeModelIdentity(observed);
  if (!a.modelId || !b.modelId) return false;
  if (a.raw.toLowerCase() === b.raw.toLowerCase()) return true;
  if (a.canonicalModel && b.canonicalModel && a.canonicalModel === b.canonicalModel && (!a.provider || !b.provider || a.provider === b.provider)) return true;
  return false;
}
