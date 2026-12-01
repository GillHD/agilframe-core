// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { test } from 'node:test';
import { TenantStore } from '../src/tenants.js';
import { startTestServer } from './helpers.js';

test('configuration revisions are private, persistent and independent of the current draft', async (t) => {
  const core = await startTestServer();
  t.after(() => core.close());
  const route = '/v1/tenants/acme/config';
  const headers = { 'x-api-key': 'acme-key' };
  const initial = await core.api('GET', route + '/backup', { headers });
  const palette = { id: randomUUID(), name: 'Conference', colors: initial.body.config.theme.colors };
  const first = await core.api('PATCH', route, {
    headers,
    body: { themePalettes: [palette], branding: { productName: 'Saved company', customDomain: 'meet.acme.test' } },
  });
  assert.equal(first.status, 200, first.text);
  assert.equal((await core.api('GET', route)).body.config.themePalettes, undefined);
  const second = await core.api('PATCH', route, {
    headers,
    body: { editorDraft: { ...first.body.config, themePalettes: [], branding: { ...first.body.config.branding, productName: 'Current company' } }, baseEtag: first.body.etag },
  });
  assert.equal(second.status, 200, second.text);
  const listed = await core.api('GET', route + '/versions', { headers });
  assert.equal(listed.status, 200, listed.text);
  assert.equal(listed.headers.get('cache-control'), 'private, no-store');
  assert.equal(listed.body.versions[0].etag, first.body.etag);
  const versionId = listed.body.versions[0].id;
  assert.equal((await core.api('GET', route + '/versions')).status, 401);
  assert.equal((await core.api('GET', route + '/versions/' + versionId, { headers: { 'x-api-key': 'dev-key' } })).status, 403);
  assert.equal((await core.api('GET', route + '/versions/unknown', { headers })).status, 404);
  const saved = await core.api('GET', route + '/versions/' + versionId, { headers });
  assert.equal(saved.status, 200, saved.text);
  assert.equal(saved.body.config.branding.productName, 'Saved company');
  assert.equal(saved.body.config.branding.customDomain, undefined);
  assert.deepEqual(saved.body.config.themePalettes, [palette]);
  assert.deepEqual((await core.api('GET', route + '/backup', { headers })).body.config.themePalettes, []);
  const store = new TenantStore({ dir: join(core.dataDir, 'tenants') });
  assert.equal(store.readConfigVersion('acme', versionId)?.etag, first.body.etag);
  assert.equal(store.getConfig('acme').branding.productName, 'Current company');
  assert.equal(store.getConfig('acme').branding.customDomain, 'meet.acme.test');
});

test('public-config round trips preserve private palettes and new saves bound the revision history', async (t) => {
  const core = await startTestServer();
  t.after(() => core.close());
  const route = '/v1/tenants/demo/config';
  const headers = { 'x-api-key': 'dev-key' };
  const first = await core.api('GET', route);
  const palette = { id: randomUUID(), name: 'Conference', colors: first.body.config.theme.colors };
  assert.equal((await core.api('PATCH', route, { headers, body: { themePalettes: [palette] } })).status, 200);
  const published = await core.api('GET', route);
  const roundTrip = await core.api('PUT', route, { headers, body: published.body.config });
  assert.equal(roundTrip.status, 200, roundTrip.text);
  assert.deepEqual(roundTrip.body.config.themePalettes, [palette]);
  for (let i = 0; i < 22; i++) {
    assert.equal((await core.api('PATCH', route, { headers, body: { branding: { productName: 'Version ' + i } } })).status, 200);
  }
  const listed = await core.api('GET', route + '/versions', { headers });
  assert.equal(listed.body.versions.length, 20);
  assert.equal(new Set(listed.body.versions.map((version: { id: string }) => version.id)).size, 20);
  const latest = await core.api('GET', route + '/versions/' + listed.body.versions[0].id, { headers });
  assert.equal(latest.body.config.branding.productName, 'Version 20');
});
