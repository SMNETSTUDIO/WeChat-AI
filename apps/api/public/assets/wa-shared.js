/* Shared frontend security, theme, accessibility, and interaction helpers */
(function (global) {
  "use strict";

  const THEME_KEY = "wa_theme";
  const THEME_PREFS = ["system", "light", "dark"];
  const SAFE_DATA_IMAGE_RE = /^data:image\/(?:png|jpeg|jpg|gif|webp);base64,[A-Za-z0-9+/=\s]+$/i;
  const CSV_FORMULA_RE = /^[\s]*[=+\-@\t\r]/;

  function esc(val) {
    return String(val == null ? "" : val).replace(/[&<>"']/g, (ch) => {
      switch (ch) {
        case "&": return "&amp;";
        case "<": return "&lt;";
        case ">": return "&gt;";
        case '"': return "&quot;";
        case "'": return "&#39;";
        default: return ch;
      }
    });
  }

  function stripCtrl(raw) {
    return raw.replace(/[\u0000-\u001f\u007f]+/g, "").trim();
  }

  function safeHttpUrl(raw, fallback) {
    const fb = fallback === undefined ? "#" : fallback;
    if (typeof raw !== "string") return fb;
    const s = stripCtrl(raw);
    if (!s) return fb;
    if (s.startsWith("/") && !s.startsWith("//") && !s.includes("\\")) {
      return s;
    }
    try {
      const u = new URL(s, global.location ? global.location.origin : "https://local.invalid");
      if (u.protocol === "http:" || u.protocol === "https:") {
        return u.href;
      }
    } catch (_) {
      /* invalid */
    }
    return fb;
  }

  function safeMediaUrl(raw, fallback) {
    const fb = fallback === undefined ? "" : fallback;
    if (typeof raw !== "string") return fb;
    const s = stripCtrl(raw);
    if (!s) return fb;
    if (s.startsWith("/") && !s.startsWith("//") && !s.includes("\\")) {
      return s;
    }
    if (s.toLowerCase().startsWith("blob:")) {
      const origin = global.location && global.location.origin;
      if (origin && origin !== "null" && s.startsWith("blob:" + origin + "/")) {
        return s;
      }
      return fb;
    }
    if (SAFE_DATA_IMAGE_RE.test(s)) return s;
    try {
      const u = new URL(s, global.location ? global.location.origin : "https://local.invalid");
      if (u.protocol === "http:" || u.protocol === "https:") {
        return u.href;
      }
    } catch (_) {
      /* invalid */
    }
    return fb;
  }

  function csvEscape(val) {
    let s = val == null ? "" : String(val);
    if (CSV_FORMULA_RE.test(s)) {
      s = "'" + s;
    }
    if (/[",\r\n]/.test(s)) {
      return '"' + s.replace(/"/g, '""') + '"';
    }
    return s;
  }

  // ── 3-state theme controller (system / light / dark) ──
  const mediaDark =
    typeof global.matchMedia === "function"
      ? global.matchMedia("(prefers-color-scheme: dark)")
      : null;

  function getThemePref() {
    try {
      const saved = global.localStorage.getItem(THEME_KEY);
      if (saved === "light" || saved === "dark" || saved === "system") {
        return saved;
      }
    } catch (_) {
      /* ignore */
    }
    return "system";
  }

  function resolveTheme(pref) {
    if (pref === "light" || pref === "dark") return pref;
    return mediaDark && mediaDark.matches ? "dark" : "light";
  }

  const themeToggleButtons = new Set();

  function syncThemeButton(btn, pref, resolved) {
    if (!btn) return;
    btn.dataset.themeMode = pref;
    const labelMap = {
      system: "主题：跟随系统（点击切换为浅色）",
      light: "主题：浅色（点击切换为深色）",
      dark: "主题：深色（点击切换为跟随系统）",
    };
    const shortMap = {
      system: "系统",
      light: "浅色",
      dark: "深色",
    };
    const iconClass =
      pref === "light"
        ? "bi-sun"
        : pref === "dark"
          ? "bi-moon-stars"
          : "bi-circle-half";
    btn.setAttribute("title", labelMap[pref] || "切换主题");
    btn.setAttribute("aria-label", labelMap[pref] || "切换主题");
    const icon = btn.querySelector("i.bi");
    if (icon) {
      icon.classList.remove("bi-sun", "bi-sun-fill", "bi-moon", "bi-moon-fill", "bi-moon-stars", "bi-circle-half");
      icon.classList.add(iconClass);
    }
    const textEl = btn.querySelector("[data-theme-label]");
    if (textEl) {
      textEl.textContent = shortMap[pref] || resolved;
    }
  }

  function applyTheme(pref, persist) {
    const valid = pref === "light" || pref === "dark" || pref === "system" ? pref : "system";
    if (persist) {
      try {
        global.localStorage.setItem(THEME_KEY, valid);
      } catch (_) {
        /* ignore */
      }
    }
    const resolved = resolveTheme(valid);
    const root = global.document && global.document.documentElement;
    if (root) {
      root.dataset.theme = resolved;
      root.dataset.themePref = valid;
      root.style.colorScheme = resolved;
    }
    themeToggleButtons.forEach((btn) => syncThemeButton(btn, valid, resolved));
    return { pref: valid, theme: resolved };
  }

  function cycleTheme() {
    const cur = getThemePref();
    const next = THEME_PREFS[(THEME_PREFS.indexOf(cur) + 1) % THEME_PREFS.length];
    return applyTheme(next, true);
  }

  function initThemeToggle(target) {
    const el =
      typeof target === "string"
        ? global.document.querySelector(target)
        : target;
    if (!el) return null;
    if (!themeToggleButtons.has(el)) {
      themeToggleButtons.add(el);
      el.addEventListener("click", () => cycleTheme());
    }
    const pref = getThemePref();
    syncThemeButton(el, pref, resolveTheme(pref));
    return el;
  }

  if (mediaDark) {
    const onSysChange = () => {
      if (getThemePref() === "system") applyTheme("system", false);
    };
    if (typeof mediaDark.addEventListener === "function") {
      mediaDark.addEventListener("change", onSysChange);
    } else if (typeof mediaDark.addListener === "function") {
      mediaDark.addListener(onSysChange);
    }
  }

  // Apply immediately on script load to avoid theme flash
  applyTheme(getThemePref(), false);

  // ── IME-safe Enter helper ──
  function isImeEnter(e) {
    if (!e) return false;
    return e.key === "Enter" && !e.isComposing && e.keyCode !== 229;
  }

  // ── Double-click / busy guard ──
  async function withBusy(btn, fn) {
    if (btn && btn.dataset && btn.dataset.waBusy === "1") return undefined;
    const prevDisabled = btn ? Boolean(btn.disabled) : false;
    if (btn) {
      if (btn.dataset) btn.dataset.waBusy = "1";
      btn.setAttribute("aria-busy", "true");
      if ("disabled" in btn) btn.disabled = true;
    }
    try {
      return await fn();
    } finally {
      if (btn) {
        if (btn.dataset) delete btn.dataset.waBusy;
        btn.removeAttribute("aria-busy");
        if ("disabled" in btn) btn.disabled = prevDisabled;
      }
    }
  }

  // ── Centralized modal stack (Escape closes topmost + restores focus) ──
  const stack = [];
  let keyBound = false;

  function ensureModalKeyListener() {
    if (keyBound || !global.document) return;
    keyBound = true;
    global.document.addEventListener("keydown", (e) => {
      if (e.key !== "Escape" || !stack.length) return;
      const top = stack[stack.length - 1];
      if (!top) return;
      e.preventDefault();
      e.stopPropagation();
      try {
        top.closeFn();
      } catch (_) {
        /* ignore */
      }
    });
  }

  const waModalStack = {
    push(id, closeFn, triggerEl) {
      ensureModalKeyListener();
      const idx = stack.findIndex((item) => item.id === id);
      if (idx >= 0) stack.splice(idx, 1);
      stack.push({
        id,
        closeFn,
        triggerEl: triggerEl || (global.document ? global.document.activeElement : null),
      });
    },
    pop(id) {
      const idx = stack.findIndex((item) => item.id === id);
      if (idx < 0) return;
      const [removed] = stack.splice(idx, 1);
      if (
        removed &&
        removed.triggerEl &&
        typeof removed.triggerEl.focus === "function" &&
        (!global.document || global.document.contains(removed.triggerEl))
      ) {
        try {
          removed.triggerEl.focus();
        } catch (_) {
          /* ignore */
        }
      }
    },
    has(id) {
      return stack.some((item) => item.id === id);
    },
    top() {
      return stack.length ? stack[stack.length - 1].id : null;
    },
  };

  let dialogSeq = 0;

  function openDialog(opts) {
    return new Promise((resolve) => {
      const id = "wa_dlg_" + ++dialogSeq;
      const triggerEl = global.document.activeElement;
      const backdrop = global.document.createElement("div");
      backdrop.className = "wa-dialog-backdrop";
      backdrop.setAttribute("role", "presentation");

      const box = global.document.createElement("div");
      box.className = "wa-dialog";
      box.setAttribute("role", "dialog");
      box.setAttribute("aria-modal", "true");
      box.setAttribute("aria-labelledby", id + "_title");
      box.setAttribute("aria-describedby", id + "_msg");

      const titleEl = global.document.createElement("h3");
      titleEl.className = "wa-dialog-title";
      titleEl.id = id + "_title";
      titleEl.textContent = opts.title || (opts.kind === "prompt" ? "请输入" : "确认操作");

      const msgEl = global.document.createElement("p");
      msgEl.className = "wa-dialog-msg";
      msgEl.id = id + "_msg";
      msgEl.textContent = opts.message || "";

      box.appendChild(titleEl);
      if (opts.message) box.appendChild(msgEl);

      let inputEl = null;
      if (opts.kind === "prompt") {
        inputEl = global.document.createElement("input");
        inputEl.type = opts.inputType || "text";
        inputEl.className = "wa-dialog-input";
        inputEl.value = opts.defaultValue == null ? "" : String(opts.defaultValue);
        if (opts.placeholder) inputEl.placeholder = opts.placeholder;
        box.appendChild(inputEl);
      }

      const actions = global.document.createElement("div");
      actions.className = "wa-dialog-actions";

      const cancelBtn = global.document.createElement("button");
      cancelBtn.type = "button";
      cancelBtn.className = "wa-dialog-btn";
      cancelBtn.textContent = opts.cancelText || "取消";

      const okBtn = global.document.createElement("button");
      okBtn.type = "button";
      okBtn.className =
        "wa-dialog-btn " + (opts.danger ? "wa-dialog-danger" : "wa-dialog-btn-primary");
      okBtn.textContent = opts.okText || "确定";

      actions.appendChild(cancelBtn);
      actions.appendChild(okBtn);
      box.appendChild(actions);
      backdrop.appendChild(box);
      global.document.body.appendChild(backdrop);

      let settled = false;
      const close = (result) => {
        if (settled) return;
        settled = true;
        backdrop.remove();
        waModalStack.pop(id);
        resolve(result);
      };

      waModalStack.push(
        id,
        () => close(opts.kind === "prompt" ? null : false),
        triggerEl,
      );

      cancelBtn.addEventListener("click", () =>
        close(opts.kind === "prompt" ? null : false),
      );
      okBtn.addEventListener("click", () =>
        close(opts.kind === "prompt" ? inputEl.value : true),
      );
      backdrop.addEventListener("click", (e) => {
        if (e.target === backdrop) {
          close(opts.kind === "prompt" ? null : false);
        }
      });

      box.addEventListener("keydown", (e) => {
        if (e.key === "Tab") {
          const focusables = [inputEl, cancelBtn, okBtn].filter(Boolean);
          const idx = focusables.indexOf(global.document.activeElement);
          if (e.shiftKey) {
            if (idx <= 0) {
              e.preventDefault();
              focusables[focusables.length - 1].focus();
            }
          } else if (idx === focusables.length - 1) {
            e.preventDefault();
            focusables[0].focus();
          }
        } else if (opts.kind === "prompt" && isImeEnter(e) && e.target === inputEl) {
          e.preventDefault();
          close(inputEl.value);
        }
      });

      setTimeout(() => {
        try {
          if (inputEl) {
            inputEl.focus();
            inputEl.select();
          } else if (opts.danger) {
            cancelBtn.focus();
          } else {
            okBtn.focus();
          }
        } catch (_) {
          /* ignore */
        }
      }, 0);
    });
  }

  function waConfirm(optsOrMsg) {
    const opts =
      typeof optsOrMsg === "string"
        ? { message: optsOrMsg }
        : Object.assign({}, optsOrMsg);
    return openDialog(Object.assign({ kind: "confirm" }, opts));
  }

  function waPrompt(optsOrMsg, defaultValue) {
    const opts =
      typeof optsOrMsg === "string"
        ? { message: optsOrMsg, defaultValue }
        : Object.assign({}, optsOrMsg);
    return openDialog(Object.assign({ kind: "prompt" }, opts));
  }

  // ── Pointer-driven dynamic glass (clamped [0, 1], rAF-throttled) ──
  function initDynamicGlass(selector) {
    if (!global.document || typeof global.requestAnimationFrame !== "function") {
      return;
    }
    if (
      mediaDark &&
      typeof global.matchMedia === "function" &&
      (global.matchMedia("(prefers-reduced-motion: reduce)").matches ||
        global.matchMedia("(pointer: coarse)").matches)
    ) {
      return;
    }
    const nodes = Array.from(
      global.document.querySelectorAll(selector || ".glass-dynamic, .glass-sheen"),
    );
    if (!nodes.length) return;
    let rafId = 0;
    let pendingTarget = null;
    let pendingX = 0;
    let pendingY = 0;

    const flush = () => {
      rafId = 0;
      const el = pendingTarget;
      if (!el) return;
      const rect = el.getBoundingClientRect();
      if (rect.width <= 0 || rect.height <= 0) return;
      const gx = Math.max(0, Math.min(1, (pendingX - rect.left) / rect.width));
      const gy = Math.max(0, Math.min(1, (pendingY - rect.top) / rect.height));
      el.style.setProperty("--gx", gx.toFixed(3));
      el.style.setProperty("--gy", gy.toFixed(3));
    };

    for (const el of nodes) {
      if (el.dataset && el.dataset.waGlassBound === "1") continue;
      if (el.dataset) el.dataset.waGlassBound = "1";
      el.addEventListener(
        "pointermove",
        (e) => {
          pendingTarget = el;
          pendingX = e.clientX;
          pendingY = e.clientY;
          if (!rafId) rafId = global.requestAnimationFrame(flush);
        },
        { passive: true },
      );
    }
  }

  global.WA = {
    esc,
    safeHttpUrl,
    safeMediaUrl,
    csvEscape,
    getThemePref,
    applyTheme,
    cycleTheme,
    initThemeToggle,
    isImeEnter,
    withBusy,
    waModalStack,
    waConfirm,
    waPrompt,
    initDynamicGlass,
  };
})(window);
