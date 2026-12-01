import assert from 'node:assert/strict';
import test from 'node:test';
import { MAX_WIKI_BACKUP_BYTES, parseWikiBackup, serializeWikiBackup } from '../src/wiki-backup.js';

const page = { name: 'wiki-setup.md', content: '# Настройка\n\n## [devices] Устройства\n\n[Ссылка](#devices)' } as const;
const backup = (pages: unknown[], version = 1): string => JSON.stringify({ format: 'agilframe.wiki-backup', version, pages });

test('Wiki backup round-trips published Markdown and accepts a UTF-8 BOM', () => {
  assert.deepEqual(parseWikiBackup(`\uFEFF${serializeWikiBackup([page])}`), [page]);
});

test('Wiki backup rejects malformed data, unrelated documents, and duplicates', () => {
  assert.equal(parseWikiBackup('{'), null);
  assert.equal(parseWikiBackup(backup([])), null);
  assert.equal(parseWikiBackup(backup([{ ...page, name: '../wiki-setup.md' }])), null);
  assert.equal(parseWikiBackup(backup([{ ...page, name: 'internal.md' }])), null);
  assert.equal(parseWikiBackup(backup([page, page])), null);
  assert.equal(parseWikiBackup(backup([page], 2)), null);
});

test('Wiki backup rejects anchor conflicts, missing anchors, and excess UTF-8 bytes', () => {
  for (const content of [
    '## [devices] First\n\n## [devices] Second',
    '## [devices] First\n\n[Missing](#unknown)',
    'я'.repeat(102_401),
  ]) {
    assert.equal(parseWikiBackup(backup([{ ...page, content }])), null);
  }
  assert.equal(parseWikiBackup(`${backup([page])}${' '.repeat(MAX_WIKI_BACKUP_BYTES)}`), null);
});
