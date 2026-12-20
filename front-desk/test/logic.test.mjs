import { test } from "node:test";
import assert from "node:assert/strict";
import { checkJob, describeJob, makeUserCode, normalizeUserCode, sameLogin, escapeHtml } from "../src/logic.ts";

test("only listed actions pass", () => {
  assert.equal(checkJob({ kind: "action", target: "claude", action: "pause" }), null);
  assert.match(checkJob({ kind: "action", target: "claude", action: "format-disk" }), /isn't on the list/);
  assert.match(checkJob({ kind: "action", target: "everyone", action: "pause" }), /Pick/);
  assert.match(checkJob({ kind: "shell", target: "claude" }), /isn't on the list/);
  assert.match(checkJob({ kind: "action", target: "all", action: "stop" }), /one agent group/);
});

test("repo lists are checked", () => {
  assert.equal(checkJob({ kind: "set-projects", repos: ["travel-site", "agent-control-app"] }), null);
  assert.match(checkJob({ kind: "set-projects", repos: [] }), /at least one/);
  assert.match(checkJob({ kind: "set-projects", repos: ["work"] }), /never worked on/);
  assert.match(checkJob({ kind: "set-projects", repos: ["owner/repo"] }), /name only/);
  assert.match(checkJob({ kind: "set-projects", repos: Array(31).fill("a") }), /At most/);
});

test("jobs are described in plain words", () => {
  assert.equal(describeJob({ kind: "action", target: "all", action: "boost-on" }), "Make all agents work faster for 4 hours");
  assert.equal(describeJob({ kind: "update", target: "story-team" }), "Install the newest version of the story team");
});

test("pairing codes are easy to type and forgiving", () => {
  const code = makeUserCode(new Uint8Array([0, 1, 2, 3, 4, 5, 6, 7]));
  assert.match(code, /^[A-Z0-9]{4}-[A-Z0-9]{4}$/);
  assert.equal(normalizeUserCode(code.toLowerCase().replace("-", " ")), code);
  assert.equal(normalizeUserCode("ABC"), null);
  assert.equal(normalizeUserCode("AAAA-0000"), null, "letters that are easy to mix up aren't used");
});

test("logins match without case, and never when empty", () => {
  assert.ok(sameLogin("Owner", "owner"));
  assert.ok(!sameLogin("", ""));
  assert.ok(!sameLogin(undefined, "owner"));
});

test("html is escaped", () => {
  assert.equal(escapeHtml(`<b a="x">'&`), "&#60;b a=&#34;x&#34;&#62;&#39;&#38;");
});
