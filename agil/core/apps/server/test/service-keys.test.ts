import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { startTestServer, type TestServer } from './helpers.js';

const route = '/v1/admin/service-keys';
const tenantAdmin = { 'x-api-key': 'dev-key' };
const otherAdmin = { 'x-api-key': 'acme-key' };

async function issue(core: TestServer, scopes: string[]) {
  const result = await core.api('POST', route, {
    headers: tenantAdmin, body: { label: 'Integration', scopes, ttlSec: 7200 },
  });
  assert.equal(result.status, 201);
  assert.equal(result.headers.get('cache-control'), 'no-store');
  const { id, secret } = result.body.key;
  assert.match(secret, /^agil_svc_[A-Za-z0-9_-]{43}$/);
  return { id: id as string, secret: secret as string, headers: { 'x-api-key': secret as string } };
}

test('service keys are tenant-scoped, hidden after creation, revocable and excluded from admin auth', async (t) => {
  const core = await startTestServer();
  t.after(() => core.close());
  const service = await issue(core, ['rooms:create']);
  const replacement = await issue(core, ['rooms:create']);
  const keys = await core.api('GET', route, { headers: tenantAdmin });
  assert.deepEqual(keys.body.keys.map((key: { id: string }) => key.id), [service.id, replacement.id]);
  assert.ok(keys.body.keys.every((key: object) => !('secret' in key) && !('hash' in key)));
  assert.deepEqual((await core.api('GET', route, { headers: otherAdmin })).body.keys, []);
  assert.equal((await core.api('GET', route, { headers: service.headers })).status, 401);
  assert.equal((await core.api('GET', '/v1/admin/overview', { headers: service.headers })).status, 401);
  const stored = readFileSync(path.join(core.dataDir, 'scoped-service-keys.json'), 'utf8');
  assert.ok(!stored.includes(service.secret));
  assert.equal((await core.api('DELETE', `${route}/${service.id}`, { headers: otherAdmin })).status, 404);
  assert.equal((await core.api('POST', '/v1/rooms', { headers: service.headers, body: {} })).status, 200);
  assert.equal((await core.api('DELETE', `${route}/${service.id}`, { headers: tenantAdmin })).status, 200);
  assert.equal((await core.api('POST', '/v1/rooms', { headers: service.headers, body: {} })).status, 401);
  assert.equal((await core.api('POST', '/v1/rooms', { headers: replacement.headers, body: {} })).status, 200);
});

test('room creation scopes cannot change tenant policy, identify a room or obtain a host token', async (t) => {
  const core = await startTestServer();
  t.after(() => core.close());
  const service = await issue(core, ['rooms:create']);
  const guestOnly = await issue(core, ['tokens:guest']);
  assert.equal((await core.api('POST', '/v1/rooms', { headers: guestOnly.headers, body: {} })).status, 403);
  for (const body of [
    { tenantId: 'acme' },
    { roomId: 'chosen-id' },
    { configOverrides: { security: { waitingRoom: false } } },
    { allowedParticipantIds: ['someone'] },
  ]) {
    assert.equal((await core.api('POST', '/v1/rooms', { headers: service.headers, body })).status, 403);
  }
  for (const browserHeaders of [{ origin: 'https://calls.example.test' }, { 'sec-fetch-site': 'same-origin' }]) {
    assert.equal((await core.api('POST', '/v1/rooms', {
      headers: { ...service.headers, ...browserHeaders }, body: {},
    })).status, 403);
  }
  const result = await core.api('POST', '/v1/rooms', { headers: service.headers, body: { name: 'External room' } });
  assert.equal(result.status, 200);
  assert.equal(result.body.room.tenantId, 'demo');
  assert.equal(result.body.token, undefined);
  assert.equal(new URL(result.body.embedUrl).searchParams.has('token'), false);
  assert.equal((await core.api('DELETE', `/v1/rooms/${result.body.room.id}`, { headers: service.headers })).status, 401);
});

test('scoped guest tokens respect room protection, role, tenant and expiry bounds', async (t) => {
  const core = await startTestServer({ tokenTtlSec: 7200 });
  t.after(() => core.close());
  const service = await issue(core, ['tokens:guest']);
  const open = await core.api('POST', '/v1/rooms', { headers: tenantAdmin, body: {} });
  assert.equal(open.status, 200);
  const tokenRequest = { tenantId: 'demo', roomId: open.body.room.id, participant: { name: 'Invitee' } };
  for (const participant of [{ name: 'Host', role: 'host' }, { name: 'Staff', participantId: 'staff-id' }]) {
    assert.equal((await core.api('POST', '/v1/tokens', {
      headers: service.headers, body: { ...tokenRequest, participant },
    })).status, 403);
  }
  assert.equal((await core.api('POST', '/v1/tokens', {
    headers: service.headers, body: { ...tokenRequest, permissions: [] },
  })).status, 403);
  assert.equal((await core.api('POST', '/v1/tokens', {
    headers: service.headers, body: { ...tokenRequest, tenantId: 'acme' },
  })).status, 403);
  for (const protection of [
    { password: 'a-fixture-password' },
    { configOverrides: { security: { waitingRoom: true } } },
    { configOverrides: { security: { e2ee: true } } },
  ]) {
    const room = await core.api('POST', '/v1/rooms', { headers: tenantAdmin, body: protection });
    assert.equal(room.status, 200);
    assert.equal((await core.api('POST', '/v1/tokens', {
      headers: service.headers, body: { ...tokenRequest, roomId: room.body.room.id },
    })).status, 403);
  }
  const issued = await core.api('POST', '/v1/tokens', {
    headers: service.headers, body: { ...tokenRequest, ttlSec: 86400 },
  });
  assert.equal(issued.status, 200);
  const claims = JSON.parse(Buffer.from(issued.body.token.split('.')[1], 'base64url').toString('utf8'));
  assert.equal(claims.role, 'guest');
  assert.equal(claims.exp - claims.iat, 3600);
  const file = path.join(core.dataDir, 'scoped-service-keys.json');
  const stored = JSON.parse(readFileSync(file, 'utf8'));
  stored.keys[0].expiresAt = Date.now() - 1;
  writeFileSync(file, JSON.stringify(stored));
  assert.equal((await core.api('POST', '/v1/tokens', { headers: service.headers, body: tokenRequest })).status, 401);
  assert.deepEqual((await core.api('GET', route, { headers: tenantAdmin })).body.keys, []);
  writeFileSync(file, 'corrupt');
  assert.equal((await core.api('POST', '/v1/tokens', { headers: service.headers, body: tokenRequest })).status, 503);
});

test('configured clusters do not authorize local scoped keys', async (t) => {
  const core = await startTestServer({ clusterId: 'fixture-cluster' });
  t.after(() => core.close());
  const response = await core.api('POST', route, {
    headers: tenantAdmin, body: { label: 'Integration', scopes: ['rooms:create'], ttlSec: 600 },
  });
  assert.equal(response.status, 503);
  assert.equal(response.body.error.code, 'service_keys_unavailable');
  const room = await core.api('POST', '/v1/rooms', {
    headers: { 'x-api-key': `agil_svc_${'a'.repeat(43)}` }, body: {},
  });
  assert.equal(room.status, 503);
  assert.equal(room.body.error.code, 'service_keys_unavailable');
});

test('key issuance and revocation persist across standalone Core restarts', async (t) => {
  const dataDir = mkdtempSync(path.join(tmpdir(), 'agil-scoped-key-restart-'));
  let core = await startTestServer({ dataDir });
  t.after(async () => {
    await core.close();
    rmSync(dataDir, { recursive: true, force: true });
  });
  const service = await issue(core, ['rooms:create']);
  await core.close();
  core = await startTestServer({ dataDir });
  assert.equal((await core.api('POST', '/v1/rooms', { headers: service.headers, body: {} })).status, 200);
  assert.equal((await core.api('DELETE', `${route}/${service.id}`, { headers: tenantAdmin })).status, 200);
  await core.close();
  core = await startTestServer({ dataDir });
  assert.equal((await core.api('POST', '/v1/rooms', { headers: service.headers, body: {} })).status, 401);
});
