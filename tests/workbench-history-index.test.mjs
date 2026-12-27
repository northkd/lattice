import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { createWorkbenchSyncCollector, digest } from '../extensions/research-loop/src/workbench-sync.mjs';

test('unrelated history does not starve a project and only changed sources use the catch-up budget', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'workbench-index-'));
  const cwd = path.join(dir, 'project'), history = path.join(dir, 'history');
  const adoptionRoot = path.join(dir, 'adoptions'), ownerKey = JSON.stringify(['host', 'inert-operator']);
  const adoptionId = 'adopt-' + 'a'.repeat(24), charter = { objective: 'test', successCriteria: [] };
  const binding = { cwd, adoptionId, charterHash: 'sha256:' + digest(charter) };
  const partition = path.join(adoptionRoot, digest(ownerKey), digest(cwd));
  const write = (file, data) => {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, JSON.stringify(data) + '\n');
  };
  write(path.join(cwd, '.pi/research-loop/state.json'), { charter });
  write(path.join(partition, 'adopted.json'), { confirmed: true, id: adoptionId });
  write(path.join(partition, adoptionId + '.json'), {
    schema: 'pi-res-workflow-operation.v1', cwd, ownerKey, adoption: { id: adoptionId, status: 'confirmed' },
  });
  fs.mkdirSync(path.join(history, 'a'), { recursive: true });
  for (let i = 0; i < 4100; i++) fs.writeFileSync(path.join(history, 'a', String(i)), '');
  const joinedAt = '2026-10-30T00:00:00.000Z';
  const sessions = ['x', 'y'].map(id => {
    const sessionFile = path.join(history, id + '.jsonl');
    const row = { id, cwd, sessionFile, resWorkflow: { canonicalCwd: cwd, joinedAt, via: 'manual' } };
    write(sessionFile, { type: 'session', cwd, id, timestamp: joinedAt });
    write(path.join(history, id + '.meta.json'), row);
    return row;
  });
  const collector = createWorkbenchSyncCollector({ adoptionRoot, stateDir: path.join(dir, 'state'), historyRoots: [history], sourcesPerTick: 1 });
  t.after(() => { collector.close(); fs.rmSync(dir, { recursive: true, force: true }); });
  const read = () => collector.readForCaller(binding, sessions);
  await collector.tick();
  assert.ok(!read().coverage.reasons.includes('history-discovery-capacity'));
  assert.ok(read().coverage.reasons.includes('parent-catchup-capacity'));
  await collector.tick();
  assert.deepEqual(read().coverage.reasons, []);
  const entry = { type: 'message', id: 'entry', timestamp: '2026-10-30T02:00:00.000Z',
    message: { role: 'assistant', provider: 'fixture', model: 'test', content: [], usage: { input: 2, output: 3 } } };
  fs.appendFileSync(sessions[1].sessionFile, JSON.stringify(entry) + '\n');
  await collector.tick();
  assert.equal(read().observedUsage.responses, 1);
  fs.appendFileSync(sessions[1].sessionFile, JSON.stringify({ type: 'custom', text: 'x'.repeat(9 * 1024 * 1024) }) + '\n'
    + JSON.stringify({ ...entry, id: 'after-large-record' }) + '\n');
  await collector.tick();
  await collector.tick();
  assert.equal(read().observedUsage.responses, 2);
  assert.deepEqual(read().coverage.reasons, []);
  write(path.join(history, 'y.meta.json'), { ...sessions[1], resWorkflow: undefined });
  await collector.tick();
  assert.equal(read().observedUsage.responses, 0);
  assert.ok(read().coverage.reasons.includes('joined-parent-source-not-ready'));
});
