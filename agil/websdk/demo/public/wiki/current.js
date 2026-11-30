export function trackCurrentWikiLocation(navigation, main) {
  const header = document.querySelector('.site-header');
  let links = [];
  let requestedTarget;
  let frame = 0;

  function findTarget(hash) {
    if (!hash) return null;
    try {
      const target = document.getElementById(decodeURIComponent(hash.slice(1)));
      return target && main.contains(target) ? target : null;
    } catch {
      return null;
    }
  }

  function markSection(active) {
    for (const entry of links) {
      const isCurrent = entry.link.getAttribute('aria-current') === 'location';
      if (entry === active && !isCurrent) entry.link.setAttribute('aria-current', 'location');
      if (entry !== active && isCurrent) entry.link.removeAttribute('aria-current');
    }
    if (!active || navigation.contains(document.activeElement)) return;
    if (navigation.scrollHeight <= navigation.clientHeight) return;
    const bounds = navigation.getBoundingClientRect();
    const linkBounds = active.link.getBoundingClientRect();
    if (linkBounds.top < bounds.top) navigation.scrollTop += linkBounds.top - bounds.top;
    else if (linkBounds.bottom > bounds.bottom) navigation.scrollTop += linkBounds.bottom - bounds.bottom;
  }

  function updateFromScroll() {
    const scroller = document.scrollingElement;
    const atEnd = scroller?.scrollTop > 0 && scroller.scrollHeight - scroller.clientHeight - scroller.scrollTop <= 1;
    const headerBottom = header && getComputedStyle(header).position === 'sticky'
      ? Math.max(0, header.getBoundingClientRect().bottom) : 0;
    if (requestedTarget) {
      const top = requestedTarget.target.getBoundingClientRect().top;
      const scrollMargin = Number.parseFloat(getComputedStyle(requestedTarget.target).scrollMarginTop) || 0;
      if (Math.abs(top - scrollMargin) <= 2 || (atEnd && top >= headerBottom && top < innerHeight)) {
        markSection(requestedTarget);
        return;
      }
      requestedTarget = undefined;
    }
    const readingLine = headerBottom + 32;
    let active;
    for (const entry of links) {
      const top = entry.target.getBoundingClientRect().top;
      if (top <= readingLine || (atEnd && top < innerHeight)) active = entry;
      else break;
    }
    markSection(active);
  }

  function scheduleScrollUpdate() {
    if (frame) return;
    frame = requestAnimationFrame(() => {
      frame = 0;
      updateFromScroll();
    });
  }

  function updateFromFragment() {
    const target = findTarget(location.hash);
    const exact = links.find(entry => entry.target === target);
    const container = target?.closest('section[id]');
    requestedTarget = exact ?? links.find(entry => entry.target === container);
    if (requestedTarget) markSection(requestedTarget);
    else updateFromScroll();
  }

  function refresh() {
    const group = navigation.querySelector('[data-wiki-article-current]');
    const byTarget = new Map();
    for (const link of (group ?? navigation).querySelectorAll('a[href]')) {
      const target = link.origin === location.origin && link.pathname === location.pathname
        ? findTarget(link.hash) : null;
      if (target && !byTarget.has(target)) byTarget.set(target, link);
    }
    links = [...main.querySelectorAll('[id]')]
      .filter(target => byTarget.has(target))
      .map(target => ({ link: byTarget.get(target), target }));
    updateFromFragment();
  }

  refresh();
  const contentChanges = new MutationObserver(refresh);
  contentChanges.observe(navigation, { childList: true, subtree: true });
  contentChanges.observe(main, { childList: true, subtree: true });
  window.addEventListener('hashchange', updateFromFragment);
  window.addEventListener('popstate', updateFromFragment);
  window.addEventListener('scroll', scheduleScrollUpdate, { passive: true });
  window.addEventListener('resize', scheduleScrollUpdate, { passive: true });
  return scheduleScrollUpdate;
}
