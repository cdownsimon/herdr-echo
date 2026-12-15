// Find-in-file matching: literal, case-insensitive, UTF-16 offsets — never a
// user regex, never the network or the document's own code. Pure helpers so
// the viewer's controller stays thin and every rule is testable.
export const FIND_CAP = 10000;

const SPECIAL = /[.*+?^${}()|[\]\\]/g;
export const escapeFind = (text) => String(text).replace(SPECIAL, "\\$&");

// Every non-overlapping occurrence of the literal query across the ordered
// parts, as {part, start, end} UTF-16 spans. Stops after FIND_CAP hits and
// flags `capped` when one more was seen — an empty query is simply no hits.
export function collectFindHits(parts, query) {
  const hits = [];
  let capped = false;
  if (typeof query === "string" && query.length) {
    const re = new RegExp(escapeFind(query), "giu");
    for (let part = 0; part < parts.length && !capped; part++) {
      const text = parts[part] ?? "";
      re.lastIndex = 0;
      let m;
      while ((m = re.exec(text)) !== null) {
        if (m[0].length === 0) {
          re.lastIndex++;
          continue;
        }
        if (hits.length >= FIND_CAP) {
          capped = true;
          break;
        }
        hits.push({ part, start: m.index, end: m.index + m[0].length });
      }
    }
  }
  return { hits, capped };
}

// Wrap-around step through n hits; -1 when there's nothing to step through.
export const stepHit = (index, delta, n) => (n < 1 ? -1 : (((index % n) + delta + n) % n));

// One-based line and column of a UTF-16 offset inside its own part.
export function lineCol(text, offset) {
  let line = 1, col = 1;
  for (let i = 0; i < offset && i < text.length; i++) {
    if (text.charCodeAt(i) === 10) {
      line++;
      col = 1;
    } else col++;
  }
  return { line, col };
}

// The active occurrence with short collapsed context on each side, for the
// find bar's plain-text excerpt — no markup is ever built from these.
export function findExcerpt(text, start, end, size = 30) {
  const squash = (s) => s.replace(/\s+/g, " ");
  return {
    before: squash(text.slice(Math.max(0, start - size), start)).replace(/^\s/, ""),
    match: squash(text.slice(start, end)),
    after: squash(text.slice(end, end + size)).replace(/\s$/, ""),
  };
}

// Wrap the active hit in a <mark> for the rendered copy only — never written
// back. Safe only inside ordinary prose: a hit that crosses a line, touches
// Markdown structure or HTML-significant characters declines, and the caller
// keeps the block-level cue instead.
export const markFindText = (text, start, end, light) => {
  const hit = text.slice(start, end);
  const lineStart = text.lastIndexOf("\n", start - 1) + 1;
  const lineEnd = text.indexOf("\n", end);
  const line = text.slice(lineStart, lineEnd < 0 ? text.length : lineEnd);
  if (!hit || /[\r\n`[\]()<>&\\*_~|#]/.test(hit) ||
      /^(?: {4}|\t| {0,3}\[[^\]]+\]:)/.test(line) || /\\/.test(line)) return null;
  // Never insert markup into a fence, an HTML block or a reference target.
  // Look only through the hit's line: a later fence must not hide a heading.
  const through = text.slice(0, lineEnd < 0 ? text.length : lineEnd);
  if (/^ {0,3}<\/?[a-z!]/im.test(through)) return null;
  let fence = null;
  for (const m of through.matchAll(/^ {0,3}(`{3,}|~{3,})(.*)$/gm)) {
    if (m.index >= lineStart) return null;
    if (!fence) fence = m[1];
    else if (m[1][0] === fence[0] && m[1].length >= fence.length && !m[2].trim()) fence = null;
  }
  if (fence) return null;
  // Inline spans are line-scoped: inside backticks, a link target or an
  // autolink the inserted tag would be parsed as content — refuse those too.
  const lo = start - lineStart;
  const hi = end - lineStart;
  if (line.includes("`") || /<|>[^ ]/.test(line) || /\]\s*[(\[]/.test(line)) return null;
  for (const re of [/^\s*(?:(?:>\s*)*(?:#{1,6}\s+|[-+*]\s+|\d+[.)]\s+)|>\s*)/g, /\[[^\]]*\]/g]) {
    let m;
    while ((m = re.exec(line)) !== null) {
      if (m.index < hi && m.index + m[0].length > lo) return null;
    }
  }
  return `${text.slice(0, start)}<mark color="${light ? "#ffe4a0" : "#76551f"}">${hit}</mark>${text.slice(end)}`;
};

// Split token runs at display-column [lo, hi): the inside becomes one or more
// runs flagged findActive, so a hit can land mid-token without colouring its
// neighbours. Runs are already in display columns (tabs expanded upstream).
export const splitFindRuns = (runs, lo, hi) => {
  const out = [];
  let at = 0;
  for (const run of runs) {
    const end = at + run.text.length;
    if (end <= lo || at >= hi) {
      out.push(run);
      at = end;
      continue;
    }
    const a = Math.max(0, lo - at);
    const b = Math.min(run.text.length, hi - at);
    if (a > 0) out.push({ ...run, text: run.text.slice(0, a) });
    if (b > a) out.push({ ...run, text: run.text.slice(a, b), findActive: true });
    if (b < run.text.length) out.push({ ...run, text: run.text.slice(b) });
    at = end;
  }
  return out;
};
