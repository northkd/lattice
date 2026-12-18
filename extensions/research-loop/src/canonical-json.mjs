import crypto from 'node:crypto';

/**
 * RFC 8785 (JCS) compatible canonical JSON serialization.
 * Object keys are ordered by UTF-16 code units; finite numbers follow ES JSON
 * serialization; non-finite numbers are rejected to prevent ambiguous digests.
 */
export function canonicalJson(value) {
  if (value === null) return 'null';
  const type = typeof value;
  if (type === 'boolean') return value ? 'true' : 'false';
  if (type === 'number') {
    if (!Number.isFinite(value)) throw new Error('canonicalJson does not allow non-finite numbers');
    return Object.is(value, -0) ? '0' : JSON.stringify(value);
  }
  if (type === 'string') return JSON.stringify(value);
  if (Array.isArray(value)) {
    const items = value.map(item => (item === undefined || typeof item === 'function' || typeof item === 'symbol')
      ? 'null'
      : canonicalJson(item));
    return '[' + items.join(',') + ']';
  }
  if (type === 'object') {
    if (typeof value.toJSON === 'function') return canonicalJson(value.toJSON());
    const keys = Object.keys(value).sort();
    const parts = [];
    for (const key of keys) {
      const item = value[key];
      if (item === undefined || typeof item === 'function' || typeof item === 'symbol') continue;
      parts.push(JSON.stringify(key) + ':' + canonicalJson(item));
    }
    return '{' + parts.join(',') + '}';
  }
  throw new Error(`canonicalJson unsupported value type: ${type}`);
}

export function sha256Bytes(value) {
  const buf = Buffer.isBuffer(value) ? value : Buffer.from(String(value), 'utf8');
  return 'sha256:' + crypto.createHash('sha256').update(buf).digest('hex');
}

export function sha256Canonical(value) {
  return sha256Bytes(canonicalJson(value));
}
