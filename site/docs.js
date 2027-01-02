(function () {
  "use strict";

  const DATA = window.WECHAT_AI_DOCS;
  if (!DATA || !Array.isArray(DATA.docs) || !DATA.docs.length) return;

  const DOC_BY_SLUG = new Map(DATA.docs.map((d) => [d.slug, d]));
  const CAT_BY_ID = new Map(DATA.categories.map((c) => [c.id, c]));

  const UI_I18N = {
    zh: {
      pageSuffix: "WeChat-AI 文档中心",
      ecoMeta: `v${DATA.version} · 文档中心`,
      navHome: "概览",
      navArch: "架构与存储",
      navDeploy: "快速部署",
      navDocs: "文档中心",
      navContact: "合作与社区",
      searchPlaceholder: "搜索文档、环境变量、API...",
      noResults: "未找到匹配的文档",
      viewSource: "查看源文件",
      onThisPage: "本页目录",
      prevLabel: "← 上一篇",
      nextLabel: "下一篇 →",
      copyLabel: "复制",
      copiedLabel: "已复制",
      footerSub: "自托管微信角色扮演对话服务 · Apache-2.0 with Commons Clause",
      securityLink: "安全策略",
      langBtn: "EN",
    },
    en: {
      pageSuffix: "WeChat-AI Docs",
      ecoMeta: `v${DATA.version} · Docs`,
      navHome: "Overview",
      navArch: "Architecture",
      navDeploy: "Deploy",
      navDocs: "Docs",
      navContact: "Contact",
      searchPlaceholder: "Search docs, env vars, APIs...",
      noResults: "No matching documents",
      viewSource: "View Source",
      onThisPage: "On This Page",
      prevLabel: "← Previous",
      nextLabel: "Next →",
      copyLabel: "Copy",
      copiedLabel: "Copied",
      footerSub: "Self-hosted WeChat roleplay chatbot · Apache-2.0 with Commons Clause",
      securityLink: "Security",
      langBtn: "中",
    },
  };

  let currentLang = document.documentElement.getAttribute("data-lang") === "en" ? "en" : "zh";
  let currentSlug = DATA.docs[0].slug;
  let searchQuery = "";
  let scrollObserver = null;

  const $ = (id) => document.getElementById(id);

  function t(key) {
    return (UI_I18N[currentLang] && UI_I18N[currentLang][key]) || UI_I18N.zh[key] || key;
  }

  function applyTheme(theme) {
    document.documentElement.setAttribute("data-theme", theme);
    const meta = $("themeColor");
    if (meta) meta.setAttribute("content", theme === "dark" ? "#000000" : "#fbfbfd");
    try {
      localStorage.setItem("smnet_theme", theme);
      localStorage.setItem("wa_site_theme", theme);
    } catch (_) {}
  }

  function applyChromeTranslations() {
    document.documentElement.setAttribute("data-lang", currentLang);
    document.documentElement.lang = currentLang === "en" ? "en" : "zh-CN";
    const eco = $("docsEcoMeta");
    if (eco) eco.textContent = t("ecoMeta");
    const langToggle = $("langToggle");
    if (langToggle) langToggle.textContent = t("langBtn");
    const input = $("docsSearchInput");
    if (input) input.placeholder = t("searchPlaceholder");
    document.querySelectorAll("[data-docs-i18n]").forEach((el) => {
      const k = el.getAttribute("data-docs-i18n");
      if (k) el.textContent = t(k);
    });
    document.querySelectorAll(".doc-copy-label").forEach((el) => {
      const btn = el.closest(".doc-copy-btn");
      if (btn && !btn.classList.contains("is-copied")) {
        el.textContent = t("copyLabel");
      }
    });
  }

  function parseHash() {
    const raw = (window.location.hash || "").replace(/^#/, "").trim();
    if (!raw) return { slug: DATA.docs[0].slug, anchor: "" };
    const sepIdx = raw.indexOf("--");
    if (sepIdx !== -1) {
      const slug = raw.slice(0, sepIdx);
      const anchor = decodeURIComponent(raw.slice(sepIdx + 2));
      return { slug: DOC_BY_SLUG.has(slug) ? slug : DATA.docs[0].slug, anchor };
    }
    if (DOC_BY_SLUG.has(raw)) return { slug: raw, anchor: "" };
    return { slug: DATA.docs[0].slug, anchor: "" };
  }

  function extractSnippet(doc, q) {
    const hay = doc.searchText || "";
    const lower = hay.toLowerCase();
    const idx = lower.indexOf(q);
    if (idx === -1) return "";
    const start = Math.max(0, idx - 26);
    const end = Math.min(hay.length, idx + q.length + 52);
    const prefix = start > 0 ? "…" : "";
    const suffix = end < hay.length ? "…" : "";
    return `${prefix}${hay.slice(start, end).trim()}${suffix}`;
  }

  function renderSidebar() {
    const nav = $("docsNav");
    if (!nav) return;
    const q = searchQuery.trim().toLowerCase();
    const clearBtn = $("docsSearchClear");
    const kbd = $("docsSearchKbd");
    if (clearBtn) clearBtn.hidden = !q;
    if (kbd) kbd.hidden = Boolean(q);

    nav.innerHTML = "";
    let totalRendered = 0;

    DATA.categories.forEach((cat) => {
      const docs = DATA.docs.filter((doc) => {
        if (doc.category !== cat.id) return false;
        if (!q) return true;
        const fields = [
          doc.title,
          doc.labelZh,
          doc.labelEn,
          doc.summaryZh,
          doc.summaryEn,
          doc.path,
          doc.searchText,
        ];
        return fields.some((f) => String(f || "").toLowerCase().includes(q));
      });
      if (!docs.length) return;
      totalRendered += docs.length;

      const group = document.createElement("div");
      group.className = "docs-nav-group";

      const label = document.createElement("div");
      label.className = "docs-nav-label";
      label.textContent = currentLang === "en" ? cat.en : cat.zh;
      group.appendChild(label);

      docs.forEach((doc) => {
        const a = document.createElement("a");
        a.className = "docs-nav-link" + (doc.slug === currentSlug ? " is-active" : "");
        a.href = `#${doc.slug}`;
        if (doc.slug === currentSlug) a.setAttribute("aria-current", "page");

        const titleSpan = document.createElement("span");
        titleSpan.textContent = currentLang === "en" ? doc.labelEn : doc.labelZh;
        a.appendChild(titleSpan);

        if (q) {
          const snip = extractSnippet(doc, q);
          if (snip) {
            const snipEl = document.createElement("span");
            snipEl.className = "docs-nav-snippet";
            snipEl.textContent = snip;
            a.appendChild(snipEl);
          }
        }

        a.addEventListener("click", () => closeMobileSidebar());
        group.appendChild(a);
      });

      nav.appendChild(group);
    });

    if (!totalRendered) {
      const empty = document.createElement("div");
      empty.className = "docs-nav-empty";
      empty.textContent = t("noResults");
      nav.appendChild(empty);
    }
  }

  function renderToc(doc) {
    const tocEl = $("docsToc");
    if (!tocEl) return;
    tocEl.innerHTML = "";

    const rail = tocEl.closest(".docs-toc-rail");
    if (!doc.toc || !doc.toc.length) {
      if (rail) rail.style.visibility = "hidden";
      return;
    }
    if (rail) rail.style.visibility = "visible";

    doc.toc.forEach((item) => {
      const a = document.createElement("a");
      a.className = "docs-toc-link" + (item.level >= 3 ? " is-sub" : "");
      a.href = `#${doc.slug}--${encodeURIComponent(item.id)}`;
      a.dataset.headingId = item.id;
      a.textContent = item.text;
      tocEl.appendChild(a);
    });

    initScrollSpy();
  }

  function initScrollSpy() {
    if (scrollObserver) {
      scrollObserver.disconnect();
      scrollObserver = null;
    }
    const content = $("docContent");
    const links = Array.from(document.querySelectorAll(".docs-toc-link"));
    if (!content || !links.length) return;

    const headings = links
      .map((l) => content.querySelector(`[id="${CSS.escape(l.dataset.headingId)}"]`))
      .filter(Boolean);
    if (!headings.length) return;

    const setActive = (id) => {
      links.forEach((l) => l.classList.toggle("is-active", l.dataset.headingId === id));
    };
    setActive(headings[0].id);

    if ("IntersectionObserver" in window) {
      const visible = new Set();
      scrollObserver = new IntersectionObserver(
        (entries) => {
          entries.forEach((entry) => {
            if (entry.isIntersecting) visible.add(entry.target.id);
            else visible.delete(entry.target.id);
          });
          const firstVisible = headings.find((h) => visible.has(h.id));
          if (firstVisible) {
            setActive(firstVisible.id);
          } else {
            const pivot = window.scrollY + 120;
            let best = headings[0].id;
            headings.forEach((h) => {
              if (h.getBoundingClientRect().top + window.scrollY <= pivot) best = h.id;
            });
            setActive(best);
          }
        },
        { rootMargin: "-68px 0px -65% 0px", threshold: 0 },
      );
      headings.forEach((h) => scrollObserver.observe(h));
    }
  }

  function renderPager(doc) {
    const pager = $("docPager");
    if (!pager) return;
    pager.innerHTML = "";
    const idx = DATA.docs.findIndex((d) => d.slug === doc.slug);
    const prev = idx > 0 ? DATA.docs[idx - 1] : null;
    const next = idx >= 0 && idx < DATA.docs.length - 1 ? DATA.docs[idx + 1] : null;

    if (prev) {
      const a = document.createElement("a");
      a.className = "doc-pager-card";
      a.href = `#${prev.slug}`;
      a.innerHTML =
        `<span class="doc-pager-dir">${t("prevLabel")}</span>` +
        `<span class="doc-pager-title"></span>`;
      a.querySelector(".doc-pager-title").textContent =
        currentLang === "en" ? prev.labelEn : prev.labelZh;
      pager.appendChild(a);
    }

    if (next) {
      const a = document.createElement("a");
      a.className = "doc-pager-card is-next";
      a.href = `#${next.slug}`;
      a.innerHTML =
        `<span class="doc-pager-dir">${t("nextLabel")}</span>` +
        `<span class="doc-pager-title"></span>`;
      a.querySelector(".doc-pager-title").textContent =
        currentLang === "en" ? next.labelEn : next.labelZh;
      pager.appendChild(a);
    }
  }

  async function copyText(text) {
    try {
      if (navigator.clipboard && window.isSecureContext) {
        await navigator.clipboard.writeText(text);
        return true;
      }
    } catch (_) {}
    try {
      const ta = document.createElement("textarea");
      ta.value = text;
      ta.setAttribute("readonly", "");
      ta.style.position = "fixed";
      ta.style.opacity = "0";
      document.body.appendChild(ta);
      ta.select();
      const ok = document.execCommand("copy");
      document.body.removeChild(ta);
      return ok;
    } catch (_) {
      return false;
    }
  }

  function wireCopyButtons() {
    document.querySelectorAll("#docContent .doc-copy-btn").forEach((btn) => {
      const label = btn.querySelector(".doc-copy-label");
      if (label) label.textContent = t("copyLabel");
      btn.addEventListener("click", async () => {
        const card = btn.closest(".doc-code-card");
        const codeEl = card && card.querySelector("pre code");
        if (!codeEl) return;
        const ok = await copyText(codeEl.textContent || "");
        if (!ok) return;
        btn.classList.add("is-copied");
        if (label) label.textContent = t("copiedLabel");
        window.setTimeout(() => {
          btn.classList.remove("is-copied");
          if (label) label.textContent = t("copyLabel");
        }, 1600);
      });
    });
  }

  function renderDoc(slug, anchor) {
    const doc = DOC_BY_SLUG.get(slug) || DATA.docs[0];
    currentSlug = doc.slug;
    const cat = CAT_BY_ID.get(doc.category);

    $("docCategory").textContent = cat ? (currentLang === "en" ? cat.en : cat.zh) : "";
    $("docPath").textContent = doc.path;
    $("docGithubLink").href = doc.githubUrl;
    $("docTitle").textContent = doc.title;
    $("docSummary").textContent = currentLang === "en" ? doc.summaryEn : doc.summaryZh;
    $("docContent").innerHTML = doc.html;
    document.title = `${doc.title} — ${t("pageSuffix")}`;

    wireCopyButtons();
    renderSidebar();
    renderToc(doc);
    renderPager(doc);

    if (anchor) {
      window.requestAnimationFrame(() => {
        const target = $("docContent").querySelector(`[id="${CSS.escape(anchor)}"]`);
        if (target) target.scrollIntoView({ behavior: "auto", block: "start" });
      });
    } else {
      window.scrollTo({ top: 0, behavior: "auto" });
    }
  }

  function closeMobileSidebar() {
    const sidebar = $("docsSidebar");
    const backdrop = $("docsBackdrop");
    const btn = $("docsMenuBtn");
    if (sidebar) sidebar.classList.remove("is-open");
    if (backdrop) backdrop.classList.remove("is-open");
    if (btn) btn.setAttribute("aria-expanded", "false");
  }

  function bindEvents() {
    $("themeToggle").addEventListener("click", () => {
      const cur = document.documentElement.getAttribute("data-theme");
      applyTheme(cur === "dark" ? "light" : "dark");
    });

    $("langToggle").addEventListener("click", () => {
      currentLang = currentLang === "en" ? "zh" : "en";
      try {
        localStorage.setItem("smnet_lang", currentLang);
        localStorage.setItem("wa_site_lang", currentLang);
      } catch (_) {}
      applyChromeTranslations();
      renderDoc(currentSlug, "");
    });

    const input = $("docsSearchInput");
    input.addEventListener("input", () => {
      searchQuery = input.value;
      renderSidebar();
    });

    $("docsSearchClear").addEventListener("click", () => {
      searchQuery = "";
      input.value = "";
      renderSidebar();
      input.focus();
    });

    window.addEventListener("keydown", (e) => {
      if ((e.key === "/" && document.activeElement !== input) || ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "k")) {
        const tag = (document.activeElement && document.activeElement.tagName) || "";
        if (tag === "INPUT" || tag === "TEXTAREA") return;
        e.preventDefault();
        input.focus();
      } else if (e.key === "Escape") {
        closeMobileSidebar();
      }
    });

    $("docsMenuBtn").addEventListener("click", () => {
      const sidebar = $("docsSidebar");
      const backdrop = $("docsBackdrop");
      const btn = $("docsMenuBtn");
      const open = !sidebar.classList.contains("is-open");
      sidebar.classList.toggle("is-open", open);
      backdrop.classList.toggle("is-open", open);
      btn.setAttribute("aria-expanded", open ? "true" : "false");
    });

    $("docsBackdrop").addEventListener("click", closeMobileSidebar);

    window.addEventListener("hashchange", () => {
      const { slug, anchor } = parseHash();
      if (slug !== currentSlug) {
        renderDoc(slug, anchor);
      } else if (anchor) {
        const target = $("docContent").querySelector(`[id="${CSS.escape(anchor)}"]`);
        if (target) target.scrollIntoView({ behavior: "smooth", block: "start" });
      }
    });

    const header = $("site-header");
    window.addEventListener(
      "scroll",
      () => {
        if (header) header.classList.toggle("is-scrolled", window.scrollY > 24);
      },
      { passive: true },
    );
  }

  applyChromeTranslations();
  const initial = parseHash();
  renderDoc(initial.slug, initial.anchor);
  bindEvents();
})();
