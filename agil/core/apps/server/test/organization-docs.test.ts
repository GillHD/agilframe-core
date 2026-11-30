import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { DocsStore } from '../src/docs-cms.js';
import { loadEnv } from '../src/env.js';
import { startTestServer } from './helpers.js';

const org = { 'x-api-key': 'dev-key' };
const other = { 'x-api-key': 'acme-key' };
const platform = { 'x-api-key': 'platform-docs-fixture' };
const docs = '/v1/admin/docs';
const orgPath = (suffix = '') => `${docs}${suffix}?scope=organization`;

test('local knowledge only searches selected current organization files for permitted roles', async (t) => {
  const core = await startTestServer();
  t.after(() => core.close());
  const upload = (headers: typeof org, name: string, content: string) => core.api('POST', orgPath('/upload'), {
    headers, body: { name, content },
  });
  const ask = (headers: typeof org, role = 'host') => core.api('POST', '/v1/admin/knowledge/ask', {
    headers, body: { question: 'Как согласовать отпуск?', role },
  });
  const initial = await upload(org, 'vacation.md', '# Отпуск\n\nОтпуск согласует руководитель.');
  assert.equal(initial.status, 200);
  assert.equal((await upload(org, 'internal.md', '# Внутренний архив\n\nОтпуск и закрытый архив.')).status, 200);
  assert.equal((await upload(other, 'vacation.md', '# Чужой документ\n\nОтпуск согласует другой отдел.')).status, 200);
  const settings = {
    enabled: true, source: 'local', localDocuments: ['vacation.md'],
    wikiUrl: 'https://wiki.example.com/hr', allowedRoles: ['host', 'guest'], requirePermission: false,
  };
  for (const headers of [org, other]) {
    const saved = await core.api('PUT', '/v1/admin/knowledge-agent', { headers, body: { config: settings } });
    assert.equal(saved.status, 200, saved.text);
  }
  const disabledKey = await core.api('GET', '/v1/tenants/demo/config');
  assert.deepEqual(disabledKey.body.config.session.knowledgeAgent.localDocuments, []);
  assert.equal(disabledKey.body.config.session.knowledgeAgent.wikiUrl, '');
  const first = await ask(org);
  assert.equal(first.status, 200, first.text);
  assert.equal(first.body.provider, 'local-documents');
  assert.equal(first.body.answer, 'Отпуск согласует руководитель.');
  assert.equal(first.body.citations[0].title, 'Отпуск');
  assert.equal((await ask(org, 'guest')).status, 403);
  assert.equal((await ask(other)).body.answer, 'Отпуск согласует другой отдел.');

  const edit = await core.api('PUT', orgPath('/vacation.md'), {
    headers: org, body: { content: '# Отпуск\n\nОтпуск согласует кадровая служба.', expectedRevision: initial.body.revision },
  });
  assert.equal(edit.status, 200, edit.text);
  assert.equal((await ask(org)).body.answer, 'Отпуск согласует кадровая служба.');
  const history = await core.api('GET', orgPath('/vacation.md/versions'), { headers: org });
  assert.ok(history.body.versions.length > 1);
  const deleted = await core.api('DELETE', orgPath('/vacation.md'), { headers: org, body: { expectedRevision: edit.body.revision } });
  assert.equal(deleted.status, 200);
  assert.equal((await ask(org)).status, 501);
  assert.equal((await upload(org, 'vacation.md', '# Новый файл\n\nОтпуск требует нового согласования.')).status, 200);
  assert.equal((await ask(org)).status, 501);
});

test('tenant docs overlay bundled references without reading or publishing platform documents', async () => {
  const root = mkdtempSync(path.join(tmpdir(), 'agil-org-docs-'));
  writeFileSync(path.join(root, 'api-guide.md'), '# Bundled guide\n\nReference text.');
  writeFileSync(path.join(root, 'wiki-setup.md'), '# Public Wiki');
  const core = await startTestServer({ docsDir: root, platformKey: platform['x-api-key'] });
  try {
    const pubUpload = await core.api('POST', `${docs}/upload`, { headers: platform, body: { name: 'qa-platform.md', content: '# Platform upload' } });
    assert.equal(pubUpload.status, 200);
    const pubEdit = await core.api('PUT', `${docs}/api-guide.md`, { headers: platform, body: { content: '# Published guide' } });
    assert.equal(pubEdit.status, 200);

    const scoped = await core.api('GET', orgPath(), { headers: org });
    assert.equal(scoped.body.scope, 'organization');
    assert.equal(scoped.body.editable, true);
    assert.deepEqual(scoped.body.docs.map(({ name }: { name: string }) => name), ['api-guide.md']);
    const base = await core.api('GET', orgPath('/api-guide.md'), { headers: org });
    assert.equal(base.body.title, 'Bundled guide');
    const edit = await core.api('PUT', orgPath('/api-guide.md'), {
      headers: org, body: { content: '# Internal guide', expectedRevision: base.body.revision },
    });
    assert.equal(edit.status, 200);
    assert.equal(edit.body.bundled, true);
    assert.equal(edit.body.custom, true);
    assert.match((await core.api('GET', '/docs/api-guide.md')).text, /Published guide/);
    assert.equal((await core.api('GET', orgPath('/api-guide.md'), { headers: other })).body.title, 'Bundled guide');

    const upload = await core.api('POST', orgPath('/upload'), {
      headers: org, body: { name: 'qa-private.md', content: '# Private first', expectedRevision: null },
    });
    assert.equal(upload.status, 200);
    const before = await core.api('GET', orgPath('/qa-private.md'), { headers: org });
    assert.equal(before.body.title, 'Private first');
    const put = await core.api('PUT', orgPath('/qa-private.md'), {
      headers: org, body: { content: '# Private second', expectedRevision: before.body.revision },
    });
    assert.equal(put.status, 200);
    const history = await core.api('GET', orgPath('/qa-private.md/versions'), { headers: org });
    const archived = history.body.versions.find((version: { isCurrent: boolean }) => !version.isCurrent);
    assert.ok(archived);
    const archivedPath = `/qa-private.md/versions/${archived.id}`;
    assert.equal((await core.api('GET', orgPath(archivedPath), { headers: other })).status, 404);
    assert.equal((await core.api('GET', orgPath(archivedPath), { headers: org })).body.content, '# Private first');
    const restore = await core.api('POST', orgPath(`${archivedPath}/restore`), {
      headers: org, body: { expectedRevision: put.body.revision },
    });
    assert.equal(restore.body.content, '# Private first');
    const conflict = await core.api('PUT', orgPath('/qa-private.md'), { headers: org, body: { content: 'stale', expectedRevision: put.body.revision } });
    assert.equal(conflict.status, 409);
    const makeDefault = await core.api('PUT', orgPath('/default'), { headers: org, body: { name: 'qa-private.md' } });
    assert.equal(makeDefault.status, 200);
    assert.equal((await core.api('GET', orgPath(), { headers: org })).body.defaultName, 'qa-private.md');
    assert.equal((await core.api('GET', orgPath(), { headers: other })).body.defaultName, 'api-guide.md');
    assert.equal((await core.api('GET', orgPath('/qa-private.md'), { headers: other })).status, 404);
    assert.equal((await core.api('GET', `${docs}/qa-private.md`, { headers: platform })).status, 404);
    assert.equal((await core.api('GET', '/docs/qa-private.md')).status, 404);
    assert.equal((await core.api('GET', orgPath('/qa-platform.md'), { headers: org })).status, 404);
    assert.equal((await core.api('GET', orgPath(), { headers: platform })).status, 403);
    assert.equal((await core.api('GET', orgPath())).status, 401);
    assert.equal((await core.api('GET', `${docs}?scope=unsupported`, { headers: org })).status, 400);

    const removed = await core.api('DELETE', orgPath('/qa-private.md'), { headers: org, body: { expectedRevision: restore.body.revision } });
    assert.equal(removed.status, 200);
    assert.equal((await core.api('GET', orgPath('/qa-private.md'), { headers: org })).status, 404);
    assert.equal((await core.api('GET', orgPath(), { headers: org })).body.defaultName, 'api-guide.md');
    const reset = await core.api('DELETE', orgPath('/api-guide.md'), { headers: org, body: { expectedRevision: edit.body.revision } });
    assert.equal(reset.status, 200);
    assert.equal((await core.api('GET', orgPath('/api-guide.md'), { headers: org })).body.title, 'Bundled guide');
  } finally {
    await core.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test('organization-private files cannot enter Wiki or public publication paths', async () => {
  const core = await startTestServer({ platformKey: platform['x-api-key'] });
  try {
    for (const name of ['wiki-handbook.md', 'wiki-setup.md', 'WIKI-B2B.MD']) {
      const write = await core.api('PUT', orgPath(`/${name}`), { headers: org, body: { content: '# Private' } });
      assert.equal(write.status, 404);
      const upload = await core.api('POST', orgPath('/upload'), { headers: org, body: { name, content: '# Private' } });
      assert.equal(upload.status, 404);
      const publish = await core.api('PUT', `${docs}/${name}`, { headers: org, body: { content: '# Private' } });
      assert.equal(publish.status, 403);
    }
    const invalid = await core.api('POST', orgPath('/upload'), { headers: org, body: { name: 'invalid.exe', content: 'text' } });
    assert.equal(invalid.status, 400);
  } finally {
    await core.close();
  }
});

test('private storage persists in the configured docs volume and keeps case-distinct tenant IDs separate', () => {
  const root = mkdtempSync(path.join(tmpdir(), 'agil-org-docs-disk-'));
  const volume = path.join(root, 'docs-volume');
  mkdirSync(volume);
  try {
    const env = loadEnv({ docsDir: path.join(root, 'bundled'), docsDataDir: volume, dataDir: root });
    const store = new DocsStore({ env });
    const first = store.forTenant('Acme');
    const second = store.forTenant('acme');
    assert.notEqual(first.customDir.toLowerCase(), second.customDir.toLowerCase());
    assert.equal(path.dirname(path.dirname(first.customDir)), volume);
    first.upload('private.md', '# Private first');
    first.write('private.md', '# Private second');
    assert.equal(store.effectiveContent('private.md'), null);
    assert.equal(second.effectiveContent('private.md'), null);
    const reopened = new DocsStore({ env }).forTenant('Acme');
    assert.equal(reopened.effectiveContent('private.md')?.content, '# Private second');
    assert.equal(reopened.versions('private.md').length, 2);
    assert.throws(() => store.forTenant('../other'), /Invalid organization/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
