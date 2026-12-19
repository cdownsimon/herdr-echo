(() => {
  "use strict";

  const app = document.getElementById("app");
  const lightbox = document.getElementById("lightbox");
  const lightboxStage = document.getElementById("lightbox-stage");
  const lightboxClose = document.getElementById("lightbox-close");
  const lightboxTitle = document.getElementById("lightbox-title");
  const lightboxTitlePill = document.getElementById("lightbox-title-pill");
  let dialog = null;
  let vectorSequence = 0;

  const isTocAnimating = () => currentMode === "notebook" &&
    Boolean(document.getElementById("nb-layout")?.classList.contains("toc-animating"));

  const post = (msg) => {
    try {
      // A delayed TOC settle can arrive after the next scroll has started.
      if (msg.type === "snapshotDirty" && !msg.delayMs && hasActiveScrollHold()) return;
      // Scroll and diagram updates must not release an active TOC snapshot hold.
      if (msg.type === "snapshotDirty" && isTocAnimating()) {
        if (!msg.delayMs) return;
        cancelScrollSnapshot();
      }
      let out = msg;
      if (out && typeof out === "object" && out.docGen === undefined && currentDoc?.docGen != null) {
        out = { ...out, docGen: currentDoc.docGen };
      }
      window.webkit?.messageHandlers?.herdr?.postMessage(out);
    } catch {}
  };

  let currentDoc = null;
  let readyDoc = null;
  let docReady = false;
  let currentMode = null;
  let imgState = null;
  let zoomState = null;
  let imgWindowListenersBound = false;
  let findGroups = [];
  let findIdx = -1;
  let lastFindTruncated = false;
  let mermaidCounter = 0;
  let mermaidSources = new Map();
  let lastThemeDark = true;

  const scrollBehavior = () => (document.body.classList.contains("reduce-motion") ? "auto" : "smooth");
  const scrollShell = () => {
    const shell = document.getElementById("code-shell");
    return shell?.classList?.contains("wrap-off") ? shell : null;
  };
  const getPrimaryScroller = () => {
    const shell = scrollShell();
    if (shell) return shell;
    if (currentMode === "table") return app?.querySelector?.(".grid-scroll") || null;
    if (currentMode === "tree") return app?.querySelector?.(".tree-scroll") || null;
    if (currentMode === "archive") return app?.querySelector?.(".arc-scroll") || null;
    return null;
  };
  const getScrollTop = () => scrollShell()?.scrollTop ?? (window.scrollY || document.scrollingElement?.scrollTop ||
    document.documentElement?.scrollTop || document.body?.scrollTop || app?.scrollTop || 0);
  const getScrollLeft = () => scrollShell()?.scrollLeft ?? (window.scrollX || document.scrollingElement?.scrollLeft ||
    document.documentElement?.scrollLeft || document.body?.scrollLeft || app?.scrollLeft || 0);
  let syncScrollbars = () => {};
  const setScrollTop = (y, x) => {
    const top = Math.max(0, Number(y) || 0);
    const resetX = x !== undefined;
    const left = resetX ? Math.max(0, Number(x) || 0) : null;
    const shell = scrollShell();
    if (shell) {
      shell.scrollTop = top;
      if (resetX) {
        shell.scrollLeft = left;
        shell.classList?.toggle?.("scrolled-x", left > 1);
      }
    }
    const pageTop = shell ? 0 : top;
    const pageLeft = shell ? 0 : (resetX ? left : (window.scrollX || 0));
    window.scrollTo(resetX ? pageLeft : 0, pageTop);
    for (const el of [document.scrollingElement, document.documentElement, document.body, app]) {
      if (el) {
        el.scrollTop = pageTop;
        if (resetX && typeof el.scrollLeft === "number") el.scrollLeft = pageLeft;
      }
    }
    document.body.classList.toggle("scrolled", top > 4);
    syncScrollbars();
  };
  let renderScrollSeq = 0;
  const nextFrame = (fn) => window.requestAnimationFrame ? window.requestAnimationFrame(fn) : setTimeout(fn, 16);
  const postSettledSnapshot = (settled = () => post({ type: "snapshotDirty" })) => {
    const docGen = currentDoc?.docGen;
    const seq = renderScrollSeq;
    nextFrame(() => nextFrame(() => {
      if (seq === renderScrollSeq && docGen === currentDoc?.docGen) settled();
    }));
  };
  let userScrolledSinceRender = false;
  const noteScrollInput = () => { userScrolledSinceRender = true; };
  // WebKit can restore the previous offset at layout. Yield to input or a newer render.
  const resetScrollNextFrame = (payload) => {
    const seq = renderScrollSeq;
    window.requestAnimationFrame?.(() => {
      if (seq === renderScrollSeq && currentDoc?.docGen === payload.docGen &&
          !userScrolledSinceRender && (getScrollTop() !== 0 || getScrollLeft() !== 0)) setScrollTop(0, 0);
      syncScrollbars();
    });
  };

  const SVG_COPY = `<svg class="btn-ic" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="5.5" y="5.5" width="8" height="8" rx="1.6"/><path d="M3.5 10.5H3a1.5 1.5 0 0 1-1.5-1.5V3A1.5 1.5 0 0 1 3 1.5h6A1.5 1.5 0 0 1 10.5 3v.5"/></svg>`;
  const SVG_MINUS = `<svg class="btn-ic" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" aria-hidden="true"><path d="M3.5 8h9"/></svg>`;
  const SVG_PLUS = `<svg class="btn-ic" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" aria-hidden="true"><path d="M8 3.5v9M3.5 8h9"/></svg>`;
  const SVG_FIT = `<svg class="btn-ic" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M5.5 2.5H3.5a1 1 0 0 0-1 1v2m11 0v-2a1 1 0 0 0-1-1h-2m0 11h2a1 1 0 0 0 1-1v-2m-11 0v2a1 1 0 0 0 1 1h2"/></svg>`;
  const SVG_GRID = `<svg class="btn-ic" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="2.2" y="2.2" width="4.6" height="4.6" rx="0.9"/><rect x="9.2" y="2.2" width="4.6" height="4.6" rx="0.9"/><rect x="2.2" y="9.2" width="4.6" height="4.6" rx="0.9"/><rect x="9.2" y="9.2" width="4.6" height="4.6" rx="0.9"/></svg>`;
  const SVG_CHEVRON = `<svg class="chev-ic" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M6 3.75L10.25 8L6 12.25"/></svg>`;
  const SVG_SORT_ASC = `<svg class="sort-ic" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M4.25 10L8 6.25L11.75 10"/></svg>`;
  const SVG_SORT_DESC = `<svg class="sort-ic" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M4.25 6L8 9.75L11.75 6"/></svg>`;
  const SVG_CLOSE = `<svg class="btn-ic" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.65" stroke-linecap="round" aria-hidden="true"><path d="M4.25 4.25l7.5 7.5M11.75 4.25l-7.5 7.5"/></svg>`;

  const escHtml = (s) =>
    String(s ?? "")
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;");

  const sanitizeSurrogates = (str) => {
    const s = String(str ?? "");
    let out = "";
    for (let i = 0; i < s.length; i++) {
      const c = s.charCodeAt(i);
      if (c >= 0xd800 && c <= 0xdbff) {
        const next = i + 1 < s.length ? s.charCodeAt(i + 1) : 0;
        if (next >= 0xdc00 && next <= 0xdfff) {
          out += s[i] + s[i + 1];
          i++;
        } else {
          out += "\uFFFD";
        }
      } else if (c >= 0xdc00 && c <= 0xdfff) {
        out += "\uFFFD";
      } else {
        out += s[i];
      }
    }
    return out;
  };

  const utf8ToBase64 = (str) => {
    try {
      return btoa(unescape(encodeURIComponent(sanitizeSurrogates(str))));
    } catch {
      return "";
    }
  };

  const escRegExp = (s) => String(s ?? "").replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const RIGHT_CTX = 256;

  // Conservative ReDoS structural guard: rejects nested/optional quantifiers inside repeated groups
  // (including {n}/{n,n} repeats >=2), backreferences (numeric & named), lookarounds inside repeated
  // groups, chained optional alternations, adjacent/cubic unbounded quantifiers (never reset by empty
  // or optional tokens), and quantified alternations that are not strictly prefix-free literals
  // (ASCII-only in case-insensitive mode to avoid Unicode case-folding collisions).
  const analyzeSafeFindRegex = (pat, caseSensitive) => {
    if (pat.length > 512) return null;
    const parseBraceQuant = (src, idx) => {
      const m = /^\{(\d+)(?:,(\d*))?\}/.exec(src.slice(idx));
      if (!m) return null;
      const min = Number(m[1]);
      const hasComma = m[2] !== undefined;
      const max = !hasComma ? min : (m[2] === "" ? Infinity : Number(m[2]));
      return { min, max, len: m[0].length };
    };
    const classifyQuant = (ch, src, idx) => {
      if (ch === "+" || ch === "*") return { kind: "unbounded", optional: ch === "*", repeating: true, end: idx };
      if (ch === "?") return { kind: "optional", optional: true, repeating: false, end: idx };
      if (ch === "{") {
        const b = parseBraceQuant(src, idx);
        if (!b) return null;
        const end = idx + b.len - 1;
        if (b.min === b.max) {
          if (b.min === 0) return { kind: "optional", optional: true, repeating: false, end };
          return {
            kind: "fixed",
            optional: false,
            repeating: b.min >= 2,
            max: b.min,
            end,
            tooBig: b.min > 64,
            tooBigGroup: b.min > 16,
          };
        }
        if (b.max === Infinity || b.min > 16 || b.max > 16) {
          return { kind: "unbounded", optional: b.min === 0, repeating: true, end, tooBig: b.min > 16 || (Number.isFinite(b.max) && b.max > 16) };
        }
        if (b.max >= 2) {
          return { kind: "repeat", optional: b.min === 0, repeating: true, end, max: b.max };
        }
        return { kind: "optional", optional: b.min === 0, repeating: false, end };
      }
      return null;
    };
    const isPrefixFreeLiterals = (grp, allowSep = false) => {
      if (allowSep ? grp.sepComplex : grp.hasComplex) return false;
      const rawBranches = allowSep ? grp.sepBranches : grp.branches;
      if (rawBranches.some((b) => b === "" || (!allowSep && /[.^*+?${}()|[\]\\]/.test(b)))) return false;
      if (!caseSensitive && rawBranches.some((b) => !/^[\x20-\x7e]+$/.test(b))) return false;
      const br = rawBranches.map((b) => (caseSensitive ? b : b.toLowerCase()));
      for (let a = 0; a < br.length; a++) {
        for (let b = a + 1; b < br.length; b++) {
          if (br[a].startsWith(br[b]) || br[b].startsWith(br[a])) return false;
        }
      }
      return true;
    };
    const isSimpleEscapedLiteral = (c) => /^[-./_:,;+*?()[\]{}\\|^$]$/.test(c);
    const normLit = (c) => (caseSensitive ? c : c.toLowerCase());
    const isAsciiSafe = (c) => caseSensitive || /^[\t\n\r\f\v\x20-\x7e]$/.test(c);
    const ANY_ATOM = { kind: "any" };
    const DOT_ATOM = { kind: "dot" };
    // The Find regex flags omit /u, so these sets are exactly ASCII even under /i.
    const FINITE_NAMED_CHARS = {
      digits: "0123456789",
      alpha: "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz",
      word: "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789_",
    };
    const makeCharAtom = (c) => (c && isAsciiSafe(c) ? { kind: "chars", chars: new Set([normLit(c)]) } : ANY_ATOM);
    // Conservative OVERLAP check: returns true if `ch` MAY be matched by `atom`.
    const charMayMatchAtom = (ch, atom) => {
      if (!atom || atom.kind === "any") return true;
      if (atom.kind === "dot") return ch !== "\n" && ch !== "\r";
      if (!isAsciiSafe(ch)) return true;
      if (atom.kind === "digits") return /^[0-9]$/.test(ch);
      if (atom.kind === "not_digits") return !/^[0-9]$/.test(ch);
      if (atom.kind === "word") return /^[A-Za-z0-9_]$/.test(ch);
      if (atom.kind === "not_word") return !/^[A-Za-z0-9_]$/.test(ch);
      if (atom.kind === "alpha") return /^[A-Za-z]$/.test(ch);
      if (atom.kind === "space") return /^\s$/.test(ch);
      if (atom.kind === "not_space") return !/^\s$/.test(ch);
      if (atom.kind === "chars") return atom.chars.has(normLit(ch));
      if (atom.kind === "union") return atom.parts.some((p) => charMayMatchAtom(ch, p));
      if (atom.kind === "negated") return !charMustMatchAtom(ch, atom.excluded);
      return true;
    };
    // Conservative INCLUSION check: returns true only if `ch` is GUARANTEED matched by `atom`.
    const charMustMatchAtom = (ch, atom) => {
      if (!atom || atom.kind === "any" || atom.kind === "dot") return false;
      if (!isAsciiSafe(ch)) return false;
      if (atom.kind === "digits") return /^[0-9]$/.test(ch);
      if (atom.kind === "not_digits") return !/^[0-9]$/.test(ch);
      if (atom.kind === "word") return /^[A-Za-z0-9_]$/.test(ch);
      if (atom.kind === "not_word") return !/^[A-Za-z0-9_]$/.test(ch);
      if (atom.kind === "alpha") return /^[A-Za-z]$/.test(ch);
      if (atom.kind === "space") return /^\s$/.test(ch);
      if (atom.kind === "not_space") return !/^\s$/.test(ch);
      if (atom.kind === "chars") return atom.chars.has(normLit(ch));
      if (atom.kind === "union") return atom.parts.some((p) => charMustMatchAtom(ch, p));
      return false;
    };
    // Conservative SUBSET check: returns true only if every char matched by `sub` is guaranteed in `sup`.
    const isSubsetOf = (sub, sup) => {
      if (!sub || !sup || sub.kind === "any" || sub.kind === "dot" || sup.kind === "any" || sup.kind === "dot") return false;
      if (sub.kind === "negated" || sup.kind === "negated") return false;
      if (sub.kind === "union") return sub.parts.length > 0 && sub.parts.every((p) => isSubsetOf(p, sup));
      if (sub.kind === "chars") {
        if (sub.chars.size === 0) return false;
        for (const c of sub.chars) if (!charMustMatchAtom(c, sup)) return false;
        return true;
      }
      if (sub.kind === sup.kind) return true;
      if ((sub.kind === "digits" || sub.kind === "alpha") && sup.kind === "word") return true;
      if ((sub.kind === "digits" || sub.kind === "alpha" || sub.kind === "word") && sup.kind === "not_space") return true;
      if (sub.kind === "space" && (sup.kind === "not_word" || sup.kind === "not_digits")) return true;
      const namedChars = FINITE_NAMED_CHARS[sub.kind];
      if (namedChars) return [...namedChars].every((c) => charMustMatchAtom(c, sup));
      return sup.kind === "union" && sup.parts.some((p) => isSubsetOf(sub, p));
    };
    const DISJOINT_NAMED = {
      digits: new Set(["alpha", "space", "not_digits", "not_word"]),
      alpha: new Set(["digits", "space", "not_word"]),
      word: new Set(["space", "not_word"]),
      space: new Set(["digits", "alpha", "word", "not_space"]),
      not_digits: new Set(["digits"]),
      not_word: new Set(["word", "digits", "alpha"]),
      not_space: new Set(["space"]),
    };
    const areAtomsDisjoint = (a, b) => {
      if (!a || !b || a.kind === "any" || b.kind === "any" || a.kind === "dot" || b.kind === "dot") return false;
      if (a.kind === "union") return a.parts.length > 0 && a.parts.every((p) => areAtomsDisjoint(p, b));
      if (b.kind === "union") return b.parts.length > 0 && b.parts.every((p) => areAtomsDisjoint(a, p));
      if (a.kind === "negated") return isSubsetOf(b, a.excluded);
      if (b.kind === "negated") return isSubsetOf(a, b.excluded);
      if (a.kind === "chars") {
        if (a.chars.size === 0) return false;
        for (const c of a.chars) if (charMayMatchAtom(c, b)) return false;
        return true;
      }
      if (b.kind === "chars") {
        if (b.chars.size === 0) return false;
        for (const c of b.chars) if (charMayMatchAtom(c, a)) return false;
        return true;
      }
      return Boolean(DISJOINT_NAMED[a.kind]?.has(b.kind));
    };
    const parsePositiveClassBody = (body) => {
      if (!body) return ANY_ATOM;
      if (body === "0-9" || body === "\\d") return { kind: "digits" };
      if (body === "\\D") return { kind: "not_digits" };
      if (body === "\\s") return { kind: "space" };
      if (body === "\\S") return { kind: "not_space" };
      if (body === "\\w") return { kind: "word" };
      if (body === "\\W") return { kind: "not_word" };
      if (body === "a-zA-Z" || body === "A-Za-z" || (!caseSensitive && (body === "a-z" || body === "A-Z"))) {
        return { kind: "alpha" };
      }
      if (body === "A-Za-z0-9_" || body === "a-zA-Z0-9_" || body === "0-9A-Za-z_" || body === "0-9a-zA-Z_") {
        return { kind: "word" };
      }
      const parts = [];
      const chars = new Set();
      let idx = 0;
      const readClassItem = () => {
        if (idx >= body.length) return null;
        const c = body[idx++];
        if (c === "\\") {
          if (idx >= body.length) return null;
          const nx = body[idx++];
          if (nx === "d") return { named: { kind: "digits" } };
          if (nx === "D") return { named: { kind: "not_digits" } };
          if (nx === "w") return { named: { kind: "word" } };
          if (nx === "W") return { named: { kind: "not_word" } };
          if (nx === "s") return { named: { kind: "space" } };
          if (nx === "S") return { named: { kind: "not_space" } };
          if (nx === "n") return { ch: "\n" };
          if (nx === "r") return { ch: "\r" };
          if (nx === "t") return { ch: "\t" };
          if (nx === "f") return { ch: "\f" };
          if (nx === "v") return { ch: "\v" };
          if (nx === "x") {
            const hex = /^[0-9A-Fa-f]{2}/.exec(body.slice(idx));
            if (!hex) return null;
            idx += 2;
            return { ch: String.fromCharCode(parseInt(hex[0], 16)) };
          }
          if (nx === "u") {
            const hex = /^[0-9A-Fa-f]{4}/.exec(body.slice(idx));
            if (!hex) return null;
            idx += 4;
            return { ch: String.fromCharCode(parseInt(hex[0], 16)) };
          }
          // Reject \b (0x08 backspace), \B, \p/\P, \c, and octal \0-\9 conservatively.
          if (/[bBpPc0-9]/.test(nx)) return null;
          return { ch: nx };
        }
        return { ch: c };
      };
      while (idx < body.length) {
        const item = readClassItem();
        if (!item) return ANY_ATOM;
        if (item.named) parts.push(item.named);
        else if (!isAsciiSafe(item.ch)) return ANY_ATOM;
        const c1 = item.ch;
        if (idx + 1 < body.length && body[idx] === "-") {
          idx++;
          const item2 = readClassItem();
          if (!item2) return ANY_ATOM;
          if (item.named || item2.named) {
            // Annex B consumes both endpoints even when a named class makes the hyphen literal.
            chars.add("-");
            if (!item.named) chars.add(normLit(c1));
            if (item2.named) parts.push(item2.named);
            else {
              if (!isAsciiSafe(item2.ch)) return ANY_ATOM;
              chars.add(normLit(item2.ch));
            }
          } else {
            const c2 = item2.ch;
            if (!isAsciiSafe(c2)) return ANY_ATOM;
            const lo = c1.charCodeAt(0);
            const hi = c2.charCodeAt(0);
            if (hi < lo || hi - lo > 64) return ANY_ATOM;
            for (let code = lo; code <= hi; code++) {
              const rc = String.fromCharCode(code);
              if (!isAsciiSafe(rc)) return ANY_ATOM;
              chars.add(normLit(rc));
            }
          }
        } else if (!item.named) {
          chars.add(normLit(c1));
        }
        if (chars.size > 128) return ANY_ATOM;
      }
      if (chars.size > 0) parts.push({ kind: "chars", chars });
      if (parts.length === 0) return ANY_ATOM;
      return parts.length === 1 ? parts[0] : { kind: "union", parts };
    };
    const parseCharClassAtomSet = (body) => {
      if (!body) return ANY_ATOM;
      if (body.startsWith("^")) {
        const inner = parsePositiveClassBody(body.slice(1));
        if (!inner || inner.kind === "any" || inner.kind === "dot") return ANY_ATOM;
        return { kind: "negated", excluded: inner };
      }
      return parsePositiveClassBody(body);
    };
    // Consume Annex B control and octal escapes without swallowing extra text after malformed hex escapes.
    const readEscape = (src, start, inCharClass = false) => {
      const next = src[start + 1];
      let adv = start + 2;
      let decodedEscapeChar = null;
      if (next === "x" || next === "u") {
        const hex = (next === "x" ? /^[0-9A-Fa-f]{2}/ : /^[0-9A-Fa-f]{4}/).exec(src.slice(adv));
        if (hex) {
          adv += hex[0].length;
          decodedEscapeChar = String.fromCharCode(parseInt(hex[0], 16));
        }
      } else if (next === "c" && /^[A-Za-z]$/.test(src[adv] || "")) {
        adv++;
      } else if (inCharClass && next >= "0" && next <= "7") {
        const oct = (next <= "3" ? /^[0-7]{0,2}/ : /^[0-7]?/).exec(src.slice(adv))[0];
        adv += oct.length;
        decodedEscapeChar = String.fromCharCode(parseInt(next + oct, 8));
      } else if (next === "0") {
        const oct = /^[0-7]{1,2}/.exec(src.slice(adv));
        if (oct) adv += oct[0].length;
      }
      return { adv, decodedEscapeChar };
    };
    const charClassWork = (body) => {
      let idx = body.startsWith("^") ? 1 : 0;
      let items = 0;
      let nonAscii = 0;
      const readCode = () => {
        if (body[idx] !== "\\") return body.charCodeAt(idx++);
        const next = body[idx + 1];
        if (/^[dDwWsS]$/.test(next)) {
          if (next === "s" || next === "S") nonAscii += 4;
          if (next === "W" || next === "D") nonAscii += 3;
          idx += 2;
          return null;
        }
        const { adv, decodedEscapeChar } = readEscape(body, idx, true);
        const code = decodedEscapeChar?.charCodeAt(0) ?? body.charCodeAt(idx + 1);
        idx = adv;
        return code;
      };
      while (idx < body.length) {
        const start = readCode();
        items++;
        let end = start;
        if (body[idx] === "-" && idx + 1 < body.length) {
          idx++;
          end = readCode();
          if (start === null || end === null) {
            // Annex B treats the hyphen and both endpoints as three separate items.
            items += 2;
            if (start > 0x7f || end > 0x7f) nonAscii += caseSensitive ? 1 : 3;
            continue;
          }
        }
        if (start > 0x7f || end > 0x7f) {
          nonAscii += caseSensitive ? 1 : (end > start ? 13 : 3);
        } else if (!caseSensitive &&
          ((start <= 0x5a && end >= 0x41) || (start <= 0x7a && end >= 0x61)) &&
          !(start <= 0x41 && end >= 0x7a)) {
          // Case folding adds a second ASCII letter range unless both cases are already covered.
          items++;
        }
      }
      if ((nonAscii === 0 && items <= 12) || (nonAscii <= 2 && items <= 2)) return 1;
      return 1 + Math.ceil(Math.max(0, items - 8) / 4) + nonAscii;
    };
    const makeFrame = (savedPrev = false, savedAtom = ANY_ATOM, openedUnbounded = 0, savedPrevGreedy = false) => ({
      hasQuant: false, hasAlt: false, hasComplex: false, hasUnbounded: false,
      sepComplex: false, hasRequiredAtom: false, repeatFactor: 1,
      bodyWork: 0, loopOverhead: 0, openedUnbounded,
      branches: [""], sepBranches: [""],
      branchFirstAtoms: [null], branchHasFirst: [false], branchHasUnbounded: [false],
      isLookaround: false, isLookbehind: false, savedPrevUnbounded: savedPrev, savedPrevAtomSet: savedAtom,
      anyBranchEndedUnbounded: false, curBranchUnbounded: false,
      savedPrevGreedy, anyBranchEndedGreedyUnbounded: false, curBranchGreedyUnbounded: false,
      branchHasDisjoint: false, allBranchesDisjoint: true,
    });
    const stack = [makeFrame(false, ANY_ATOM)];
    const inLookaround = () => stack.some((f) => f.isLookaround);
    const inLookbehind = () => stack.some((f) => f.isLookbehind);
    let inClass = false;
    let classStart = -1;
    let totalUnbounded = 0;
    let totalGroups = 0;
    let hasRepeatingGroup = false;
    let hasGreedyUnbounded = false;
    let hasGreedyExtendable = false;
    let hasAnyAlt = false;
    let hasUnboundedAltFallback = false;
    let totalOptAltGroups = 0;
    let totalAltGroups = 0;
    let totalAmbiguousAlts = 0;
    let backtrackFactor = 1;
    let totalFixedRepeats = 0;
    let totalExpandedWidth = 0;
    let lookbehindWidth = 0;
    let tailWork = 0;
    let suffixAtoms = 0;
    let hasLookbehind = false;
    let hasLookaround = false;
    let hasWordBoundary = false;
    const overBudget = () =>
      backtrackFactor > (totalUnbounded > 0 ? 8 : 64) ||
      (hasRepeatingGroup && totalGroups > 8) || (totalUnbounded > 0 && totalGroups > 16) ||
      totalFixedRepeats > 64 || lookbehindWidth > 32 ||
      (hasLookbehind && totalUnbounded > 0 && backtrackFactor > 1) ||
      totalExpandedWidth * backtrackFactor > 4096 ||
      (totalUnbounded > 0 && tailWork * backtrackFactor * (hasLookbehind ? 4 : 1) > 32);
    let anchorMode = "none";
    const prefixAtoms = [];
    let plainAffixes = true;
    let trailingGreedy = false;
    let disjointGreedy = false;
    let prevWasUnboundedAtom = false;
    let prevWasGreedyUnbounded = false;
    let prevAtomSet = ANY_ATOM;
    let lastAtomSet = ANY_ATOM;
    let lastAtomWeight = 1;
    const recordBranchFirst = (frame, atomSet) => {
      const b = frame.branchFirstAtoms.length - 1;
      if (frame.branchHasFirst[b]) return;
      frame.branchFirstAtoms[b] = atomSet;
      frame.branchHasFirst[b] = true;
    };
    const checkAltFallback = (frame) => {
      if (!frame.hasAlt || !frame.hasUnbounded) return;
      const first = frame.branchFirstAtoms;
      for (let a = 0; a < first.length - 1; a++) {
        if (!frame.branchHasUnbounded[a]) continue;
        for (let b = a + 1; b < first.length; b++) {
          if (!areAtomsDisjoint(first[a] || ANY_ATOM, first[b] || ANY_ATOM)) {
            hasUnboundedAltFallback = true;
            return;
          }
        }
      }
    };
    const markUnbounded = (frame, atomSet, greedy) => {
      frame.hasUnbounded = true;
      frame.branchHasUnbounded[frame.branchHasUnbounded.length - 1] = true;
      prevWasUnboundedAtom = true;
      prevWasGreedyUnbounded = greedy;
      prevAtomSet = atomSet;
      frame.curBranchUnbounded = true;
      frame.curBranchGreedyUnbounded = greedy;
      if (greedy) hasGreedyUnbounded = true;
    };
    const clearPrevUnbounded = () => {
      prevWasUnboundedAtom = false;
      prevWasGreedyUnbounded = false;
      prevAtomSet = ANY_ATOM;
      stack[stack.length - 1].curBranchUnbounded = false;
      stack[stack.length - 1].curBranchGreedyUnbounded = false;
    };
    const recordWork = (weight = 1, loopOverhead = 0, tailWeight = weight) => {
      totalExpandedWidth += weight;
      if (inLookbehind()) lookbehindWidth += weight;
      if (totalUnbounded > 0) tailWork += tailWeight;
      const top = stack[stack.length - 1];
      top.bodyWork += weight;
      top.loopOverhead += loopOverhead;
    };
    const recordAtom = (atomSet, nextIndex, weight = 1) => {
      recordWork(weight, weight > 1 ? weight : 0);
      if (totalUnbounded > 0) suffixAtoms++;
      const nextQ = classifyQuant(pat[nextIndex], pat, nextIndex);
      const top = stack[stack.length - 1];
      const consuming = !inLookaround();
      if (consuming) recordBranchFirst(top, nextQ?.optional ? ANY_ATOM : atomSet);
      if (!nextQ?.optional) top.hasRequiredAtom = true;
      if (!nextQ && consuming) {
        if (totalGroups === 0 && totalUnbounded === 0) prefixAtoms.push(atomSet);
        if (top.savedPrevUnbounded && areAtomsDisjoint(top.savedPrevAtomSet, atomSet) &&
            areAtomsDisjoint(prevAtomSet, atomSet)) {
          top.branchHasDisjoint = true;
        }
        if (prevWasUnboundedAtom) {
          if (areAtomsDisjoint(prevAtomSet, atomSet)) clearPrevUnbounded();
          else prevAtomSet = ANY_ATOM;
        }
      } else if (prevWasUnboundedAtom && consuming) {
        prevAtomSet = ANY_ATOM;
      }
      if (prevWasGreedyUnbounded) hasGreedyExtendable = true;
    };
    for (let i = 0; i < pat.length; i++) {
      if (overBudget()) return null;
      const ch = pat[i];
      if (ch === "\\") {
        const next = pat[i + 1] || "";
        if (!inClass) {
          if (/[1-9]/.test(next) || next === "k") return null;
          const top = stack[stack.length - 1];
          top.hasComplex = true;
          top.branches[top.branches.length - 1] += "\\";
          if (isSimpleEscapedLiteral(next)) {
            top.sepBranches[top.sepBranches.length - 1] += next;
          } else {
            top.sepComplex = true;
          }
          lastAtomWeight = 1;
          const { adv, decodedEscapeChar } = readEscape(pat, i);
          const isZeroWidth = next === "b" || next === "B";
          if (isZeroWidth) {
            if (prevWasGreedyUnbounded) hasGreedyExtendable = true;
            recordWork(2, 2);
            hasWordBoundary = true;
            plainAffixes = false;
          }
          if (next === "d") lastAtomSet = { kind: "digits" };
          else if (next === "D") lastAtomSet = { kind: "not_digits" };
          else if (next === "w") lastAtomSet = { kind: "word" };
          else if (next === "W") lastAtomSet = { kind: "not_word" };
          else if (next === "s") lastAtomSet = { kind: "space" };
          else if (next === "S") lastAtomSet = { kind: "not_space" };
          else if (next === "n" || next === "r" || next === "t" || next === "f" || next === "v") lastAtomSet = { kind: "space" };
          else if (decodedEscapeChar !== null) lastAtomSet = makeCharAtom(decodedEscapeChar);
          else if (next && !/[0bBcpPxu]/.test(next)) lastAtomSet = makeCharAtom(next);
          else lastAtomSet = ANY_ATOM;
          if (!isZeroWidth) recordAtom(lastAtomSet, adv);
          i = adv - 1;
          continue;
        }
        i++;
        continue;
      }
      if (inClass) {
        if (ch === "]") {
          inClass = false;
          const body = classStart >= 0 ? pat.slice(classStart, i) : "";
          lastAtomSet = parseCharClassAtomSet(body);
          lastAtomWeight = charClassWork(body);
          recordAtom(lastAtomSet, i + 1, lastAtomWeight);
        }
        continue;
      }
      if (ch === "[") {
        inClass = true;
        classStart = i + 1;
        const top = stack[stack.length - 1];
        top.hasComplex = true;
        top.sepComplex = true;
        top.branches[top.branches.length - 1] += "[]";
        continue;
      }
      if (ch === "(") {
        totalGroups++;
        if (prevWasGreedyUnbounded) hasGreedyExtendable = true;
        const parent = stack[stack.length - 1];
        parent.hasComplex = true;
        parent.sepComplex = true;
        const frame = makeFrame(prevWasUnboundedAtom, prevAtomSet, totalUnbounded, prevWasGreedyUnbounded);
        if (pat[i + 1] === "?") {
          if (pat[i + 2] === ":") {
            i += 2;
          } else if (pat[i + 2] === "=" || pat[i + 2] === "!") {
            frame.isLookaround = true;
            i += 2;
          } else if (pat[i + 2] === "<") {
            if (pat[i + 3] === "=" || pat[i + 3] === "!") {
              if (totalUnbounded > 0) return null;
              hasLookbehind = true;
              frame.isLookbehind = true;
              frame.isLookaround = true;
              i += 3;
            } else {
              const nm = /^[A-Za-z_$][A-Za-z0-9_$]*>/.exec(pat.slice(i + 3));
              if (nm) i = i + 2 + nm[0].length;
              else return null;
            }
          } else {
            // Reject ES2025 inline flag modifiers (?i:...), (?-i:...), and unknown (?...) forms.
            return null;
          }
        }
        if (frame.isLookaround) {
          hasLookaround = true;
          frame.hasComplex = true;
          frame.sepComplex = true;
          frame.hasQuant = true;
        }
        // Charge the opener to its enclosing scope, before entering a new lookbehind.
        recordWork(frame.isLookaround ? 4 : 2, 4);
        stack.push(frame);
        continue;
      }
      if (ch === ")") {
        if (stack.length <= 1) continue;
        const grp = stack.pop();
        const parent = stack[stack.length - 1];
        const endedUnbounded = grp.anyBranchEndedUnbounded || (!grp.isLookaround && grp.curBranchUnbounded);
        const endedGreedy = grp.anyBranchEndedGreedyUnbounded || (!grp.isLookaround && grp.curBranchGreedyUnbounded);
        const q = i + 1 < pat.length ? classifyQuant(pat[i + 1], pat, i + 1) : null;
        if (q && (grp.isLookaround || inLookaround())) return null;
        if (!grp.isLookaround) {
          checkAltFallback(grp);
          if (!inLookaround()) {
            const first = grp.branchFirstAtoms;
            if (!q?.optional && grp.branchHasFirst.every(Boolean)) {
              let groupFirst = first[0] || ANY_ATOM;
              if (first.length > 1) {
                groupFirst = first.some((atom) => atom.kind === "any" || atom.kind === "dot")
                  ? ANY_ATOM : { kind: "union", parts: first };
              }
              recordBranchFirst(parent, groupFirst);
            } else if (q?.optional || grp.bodyWork > 0 || grp.hasQuant || grp.hasAlt) {
              recordBranchFirst(parent, ANY_ATOM);
            }
          }
          if (grp.hasUnbounded) {
            parent.hasUnbounded = true;
            parent.branchHasUnbounded[parent.branchHasUnbounded.length - 1] = true;
          }
        }
        const restoredAtomSet = !grp.isLookaround && (grp.bodyWork > 0 || grp.hasQuant) ? ANY_ATOM : grp.savedPrevAtomSet;
        if (q && !q.repeating) {
          prevWasUnboundedAtom = endedUnbounded || grp.savedPrevUnbounded;
          prevWasGreedyUnbounded = endedGreedy || grp.savedPrevGreedy;
          prevAtomSet = endedUnbounded ? ANY_ATOM : restoredAtomSet;
          if (endedUnbounded) parent.curBranchUnbounded = true;
          if (endedGreedy) parent.curBranchGreedyUnbounded = true;
        }
        // An unquantified group and a fixed {1} group have the same branch cost.
        if (grp.hasAlt && (!q || (q.kind === "fixed" && !q.repeating))) {
          parent.hasAlt = true;
          parent.hasComplex = true;
          parent.sepComplex = true;
          if (!isPrefixFreeLiterals(grp)) {
            backtrackFactor *= grp.branches.length;
            if (++totalAmbiguousAlts > 2) return null;
          }
          if (++totalAltGroups > 6) return null;
        }
        if (q) {
          i = q.end;
          if (pat[i + 1] === "?") i++;
          if (q.tooBig || q.tooBigGroup) return null;
          if (q.repeating) {
            hasRepeatingGroup = true;
            // Applies to +, *, {n,}, AND bounded repeats {n}/{m,n} with max >= 2 on groups
            if (grp.hasQuant) return null;
            if (grp.hasAlt && !isPrefixFreeLiterals(grp)) return null;
            const factor = q.kind === "unbounded" ? 17 : (grp.repeatFactor * (q.max || 2));
            if (q.kind !== "unbounded" && factor > 16) return null;
            if (prevWasUnboundedAtom || grp.savedPrevUnbounded) return null;
            if (++totalUnbounded > 2) return null;
            if (q.kind !== "unbounded" && q.max >= 2) {
              totalExpandedWidth += grp.bodyWork * (q.max - 1);
            }
            tailWork += 2 + grp.loopOverhead * 2 + (grp.hasAlt ? grp.branches.length * 2 : 0);
            const wideRepeat = q.kind === "repeat" && grp.bodyWork * q.max > RIGHT_CTX;
            markUnbounded(parent, ANY_ATOM, (q.kind === "unbounded" || wideRepeat) && i === q.end);
            parent.repeatFactor = Math.max(parent.repeatFactor, factor);
          } else if (q.kind === "fixed") {
            parent.bodyWork += grp.bodyWork;
            parent.loopOverhead += grp.loopOverhead;
            parent.repeatFactor = Math.max(parent.repeatFactor, grp.repeatFactor);
          } else {
            // Optional group (? or {0,1})
            if (q.optional && i === q.end && grp.hasUnbounded) hasGreedyExtendable = true;
            backtrackFactor *= 2;
            if (grp.hasAlt) {
              if (!isPrefixFreeLiterals(grp)) return null;
              if (++totalOptAltGroups > 4) return null;
            }
            if (grp.hasQuant) {
              if (++totalOptAltGroups > 4) return null;
            }
            // Optional groups never separate adjacent unbounded quantifiers.
          }
          if (!grp.isLookaround && !q.repeating && totalUnbounded > grp.openedUnbounded) tailWork += 2;
          parent.hasQuant = true;
          parent.hasComplex = true;
          parent.sepComplex = true;
        } else {
          if (!grp.isLookaround) {
            parent.bodyWork += grp.bodyWork;
            parent.loopOverhead += grp.loopOverhead;
            if (totalUnbounded > grp.openedUnbounded) tailWork += 2;
          }
          if (grp.hasQuant) parent.hasQuant = true;
          parent.repeatFactor = Math.max(parent.repeatFactor, grp.repeatFactor);
          const groupDisjoint = grp.allBranchesDisjoint && grp.branchHasDisjoint;
          if (grp.isLookaround) {
            prevWasUnboundedAtom = grp.savedPrevUnbounded;
            prevWasGreedyUnbounded = grp.savedPrevGreedy;
            prevAtomSet = grp.savedPrevAtomSet;
          } else if (endedUnbounded) {
            markUnbounded(parent, ANY_ATOM, endedGreedy);
          } else if (
            (grp.hasRequiredAtom && !grp.hasAlt && !grp.hasQuant && (!grp.savedPrevUnbounded || groupDisjoint)) ||
            (!grp.hasQuant && grp.hasAlt && isPrefixFreeLiterals(grp, true) && (!grp.savedPrevUnbounded || groupDisjoint))
          ) {
            parent.hasRequiredAtom = true;
            if (!inLookaround()) {
              if (parent.savedPrevUnbounded && groupDisjoint) parent.branchHasDisjoint = true;
              clearPrevUnbounded();
            }
          } else {
            prevWasUnboundedAtom = grp.savedPrevUnbounded;
            prevWasGreedyUnbounded = grp.savedPrevGreedy;
            prevAtomSet = restoredAtomSet;
          }
        }
        lastAtomSet = ANY_ATOM;
        lastAtomWeight = 1;
        continue;
      }
      if (ch === "|") {
        hasAnyAlt = true;
        const top = stack[stack.length - 1];
        if (top.curBranchUnbounded) top.anyBranchEndedUnbounded = true;
        if (top.curBranchGreedyUnbounded) top.anyBranchEndedGreedyUnbounded = true;
        top.curBranchUnbounded = false;
        top.curBranchGreedyUnbounded = false;
        if (!top.branchHasDisjoint) top.allBranchesDisjoint = false;
        top.branchHasDisjoint = false;
        top.hasAlt = true;
        top.branches.push("");
        top.sepBranches.push("");
        top.branchFirstAtoms.push(null);
        top.branchHasFirst.push(false);
        top.branchHasUnbounded.push(false);
        prevWasUnboundedAtom = stack.length > 1 ? top.savedPrevUnbounded : false;
        prevWasGreedyUnbounded = stack.length > 1 ? top.savedPrevGreedy : false;
        prevAtomSet = stack.length > 1 ? top.savedPrevAtomSet : ANY_ATOM;
        lastAtomSet = ANY_ATOM;
        lastAtomWeight = 1;
        continue;
      }
      const q = classifyQuant(ch, pat, i);
      if (q) {
        if (inLookaround() || q.tooBig) return null;
        const top = stack[stack.length - 1];
        top.hasQuant = true;
        top.hasComplex = true;
        top.sepComplex = true;
        i = q.end;
        if (pat[i + 1] === "?") i++;
        if (q.kind === "unbounded" || q.kind === "repeat") {
          if (prevWasUnboundedAtom) return null;
          if (++totalUnbounded > 2) return null;
          if (lastAtomWeight > 1) tailWork += lastAtomWeight;
          markUnbounded(top, lastAtomSet, q.kind === "unbounded" && i === q.end);
          if (prevWasGreedyUnbounded) {
            trailingGreedy = i === pat.length - 1;
            disjointGreedy = (ch === "+" || ch === "*") &&
              prefixAtoms.some((atom) => areAtomsDisjoint(atom, lastAtomSet));
          }
        } else if (q.kind === "optional") {
          backtrackFactor *= 2;
        } else {
          plainAffixes = false;
          if (q.max >= 2) {
            totalFixedRepeats += q.max;
            const extra = (q.max - 1) * lastAtomWeight;
            // Backtracking can replay the whole repeat at every position in a preceding run.
            recordWork(extra, lastAtomWeight > 1 ? extra : 0, (4 * q.max - 1) * lastAtomWeight);
          }
        }
        // Fixed {n} and optional ?/{0,1} leave prevWasUnboundedAtom unchanged so a+a{1}a+ and a+b?a+ are rejected,
        // while exact fixed-width atoms like \d{4}-\d{2}-\d{2} and ^[0-9a-f]{32}$ do not consume totalUnbounded.
        continue;
      }
      lastAtomWeight = 1;
      const isZeroWidthAnchor = ch === "^" || ch === "$";
      if (isZeroWidthAnchor) {
        if (prevWasGreedyUnbounded) hasGreedyExtendable = true;
        if (stack.length > 1 || inLookaround() || totalUnbounded > 0 || (ch === "^" && i !== 0) || (ch === "$" && i !== pat.length - 1)) {
          recordWork(1, 1);
        }
        if (ch === "^" && i === 0 && !(pat.length > 1 && classifyQuant(pat[1], pat, 1))) anchorMode = "start";
        else if (ch === "$" && i === pat.length - 1 && anchorMode === "none") anchorMode = "end";
        else anchorMode = "complex";
      }
      if (ch === "." || isZeroWidthAnchor) {
        stack[stack.length - 1].hasComplex = true;
        stack[stack.length - 1].sepComplex = true;
        lastAtomSet = ch === "." ? DOT_ATOM : ANY_ATOM;
      } else {
        lastAtomSet = makeCharAtom(ch);
      }
      stack[stack.length - 1].branches[stack[stack.length - 1].branches.length - 1] += ch;
      stack[stack.length - 1].sepBranches[stack[stack.length - 1].sepBranches.length - 1] += ch;
      if (!isZeroWidthAnchor) recordAtom(lastAtomSet, i + 1);
    }
    const root = stack[0];
    if (overBudget()) return null;
    checkAltFallback(root);
    const unboundedStartAtoms = root.branchFirstAtoms
      .filter((_, i) => root.branchHasUnbounded[i])
      .map((atom) => atom || ANY_ATOM);
    if (hasGreedyUnbounded && hasAnyAlt) hasGreedyExtendable = true;
    if (anchorMode !== "none" && root.branches.length > 1) anchorMode = "complex";
    const linearFixed = totalUnbounded === 0 && backtrackFactor <= 8 &&
      totalExpandedWidth * backtrackFactor <= 64 && root.branches.length <= 8 &&
      (!hasLookbehind || (backtrackFactor === 1 && lookbehindWidth <= 16));
    // A disjoint prefix prevents successive starts from retrying the same long run.
    const linearRepeat = totalUnbounded === 1 && backtrackFactor === 1 && totalExpandedWidth <= 64 &&
      totalGroups === 0 && !root.hasAlt && anchorMode === "none" &&
      plainAffixes && prefixAtoms.length <= 32 &&
      (trailingGreedy || (disjointGreedy && Math.max(1, prefixAtoms.length) * Math.max(1, suffixAtoms) <= 128));
    return {
      isLinear: linearFixed || linearRepeat, anchorMode,
      hasAssertion: hasLookaround || hasWordBoundary, hasLookbehind,
      hasUnbounded: totalUnbounded > 0, hasRepeatingGroup, hasAnyAlt, hasGreedyExtendable, backtrackFactor,
      hasUnboundedAltFallback,
      mayStartUnbounded: unboundedStartAtoms.length
        ? (ch) => unboundedStartAtoms.some((atom) => charMayMatchAtom(ch, atom)) : null,
      heavyRepeat: hasRepeatingGroup && (totalGroups > 1 || tailWork > 11 || suffixAtoms > 5 || hasWordBoundary),
    };
  };

  const compileSafeFindRegex = (query, caseSensitive, useRegex) => {
    const q = String(query ?? "");
    const literal = {
      isLinear: true, anchorMode: "none", hasAssertion: false, hasLookbehind: false,
      hasUnbounded: false, hasRepeatingGroup: false, hasAnyAlt: false, hasGreedyExtendable: false,
      hasUnboundedAltFallback: false, mayStartUnbounded: null, heavyRepeat: false, backtrackFactor: 1,
    };
    if (!q) return { regex: null, invalidRegex: false, unsafeRegex: false, ...literal };
    const flags = caseSensitive ? "g" : "gi";
    const analysis = useRegex ? analyzeSafeFindRegex(q, caseSensitive) : literal;
    if (!analysis) return { ...literal, regex: null, invalidRegex: true, unsafeRegex: true, isLinear: false };
    try {
      const regex = new RegExp(useRegex ? q : escRegExp(q), flags);
      return { regex, invalidRegex: false, unsafeRegex: false, ...analysis };
    } catch {
      return { ...literal, regex: null, invalidRegex: true, unsafeRegex: false, isLinear: false };
    }
  };

  const DIRECT_LIMIT = 4096;
  const LEFT_CTX = 256;
  const ASSERT_CTX = 512;
  const VERIFY_MAX_SPAN = 65536;
  const VERIFY_COMPLEX_SPAN = 8192;
  const CORE_STRIDE = 1536;

  // Documents collect UTF-16 offsets. Data views need only the first non-empty match per value.
  const scanFindMatches = (compiled, text, totalDeadline, blockBudgetMs, hits, maxHits) => {
    const { regex: matcher, isLinear, anchorMode } = compiled;
    const complex = compiled.backtrackFactor > 1 || compiled.hasLookbehind;
    const directLimit = complex || compiled.heavyRepeat ? 2048 : DIRECT_LIMIT;
    const verifySpan = complex || compiled.hasRepeatingGroup ? VERIFY_COMPLEX_SPAN : VERIFY_MAX_SPAN;
    const limited = !isLinear && text.length > directLimit;
    if (limited && anchorMode === "complex") return { matched: false, truncated: true };

    const windowed = limited && anchorMode === "none";
    let windowStarted = windowed ? Date.now() : 0;
    const deadline = windowed ? Math.min(totalDeadline, windowStarted + blockBudgetMs) : totalDeadline;
    const start = limited && anchorMode === "end" ? text.length - directLimit : 0;
    const end = limited && anchorMode === "start" ? directLimit : text.length;
    let matched = false;
    let truncated = limited;
    let lastAcceptedEnd = 0;
    let earlierCheckedTo = 0;
    let lastVerifyMs = 0;
    let verifySlice;
    const verifyAt = (pos, end) => {
      const verifyStart = Date.now();
      if (verifyStart + lastVerifyMs > deadline) return -1;
      compiled.verifyRegex ??= new RegExp(matcher.source, matcher.ignoreCase ? "yi" : "y");
      if (verifySlice?.length !== end) verifySlice = end < text.length ? text.slice(0, end) : text;
      compiled.verifyRegex.lastIndex = pos;
      const length = compiled.verifyRegex.exec(verifySlice)?.[0].length ?? 0;
      lastVerifyMs = Date.now() - verifyStart;
      return length;
    };
    scan: for (let coreStart = start; coreStart < end; coreStart += CORE_STRIDE) {
      const coreEnd = windowed ? Math.min(coreStart + CORE_STRIDE, end) : end;
      const sliceStart = Math.max(0, coreStart - LEFT_CTX);
      const sliceEnd = Math.min(text.length, coreEnd + RIGHT_CTX);
      const sliced = sliceStart > 0 || sliceEnd < text.length;
      const slice = sliced ? text.slice(sliceStart, sliceEnd) : text;
      matcher.lastIndex = Math.max(sliceStart, lastAcceptedEnd) - sliceStart;
      while (matcher.lastIndex < slice.length) {
        if (Date.now() > deadline) {
          truncated = true;
          break scan;
        }
        const m = matcher.exec(slice);
        if (!m) break;
        if (!m[0].length) { matcher.lastIndex++; continue; }
        let absStart = sliceStart + m.index;
        let absEnd = absStart + m[0].length;
        if (absStart < lastAcceptedEnd) continue;
        if (absStart >= coreEnd) break;
        if (absStart < coreStart && absEnd <= coreStart) continue;
        // A branch cut off in an earlier window can start before this slice's left context.
        const minUnchecked = Math.max(lastAcceptedEnd, earlierCheckedTo);
        const checkEarlier = sliced && compiled.hasUnbounded && compiled.hasAnyAlt &&
          (sliceEnd < text.length || minUnchecked < sliceStart);
        const probeStart = checkEarlier ? minUnchecked : absStart;
        const atRightEdge = sliceEnd < text.length && absEnd === sliceEnd;
        const needsVerify = sliced && (compiled.hasAssertion || compiled.hasGreedyExtendable ||
          (compiled.hasUnbounded && (compiled.hasAnyAlt || atRightEdge)));
        if (!needsVerify && atRightEdge) break;
        let recoveredUnclipped = false;
        if (needsVerify) {
          const firstStart = Math.min(probeStart, absStart);
          let vEnd = Math.min(
            text.length,
            compiled.hasUnbounded ? Math.max(absEnd + ASSERT_CTX, firstStart + verifySpan) : absEnd + ASSERT_CTX,
          );
          if (vEnd < text.length && (compiled.hasGreedyExtendable || compiled.hasUnboundedAltFallback)) {
            truncated = true;
            break scan;
          }
          // Check earlier starts and the candidate against the same bounded prefix, in match order.
          let verifiedLength = 0;
          for (let p = firstStart; p <= absStart; p++) {
            verifiedLength = verifyAt(p, vEnd);
            if (verifiedLength < 0) {
              truncated = true;
              break scan;
            }
            if (!verifiedLength) {
              if (vEnd < text.length && p < absStart && compiled.mayStartUnbounded?.(text[p])) {
                truncated = true;
                break scan;
              }
              continue;
            }
            // Recheck only a positive recovery needing more context, within the original candidate's limit.
            const contextEnd = p + verifiedLength + ASSERT_CTX;
            if (p < absStart && vEnd < text.length && contextEnd > vEnd && contextEnd <= absStart + verifySpan) {
              vEnd = Math.min(text.length, contextEnd);
              if (verifyAt(p, vEnd) !== verifiedLength) {
                truncated = true;
                break scan;
              }
            }
            // Even a hit at the candidate itself is unclipped after ruling out all earlier starts.
            recoveredUnclipped = checkEarlier && probeStart < absStart;
            if (probeStart < absStart) earlierCheckedTo = p < absStart ? p + verifiedLength : absStart;
            absStart = p;
            break;
          }
          absEnd = absStart + verifiedLength;
          if (vEnd < text.length && (verifiedLength ? absEnd + ASSERT_CTX > vEnd : compiled.hasUnbounded)) {
            truncated = true;
            break scan;
          }
          if (!verifiedLength) {
            // A disproved candidate may contain a valid alternative at the very next UTF-16 unit.
            earlierCheckedTo = Math.max(earlierCheckedTo, absStart + 1);
            matcher.lastIndex = Math.max(absStart + 1, lastAcceptedEnd) - sliceStart;
            continue;
          }
          matcher.lastIndex = absEnd - sliceStart;
        }
        lastAcceptedEnd = absEnd;
        // A match crossing from the left context may be a clipped suffix. Skip its entire span.
        if (absStart < coreStart && !recoveredUnclipped) {
          truncated = true;
          continue;
        }
        matched = true;
        if (!hits) break scan;
        hits.push([absStart, absEnd]);
        if (hits.length >= maxHits) {
          truncated = true;
          break scan;
        }
      }
      if (coreEnd === end) break;
      // A synchronous exec cannot be interrupted. Reserve the last window's cost before starting another.
      const now = Date.now();
      if (now - windowStarted > deadline - now) break;
      windowStarted = now;
    }
    return { matched, truncated };
  };

  const encodeFileUrl = (absPath, version) => {
    const parts = String(absPath).split("/").map((seg) => encodeURIComponent(seg));
    const v = version ? `?v=${encodeURIComponent(version)}` : "";
    return `herdr-preview://file${parts.join("/")}${v}`;
  };

  const resolveLocalPath = (href, baseDir) => {
    if (!href || href.startsWith("#") || /^[a-z][a-z\d+.-]*:/i.test(href.replace(/[\\\t\n\r]/g, ""))) return null;
    let clean = href.split(/[?#]/)[0];
    try { clean = decodeURIComponent(clean); } catch {}
    if (!clean) return null;
    if (clean.startsWith("/")) return normalizePosix(clean);
    const base = String(baseDir || "/").replace(/\/+$/, "");
    return normalizePosix(`${base}/${clean}`);
  };

  const normalizePosix = (p) => {
    const parts = [];
    for (const seg of String(p).split("/")) {
      if (!seg || seg === ".") continue;
      if (seg === "..") parts.pop();
      else parts.push(seg);
    }
    return "/" + parts.join("/");
  };

  // --- Lightweight Offline Math Formatter (LaTeX subset -> clean styled HTML) ---
  const MATH_SYMS = Object.assign(Object.create(null), {
    alpha: "α", beta: "β", gamma: "γ", delta: "δ", epsilon: "ε", varepsilon: "ε",
    zeta: "ζ", eta: "η", theta: "θ", iota: "ι", kappa: "κ", lambda: "λ", mu: "μ",
    nu: "ν", xi: "ξ", pi: "π", rho: "ρ", sigma: "σ", tau: "τ", upsilon: "υ",
    phi: "φ", varphi: "φ", chi: "χ", psi: "ψ", omega: "ω",
    Gamma: "Γ", Delta: "Δ", Theta: "Θ", Lambda: "Λ", Xi: "Ξ", Pi: "Π",
    Sigma: "Σ", Phi: "Φ", Psi: "Ψ", Omega: "Ω",
    infty: "∞", pm: "±", mp: "∓", times: "×", cdot: "·", div: "÷",
    le: "≤", leq: "≤", ge: "≥", geq: "≥", ne: "≠", neq: "≠", approx: "≈", equiv: "≡",
    sim: "∼", simeq: "≃", propto: "∝", subset: "⊂", subseteq: "⊆", supset: "⊃", supseteq: "⊇",
    in: "∈", notin: "∉", cap: "∩", cup: "∪", emptyset: "∅", forall: "∀", exists: "∃",
    nabla: "∇", partial: "∂", sum: "∑", prod: "∏", int: "∫", iint: "∬", oint: "∮",
    to: "→", rightarrow: "→", leftarrow: "←", leftrightarrow: "↔", Rightarrow: "⇒", Leftarrow: "⇐",
    iff: "⇔", mapsto: "↦", ldots: "…", cdots: "⋯", vdots: "⋮", ddots: "⋱",
    langle: "⟨", rangle: "⟩", mid: "∣", parallel: "∥", perp: "⊥",
    mathbbR: "ℝ", mathbbN: "ℕ", mathbbZ: "ℤ", mathbbQ: "ℚ", mathbbC: "ℂ",
  });

  const MAX_MATH_DEPTH = 64;
  const renderMathHtml = (raw) => {
    let s = String(raw ?? "").trim();
    const readGroup = (str, pos) => {
      if (str[pos] !== "{") return [str[pos] || "", pos + 1];
      let depth = 0, i = pos;
      for (; i < str.length; i++) {
        if (str[i] === "{") depth++;
        else if (str[i] === "}") { depth--; if (depth === 0) break; }
      }
      return [str.slice(pos + 1, i), i + 1];
    };
    const convert = (input, depth = 0) => {
      if (depth > MAX_MATH_DEPTH) return escHtml(input);
      let out = "";
      let i = 0;
      while (i < input.length) {
        const ch = input[i];
        if (ch === "\\") {
          const rest = input.slice(i + 1);
          if (rest.startsWith("frac")) {
            let p = i + 5;
            while (input[p] === " ") p++;
            let [num, p1] = readGroup(input, p);
            while (input[p1] === " ") p1++;
            const [den, p2] = readGroup(input, p1);
            out += `<span class="math-frac"><span class="num">${convert(num, depth + 1)}</span><span class="den">${convert(den, depth + 1)}</span></span>`;
            i = p2;
            continue;
          }
          if (rest.startsWith("sqrt")) {
            let p = i + 5;
            while (input[p] === " ") p++;
            const [rad, p1] = readGroup(input, p);
            out += `<span class="math-sqrt">√<span class="rad">${convert(rad, depth + 1)}</span></span>`;
            i = p1;
            continue;
          }
          const cmd = /^([A-Za-z]+|[{},; !\\])/.exec(rest);
          if (cmd) {
            const name = cmd[1];
            i += 1 + name.length;
            if (name === "left" || name === "right") continue;
            if (name === "text" || name === "mathrm" || name === "mathbf" || name === "mathcal") {
              while (input[i] === " ") i++;
              const [grp, p1] = readGroup(input, i);
              i = p1;
              out += name === "mathbf" ? `<strong>${escHtml(grp)}</strong>` : `<span>${escHtml(grp)}</span>`;
              continue;
            }
            if (name === "mathbb") {
              while (input[i] === " ") i++;
              const [grp, p1] = readGroup(input, i);
              i = p1;
              const bbKey = `mathbb${grp.trim()}`;
              out += escHtml(Object.prototype.hasOwnProperty.call(MATH_SYMS, bbKey) ? MATH_SYMS[bbKey] : grp);
              continue;
            }
            if (name === "," || name === ";" || name === " ") { out += "&thinsp;"; continue; }
            if (name === "\\") { out += "<br>"; continue; }
            if (Object.prototype.hasOwnProperty.call(MATH_SYMS, name)) { out += MATH_SYMS[name]; continue; }
            out += escHtml(name);
            continue;
          }
        }
        if (ch === "^" || ch === "_") {
          const tag = ch === "^" ? "sup" : "sub";
          const [grp, p1] = readGroup(input, i + 1);
          out += `<${tag}>${convert(grp, depth + 1)}</${tag}>`;
          i = p1;
          continue;
        }
        if (ch === "{" || ch === "}") { i++; continue; }
        out += escHtml(ch);
        i++;
      }
      return out;
    };
    return convert(s, 0);
  };

  // --- Lightweight Syntax Highlighter (uses Herdr live --syn-* theme vars) ---
  const KEYWORDS = new Set([
    "async", "await", "break", "case", "catch", "class", "const", "continue", "default", "defer",
    "def", "del", "do", "elif", "else", "enum", "export", "extends", "false", "finally", "fn",
    "for", "from", "func", "function", "guard", "if", "impl", "import", "in", "interface", "is",
    "lambda", "let", "loop", "match", "mod", "mut", "new", "nil", "none", "None", "not", "null",
    "or", "and", "package", "private", "protocol", "pub", "public", "raise", "return", "self",
    "Self", "static", "struct", "super", "switch", "this", "throw", "throws", "trait", "true",
    "True", "False", "try", "type", "typeof", "undefined", "use", "var", "void", "where", "while",
    "with", "yield", "SELECT", "FROM", "WHERE", "JOIN", "LEFT", "RIGHT", "INNER", "GROUP", "BY",
    "ORDER", "LIMIT", "INSERT", "INTO", "VALUES", "UPDATE", "SET", "DELETE", "CREATE", "TABLE",
    "AS", "ON", "AND", "OR", "NOT", "IN", "NULL", "PRIMARY", "KEY",
  ]);

  const HASH_COMMENTS = new Set(
    "py python sh bash zsh shell yaml yml toml rb ruby r perl pl dockerfile makefile mk ini conf cfg env gitignore cmake nim elixir ex exs ps1 powershell coffee graphql gql".split(" ")
  );
  const CSS_LANGS = new Set(["css", "scss", "less"]);
  const HTML_LANGS = new Set(["html", "htm", "xml", "svg"]);
  const syntaxToken = (cls, text) => text ? `<span class="tok-${cls}">${escHtml(text)}</span>` : "";

  const highlightCodeLines = (lines, lang) => {
    const l = (lang || "").toLowerCase();
    if (!l || l === "text" || l === "txt" || l === "plain") return lines.map(escHtml);
    if (l === "diff" || l === "patch") {
      return lines.map((line) => {
        if (line.startsWith("+") && !line.startsWith("+++")) return syntaxToken("add", line);
        if (line.startsWith("-") && !line.startsWith("---")) return syntaxToken("del", line);
        if (line.startsWith("@@")) return syntaxToken("kw", line);
        return escHtml(line);
      });
    }

    const codeToken = /([a-z_][a-z_0-9]*)|(0x[\da-f]*|\d+(?:\.\d+)?)/iy;
    const cssToken = /(@[\w-]+)|(#[\w-]+)|([+-]?(?:\d*\.\d+|\d+)(?:e[+-]?\d+)?(?:[a-z]+|%)?)|((?:--|-?[_a-z\u0080-\uffff])[\w\u0080-\uffff-]*)/iy;
    const cssHex = /^#(?:[\da-f]{3,4}|[\da-f]{6}|[\da-f]{8})$/i;
    const isWord = /[\w]/;
    const tagStart = /<(\/?)([a-z][\w:.-]*|!doctype)(?=[\s/>]|$)/iy;
    const attrToken = /[^\s/<>="'`]+/y;
    const unquotedValue = /(?:[^\s>/]|\/(?!>))+/y;
    const embeddedClose = {
      style: /<\/style(?=[\s/>]|$)/ig,
      script: /<\/script(?=[\s/>]|$)/ig,
      title: /<\/title(?=[\s/>]|$)/ig,
    };
    const htmlTitle = l === "html" || l === "htm";

    let blockComment = false;
    let quote = "";
    let htmlComment = false;
    let cdata = false;
    let tag = null;
    let attrQuote = "";
    let expectValue = false;
    let embedded = "";
    let cssBlockDepth = 0;
    let cssGroupDepth = 0;
    let cssInValue = false;
    let cssInSupports = false;
    let cssSupportsValueDepth = 0;
    let cssSupportsFunctionDepth = 0;
    let cssStatementStart = 0;
    const cssColors = [];

    // Each range is consumed once. Spans close at line boundaries while lexer state carries over.
    const highlightRange = (line, mode, firstLine) => {
      const css = CSS_LANGS.has(mode);
      const allowSlashComment = !css || mode !== "css";
      const allowHash = HASH_COMMENTS.has(mode);
      const token = css ? cssToken : codeToken;
      let out = "";
      let plainStart = 0;
      const emit = (cls, start, end) => {
        const word = line.slice(start, end);
        out += escHtml(line.slice(plainStart, start));
        out += cls === "hex" && cssSupportsValueDepth === 0
          ? `<span data-css-hex="${cssColors.push(true) - 1}">${escHtml(word)}</span>`
          : syntaxToken(cls, word);
        plainStart = end;
      };
      for (let i = 0; i < line.length;) {
        const start = i;
        const ch = line[i];
        if (blockComment || line.startsWith("/*", i)) {
          const close = line.indexOf("*/", blockComment ? i : i + 2);
          blockComment = close < 0;
          i = blockComment ? line.length : close + 2;
          emit("com", start, i);
          continue;
        }
        if (quote || ch === '"' || ch === "'" || (!css && ch === "`")) {
          if (!quote) quote = line[i++];
          while (i < line.length) {
            if (line[i] === "\\") {
              i += 2;
            } else if (line[i++] === quote) {
              quote = "";
              break;
            }
          }
          if (quote !== "`" && i <= line.length) quote = "";
          i = Math.min(i, line.length);
          emit("str", start, i);
          continue;
        }
        if ((allowSlashComment && line.startsWith("//", i)) ||
            (allowHash && ch === "#") ||
            (firstLine && i === 0 && /^(?:[cm]?js|jsx|tsx?|javascript|typescript)$/.test(mode) && line.startsWith("#!/")) ||
            (mode === "sql" && line.startsWith("--", i))) {
          emit("com", i, line.length);
          break;
        }
        token.lastIndex = i;
        const m = token.exec(line);
        if (!m) {
          if (css) {
            if (ch === "\\") { i += 2; continue; }
            if (ch === "(" || ch === "[") cssGroupDepth++;
            else if (ch === ")" || ch === "]") {
              if (cssSupportsValueDepth === cssGroupDepth) cssSupportsValueDepth = 0;
              if (cssSupportsFunctionDepth === cssGroupDepth) cssSupportsFunctionDepth = 0;
              cssGroupDepth = Math.max(0, cssGroupDepth - 1);
            } else if (ch === ":" && cssInSupports && cssGroupDepth > 0 &&
                       cssSupportsFunctionDepth === 0 && cssSupportsValueDepth === 0) {
              cssSupportsValueDepth = cssGroupDepth;
            } else if (cssGroupDepth === 0) {
              if (ch === ":" && cssBlockDepth > 0) cssInValue = true;
              if (ch === "{" || ch === "}" || ch === ";") {
                if (ch === "{") {
                  // A nested rule can look like a declaration until its opening brace.
                  cssColors.fill(false, cssStatementStart);
                  cssBlockDepth++;
                } else if (ch === "}") cssBlockDepth = Math.max(0, cssBlockDepth - 1);
                cssInValue = false;
                cssInSupports = false;
                cssStatementStart = cssColors.length;
              }
            }
          }
          i++;
          continue;
        }
        const word = m[0];
        i += word.length;
        let cls = "";
        if (css) {
          if (m[1]) {
            cls = "kw";
            if (cssGroupDepth === 0 && word.toLowerCase() === "@supports") cssInSupports = true;
          } else if (m[2] && (cssInValue || cssSupportsValueDepth > 0) && cssHex.test(word)) cls = "hex";
          else if (m[3]) cls = "num";
          else if (m[4] && line[i] === "(") {
            cls = "fn";
            if (cssInSupports && cssSupportsFunctionDepth === 0) cssSupportsFunctionDepth = cssGroupDepth + 1;
          }
        } else if (m[2]) {
          if ((start === 0 || !isWord.test(line[start - 1])) && !isWord.test(line[i] || "")) cls = "num";
        } else if (KEYWORDS.has(word)) cls = "kw";
        else if (word[0] >= "A" && word[0] <= "Z") cls = "type";
        else if (line[i] === "(") cls = "fn";
        if (cls) emit(cls, start, i);
      }
      return out + escHtml(line.slice(plainStart));
    };

    const highlightMarkup = (line) => {
      let out = "";
      for (let i = 0; i < line.length;) {
        if (embedded) {
          const closeTag = embeddedClose[embedded];
          closeTag.lastIndex = i;
          const close = closeTag.exec(line);
          const end = close?.index ?? line.length;
          const text = line.slice(i, end);
          out += embedded === "title" ? escHtml(text) : highlightRange(text, embedded === "style" ? "css" : "js", false);
          i = end;
          if (!close) break;
          embedded = quote = "";
          blockComment = false;
          cssBlockDepth = cssGroupDepth = 0;
          cssInValue = cssInSupports = false;
          cssSupportsValueDepth = cssSupportsFunctionDepth = 0;
          cssStatementStart = cssColors.length;
        }
        if (cdata || (!htmlComment && tag === null && line.startsWith("<![CDATA[", i))) {
          const close = line.indexOf("]]>", cdata ? i : i + 9);
          cdata = close < 0;
          const end = cdata ? line.length : close + 3;
          out += escHtml(line.slice(i, end));
          i = end;
        } else if (htmlComment || (tag === null && line.startsWith("<!--", i))) {
          const close = line.indexOf("-->", htmlComment ? i : i + 4);
          htmlComment = close < 0;
          const end = htmlComment ? line.length : close + 3;
          out += syntaxToken("com", line.slice(i, end));
          i = end;
        } else if (tag !== null) {
          const ch = line[i];
          if (attrQuote || (expectValue && (ch === '"' || ch === "'"))) {
            const close = attrQuote ? line.indexOf(attrQuote, i) : line.indexOf(ch, i + 1);
            attrQuote = close < 0 ? attrQuote || ch : "";
            const end = close < 0 ? line.length : close + 1;
            out += syntaxToken("str", line.slice(i, end));
            i = end;
            expectValue = false;
          } else if (ch === ">" || line.startsWith("/>", i)) {
            if (ch === ">" && (tag === "style" || tag === "script" || (htmlTitle && tag === "title"))) embedded = tag;
            const end = i + (ch === ">" ? 1 : 2);
            out += escHtml(line.slice(i, end));
            i = end;
            tag = null;
            expectValue = false;
          } else if (ch === "=") {
            expectValue = true;
            out += ch;
            i++;
          } else {
            const attr = expectValue ? unquotedValue : attrToken;
            attr.lastIndex = i;
            const value = attr.exec(line)?.[0];
            if (value) {
              out += syntaxToken(expectValue ? "str" : tag === "!doctype" ? "kw" : "attr", value);
              i += value.length;
              expectValue = false;
            } else {
              out += escHtml(ch);
              i++;
            }
          }
        } else {
          tagStart.lastIndex = i;
          const opening = tagStart.exec(line);
          if (opening) {
            const [, slash, name] = opening;
            tag = slash ? "" : name.toLowerCase();
            out += escHtml("<" + slash) + syntaxToken("kw", name);
            i += opening[0].length;
          } else {
            const next = line.indexOf("<", i + 1);
            const end = next < 0 ? line.length : next;
            out += escHtml(line.slice(i, end));
            i = end;
          }
        }
      }
      return out;
    };
    const output = HTML_LANGS.has(l) ? lines.map(highlightMarkup) : lines.map((line, i) => highlightRange(line, l, i === 0));
    if (!cssColors.length) return output;
    return output.map((line) => line.replace(/<span data-css-hex="(\d+)">(#[\da-f]+)<\/span>/gi,
      (_match, index, color) => cssColors[index] ? syntaxToken("hex", color) : color));
  };

  const highlightCode = (code, lang) => highlightCodeLines(String(code ?? "").split("\n"), lang).join("\n");

  // --- Full GFM Markdown Renderer ---
  const slugify = (text) => {
    const base = String(text ?? "")
      .normalize("NFC")
      .toLowerCase()
      .replace(/<[^>]+>/g, "");
    try {
      return base.replace(/[^\p{L}\p{N}\s_-]/gu, "").trim().replace(/\s+/g, "-");
    } catch {
      return base.replace(/[^\w\s-]/g, "").trim().replace(/\s+/g, "-");
    }
  };

  const decodeAnchorFragment = (raw) => {
    const s = String(raw ?? "").replace(/^#/, "");
    try { return decodeURIComponent(s); } catch { return s; }
  };

  const findAnchorTarget = (raw) => {
    const trimmed = String(raw ?? "").replace(/^#/, "");
    if (!trimmed) return null;
    const decoded = decodeAnchorFragment(trimmed);
    const nfcLower = decoded.normalize("NFC").toLowerCase();
    const norm = slugify(decoded);
    const candidates = [trimmed, trimmed.toLowerCase(), decoded, decoded.toLowerCase(), nfcLower, norm];
    for (const id of candidates) {
      if (!id) continue;
      const el = document.getElementById(id);
      if (el) return el;
    }
    return null;
  };

  const isAsciiBox = (lang, src) =>
    (!lang || lang === "text" || lang === "txt") &&
    /^\+(?:[-=]{3,}\+)+[ \t]*$/m.test(src) &&
    /^\|[^\n]*\|[ \t]*$/m.test(src);

  function* inlineCodeSpans(text) {
    const runs = Array.from(text.matchAll(/`+/g));
    const nextByLength = new Map();
    const openers = new Array(runs.length);
    for (let i = runs.length - 1; i >= 0; i--) {
      const { index } = runs[i];
      let start = index;
      while (start > 0 && text[start - 1] === "\\") start--;
      const escaped = (index - start) % 2;
      const runLength = runs[i][0].length;
      const length = runLength - escaped;
      const close = nextByLength.get(length);
      if (close !== undefined) openers[i] = { start: index + escaped, length, close };
      // Inside a code span, a backslash does not shorten the closing run.
      nextByLength.set(runLength, i);
    }
    for (let i = 0; i < runs.length; i++) {
      if (!openers[i]) continue;
      const { start, length, close } = openers[i];
      const bodyEnd = runs[close].index;
      yield { start, bodyStart: start + length, bodyEnd, end: bodyEnd + length };
      i = close;
    }
  }

  const mapInlineCode = (text, plain, code) => {
    let out = "";
    let last = 0;
    for (const { start, bodyStart, bodyEnd, end } of inlineCodeSpans(text)) {
      out += plain(text.slice(last, start)) + code(text.slice(bodyStart, bodyEnd), bodyStart - start);
      last = end;
    }
    return out + plain(text.slice(last));
  };

  const unescapeTablePipes = (text) => text.replace(/\\\|/g, "|");
  const replaceMarkdownEscapes = (text, tableCell, replace) => text.replace(/\\+([!-/:-@\[-`{-~])?/g,
    (match, punctuation = "") => {
      const count = match.length - punctuation.length;
      const pairs = "\\".repeat(Math.floor(count / 2));
      const odd = count % 2;
      if (punctuation && (odd || (tableCell && punctuation === "|"))) return replace(pairs + punctuation);
      return (pairs ? replace(pairs) : "") + (odd ? "\\" : "") + punctuation;
    });

  const tableCellTsv = (text) => mapInlineCode(text,
    (plain) => replaceMarkdownEscapes(plain, true, (value) => value),
    (body, length) => {
      const delimiter = "`".repeat(length);
      return delimiter + unescapeTablePipes(body) + delimiter;
    });

  const renderInline = (text, ctx, sharedState = null) => {
    const state = sharedState || { html: [], plain: [] };
    const stash = (html, plain = "", tokenType = "P") => {
      const id = `\u0000${tokenType}${state.html.length}\u0000`;
      state.html.push(html);
      state.plain.push(String(plain ?? ""));
      return id;
    };
    const expandPlain = (raw) =>
      String(raw ?? "").replace(/\u0000[EP](\d+)\u0000/g, (_m, idx) => state.plain[Number(idx)] ?? "").replace(/\u0000/g, "");

    let s = sharedState ? String(text ?? "") : String(text ?? "").replace(/\u0000/g, "");

    s = mapInlineCode(s, (plain) => plain, (raw) => {
      const body = (ctx.tableCell ? unescapeTablePipes(raw) : raw).trim();
      return stash(`<code class="inline-code">${escHtml(body)}</code>`, body);
    });

    // Inline math $...$ (single-line, non-empty, not currency like $50, Safari 16.0+ compatible, O(N) linear time)
    const replaceInlineMath = (input) => {
      if (!input.includes("$")) return input;
      const lines = input.split("\n");
      const outLines = new Array(lines.length);
      for (let li = 0; li < lines.length; li++) {
        const line = lines[li];
        const n = line.length;
        if (!line.includes("$")) { outLines[li] = line; continue; }
        // Single linear pass to collect all valid closing '$' positions on this line
        const closers = [];
        for (let j = 1; j < n; j++) {
          if (line[j] === "$" && line[j - 1] !== "\\" && !/\s/.test(line[j - 1])) {
            const after = line[j + 1] || "";
            if (!/\d/.test(after) && after !== "$") {
              closers.push(j);
            }
          }
        }
        if (closers.length === 0) { outLines[li] = line; continue; }
        let out = "";
        let idx = 0;
        let cPtr = 0;
        while (idx < n) {
          const ch = line[idx];
          const prev = idx > 0 ? line[idx - 1] : "";
          if (ch === "$" && prev !== "\\" && prev !== "$" && line[idx + 1] !== "$" && line[idx + 1] && !/\s/.test(line[idx + 1])) {
            while (cPtr < closers.length && closers[cPtr] <= idx + 1) cPtr++;
            if (cPtr < closers.length) {
              const found = closers[cPtr];
              const expr = line.slice(idx + 1, found);
              out += stash(`<span class="math-inline">${renderMathHtml(expr)}</span>`, expr);
              idx = found + 1;
              cPtr++;
              continue;
            }
            // No more valid closers on this line — append remainder in O(1) slice
            out += line.slice(idx);
            break;
          }
          out += ch;
          idx++;
        }
        outLines[li] = out;
      }
      return outLines.join("\n");
    };
    s = replaceInlineMath(s);
    s = replaceMarkdownEscapes(s, ctx.tableCell, (value) => stash(escHtml(value), value, "E"));

    // Only escape tokens can stand in for punctuation in destinations and titles.
    const target = /\(((?:[^)\s\u0000]|\u0000E\d+\u0000)+)(?:\s+"((?:[^"\u0000]|\u0000E\d+\u0000)*)")?\)/.source;
    s = s.replace(new RegExp(/!\[([^\]]*)\]/.source + target, "g"), (_m, rawAlt, rawSrc, rawTitle) => {
      const alt = expandPlain(rawAlt);
      const title = rawTitle !== undefined ? expandPlain(rawTitle) : alt;
      const src = expandPlain(rawSrc);
      const local = resolveLocalPath(src, ctx.baseDir);
      if (!local) {
        return stash(`<span class="md-img-missing">[External image blocked: ${escHtml(alt || src)}]</span>`, alt || src);
      }
      const url = encodeFileUrl(local, ctx.docVersion);
      return stash(
        `<img class="md-inline-img" src="${escHtml(url)}" alt="${escHtml(alt)}" title="${escHtml(title)}" data-zoomable="1">`,
        alt,
      );
    });

    // Links share placeholders across nested label rendering.
    s = s.replace(new RegExp(/\[([^\]]+)\]/.source + target, "g"), (_m, label, rawHref, rawTitle) => {
      const renderedLabel = renderInline(label, ctx, state);
      const href = expandPlain(rawHref);
      const cleanTitle = expandPlain(rawTitle);
      const plainLabel = expandPlain(label);
      const tAttr = cleanTitle ? ` title="${escHtml(cleanTitle)}"` : "";
      if (href.startsWith("#")) {
        return stash(`<a href="${escHtml(href)}" data-anchor="${escHtml(href.slice(1))}"${tAttr}>${renderedLabel}</a>`, plainLabel);
      }
      if (/^(?:https?:|mailto:)/i.test(href)) {
        return stash(`<a href="${escHtml(href)}" data-external="${escHtml(href)}"${tAttr}>${renderedLabel}</a>`, plainLabel);
      }
      const linkBase = ctx.logicalBaseDir || ctx.baseDir;
      const hashIdx = href.indexOf("#");
      const rawTarget = hashIdx >= 0 ? href.slice(0, hashIdx) : href;
      const anchor = hashIdx >= 0 ? href.slice(hashIdx + 1) : "";
      const resolved = resolveLocalPath(rawTarget, linkBase);
      if (!resolved) return stash(renderedLabel, plainLabel);
      const anchorAttr = anchor ? ` data-file-anchor="${escHtml(anchor)}"` : "";
      return stash(`<a href="#" data-file="${escHtml(resolved)}"${anchorAttr}${tAttr}>${renderedLabel}</a>`, plainLabel);
    });

    s = escHtml(s);

    // Autolinks https://... (exclude sentinel \u0000 and stash so emphasis cannot mutate attributes)
    s = s.replace(/(^|[\s(])(https?:\/\/[^\s<)\u0000]+)/g, (_m, pre, url) =>
      `${pre}${stash(`<a href="${url}" data-external="${url}">${url}</a>`, url)}`
    );

    // Bold + Italic, Bold, Italic, Strikethrough
    s = s.replace(/\*\*\*([^*]+)\*\*\*/g, "<strong><em>$1</em></strong>");
    s = s.replace(/\*\*([^*]+)\*\*/g, "<strong>$1</strong>");
    s = s.replace(/(^|\W)__(?!\s)([^_]*[^\s_])__(?!\w)/g, "$1<strong>$2</strong>");
    s = s.replace(/(^|[^\w])\*([^*\n]+)\*(?!\w)/g, "$1<em>$2</em>");
    s = s.replace(/(^|\W)_(?!\s)([^_\n]*[^\s_])_(?!\w)/g, "$1<em>$2</em>");
    s = s.replace(/~~([^~]+)~~/g, "<del>$1</del>");

    // Restore placeholders only at top-level (bounded passes expand stashed tokens inside link labels)
    if (!sharedState) {
      for (let pass = 0; pass < 4 && s.includes("\u0000"); pass++) {
        s = s.replace(/\u0000[EP](\d+)\u0000/g, (_m, idx) => state.html[Number(idx)] ?? "");
      }
    }
    return s;
  };

  const splitTableRow = (line) => {
    let inner = line.trim();
    if (inner.startsWith("|")) inner = inner.slice(1);
    if (inner.endsWith("|") && !inner.endsWith("\\|")) inner = inner.slice(0, -1);
    const spans = inlineCodeSpans(inner);
    let span = spans.next().value;
    const cells = [];
    let cur = "";
    for (let i = 0; i < inner.length; i++) {
      if (i === span?.start) {
        cur += inner.slice(i, span.end);
        i = span.end - 1;
        span = spans.next().value;
      } else if (inner[i] === "\\" && inner[i + 1] === "|") { cur += "\\|"; i++; }
      else if (inner[i] === "|") { cells.push(cur.trim()); cur = ""; }
      else cur += inner[i];
    }
    cells.push(cur.trim());
    return cells.map((cell) => cell.replace(/\t/g, " "));
  };

  const isTableSep = (line) => /^\s*\|?\s*:?-{3,}:?\s*(?:\|\s*:?-{3,}:?\s*)+\|?\s*$/.test(line);

  const imgLineRe = /^\s*!\[([^\]]*)\]\(\s*(?:<([^>]+)>|((?:\\[^\s]|[^)\s\\])+))(?:\s+"((?:\\.|[^"\\])*)")?\s*\)\s*$/;
  const imageFields = (line) => {
    const [, alt, path, src, title] = imgLineRe.exec(line);
    return [alt, path ?? src, title].map(field => replaceMarkdownEscapes(field ?? "", false, value => value));
  };

  const renderCarousel = (body, ctx) => {
    const pages = body.split(/^[ \t]*<!--[ \t]*slide[ \t]*-->[ \t]*$/im, 17);
    if (pages.length > 16) return null;
    const slides = [];
    for (const page of pages) {
      const line = page.trim();
      if (line.includes("\n") || !imgLineRe.test(line)) return null;
      const [alt, src] = imageFields(line);
      const local = src.replace(/^file:\/\/(?=\/)/i, "");
      const path = resolveLocalPath(local, ctx.baseDir);
      if (!path || /[\x00-\x1f]/.test(path) || /^(?:\/|%2f){2}/i.test(local) ||
          !/\.(?:png|jpe?g|gif|webp|bmp|svg)$/i.test(path)) return null;
      slides.push({ url: escHtml(encodeFileUrl(path, ctx.docVersion)), caption: escHtml(alt || path.split("/").pop()) });
    }
    // Keep every caption in Find's text tree, but decode only the current image.
    const captions = slides.map(({ url, caption }, i) =>
      `<span data-src="${url}"${i ? " hidden" : ""}>${caption}</span>`).join("");
    const controls = slides.length === 1 ? "" : `<div class="glass-btn-group">` +
      `<button class="card-btn" data-step="-1" aria-label="Previous slide">${SVG_CHEVRON}</button>` +
      `<button class="card-btn" data-step="1" aria-label="Next slide">${SVG_CHEVRON}</button></div>`;
    return `<figure class="md-image-fig md-carousel" aria-label="Image carousel">` +
      `<div class="code-card-head"><span aria-live="polite">Slide 1 of ${slides.length}</span>${controls}</div>` +
      `<button class="slide-zoom" aria-label="Open image in lightbox">` +
      `<img src="${slides[0].url}" alt="${slides[0].caption}" data-zoomable="1"></button>` +
      `<figcaption>${captions}</figcaption></figure>`;
  };

  const showSlide = (gallery, step, target) => {
    const slides = Array.from(gallery.querySelectorAll("figcaption [data-src]"));
    const current = slides.findIndex(item => !item.hidden);
    const index = target ? slides.indexOf(target) : (current + step + slides.length) % slides.length;
    if (index === current) return;
    slides[current].hidden = true;
    const slide = slides[index];
    slide.hidden = false;
    const img = gallery.querySelector("img");
    img.alt = slide.textContent;
    img.src = slide.dataset.src;
    gallery.querySelector("[aria-live]").textContent = `Slide ${index + 1} of ${slides.length}`;
    syncScrollbars();
  };

  const renderMarkdownToHtml = (source, ctx) => {
    const lines = String(source ?? "").replace(/\r\n?/g, "\n").split("\n");
    const out = [];
    const slugCounts = new Map();
    const usedSlugs = new Set();
    let i = 0;

    const nextSlug = (raw) => {
      const base = slugify(raw) || "section";
      if (!usedSlugs.has(base)) {
        usedSlugs.add(base);
        slugCounts.set(base, slugCounts.get(base) || 0);
        return base;
      }
      let n = (slugCounts.get(base) || 0) + 1;
      while (usedSlugs.has(`${base}-${n}`)) n++;
      slugCounts.set(base, n);
      const slug = `${base}-${n}`;
      usedSlugs.add(slug);
      return slug;
    };

    const MAX_BLOCK_DEPTH = 12;
    const parseBlock = (arr, depth = 0) => {
      let k = 0;
      const parts = [];
      while (k < arr.length) {
        const line = arr[k];
        if (!line.trim()) { k++; continue; }

        // Display math $$ ... $$
        if (/^\s*\$\$\s*$/.test(line)) {
          const start = k + 1;
          k++;
          while (k < arr.length && !/^\s*\$\$\s*$/.test(arr[k])) k++;
          const expr = arr.slice(start, k).join("\n");
          if (k < arr.length) k++;
          parts.push(`<div class="math-block">${renderMathHtml(expr)}</div>`);
          continue;
        }
        const oneLineMath = /^\s*\$\$(.+)\$\$\s*$/.exec(line);
        if (oneLineMath) {
          parts.push(`<div class="math-block">${renderMathHtml(oneLineMath[1])}</div>`);
          k++;
          continue;
        }

        // Fenced code / Mermaid
        const fenceMatch = /^\s*(`{3,}|~{3,})\s*([^\s`~]*).*$/.exec(line);
        if (fenceMatch) {
          const fenceChar = fenceMatch[1][0];
          const fenceLen = fenceMatch[1].length;
          const lang = (fenceMatch[2] || "").trim().toLowerCase();
          const codeLines = [];
          let closed = false;
          k++;
          while (k < arr.length) {
            const close = new RegExp(`^\\s*${fenceChar}{${fenceLen},}\\s*$`);
            if (close.test(arr[k])) { closed = true; k++; break; }
            codeLines.push(arr[k]);
            k++;
          }
          const body = codeLines.join("\n");
          const gallery = lang === "carousel" && closed && renderCarousel(body, ctx);
          if (gallery) {
            parts.push(gallery);
          } else if (lang === "mermaid") {
            const mid = `mmd-${++mermaidCounter}`;
            mermaidSources.set(mid, body);
            parts.push(
              `<div class="mermaid-card" data-mermaid-id="${mid}">` +
                `<div class="code-card-head"><span class="code-lang">mermaid</span>` +
                `<div class="glass-btn-group"><button class="card-btn" data-copy-b64="${utf8ToBase64(body)}">${SVG_COPY}<span class="btn-lbl">Copy</span></button>` +
                `<button class="card-btn" data-zoom-mermaid="${mid}" title="Open in lightbox">${SVG_FIT}<span class="btn-lbl">Zoom</span></button></div></div>` +
                `<div class="mermaid-stage" id="${mid}"><span class="mermaid-status">Rendering diagram…</span></div>` +
              `</div>`
            );
          } else {
            const ascii = isAsciiBox(lang, body);
            const label = lang || "text";
            const b64 = utf8ToBase64(body);
            parts.push(
              `<div class="code-card">` +
                `<div class="code-card-head"><span class="code-lang">${escHtml(label)}</span>` +
                `<div class="glass-btn-group"><button class="card-btn" data-copy-b64="${b64}">${SVG_COPY}<span class="btn-lbl">Copy</span></button></div></div>` +
                `<pre class="${ascii ? "ascii-art" : ""}"><code>${highlightCode(body, lang)}</code></pre>` +
              `</div>`
            );
          }
          continue;
        }

        // ATX Headings
        const hMatch = /^\s{0,3}(#{1,6})\s+(.+?)\s*#*\s*$/.exec(line);
        if (hMatch) {
          const lvl = hMatch[1].length;
          const slug = nextSlug(hMatch[2]);
          parts.push(`<h${lvl} id="${escHtml(slug)}">${renderInline(hMatch[2], ctx)}</h${lvl}>`);
          k++;
          continue;
        }

        // Horizontal rule
        if (/^\s{0,3}(?:---+|\*\*\*+|___+)\s*$/.test(line)) {
          parts.push("<hr>");
          k++;
          continue;
        }

        // Blockquotes & GitHub Alerts
        if (/^\s{0,3}>/.test(line)) {
          const qLines = [];
          while (k < arr.length && /^\s{0,3}>/.test(arr[k])) {
            qLines.push(arr[k].replace(/^\s{0,3}>\s?/, ""));
            k++;
          }
          const alertMatch = /^\[!(NOTE|TIP|IMPORTANT|WARNING|CAUTION)\]\s*$/i.exec((qLines[0] || "").trim());
          if (depth >= MAX_BLOCK_DEPTH) {
            parts.push(`<blockquote><p>${escHtml(qLines.join("\n"))}</p></blockquote>`);
          } else if (alertMatch) {
            const kind = alertMatch[1].toLowerCase();
            const innerHtml = parseBlock(qLines.slice(1), depth + 1);
            parts.push(`<div class="md-alert md-alert-${kind}"><div class="md-alert-title">${alertMatch[1].toUpperCase()}</div>${innerHtml}</div>`);
          } else {
            parts.push(`<blockquote>${parseBlock(qLines, depth + 1)}</blockquote>`);
          }
          continue;
        }

        // GFM Table
        if (k + 1 < arr.length && line.includes("|") && isTableSep(arr[k + 1])) {
          const rawTableLines = [line, arr[k + 1]];
          const headers = splitTableRow(line);
          const aligns = splitTableRow(arr[k + 1]).map((cell) => {
            const c = cell.trim();
            if (c.startsWith(":") && c.endsWith(":")) return "center";
            if (c.endsWith(":")) return "right";
            return "left";
          });
          k += 2;
          const rows = [];
          while (k < arr.length && arr[k].includes("|") && arr[k].trim()) {
            rawTableLines.push(arr[k]);
            const cells = splitTableRow(arr[k]);
            if (cells.length > headers.length) {
              const lastColumn = headers.length - 1;
              cells[lastColumn] = cells.splice(lastColumn).join(" | ");
            }
            while (cells.length < headers.length) cells.push("");
            rows.push(cells);
            k++;
          }
          const tsv = [headers, ...rows].map((r) => r.map(tableCellTsv).join("\t")).join("\n");
          const mdRaw = rawTableLines.join("\n");
          const tsvB64 = utf8ToBase64(tsv);
          const mdB64 = utf8ToBase64(mdRaw);
          const tableCtx = { ...ctx, tableCell: true };
          const thead = `<tr>${headers.map((h, idx) => `<th style="text-align:${aligns[idx] || "left"}">${renderInline(h, tableCtx)}</th>`).join("")}</tr>`;
          const tbody = rows.map((r) =>
            `<tr>${r.map((cell, idx) => `<td style="text-align:${aligns[idx] || "left"}">${renderInline(cell, tableCtx)}</td>`).join("")}</tr>`
          ).join("");
          parts.push(
            `<div class="table-card">` +
              `<div class="table-head-bar"><span>${rows.length} rows · ${headers.length} cols</span>` +
              `<div class="glass-btn-group">` +
                `<button class="card-btn" data-copy-b64="${tsvB64}">${SVG_COPY}<span class="btn-lbl">TSV</span></button>` +
                `<span class="glass-btn-sep" aria-hidden="true"></span>` +
                `<button class="card-btn" data-copy-b64="${mdB64}"><span class="btn-lbl">Markdown</span></button>` +
              `</div></div>` +
              `<div class="table-scroll"><table><thead>${thead}</thead><tbody>${tbody}</tbody></table></div>` +
            `</div>`
          );
          continue;
        }

        // Lists (unordered & ordered & GFM task items)
        const listMatch = /^(\s*)([-*+]|\d+[.)])\s+(.*)$/.exec(line);
        if (listMatch) {
          const ordered = /^\d/.test(listMatch[2]);
          const tag = ordered ? "ol" : "ul";
          const items = [];
          while (k < arr.length) {
            const lm = /^(\s*)([-*+]|\d+[.)])\s+(.*)$/.exec(arr[k]);
            if (!lm || /^\d/.test(lm[2]) !== ordered) break;
            let text = lm[3];
            k++;
            while (k < arr.length && arr[k].trim() && !/^(\s*)([-*+]|\d+[.)])\s+/.test(arr[k]) && !/^\s{0,3}(#{1,6}\s|>|`{3}|~{3}|---|\*\*\*)/.test(arr[k])) {
              text += " " + arr[k].trim();
              k++;
            }
            const task = /^\[([ xX])\]\s+(.*)$/.exec(text);
            if (task) {
              const checked = task[1].toLowerCase() === "x";
              items.push(`<li class="task-item"><span class="task-box ${checked ? "checked" : ""}">${checked ? "✓" : ""}</span>${renderInline(task[2], ctx)}</li>`);
            } else {
              items.push(`<li>${renderInline(text, ctx)}</li>`);
            }
          }
          parts.push(`<${tag}>${items.join("")}</${tag}>`);
          continue;
        }

        // Image-only lines grouped cleanly into a responsive image row
        if (imgLineRe.test(line)) {
          const figs = [];
          while (k < arr.length && imgLineRe.test(arr[k])) {
            const [alt, rawSrc, title] = imageFields(arr[k]);
            const local = resolveLocalPath(rawSrc, ctx.baseDir);
            if (local) {
              const url = encodeFileUrl(local, ctx.docVersion);
              const cap = title || alt;
              figs.push(
                `<figure class="md-image-fig">` +
                  `<img src="${escHtml(url)}" alt="${escHtml(alt)}" data-zoomable="1">` +
                  (cap ? `<figcaption>${escHtml(cap)}</figcaption>` : "") +
                `</figure>`
              );
            } else {
              figs.push(`<figure class="md-image-fig"><div class="md-img-missing">External image blocked (${escHtml(rawSrc)})</div></figure>`);
            }
            k++;
          }
          parts.push(`<div class="md-image-row">${figs.join("")}</div>`);
          continue;
        }

        // Paragraph (also supports Setext heading underline)
        const pLines = [line];
        k++;
        if (k < arr.length && /^\s{0,3}(===+|---+)\s*$/.test(arr[k]) && !line.includes("|")) {
          const lvl = arr[k].trim().startsWith("=") ? 1 : 2;
          const slug = nextSlug(line);
          parts.push(`<h${lvl} id="${escHtml(slug)}">${renderInline(line.trim(), ctx)}</h${lvl}>`);
          k++;
          continue;
        }
        while (
          k < arr.length &&
          arr[k].trim() &&
          !/^\s{0,3}(#{1,6}\s|>|`{3}|~{3}|\$\$|[-*+]\s|\d+[.)]\s|---+\s*$|\*\*\*+\s*$)/.test(arr[k]) &&
          !(k + 1 < arr.length && arr[k].includes("|") && isTableSep(arr[k + 1])) &&
          !imgLineRe.test(arr[k])
        ) {
          pLines.push(arr[k]);
          k++;
        }
        parts.push(`<p>${renderInline(pLines.join("\n"), ctx).replace(/  \n/g, "<br>").replace(/\n/g, " ")}</p>`);
      }
      return parts.join("\n");
    };

    out.push(parseBlock(lines));
    return out.join("\n");
  };

  // --- GPU Image & SVG Pan-Zoom Viewer ---
  const endPan = (state) => {
    if (!state?.dragging) return;
    state.dragging = false;
    state.stage.classList.remove("grabbing");
    const pointerId = state.pointerId;
    state.pointerId = undefined;
    if (pointerId != null && state.stage.hasPointerCapture?.(pointerId)) {
      state.stage.releasePointerCapture(pointerId);
    }
  };

  window.__herdrPinchZoom = (factor, clientX, clientY) => {
    const state = zoomState || imgState;
    if (factor === 1 || !state || state.stage.classList.contains("has-error") ||
        !Number.isFinite(clientX) || !Number.isFinite(clientY)) return;
    state.zoomAtCursor({ clientX, clientY }, factor);
  };

  window.__herdrToggleFitZoom = (clientX, clientY) => {
    const state = zoomState || imgState;
    if (!state || state.stage.classList.contains("has-error")) return;
    if (state.fitMode) window.__herdrPinchZoom(state.scale === 1 ? 2 : 1 / state.scale, clientX, clientY);
    else state.fitToStage();
  };

  const renderImageView = (payload, preserveTransform, target = app) => {
    const zoom = Boolean(payload.mediaKind);
    const vector = payload.mediaKind === "svg";
    const isSvgImg = !vector && /\.svg(?:$|[?#])/i.test(zoom ? (payload.src || "") : (payload.filePath || ""));
    const prev = preserveTransform && imgState ? { ...imgState } : null;
    target.innerHTML = "";
    const stage = document.createElement("div");
    stage.className = "img-stage" + (prev?.checker ? " checker" : "");

    const layer = document.createElement("div");
    layer.className = "img-canvas-layer";

    const img = vector ? sanitizeSvgElement(payload.svg, "zoom-" + (++vectorSequence), true) : document.createElement("img");
    if (!img || (zoom && !vector && !/^(?:herdr-preview:\/\/file\/|data:image\/(?:png|jpeg|gif|webp);base64,[A-Za-z0-9+/]+=*$)/.test(payload.src))) {
      zoomState = null;
      stage.innerHTML = '<div class="img-error">Unable to display image.</div>';
      target.appendChild(stage);
      return;
    }

    const hud = document.createElement("div");
    hud.className = "img-hud";
    hud.setAttribute("role", "toolbar");
    hud.setAttribute("aria-label", "Image controls");
    const metaSpan = document.createElement("span");
    metaSpan.className = "img-hud-meta";
    metaSpan.textContent = "Loading…";

    const sep1 = document.createElement("span"); sep1.className = "img-hud-sep";
    const sep2 = document.createElement("span"); sep2.className = "img-hud-sep";

    const btnOut = document.createElement("button"); btnOut.className = "hud-icon-btn"; btnOut.innerHTML = SVG_MINUS; btnOut.title = "Zoom out (⌘−)"; btnOut.setAttribute("aria-label", "Zoom out");
    const btnFit = document.createElement("button"); btnFit.className = "hud-icon-btn"; btnFit.innerHTML = SVG_FIT; btnFit.title = "Fit to pane (⌘0)"; btnFit.setAttribute("aria-label", "Fit to pane");
    const btnActual = document.createElement("button"); btnActual.className = "hud-mono-btn"; btnActual.textContent = "1:1"; btnActual.title = "Actual size (⌘1)"; btnActual.setAttribute("aria-label", "Actual size");
    const btnIn = document.createElement("button"); btnIn.className = "hud-icon-btn"; btnIn.innerHTML = SVG_PLUS; btnIn.title = "Zoom in (⌘+)"; btnIn.setAttribute("aria-label", "Zoom in");
    const btnGrid = document.createElement("button"); btnGrid.className = "hud-grid-btn"; btnGrid.innerHTML = `${SVG_GRID}<span>Grid</span>`; btnGrid.title = "Toggle checkerboard"; btnGrid.setAttribute("aria-label", "Toggle checkerboard");
    if (prev?.checker) btnGrid.classList.add("active");

    if (zoom) {
      btnFit.className = "";
      btnFit.textContent = "Fit";
      btnActual.textContent = "100%";
      btnGrid.innerHTML = `${SVG_GRID}<span>Checkerboard</span>`;
      hud.append(btnOut, metaSpan, btnIn, sep1, btnFit, btnActual, sep2, btnGrid);
    } else {
      hud.append(metaSpan, sep1, btnOut, btnFit, btnActual, btnIn, sep2, btnGrid);
    }
    layer.appendChild(img);
    stage.append(layer, hud);
    target.appendChild(stage);

    const state = {
      natW: 0,
      natH: 0,
      scale: prev?.scale ?? 1,
      tx: prev?.tx ?? 0,
      ty: prev?.ty ?? 0,
      fitMode: prev ? prev.fitMode : true,
      checker: Boolean(prev?.checker),
      dragging: false,
      dragStartX: 0,
      dragStartY: 0,
      origTx: 0,
      origTy: 0,
      target,
      stage,
      layer,
      img,
      metaSpan,
      btnFit,
      btnActual,
      btnGrid,
    };
    if (zoom) zoomState = state;
    else imgState = state;

    const applyTransform = () => {
      // Resize the SVG viewport so WebKit repaints paths at the requested resolution.
      const resizeSvg = (vector || isSvgImg) && state.natW > 0 && state.natH > 0;
      if (resizeSvg) {
        img.style.width = `${state.natW * state.scale}px`;
        img.style.height = `${state.natH * state.scale}px`;
      }
      layer.style.transform = `translate3d(${state.tx}px, ${state.ty}px, 0) scale(${resizeSvg ? 1 : state.scale})`;
      const pct = Math.round(state.scale * 100);
      const dims = !zoom && state.natW > 0 ? `${state.natW}×${state.natH} · ` : "";
      metaSpan.textContent = `${dims}${pct}%`;
      btnFit.classList.toggle("active", state.fitMode);
      btnActual.classList.toggle("active", !state.fitMode && Math.abs(state.scale - 1) < 0.02);
      btnGrid.setAttribute("aria-pressed", String(state.checker));
      if (zoom) return;
      post({
        type: "docState",
        kind: "image",
        ready: state.natW > 0,
        naturalWidth: state.natW,
        naturalHeight: state.natH,
        zoom: state.scale,
        fitMode: state.fitMode,
        checker: state.checker,
      });
    };

    const fitToStage = () => {
      const sw = stage.clientWidth || window.innerWidth;
      const sh = stage.clientHeight || window.innerHeight;
      if (!state.natW || !state.natH || !sw || !sh) return;
      const pad = Math.min(44, sw / 4, sh / 4);
      state.scale = Math.min(1, (sw - pad * 2) / state.natW, (sh - pad * 2) / state.natH);
      const floor = zoom ? 0.2 : 0.05;
      state.minScale = state.scale < floor ? state.scale / 4 : floor;
      state.tx = (sw - state.natW * state.scale) / 2;
      state.ty = (sh - state.natH * state.scale) / 2;
      state.fitMode = true;
      applyTransform();
    };

    const zoomAt = (factor, cx, cy) => {
      if (!state.natW || !state.natH || !Number.isFinite(factor) || factor <= 0) return;
      const next = Math.max(state.minScale ?? (zoom ? 0.2 : 0.05), Math.min(zoom ? 8 : 16, state.scale * factor));
      const ratio = next / state.scale;
      state.tx = cx - (cx - state.tx) * ratio;
      state.ty = cy - (cy - state.ty) * ratio;
      state.scale = next;
      state.fitMode = false;
      applyTransform();
    };

    const setActual = (scale = 1) => {
      const sw = stage.clientWidth || window.innerWidth;
      const sh = stage.clientHeight || window.innerHeight;
      state.scale = scale;
      state.tx = (sw - state.natW * scale) / 2;
      state.ty = (sh - state.natH * scale) / 2;
      state.fitMode = false;
      applyTransform();
    };

    state.fitToStage = fitToStage;
    state.zoomAt = zoomAt;
    state.setActual = setActual;
    state.toggleChecker = () => {
      state.checker = !state.checker;
      stage.classList.toggle("checker", state.checker);
      btnGrid.classList.toggle("active", state.checker);
      applyTransform();
    };

    if (vector) {
      const box = img.viewBox?.baseVal;
      const length = (name) => {
        const value = img.getAttribute(name) || "";
        if (value.endsWith("%")) return 0;
        return img[name]?.baseVal?.value || parseFloat(value) || 0;
      };
      state.natW = length("width") || box?.width || 300;
      state.natH = length("height") || box?.height || 150;
      if (!box?.width || !box?.height) img.setAttribute("viewBox", `0 0 ${state.natW} ${state.natH}`);
      fitToStage();
    } else {
      img.alt = payload.title || payload.label || "";
      img.onload = () => {
        if ((zoom ? zoomState : imgState) !== state) return;
        state.natW = img.naturalWidth || img.width || 300;
        state.natH = img.naturalHeight || img.height || 300;
        // A viewBox alone can collapse to zero inside the absolutely positioned layer.
        img.style.width = `${state.natW}px`;
        img.style.height = `${state.natH}px`;
        if (state.fitMode || !prev) fitToStage();
        else applyTransform();
        if (!zoom) postSettledSnapshot();
      };
      img.onerror = () => {
        if ((zoom ? zoomState : imgState) !== state) return;
        endPan(state);
        stage.classList.add("has-error");
        stage.innerHTML = `<div class="img-error">Unable to decode image: ${escHtml(img.alt || payload.filePath)}</div>`;
        if (zoom) {
          zoomState = null;
          lightboxClose.focus({ preventScroll: true });
        } else {
          imgState = null;
          post({ type: "docState", kind: "image", ready: false, error: "Unable to decode image." });
          postSettledSnapshot();
        }
      };
      img.src = zoom ? payload.src : encodeFileUrl(payload.filePath, payload.docVersion);
    }

    const zoomAtCursor = (e, factor) => {
      const rect = stage.getBoundingClientRect();
      zoomAt(factor, (e.clientX ?? rect.left + rect.width / 2) - rect.left,
        (e.clientY ?? rect.top + rect.height / 2) - rect.top);
    };
    state.zoomAtCursor = zoomAtCursor;
    let pinchScale = 1;
    stage.addEventListener("gesturestart", (e) => {
      if (stage.classList.contains("has-error")) return;
      e.preventDefault();
      pinchScale = state.scale;
    });
    stage.addEventListener("gesturechange", (e) => {
      if (stage.classList.contains("has-error")) return;
      e.preventDefault();
      zoomAtCursor(e, pinchScale * e.scale / state.scale);
    });

    state.applyTransform = applyTransform;

    stage.addEventListener("wheel", (e) => {
      if (stage.classList.contains("has-error")) return;
      e.preventDefault();
      if (zoom || e.ctrlKey || e.metaKey) {
        zoomAtCursor(e, Math.exp(-e.deltaY * 0.01));
      } else {
        state.tx -= e.deltaX;
        state.ty -= e.deltaY;
        state.fitMode = false;
        applyTransform();
      }
    }, { passive: false });

    const startPan = (e) => {
      if (state.dragging || stage.classList.contains("has-error")) return;
      if (e.button !== 0 || e.target.closest(".img-hud")) return;
      state.dragging = true;
      state.didPan = false;
      state.pointerId = e.pointerId;
      state.dragStartX = e.clientX;
      state.dragStartY = e.clientY;
      state.origTx = state.tx;
      state.origTy = state.ty;
      stage.classList.add("grabbing");
      if (e.pointerId != null) stage.setPointerCapture?.(e.pointerId);
    };
    stage.addEventListener("pointerdown", startPan);
    stage.addEventListener("mousedown", startPan);
    stage.addEventListener("lostpointercapture", (e) => {
      if (e.pointerId === state.pointerId) endPan(state);
    });

    if (!imgWindowListenersBound) {
      imgWindowListenersBound = true;
      const move = (e) => {
        const st = zoomState || imgState;
        if (!st?.dragging) return;
        if (e.buttons === 0) return endPan(st);
        if (st.pointerId != null && e.pointerId !== st.pointerId) return;
        const dx = e.clientX - st.dragStartX, dy = e.clientY - st.dragStartY;
        if (!dx && !dy) return;
        st.didPan = true;
        st.tx = st.origTx + dx;
        st.ty = st.origTy + dy;
        st.fitMode = false;
        st.applyTransform();
      };
      const release = () => endPan(zoomState || imgState);
      window.addEventListener("pointermove", move);
      window.addEventListener("mousemove", move);
      window.addEventListener("pointerup", release);
      window.addEventListener("mouseup", release);
      window.addEventListener("pointercancel", release);
      window.addEventListener("blur", release);
      document.addEventListener("visibilitychange", () => {
        if (document.hidden) window.__herdrPreviewHidden();
      });
    }

    stage.addEventListener("dblclick", (e) => {
      if (stage.classList.contains("has-error")) return;
      if (e.target.closest(".img-hud")) return;
      if (state.fitMode) setActual(zoom && state.scale === 1 ? 2 : 1);
      else fitToStage();
    });

    btnOut.onclick = () => zoomAt(0.8, stage.clientWidth / 2, stage.clientHeight / 2);
    btnIn.onclick = () => zoomAt(1.25, stage.clientWidth / 2, stage.clientHeight / 2);
    btnFit.onclick = () => fitToStage();
    btnActual.onclick = () => setActual();
    btnGrid.onclick = () => state.toggleChecker();
  };

  const closeLightbox = () => {
    const saved = dialog;
    dialog = null;
    lightbox.classList.add("hidden");
    lightbox.setAttribute?.("aria-hidden", "true");
    if (!saved) return;
    endPan(zoomState);
    if (zoomState?.img.tagName.toLowerCase() === "img") {
      zoomState.img.onload = zoomState.img.onerror = null;
      zoomState.img.removeAttribute("src");
    }
    zoomState = null;
    lightboxStage.innerHTML = "";
    lightboxTitle.textContent = "";
    lightboxTitlePill.classList.add("hidden");
    app.inert = saved.inert;
    document.documentElement.style.overflow = saved.overflow;
    if (saved.focus?.isConnected) saved.focus.focus({ preventScroll: true });
    setScrollTop(saved.y, saved.x);
    post({ type: "lightboxState", open: false, id: saved.id, docGen: saved.docGen });
    postSettledSnapshot();
  };
  window.__herdrCloseLightbox = closeLightbox;
  window.__herdrPreviewHidden = () => {
    endPan(imgState);
    closeLightbox();
  };

  window.__herdrOpenLightbox = (payload, docGen = currentDoc?.docGen, id = 0) => {
    if (dialog || docGen !== currentDoc?.docGen) return false;
    abortScrollbarDrag();
    endPan(imgState);
    dialog = { id, docGen, focus: document.activeElement, x: getScrollLeft(), y: getScrollTop(),
      inert: app.inert, overflow: document.documentElement.style.overflow };
    app.inert = true;
    document.documentElement.style.overflow = "hidden";
    lightboxTitle.textContent = payload.title || "";
    lightboxTitlePill.classList.toggle("hidden", !lightboxTitle.textContent);
    lightbox.classList.remove("hidden");
    lightbox.setAttribute("aria-hidden", "false");
    lightboxClose.focus({ preventScroll: true });
    post({ type: "lightboxState", open: true, id, docGen });
    renderImageView(payload, false, lightboxStage);
    syncScrollbars();
    return true;
  };

  lightboxClose.onclick = closeLightbox;
  lightbox.addEventListener("click", (e) => {
    if (!dialog || e.target.closest(".lightbox-header, .img-hud")) return;
    // Pointer capture retargets clicks to the stage. Hit-test the transformed
    // media and the header (whose empty area is pointer-events:none) directly.
    const inside = (element) => {
      const r = element?.getBoundingClientRect();
      return r && e.clientX >= r.left && e.clientX < r.right && e.clientY >= r.top && e.clientY < r.bottom;
    };
    if (zoomState?.didPan || zoomState?.dragging || inside(zoomState?.img) ||
        inside(lightbox.querySelector(".lightbox-header"))) return;
    closeLightbox();
  });
  lightbox.addEventListener("wheel", (e) => e.preventDefault(), { passive: false });

  // Compatibility for an empty, standalone shell only. Never replace a document.
  window.__herdrRenderZoom = (payload) => {
    if (!currentDoc && !dialog && !app.hasChildNodes?.()) renderImageView(payload, false);
  };

  const openMedia = (payload) => {
    if (window.webkit?.messageHandlers?.herdr) post({ type: "openMediaWindow", ...payload });
    else window.__herdrOpenLightbox(payload);
  };

  // --- Shared In-Document Find Engine (Cross-Span Block Search) ---
  const clearFind = () => {
    for (const group of findGroups) {
      for (const mark of group) {
        const parent = mark.parentNode;
        if (!parent) continue;
        parent.replaceChild(document.createTextNode(mark.textContent || ""), mark);
        parent.normalize();
      }
    }
    findGroups = [];
    findIdx = -1;
    lastFindTruncated = false;
  };

  const findOpen = () => Boolean(document.body?.classList?.contains?.("find-open"));
  let lastMeasuredFindOpen = findOpen();
  const refreshFindInset = () => {
    if (findOpen() === lastMeasuredFindOpen) return;
    invalidateScrollbarRect();
    syncScrollbars(true);
  };
  const setFindOpen = (open) => {
    if (findOpen() !== open) document.body.classList.toggle("find-open", open);
    refreshFindInset();
  };

  const runFind = (query, stepDelta = 0, reset = true, opts = {}) => {
    const q = String(query ?? "");
    const caseSensitive = Boolean(opts?.caseSensitive);
    const useRegex = Boolean(opts?.regex);
    if (!q) {
      clearFind();
      return { current: 0, total: 0, invalidRegex: false, unsafeRegex: false, truncated: false };
    }
    setFindOpen(true);
    if (reset) {
      clearFind();
      const compiled = compileSafeFindRegex(q, caseSensitive, useRegex);
      if (!compiled.regex) {
        return { current: 0, total: 0, invalidRegex: true, unsafeRegex: compiled.unsafeRegex, truncated: false };
      }
      const EXCLUDE = "script, style, svg, .code-card-head, .table-head-bar, .img-hud, .nb-cell-head, .nb-toc, .nb-meta-bar, .code-ln, .code-fold-btn, .code-fold-pill, .code-del-strip, .code-old-block";
      const BLOCK = ".code-text, pre, p, li, h1, h2, h3, h4, h5, h6, th, td, blockquote, figcaption, figcaption [data-src], .nb-out-stream, .nb-out-plain, .nb-out-error";
      const walker = document.createTreeWalker(app, NodeFilter.SHOW_TEXT, {
        acceptNode(node) {
          if (!node.nodeValue) return NodeFilter.FILTER_REJECT;
          const p = node.parentElement;
          if (!p || p.closest(EXCLUDE)) return NodeFilter.FILTER_REJECT;
          return NodeFilter.FILTER_ACCEPT;
        },
      });
      const blocks = new Map();
      let n;
      while ((n = walker.nextNode())) {
        const blk = n.parentElement?.closest(BLOCK) || n.parentElement;
        if (!blk) continue;
        let list = blocks.get(blk);
        if (!list) { list = []; blocks.set(blk, list); }
        list.push(n);
      }

      const MAX_MATCHES = 2000;
      const BLOCK_BUDGET_MS = 90;
      const TOTAL_BUDGET_MS = 250;
      const totalDeadline = Date.now() + TOTAL_BUDGET_MS;
      for (const nodes of blocks.values()) {
        if (findGroups.length >= MAX_MATCHES || Date.now() > totalDeadline) {
          lastFindTruncated = true;
          break;
        }
        const spans = [];
        let fullText = "";
        for (const node of nodes) {
          const val = node.nodeValue || "";
          const start = fullText.length;
          fullText += val;
          spans.push({ node, start, end: fullText.length });
        }
        if (!fullText.trim()) continue;

        const hits = [];
        const result = scanFindMatches(compiled, fullText, totalDeadline, BLOCK_BUDGET_MS, hits, MAX_MATCHES - findGroups.length);
        lastFindTruncated ||= result.truncated;
        if (!hits.length) continue;

        const baseGroupIdx = findGroups.length;
        for (let k = 0; k < hits.length; k++) findGroups.push([]);

        for (const sp of spans) {
          const localSlices = [];
          for (let k = 0; k < hits.length; k++) {
            const [hs, he] = hits[k];
            if (he <= sp.start) continue;
            if (hs >= sp.end) break;
            localSlices.push([Math.max(hs, sp.start) - sp.start, Math.min(he, sp.end) - sp.start, baseGroupIdx + k]);
          }
          if (!localSlices.length) continue;
          const text = sp.node.nodeValue || "";
          const frag = document.createDocumentFragment();
          let cursor = 0;
          for (const [s, e, gIdx] of localSlices) {
            if (s > cursor) frag.appendChild(document.createTextNode(text.slice(cursor, s)));
            const mark = document.createElement("mark");
            mark.className = "herdr-find-hit";
            mark.textContent = text.slice(s, e);
            frag.appendChild(mark);
            findGroups[gIdx].push(mark);
            cursor = e;
          }
          if (cursor < text.length) frag.appendChild(document.createTextNode(text.slice(cursor)));
          sp.node.parentNode?.replaceChild(frag, sp.node);
        }
      }
      findIdx = findGroups.length > 0 ? 0 : -1;
    } else if (findGroups.length > 0 && stepDelta !== 0) {
      findIdx = (findIdx + stepDelta + findGroups.length) % findGroups.length;
    }
    findGroups.forEach((group, i) => {
      const active = i === findIdx;
      for (const m of group) m.classList.toggle("herdr-find-active", active);
    });
    if (findIdx >= 0 && findGroups[findIdx]?.[0]) {
      noteScrollInput();
      const match = findGroups[findIdx][0];
      const slide = match.closest?.(".md-carousel [data-src][hidden]");
      if (slide) showSlide(slide.closest(".md-carousel"), 0, slide);
      match.scrollIntoView({ behavior: scrollBehavior(), block: "center" });
    }
    return { current: findIdx >= 0 ? findIdx + 1 : 0, total: findGroups.length, invalidRegex: false, unsafeRegex: false, truncated: lastFindTruncated };
  };

  // --- Global DOM Interaction Delegation ---
  // A panel snapshot taken before image decode can otherwise keep showing the previous slide.
  document.addEventListener("load", (e) => {
    if (e.target.matches?.(".md-carousel img")) postSettledSnapshot();
  }, true);

  document.addEventListener("click", (e) => {
    if (dialog || e.target.closest(".nb-out-html") || e.target.closest("#lightbox")) return;
    const notebookSvg = e.target.closest(".nb-out-svg");
    const zoomBtn = e.target.closest("button[data-zoom-mermaid]");
    const diagram = zoomBtn ? document.getElementById(zoomBtn.dataset.zoomMermaid)?.querySelector("svg")
      : e.target.closest(".mermaid-stage svg");
    const svg = notebookSvg ? e.target.closest(".nb-out-svg svg") : diagram;
    if (svg) {
      e.preventDefault();
      openMedia({ mediaKind: "svg", svg: new XMLSerializer().serializeToString(svg),
        title: notebookSvg ? "Notebook Plot" : "Mermaid Diagram" });
      return;
    }
    // Notebook output must never fall through to shell-owned actions.
    if (notebookSvg || zoomBtn) return;
    const step = e.target.closest(".md-carousel button[data-step]");
    if (step) {
      showSlide(step.closest(".md-carousel"), Number(step.dataset.step));
      return;
    }
    const zoomImg = e.target.closest("img[data-zoomable]") || e.target.closest("button.slide-zoom")?.querySelector("img");
    if (zoomImg) {
      e.preventDefault();
      let filename = "";
      if (zoomImg.src.startsWith("herdr-preview://")) {
        try { filename = decodeURIComponent(zoomImg.src.split("?")[0].split("/").pop()); } catch {}
      }
      openMedia({ mediaKind: "image", src: zoomImg.src, title: zoomImg.alt || filename || "Image" });
      return;
    }

    const btn = e.target.closest("button[data-copy-b64]");
    if (btn) {
      e.preventDefault();
      try {
        const text = decodeURIComponent(escape(atob(btn.getAttribute("data-copy-b64") || "")));
        post({ type: "copy", text });
        const lbl = btn.querySelector(".btn-lbl") || btn;
        const orig = btn.dataset.origLabel || lbl.textContent;
        btn.dataset.origLabel = orig;
        if (btn._copyTimer) clearTimeout(btn._copyTimer);
        lbl.textContent = "Copied ✓";
        btn.classList.remove("swapping");
        void btn.offsetWidth;
        btn.classList.add("copied", "swapping");
        btn._copyTimer = setTimeout(() => {
          lbl.textContent = orig;
          btn.classList.remove("copied", "swapping");
          btn._copyTimer = null;
        }, 1300);
      } catch {}
      return;
    }

    const link = e.target.closest("a");
    if (link) {
      e.preventDefault();
      const anchor = link.getAttribute("data-anchor");
      if (anchor) {
        const target = findAnchorTarget(anchor);
        if (target) target.scrollIntoView({ behavior: scrollBehavior(), block: "start" });
        return;
      }
      const ext = link.getAttribute("data-external");
      if (ext) { post({ type: "openExternal", url: ext }); return; }
      const file = link.getAttribute("data-file");
      if (file) {
        const fileAnchor = link.getAttribute("data-file-anchor") || "";
        const sourceLogicalId = currentDoc ? (currentDoc.logicalId || currentDoc.filePath || "") : "";
        post({ type: "openFile", path: file, anchor: fileAnchor, sourceLogicalId });
        return;
      }
      return;
    }
  });

  window.addEventListener("wheel", noteScrollInput, { capture: true, passive: true });
  window.addEventListener("pointerdown", noteScrollInput, { capture: true, passive: true });
  window.addEventListener("keydown", (e) => {
    if (["ArrowDown", "ArrowUp", "PageDown", "PageUp", "Home", "End", " "].includes(e.key)) noteScrollInput();
    if (!dialog) return;
    if (e.key === "Escape") {
      closeLightbox();
    } else if (e.key === "Tab") {
      const buttons = [lightboxClose, ...lightboxStage.querySelectorAll("button:not(:disabled)")];
      const index = buttons.indexOf(document.activeElement);
      const next = index < 0 ? 0 : (index + (e.shiftKey ? -1 : 1) + buttons.length) % buttons.length;
      buttons[next].focus({ preventScroll: true });
    } else {
      // Native Command shortcuts are consumed in the local AppKit event monitor.
      if (e.metaKey && window.webkit?.messageHandlers?.herdr) return;
      const action = { "+": "in", "=": "in", "-": "out", "0": "fit", "1": "actual" }[e.key];
      if (!action) return;
      window.__herdrCommand("zoom." + action);
    }
    e.preventDefault();
    e.stopPropagation?.();
  });

  let wasNearEdge = false;
  const clearScrollbarHover = () => {
    wasNearEdge = false;
    document.documentElement?.classList?.remove("herdr-sb-hover");
  };
  const sbV = document.getElementById?.("herdr-sb-v") || null;
  const sbH = document.getElementById?.("herdr-sb-h") || null;
  const thumbV = sbV?.firstElementChild || null;
  const thumbH = sbH?.firstElementChild || null;
  let sbDrag = null;
  let sbMetrics = null;
  let sbLast = null;
  let sbRectCache = null;
  let sbSyncRaf = null;
  let sbSyncSeq = 0;
  const invalidateScrollbarRect = () => { sbRectCache = null; };
  const cancelScheduledScrollbarSync = () => {
    sbSyncSeq++;
    if (sbSyncRaf !== null) {
      window.cancelAnimationFrame?.(sbSyncRaf);
      sbSyncRaf = null;
    }
  };
  const scheduleScrollbarSync = () => {
    if (sbSyncRaf !== null) return;
    if (typeof window.requestAnimationFrame !== "function") return syncScrollbars(false);
    const seq = ++sbSyncSeq;
    sbSyncRaf = window.requestAnimationFrame(() => {
      if (seq !== sbSyncSeq) return;
      sbSyncRaf = null;
      syncScrollbars(false);
    });
  };

  const readScrollSurface = (forceRect = false) => {
    const winW = window.innerWidth || 0;
    const winH = window.innerHeight || 0;
    const el = getPrimaryScroller();
    if (el) {
      let r;
      if (!forceRect && sbRectCache?.el === el && sbRectCache.winW === winW && sbRectCache.winH === winH &&
          sbRectCache.rect.width > 0 && sbRectCache.rect.height > 0) {
        r = sbRectCache.rect;
      } else {
        r = typeof el.getBoundingClientRect === "function"
          ? el.getBoundingClientRect()
          : { top: 0, left: 0, right: winW, bottom: winH, width: el.clientWidth || winW, height: el.clientHeight || winH };
        sbRectCache = r.width > 0 && r.height > 0 ? { el, winW, winH, rect: r } : null;
      }
      return {
        el,
        rect: r,
        scrollTop: el.scrollTop || 0,
        scrollHeight: el.scrollHeight || 0,
        clientHeight: el.clientHeight || Math.round(r.height) || 0,
        scrollLeft: el.scrollLeft || 0,
        scrollWidth: el.scrollWidth || 0,
        clientWidth: el.clientWidth || Math.round(r.width) || 0,
      };
    }
    invalidateScrollbarRect();
    const docEl = document.scrollingElement || document.documentElement || document.body;
    const ch = winH || docEl?.clientHeight || 0;
    const cw = winW || docEl?.clientWidth || 0;
    return {
      el: null,
      rect: { top: 0, left: 0, right: cw, bottom: ch, width: cw, height: ch },
      scrollTop: window.scrollY || docEl?.scrollTop || 0,
      scrollHeight: docEl?.scrollHeight || 0,
      clientHeight: ch,
      scrollLeft: 0,
      scrollWidth: cw,
      clientWidth: cw,
    };
  };

  const updateScrolledX = () => {
    const codeEl = scrollShell();
    if (!codeEl) return;
    const scrolled = (codeEl.scrollLeft || 0) > 1;
    if (codeEl.classList.contains("scrolled-x") !== scrolled) codeEl.classList.toggle("scrolled-x", scrolled);
  };

  syncScrollbars = (forceRect = true) => {
    cancelScheduledScrollbarSync();
    if (forceRect) lastMeasuredFindOpen = findOpen();
    updateScrolledX();
    if (!sbV || !sbH || !thumbV || !thumbH) return;
    const hideAll =
      currentMode === "image" ||
      Boolean(zoomState) ||
      Boolean(lightbox && !lightbox.classList?.contains?.("hidden"));
    if (hideAll) {
      if (sbLast?.vHas) sbV.classList.remove("has-overflow");
      if (sbLast?.hHas) sbH.classList.remove("has-overflow");
      invalidateScrollbarRect();
      sbLast = null;
      sbMetrics = null;
      return;
    }
    const m = readScrollSurface(forceRect);
    const winW = window.innerWidth || m.clientWidth;
    const winH = window.innerHeight || m.clientHeight;
    const hasV = m.clientHeight > 0 && m.scrollHeight > m.clientHeight + 1.5;
    const hasH = m.clientWidth > 0 && m.scrollWidth > m.clientWidth + 1.5;
    const EDGE = 6;
    const CORNER = 10;
    const MIN_THUMB = 24;

    const last = sbLast ??= {};
    if (last.vHas !== hasV) sbV.classList.toggle("has-overflow", hasV);
    if (last.hHas !== hasH) sbH.classList.toggle("has-overflow", hasH);
    last.vHas = hasV;
    last.hHas = hasH;
    let vTrackLen = 0, vThumbLen = 0, vTrackTop = 0;
    if (hasV) {
      vTrackTop = Math.max(0, m.rect.top) + EDGE;
      const vBottom = Math.max(0, winH - m.rect.bottom) + (hasH ? CORNER : EDGE);
      vTrackLen = Math.max(0, winH - vTrackTop - vBottom);
      vThumbLen = Math.min(vTrackLen, Math.max(MIN_THUMB, Math.round(vTrackLen * (m.clientHeight / m.scrollHeight))));
      const maxY = Math.max(1, m.scrollHeight - m.clientHeight);
      const y = Math.round(Math.max(0, vTrackLen - vThumbLen) * Math.max(0, Math.min(1, m.scrollTop / maxY)));
      const right = Math.max(0, winW - m.rect.right);
      if (last.vTop !== vTrackTop) sbV.style.top = `${vTrackTop}px`;
      if (last.vRight !== right) sbV.style.right = `${right}px`;
      if (last.vHeight !== vTrackLen) sbV.style.height = `${vTrackLen}px`;
      if (last.vThumbH !== vThumbLen) thumbV.style.height = `${vThumbLen}px`;
      if (last.vY !== y) thumbV.style.transform = `translate3d(0,${y}px,0)`;
      last.vTop = vTrackTop;
      last.vRight = right;
      last.vHeight = vTrackLen;
      last.vThumbH = vThumbLen;
      last.vY = y;
    }

    let hTrackLen = 0, hThumbLen = 0, hTrackLeft = 0;
    if (hasH) {
      hTrackLeft = Math.max(0, m.rect.left) + EDGE;
      const hRight = Math.max(0, winW - m.rect.right) + (hasV ? CORNER : EDGE);
      hTrackLen = Math.max(0, winW - hTrackLeft - hRight);
      hThumbLen = Math.min(hTrackLen, Math.max(MIN_THUMB, Math.round(hTrackLen * (m.clientWidth / m.scrollWidth))));
      const maxX = Math.max(1, m.scrollWidth - m.clientWidth);
      const x = Math.round(Math.max(0, hTrackLen - hThumbLen) * Math.max(0, Math.min(1, m.scrollLeft / maxX)));
      const bottom = Math.max(0, winH - m.rect.bottom);
      if (last.hLeft !== hTrackLeft) sbH.style.left = `${hTrackLeft}px`;
      if (last.hBottom !== bottom) sbH.style.bottom = `${bottom}px`;
      if (last.hWidth !== hTrackLen) sbH.style.width = `${hTrackLen}px`;
      if (last.hThumbW !== hThumbLen) thumbH.style.width = `${hThumbLen}px`;
      if (last.hX !== x) thumbH.style.transform = `translate3d(${x}px,0,0)`;
      last.hLeft = hTrackLeft;
      last.hBottom = bottom;
      last.hWidth = hTrackLen;
      last.hThumbW = hThumbLen;
      last.hX = x;
    }

    sbMetrics = { ...m, hasV, hasH, vTrackTop, vTrackLen, vThumbLen, hTrackLeft, hTrackLen, hThumbLen };
  };

  const applyThumbScroll = (axis, nextPos) => {
    const m = readScrollSurface();
    if (axis === "v") {
      const clamped = Math.max(0, Math.min(Math.max(0, m.scrollHeight - m.clientHeight), nextPos));
      if (m.el) m.el.scrollTop = clamped;
      else window.scrollTo(window.scrollX || 0, clamped);
    } else if (m.el) {
      const clamped = Math.max(0, Math.min(Math.max(0, m.scrollWidth - m.clientWidth), nextPos));
      m.el.scrollLeft = clamped;
    }
    syncScrollbars(false);
  };

  const releaseScrollbarDrag = () => {
    const drag = sbDrag;
    sbDrag = null;
    sbV?.classList?.remove("dragging");
    sbH?.classList?.remove("dragging");
    if (drag && drag.pointerId != null && drag.rail.hasPointerCapture?.(drag.pointerId) !== false) {
      drag.rail.releasePointerCapture?.(drag.pointerId);
    }
  };
  const abortScrollbarDrag = () => {
    releaseScrollbarDrag();
    clearTimeout(scrollIdle);
    scrollIdle = undefined;
    document.documentElement?.classList?.remove("herdr-scrolling");
    cancelScrollSnapshot();
  };
  const endActiveDrag = () => {
    if (!sbDrag) return;
    const final = readScrollSurface();
    releaseScrollbarDrag();
    bumpScrollReveal();
    cancelScrollSnapshot();
    // WebKit can deliver the last thumb scroll after pointerup.
    dragSettledScroll = {
      docGen: currentDoc?.docGen ?? null, el: final.el,
      top: final.scrollTop, left: final.scrollLeft, until: Date.now() + 80,
    };
    post({ type: "snapshotDirty" });
  };
  const bindScrollbarDrag = (rail, thumb, axis) => {
    if (!rail?.addEventListener || !thumb) return;
    const matchesDrag = e => sbDrag?.rail === rail &&
      (e?.pointerId == null || sbDrag.pointerId == null || e.pointerId === sbDrag.pointerId);
    rail.addEventListener("pointerdown", (e) => {
      if (e.button !== 0 || sbDrag) return;
      syncScrollbars(true);
      if (!sbMetrics || (axis === "v" ? !sbMetrics.hasV : !sbMetrics.hasH)) return;
      e.preventDefault();
      e.stopPropagation();
      noteScrollInput();
      const isV = axis === "v";
      const trackStart = isV ? sbMetrics.vTrackTop : sbMetrics.hTrackLeft;
      const trackLen = isV ? sbMetrics.vTrackLen : sbMetrics.hTrackLen;
      const thumbLen = isV ? sbMetrics.vThumbLen : sbMetrics.hThumbLen;
      const travel = Math.max(1, trackLen - thumbLen);
      const maxScroll = Math.max(1, isV ? (sbMetrics.scrollHeight - sbMetrics.clientHeight) : (sbMetrics.scrollWidth - sbMetrics.clientWidth));
      const clientPos = isV ? e.clientY : e.clientX;
      if (e.target !== thumb) {
        const targetOffset = Math.max(0, Math.min(travel, clientPos - trackStart - thumbLen / 2));
        applyThumbScroll(axis, (targetOffset / travel) * maxScroll);
      }
      const fresh = readScrollSurface();
      cancelScrollSnapIdle();
      dragSettledScroll = null;
      sbDrag = {
        rail,
        axis,
        pointerId: e.pointerId,
        startClient: clientPos,
        startScroll: isV ? fresh.scrollTop : fresh.scrollLeft,
        ratio: maxScroll / travel,
      };
      rail.classList.add("dragging");
      document.documentElement.classList.add("herdr-scrolling");
      clearTimeout(scrollIdle);
      rail.setPointerCapture?.(e.pointerId);
    });
    rail.addEventListener("pointermove", (e) => {
      if (!matchesDrag(e)) return;
      e.preventDefault();
      const cur = sbDrag.axis === "v" ? e.clientY : e.clientX;
      applyThumbScroll(sbDrag.axis, sbDrag.startScroll + (cur - sbDrag.startClient) * sbDrag.ratio);
    });
    const endDrag = (e) => {
      if (matchesDrag(e)) endActiveDrag();
    };
    rail.addEventListener("pointerup", endDrag);
    rail.addEventListener("pointercancel", endDrag);
    rail.addEventListener("lostpointercapture", endDrag);
  };
  bindScrollbarDrag(sbV, thumbV, "v");
  bindScrollbarDrag(sbH, thumbH, "h");

  // The native Find bar can change the inset without resizing the app.
  if (typeof window.MutationObserver === "function" && document.body) {
    new window.MutationObserver(refreshFindInset).observe(document.body, { attributes: true, attributeFilter: ["class"] });
  }

  if (typeof window.ResizeObserver === "function" && app) {
    try {
      new window.ResizeObserver(() => syncScrollbars()).observe(app);
    } catch {}
  }

  window.addEventListener("resize", () => {
    clearScrollbarHover();
    if (zoomState?.fitMode) zoomState.fitToStage();
    if (currentMode === "image" && imgState?.fitMode) imgState.fitToStage();
    syncScrollbars();
  });

  const updateScrolled = () => {
    const scrolled = getScrollTop() > 4;
    if (document.body.classList.contains("scrolled") !== scrolled) document.body.classList.toggle("scrolled", scrolled);
  };
  window.addEventListener("scroll", () => {
    updateScrolled();
    scheduleScrollbarSync();
  }, { passive: true });

  // Renew the host's hold before it expires while keeping popover captures current.
  const SCROLL_SNAP_INTERVAL_MS = 400;
  const SCROLL_SNAP_DEFER_MS = 420;
  const SCROLL_SNAP_IDLE_MS = 160;
  let scrollIdle;
  let scrollSnapIdle;
  let scrollSnapRenew;
  let dragSettledScroll = null;
  let lastScrollSnapAt = -Infinity;
  const hasActiveScrollHold = () => scrollSnapIdle !== undefined || scrollSnapRenew !== undefined || Boolean(sbDrag);
  const cancelScrollSnapIdle = () => {
    if (scrollSnapIdle !== undefined) clearTimeout(scrollSnapIdle);
    scrollSnapIdle = undefined;
  };
  const cancelScrollSnapshot = () => {
    cancelScrollSnapIdle();
    if (scrollSnapRenew !== undefined) clearTimeout(scrollSnapRenew);
    scrollSnapRenew = undefined;
    dragSettledScroll = null;
    lastScrollSnapAt = -Infinity;
  };
  const armScrollSnapRenew = () => {
    if (scrollSnapRenew !== undefined) clearTimeout(scrollSnapRenew);
    scrollSnapRenew = setTimeout(() => {
      scrollSnapRenew = undefined;
      if (isTocAnimating() || (scrollSnapIdle === undefined && !sbDrag)) return;
      holdScrollSnapshot(Date.now());
    }, SCROLL_SNAP_INTERVAL_MS);
  };
  const holdScrollSnapshot = (now) => {
    lastScrollSnapAt = now;
    post({ type: "snapshotDirty", delayMs: SCROLL_SNAP_DEFER_MS });
    armScrollSnapRenew();
  };
  const bumpScrollReveal = () => {
    const classes = document.documentElement.classList;
    if (!classes.contains("herdr-scrolling")) classes.add("herdr-scrolling");
    clearTimeout(scrollIdle);
    if (!sbDrag) {
      scrollIdle = setTimeout(() => {
        document.documentElement.classList.remove("herdr-scrolling");
      }, 850);
    }
  };
  document.addEventListener("scroll", (event) => {
    updateScrolled();
    updateScrolledX();
    scheduleScrollbarSync();
    bumpScrollReveal();
    if (isTocAnimating()) return cancelScrollSnapshot();
    const now = Date.now();
    if (dragSettledScroll) {
      const settled = dragSettledScroll;
      dragSettledScroll = null;
      if (now <= settled.until && (currentDoc?.docGen ?? null) === settled.docGen &&
          (!event?.target || event.target === (settled.el ?? document))) {
        const cur = readScrollSurface();
        if (cur.el === settled.el && Math.abs(cur.scrollTop - settled.top) <= 0.5 &&
            Math.abs(cur.scrollLeft - settled.left) <= 0.5) return;
      }
    }
    if (now - lastScrollSnapAt >= SCROLL_SNAP_INTERVAL_MS) holdScrollSnapshot(now);
    if (sbDrag) return;
    cancelScrollSnapIdle();
    scrollSnapIdle = setTimeout(() => {
      cancelScrollSnapshot();
      if (!isTocAnimating()) post({ type: "snapshotDirty" });
    }, SCROLL_SNAP_IDLE_MS);
  }, { capture: true, passive: true });

  window.addEventListener("pointermove", (e) => {
    const nearEdge = window.innerWidth - e.clientX <= 20 || window.innerHeight - e.clientY <= 20;
    if (nearEdge !== wasNearEdge) document.documentElement.classList.toggle("herdr-sb-hover", nearEdge);
    if (nearEdge && (!wasNearEdge || !sbMetrics)) scheduleScrollbarSync();
    wasNearEdge = nearEdge;
  }, { passive: true });
  document.addEventListener("pointerleave", clearScrollbarHover, { passive: true });
  document.addEventListener("mouseleave", clearScrollbarHover, { passive: true });
  window.addEventListener("blur", () => {
    clearScrollbarHover();
    endActiveDrag();
  });

  // --- Bridge API Called From Swift (WebSlotView.swift) ---
  window.__herdrApplyTheme = (theme) => {
    const r = document.documentElement.style;
    const set = (k, v) => { if (v) r.setProperty(k, v); };
    set("--surface", theme.surface);
    set("--raised", theme.raised);
    set("--popover", theme.popover);
    set("--chrome", theme.chrome);
    set("--border", theme.border);
    set("--accent", theme.accent);
    set("--accent-fg", theme.accentFg);
    set("--fg", theme.foreground);
    set("--muted", theme.muted);
    set("--dim", theme.dim);
    set("--hover", theme.hover);
    set("--selected", theme.selected);
    set("--syn-1", theme.ansi1);
    set("--syn-2", theme.ansi2);
    set("--syn-3", theme.ansi3);
    set("--syn-4", theme.ansi4);
    set("--syn-5", theme.ansi5);
    set("--syn-6", theme.ansi6);
    if (theme.codeFont) set("--code-font", `"${theme.codeFont}", ui-monospace, "SF Mono", Menlo, monospace`);
    if (theme.codeSize) set("--code-size", `${theme.codeSize}px`);
    const dark = theme.dark !== false;
    document.body.classList.toggle("dark", dark);
    document.body.classList.toggle("light", !dark);
    document.body.classList.toggle("contrast", theme.contrast === true);
    document.body.classList.toggle("solid", theme.solid === true);
    document.body.classList.toggle("reduce-motion", theme.reduceMotion === true);
    document.body.classList.toggle("inactive", theme.windowActive === false);
    if (dark !== lastThemeDark) {
      lastThemeDark = dark;
      // Re-render Mermaid diagrams in the matching dark/light palette
      for (const [mid, src] of mermaidSources.entries()) {
        post({ type: "renderMermaid", id: mid, source: src, dark });
      }
    }
  };

  const triggerMermaid = () => {
    for (const [mid, src] of mermaidSources.entries()) {
      post({ type: "renderMermaid", id: mid, source: src, dark: lastThemeDark });
    }
  };

  const postViewMessage = (msg) => {
    if (msg.type === "snapshotDirty" && ["table", "tree", "archive"].includes(currentMode)) postSettledSnapshot();
    else post(msg);
  };
  window.__herdrShared = { escHtml, utf8ToBase64, compileSafeFindRegex, scanFindMatches, slugify, decodeAnchorFragment, highlightCode, highlightCodeLines, renderMarkdownToHtml, post: postViewMessage, postSettledSnapshot, triggerMermaid, scrollBehavior, getScrollTop, getScrollLeft, setScrollTop, resetScrollNextFrame, syncScrollbars, SVG_COPY, SVG_CHEVRON, SVG_SORT_ASC, SVG_SORT_DESC, SVG_CLOSE };

  window.__herdrRenderError = (label, message) => {
    window.__herdrPreviewHidden();
    renderScrollSeq++;
    abortScrollbarDrag();
    clearScrollbarHover();
    docReady = false;
    readyDoc = null;
    imgState = null;
    mermaidSources.clear();
    if (typeof window.__herdrResetM3State === "function") window.__herdrResetM3State();
    if (typeof window.__herdrResetM4State === "function") window.__herdrResetM4State();
    clearFind();
    app.innerHTML = `<div class="img-error" style="margin:28px auto;max-width:600px;">${escHtml(message || `Unable to preview ${label || "file"}.`)}</div>`;
    setScrollTop(0, 0);
  };

  const MAX_CSS_NEST_DEPTH = 16;
  // Never emit CSS escape sequences, comment tokens, or external resource functions back into
  // scoped Mermaid SVG styles. Any declaration containing '\', comments, unbalanced quotes/parens,
  // image-set/expression/behavior, or any url(...) other than a strict url(#safe-id) is dropped.
  const scrubCssDeclarations = (cssBody) => {
    const raw = String(cssBody || "");
    const safeDecls = [];
    let start = 0;
    let quote = "";
    const pushDecl = (segment) => {
      const decl = segment.trim();
      if (!decl) return;
      if (/[\\{}@]|\/\*|\*\//.test(decl)) return;
      let q = "";
      let parenDepth = 0;
      for (let k = 0; k < decl.length; k++) {
        const c = decl[k];
        if (q) {
          if (c === q) q = "";
        } else if (c === '"' || c === "'") {
          q = c;
        } else if (c === "(") {
          parenDepth++;
        } else if (c === ")") {
          parenDepth--;
          if (parenDepth < 0) return;
        }
      }
      if (q || parenDepth !== 0) return;
      if (/(?:image-set|expression|cross-fade|element|image|src)\s*\(/i.test(decl)) return;
      if (/^\s*(?:behavior|-moz-binding|src)\s*:/i.test(decl)) return;
      if (/url\s*\(/i.test(decl)) {
        // Every url(...) occurrence in a declaration must be a strict local fragment url(#id) with no extra tokens.
        const urls = decl.match(/url\s*\([^)]*\)/gi) || [];
        const totalUrlStarts = (decl.match(/url\s*\(/gi) || []).length;
        if (urls.length !== totalUrlStarts) return;
        for (const u of urls) {
          if (!/^url\(\s*#[A-Za-z0-9_.:-]+\s*\)$/i.test(u)) return;
        }
      }
      safeDecls.push(decl);
    };
    for (let k = 0; k < raw.length; k++) {
      const c = raw[k];
      if (quote) {
        if (c === "\\") { k++; continue; }
        if (c === quote) quote = "";
        continue;
      }
      if (c === '"' || c === "'") { quote = c; continue; }
      if (c === ";") {
        pushDecl(raw.slice(start, k));
        start = k + 1;
      }
    }
    if (!quote && start < raw.length) pushDecl(raw.slice(start));
    return safeDecls.join("; ");
  };

  const scopeSvgCss = (rawCss, scopeId, nestDepth = 0, refs = null) => {
    if (nestDepth > MAX_CSS_NEST_DEPTH) return "";
    // Replace comments with a space in a loop so nested tokens like //**/* cannot reconstruct /* or */.
    let cleaned = String(rawCss || "");
    for (let pass = 0; pass < 8 && cleaned.includes("/*"); pass++) {
      const next = cleaned.replace(/\/\*[\s\S]*?\*\//g, " ");
      if (next === cleaned) break;
      cleaned = next;
    }
    // Strip any unclosed trailing comment as well.
    const unclosedComment = cleaned.indexOf("/*");
    if (unclosedComment >= 0) cleaned = cleaned.slice(0, unclosedComment);
    const prefix = `#${scopeId}`;
    const splitSelectors = (selText) => {
      const parts = [];
      let start = 0;
      let paren = 0;
      let bracket = 0;
      let quote = "";
      for (let k = 0; k < selText.length; k++) {
        const ch = selText[k];
        if (quote) {
          if (ch === "\\") { k++; continue; }
          if (ch === quote) quote = "";
          continue;
        }
        if (ch === "\\") { k++; continue; }
        if (ch === '"' || ch === "'") { quote = ch; continue; }
        if (ch === "(") paren++;
        else if (ch === ")" && paren > 0) paren--;
        else if (ch === "[") bracket++;
        else if (ch === "]" && bracket > 0) bracket--;
        else if (ch === "," && paren === 0 && bracket === 0) {
          parts.push(selText.slice(start, k));
          start = k + 1;
        }
      }
      parts.push(selText.slice(start));
      return parts;
    };
    const hasRootSvgSiblingCombinator = (sel) => {
      if (!/^svg(?=$|[\s.#:\[~+>])/i.test(sel)) return false;
      let paren = 0;
      let bracket = 0;
      let quote = "";
      let sawSpace = false;
      for (let k = 3; k < sel.length; k++) {
        const ch = sel[k];
        if (quote) {
          if (ch === "\\") { k++; continue; }
          if (ch === quote) quote = "";
          continue;
        }
        if (ch === "\\") {
          if (paren === 0 && bracket === 0 && sawSpace) return false;
          k++;
          continue;
        }
        if (ch === '"' || ch === "'") { quote = ch; continue; }
        if (paren === 0 && bracket === 0) {
          if (ch === "~" || ch === "+") return true;
          if (ch === ">") return false;
          if (ch === " " || ch === "\t" || ch === "\n" || ch === "\r" || ch === "\f") {
            sawSpace = true;
            continue;
          }
          // Any non-combinator token after whitespace (including `[attr]` or `:not(...)`)
          // starts a descendant selector inside `#sc`, NOT a sibling of root `#sc`.
          if (sawSpace) return false;
        }
        if (ch === "(") paren++;
        else if (ch === ")" && paren > 0) paren--;
        else if (ch === "[") bracket++;
        else if (ch === "]" && bracket > 0) bracket--;
      }
      return false;
    };
    const scopeSelectors = (selText) =>
      splitSelectors(selText)
        .map((s) => s.trim())
        .filter(Boolean)
        .map((s) => {
          // Re-scope styles from the serialized live Mermaid SVG to the zoom copy.
          if (refs) {
            s = s.replace(/#([A-Za-z0-9_-]+)/g, (_, id) => "#" + refs.id(id));
            if (s.startsWith(prefix) && !/^[\w-]/.test(s.slice(prefix.length))) {
              s = "svg" + s.slice(prefix.length);
            }
          }
          if (/^[~+]/.test(s) || hasRootSvgSiblingCombinator(s)) return "";
          if (/^svg(?=$|[\s.#:\[])/i.test(s)) return s.replace(/^svg/i, prefix);
          if (s === ":root" || s === "html" || s === "body" || s === "*") return `${prefix} *`;
          return `${prefix} ${s}`;
        })
        .filter(Boolean)
        .join(", ");
    let out = "";
    let i = 0;
    const n = cleaned.length;
    while (i < n) {
      // Find next rule opening '{' outside CSS strings, stopping at top-level ';' (e.g. @import ...;)
      let open = -1;
      let quote = "";
      let semi = -1;
      for (let p = i; p < n; p++) {
        const ch = cleaned[p];
        if (quote) {
          if (ch === "\\") { p++; continue; }
          if (ch === quote) quote = "";
          continue;
        }
        if (ch === '"' || ch === "'") { quote = ch; continue; }
        if (ch === ";") { semi = p; break; }
        if (ch === "{") { open = p; break; }
      }
      if (semi >= 0 && (open < 0 || semi < open)) {
        i = semi + 1;
        continue;
      }
      if (open < 0 || quote) break;
      const header = cleaned.slice(i, open).trim();
      // String-aware brace matching so "}" inside "..." or '...' cannot break scope
      let depth = 1;
      let j = open + 1;
      quote = "";
      while (j < n && depth > 0) {
        const ch = cleaned[j];
        if (quote) {
          if (ch === "\\") { j += 2; continue; }
          if (ch === quote) quote = "";
          j++;
          continue;
        }
        if (ch === '"' || ch === "'") { quote = ch; j++; continue; }
        if (ch === "{") depth++;
        else if (ch === "}") depth--;
        j++;
      }
      // Drop malformed rules with unclosed braces or unclosed strings
      if (depth !== 0 || quote) break;
      const body = cleaned.slice(open + 1, j - 1);
      i = j;
      if (!header) continue;
      if (header.startsWith("@")) {
        // Strict allowlist for @media headers: zero backslashes, braces, semicolons, quotes, comments, or nested @.
        if (/^@media\s+[A-Za-z0-9\s(),.:-]+$/i.test(header)) {
          const inner = scopeSvgCss(body, scopeId, nestDepth + 1, refs);
          if (inner) out += `${header} { ${inner} }\n`;
        }
        continue;
      }
      if (/[\\{}@;"']|\/\*|\*\//.test(header)) continue;
      const scopedSel = scopeSelectors(header);
      const declarations = scrubCssDeclarations(body);
      const safeBody = refs ? refs.urls(declarations) : declarations;
      if (scopedSel && safeBody) out += `${scopedSel} { ${safeBody} }\n`;
    }
    return out;
  };

  const sanitizeSvgElement = (rawSvg, rawScopeId = "", isolate = false) => {
    const SVG_NS = "http://www.w3.org/2000/svg";
    let scopeId = "mmd-svg-" + String(rawScopeId || "scope").replace(/[^A-Za-z0-9_-]/g, "_").slice(0, 48);
    const ALLOWED_TAGS = new Set([
      "svg", "g", "path", "rect", "circle", "ellipse", "line", "polyline", "polygon",
      "text", "tspan", "defs", "marker", "lineargradient", "radialgradient", "stop",
      "clippath", "mask", "title", "desc", "style",
    ]);
    const ALLOWED_ATTRS = new Set([
      "viewbox", "width", "height", "x", "y", "dx", "dy", "cx", "cy", "r", "rx", "ry",
      "x1", "y1", "x2", "y2", "d", "points", "fill", "fill-opacity", "fill-rule",
      "stroke", "stroke-width", "stroke-opacity", "stroke-linecap", "stroke-linejoin",
      "stroke-dasharray", "stroke-dashoffset", "opacity", "transform", "font-size",
      "font-family", "font-weight", "font-style", "text-anchor", "dominant-baseline",
      "alignment-baseline", "offset", "stop-color", "stop-opacity", "preserveaspectratio",
      "markerwidth", "markerheight", "refx", "refy", "orient", "markerunits",
      "marker-end", "marker-start", "marker-mid", "clip-path", "mask", "id", "class",
      "gradientunits", "gradienttransform", "xmlns",
    ]);
    const doc = new DOMParser().parseFromString(String(rawSvg || ""), "image/svg+xml");
    const root = doc.documentElement;
    if (!root || root.tagName.toLowerCase() !== "svg" || doc.querySelector("parsererror")) return null;
    // Rebuild even a previously sanitized diagram. Its live definitions and
    // scoped styles remain mounted in the reading pane underneath the dialog.
    let refs = null;
    if (isolate) {
      while (document.querySelector('[id^="' + scopeId + '"]')) scopeId = "mmd-svg-zoom-" + (++vectorSequence);
      const rootID = root.getAttribute("id");
      const id = (name) => name === rootID ? scopeId : scopeId + "-" + name;
      const urls = (value) => value.replace(/url\(\s*#([\w.:-]+)\s*\)/gi, (_, name) => "url(#" + id(name) + ")");
      refs = { id, urls };
    }
    const assigned = new Set([scopeId]);
    const cloneSafe = (node, depth = 0) => {
      if (depth > 40) return null;
      if (node.nodeType === Node.TEXT_NODE) return document.createTextNode(node.nodeValue || "");
      if (node.nodeType !== Node.ELEMENT_NODE) return null;
      const tag = node.tagName.toLowerCase();
      if (!ALLOWED_TAGS.has(tag)) return null;
      if (tag === "style") {
        const css = scopeSvgCss(node.textContent || "", scopeId, 0, refs);
        if (!css.trim()) return null;
        const stEl = document.createElementNS(SVG_NS, "style");
        stEl.textContent = css;
        return stEl;
      }
      const el = document.createElementNS(SVG_NS, node.tagName);
      for (const attr of Array.from(node.attributes)) {
        const name = attr.name.toLowerCase();
        const val = attr.value.trim();
        if (name === "href" || name === "xlink:href") {
          if (!/^#[\w:-]{1,64}$/.test(val)) continue;
          const href = refs ? "#" + refs.id(val.slice(1)) : val;
          if (name === "xlink:href") el.setAttributeNS("http://www.w3.org/1999/xlink", name, href);
          else el.setAttribute(name, href);
          continue;
        }
        if (name === "aria-labelledby" || name === "aria-describedby") {
          const ids = val.split(/\s+/);
          if (ids.every(id => /^[\w:-]{1,64}$/.test(id))) el.setAttribute(name, (refs ? ids.map(refs.id) : ids).join(" "));
          continue;
        }
        if (name === "filter") {
          if (!/^url\(\s*#[\w:-]+\s*\)$/i.test(val)) continue;
        } else if (!ALLOWED_ATTRS.has(name)) continue;
        if (name === "id" && !/^[A-Za-z0-9_:-]{1,64}$/.test(val)) continue;
        if (/(?:javascript|data|vbscript|http|https|file):/i.test(val)) continue;
        if (/url\s*\(/i.test(val) && !/^url\(\s*#[A-Za-z0-9_:-]+\s*\)$/i.test(val)) continue;
        if (refs && name === "id") {
          const local = refs.id(val);
          if (depth === 0 || assigned.has(local)) continue;
          assigned.add(local);
          el.setAttribute("id", local);
        } else {
          el.setAttribute(attr.name, refs ? refs.urls(val) : val);
        }
      }
      if (depth === 0 && tag === "svg") {
        el.setAttribute("id", scopeId);
      }
      for (const ch of Array.from(node.childNodes)) {
        const safeCh = cloneSafe(ch, depth + 1);
        if (safeCh) el.appendChild(safeCh);
      }
      return el;
    };
    return cloneSafe(root, 0);
  };

  window.__herdrClearForSwitch = (docGen, keepFindOpen = false) => {
    if (currentDoc?.docGen >= docGen) return;
    cancelScheduledScrollbarSync();
    invalidateScrollbarRect();
    renderScrollSeq++;
    abortScrollbarDrag();
    window.__herdrPreviewHidden();
    app.innerHTML = "";
    setScrollTop(0, 0);
    if (!keepFindOpen) document.body.classList.remove("find-open");
    clearFind();
    clearScrollbarHover();
    docReady = false;
    readyDoc = null;
    currentMode = null;
    imgState = null;
    mermaidSources.clear();
    window.__herdrResetM3State?.();
    window.__herdrResetM4State?.();
  };

  window.__herdrRender = (payload) => {
    cancelScheduledScrollbarSync();
    invalidateScrollbarRect();
    const prevId = readyDoc ? (readyDoc.logicalId || readyDoc.filePath) : "";
    const nextId = payload.logicalId || payload.filePath;
    const sameFile = Boolean(
      readyDoc &&
      readyDoc.kind === payload.kind &&
      prevId && nextId && prevId === nextId
    );
    window.__herdrPreviewHidden();
    const savedScroll = sameFile ? getScrollTop() : 0;
    renderScrollSeq++;
    if (!sameFile || currentDoc?.docGen !== payload.docGen) {
      abortScrollbarDrag();
      clearScrollbarHover();
    }
    if (typeof payload.findOpen === "boolean") document.body.classList.toggle("find-open", payload.findOpen);
    currentDoc = payload;
    currentMode = payload.kind;
    clearFind();
    if (!sameFile) {
      userScrolledSinceRender = false;
      setScrollTop(0, 0);
    }

    if (payload.error && payload.kind !== "table" && payload.kind !== "tree" && payload.kind !== "archive") {
      docReady = false;
      readyDoc = null;
      imgState = null;
      mermaidSources.clear();
      if (typeof window.__herdrResetM3State === "function") window.__herdrResetM3State();
      if (typeof window.__herdrResetM4State === "function") window.__herdrResetM4State();
      app.innerHTML = `<div class="img-error" style="margin:28px auto;max-width:600px;">${escHtml(payload.error)}</div>`;
      if (!sameFile) setScrollTop(0, 0);
      post({ type: "docState", kind: payload.kind, ready: false, error: payload.error });
      return;
    }
    if (payload.loading && payload.kind !== "table" && payload.kind !== "tree" && payload.kind !== "archive") {
      docReady = false;
      if (!sameFile) readyDoc = null;
      imgState = null;
      mermaidSources.clear();
      if (typeof window.__herdrResetM3State === "function") window.__herdrResetM3State(sameFile ? nextId : null);
      if (typeof window.__herdrResetM4State === "function") window.__herdrResetM4State();
      app.innerHTML = `<div class="data-loading"><span class="data-spinner"></span>Loading ${escHtml(payload.label || "document")}…</div>`;
      if (!sameFile) setScrollTop(0, 0);
      return;
    }

    if (payload.kind === "image") {
      docReady = true;
      readyDoc = payload;
      mermaidSources.clear();
      if (typeof window.__herdrResetM3State === "function") window.__herdrResetM3State();
      if (typeof window.__herdrResetM4State === "function") window.__herdrResetM4State();
      renderImageView(payload, sameFile);
      if (!sameFile) setScrollTop(0, 0);
      return;
    }
    if (payload.kind === "notebook" && typeof window.__herdrRenderNotebook === "function") {
      docReady = true;
      readyDoc = payload;
      imgState = null;
      mermaidSources.clear();
      if (typeof window.__herdrResetM4State === "function") window.__herdrResetM4State();
      window.__herdrRenderNotebook(payload, sameFile, savedScroll);
      return;
    }
    if (payload.kind === "code" && typeof window.__herdrRenderCode === "function") {
      docReady = true;
      readyDoc = payload;
      imgState = null;
      mermaidSources.clear();
      if (typeof window.__herdrResetM4State === "function") window.__herdrResetM4State();
      window.__herdrRenderCode(payload, sameFile, savedScroll);
      return;
    }
    if (payload.kind === "table" && typeof window.__herdrRenderTable === "function") {
      docReady = !payload.loading && !payload.error;
      if (payload.error || (!sameFile && payload.loading)) readyDoc = null;
      else if (docReady) readyDoc = payload;
      imgState = null;
      mermaidSources.clear();
      if (typeof window.__herdrResetM3State === "function") window.__herdrResetM3State();
      window.__herdrRenderTable(payload, sameFile);
      return;
    }
    if (payload.kind === "tree" && typeof window.__herdrRenderTree === "function") {
      docReady = !payload.loading && !payload.error;
      if (payload.error || (!sameFile && payload.loading)) readyDoc = null;
      else if (docReady) readyDoc = payload;
      imgState = null;
      mermaidSources.clear();
      if (typeof window.__herdrResetM3State === "function") window.__herdrResetM3State();
      window.__herdrRenderTree(payload, sameFile);
      return;
    }
    if (payload.kind === "archive" && typeof window.__herdrRenderArchive === "function") {
      docReady = !payload.loading && !payload.error;
      if (payload.error || (!sameFile && payload.loading)) readyDoc = null;
      else if (docReady) readyDoc = payload;
      imgState = null;
      mermaidSources.clear();
      if (typeof window.__herdrResetM3State === "function") window.__herdrResetM3State();
      window.__herdrRenderArchive(payload, sameFile);
      return;
    }

    docReady = true;
    readyDoc = payload;
    imgState = null;
    mermaidSources.clear();
    if (typeof window.__herdrResetM3State === "function") window.__herdrResetM3State();
    if (typeof window.__herdrResetM4State === "function") window.__herdrResetM4State();
    const article = document.createElement("article");
    article.className = "md-article";
    article.innerHTML = renderMarkdownToHtml(payload.text || "", {
      baseDir: payload.baseDir || "/",
      logicalBaseDir: payload.logicalBaseDir || payload.baseDir || "/",
      docVersion: payload.docVersion || "",
    });
    app.innerHTML = "";
    app.appendChild(article);
    setScrollTop(savedScroll, sameFile ? undefined : 0);
    if (!sameFile) resetScrollNextFrame(payload);

    triggerMermaid();

    const headings = article.querySelectorAll("h1, h2, h3, h4, h5, h6").length;
    post({
      type: "docState",
      kind: "markdown",
      ready: true,
      headings,
      mermaidCount: mermaidSources.size,
      scrollY: getScrollTop(),
    });
  };

  window.__herdrMermaidResult = (id, svg, error) => {
    const stage = document.getElementById(id);
    if (!stage) return;
    if (svg) {
      const svgEl = sanitizeSvgElement(svg, id);
      if (svgEl) {
        stage.innerHTML = "";
        svgEl.style.background = "transparent";
        const firstRect = svgEl.querySelector(":scope > rect");
        if (firstRect) {
          const rw = firstRect.getAttribute("width") || "";
          const rh = firstRect.getAttribute("height") || "";
          const sw = svgEl.getAttribute("width") || "";
          const sh = svgEl.getAttribute("height") || "";
          if (rw === "100%" || rh === "100%" || (rw && rw === sw && rh === sh) || firstRect.classList.contains("background")) {
            firstRect.setAttribute("fill", "transparent");
            firstRect.style.fill = "transparent";
          }
        }
        stage.appendChild(svgEl);
      } else {
        const src = mermaidSources.get(id) || "";
        stage.innerHTML =
          `<div style="width:100%">` +
            `<div class="mermaid-err">Mermaid SVG failed validation</div>` +
            `<pre style="margin:0;overflow:auto;font-family:var(--code-font);font-size:12px;"><code>${escHtml(src)}</code></pre>` +
          `</div>`;
      }
    } else {
      const src = mermaidSources.get(id) || "";
      stage.innerHTML =
        `<div style="width:100%">` +
          `<div class="mermaid-err">${escHtml(error || "Mermaid renderer unavailable")}</div>` +
          `<pre style="margin:0;overflow:auto;font-family:var(--code-font);font-size:12px;"><code>${escHtml(src)}</code></pre>` +
        `</div>`;
    }
    post({ type: "snapshotDirty" });
    syncScrollbars();
  };

  window.__herdrFind = (query, stepDelta, reset, opts) => {
    if ((currentMode === "table" || currentMode === "tree" || currentMode === "archive") && typeof window.__herdrM4Find === "function") {
      setFindOpen(Boolean(query));
      const res = window.__herdrM4Find(query, stepDelta, reset, opts);
      if (res) return res;
    }
    return runFind(query, stepDelta, reset, opts);
  };
  window.__herdrFindClear = () => {
    setFindOpen(false);
    if ((currentMode === "table" || currentMode === "tree" || currentMode === "archive") && typeof window.__herdrM4FindClear === "function") {
      window.__herdrM4FindClear();
      return { current: 0, total: 0, invalidRegex: false };
    }
    clearFind();
    return { current: 0, total: 0, invalidRegex: false };
  };

  window.__herdrCommand = (cmd, arg) => {
    if (zoomState && cmd.startsWith("zoom.")) {
      const { stage, zoomAt, fitToStage, setActual, toggleChecker } = zoomState;
      if (cmd === "zoom.fit") fitToStage();
      else if (cmd === "zoom.actual") setActual();
      else if (cmd === "zoom.toggleBackdrop") toggleChecker();
      else if (cmd === "zoom.in" || cmd === "zoom.out") {
        zoomAt(cmd === "zoom.in" ? 1.25 : 0.8, stage.clientWidth / 2, stage.clientHeight / 2);
      }
      return;
    }
    if (!docReady) return;
    if ((currentMode === "table" || currentMode === "tree" || currentMode === "archive") && typeof window.__herdrM4Command === "function" && window.__herdrM4Command(cmd, arg)) return;
    if (typeof window.__herdrM3Command === "function" && window.__herdrM3Command(cmd, arg)) return;
    if (currentMode === "image" && imgState) {
      const sw = imgState.stage.clientWidth / 2;
      const sh = imgState.stage.clientHeight / 2;
      if (cmd === "image.fit") imgState.fitToStage();
      else if (cmd === "image.actual") imgState.setActual();
      else if (cmd === "image.zoomIn") imgState.zoomAt(1.25, sw, sh);
      else if (cmd === "image.zoomOut") imgState.zoomAt(0.8, sw, sh);
      else if (cmd === "image.toggleBackdrop") imgState.toggleChecker();
      else return;
      postSettledSnapshot();
    } else if (cmd === "web.copyAll" && readyDoc?.text) {
      post({ type: "copy", text: readyDoc.text });
    } else if (cmd === "web.scrollAnchor" && typeof arg === "string" && arg) {
      const target = findAnchorTarget(arg);
      if (target) {
        noteScrollInput();
        target.scrollIntoView({ behavior: scrollBehavior(), block: "start" });
        postSettledSnapshot();
      }
    }
  };
})();
