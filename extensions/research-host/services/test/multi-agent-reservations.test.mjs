import test from 'node:test';
import assert from 'node:assert/strict';
import { createResearchCollaborationService } from '../research-collaboration-service.mjs';

test('only one concurrent reservation can break a saturated tree deadlock before registration', async () => {
  const verified = { cwd: '/project', ownerKey: '["host","inert-operator"]', adoptionId: 'adoption', charterHash: 'charter' };
  const tenureId = 'current';
  const child = (id, parentSessionId, tenure = tenureId) => ({
    id, cwd: verified.cwd, status: 'idle', researchSession: { ...verified, workflowCwd: verified.cwd,
      parentSessionId, tenureId: tenure, spawnToken: 'token-' + id, requestId: 'request-' + id },
  });
  const main = child('main', 'old-main', 'old');
  const left = child('left', main.id), right = child('right', main.id);
  const archived = { ...child('archived', main.id), status: undefined, archivedAt: 100 };
  const rows = [main, left, right, archived, child('historical', main.id, 'old')];
  const state = { ...verified, revision: 1, currentTenureId: tenureId, limits: { maxMultiAgents: 2, maxSubagents: 1 },
    tenures: [{ id: tenureId, status: 'current', mainSessionId: main.id, sessionIds: [main.id, left.id, right.id] }],
    detached: {}, nativeQueue: [], sessionReservations: [
      { ...left.researchSession, status: 'reserved' },
      { ...right.researchSession, status: 'reserved' },
      { parentSessionId: main.id, tenureId: 'old', spawnToken: 'old-launch', status: 'reserved' },
    ] };
  const service = createResearchCollaborationService({
    store: { readAll: () => [state], write() {} }, listSessions: () => rows,
    isWaitingCoordinator: (id, tenure) => tenure === tenureId && [left.id, right.id].includes(id),
  });
  const reserve = parent => service.acquireSchedulingReservation({ parent, verified, tenureId,
    requestId: 'request-from-' + parent.id, spawnToken: 'spawn-from-' + parent.id });
  const capacity = { code: 'research-session-concurrency-limit' };
  await assert.rejects(reserve(main), capacity);
  const [first, second] = await Promise.allSettled([reserve(left), reserve(right)]);
  assert.equal(first.status, 'fulfilled');
  assert.equal(second.reason.code, capacity.code);
  await service.releaseSchedulingReservation('spawn-from-left');
  await reserve(right);
});

test('snapshot compacts terminal nativeQueue task prompts while preserving active ones', async () => {
  const verified = { cwd: '/project', ownerKey: '["host","inert-operator"]', adoptionId: 'adoption', charterHash: 'charter' };
  const longTask = 'x'.repeat(400);
  const state = {
    ...verified, revision: 1, currentTenureId: 't1', limits: { maxMultiAgents: 2, maxSubagents: 2 },
    tenures: [{ id: 't1', status: 'current', mainSessionId: 'main', startedAt: '2026-12-01T00:00:00Z', sessionIds: ['main'], snapshots: {} }],
    detached: {}, sessionReservations: [],
    nativeQueue: [
      { id: 'n-released', requestId: 'r1', parentSessionId: 'main', tenureId: 't1', role: 'scout', task: longTask, status: 'released', rank: 1 },
      { id: 'n-queued', requestId: 'r2', parentSessionId: 'main', tenureId: 't1', role: 'scout', task: longTask, status: 'queued', rank: 2 },
    ],
  };
  const service = createResearchCollaborationService({
    store: { readAll: () => [state], write() {} },
    listSessions: () => [{ id: 'main', cwd: '/project', status: 'idle' }],
    connection: async () => ({ cwd: '/project', adopted: true }),
  });
  const snap = await service.snapshot({ cwd: '/project', ownerKey: verified.ownerKey, revalidate: async () => {} });
  const released = snap.nativeQueue.find(r => r.id === 'n-released');
  const queued = snap.nativeQueue.find(r => r.id === 'n-queued');
  assert.equal(released.task.length, 240);
  assert.equal(released.taskTruncated, true);
  assert.equal(queued.task.length, 400);
  assert.equal(queued.taskTruncated, undefined);
});
