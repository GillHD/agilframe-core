import { parseWikiMarkdown } from '@agil/protocol';

export const wikiPages = [
  { title: 'wiki.handbook', url: '/wiki/index.html', document: 'wiki-handbook.md' },
  { title: 'wiki.setup', url: '/wiki/setup.html', document: 'wiki-setup.md' },
  { title: 'wiki.b2b', url: '/wiki/b2b.html', document: 'wiki-b2b.md' },
] as const;

type WikiDocumentName = typeof wikiPages[number]['document'];
type WikiBackupPage = { name: WikiDocumentName; content: string };

export const MAX_WIKI_BACKUP_BYTES = 4 * 1024 * 1024;
const MAX_DOCUMENT_BYTES = 200 * 1024;
const format = 'agilframe.wiki-backup';

export function serializeWikiBackup(pages: WikiBackupPage[]): string {
  return JSON.stringify({ format, version: 1, pages }, null, 2);
}

function record(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function parseWikiBackup(source: string): WikiBackupPage[] | null {
  const encoder = new TextEncoder();
  if (source.length > MAX_WIKI_BACKUP_BYTES || encoder.encode(source).byteLength > MAX_WIKI_BACKUP_BYTES) return null;
  let data: unknown;
  try {
    data = JSON.parse(source.replace(/^\uFEFF/, ''));
  } catch {
    return null;
  }
  if (!record(data) || data.format !== format || data.version !== 1 || !Array.isArray(data.pages) ||
    data.pages.length === 0 || data.pages.length > wikiPages.length) return null;

  const pages: WikiBackupPage[] = [];
  for (const entry of data.pages) {
    if (!record(entry) || typeof entry.content !== 'string') return null;
    const page = wikiPages.find(({ document }) => document === entry.name);
    if (!page || pages.some(({ name }) => name === page.document) || !entry.content.trim() ||
      encoder.encode(entry.content).byteLength > MAX_DOCUMENT_BYTES) return null;
    const { invalidAnchor, missingAnchor } = parseWikiMarkdown(entry.content);
    if (invalidAnchor || missingAnchor) return null;
    pages.push({ name: page.document, content: entry.content });
  }
  return pages;
}
