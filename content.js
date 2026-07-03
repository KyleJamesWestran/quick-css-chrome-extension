// Quick CSS Inspector — content script.
// Stays dormant until the background worker sends a TOGGLE message.
// Guard against double-injection (manifest load + programmatic insert).

(() => {
  if (window.__qcssLoaded) return;
  window.__qcssLoaded = true;

  let active = false;
  let highlight = null;
  let panel = null;
  let boxOverlay = null; // box-model visualization (margin/border/padding/content)
  let boxModel = false; // toggle: draw the box-model regions + size labels
  let lastEl = null;
  let mouseX = 0;
  let mouseY = 0;
  let ruleCache = null; // flattened CSSStyleRules, built when inspection starts
  let pinned = false; // clicked an element: tracking paused, panel interactive
  let pinnedEl = null;
  let editing = false; // an inline value editor is currently open
  let rightAltDown = false; // tracked for the Right Alt + I toggle shortcut

  // Restore the box-model toggle from a previous session (best-effort).
  try {
    chrome.storage?.local?.get("qcssBoxModel", (r) => {
      boxModel = !!r?.qcssBoxModel;
    });
  } catch {
    /* storage unavailable — default to off */
  }

  // Properties to display, grouped. [label, cssProp, isColor]
  const PROPS = [
    ["color", "color", true],
    ["background", "background-color", true],
    ["font-size", "font-size", false],
    ["font-weight", "font-weight", false],
    ["font-family", "font-family", false],
    ["line-height", "line-height", false],
    ["border", "border", false, computedBorder],
    ["border-radius", "border-radius", false],
    ["box-shadow", "box-shadow", false],
    ["padding", "padding", false],
    ["margin", "margin", false],
    ["display", "display", false],
    ["opacity", "opacity", false],
  ];

  function ensureUI() {
    if (highlight) return;
    highlight = document.createElement("div");
    highlight.className = "qcss-highlight";
    // Box-model overlay: a full-viewport, click-through layer we paint the
    // margin/border/padding/content regions into. Sits below the panel.
    boxOverlay = document.createElement("div");
    boxOverlay.className = "qcss-boxmodel";
    panel = document.createElement("div");
    panel.className = "qcss-panel";
    panel.addEventListener("click", onPanelClick);
    document.documentElement.append(highlight, boxOverlay, panel);
  }

  function destroyUI() {
    highlight?.remove();
    boxOverlay?.remove();
    panel?.remove();
    highlight = boxOverlay = panel = lastEl = null;
  }

  // Collapse the four border-* shorthands when they're identical, else show "mixed".
  function computedBorder(cs) {
    const w = cs.borderTopWidth;
    if (w === "0px") return "none";
    const sides = ["Top", "Right", "Bottom", "Left"].map(
      (s) => `${cs["border" + s + "Width"]} ${cs["border" + s + "Style"]} ${cs["border" + s + "Color"]}`
    );
    return sides.every((s) => s === sides[0]) ? sides[0] : "mixed";
  }

  function elementLabel(el) {
    let s = el.tagName.toLowerCase();
    if (el.id) s += `#${el.id}`;
    if (el.classList.length) s += "." + [...el.classList].join(".");
    return s;
  }

  function rgbToHex(rgb) {
    const m = rgb.match(/rgba?\(([^)]+)\)/);
    if (!m) return null;
    const [r, g, b, a] = m[1].split(",").map((n) => parseFloat(n));
    if (a !== undefined && a < 1) return null; // keep rgba string when transparent
    const hex = (n) => Math.round(n).toString(16).padStart(2, "0");
    return `#${hex(r)}${hex(g)}${hex(b)}`;
  }

  // --- CSS custom property (variable) detection -----------------------------
  // getComputedStyle gives only resolved values, so to recover that a declaration
  // used var(--x) we read the actual CSS source: inline styles + matched rules.

  // Flatten every reachable CSSStyleRule, descending into @media/@supports (only
  // when their condition currently matches) and CSS nesting. Cross-origin sheets
  // throw on .cssRules — skip those.
  function collectStyleRules() {
    const out = [];
    const walk = (rules) => {
      for (const rule of rules) {
        if (rule.selectorText && rule.style) out.push(rule);
        if (rule.cssRules) {
          if (rule.conditionText) {
            try {
              if (!matchMedia(rule.conditionText).matches) continue;
            } catch {}
          }
          walk(rule.cssRules);
        }
      }
    };
    for (const sheet of document.styleSheets) {
      try {
        walk(sheet.cssRules);
      } catch {
        /* cross-origin stylesheet — not readable */
      }
    }
    return out;
  }

  // Rough CSS specificity for one (comma-split) selector: [id, class, type].
  function specificity(sel) {
    const ids = (sel.match(/#[\w-]+/g) || []).length;
    const classes =
      (sel.match(/\.[\w-]+/g) || []).length +
      (sel.match(/\[[^\]]+\]/g) || []).length +
      (sel.match(/:(?!:)[\w-]+/g) || []).length;
    const types =
      (sel.match(/(^|[\s>+~])[a-z][\w-]*/gi) || []).length + (sel.match(/::[\w-]+/g) || []).length;
    return ids * 10000 + classes * 100 + types;
  }

  // Split a declaration block's cssText into [prop, value] pairs, respecting
  // parentheses and quotes. We parse cssText (not the indexed longhand list)
  // because a shorthand containing var() — e.g. `padding: var(--pad)` — is stored
  // as a pending substitution on the shorthand, so its longhands read back empty.
  function declarations(cssText) {
    const out = [];
    let depth = 0;
    let quote = null;
    let buf = "";
    const flush = () => {
      const i = buf.indexOf(":");
      if (i > 0) out.push([buf.slice(0, i).trim().toLowerCase(), buf.slice(i + 1).trim()]);
      buf = "";
    };
    for (const ch of cssText) {
      if (quote) {
        buf += ch;
        if (ch === quote) quote = null;
        continue;
      }
      if (ch === '"' || ch === "'") quote = ch;
      else if (ch === "(") depth++;
      else if (ch === ")") depth = Math.max(0, depth - 1);
      if (ch === ";" && depth === 0) {
        flush();
        continue;
      }
      buf += ch;
    }
    flush();
    return out;
  }

  // Returns { cssProp: ["--name", ...] } for declarations that win the cascade
  // (by specificity, then source order) and use var(). Inline styles win outright.
  function findVars(el) {
    if (!ruleCache) ruleCache = collectStyleRules();
    const best = {}; // prop -> { spec, order, raw }
    const consider = (prop, raw, spec, order) => {
      if (!raw || !raw.includes("var(")) return;
      const cur = best[prop];
      if (!cur || spec > cur.spec || (spec === cur.spec && order >= cur.order)) {
        best[prop] = { spec, order, raw };
      }
    };

    for (const [p, raw] of declarations(el.style.cssText)) consider(p, raw, Infinity, Infinity);

    ruleCache.forEach((rule, i) => {
      let spec = -1;
      let matched = false;
      for (const part of rule.selectorText.split(",")) {
        const p = part.trim();
        try {
          if (el.matches(p)) {
            matched = true;
            spec = Math.max(spec, specificity(p));
          }
        } catch {
          /* pseudo-element selectors (e.g. ::before) throw — ignore */
        }
      }
      if (!matched) return;
      for (const [p, raw] of declarations(rule.style.cssText)) consider(p, raw, spec, i);
    });

    const out = {};
    for (const p in best) {
      const raw = best[p].raw;
      const names = [...raw.matchAll(/var\(\s*(--[\w-]+)/g)].map((m) => m[1]);
      if (names.length) out[p] = { names, raw };
    }
    return out;
  }

  // Which raw properties to consult for a given displayed row.
  const VAR_ALIASES = {
    "background-color": ["background-color", "background"],
    border: ["border", "border-color", "border-top-color", "border-width", "border-style"],
  };
  function varsForRow(map, prop) {
    const keys = VAR_ALIASES[prop] || [prop];
    const names = [];
    for (const k of keys) {
      if (map[k]) for (const n of map[k].names) if (!names.includes(n)) names.push(n);
    }
    return names;
  }

  // The value to pre-fill the editor with: the raw source (so `var(--pad-lg)` is
  // editable as such) when this row used a variable, otherwise null.
  function rawForRow(map, prop) {
    const keys = VAR_ALIASES[prop] || [prop];
    for (const k of keys) if (map[k]) return map[k].raw;
    return null;
  }

  // --- Box-model overlay ----------------------------------------------------

  const pxNum = (v) => Math.round(parseFloat(v)) || 0;

  function clearBoxModel() {
    if (boxOverlay) {
      boxOverlay.style.display = "none";
      boxOverlay.innerHTML = "";
    }
  }

  // Paint the margin / border / padding / content regions of `el` (DevTools
  // style) into boxOverlay, each labelled with its pixel size. Coordinates are
  // viewport-relative; the overlay is a fixed inset:0 layer.
  function renderBoxModel(el, rect) {
    const cs = getComputedStyle(el);
    const m = { t: pxNum(cs.marginTop), r: pxNum(cs.marginRight), b: pxNum(cs.marginBottom), l: pxNum(cs.marginLeft) };
    const bd = { t: pxNum(cs.borderTopWidth), r: pxNum(cs.borderRightWidth), b: pxNum(cs.borderBottomWidth), l: pxNum(cs.borderLeftWidth) };
    const p = { t: pxNum(cs.paddingTop), r: pxNum(cs.paddingRight), b: pxNum(cs.paddingBottom), l: pxNum(cs.paddingLeft) };

    // Border box (what getBoundingClientRect gives us).
    const bx = rect.left, by = rect.top, bw = rect.width, bh = rect.height;
    // Padding box = border box minus border widths.
    const px = bx + bd.l, py = by + bd.t, pw = bw - bd.l - bd.r, ph = bh - bd.t - bd.b;
    // Content box = padding box minus padding.
    const cx = px + p.l, cy = py + p.t, cw = pw - p.l - p.r, ch = ph - p.t - p.b;

    const parts = [];
    const region = (x, y, w, h, cls, label) => {
      if (w <= 0 || h <= 0) return;
      const tag = label != null ? `<span class="qcss-bm-label">${label}</span>` : "";
      parts.push(
        `<div class="qcss-bm ${cls}" style="left:${x}px;top:${y}px;width:${w}px;height:${h}px">${tag}</div>`
      );
    };

    // Margin (orange) — four bands around the border box. Skip negative margins.
    region(bx - m.l, by - m.t, bw + m.l + m.r, m.t, "qcss-bm-margin", m.t > 0 ? m.t : null);
    region(bx - m.l, by + bh, bw + m.l + m.r, m.b, "qcss-bm-margin", m.b > 0 ? m.b : null);
    region(bx - m.l, by, m.l, bh, "qcss-bm-margin", m.l > 0 ? m.l : null);
    region(bx + bw, by, m.r, bh, "qcss-bm-margin", m.r > 0 ? m.r : null);

    // Border (yellow) — four bands between border box and padding box.
    region(bx, by, bw, bd.t, "qcss-bm-border", bd.t || null);
    region(bx, by + bh - bd.b, bw, bd.b, "qcss-bm-border", bd.b || null);
    region(bx, py, bd.l, ph, "qcss-bm-border", bd.l || null);
    region(bx + bw - bd.r, py, bd.r, ph, "qcss-bm-border", bd.r || null);

    // Padding (green) — four bands between padding box and content box.
    region(px, py, pw, p.t, "qcss-bm-padding", p.t || null);
    region(px, py + ph - p.b, pw, p.b, "qcss-bm-padding", p.b || null);
    region(px, cy, p.l, ch, "qcss-bm-padding", p.l || null);
    region(px + pw - p.r, cy, p.r, ch, "qcss-bm-padding", p.r || null);

    // Content (blue) — the innermost box, labelled width×height.
    region(cx, cy, cw, ch, "qcss-bm-content", `${Math.round(cw)}×${Math.round(ch)}`);

    boxOverlay.innerHTML = parts.join("");
    boxOverlay.style.display = "block";
  }

  function render(el) {
    const cs = getComputedStyle(el);
    const varMap = findVars(el);
    const rect = el.getBoundingClientRect();

    // Box-model overlay (when toggled on) replaces the plain highlight so the
    // region colours aren't muddied by the green fill.
    if (boxModel) {
      highlight.style.display = "none";
      renderBoxModel(el, rect);
    } else {
      clearBoxModel();
      // Highlight box, clamped to the viewport.
      highlight.style.display = "block";
      highlight.style.left = rect.left + "px";
      highlight.style.top = rect.top + "px";
      highlight.style.width = rect.width + "px";
      highlight.style.height = rect.height + "px";
    }

    // Build panel content.
    let rows = "";

    // Editable text / form value, shown first when available.
    const info = contentInfo(el);
    if (info) {
      const shown = info.get().replace(/\s+/g, " ").trim() || "(empty)";
      const truncated = shown.length > 140 ? shown.slice(0, 138) + "…" : shown;
      rows +=
        `<div class="qcss-row"><span class="qcss-key">${info.kind}</span>` +
        `<span class="qcss-val qcss-content" data-content="${info.kind}" title="${escapeHtml(shown)}">` +
        `${escapeHtml(truncated)}</span></div>`;
    }

    for (const [label, prop, isColor, fn] of PROPS) {
      let val = fn ? fn(cs) : cs.getPropertyValue(prop);
      if (!val || val === "none" || val === "normal" || val === "0px" || val === "rgba(0, 0, 0, 0)") {
        if (!["display", "color", "background", "font-size"].includes(label)) continue;
      }
      // The text shown for the value (truncated if huge, e.g. layered box-shadows).
      // The full value is kept in the tooltip and in the editable prefill.
      const shownFull = isColor ? rgbToHex(val) || val : val;
      const truncated = shownFull.length > 140 ? shownFull.slice(0, 138) + "…" : shownFull;
      const swatch = isColor ? `<span class="qcss-swatch" style="background:${escapeHtml(val)}"></span>` : "";
      let valHtml =
        `<span class="qcss-vtext" title="${escapeHtml(shownFull)}">${swatch}${escapeHtml(truncated)}</span>`;

      // Prepend any CSS variable(s) the source used for this property, e.g. --yellow.
      // Cap the count so noisy stacks (Tailwind's --tw-*-shadow vars) don't flood the row.
      let names = varsForRow(varMap, prop);
      if (names.length) {
        const extra = names.length - 4;
        const shownNames = extra > 0 ? names.slice(0, 4) : names;
        let chips = shownNames
          .map((n) => {
            const resolved = cs.getPropertyValue(n).trim();
            const t = resolved ? ` (${resolved})` : "";
            return `<span class="qcss-var" title="${escapeHtml(n + t)}">${escapeHtml(n)}</span>`;
          })
          .join("");
        if (extra > 0) chips += `<span class="qcss-var" title="${names.length} variables">+${extra}</span>`;
        valHtml = chips + valHtml;
      }
      // Editable rows carry the property and a pre-fill value (the var() source if any).
      const prefill = rawForRow(varMap, prop) || (isColor ? rgbToHex(val) || val : val);
      rows +=
        `<div class="qcss-row"><span class="qcss-key">${label}</span>` +
        `<span class="qcss-val" data-prop="${prop}" data-edit="${escapeHtml(prefill)}">${valHtml}</span></div>`;
    }

    const dims = `<span class="qcss-dim"> &middot; ${Math.round(rect.width)}&times;${Math.round(rect.height)}</span>`;
    const hint = pinned
      ? "Click a value to edit &middot; Esc to release"
      : "Click to pin &amp; edit &middot; Right Alt + I to exit";
    // Always-clickable toggle for the box-model overlay (works during hover too —
    // the chip opts back into pointer events even while the panel doesn't).
    const toggle =
      `<span class="qcss-bm-toggle${boxModel ? " qcss-on" : ""}" role="button" title="Show margin, border & padding regions with sizes">` +
      `<span class="qcss-bm-dot"></span>Box model ${boxModel ? "on" : "off"}</span>`;
    panel.innerHTML =
      `<div class="qcss-tag">${escapeHtml(elementLabel(el))}${dims}</div>` +
      rows +
      `<div class="qcss-hint">${toggle}<span class="qcss-hint-text">${hint}</span></div>`;
    panel.style.display = "block";
    positionPanel();
  }

  // Anchor the panel to the CURSOR (not the element) and offset it so it never
  // sits under the pointer. Default to the lower-right of the cursor; flip to the
  // opposite side of each axis when it would overflow the viewport.
  function positionPanel() {
    const pw = panel.offsetWidth;
    const ph = panel.offsetHeight;
    const gap = 18; // keeps a comfortable buffer between cursor and panel

    let left = mouseX + gap;
    if (left + pw > innerWidth - 4) left = mouseX - gap - pw; // flip to the left

    let top = mouseY + gap;
    if (top + ph > innerHeight - 4) top = mouseY - gap - ph; // flip above

    // Final clamp for tiny viewports. Only nudge along the axis with room so we
    // never slide the panel back across the cursor.
    left = Math.max(4, Math.min(left, innerWidth - pw - 4));
    top = Math.max(4, Math.min(top, innerHeight - ph - 4));

    panel.style.left = left + "px";
    panel.style.top = top + "px";
  }

  function escapeHtml(s) {
    return String(s).replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c]));
  }

  // --- Live editing ---------------------------------------------------------

  // Per-property suggestion presets. Free-text entry is always allowed too.
  const PRESETS = {
    display: ["block", "inline", "inline-block", "flex", "inline-flex", "grid", "none", "contents"],
    position: ["static", "relative", "absolute", "fixed", "sticky"],
    "font-weight": ["100", "200", "300", "400", "500", "600", "700", "800", "900", "normal", "bold", "lighter", "bolder"],
    "font-style": ["normal", "italic", "oblique"],
    "text-align": ["left", "center", "right", "justify", "start", "end"],
    "text-transform": ["none", "uppercase", "lowercase", "capitalize"],
    "border-style": ["none", "solid", "dashed", "dotted", "double", "groove"],
    "line-height": ["1", "1.2", "1.4", "1.5", "1.6", "2", "normal"],
    opacity: ["0", "0.25", "0.5", "0.75", "1"],
    "border-radius": ["0", "2px", "4px", "8px", "12px", "16px", "9999px", "50%"],
  };
  const FONTS = [
    "system-ui", "-apple-system", "Arial", "Helvetica", "Helvetica Neue", "Georgia", "Times New Roman",
    "Courier New", "Verdana", "Tahoma", "Trebuchet MS", "Roboto", "Open Sans", "Lato", "Montserrat",
    "Inter", "Poppins", "Nunito", "sans-serif", "serif", "monospace", "ui-monospace", "cursive",
  ];
  const NAMED_COLORS = [
    "black", "white", "red", "orange", "yellow", "green", "teal", "blue", "navy", "purple", "magenta",
    "pink", "brown", "gray", "lightgray", "darkgray", "silver", "gold", "transparent", "currentColor",
    "tomato", "coral", "crimson", "salmon", "khaki", "lime", "olive", "aqua", "cyan", "indigo", "violet",
  ];
  const COLOR_PROPS = new Set(["color", "background-color", "background", "border", "border-color", "box-shadow", "outline-color", "fill", "stroke"]);

  // Gather every CSS custom property declared anywhere on the page.
  function collectCssVars() {
    if (!ruleCache) ruleCache = collectStyleRules();
    const set = new Set();
    for (const rule of ruleCache) {
      for (const [p] of declarations(rule.style.cssText)) if (p.startsWith("--")) set.add(p);
    }
    return [...set];
  }

  // Build the suggestion list for a property, given the current/source value.
  function buildSuggestions(prop, current) {
    const out = [];
    const seen = new Set();
    const add = (text, hint, swatch) => {
      if (!text || seen.has(text)) return;
      seen.add(text);
      out.push({ text, hint, swatch });
    };
    const isColor = COLOR_PROPS.has(prop);

    (PRESETS[prop] || []).forEach((v) => add(v));
    if (prop === "font-family") FONTS.forEach((f) => add(f));
    if (isColor) NAMED_COLORS.forEach((c) => add(c, null, c));

    // CSS variables, with siblings of the current variable floated to the top.
    const m = current && current.match(/var\(\s*(--[\w-]+)/);
    const prefix = m ? m[1].replace(/-[^-]*$/, "") : null; // --pad-lg -> --pad
    const vars = collectCssVars().sort((a, b) => {
      const ap = prefix && a.startsWith(prefix) ? 0 : 1;
      const bp = prefix && b.startsWith(prefix) ? 0 : 1;
      return ap - bp || a.localeCompare(b);
    });
    for (const n of vars) {
      const resolved = pinnedEl ? getComputedStyle(pinnedEl).getPropertyValue(n).trim() : "";
      add(`var(${n})`, resolved || null, isColor ? resolved : null);
    }
    return out;
  }

  // --- Editable content (text / form value) --------------------------------

  // Input types whose "value" isn't free text we'd want to type into.
  const NON_TEXT_INPUT = new Set([
    "checkbox", "radio", "file", "range", "color", "button", "submit", "reset", "image", "hidden",
  ]);

  // Describe how (and whether) this element's content can be edited.
  //  - form fields edit their `.value` (labelled "value")
  //  - a text-only element (no element children) edits its `.textContent`
  // Elements with child elements are skipped so editing can't clobber nested DOM.
  function contentInfo(el) {
    const tag = el.tagName;
    if (tag === "TEXTAREA")
      return { kind: "value", get: () => el.value, set: (v) => (el.value = v) };
    if (tag === "INPUT" && !NON_TEXT_INPUT.has((el.type || "").toLowerCase()))
      return { kind: "value", get: () => el.value, set: (v) => (el.value = v) };
    if (el.children.length === 0 && el.textContent.trim())
      return { kind: "text", get: () => el.textContent, set: (v) => (el.textContent = v) };
    return null;
  }

  // Open a multi-line editor on the content cell. Applies live; Enter keeps,
  // Shift+Enter inserts a newline, Esc reverts.
  function openContentEditor(valCell) {
    if (editing || !pinnedEl) return;
    const info = contentInfo(pinnedEl);
    if (!info) return;
    editing = true;
    const original = info.get();

    const row = valCell.closest(".qcss-row");
    row.classList.add("qcss-editing");
    valCell.style.display = "none";

    const wrap = document.createElement("div");
    wrap.className = "qcss-editor";
    const input = document.createElement("textarea");
    input.className = "qcss-input qcss-textarea";
    input.value = original;
    input.spellcheck = false;
    input.rows = Math.min(6, original.split("\n").length || 1);
    wrap.appendChild(input);
    row.appendChild(wrap);

    const close = (keep) => {
      editing = false;
      if (!keep) info.set(original);
      render(pinnedEl); // rebuilds rows, discarding the editor
    };

    input.addEventListener("input", () => info.set(input.value)); // live preview
    input.addEventListener("keydown", (e) => {
      e.stopPropagation(); // keep keys from the global Esc/Alt handler
      if (e.key === "Enter" && !e.shiftKey) {
        info.set(input.value);
        close(true);
        e.preventDefault();
      } else if (e.key === "Escape") {
        close(false);
        e.preventDefault();
      }
    });

    input.focus();
    input.select();
  }

  // Open an inline editor on a value cell. Applies live; Enter keeps, Esc reverts.
  function openEditor(valCell) {
    if (editing || !pinnedEl) return;
    editing = true;
    const prop = valCell.dataset.prop;
    const start = valCell.dataset.edit || "";
    const original = pinnedEl.style.getPropertyValue(prop); // restore target on cancel

    const row = valCell.closest(".qcss-row");
    row.classList.add("qcss-editing");
    valCell.style.display = "none";

    const wrap = document.createElement("div");
    wrap.className = "qcss-editor";
    const input = document.createElement("input");
    input.className = "qcss-input";
    input.value = start;
    input.spellcheck = false;
    const list = document.createElement("div");
    list.className = "qcss-suggest";
    wrap.append(input, list);
    row.appendChild(wrap);

    let items = [];
    let sel = -1;

    const apply = (v) => {
      if (v === "") pinnedEl.style.removeProperty(prop);
      else pinnedEl.style.setProperty(prop, v);
    };
    const close = (keep) => {
      editing = false;
      if (!keep) {
        if (original === "") pinnedEl.style.removeProperty(prop);
        else pinnedEl.style.setProperty(prop, original);
      }
      render(pinnedEl); // rebuilds rows, discarding the editor
    };
    const commit = (v) => {
      apply(v);
      close(true);
    };
    const renderList = () => {
      const q = input.value.trim().toLowerCase();
      const all = buildSuggestions(prop, start);
      items = all
        .filter((s) => !q || s.text.toLowerCase().includes(q) || (s.hint && s.hint.toLowerCase().includes(q)))
        .slice(0, 40);
      if (sel >= items.length) sel = items.length - 1;
      list.innerHTML = items
        .map(
          (s, i) =>
            `<div class="qcss-opt${i === sel ? " qcss-active" : ""}" data-i="${i}">` +
            (s.swatch ? `<span class="qcss-swatch" style="background:${escapeHtml(s.swatch)}"></span>` : "") +
            `<span class="qcss-opt-t">${escapeHtml(s.text)}</span>` +
            (s.hint ? `<span class="qcss-opt-h">${escapeHtml(s.hint)}</span>` : "") +
            `</div>`
        )
        .join("");
    };

    input.addEventListener("input", () => {
      sel = -1;
      apply(input.value); // live preview
      renderList();
    });
    input.addEventListener("keydown", (e) => {
      e.stopPropagation(); // don't let it reach the global Esc/Alt handler
      if (e.key === "ArrowDown") {
        sel = Math.min(items.length - 1, sel + 1);
        renderList();
        e.preventDefault();
      } else if (e.key === "ArrowUp") {
        sel = Math.max(0, sel - 1);
        renderList();
        e.preventDefault();
      } else if (e.key === "Enter") {
        if (sel >= 0 && items[sel]) commit(items[sel].text);
        else commit(input.value);
        e.preventDefault();
      } else if (e.key === "Escape") {
        close(false);
        e.preventDefault();
      }
    });
    // mousedown (not click) so it fires before the input loses focus.
    list.addEventListener("mousedown", (e) => {
      const opt = e.target.closest(".qcss-opt");
      if (!opt) return;
      e.preventDefault();
      commit(items[+opt.dataset.i].text);
    });

    renderList();
    input.focus();
    input.select();
  }

  function pin(el) {
    pinnedEl = el;
    pinned = true;
    editing = false; // a mid-edit value was already applied live; re-pinning keeps it
    lastEl = el;
    panel.classList.add("qcss-pinned");
    render(el);
  }
  function unpin() {
    pinned = false;
    pinnedEl = null;
    editing = false;
    lastEl = null;
    panel.classList.remove("qcss-pinned");
    panel.style.display = "none";
    highlight.style.display = "none";
    clearBoxModel();
  }

  // While active, a click pins the element under the cursor (and is swallowed so
  // links/buttons don't fire). Clicks inside our own panel are left alone.
  function onClick(e) {
    if (!active) return;
    if (panel && panel.contains(e.target)) return;
    e.preventDefault();
    e.stopPropagation();
    mouseX = e.clientX;
    mouseY = e.clientY;
    pin(e.target);
  }

  // Flip the box-model overlay and persist the choice, then repaint whatever
  // element is currently shown so the change is immediate.
  function toggleBoxModel() {
    boxModel = !boxModel;
    try {
      chrome.storage?.local?.set({ qcssBoxModel: boxModel });
    } catch {
      /* storage unavailable (e.g. context invalidated) — keep in-memory state */
    }
    const el = pinnedEl || lastEl;
    if (el) render(el);
  }

  function onPanelClick(e) {
    // The box-model toggle is clickable in every state, so handle it first.
    if (e.target.closest(".qcss-bm-toggle")) {
      toggleBoxModel();
      return;
    }
    if (!pinned || editing) return;
    const contentCell = e.target.closest(".qcss-val[data-content]");
    if (contentCell) {
      openContentEditor(contentCell);
      return;
    }
    const cell = e.target.closest(".qcss-val[data-prop]");
    if (cell) openEditor(cell);
  }

  function onMove(e) {
    if (!active || pinned) return;
    mouseX = e.clientX;
    mouseY = e.clientY;
    const el = e.target;
    if (el === highlight || el === panel) return;
    if (el?.classList?.contains("qcss-panel") || el?.classList?.contains("qcss-highlight")) return;
    // The panel's toggle chip opts into pointer events; don't inspect our own UI.
    if (panel?.contains(el) || boxOverlay?.contains(el)) {
      if (panel?.style.display === "block") positionPanel();
      return;
    }
    if (el === lastEl) {
      // Same element — just keep the panel out of the cursor's way.
      if (panel?.style.display === "block") positionPanel();
      return;
    }
    if (!el) return;
    lastEl = el;
    render(el);
  }

  function onKeyDown(e) {
    if (!active) return;
    if (editing) return; // the open editor's input handles its own keys
    // Escape only ever releases the pin. To turn the inspector off, press
    // Right Alt + I again.
    if (e.key === "Escape" && pinned) unpin();
  }

  function start() {
    active = true;
    ruleCache = null; // rebuilt lazily on first hover, so late-added styles count
    ensureUI();
    document.addEventListener("mousemove", onMove, true);
    document.addEventListener("keydown", onKeyDown, true);
    document.addEventListener("click", onClick, true);
  }

  function stop() {
    active = false;
    pinned = false;
    editing = false;
    pinnedEl = null;
    document.removeEventListener("mousemove", onMove, true);
    document.removeEventListener("keydown", onKeyDown, true);
    document.removeEventListener("click", onClick, true);
    ruleCache = null;
    destroyUI();
  }

  chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
    if (msg?.type === "TOGGLE") {
      active ? stop() : start();
      sendResponse({ on: active });
    }
    return true;
  });

  // Toggle locally and let the background worker update the toolbar badge.
  function localToggle() {
    active ? stop() : start();
    try {
      chrome.runtime.sendMessage({ type: "STATE", on: active });
    } catch {
      /* extension context invalidated (e.g. after reload) — ignore */
    }
  }

  // Always-on shortcut: Right Alt + I. chrome.commands can't bind a left/right-
  // specific Alt, so we track the Right Alt key and watch for "i" while it's held.
  document.addEventListener(
    "keydown",
    (e) => {
      if (e.code === "AltRight") rightAltDown = true;
      else if (rightAltDown && e.code === "KeyI" && !editing) {
        e.preventDefault();
        localToggle();
      }
    },
    true
  );
  document.addEventListener(
    "keyup",
    (e) => {
      if (e.code === "AltRight") rightAltDown = false;
    },
    true
  );
  window.addEventListener("blur", () => {
    rightAltDown = false; // don't get stuck "held" if focus leaves mid-press
  });
})();
