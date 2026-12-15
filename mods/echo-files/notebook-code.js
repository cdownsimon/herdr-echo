import { highlightLines } from "./syntax.js";

export function codeMarkdown(source, language = "text") {
  const runs = source.match(/`+/g) ?? [];
  const fence = "`".repeat(runs.reduce((n, run) => Math.max(n, run.length + 1), 3));
  const label = /^[a-zA-Z0-9_+#.-]+$/.test(language) ? language : "text";
  return `${fence}${label}\n${source}${source.endsWith("\n") ? "" : "\n"}${fence}`;
}

export function codeLanguage(language) {
  return ({ python: "py", python3: "py", cython: "py", markdown: "md", shell: "sh", bash: "sh", text: "txt", plaintext: "txt" })[language] ?? language ?? "txt";
}

export function expandTabs(line, tabSize = 4) {
  let column = 0, result = "";
  for (const char of line) {
    if (char === "\t") {
      const n = tabSize - (column % tabSize);
      result += " ".repeat(n);
      column += n;
    } else {
      result += char;
      column++;
    }
  }
  return result;
}

export function codeLines(source, language) {
  const lines = source.split("\n").map((line) => expandTabs(line));
  const runs = highlightLines(lines, codeLanguage(language));
  return lines.map((text, index) => ({
    number: index + 1,
    text,
    fragments: runs[index].flatMap((run) =>
      (run.text.match(/\s+|[^\s]+/gu) ?? []).map((text) => ({ text, kind: run.kind }))),
  }));
}
