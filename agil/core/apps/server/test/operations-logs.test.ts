// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import { OperationsLogJournal } from '../src/operations-logs.js';
import { silentLogger } from '../src/logger.js';
import { startTestServer, type TestServer } from './helpers.js';

const logsPath = '/v1/admin/infrastructure/logs';
const platformKey = 'fixture-operations-platform';
const platform = { 'x-api-key': platformKey };
const admin = (key: string) => ({ 'x-api-key': key });

async function registerNode(core: TestServer, tenantKey: string, id: string): Promise<string> {
  const enrollment = await core.api('POST', '/v1/admin/cluster/tokens', {
    headers: admin(tenantKey), body: { kind: 'node', role: 'sfu' },
  });
  assert.equal(enrollment.status, 201, enrollment.text);
  const node = await core.api('POST', '/v1/nodes/register', {
    body: { token: enrollment.body.token, role: 'sfu', nodeId: id },
  });
  assert.equal(node.status, 201, node.text);
  return node.body.nodeKey as string;
}

test('Core journal retains reviewed codes and drops credentials, metadata, and user text', () => {
  let now = 1_000_000;
  const journal = new OperationsLogJournal(() => now);
  const logger = journal.observe(silentLogger).child('api');
  logger.info('AgilFrame server started', { connectionString: 'fixture-credential' });
  logger.warn('unregistered line with fixture-credential');
  logger.error('request failed: GET /v1/private/fixture-credential', { authorization: 'fixture-credential' });
  assert.deepEqual(journal.read(null, { level: 'error' })?.map(({ message }) => message), ['A Core request failed']);
  assert.equal(journal.read(null, {})?.length, 2);
  logger.warn('egress start refused', { code: 'egress_cpu_capacity', detail: 'fixture-credential' });
  assert.equal(journal.read(null, { q: 'cpu' })?.[0]?.code, 'egress_cpu_capacity');
  logger.warn('egress start refused', { code: 'fixture-credential' });
  assert.ok(!JSON.stringify(journal.read(null, {})).includes('fixture-credential'));
  now += 3_600_001;
  assert.deepEqual(journal.read(null, {}), []);
});

test('Platform read enforces scope, masks telemetry across node identities, and applies filters', async () => {
  const core = await startTestServer({ platformKey });
  try {
    assert.equal((await core.api('GET', logsPath)).status, 401);
    const tenantCatalog = await core.api('GET', logsPath, { headers: admin('dev-key') });
    assert.equal(tenantCatalog.status, 200);
    assert.equal(tenantCatalog.body.canReadCore, false);
    assert.equal(tenantCatalog.body.reason, 'restricted');
    assert.deepEqual(tenantCatalog.body.entries, []);
    const coreLogs = await core.api('GET', logsPath, { headers: platform });
    assert.equal(coreLogs.status, 200);
    assert.equal(coreLogs.body.status, 'available');
    assert.match(coreLogs.headers.get('cache-control') ?? '', /private.*no-store/);
    const active = await registerNode(core, 'dev-key', 'same-name');
    const legacy = await registerNode(core, 'acme-key', 'same-name');
    await registerNode(core, 'dev-key', 'another-node');

    const entries = [
      { id: randomUUID(), ts: Date.now() - 50_000, code: 'node_heartbeat_failed', message: 'fixture-secret' },
      { id: randomUUID(), ts: Date.now() - 100, code: 'node_media_started', details: 'Bearer fixture-secret' },
      { id: randomUUID(), ts: Date.now(), code: 'fixture_secret' },
    ];
    const heartbeat = (id: string, key: string, body: object) => core.api('POST', `/v1/nodes/${id}/heartbeat`, {
      headers: { 'x-node-token': key }, body,
    });
    assert.equal((await heartbeat('another-node', active, { operationsLogs: entries })).status, 403);
    const unauthenticatedSource = await core.api('GET', `${logsPath}?source=another-node&tenantId=demo`, { headers: platform });
    assert.equal(unauthenticatedSource.body.status, 'unavailable');

    assert.equal((await heartbeat('same-name', active, { operationsLogs: entries })).status, 200);
    assert.equal((await heartbeat('same-name', active, { operationsLogs: entries })).status, 200);
    assert.equal((await heartbeat('same-name', legacy, {})).status, 200);
    const activePath = `${logsPath}?source=same-name&tenantId=demo`;
    const tenantLogs = await core.api('GET', `${logsPath}?source=same-name`, { headers: admin('dev-key') });
    assert.equal(tenantLogs.status, 200);
    assert.equal(tenantLogs.body.sources.every(({ tenantId }: { tenantId: string }) => tenantId === 'demo'), true);
    assert.equal(tenantLogs.body.entries.length, 2);
    assert.equal((await core.api('GET', `${logsPath}?source=same-name&tenantId=acme`, { headers: admin('dev-key') })).status, 404);
    const activeLogs = await core.api('GET', activePath, { headers: platform });
    assert.equal(activeLogs.body.status, 'available');
    assert.deepEqual(activeLogs.body.entries.map(({ code }: { code: string }) => code), ['node_media_started', 'node_heartbeat_failed']);
    assert.doesNotMatch(activeLogs.text, /fixture[_-]secret|Bearer/);
    assert.equal(activeLogs.body.sources.filter(({ id }: { id: string }) => id === 'same-name').length, 2);
    const filtered = await core.api('GET', `${activePath}&level=info&since=${Date.now() - 5_000}&lang=ru&q=${encodeURIComponent('Медиапроцессы')}`, { headers: platform });
    assert.equal(filtered.status, 200);
    assert.equal(filtered.body.entries.length, 1);
    assert.match(filtered.body.entries[0].message, /медиапроцессы/i);
    const noOldEvents = await core.api('GET', `${activePath}&level=warn&since=${Date.now() - 5_000}`, { headers: platform });
    assert.deepEqual(noOldEvents.body.entries, []);
    const unavailable = await core.api('GET', `${logsPath}?source=same-name&tenantId=acme`, { headers: platform });
    assert.equal(unavailable.body.status, 'unavailable');
    assert.equal(unavailable.body.reason, 'no-report');
    assert.deepEqual(unavailable.body.entries, []);
    assert.equal((await core.api('GET', `${logsPath}?source=same-name`, { headers: platform })).status, 400);
    assert.equal((await core.api('GET', `${logsPath}?limit=1000`, { headers: platform })).status, 400);
    assert.equal((await core.api('GET', `${logsPath}?source=missing&tenantId=demo`, { headers: platform })).status, 404);
    assert.equal((await heartbeat('same-name', legacy, { operationsLogs: [] })).status, 200);
    const empty = await core.api('GET', `${logsPath}?source=same-name&tenantId=acme`, { headers: platform });
    assert.equal(empty.body.status, 'available');
    assert.deepEqual(empty.body.entries, []);
  } finally {
    await core.close();
  }
});

test('Single-organization default credential can read Core events', async () => {
  const core = await startTestServer({ platformKey: '', apiKeys: { 'dev-key': 'demo' } });
  try {
    const headers = admin('dev-key');
    const logs = await core.api('GET', logsPath, { headers });
    assert.equal(logs.status, 200);
    assert.equal(logs.body.canReadCore, true);
    assert.equal(logs.body.entries.some(({ code }: { code: string }) => code === 'core_started'), true);
  } finally {
    await core.close();
  }
});
