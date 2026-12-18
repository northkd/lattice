/** Idempotent hand-off of durable dispatcher wakeups. Native prompt history is
 * consulted on bridge restart; socket retries reuse the same bounded receipt id. */
export const isResearchDispatchReceiptId = value => typeof value === 'string' && /^(?:research-dispatch-(?:receipt-dispatch|reopen)-[a-f0-9]{40}|research-message-message-[a-f0-9]{48}|research-supervisor-ev-[a-f0-9]{32})$/.test(value);
const textOf = entry => {
  const message = entry?.message ?? entry;
  if (message?.role !== 'user') return '';
  if (typeof message.content === 'string') return message.content;
  return Array.isArray(message.content) ? message.content.filter(part => part?.type === 'text').map(part => part.text ?? '').join('\n') : '';
};
export function createResearchReceiptHandler(options) {
  const submitted = new Map(), pending = new Map();
  const now = options.now ?? Date.now;
  return async message => {
    const id = message?.promptId, sessionId = options.getSessionId();
    if (message?.type !== 'send_prompt' || !isResearchDispatchReceiptId(id) || message.sessionId !== sessionId) return options.handle(message);
    const supervisor = id.startsWith('research-supervisor-ev-');
    const prefixes = id.startsWith('research-message-')
      ? ['research_communication receipt', 'research_communication peer']
      : [id.startsWith('research-dispatch-reopen-') ? 'research_dispatch reopen' : 'research_dispatch receipt'];
    if (supervisor) prefixes.splice(0, prefixes.length, 'mainline-supervisor-wakeup');
    const marker = prefixes.map(prefix => `[${prefix} ${id}]`).find(value => message.text?.startsWith(value));
    if (!marker) throw new Error('research-receipt-marker-invalid');
    const key = `${sessionId}:${id}`;
    const acknowledge = async () => {
      const ack = await options.sendAck({ type: 'prompt_received', sessionId, promptId: id, fresh: false });
      if (ack === false || ack?.ok === false || ack?.accepted === false) throw new Error('research-receipt-ack-rejected');
    };
    const inHistory = () => {
      const branch = options.readHistory?.();
      if (options.getSessionId() !== sessionId || !Array.isArray(branch)) return undefined;
      for (let i = branch.length - 1; i >= 0; i--) {
        const text = textOf(branch[i]);
        if (text === message.text) return true;
      }
      return false;
    };
    const previous = submitted.get(key);
    if (previous && previous.text !== message.text) throw new Error('research-receipt-content-conflict');
    if (pending.has(key)) return pending.get(key);
    const observed = inHistory();
    if (observed === undefined) return;
    if (observed) {
      await acknowledge();
      submitted.delete(key);
      return;
    }
    // Time alone does not prove a steer left Pi's queue. Unknown queue state
    // keeps the durable outbox pending instead of injecting another copy.
    if (previous && now() - previous.at < 120_000) return;
    const queued = options.isPromptQueued?.(sessionId, id, message.text);
    if (queued === true || (previous && queued !== false)) return;
    if (!previous && submitted.size >= 512) throw new Error('research-receipt-queue-unconfirmed');
    submitted.set(key, { text: message.text, at: now() });
    const handoff = (async () => {
      const result = await options.handle(message);
      if (inHistory()) {
        await acknowledge();
        submitted.delete(key);
      } else if (/error|failed/.test(result?.type ?? '')) submitted.delete(key);
      return result;
    })();
    pending.set(key, handoff);
    try { return await handoff; } finally { pending.delete(key); }
  };
}
