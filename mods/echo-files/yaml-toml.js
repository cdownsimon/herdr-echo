// Zero-dependency TOML 1.0 and YAML 1.2 (Core Schema + multi-doc + merge keys) parsers.
// Safe for both QuickJS (Herdr) and Node 22 ESM (--experimental-vm-modules):
// - Never mutates Object.prototype (all object properties defined via Object.defineProperty).
// - Enforces strict MAX_NODES (50,000) and MAX_DEPTH (128) expansion budgets,
//   including deep alias/merge cloning to reject YAML billion-laughs bombs cleanly.
// - Preserves integers outside IEEE-754 safe precision and non-finite/overflow/negative-zero
//   floats using a parser-owned Symbol.for("herdr.losslessNumber") token matching views/tree-data.js.

export const MAX_NODES = 50000;
export const MAX_DEPTH = 128;

const LOSSLESS_NUM = Symbol.for("herdr.losslessNumber");
const MIN_SAFE_BIG = -9007199254740991n;
const MAX_SAFE_BIG = 9007199254740991n;

function hasOwn(obj, key) {
  return Object.prototype.hasOwnProperty.call(obj, key);
}

function getOwn(obj, key) {
  return hasOwn(obj, key) ? obj[key] : undefined;
}

function setProp(obj, key, value) {
  Object.defineProperty(obj, key, {
    value,
    enumerable: true,
    writable: true,
    configurable: true,
  });
}

function taggedNumber(raw) {
  return { [LOSSLESS_NUM]: String(raw) };
}

function isTaggedNum(value) {
  return Boolean(
    value &&
    typeof value === "object" &&
    !Array.isArray(value) &&
    typeof value[LOSSLESS_NUM] === "string",
  );
}

function createBudget(label) {
  return { nodes: 0, label };
}

function chargeNode(budget, count = 1) {
  budget.nodes += count;
  if (budget.nodes > MAX_NODES) {
    throw new Error(`${budget.label} document exceeds preview expansion limit.`);
  }
}

function checkDepth(depth, label) {
  if (depth > MAX_DEPTH) {
    throw new Error(`${label} nesting exceeds preview depth limit.`);
  }
}

function makeIntValue(sign, digits, radix) {
  let bi;
  if (radix === 10) {
    bi = BigInt((sign === "-" ? "-" : "") + digits);
  } else if (radix === 16) {
    bi = (sign === "-" ? -1n : 1n) * BigInt("0x" + digits);
  } else if (radix === 8) {
    bi = (sign === "-" ? -1n : 1n) * BigInt("0o" + digits);
  } else if (radix === 2) {
    bi = (sign === "-" ? -1n : 1n) * BigInt("0b" + digits);
  } else {
    throw new Error(`Unsupported integer radix ${radix}.`);
  }
  const exactStr = bi.toString(10);
  if (bi >= MIN_SAFE_BIG && bi <= MAX_SAFE_BIG) {
    const num = Number(exactStr);
    if (Number.isSafeInteger(num) && String(num) === exactStr) {
      return num;
    }
  }
  return taggedNumber(exactStr);
}

function makeFloatValue(rawClean) {
  const normalized = rawClean.startsWith("+") ? rawClean.slice(1) : rawClean;
  const num = Number(normalized);
  if (!Number.isFinite(num)) {
    return taggedNumber(normalized);
  }
  if (Object.is(num, -0) || (normalized.startsWith("-") && num === 0)) {
    return taggedNumber(normalized);
  }
  const mantissa = normalized.split(/[eE]/)[0];
  if (num === 0 && /[1-9]/.test(mantissa)) {
    return taggedNumber(normalized);
  }
  return num;
}

function isHexDigit(code) {
  return (
    (code >= 48 && code <= 57) ||
    (code >= 65 && code <= 70) ||
    (code >= 97 && code <= 102)
  );
}

function isUnicodeScalar(cp) {
  return (cp >= 0 && cp <= 0xd7ff) || (cp >= 0xe000 && cp <= 0x10ffff);
}

function isLeapYear(y) {
  return (y % 4 === 0 && y % 100 !== 0) || y % 400 === 0;
}

function daysInMonth(y, m) {
  if (m === 2) return isLeapYear(y) ? 29 : 28;
  if (m === 4 || m === 6 || m === 9 || m === 11) return 30;
  return 31;
}

// ============================================================================
// TOML 1.0 PARSER
// ============================================================================

const TOML_DATE_RE = /^(\d{4})-(\d{2})-(\d{2})$/;
const TOML_TIME_RE = /^(\d{2}):(\d{2}):(\d{2})(?:\.(\d+))?$/;
const TOML_DATETIME_RE = /^(\d{4})-(\d{2})-(\d{2})[Tt ](\d{2}):(\d{2}):(\d{2})(?:\.(\d+))?(?:([Zz])|([+-])(\d{2}):(\d{2}))?$/;
const TOML_HEX_RE = /^0x[0-9a-fA-F](?:_?[0-9a-fA-F])*$/;
const TOML_OCT_RE = /^0o[0-7](?:_?[0-7])*$/;
const TOML_BIN_RE = /^0b[01](?:_?[01])*$/;
const TOML_DEC_INT_RE = /^[+-]?(?:0|[1-9](?:_?[0-9])*)$/;
const TOML_FLOAT_RE = /^[+-]?(?:0|[1-9](?:_?[0-9])*)(?:\.[0-9](?:_?[0-9])*(?:[eE][+-]?[0-9](?:_?[0-9])*)?|[eE][+-]?[0-9](?:_?[0-9])*)$/;

function isTomlBareKeyChar(code) {
  return (
    (code >= 65 && code <= 90) ||
    (code >= 97 && code <= 122) ||
    (code >= 48 && code <= 57) ||
    code === 95 ||
    code === 45
  );
}

function isInvalidTomlControl(code, allowNewline) {
  if (code === 0x09) return false;
  if (allowNewline && code === 0x0a) return false;
  return (code >= 0x00 && code <= 0x1f) || code === 0x7f;
}

function validateTomlDate(yStr, mStr, dStr) {
  const y = Number(yStr);
  const m = Number(mStr);
  const d = Number(dStr);
  if (m < 1 || m > 12) return false;
  if (d < 1 || d > daysInMonth(y, m)) return false;
  return true;
}

function validateTomlTime(hStr, minStr, sStr) {
  const h = Number(hStr);
  const min = Number(minStr);
  const s = Number(sStr);
  return h >= 0 && h <= 23 && min >= 0 && min <= 59 && s >= 0 && s <= 60;
}

/**
 * Parse a TOML 1.0 document.
 * Strips an optional leading UTF-8 BOM.
 * Returns `null` when the document is blank or contains only comments;
 * otherwise returns the parsed root plain object.
 */
export function parseToml(text) {
  const src = String(text ?? "").replace(/^\uFEFF/, "");
  const len = src.length;
  let pos = 0;
  let line = 1;
  const budget = createBudget("TOML");
  const meta = new WeakMap();

  const root = {};
  meta.set(root, { explicit: false, inline: false, dotted: false, headerSuper: false, scope: null });
  let currentTable = root;
  let hasAnyContent = false;

  function fail(msg, errLine = line) {
    throw new Error(`Line ${errLine}: ${msg}`);
  }

  function skipWs() {
    while (pos < len) {
      const c = src.charCodeAt(pos);
      if (c === 32 || c === 9) pos++;
      else break;
    }
  }

  function consumeNewline() {
    if (pos >= len) return false;
    const c = src.charCodeAt(pos);
    if (c === 10) {
      pos++;
      line++;
      return true;
    }
    if (c === 13) {
      if (pos + 1 < len && src.charCodeAt(pos + 1) === 10) {
        pos += 2;
        line++;
        return true;
      }
      fail("Bare carriage return is not allowed in TOML.");
    }
    return false;
  }

  function skipComment() {
    if (pos < len && src.charCodeAt(pos) === 35) {
      pos++;
      while (pos < len) {
        const c = src.charCodeAt(pos);
        if (c === 10) break;
        if (c === 13) {
          if (pos + 1 < len && src.charCodeAt(pos + 1) === 10) break;
          fail("Bare carriage return is not allowed in TOML comment.");
        }
        if (isInvalidTomlControl(c, false)) {
          fail(`Invalid control character U+${c.toString(16).toUpperCase().padStart(4, "0")} in comment.`);
        }
        pos++;
      }
    }
  }

  function skipWsCommentsAndNewlines() {
    while (pos < len) {
      skipWs();
      if (pos < len && src.charCodeAt(pos) === 35) {
        skipComment();
      }
      if (!consumeNewline()) break;
    }
  }

  function expectLineEnd() {
    skipWs();
    skipComment();
    if (pos >= len) return;
    if (!consumeNewline()) {
      fail(`Unexpected character '${src[pos]}' at end of line.`);
    }
  }

  function readHexEscape(digits, startLine) {
    if (pos + digits > len) fail(`Incomplete Unicode escape.`, startLine);
    let val = 0;
    for (let i = 0; i < digits; i++) {
      const c = src.charCodeAt(pos + i);
      if (!isHexDigit(c)) fail(`Invalid hex digit in Unicode escape.`, startLine);
      val = val * 16 + (c <= 57 ? c - 48 : c <= 70 ? c - 55 : c - 87);
    }
    pos += digits;
    if (!isUnicodeScalar(val)) {
      fail(`Invalid Unicode scalar value U+${val.toString(16).toUpperCase().padStart(4, "0")}.`, startLine);
    }
    return String.fromCodePoint(val);
  }

  function readEscape(startLine) {
    if (pos >= len) fail("Unterminated escape sequence.", startLine);
    const ch = src[pos++];
    switch (ch) {
      case "b": return "\b";
      case "t": return "\t";
      case "n": return "\n";
      case "f": return "\f";
      case "r": return "\r";
      case '"': return '"';
      case "\\": return "\\";
      case "u": return readHexEscape(4, startLine);
      case "U": return readHexEscape(8, startLine);
      default:
        fail(`Invalid escape sequence '\\${ch}'.`, startLine);
    }
  }

  function parseBasicString(allowMultiline) {
    const startLine = line;
    const isMulti = allowMultiline && src.startsWith('"""', pos);
    pos += isMulti ? 3 : 1;
    if (isMulti) {
      consumeNewline();
    }
    let out = "";
    while (pos < len) {
      const c = src.charCodeAt(pos);
      if (c === 34) {
        if (!isMulti) {
          pos++;
          return out;
        }
        let run = 0;
        while (pos < len && src.charCodeAt(pos) === 34) {
          run++;
          pos++;
        }
        if (run < 3) {
          out += '"'.repeat(run);
          continue;
        }
        if (run <= 5) {
          out += '"'.repeat(run - 3);
          return out;
        }
        fail("Too many consecutive quotes in multi-line basic string.");
      }
      if (c === 92) {
        pos++;
        if (isMulti) {
          // Line-ending backslash: optional spaces/tabs then newline, trimming all subsequent ws/newlines.
          let scan = pos;
          while (scan < len && (src.charCodeAt(scan) === 32 || src.charCodeAt(scan) === 9)) scan++;
          if (scan < len && (src.charCodeAt(scan) === 10 || (src.charCodeAt(scan) === 13 && src.charCodeAt(scan + 1) === 10))) {
            pos = scan;
            consumeNewline();
            while (pos < len) {
              const wc = src.charCodeAt(pos);
              if (wc === 32 || wc === 9) {
                pos++;
              } else if (wc === 10 || wc === 13) {
                consumeNewline();
              } else {
                break;
              }
            }
            continue;
          }
        }
        out += readEscape(startLine);
        continue;
      }
      if (c === 10 || c === 13) {
        if (!isMulti) fail("Unterminated basic string (newline inside single-line string).", startLine);
        consumeNewline();
        out += "\n";
        continue;
      }
      if (isInvalidTomlControl(c, isMulti)) {
        fail(`Invalid control character U+${c.toString(16).toUpperCase().padStart(4, "0")} in basic string.`);
      }
      out += src[pos++];
    }
    fail(isMulti ? "Unterminated multi-line basic string." : "Unterminated basic string.", startLine);
  }

  function parseLiteralString(allowMultiline) {
    const startLine = line;
    const isMulti = allowMultiline && src.startsWith("'''", pos);
    pos += isMulti ? 3 : 1;
    if (isMulti) {
      consumeNewline();
    }
    let out = "";
    while (pos < len) {
      const c = src.charCodeAt(pos);
      if (c === 39) {
        if (!isMulti) {
          pos++;
          return out;
        }
        let run = 0;
        while (pos < len && src.charCodeAt(pos) === 39) {
          run++;
          pos++;
        }
        if (run < 3) {
          out += "'".repeat(run);
          continue;
        }
        if (run <= 5) {
          out += "'".repeat(run - 3);
          return out;
        }
        fail("Too many consecutive quotes in multi-line literal string.");
      }
      if (c === 10 || c === 13) {
        if (!isMulti) fail("Unterminated literal string (newline inside single-line string).", startLine);
        consumeNewline();
        out += "\n";
        continue;
      }
      if (isInvalidTomlControl(c, isMulti)) {
        fail(`Invalid control character U+${c.toString(16).toUpperCase().padStart(4, "0")} in literal string.`);
      }
      out += src[pos++];
    }
    fail(isMulti ? "Unterminated multi-line literal string." : "Unterminated literal string.", startLine);
  }

  function parseSimpleKey() {
    if (pos >= len) fail("Expected key.");
    const c = src.charCodeAt(pos);
    if (c === 34) {
      if (src.startsWith('"""', pos)) fail("Multi-line strings cannot be used as TOML keys.");
      return parseBasicString(false);
    }
    if (c === 39) {
      if (src.startsWith("'''", pos)) fail("Multi-line strings cannot be used as TOML keys.");
      return parseLiteralString(false);
    }
    const start = pos;
    while (pos < len && isTomlBareKeyChar(src.charCodeAt(pos))) pos++;
    if (pos === start) fail(`Expected key, found '${src[pos]}'.`);
    return src.slice(start, pos);
  }

  function parseDottedKey() {
    const parts = [parseSimpleKey()];
    while (true) {
      skipWs();
      if (pos < len && src.charCodeAt(pos) === 46) {
        pos++;
        skipWs();
        parts.push(parseSimpleKey());
        if (parts.length > MAX_DEPTH) {
          throw new Error("TOML nesting exceeds preview depth limit.");
        }
      } else {
        break;
      }
    }
    return parts;
  }

  function makeTable(flags) {
    chargeNode(budget, 1);
    const t = {};
    meta.set(t, flags);
    return t;
  }

  function resolveHeaderPath(parts, isAot, startLine) {
    checkDepth(parts.length, "TOML");
    let cur = root;
    for (let i = 0; i < parts.length - 1; i++) {
      const seg = parts[i];
      if (!hasOwn(cur, seg)) {
        const next = makeTable({ explicit: false, inline: false, dotted: false, headerSuper: true, scope: null });
        setProp(cur, seg, next);
        cur = next;
      } else {
        const existing = getOwn(cur, seg);
        const m = existing && typeof existing === "object" ? meta.get(existing) : null;
        if (Array.isArray(existing)) {
          if (!m?.isAot) fail(`Cannot define table inside static array '${seg}'.`, startLine);
          cur = existing[existing.length - 1];
        } else if (existing && typeof existing === "object" && !isTaggedNum(existing)) {
          if (m?.inline) fail(`Cannot extend inline table '${seg}'.`, startLine);
          cur = existing;
        } else {
          fail(`Cannot define table under non-table key '${seg}'.`, startLine);
        }
      }
    }

    const last = parts[parts.length - 1];
    if (isAot) {
      if (!hasOwn(cur, last)) {
        chargeNode(budget, 1);
        const arr = [];
        meta.set(arr, { isAot: true });
        setProp(cur, last, arr);
        const item = makeTable({ explicit: true, inline: false, dotted: false, headerSuper: false, scope: null });
        arr.push(item);
        return item;
      }
      const existing = getOwn(cur, last);
      const m = existing && typeof existing === "object" ? meta.get(existing) : null;
      if (!Array.isArray(existing) || !m?.isAot) {
        fail(`Cannot redefine '${last}' as an array of tables.`, startLine);
      }
      const item = makeTable({ explicit: true, inline: false, dotted: false, headerSuper: false, scope: null });
      existing.push(item);
      return item;
    }

    if (!hasOwn(cur, last)) {
      const tbl = makeTable({ explicit: true, inline: false, dotted: false, headerSuper: false, scope: null });
      setProp(cur, last, tbl);
      return tbl;
    }
    const existing = getOwn(cur, last);
    const m = existing && typeof existing === "object" ? meta.get(existing) : null;
    if (!existing || typeof existing !== "object" || Array.isArray(existing) || isTaggedNum(existing)) {
      fail(`Cannot redefine key '${last}' as a table.`, startLine);
    }
    if (m?.explicit) fail(`Duplicate table [${parts.join(".")}].`, startLine);
    if (m?.inline) fail(`Cannot redefine inline table '${last}'.`, startLine);
    if (m?.dotted) fail(`Cannot redefine table '${last}' already defined via dotted key.`, startLine);
    m.explicit = true;
    return existing;
  }

  function assignKeyValue(targetTable, keyParts, value, baseDepth, isInsideInline, startLine) {
    checkDepth(baseDepth + keyParts.length, "TOML");
    let cur = targetTable;
    for (let i = 0; i < keyParts.length - 1; i++) {
      const seg = keyParts[i];
      if (!hasOwn(cur, seg)) {
        const next = makeTable({
          explicit: false,
          inline: isInsideInline,
          dotted: true,
          headerSuper: false,
          scope: targetTable,
        });
        setProp(cur, seg, next);
        cur = next;
      } else {
        const existing = getOwn(cur, seg);
        const m = existing && typeof existing === "object" ? meta.get(existing) : null;
        if (!existing || typeof existing !== "object" || Array.isArray(existing) || isTaggedNum(existing)) {
          fail(`Cannot assign dotted key under non-table '${seg}'.`, startLine);
        }
        if (m?.explicit) {
          fail(`Cannot add keys to table '${seg}' via dotted key.`, startLine);
        }
        if (m?.inline && !(m.dotted && m.scope === targetTable)) {
          fail(`Cannot modify inline table '${seg}'.`, startLine);
        }
        if (m?.dotted && m.scope !== targetTable) {
          fail(`Cannot reopen dotted-key table '${seg}' from a different table scope.`, startLine);
        }
        if (m?.headerSuper && !m.dotted) {
          m.dotted = true;
          m.scope = targetTable;
        }
        cur = existing;
      }
    }
    const last = keyParts[keyParts.length - 1];
    if (hasOwn(cur, last)) {
      fail(`Duplicate key '${last}'.`, startLine);
    }
    setProp(cur, last, value);
  }

  function parseArray(depth) {
    const startLine = line;
    checkDepth(depth + 1, "TOML");
    chargeNode(budget, 1);
    pos++; // '['
    const arr = [];
    skipWsCommentsAndNewlines();
    if (pos < len && src.charCodeAt(pos) === 93) {
      pos++;
      return arr;
    }
    while (pos < len) {
      arr.push(parseValue(depth + 1));
      skipWsCommentsAndNewlines();
      if (pos >= len) break;
      const c = src.charCodeAt(pos);
      if (c === 44) {
        pos++;
        skipWsCommentsAndNewlines();
        if (pos < len && src.charCodeAt(pos) === 93) {
          pos++;
          return arr;
        }
        continue;
      }
      if (c === 93) {
        pos++;
        return arr;
      }
      fail(`Expected ',' or ']' in array, found '${src[pos]}'.`);
    }
    fail("Unterminated array.", startLine);
  }

  function parseInlineTable(depth) {
    const startLine = line;
    checkDepth(depth + 1, "TOML");
    const tbl = makeTable({ explicit: false, inline: true, dotted: false, headerSuper: false, scope: null });
    pos++; // '{'
    skipWs();
    if (pos < len && src.charCodeAt(pos) === 125) {
      pos++;
      return tbl;
    }
    while (pos < len) {
      const c = src.charCodeAt(pos);
      if (c === 10 || c === 13) fail("Newlines are not allowed inside TOML inline tables.");
      if (c === 35) fail("Comments are not allowed inside TOML inline tables.");
      const keyLine = line;
      const keyParts = parseDottedKey();
      skipWs();
      if (pos >= len || src.charCodeAt(pos) !== 61) {
        fail("Expected '=' after key in inline table.");
      }
      pos++;
      skipWs();
      const val = parseValue(depth + 1);
      assignKeyValue(tbl, keyParts, val, depth + 1, true, keyLine);
      skipWs();
      if (pos >= len) break;
      const next = src.charCodeAt(pos);
      if (next === 44) {
        pos++;
        skipWs();
        if (pos < len && src.charCodeAt(pos) === 125) {
          fail("Trailing comma is not allowed in TOML 1.0 inline tables.");
        }
        continue;
      }
      if (next === 125) {
        pos++;
        return tbl;
      }
      if (next === 10 || next === 13) fail("Newlines are not allowed inside TOML inline tables.");
      fail(`Expected ',' or '}' in inline table, found '${src[pos]}'.`);
    }
    fail("Unterminated inline table.", startLine);
  }

  function parseScalarToken() {
    const startLine = line;
    const start = pos;
    while (pos < len) {
      const c = src.charCodeAt(pos);
      if (c === 32 || c === 9 || c === 10 || c === 13 || c === 44 || c === 93 || c === 125 || c === 35) {
        break;
      }
      pos++;
    }
    if (pos === start) fail("Expected value.");
    let tok = src.slice(start, pos);

    // Handle space-separated RFC 3339 date-time (e.g., 1979-05-27 07:32:00Z).
    if (
      TOML_DATE_RE.test(tok) &&
      pos + 5 < len &&
      src.charCodeAt(pos) === 32 &&
      src.charCodeAt(pos + 1) >= 48 &&
      src.charCodeAt(pos + 1) <= 57 &&
      src.charCodeAt(pos + 2) >= 48 &&
      src.charCodeAt(pos + 2) <= 57 &&
      src.charCodeAt(pos + 3) === 58
    ) {
      pos++; // single ASCII space
      while (pos < len) {
        const c = src.charCodeAt(pos);
        if (c === 32 || c === 9 || c === 10 || c === 13 || c === 44 || c === 93 || c === 125 || c === 35) {
          break;
        }
        pos++;
      }
      tok = src.slice(start, pos);
    }

    chargeNode(budget, 1);

    if (tok === "true") return true;
    if (tok === "false") return false;
    if (tok === "inf" || tok === "+inf") return taggedNumber("Infinity");
    if (tok === "-inf") return taggedNumber("-Infinity");
    if (tok === "nan" || tok === "+nan" || tok === "-nan") return taggedNumber("NaN");

    if (TOML_HEX_RE.test(tok)) return makeIntValue("", tok.slice(2).replace(/_/g, ""), 16);
    if (TOML_OCT_RE.test(tok)) return makeIntValue("", tok.slice(2).replace(/_/g, ""), 8);
    if (TOML_BIN_RE.test(tok)) return makeIntValue("", tok.slice(2).replace(/_/g, ""), 2);
    if (TOML_DEC_INT_RE.test(tok)) {
      const sign = tok[0] === "-" || tok[0] === "+" ? tok[0] : "";
      const digits = (sign ? tok.slice(1) : tok).replace(/_/g, "");
      return makeIntValue(sign, digits, 10);
    }
    if (TOML_FLOAT_RE.test(tok)) {
      return makeFloatValue(tok.replace(/_/g, ""));
    }

    const dtMatch = TOML_DATETIME_RE.exec(tok);
    if (dtMatch) {
      if (!validateTomlDate(dtMatch[1], dtMatch[2], dtMatch[3]) || !validateTomlTime(dtMatch[4], dtMatch[5], dtMatch[6])) {
        fail(`Invalid date-time '${tok}'.`, startLine);
      }
      if (dtMatch[9]) {
        const oh = Number(dtMatch[10]);
        const om = Number(dtMatch[11]);
        if (oh > 23 || om > 59) fail(`Invalid date-time offset in '${tok}'.`, startLine);
      }
      return tok;
    }
    const dMatch = TOML_DATE_RE.exec(tok);
    if (dMatch) {
      if (!validateTomlDate(dMatch[1], dMatch[2], dMatch[3])) {
        fail(`Invalid local date '${tok}'.`, startLine);
      }
      return tok;
    }
    const tMatch = TOML_TIME_RE.exec(tok);
    if (tMatch) {
      if (!validateTomlTime(tMatch[1], tMatch[2], tMatch[3])) {
        fail(`Invalid local time '${tok}'.`, startLine);
      }
      return tok;
    }

    fail(`Invalid TOML value '${tok}'.`, startLine);
  }

  function parseValue(depth) {
    if (pos >= len) fail("Expected value.");
    const c = src.charCodeAt(pos);
    if (c === 34) {
      chargeNode(budget, 1);
      return parseBasicString(true);
    }
    if (c === 39) {
      chargeNode(budget, 1);
      return parseLiteralString(true);
    }
    if (c === 91) return parseArray(depth);
    if (c === 123) return parseInlineTable(depth);
    return parseScalarToken();
  }

  while (pos < len) {
    skipWsCommentsAndNewlines();
    if (pos >= len) break;
    hasAnyContent = true;
    const stmtLine = line;
    const c = src.charCodeAt(pos);
    if (c === 91) {
      const isAot = pos + 1 < len && src.charCodeAt(pos + 1) === 91;
      pos += isAot ? 2 : 1;
      skipWs();
      const parts = parseDottedKey();
      skipWs();
      if (isAot) {
        if (!src.startsWith("]]", pos)) fail("Expected ']]' to close array-of-tables header.", stmtLine);
        pos += 2;
      } else {
        if (pos >= len || src.charCodeAt(pos) !== 93) fail("Expected ']' to close table header.", stmtLine);
        pos++;
      }
      expectLineEnd();
      currentTable = resolveHeaderPath(parts, isAot, stmtLine);
    } else {
      const keyParts = parseDottedKey();
      skipWs();
      if (pos >= len || src.charCodeAt(pos) !== 61) {
        fail("Expected '=' after key.", stmtLine);
      }
      pos++;
      skipWs();
      const val = parseValue(1);
      assignKeyValue(currentTable, keyParts, val, 1, false, stmtLine);
      expectLineEnd();
    }
  }

  return hasAnyContent ? root : null;
}

// ============================================================================
// YAML 1.2 CORE SCHEMA PARSER (+ MULTI-DOC + MERGE KEYS + BOUNDED ALIASES)
// ============================================================================

const YAML_DEC_INT_RE = /^[+-]?[0-9]+$/;
const YAML_OCT_INT_RE = /^0o[0-7]+$/;
const YAML_HEX_INT_RE = /^0x[0-9a-fA-F]+$/;
const YAML_POS_INF_RE = /^[+]?\.(?:inf|Inf|INF)$/;
const YAML_NEG_INF_RE = /^-\.(?:inf|Inf|INF)$/;
const YAML_NAN_RE = /^\.(?:nan|NaN|NAN)$/;
const YAML_FLOAT_RE = /^[+-]?(?:\.[0-9]+|[0-9]+(?:\.[0-9]*)?)(?:[eE][+-]?[0-9]+)?$/;

function isYamlSpace(code) {
  return code === 32 || code === 9;
}

function isYamlWsOrEol(src, offset) {
  if (offset >= src.length) return true;
  const c = src.charCodeAt(offset);
  return c === 32 || c === 9 || c === 10;
}

function isYamlFlowIndicator(code) {
  return code === 44 || code === 91 || code === 93 || code === 123 || code === 125;
}

function isYamlAnchorChar(code) {
  return code > 32 && !isYamlFlowIndicator(code);
}

function isYamlTagChar(code) {
  return code > 32 && !isYamlFlowIndicator(code);
}

function keyToString(keyVal) {
  if (typeof keyVal === "string") return keyVal;
  if (keyVal === null || keyVal === undefined) return "null";
  if (isTaggedNum(keyVal)) return keyVal[LOSSLESS_NUM];
  if (typeof keyVal === "object") {
    try { return JSON.stringify(keyVal); } catch { return String(keyVal); }
  }
  return String(keyVal);
}

function keyTypeTag(keyVal) {
  if (keyVal === null || keyVal === undefined) return "null";
  if (typeof keyVal === "boolean") return "bool";
  if (typeof keyVal === "number" || isTaggedNum(keyVal)) return "num";
  if (typeof keyVal === "string") return "str";
  return "obj";
}

function normalizeYamlTag(rawTag) {
  if (!rawTag) return null;
  if (rawTag === "!") return "!";
  if (rawTag.startsWith("!!")) return rawTag;
  const stdPrefix = "!<tag:yaml.org,2002:";
  if (rawTag.startsWith(stdPrefix) && rawTag.endsWith(">")) {
    return "!!" + rawTag.slice(stdPrefix.length, -1);
  }
  return rawTag;
}

function resolveYamlPlainScalar(raw) {
  if (raw === "" || raw === "~" || raw === "null" || raw === "Null" || raw === "NULL") return null;
  if (raw === "true" || raw === "True" || raw === "TRUE") return true;
  if (raw === "false" || raw === "False" || raw === "FALSE") return false;
  if (YAML_DEC_INT_RE.test(raw)) {
    const sign = raw[0] === "-" || raw[0] === "+" ? raw[0] : "";
    const digits = sign ? raw.slice(1) : raw;
    return makeIntValue(sign, digits, 10);
  }
  if (YAML_OCT_INT_RE.test(raw)) return makeIntValue("", raw.slice(2), 8);
  if (YAML_HEX_INT_RE.test(raw)) return makeIntValue("", raw.slice(2), 16);
  if (YAML_POS_INF_RE.test(raw)) return taggedNumber("Infinity");
  if (YAML_NEG_INF_RE.test(raw)) return taggedNumber("-Infinity");
  if (YAML_NAN_RE.test(raw)) return taggedNumber("NaN");
  if ((raw.includes(".") || raw.includes("e") || raw.includes("E")) && YAML_FLOAT_RE.test(raw)) {
    return makeFloatValue(raw);
  }
  return raw;
}

function applyYamlScalarTag(rawText, wasPlain, rawTag, fail, errLine) {
  const tag = normalizeYamlTag(rawTag);
  if (!tag) {
    return wasPlain ? resolveYamlPlainScalar(rawText) : rawText;
  }
  if (tag === "!" || tag === "!!str") {
    return rawText;
  }
  if (tag === "!!null") {
    if (rawText === "" || rawText === "~" || rawText === "null" || rawText === "Null" || rawText === "NULL") {
      return null;
    }
    fail(`Invalid !!null scalar '${rawText}'.`, errLine);
  }
  if (tag === "!!bool") {
    if (rawText === "true" || rawText === "True" || rawText === "TRUE") return true;
    if (rawText === "false" || rawText === "False" || rawText === "FALSE") return false;
    fail(`Invalid !!bool scalar '${rawText}'.`, errLine);
  }
  if (tag === "!!int") {
    if (YAML_DEC_INT_RE.test(rawText)) {
      const sign = rawText[0] === "-" || rawText[0] === "+" ? rawText[0] : "";
      return makeIntValue(sign, sign ? rawText.slice(1) : rawText, 10);
    }
    if (YAML_OCT_INT_RE.test(rawText)) return makeIntValue("", rawText.slice(2), 8);
    if (YAML_HEX_INT_RE.test(rawText)) return makeIntValue("", rawText.slice(2), 16);
    fail(`Invalid !!int scalar '${rawText}'.`, errLine);
  }
  if (tag === "!!float") {
    if (YAML_POS_INF_RE.test(rawText)) return taggedNumber("Infinity");
    if (YAML_NEG_INF_RE.test(rawText)) return taggedNumber("-Infinity");
    if (YAML_NAN_RE.test(rawText)) return taggedNumber("NaN");
    if (YAML_FLOAT_RE.test(rawText)) return makeFloatValue(rawText);
    fail(`Invalid !!float scalar '${rawText}'.`, errLine);
  }
  if (tag === "!!seq" && rawText === "") return [];
  if (tag === "!!map" && rawText === "") return {};
  // Unknown / application-specific local tags (e.g. CloudFormation !Ref, !Sub):
  // preserve string/plain scalar cleanly instead of failing preview.
  return wasPlain ? resolveYamlPlainScalar(rawText) : rawText;
}

function cloneWithBudget(val, budget, depth) {
  checkDepth(depth, "YAML");
  if (val === null || typeof val !== "object") {
    chargeNode(budget, 1);
    return val;
  }
  if (isTaggedNum(val)) {
    chargeNode(budget, 1);
    return taggedNumber(val[LOSSLESS_NUM]);
  }
  chargeNode(budget, 1);
  if (Array.isArray(val)) {
    const out = new Array(val.length);
    for (let i = 0; i < val.length; i++) {
      out[i] = cloneWithBudget(val[i], budget, depth + 1);
    }
    return out;
  }
  const out = {};
  const keys = Object.keys(val);
  for (let i = 0; i < keys.length; i++) {
    const k = keys[i];
    setProp(out, k, cloneWithBudget(getOwn(val, k), budget, depth + 1));
  }
  return out;
}

/**
 * Parse a YAML 1.2 (Core Schema) single- or multi-document stream.
 * Strips an optional leading UTF-8 BOM.
 * Returns `null` when the stream is blank or comments-only (no non-empty documents).
 * Returns `{ data: doc, multi: false }` for 1 document, or `{ data: docs, multi: true }` for >1 documents.
 */
export function parseYaml(text) {
  const rawInput = String(text ?? "").replace(/^\uFEFF/, "");
  const src = rawInput.replace(/\r\n?/g, "\n");
  const len = src.length;
  const endsWithNewline = len > 0 && src.charCodeAt(len - 1) === 10;

  // Precompute line starts for fast O(log N) line & column lookup.
  const lineStarts = [0];
  for (let i = 0; i < len; i++) {
    if (src.charCodeAt(i) === 10) lineStarts.push(i + 1);
  }

  function lineInfoAt(offset) {
    let lo = 0;
    let hi = lineStarts.length - 1;
    while (lo < hi) {
      const mid = (lo + hi + 1) >> 1;
      if (lineStarts[mid] <= offset) lo = mid;
      else hi = mid - 1;
    }
    return { line: lo + 1, lineStart: lineStarts[lo], col: offset - lineStarts[lo] };
  }

  function lineOf(offset) {
    return lineInfoAt(offset).line;
  }

  function colOf(offset) {
    return lineInfoAt(offset).col;
  }

  function fail(msg, offset = pos) {
    throw new Error(`Line ${lineOf(offset)}: ${msg}`);
  }

  let pos = 0;
  const budget = createBudget("YAML");
  let anchors = new Map();
  let activeAnchors = new Set();

  function isDocMarkerAt(offset) {
    if (offset > 0 && src.charCodeAt(offset - 1) !== 10) return null;
    if (src.startsWith("---", offset) && isYamlWsOrEol(src, offset + 3)) return "---";
    if (src.startsWith("...", offset) && isYamlWsOrEol(src, offset + 3)) return "...";
    return null;
  }

  function skipInlineWs() {
    while (pos < len && isYamlSpace(src.charCodeAt(pos))) pos++;
  }

  function skipToEol() {
    while (pos < len && src.charCodeAt(pos) !== 10) pos++;
  }

  function skipLineTailOrFail(contextMsg) {
    skipInlineWs();
    if (pos < len && src.charCodeAt(pos) === 35 && (pos === 0 || src.charCodeAt(pos - 1) === 10 || isYamlSpace(src.charCodeAt(pos - 1)))) {
      skipToEol();
    }
    if (pos < len && src.charCodeAt(pos) !== 10) {
      fail(contextMsg || `Unexpected character '${src[pos]}'.`);
    }
  }

  function isRestOfLineBlankOrComment(offset) {
    let p = offset;
    while (p < len && isYamlSpace(src.charCodeAt(p))) p++;
    if (p >= len || src.charCodeAt(p) === 10) return true;
    return src.charCodeAt(p) === 35 && (p === 0 || src.charCodeAt(p - 1) === 10 || isYamlSpace(src.charCodeAt(p - 1)));
  }

  function advanceToNextLineFrom(offset) {
    let p = offset;
    while (p < len && src.charCodeAt(p) !== 10) p++;
    if (p < len && src.charCodeAt(p) === 10) p++;
    return p;
  }

  // Peek the next non-blank, non-comment line at or after `fromPos`.
  // If `fromPos` is mid-line, skips the remainder of that line first (caller should ensure rest is trivia).
  function peekNextBlockLine(fromPos, startOnCurrentLine = false) {
    let p = startOnCurrentLine ? fromPos : (fromPos > 0 && src.charCodeAt(fromPos - 1) !== 10 ? advanceToNextLineFrom(fromPos) : fromPos);
    while (p < len) {
      const lineStart = p;
      const marker = isDocMarkerAt(p);
      if (marker) {
        return { contentPos: p, lineStart, indent: 0, hasTabIndent: false, eof: false, docMarker: marker };
      }
      let spaces = 0;
      let hasTabIndent = false;
      while (p < len && isYamlSpace(src.charCodeAt(p))) {
        if (src.charCodeAt(p) === 9) hasTabIndent = true;
        else if (!hasTabIndent) spaces++;
        p++;
      }
      if (p >= len) {
        return { contentPos: len, lineStart, indent: 0, hasTabIndent: false, eof: true, docMarker: null };
      }
      const c = src.charCodeAt(p);
      if (c === 10) {
        p++;
        continue;
      }
      if (c === 35) {
        p = advanceToNextLineFrom(p);
        continue;
      }
      return { contentPos: p, lineStart, indent: spaces, hasTabIndent, eof: false, docMarker: null };
    }
    return { contentPos: len, lineStart: len, indent: 0, hasTabIndent: false, eof: true, docMarker: null };
  }

  function readHexCode(digits, startOffset) {
    if (pos + digits > len) fail("Incomplete hex escape in double-quoted string.", startOffset);
    let val = 0;
    for (let i = 0; i < digits; i++) {
      const c = src.charCodeAt(pos + i);
      if (!isHexDigit(c)) fail("Invalid hex digit in double-quoted string escape.", startOffset);
      val = val * 16 + (c <= 57 ? c - 48 : c <= 70 ? c - 55 : c - 87);
    }
    pos += digits;
    return val;
  }

  function parseDoubleQuoted() {
    const startOffset = pos;
    pos++; // '"'
    let out = "";
    let trailingPlainSpaces = 0;
    while (pos < len) {
      const ch = src[pos];
      if (ch === '"') {
        pos++;
        return out;
      }
      if (ch === "\\") {
        trailingPlainSpaces = 0;
        pos++;
        if (pos >= len) fail("Unterminated escape in double-quoted string.", startOffset);
        const esc = src[pos++];
        if (esc === "\n") {
          while (pos < len && isYamlSpace(src.charCodeAt(pos))) pos++;
          continue;
        }
        switch (esc) {
          case "0": out += "\u0000"; break;
          case "a": out += "\u0007"; break;
          case "b": out += "\b"; break;
          case "t":
          case "\t": out += "\t"; break;
          case "n": out += "\n"; break;
          case "v": out += "\v"; break;
          case "f": out += "\f"; break;
          case "r": out += "\r"; break;
          case "e": out += "\u001b"; break;
          case " ": out += " "; break;
          case '"': out += '"'; break;
          case "/": out += "/"; break;
          case "\\": out += "\\"; break;
          case "N": out += "\u0085"; break;
          case "_": out += "\u00a0"; break;
          case "L": out += "\u2028"; break;
          case "P": out += "\u2029"; break;
          case "x": out += String.fromCharCode(readHexCode(2, startOffset)); break;
          case "u": out += String.fromCharCode(readHexCode(4, startOffset)); break;
          case "U": {
            const cp = readHexCode(8, startOffset);
            if (cp > 0x10ffff) fail(`Invalid Unicode code point U+${cp.toString(16).toUpperCase()}.`, startOffset);
            out += String.fromCodePoint(cp);
            break;
          }
          default:
            fail(`Invalid escape sequence '\\${esc}' in double-quoted string.`, pos - 2);
        }
        continue;
      }
      if (ch === "\n") {
        // Trim unescaped trailing spaces/tabs before the line break.
        if (trailingPlainSpaces > 0) {
          out = out.slice(0, out.length - trailingPlainSpaces);
          trailingPlainSpaces = 0;
        }
        let nlCount = 0;
        while (pos < len) {
          if (src.charCodeAt(pos) === 10) {
            nlCount++;
            pos++;
            if (isDocMarkerAt(pos)) fail("Document marker inside unterminated double-quoted string.", startOffset);
          } else if (isYamlSpace(src.charCodeAt(pos))) {
            pos++;
          } else {
            break;
          }
        }
        out += nlCount === 1 ? " " : "\n".repeat(nlCount - 1);
        continue;
      }
      if (ch === " " || ch === "\t") {
        trailingPlainSpaces++;
      } else {
        trailingPlainSpaces = 0;
      }
      out += ch;
      pos++;
    }
    fail("Unterminated double-quoted string.", startOffset);
  }

  function parseSingleQuoted() {
    const startOffset = pos;
    pos++; // "'"
    let out = "";
    let trailingSpaces = 0;
    while (pos < len) {
      const ch = src[pos];
      if (ch === "'") {
        if (pos + 1 < len && src[pos + 1] === "'") {
          out += "'";
          trailingSpaces = 0;
          pos += 2;
          continue;
        }
        pos++;
        return out;
      }
      if (ch === "\n") {
        if (trailingSpaces > 0) {
          out = out.slice(0, out.length - trailingSpaces);
          trailingSpaces = 0;
        }
        let nlCount = 0;
        while (pos < len) {
          if (src.charCodeAt(pos) === 10) {
            nlCount++;
            pos++;
            if (isDocMarkerAt(pos)) fail("Document marker inside unterminated single-quoted string.", startOffset);
          } else if (isYamlSpace(src.charCodeAt(pos))) {
            pos++;
          } else {
            break;
          }
        }
        out += nlCount === 1 ? " " : "\n".repeat(nlCount - 1);
        continue;
      }
      if (ch === " " || ch === "\t") {
        trailingSpaces++;
      } else {
        trailingSpaces = 0;
      }
      out += ch;
      pos++;
    }
    fail("Unterminated single-quoted string.", startOffset);
  }

  function parseProperties(allowAcrossLines, minIndent) {
    let anchor = null;
    let tag = null;
    let sawProperty = false;
    while (pos < len) {
      skipInlineWs();
      if (pos >= len) break;
      const c = src.charCodeAt(pos);
      if (c === 38) {
        // &anchor
        const start = pos;
        pos++;
        const nameStart = pos;
        while (pos < len && isYamlAnchorChar(src.charCodeAt(pos))) pos++;
        if (pos === nameStart) fail("Empty YAML anchor name.", start);
        if (anchor !== null) fail("Duplicate anchor on the same YAML node.", start);
        anchor = src.slice(nameStart, pos);
        sawProperty = true;
      } else if (c === 33) {
        // !tag or !!tag or !<uri>
        const start = pos;
        if (tag !== null) fail("Duplicate tag on the same YAML node.", start);
        if (src.startsWith("!<", pos)) {
          const end = src.indexOf(">", pos + 2);
          if (end < 0 || src.slice(pos + 2, end).includes("\n")) {
            fail("Unterminated verbatim YAML tag.", start);
          }
          tag = src.slice(pos, end + 1);
          pos = end + 1;
        } else {
          pos++;
          while (pos < len && isYamlTagChar(src.charCodeAt(pos))) pos++;
          tag = src.slice(start, pos);
        }
        sawProperty = true;
      } else {
        break;
      }
      if (allowAcrossLines && isRestOfLineBlankOrComment(pos)) {
        const next = peekNextBlockLine(pos, false);
        if (!next.eof && !next.docMarker && next.indent >= minIndent) {
          const nc = src.charCodeAt(next.contentPos);
          if ((nc === 38 && anchor === null) || (nc === 33 && tag === null)) {
            if (next.hasTabIndent) fail("Tabs are not allowed for YAML indentation.", next.lineStart);
            pos = next.contentPos;
            continue;
          }
        }
        break;
      }
    }
    return { anchor, tag, sawProperty };
  }

  function parseAlias(depth) {
    const start = pos;
    pos++; // '*'
    const nameStart = pos;
    while (pos < len && isYamlAnchorChar(src.charCodeAt(pos))) pos++;
    if (pos === nameStart) fail("Empty YAML alias name.", start);
    const name = src.slice(nameStart, pos);
    if (activeAnchors.has(name)) {
      fail(`Circular YAML alias '*${name}'.`, start);
    }
    if (!anchors.has(name)) {
      fail(`Undefined YAML alias '*${name}'.`, start);
    }
    return cloneWithBudget(anchors.get(name), budget, depth);
  }

  function parseBlockScalar(parentIndent) {
    const startOffset = pos;
    const style = src[pos++]; // '|' or '>'
    let chomp = "clip";
    let explicitIndent = 0;

    // Parse optional chomping ('-' / '+') and explicit indentation ('1'..'9') in either order.
    for (let k = 0; k < 2 && pos < len; k++) {
      const ch = src[pos];
      if ((ch === "-" || ch === "+") && chomp === "clip") {
        chomp = ch === "-" ? "strip" : "keep";
        pos++;
      } else if (ch >= "1" && ch <= "9" && explicitIndent === 0) {
        explicitIndent = Number(ch);
        pos++;
      } else if (ch === "0") {
        fail("Block scalar indentation indicator cannot be 0.");
      } else {
        break;
      }
    }
    skipLineTailOrFail("Unexpected content in block scalar header.");
    if (pos < len && src.charCodeAt(pos) === 10) pos++;

    const baseIndent = parentIndent < 0 ? 0 : parentIndent;
    let blockIndent = explicitIndent > 0 ? baseIndent + explicitIndent : -1;

    // Collect raw lines belonging to this block scalar.
    const rawLines = []; // { spaces, text, isEmpty, hadNewline }
    let maxLeadingBlankSpaces = 0;

    while (pos < len) {
      const lineStart = pos;
      if (isDocMarkerAt(lineStart)) break;
      let lineEnd = src.indexOf("\n", lineStart);
      let hadNewline = true;
      if (lineEnd < 0) {
        lineEnd = len;
        hadNewline = false;
      }
      let spaces = 0;
      while (lineStart + spaces < lineEnd && src.charCodeAt(lineStart + spaces) === 32) {
        spaces++;
      }
      const isBlank = lineStart + spaces === lineEnd;

      if (blockIndent < 0) {
        if (isBlank) {
          if (spaces > maxLeadingBlankSpaces) maxLeadingBlankSpaces = spaces;
          rawLines.push({ spaces, text: "", isEmpty: true, hadNewline });
          pos = hadNewline ? lineEnd + 1 : len;
          continue;
        }
        // First non-empty line determines blockIndent.
        if (spaces <= parentIndent) {
          // Block scalar has no content lines (ended before any indented content).
          break;
        }
        if (maxLeadingBlankSpaces > spaces) {
          fail("Leading all-space line in block scalar has more spaces than content indentation.", lineStart);
        }
        blockIndent = spaces;
      } else {
        if (isBlank) {
          if (spaces > blockIndent) {
            // More spaces than blockIndent -> literal spaces content line!
            rawLines.push({ spaces, text: " ".repeat(spaces - blockIndent), isEmpty: false, hadNewline });
          } else {
            rawLines.push({ spaces, text: "", isEmpty: true, hadNewline });
          }
          pos = hadNewline ? lineEnd + 1 : len;
          continue;
        }
        if (spaces < blockIndent) {
          break;
        }
      }

      rawLines.push({
        spaces,
        text: src.slice(lineStart + blockIndent, lineEnd),
        isEmpty: false,
        hadNewline,
      });
      pos = hadNewline ? lineEnd + 1 : len;
    }

    // Separate trailing empty lines (lines with isEmpty === true at the end).
    let lastContentIdx = rawLines.length - 1;
    while (lastContentIdx >= 0 && rawLines[lastContentIdx].isEmpty) {
      lastContentIdx--;
    }

    if (lastContentIdx < 0) {
      // All lines were blank (no content lines at all).
      if (chomp === "keep") {
        let nl = 0;
        for (let i = 0; i < rawLines.length; i++) {
          if (rawLines[i].hadNewline) nl++;
        }
        return "\n".repeat(nl);
      }
      return "";
    }

    const contentLines = rawLines.slice(0, lastContentIdx + 1);
    const trailingEmpty = rawLines.slice(lastContentIdx + 1);
    const lastHadNewline = contentLines[contentLines.length - 1].hadNewline;

    let body = "";
    if (style === "|") {
      body = contentLines.map((l) => (l.isEmpty ? "" : l.text)).join("\n");
    } else {
      // YAML 1.2 Folded scalar ('>')
      const isMoreIndented = (t) => t.length > 0 && (t.charCodeAt(0) === 32 || t.charCodeAt(0) === 9);
      let idx = 0;
      let leadingEmpty = 0;
      while (idx < contentLines.length && contentLines[idx].isEmpty) {
        leadingEmpty++;
        idx++;
      }
      body = "\n".repeat(leadingEmpty);
      let prevText = null;
      let emptyBetween = 0;
      while (idx < contentLines.length) {
        const entry = contentLines[idx++];
        if (entry.isEmpty) {
          emptyBetween++;
          continue;
        }
        if (prevText === null) {
          body += entry.text;
        } else if (isMoreIndented(prevText) || isMoreIndented(entry.text)) {
          body += "\n".repeat(emptyBetween + 1) + entry.text;
        } else if (emptyBetween === 0) {
          body += " " + entry.text;
        } else {
          body += "\n".repeat(emptyBetween) + entry.text;
        }
        prevText = entry.text;
        emptyBetween = 0;
      }
    }

    if (chomp === "strip") return body;
    if (chomp === "clip") return lastHadNewline ? body + "\n" : body;
    // chomp === "keep"
    let suffix = lastHadNewline ? "\n" : "";
    for (let i = 0; i < trailingEmpty.length; i++) {
      if (trailingEmpty[i].hadNewline) suffix += "\n";
      else if (endsWithNewline) suffix += "\n";
    }
    return body + suffix;
  }

  // Peek whether the current position (at start of a block node) begins a block mapping entry.
  function startsBlockMappingAt(offset) {
    if (offset >= len) return false;
    const c0 = src.charCodeAt(offset);
    if (c0 === 63 && isYamlWsOrEol(src, offset + 1)) return true; // '? '
    if (c0 === 45 && isYamlWsOrEol(src, offset + 1)) return false; // '- '
    if (c0 === 124 || c0 === 62) return false; // '|' or '>'
    if (c0 === 58 && isYamlWsOrEol(src, offset + 1)) return true; // ': ' (empty key)

    let p = offset;
    // Skip leading &anchor / !tag on the SAME line.
    while (p < len) {
      while (p < len && isYamlSpace(src.charCodeAt(p))) p++;
      if (p >= len) return false;
      const c = src.charCodeAt(p);
      if (c === 38) {
        p++;
        while (p < len && isYamlAnchorChar(src.charCodeAt(p))) p++;
        if (p >= len || src.charCodeAt(p) === 10) return false;
        continue;
      }
      if (c === 33) {
        if (src.startsWith("!<", p)) {
          const end = src.indexOf(">", p + 2);
          if (end < 0 || src.slice(p + 2, end).includes("\n")) return false;
          p = end + 1;
        } else {
          p++;
          while (p < len && isYamlTagChar(src.charCodeAt(p))) p++;
        }
        if (p >= len || src.charCodeAt(p) === 10) return false;
        continue;
      }
      break;
    }

    if (p >= len || src.charCodeAt(p) === 10 || src.charCodeAt(p) === 35) return false;
    const ch = src.charCodeAt(p);

    if (ch === 34) {
      // Double-quoted key
      p++;
      while (p < len) {
        const sc = src.charCodeAt(p);
        if (sc === 92) {
          if (p + 1 >= len || src.charCodeAt(p + 1) === 10) return false;
          p += 2;
          continue;
        }
        if (sc === 34) {
          p++;
          break;
        }
        if (sc === 10) return false; // multi-line quoted keys require explicit '?'
        p++;
      }
      while (p < len && isYamlSpace(src.charCodeAt(p))) p++;
      return p < len && src.charCodeAt(p) === 58;
    }

    if (ch === 39) {
      // Single-quoted key
      p++;
      while (p < len) {
        const sc = src.charCodeAt(p);
        if (sc === 39) {
          if (p + 1 < len && src.charCodeAt(p + 1) === 39) {
            p += 2;
            continue;
          }
          p++;
          break;
        }
        if (sc === 10) return false;
        p++;
      }
      while (p < len && isYamlSpace(src.charCodeAt(p))) p++;
      return p < len && src.charCodeAt(p) === 58;
    }

    if (ch === 42) {
      // Alias key *name:
      p++;
      while (p < len && isYamlAnchorChar(src.charCodeAt(p))) p++;
      while (p < len && isYamlSpace(src.charCodeAt(p))) p++;
      return p < len && src.charCodeAt(p) === 58 && isYamlWsOrEol(src, p + 1);
    }

    if (ch === 123 || ch === 91) {
      // Single-line flow collection as implicit key: [a, b]: val or {a: 1}: val
      let depth = 0;
      let quote = 0;
      while (p < len) {
        const sc = src.charCodeAt(p);
        if (sc === 10) return false;
        if (quote === 34) {
          if (sc === 92) { p += 2; continue; }
          if (sc === 34) quote = 0;
        } else if (quote === 39) {
          if (sc === 39) {
            if (p + 1 < len && src.charCodeAt(p + 1) === 39) { p += 2; continue; }
            quote = 0;
          }
        } else if (sc === 34 || sc === 39) {
          quote = sc;
        } else if (sc === 123 || sc === 91) {
          depth++;
        } else if (sc === 125 || sc === 93) {
          depth--;
          if (depth === 0) {
            p++;
            break;
          }
        }
        p++;
      }
      if (depth !== 0) return false;
      while (p < len && isYamlSpace(src.charCodeAt(p))) p++;
      return p < len && src.charCodeAt(p) === 58;
    }

    if (ch === 44 || ch === 93 || ch === 125 || ch === 64 || ch === 96 || ch === 37) {
      return false;
    }

    // Plain key on single line: look for ':' followed by space/tab/EOL/EOF before comment.
    while (p < len) {
      const sc = src.charCodeAt(p);
      if (sc === 10) return false;
      if (sc === 35 && p > offset && isYamlSpace(src.charCodeAt(p - 1))) return false;
      if (sc === 58 && isYamlWsOrEol(src, p + 1)) return true;
      p++;
    }
    return false;
  }

  let activeFlowMinIndent = 0;

  function skipFlowTrivia() {
    while (pos < len) {
      const c = src.charCodeAt(pos);
      if (c === 32 || c === 9) {
        pos++;
      } else if (c === 10) {
        pos++;
        if (isDocMarkerAt(pos)) fail("Unexpected document marker inside flow collection.");
        if (activeFlowMinIndent > 0) {
          let p = pos;
          let ind = 0;
          while (p < len && src.charCodeAt(p) === 32) {
            p++;
            ind++;
          }
          if (p < len) {
            const nc = src.charCodeAt(p);
            if (nc !== 10 && nc !== 35 && nc !== 9 && ind < activeFlowMinIndent) {
              fail("Flow collection line cannot outdent past its enclosing block indentation.", p);
            }
          }
        }
      } else if (c === 35) {
        skipToEol();
      } else {
        break;
      }
    }
  }

  function isFlowColonAt(offset) {
    if (offset >= len || src.charCodeAt(offset) !== 58) return false;
    if (offset + 1 >= len) return true;
    const next = src.charCodeAt(offset + 1);
    return next === 32 || next === 9 || next === 10 || isYamlFlowIndicator(next);
  }

  function parsePlainScalarInFlow() {
    const startOffset = pos;
    const first = src.charCodeAt(pos);
    if (first === 64 || first === 96 || first === 37) {
      fail(`Reserved indicator '${src[pos]}' cannot start a plain scalar.`);
    }
    if (first === 45 || first === 63 || first === 58) {
      const next = pos + 1 < len ? src.charCodeAt(pos + 1) : -1;
      if (next === -1 || next === 32 || next === 9 || next === 10 || isYamlFlowIndicator(next)) {
        fail(`Indicator '${src[pos]}' cannot start a plain scalar in flow context.`, startOffset);
      }
    }
    const lines = [];
    let curLine = "";
    while (pos < len) {
      const c = src.charCodeAt(pos);
      if (isYamlFlowIndicator(c)) break;
      if (c === 58 && isFlowColonAt(pos)) break;
      if (c === 35 && pos > startOffset && isYamlSpace(src.charCodeAt(pos - 1))) break;
      if (c === 10) {
        lines.push(curLine.replace(/[ \t]+$/, ""));
        curLine = "";
        pos++;
        let extraNl = 0;
        let lineIndent = 0;
        while (pos < len) {
          if (isDocMarkerAt(pos)) fail("Unexpected document marker inside flow scalar.");
          let p = pos;
          let ind = 0;
          while (p < len && src.charCodeAt(p) === 32) {
            p++;
            ind++;
          }
          while (p < len && isYamlSpace(src.charCodeAt(p))) p++;
          if (p < len && src.charCodeAt(p) === 10) {
            extraNl++;
            pos = p + 1;
            continue;
          }
          lineIndent = ind;
          pos = p;
          break;
        }
        // Check if next char terminates the scalar.
        if (pos >= len) break;
        const nc = src.charCodeAt(pos);
        if (activeFlowMinIndent > 0 && nc !== 35 && lineIndent < activeFlowMinIndent) {
          fail("Flow scalar continuation cannot outdent past its enclosing block indentation.", pos);
        }
        if (isYamlFlowIndicator(nc) || nc === 35 || (nc === 58 && isFlowColonAt(pos))) {
          break;
        }
        for (let k = 0; k < extraNl; k++) lines.push("");
        continue;
      }
      curLine += src[pos++];
    }
    const trimmedLast = curLine.replace(/[ \t]+$/, "");
    if (trimmedLast.length > 0 || lines.length === 0) lines.push(trimmedLast);
    // Fold lines: single break -> space, k blank lines -> k newlines.
    let out = lines[0];
    let emptyRun = 0;
    for (let i = 1; i < lines.length; i++) {
      if (lines[i] === "") {
        emptyRun++;
      } else {
        out += emptyRun === 0 ? " " + lines[i] : "\n".repeat(emptyRun) + lines[i];
        emptyRun = 0;
      }
    }
    return out;
  }

  function parsePlainScalarInBlock(parentIndent) {
    const startOffset = pos;
    const first = src.charCodeAt(pos);
    if (first === 64 || first === 96 || first === 37) {
      fail(`Reserved indicator '${src[pos]}' cannot start a plain scalar.`);
    }
    const lines = [];
    // Read current line segment.
    let seg = "";
    while (pos < len) {
      const c = src.charCodeAt(pos);
      if (c === 10) break;
      if (c === 35 && pos > startOffset && isYamlSpace(src.charCodeAt(pos - 1))) break;
      if (c === 58 && isYamlWsOrEol(src, pos + 1)) {
        fail("Mapping value ':' is not allowed inside an unquoted plain scalar.");
      }
      seg += src[pos++];
    }
    lines.push(seg.replace(/[ \t]+$/, ""));
    skipLineTailOrFail();

    // Check continuation lines indented strictly deeper than parentIndent.
    while (pos < len && src.charCodeAt(pos) === 10) {
      const saved = pos;
      let scan = pos + 1;
      let blankLines = 0;
      let nextContent = -1;
      let nextIndent = 0;
      let hasTabIndent = false;

      while (scan < len) {
        if (isDocMarkerAt(scan)) {
          nextContent = -1;
          break;
        }
        const ls = scan;
        let sp = 0;
        let tab = false;
        while (scan < len && isYamlSpace(src.charCodeAt(scan))) {
          if (src.charCodeAt(scan) === 9) tab = true;
          else if (!tab) sp++;
          scan++;
        }
        if (scan >= len) break;
        const nc = src.charCodeAt(scan);
        if (nc === 10) {
          blankLines++;
          scan++;
          continue;
        }
        if (nc === 35) {
          // Comment line terminates a plain multi-line scalar in YAML 1.2!
          nextContent = -1;
          break;
        }
        nextContent = scan;
        nextIndent = sp;
        hasTabIndent = tab;
        void ls;
        break;
      }

      if (nextContent < 0 || nextIndent <= parentIndent) {
        pos = saved;
        break;
      }
      if (hasTabIndent) fail("Tabs are not allowed for YAML indentation.", nextContent);

      pos = nextContent;
      for (let k = 0; k < blankLines; k++) lines.push("");
      let cont = "";
      while (pos < len) {
        const c = src.charCodeAt(pos);
        if (c === 10) break;
        if (c === 35 && isYamlSpace(src.charCodeAt(pos - 1))) break;
        if (c === 58 && isYamlWsOrEol(src, pos + 1)) {
          fail("Mapping value ':' is not allowed inside a plain scalar continuation line.");
        }
        cont += src[pos++];
      }
      lines.push(cont.replace(/[ \t]+$/, ""));
      skipLineTailOrFail();
    }

    let out = lines[0];
    let emptyRun = 0;
    for (let i = 1; i < lines.length; i++) {
      if (lines[i] === "") {
        emptyRun++;
      } else {
        out += emptyRun === 0 ? " " + lines[i] : "\n".repeat(emptyRun) + lines[i];
        emptyRun = 0;
      }
    }
    return out;
  }

  function applyMergeValue(targetMap, explicitKeys, mergeVal, errOffset) {
    const mergeOne = (srcMap) => {
      if (!srcMap || typeof srcMap !== "object" || Array.isArray(srcMap) || isTaggedNum(srcMap)) {
        fail("Merge key '<<' expects a mapping or sequence of mappings.", errOffset);
      }
      const keys = Object.keys(srcMap);
      for (let i = 0; i < keys.length; i++) {
        const k = keys[i];
        if (!explicitKeys.has(k) && !hasOwn(targetMap, k)) {
          setProp(targetMap, k, getOwn(srcMap, k));
        }
      }
    };

    if (Array.isArray(mergeVal)) {
      for (let i = 0; i < mergeVal.length; i++) {
        mergeOne(mergeVal[i]);
      }
    } else {
      mergeOne(mergeVal);
    }
  }

  function parseFlowNode(depth, captureMeta = null) {
    checkDepth(depth, "YAML");
    skipFlowTrivia();
    const startOffset = pos;
    let anchor = null;
    let tag = null;

    // Parse flow node properties (&anchor / !tag in either order).
    while (pos < len) {
      const c = src.charCodeAt(pos);
      if (c === 38) {
        const aStart = pos++;
        const ns = pos;
        while (pos < len && isYamlAnchorChar(src.charCodeAt(pos))) pos++;
        if (pos === ns) fail("Empty YAML anchor name.", aStart);
        if (anchor !== null) fail("Duplicate anchor on YAML node.", aStart);
        anchor = src.slice(ns, pos);
        skipFlowTrivia();
      } else if (c === 33) {
        const tStart = pos;
        if (tag !== null) fail("Duplicate tag on YAML node.", tStart);
        if (src.startsWith("!<", pos)) {
          const end = src.indexOf(">", pos + 2);
          if (end < 0 || src.slice(pos + 2, end).includes("\n")) fail("Unterminated verbatim YAML tag.", tStart);
          tag = src.slice(pos, end + 1);
          pos = end + 1;
        } else {
          pos++;
          while (pos < len && isYamlTagChar(src.charCodeAt(pos))) pos++;
          tag = src.slice(tStart, pos);
        }
        skipFlowTrivia();
      } else {
        break;
      }
    }

    if (captureMeta) {
      captureMeta.wasPlain = false;
      captureMeta.wasQuoted = false;
      captureMeta.rawTag = tag;
      captureMeta.rawPlain = "";
    }

    const bindAnchor = (val) => {
      if (anchor !== null) anchors.set(anchor, val);
      return val;
    };

    if (anchor !== null) activeAnchors.add(anchor);
    try {
      if (pos >= len) {
        chargeNode(budget, 1);
        return bindAnchor(applyYamlScalarTag("", true, tag, fail, startOffset));
      }
      const c = src.charCodeAt(pos);
      if (c === 91) {
        const arr = parseFlowSequence(depth + 1);
        const norm = normalizeYamlTag(tag);
        if (norm && norm !== "!!seq" && norm !== "!" && norm.startsWith("!!")) {
          fail(`Tag '${norm}' cannot be applied to a sequence.`, startOffset);
        }
        return bindAnchor(arr);
      }
      if (c === 123) {
        const obj = parseFlowMapping(depth + 1);
        const norm = normalizeYamlTag(tag);
        if (norm && norm !== "!!map" && norm !== "!" && norm.startsWith("!!")) {
          fail(`Tag '${norm}' cannot be applied to a mapping.`, startOffset);
        }
        return bindAnchor(obj);
      }
      if (c === 42) {
        if (anchor !== null || tag !== null) fail("Aliases cannot have anchors or tags.", startOffset);
        return parseAlias(depth);
      }
      if (c === 34) {
        chargeNode(budget, 1);
        const raw = parseDoubleQuoted();
        if (captureMeta) captureMeta.wasQuoted = true;
        return bindAnchor(applyYamlScalarTag(raw, false, tag, fail, startOffset));
      }
      if (c === 39) {
        chargeNode(budget, 1);
        const raw = parseSingleQuoted();
        if (captureMeta) captureMeta.wasQuoted = true;
        return bindAnchor(applyYamlScalarTag(raw, false, tag, fail, startOffset));
      }
      if (c === 44 || c === 93 || c === 125 || (c === 58 && isFlowColonAt(pos))) {
        chargeNode(budget, 1);
        return bindAnchor(applyYamlScalarTag("", true, tag, fail, startOffset));
      }
      chargeNode(budget, 1);
      const raw = parsePlainScalarInFlow();
      if (captureMeta) {
        captureMeta.wasPlain = true;
        captureMeta.rawPlain = raw;
      }
      return bindAnchor(applyYamlScalarTag(raw, true, tag, fail, startOffset));
    } finally {
      if (anchor !== null) activeAnchors.delete(anchor);
    }
  }

  function parseFlowSequence(depth) {
    checkDepth(depth, "YAML");
    chargeNode(budget, 1);
    const startOffset = pos;
    pos++; // '['
    const arr = [];
    skipFlowTrivia();
    if (pos < len && src.charCodeAt(pos) === 93) {
      pos++;
      return arr;
    }
    while (pos < len) {
      skipFlowTrivia();
      if (pos >= len) break;
      const c = src.charCodeAt(pos);
      if (c === 93) {
        pos++;
        return arr;
      }
      if (c === 44) fail("Unexpected ',' in flow sequence.");

      // Explicit single-pair mapping inside flow sequence: [ ? k : v ]
      if (c === 63 && isYamlWsOrEol(src, pos + 1)) {
        pos++;
        const kVal = parseFlowNode(depth + 1);
        skipFlowTrivia();
        let vVal = null;
        if (pos < len && src.charCodeAt(pos) === 58) {
          pos++;
          skipFlowTrivia();
          if (pos < len && src.charCodeAt(pos) !== 44 && src.charCodeAt(pos) !== 93) {
            vVal = parseFlowNode(depth + 1);
          } else {
            chargeNode(budget, 1);
          }
        } else {
          chargeNode(budget, 1);
        }
        chargeNode(budget, 1);
        const pairObj = {};
        setProp(pairObj, keyToString(kVal), vVal);
        arr.push(pairObj);
      } else {
        const itemStartOffset = pos;
        const metaInfo = {};
        const item = parseFlowNode(depth + 1, metaInfo);
        skipFlowTrivia();
        // Implicit single-pair mapping inside flow sequence: [ a: 1, b: 2 ].
        // Per YAML 1.2, implicit keys in flow collections cannot span multiple lines.
        const nlPos = src.indexOf("\n", itemStartOffset);
        const spannedNewline = nlPos !== -1 && nlPos < pos;
        const isColon = !spannedNewline && pos < len && src.charCodeAt(pos) === 58 && (metaInfo.wasQuoted || isFlowColonAt(pos) || !metaInfo.wasPlain);
        if (isColon) {
          pos++;
          skipFlowTrivia();
          let val = null;
          if (pos < len && src.charCodeAt(pos) !== 44 && src.charCodeAt(pos) !== 93) {
            val = parseFlowNode(depth + 1);
          } else {
            chargeNode(budget, 1);
          }
          chargeNode(budget, 1);
          const pairObj = {};
          setProp(pairObj, keyToString(item), val);
          arr.push(pairObj);
        } else {
          arr.push(item);
        }
      }

      skipFlowTrivia();
      if (pos >= len) break;
      const next = src.charCodeAt(pos);
      if (next === 44) {
        pos++;
        skipFlowTrivia();
        if (pos < len && src.charCodeAt(pos) === 93) {
          pos++;
          return arr;
        }
        continue;
      }
      if (next === 93) {
        pos++;
        return arr;
      }
      fail(`Expected ',' or ']' in flow sequence, found '${src[pos]}'.`);
    }
    fail("Unterminated flow sequence.", startOffset);
  }

  function parseFlowMapping(depth) {
    checkDepth(depth, "YAML");
    chargeNode(budget, 1);
    const startOffset = pos;
    pos++; // '{'
    const map = {};
    const explicitKeys = new Set();
    const explicitKeyTypes = new Map();
    skipFlowTrivia();
    if (pos < len && src.charCodeAt(pos) === 125) {
      pos++;
      return map;
    }
    while (pos < len) {
      skipFlowTrivia();
      if (pos >= len) break;
      const c = src.charCodeAt(pos);
      if (c === 125) {
        pos++;
        return map;
      }
      if (c === 44) fail("Unexpected ',' in flow mapping.");

      const entryOffset = pos;
      const isExplicitKey = c === 63 && isYamlWsOrEol(src, pos + 1);
      if (isExplicitKey) {
        pos++;
        skipFlowTrivia();
      }

      const keyMeta = {};
      const keyVal = parseFlowNode(depth + 1, keyMeta);
      const isMergeKey = keyMeta.wasPlain && !keyMeta.rawTag && keyMeta.rawPlain === "<<";
      skipFlowTrivia();

      let val = null;
      if (pos < len && src.charCodeAt(pos) === 58) {
        if (!isExplicitKey) {
          const nlPos = src.indexOf("\n", entryOffset);
          if (nlPos !== -1 && nlPos < pos) {
            fail("Implicit key in flow mapping cannot span multiple lines.", entryOffset);
          }
        }
        pos++;
        skipFlowTrivia();
        if (pos < len && src.charCodeAt(pos) !== 44 && src.charCodeAt(pos) !== 125) {
          val = parseFlowNode(depth + 1);
        } else {
          chargeNode(budget, 1);
        }
      } else {
        chargeNode(budget, 1);
      }

      if (isMergeKey) {
        applyMergeValue(map, explicitKeys, val, entryOffset);
      } else {
        const kStr = keyToString(keyVal);
        const kType = keyTypeTag(keyVal);
        if (explicitKeys.has(kStr)) {
          if (explicitKeyTypes.get(kStr) === kType) {
            fail(`Duplicate YAML mapping key '${kStr}'.`, entryOffset);
          }
          fail(`Colliding YAML mapping key '${kStr}' with different scalar types.`, entryOffset);
        }
        explicitKeys.add(kStr);
        explicitKeyTypes.set(kStr, kType);
        setProp(map, kStr, val);
      }

      skipFlowTrivia();
      if (pos >= len) break;
      const next = src.charCodeAt(pos);
      if (next === 44) {
        pos++;
        skipFlowTrivia();
        if (pos < len && src.charCodeAt(pos) === 125) {
          pos++;
          return map;
        }
        continue;
      }
      if (next === 125) {
        pos++;
        return map;
      }
      fail(`Expected ',' or '}' in flow mapping, found '${src[pos]}'.`);
    }
    fail("Unterminated flow mapping.", startOffset);
  }

  function parseImplicitMappingKey(depth) {
    const startOffset = pos;
    const props = parseProperties(false, 0);
    skipInlineWs();
    if (pos >= len) fail("Unexpected end of input while parsing mapping key.", startOffset);

    let keyVal;
    let wasPlain = false;
    let rawPlain = "";

    if (props.anchor !== null) activeAnchors.add(props.anchor);
    try {
      const c = src.charCodeAt(pos);
      if (c === 58 && isYamlWsOrEol(src, pos + 1)) {
        // Empty key (e.g., ": value")
        wasPlain = true;
        keyVal = applyYamlScalarTag("", true, props.tag, fail, startOffset);
      } else if (c === 34) {
        const raw = parseDoubleQuoted();
        keyVal = applyYamlScalarTag(raw, false, props.tag, fail, startOffset);
      } else if (c === 39) {
        const raw = parseSingleQuoted();
        keyVal = applyYamlScalarTag(raw, false, props.tag, fail, startOffset);
      } else if (c === 42) {
        if (props.anchor !== null || props.tag !== null) fail("Aliases cannot have anchors or tags.", startOffset);
        keyVal = parseAlias(depth);
      } else if (c === 91) {
        keyVal = parseFlowSequence(depth + 1);
      } else if (c === 123) {
        keyVal = parseFlowMapping(depth + 1);
      } else {
        const kStart = pos;
        while (pos < len) {
          const sc = src.charCodeAt(pos);
          if (sc === 10) fail("Expected ':' after mapping key.", startOffset);
          if (sc === 35 && pos > kStart && isYamlSpace(src.charCodeAt(pos - 1))) {
            fail("Expected ':' before comment in mapping key.", startOffset);
          }
          if (sc === 58 && isYamlWsOrEol(src, pos + 1)) break;
          pos++;
        }
        rawPlain = src.slice(kStart, pos).replace(/[ \t]+$/, "");
        wasPlain = true;
        keyVal = applyYamlScalarTag(rawPlain, true, props.tag, fail, startOffset);
      }
      if (props.anchor !== null) anchors.set(props.anchor, keyVal);
    } finally {
      if (props.anchor !== null) activeAnchors.delete(props.anchor);
    }

    skipInlineWs();
    if (pos >= len || src.charCodeAt(pos) !== 58) {
      fail("Expected ':' after mapping key.", startOffset);
    }
    pos++; // ':'
    return {
      keyVal,
      isMergeKey: wasPlain && !props.tag && rawPlain === "<<",
    };
  }

  function parseBlockMapping(mapIndent, depth) {
    checkDepth(depth, "YAML");
    chargeNode(budget, 1);
    const map = {};
    const explicitKeys = new Set();
    const explicitKeyTypes = new Map();

    while (pos < len) {
      const entryOffset = pos;
      let keyVal;
      let isMergeKey = false;
      let val;

      if (src.charCodeAt(pos) === 63 && isYamlWsOrEol(src, pos + 1)) {
        // Explicit key: '?' ... optional ': ...'
        pos++;
        skipInlineWs();
        if (isRestOfLineBlankOrComment(pos)) {
          const next = peekNextBlockLine(pos, false);
          if (!next.eof && !next.docMarker && next.indent > mapIndent) {
            if (next.hasTabIndent) fail("Tabs are not allowed for YAML indentation.", next.lineStart);
            pos = next.contentPos;
            keyVal = parseBlockNode({
              parentIndent: mapIndent,
              minIndent: mapIndent + 1,
              seqMinIndent: mapIndent + 1,
              depth: depth + 1,
              allowBlockMappingHere: true,
            });
          } else {
            keyVal = null;
          }
        } else {
          keyVal = parseBlockNode({
            parentIndent: mapIndent,
            minIndent: mapIndent + 1,
            seqMinIndent: mapIndent + 1,
            depth: depth + 1,
            allowBlockMappingHere: true,
          });
        }

        const nextAfterKey = peekNextBlockLine(pos, false);
        if (
          !nextAfterKey.eof &&
          !nextAfterKey.docMarker &&
          nextAfterKey.indent === mapIndent &&
          src.charCodeAt(nextAfterKey.contentPos) === 58 &&
          isYamlWsOrEol(src, nextAfterKey.contentPos + 1)
        ) {
          if (nextAfterKey.hasTabIndent) fail("Tabs are not allowed for YAML indentation.", nextAfterKey.lineStart);
          pos = nextAfterKey.contentPos + 1;
          skipInlineWs();
          if (isRestOfLineBlankOrComment(pos)) {
            const nextVal = peekNextBlockLine(pos, false);
            if (!nextVal.eof && !nextVal.docMarker && (nextVal.indent > mapIndent || (nextVal.indent === mapIndent && src.charCodeAt(nextVal.contentPos) === 45 && isYamlWsOrEol(src, nextVal.contentPos + 1)))) {
              if (nextVal.hasTabIndent) fail("Tabs are not allowed for YAML indentation.", nextVal.lineStart);
              pos = nextVal.contentPos;
              val = parseBlockNode({
                parentIndent: mapIndent,
                minIndent: mapIndent + 1,
                seqMinIndent: mapIndent,
                depth: depth + 1,
                allowBlockMappingHere: true,
              });
            } else {
              chargeNode(budget, 1);
              val = null;
            }
          } else {
            val = parseBlockNode({
              parentIndent: mapIndent,
              minIndent: mapIndent + 1,
              seqMinIndent: mapIndent,
              depth: depth + 1,
              allowBlockMappingHere: true,
            });
          }
        } else {
          chargeNode(budget, 1);
          val = null;
        }
      } else {
        const parsedKey = parseImplicitMappingKey(depth + 1);
        keyVal = parsedKey.keyVal;
        isMergeKey = parsedKey.isMergeKey;

        skipInlineWs();
        if (isRestOfLineBlankOrComment(pos)) {
          const next = peekNextBlockLine(pos, false);
          if (
            !next.eof &&
            !next.docMarker &&
            (next.indent > mapIndent ||
              (next.indent === mapIndent &&
                src.charCodeAt(next.contentPos) === 45 &&
                isYamlWsOrEol(src, next.contentPos + 1)))
          ) {
            if (next.hasTabIndent) fail("Tabs are not allowed for YAML indentation.", next.lineStart);
            pos = next.contentPos;
            val = parseBlockNode({
              parentIndent: mapIndent,
              minIndent: mapIndent + 1,
              seqMinIndent: mapIndent,
              depth: depth + 1,
              allowBlockMappingHere: true,
            });
          } else {
            chargeNode(budget, 1);
            val = null;
          }
        } else {
          val = parseBlockNode({
            parentIndent: mapIndent,
            minIndent: mapIndent + 1,
            seqMinIndent: mapIndent,
            depth: depth + 1,
            allowBlockMappingHere: false,
          });
        }
      }

      if (isMergeKey) {
        applyMergeValue(map, explicitKeys, val, entryOffset);
      } else {
        const kStr = keyToString(keyVal);
        const kType = keyTypeTag(keyVal);
        if (explicitKeys.has(kStr)) {
          if (explicitKeyTypes.get(kStr) === kType) {
            fail(`Duplicate YAML mapping key '${kStr}'.`, entryOffset);
          }
          fail(`Colliding YAML mapping key '${kStr}' with different scalar types.`, entryOffset);
        }
        explicitKeys.add(kStr);
        explicitKeyTypes.set(kStr, kType);
        setProp(map, kStr, val);
      }

      const next = peekNextBlockLine(pos, false);
      if (next.eof || next.docMarker) break;
      if (next.indent < mapIndent) break;
      if (next.hasTabIndent) fail("Tabs are not allowed for YAML indentation.", next.lineStart);
      if (next.indent > mapIndent) {
        fail("Unexpected indentation in YAML mapping.", next.contentPos);
      }
      if (!startsBlockMappingAt(next.contentPos)) {
        fail("Expected mapping key at matching indentation.", next.contentPos);
      }
      pos = next.contentPos;
    }

    return map;
  }

  function parseBlockSequence(seqIndent, depth) {
    checkDepth(depth, "YAML");
    chargeNode(budget, 1);
    const arr = [];

    while (pos < len) {
      pos++; // '-'
      skipInlineWs();
      let item;
      if (isRestOfLineBlankOrComment(pos)) {
        const next = peekNextBlockLine(pos, false);
        if (!next.eof && !next.docMarker && next.indent > seqIndent) {
          if (next.hasTabIndent) fail("Tabs are not allowed for YAML indentation.", next.lineStart);
          pos = next.contentPos;
          item = parseBlockNode({
            parentIndent: seqIndent,
            minIndent: seqIndent + 1,
            seqMinIndent: seqIndent + 1,
            depth: depth + 1,
            allowBlockMappingHere: true,
          });
        } else {
          chargeNode(budget, 1);
          item = null;
        }
      } else {
        item = parseBlockNode({
          parentIndent: seqIndent,
          minIndent: seqIndent + 1,
          seqMinIndent: seqIndent + 1,
          depth: depth + 1,
          allowBlockMappingHere: true,
        });
      }
      arr.push(item);

      const next = peekNextBlockLine(pos, false);
      if (next.eof || next.docMarker) break;
      if (next.indent < seqIndent) break;
      if (next.hasTabIndent) fail("Tabs are not allowed for YAML indentation.", next.lineStart);
      if (next.indent > seqIndent) {
        fail("Unexpected indentation in YAML sequence.", next.contentPos);
      }
      if (src.charCodeAt(next.contentPos) === 45 && isYamlWsOrEol(src, next.contentPos + 1)) {
        pos = next.contentPos;
        continue;
      }
      // Same indent, not a '-' -> ends this sequence (e.g., parent mapping key at same indent).
      break;
    }

    return arr;
  }

  function parseBlockNode(ctx) {
    const { parentIndent, minIndent, seqMinIndent, depth, allowBlockMappingHere } = ctx;
    checkDepth(depth, "YAML");
    const startOffset = pos;

    if (allowBlockMappingHere && startsBlockMappingAt(pos)) {
      return parseBlockMapping(colOf(pos), depth);
    }

    if (src.charCodeAt(pos) === 45 && isYamlWsOrEol(src, pos + 1)) {
      return parseBlockSequence(colOf(pos), depth);
    }

    const props = parseProperties(true, minIndent);
    skipInlineWs();

    const bind = (val) => {
      if (props.anchor !== null) anchors.set(props.anchor, val);
      return val;
    };

    if (props.anchor !== null) activeAnchors.add(props.anchor);
    try {
      // If only properties were on this line, look for an indented block node on the following line.
      if (props.sawProperty && isRestOfLineBlankOrComment(pos)) {
        const next = peekNextBlockLine(pos, false);
        const allowIndent =
          !next.eof &&
          !next.docMarker &&
          (next.indent >= minIndent ||
            (next.indent >= seqMinIndent &&
              src.charCodeAt(next.contentPos) === 45 &&
              isYamlWsOrEol(src, next.contentPos + 1)));
        if (!allowIndent) {
          chargeNode(budget, 1);
          return bind(applyYamlScalarTag("", true, props.tag, fail, startOffset));
        }
        if (next.hasTabIndent) fail("Tabs are not allowed for YAML indentation.", next.lineStart);
        pos = next.contentPos;
        if (startsBlockMappingAt(pos)) {
          const obj = parseBlockMapping(next.indent, depth);
          const norm = normalizeYamlTag(props.tag);
          if (norm && norm !== "!!map" && norm !== "!" && norm.startsWith("!!")) {
            fail(`Tag '${norm}' cannot be applied to a mapping.`, startOffset);
          }
          return bind(obj);
        }
        if (src.charCodeAt(pos) === 45 && isYamlWsOrEol(src, pos + 1)) {
          const arr = parseBlockSequence(next.indent, depth);
          const norm = normalizeYamlTag(props.tag);
          if (norm && norm !== "!!seq" && norm !== "!" && norm.startsWith("!!")) {
            fail(`Tag '${norm}' cannot be applied to a sequence.`, startOffset);
          }
          return bind(arr);
        }
        // Otherwise fall through to parse scalar / block scalar / flow collection with props.tag & props.anchor.
      }

      if (pos >= len) {
        chargeNode(budget, 1);
        return bind(applyYamlScalarTag("", true, props.tag, fail, startOffset));
      }

      const c = src.charCodeAt(pos);
      if (c === 124 || c === 62) {
        chargeNode(budget, 1);
        const raw = parseBlockScalar(parentIndent);
        return bind(applyYamlScalarTag(raw, false, props.tag, fail, startOffset));
      }
      if (c === 91) {
        const prevMinIndent = activeFlowMinIndent;
        activeFlowMinIndent = Math.max(prevMinIndent, parentIndent > 0 ? parentIndent : 0);
        let arr;
        try {
          arr = parseFlowSequence(depth + 1);
        } finally {
          activeFlowMinIndent = prevMinIndent;
        }
        skipLineTailOrFail("Unexpected content after flow sequence.");
        const norm = normalizeYamlTag(props.tag);
        if (norm && norm !== "!!seq" && norm !== "!" && norm.startsWith("!!")) {
          fail(`Tag '${norm}' cannot be applied to a sequence.`, startOffset);
        }
        return bind(arr);
      }
      if (c === 123) {
        const prevMinIndent = activeFlowMinIndent;
        activeFlowMinIndent = Math.max(prevMinIndent, parentIndent > 0 ? parentIndent : 0);
        let obj;
        try {
          obj = parseFlowMapping(depth + 1);
        } finally {
          activeFlowMinIndent = prevMinIndent;
        }
        skipLineTailOrFail("Unexpected content after flow mapping.");
        const norm = normalizeYamlTag(props.tag);
        if (norm && norm !== "!!map" && norm !== "!" && norm.startsWith("!!")) {
          fail(`Tag '${norm}' cannot be applied to a mapping.`, startOffset);
        }
        return bind(obj);
      }
      if (c === 42) {
        if (props.anchor !== null || props.tag !== null) {
          fail("Aliases cannot have anchors or tags.", startOffset);
        }
        const aliased = parseAlias(depth);
        skipLineTailOrFail("Unexpected content after YAML alias.");
        return aliased;
      }
      if (c === 34) {
        chargeNode(budget, 1);
        const raw = parseDoubleQuoted();
        skipLineTailOrFail("Unexpected content after double-quoted scalar.");
        return bind(applyYamlScalarTag(raw, false, props.tag, fail, startOffset));
      }
      if (c === 39) {
        chargeNode(budget, 1);
        const raw = parseSingleQuoted();
        skipLineTailOrFail("Unexpected content after single-quoted scalar.");
        return bind(applyYamlScalarTag(raw, false, props.tag, fail, startOffset));
      }

      chargeNode(budget, 1);
      const raw = parsePlainScalarInBlock(parentIndent);
      return bind(applyYamlScalarTag(raw, true, props.tag, fail, startOffset));
    } finally {
      if (props.anchor !== null) activeAnchors.delete(props.anchor);
    }
  }

  // Parse stream of documents.
  const docs = [];

  function skipDirectivesAndTrivia() {
    while (pos < len) {
      const next = peekNextBlockLine(pos, true);
      if (next.eof) {
        pos = len;
        return next;
      }
      if (next.docMarker) {
        pos = next.contentPos;
        return next;
      }
      if (next.indent === 0 && src.charCodeAt(next.contentPos) === 37) {
        // %YAML or %TAG directive line
        const directiveLine = src.slice(next.contentPos, advanceToNextLineFrom(next.contentPos)).trim();
        if (!/^%(?:YAML\s+\d+\.\d+|TAG\s+\S+\s+\S+)(?:\s+#.*)?$/.test(directiveLine) && !/^%[A-Za-z0-9_-]+/.test(directiveLine)) {
          fail(`Invalid YAML directive '${directiveLine}'.`, next.contentPos);
        }
        pos = advanceToNextLineFrom(next.contentPos);
        continue;
      }
      return next;
    }
    return { contentPos: len, lineStart: len, indent: 0, hasTabIndent: false, eof: true, docMarker: null };
  }

  while (pos < len) {
    const start = skipDirectivesAndTrivia();
    if (start.eof) break;

    if (start.docMarker === "...") {
      pos = start.contentPos + 3;
      skipLineTailOrFail("Unexpected content after '...' document end marker.");
      pos = advanceToNextLineFrom(pos);
      continue;
    }

    // Reset document-scoped anchors for each document while keeping shared expansion budget.
    anchors = new Map();
    activeAnchors = new Set();

    let hasDocContent = false;
    let docVal = null;

    if (start.docMarker === "---") {
      hasDocContent = true;
      pos = start.contentPos + 3;
      skipInlineWs();
      if (!isRestOfLineBlankOrComment(pos)) {
        docVal = parseBlockNode({
          parentIndent: -1,
          minIndent: 0,
          seqMinIndent: 0,
          depth: 0,
          allowBlockMappingHere: true,
        });
      } else {
        pos = advanceToNextLineFrom(pos);
        const body = peekNextBlockLine(pos, true);
        if (!body.eof && !body.docMarker) {
          if (body.hasTabIndent) fail("Tabs are not allowed for YAML indentation.", body.lineStart);
          pos = body.contentPos;
          docVal = parseBlockNode({
            parentIndent: -1,
            minIndent: body.indent,
            seqMinIndent: body.indent,
            depth: 0,
            allowBlockMappingHere: true,
          });
        } else {
          chargeNode(budget, 1);
        }
      }
    } else {
      if (start.hasTabIndent) fail("Tabs are not allowed for YAML indentation.", start.lineStart);
      pos = start.contentPos;
      hasDocContent = true;
      docVal = parseBlockNode({
        parentIndent: -1,
        minIndent: start.indent,
        seqMinIndent: start.indent,
        depth: 0,
        allowBlockMappingHere: true,
      });
    }

    if (hasDocContent) {
      docs.push(docVal);
    }

    // Verify only comments/blank lines before EOF or next document marker.
    const after = peekNextBlockLine(pos, false);
    if (after.eof) {
      pos = len;
      break;
    }
    if (after.docMarker === "...") {
      pos = after.contentPos + 3;
      skipLineTailOrFail("Unexpected content after '...' document end marker.");
      pos = advanceToNextLineFrom(pos);
      continue;
    }
    if (after.docMarker === "---") {
      pos = after.contentPos;
      continue;
    }
    fail("Unexpected trailing content in YAML document.", after.contentPos);
  }

  if (docs.length === 0) return null;
  if (docs.length === 1) return { data: docs[0], multi: false };
  return { data: docs, multi: true };
}
