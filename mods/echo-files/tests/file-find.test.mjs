import assert from "node:assert/strict";
import { test } from "node:test";
import { markFindText, splitFindRuns } from "../files/file-find.js";

test("an active source occurrence may cross syntax tokens without changing their text", () => {
  const runs = [{ text: "ab", kind: "name" }, { text: ".ab", kind: "member" }];
  const out = splitFindRuns(runs, 1, 4);
  assert.deepEqual(out.map((r) => r.text), ["a", "b", ".a", "b"]);
  assert.equal(out.filter((r) => r.findActive).map((r) => r.text).join(""), "b.a");
  assert.deepEqual(runs.map((r) => r.text), ["ab", ".ab"]);
});

test("Markdown marks the occurrence in prose without adding tags to code or link destinations", () => {
  const render = (s, end = s.lastIndexOf("cat") + 3) => markFindText(s, end - 3, end, false);
  assert.match(render("# cat cat\n\n```js\ncode\n```"), /^# cat <mark [^>]+>cat<\/mark>/);
  assert.match(render("```js\nx\n```\n\ncat"), /<mark [^>]+>cat<\/mark>$/);
  for (const s of ["`cat`", "    cat", "[url](https://cat)", '<img alt="cat">', "~~~js\ncat\n~~~", "[cat]: url"]) {
    assert.equal(render(s), null, s);
  }
});
