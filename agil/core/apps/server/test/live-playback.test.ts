import assert from 'node:assert/strict';
import { createPublicKey, generateKeyPairSync, verify } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, before, test } from 'node:test';
import { startTestServer, type TestServer } from './helpers.js';

const issuer = 'https://calls.example.test';
const media = 'https://media.example.test';
const headers = { 'x-api-key': 'dev-key' };
const keyDir = mkdtempSync(path.join(tmpdir(), 'agil-whep-test-'));
const keyPath = path.join(keyDir, 'key.pem');
let app: TestServer;

before(async () => {
  const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
  writeFileSync(keyPath, privateKey.export({ format: 'pem', type: 'pkcs8' }));
  app = await startTestServer({
    publicOrigin: issuer, whepViewerOrigin: media, whepViewerKeyFile: keyPath,
    sfuEnabled: true, sfuConfigured: true, sfuUrl: 'wss://sfu.example.test',
    sfuApiKey: 'fixture-key', sfuApiSecret: 'fixture-sfu-secret',
  });
  const config = await app.api('PATCH', '/v1/tenants/demo/config', {
    headers,
    body: { features: { liveStreaming: true }, scale: {
      mediaMode: 'sfu',
      streaming: { enabled: true, playbackProtocol: 'whep', whepUrl: media + '/public/whep' },
    } },
  });
  assert.equal(config.status, 200, config.text);
});

after(async () => {
  await app?.close();
  rmSync(keyDir, { recursive: true, force: true });
});

const invitationRoute = (id: string) => `/v1/rooms/${id}/live-playback/invitations`;
const grantRoute = (id: string) => '/v1/live-playback/' + Buffer.from(id).toString('base64url');
const bearer = (value: string) => ({ authorization: 'Bearer ' + value });

async function createRoom(id: string, e2ee = false) {
  const response = await app.api('POST', '/v1/admin/rooms', {
    headers, body: { roomId: id, name: 'Private playback test', roomMode: 'group', ttlSec: 0,
      ...(e2ee ? { configOverrides: { security: { e2ee: true } } } : {}) },
  });
  assert.equal(response.status, 200, response.text);
  assert.equal(response.body.room.id, id);
  return response.body.token as string;
}

test('room host creates a viewer invitation and MediaMTX can verify its short read-only token', async () => {
  const room = 'board.v1';
  const host = await createRoom(room);
  const created = await app.api('POST', invitationRoute(room), { headers: bearer(host), body: { ttlSec: 60 } });
  assert.equal(created.status, 201, created.text);
  assert.equal(created.headers.get('cache-control'), 'no-store');
  const url = new URL(created.body.url);
  assert.equal(url.origin, issuer);
  assert.equal(url.search, '?broadcast=' + Buffer.from(room).toString('base64url'));
  const invitation = new URLSearchParams(url.hash.slice(1)).get('view')!;
  const grant = await app.api('POST', grantRoute(room), { headers: bearer(invitation) });
  assert.equal(grant.status, 200, grant.text);
  assert.equal(grant.headers.get('cache-control'), 'no-store');
  assert.ok(grant.body.expiresAt <= created.body.expiresAt);
  assert.equal(grant.body.hlsUrl, undefined);
  assert.equal(grant.body.whepUrl, `${media}/${created.body.mediaPath}/whep`);

  const [header, payload, signature] = grant.body.bearerToken.split('.');
  const { kid, alg } = JSON.parse(Buffer.from(header, 'base64url').toString('utf8'));
  const claims = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8'));
  assert.equal(alg, 'RS256');
  assert.equal(claims.iss, issuer);
  assert.equal(claims.aud, 'agilframe-whep');
  assert.equal(claims.exp * 1_000, grant.body.expiresAt);
  assert.deepEqual(claims.mediamtx_permissions, [{ action: 'read', path: created.body.mediaPath }]);
  const jwks = await app.api('GET', '/v1/live-playback/jwks.json');
  assert.equal(jwks.status, 200);
  const [jwk] = jwks.body.keys;
  assert.equal(jwk.kid, kid);
  assert.equal(jwk.d, undefined);
  assert.ok(verify('RSA-SHA256', Buffer.from(header + '.' + payload),
    createPublicKey({ format: 'jwk', key: jwk }), Buffer.from(signature, 'base64url')));
  assert.equal((await app.api('GET', `/v1/rooms/${room}/messages`, { headers: bearer(grant.body.bearerToken) })).status, 401);
  const audit = await app.api('GET', '/v1/admin/audit?type=admin.action&limit=20', { headers });
  assert.equal(audit.status, 200);
  assert.ok(audit.body.entries.some((entry: { details?: { kind?: string } }) =>
    entry.details?.kind === 'whep.viewer.invitation.created'));
  assert.ok(!audit.text.includes(invitation));
  assert.ok(!audit.text.includes(grant.body.bearerToken));
});

test('denies guests, foreign tenants, invalid or expired grants, other room instances and E2EE', async (t) => {
  const room = 'attendees';
  await createRoom(room);
  await createRoom('other-room');
  await createRoom('encrypted-room', true);
  const guest = await app.api('POST', '/v1/tokens', {
    headers, body: { tenantId: 'demo', roomId: room, participant: { userId: 'viewer', name: 'Viewer', role: 'guest' } },
  });
  assert.equal(guest.status, 200, guest.text);
  assert.equal((await app.api('POST', invitationRoute(room), { headers: bearer(guest.body.token), body: {} })).status, 403);
  assert.equal((await app.api('POST', invitationRoute(room), { headers: { 'x-api-key': 'acme-key' }, body: {} })).status, 403);
  assert.equal((await app.api('POST', invitationRoute('encrypted-room'), { headers, body: {} })).status, 403);

  const issued = await app.api('POST', invitationRoute(room), { headers, body: {} });
  assert.equal(issued.status, 201, issued.text);
  const invitation = new URLSearchParams(new URL(issued.body.url).hash.slice(1)).get('view')!;
  assert.equal((await app.api('POST', grantRoute(room))).status, 401);
  assert.equal((await app.api('POST', grantRoute(room), { headers: bearer('x' + invitation) })).status, 401);
  assert.equal((await app.api('POST', grantRoute('other-room'), { headers: bearer(invitation) })).status, 403);
  const clock = t.mock.method(Date, 'now', () => issued.body.expiresAt + 1);
  try {
    assert.equal((await app.api('POST', grantRoute(room), { headers: bearer(invitation) })).status, 401);
  } finally {
    clock.mock.restore();
  }
  assert.equal((await app.api('DELETE', `/v1/admin/rooms/${room}`, { headers })).status, 200);
  assert.equal((await app.api('POST', grantRoute(room), { headers: bearer(invitation) })).status, 404);
});
