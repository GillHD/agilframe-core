import { h } from '../dom.js';
import { t } from '../i18n.js';

const pages = [
  { id: 'sources', href: '#/knowledge', label: 'knowledge.sources' },
  { id: 'documents', href: '#/docs', label: 'knowledge.documents' },
  { id: 'instructions', href: '#/knowledge/instructions', label: 'docs.agentInstructions' },
] as const;

export function knowledgeNavigation(current: (typeof pages)[number]['id']): HTMLElement {
  return h('nav', { class: 'actions', attrs: { 'aria-label': t('nav.knowledgeFull') } },
    ...pages.map(page => h('a', {
      class: `btn ${page.id === current ? 'btn-primary' : 'btn-subtle'}`,
      attrs: { href: page.href, 'aria-current': page.id === current ? 'page' : undefined },
      text: t(page.label),
    })),
  );
}
