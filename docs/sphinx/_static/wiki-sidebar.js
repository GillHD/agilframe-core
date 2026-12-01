(() => {
    const sidebar = document.querySelector(".wy-menu-vertical");
    const scroller = sidebar?.closest(".wy-side-scroll");
    if (!sidebar || !scroller) return;

    const stateKey = "agilframe.wiki.sidebar";
    const revision = new URL(document.currentScript.src).searchParams.get("v");
    const revisionParam = "wiki-rev";
    const branches = new Map();
    const expanded = new Set();
    let scrollTop = 0;

    const pageUrl = new URL(location.href);
    if (pageUrl.searchParams.has(revisionParam)) {
        pageUrl.searchParams.delete(revisionParam);
        history.replaceState(history.state, "", pageUrl);
    }

    function restoreState() {
        try {
            const state = JSON.parse(sessionStorage.getItem(stateKey) || "null");
            expanded.clear();
            for (const key of state?.expanded || []) expanded.add(key);
            scrollTop = state?.scrollTop || 0;
        } catch {
            // The navigation remains usable when session storage is disabled.
        }
    }

    function saveState() {
        try {
            sessionStorage.setItem(stateKey, JSON.stringify({
                expanded: [...expanded],
                scrollTop: scroller.scrollTop
            }));
        } catch {
            // An unavailable storage area only affects persistence.
        }
    }

    function updateBranch(item, button, open) {
        item.toggleAttribute("data-wiki-open", open);
        button.textContent = open ? "−" : "+";
        button.setAttribute("aria-expanded", String(open));
    }

    for (const link of sidebar.querySelectorAll("li > a[href]")) {
        const href = link.getAttribute("href");
        const target = new URL(href, location.href);
        const pageLink = href === "#" || !target.hash;
        if (href === "#") target.hash = "";
        const item = link.parentElement;
        const children = item.querySelector(":scope > ul");
        item.classList.remove("current");
        item.removeAttribute("aria-expanded");
        link.classList.remove("current");
        link.removeAttribute("aria-expanded");
        if (target.origin !== location.origin) continue;

        if (revision && target.pathname !== location.pathname) {
            target.searchParams.set(revisionParam, revision);
        }
        link.href = target.href;
        if (pageLink && target.pathname === location.pathname) {
            link.setAttribute("aria-current", "page");
        } else if (target.hash && target.pathname === location.pathname && target.hash === location.hash) {
            link.setAttribute("aria-current", "location");
        }
        if (!children) continue;

        const key = target.pathname + target.hash;
        const button = document.createElement("button");
        button.type = "button";
        button.className = "wiki-disclosure";
        button.setAttribute("aria-label", `Подразделы «${link.textContent.trim()}»`);
        children.id = `wiki-branch-${branches.size}`;
        button.setAttribute("aria-controls", children.id);
        link.after(button);
        branches.set(key, { item, button });
        button.addEventListener("click", () => {
            if (expanded.has(key)) expanded.delete(key);
            else expanded.add(key);
            updateBranch(item, button, expanded.has(key));
            saveState();
        });
    }

    function refresh() {
        restoreState();
        for (const [key, { item, button }] of branches) {
            updateBranch(item, button, expanded.has(key));
        }
        scroller.scrollTop = scrollTop;
    }

    sidebar.classList.add("wiki-sidebar");
    refresh();
    sidebar.addEventListener("click", (event) => {
        const link = event.target.closest("a[href]");
        if (!link) return;
        saveState();
        if (link.pathname === location.pathname &&
            link.hash &&
            document.querySelector(".wy-nav-side.shift")) {
            document.querySelector(".wy-nav-top [data-toggle='wy-nav-top']")?.click();
        }
    });
    window.addEventListener("pageshow", (event) => {
        if (event.persisted) refresh();
    });
    window.addEventListener("hashchange", () => {
        sidebar.querySelector('[aria-current="location"]')?.removeAttribute("aria-current");
        if (!location.hash) return;
        const current = [...sidebar.querySelectorAll("li > a[href]")].find((link) => link.href === location.href);
        current?.setAttribute("aria-current", "location");
    });
})();
