import assert from 'node:assert/strict';
import test from 'node:test';
import { signAdminSession } from '../src/admin-session.js';
import { startTestServer } from './helpers.js';

const route = '/v1/admin/editor-session';
const browser = { 'sec-fetch-site': 'same-origin', 'x-agil-editor-session': '1' };

test('editor session reuses tenant access and rejects cross-origin and other admin routes', async () => {
  const core = await startTestServer();
  try {
    const key = { 'x-api-key': 'dev-key' };
    assert.equal((await core.api('POST', route, { headers: key })).status, 403);
    const created = await core.api('POST', route, { headers: { ...browser, ...key } });
    assert.equal(created.status, 204, created.text);
    const setCookie = created.headers.get('set-cookie') ?? '';
    assert.match(setCookie, /HttpOnly; SameSite=Strict/);
    assert.doesNotMatch(setCookie, /dev-key/);
    const cookie = setCookie.split(';')[0]!;
    const headers = { ...browser, cookie };
    assert.deepEqual((await core.api('GET', route, { headers })).body, { tenantId: 'demo' });
    const backup = await core.api('GET', '/v1/tenants/demo/config/backup', { headers });
    assert.equal(backup.status, 200);
    assert.equal((await core.api('GET', '/v1/tenants/acme/config/backup', { headers })).status, 403);
    assert.equal((await core.api('GET', '/v1/admin/overview', { headers })).status, 401);
    assert.equal((await core.api('PATCH', '/v1/tenants/demo/config', {
      headers: { ...headers, 'sec-fetch-site': 'same-site' }, body: {},
    })).status, 401);
    const save = await core.api('PATCH', '/v1/tenants/demo/config', {
      headers, body: { editorDraft: backup.body.config, baseEtag: backup.body.etag },
    });
    assert.equal(save.status, 200, save.text);
    assert.equal(save.body.editorDraftPublished, true);
    const exited = await core.api('DELETE', route, { headers });
    assert.equal(exited.status, 204);
    assert.match(exited.headers.get('set-cookie') ?? '', /Max-Age=0/);
    assert.equal((await core.api('GET', '/v1/tenants/demo/config/backup', { headers })).status, 401);
  } finally {
    await core.close();
  }
});

test('editor access stops when the originating SSO session is revoked', async () => {
  const core = await startTestServer();
  try {
    const { token } = signAdminSession({ tokenSecret: 'test-secret-0123456789', adminSessionTtlSec: 900 }, {
      tenantId: 'demo', sub: 'qa-editor', name: 'QA',
    });
    const auth = { authorization: `Bearer ${token}` };
    const created = await core.api('POST', route, { headers: { ...browser, ...auth } });
    assert.equal(created.status, 204, created.text);
    const cookie = created.headers.get('set-cookie')!.split(';')[0]!;
    assert.equal((await core.api('GET', route, { headers: { ...browser, cookie } })).status, 200);
    assert.equal((await core.api('POST', '/v1/auth/oidc/logout', { headers: auth })).status, 204);
    assert.equal((await core.api('GET', route, { headers: { ...browser, cookie } })).status, 401);
  } finally {
    await core.close();
  }
});
