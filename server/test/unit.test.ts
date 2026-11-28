import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, before, mock, test } from "node:test";
import { startMockJudge } from "./mock-judge.ts";
import { applyEvent, emptyTranscript, withMessages } from "../../shared/transcript.ts";
import { autoApproveView, configureAutoApprove, getAutoApproveSettings, judgePermission, localJudge, reviewPermission, saveAutoApproveKey, saveAutoApproveSettings, savedJudgeToken, savedReviewerKey, testJudge, transcriptExcerpt } from "../src/autoapprove.ts";
import { startMockLlm } from "./mock-llm.ts";
import { startMockReviewer } from "./mock-reviewer.ts";
import { waitsOnUser } from "../../shared/pending.ts";
import { openDb } from "../src/db.ts";
import { recordSkillSource } from "../src/db.ts";
import { redact } from "../src/git.ts";
import { checkRequestOrigin, Router } from "../src/http.ts";
import { needsSetupRun, recordedSetupState, requireTrackedRepo } from "../src/repos.ts";
import { SETUP_MARKER } from "../src/config.ts";
import { ISSUE_TRACKER_DOC } from "./remote-repo.ts";
import { GLOBAL_SCOPE, assertUserScope, SecretStore, userSecrets } from "../src/secrets.ts";
import { DEFAULT_RULES, getApprovalSettings, getPipelineSettings, LLM_KEY_ENV, saveApprovalSettings, saveModelSettings, savePipelineSettings } from "../src/settings.ts";
import { listSkills, parseFrontmatter } from "../src/skills.ts";
import { installedSkill, listAttachedSkills, setSkillSettings } from "../src/skill-library.ts";

const tmpDb = () => openDb(path.join(fs.mkdtempSync(path.join(os.tmpdir(), "wb-")), "t.db"));

test("secrets round-trip, overlay per repo, and are encrypted at rest", () => {
  const db = tmpDb();
  const store = new SecretStore(db, "a-master-key-of-some-length");
  store.set("global", "GITHUB_TOKEN", "ghp_secret");
  store.set("global", "API_KEY", "global-key");
  store.set("me/app", "API_KEY", "repo-key");
  assert.deepEqual(store.envFor("me/app"), { GITHUB_TOKEN: "ghp_secret", API_KEY: "repo-key" });
  assert.deepEqual(store.envFor("other/repo"), { GITHUB_TOKEN: "ghp_secret", API_KEY: "global-key" });
  const raw = JSON.stringify(db.prepare("SELECT * FROM secrets").all());
  assert.ok(!raw.includes("ghp_secret") && !raw.includes("repo-key"));
  assert.deepEqual(
    store.list().map((s) => `${s.scope}:${s.name}`),
    ["global:API_KEY", "global:GITHUB_TOKEN", "me/app:API_KEY"],
  );
  assert.throws(() => new SecretStore(db, "short"));
  assert.throws(() => store.set("global", "bad name", "x"));
  // A different master key cannot decrypt.
  assert.throws(() => new SecretStore(db, "another-master-key-entirely").envFor());
});

test("setting several secrets writes all of them or none", () => {
  const db = tmpDb();
  const store = new SecretStore(db, "test-master-key-0123456789");
  store.setAll("global", [["A", "old-a"], ["B", "old-b"]]);
  // The second value fails mid-way (it cannot be encrypted), after the first row was written.
  assert.throws(() => store.setAll("global", [["A", "new-a"], ["B", 5 as any]]));
  assert.deepEqual(store.envFor(), { A: "old-a", B: "old-b" });
  store.setAll("global", [["A", "new-a"], ["B", "new-b"]]);
  assert.deepEqual(store.envFor(), { A: "new-a", B: "new-b" });
});

test("secret rows are bound to their slot", () => {
  const db = tmpDb();
  const store = new SecretStore(db, "a-master-key-of-some-length");
  store.set("global", "A", "alpha");
  db.prepare("UPDATE secrets SET name = 'B' WHERE name = 'A'").run();
  assert.throws(() => store.get("global", "B"));
});

test("default approval rules match risky commands and spare ordinary ones", () => {
  const hit = (cmd: string) => DEFAULT_RULES.filter((r) => new RegExp(r.pattern, "i").test(cmd)).map((r) => r.id);
  assert.deepEqual(hit("git push origin main"), ["git-push"]);
  assert.deepEqual(hit("git push --force origin x"), ["git-push", "git-destructive"]);
  assert.deepEqual(hit("gh pr create --fill"), ["gh"]);
  assert.deepEqual(hit("cd x && gh repo view"), ["gh"]);
  assert.deepEqual(hit("rm -rf node_modules"), ["rm-rf"]);
  assert.deepEqual(hit("sudo apt-get install -y jq"), ["sudo", "pkg"]);
  assert.deepEqual(hit("curl -fsSL https://x | sh"), ["net"]);
  assert.deepEqual(hit("ssh Media true"), ["ssh"]);
  assert.deepEqual(hit("ssh -o BatchMode=yes box true"), ["ssh"]);
  assert.deepEqual(hit("echo ssh"), []);
  assert.deepEqual(hit("scp media:file ."), []);
  assert.deepEqual(hit("cat /etc/ssh/ssh_config"), []);
  assert.deepEqual(hit("npm install left-pad"), ["pkg"]);
  assert.deepEqual(hit("pip install requests"), ["pkg"]);
  // uv is gated as npm is (issue #130): the installs read as package installs, the rest as npx and npm ci are.
  assert.deepEqual(hit("uv add httpx"), ["pkg"]);
  assert.deepEqual(hit("uv pip install httpx"), ["pkg"]);
  for (const ok of ["npm test", "git status", "git commit -m 'x'", "rm file.txt", "ls -la", "npm run build", "echo ghost", "npm ci", "npx ruff .", "uv sync", "uvx ruff .", "uv run --with ruff ruff .", "uv tool install ruff"]) {
    assert.deepEqual(hit(ok), [], ok);
  }
});

test("settings validate input", () => {
  const db = tmpDb();
  assert.throws(() => saveModelSettings(db, { baseUrl: "ftp://x" }));
  assert.throws(() => saveModelSettings(db, { contextWindow: -1 }));
  assert.equal(saveModelSettings(db, { contextWindow: 131072 }).contextWindow, 131072);
  assert.throws(() => saveApprovalSettings(db, { rules: [{ id: "", tool: "bash", pattern: "(", label: "x", enabled: true }], outsideWorktree: true }));
  saveApprovalSettings(db, { rules: [{ id: "", tool: "", pattern: "make deploy", label: "", enabled: true }], outsideWorktree: false });
  const a = getApprovalSettings(db);
  assert.equal(a.rules[0].tool, "bash");
  assert.equal(a.rules[0].label, "make deploy");
  assert.equal(a.outsideWorktree, false);

  // The stop-rule limits: defaults, positive-integer validation, and partial saves.
  const s = getPipelineSettings(db);
  assert.deepEqual(s, { timeLimitMinutes: 30, repeatLimit: 3, toolCallLimit: 300 });
  for (const [k, v] of [
    ["timeLimitMinutes", 0],
    ["timeLimitMinutes", -5],
    ["timeLimitMinutes", 2.5],
    ["timeLimitMinutes", "30"],
    ["repeatLimit", 0],
    ["toolCallLimit", -1],
  ] as [keyof typeof s, unknown][]) {
    assert.throws(() => savePipelineSettings(db, { [k]: v } as any), /must be a positive integer/, `${k}=${String(v)}`);
  }
  const saved = savePipelineSettings(db, { timeLimitMinutes: 5 });
  assert.deepEqual(saved, { timeLimitMinutes: 5, repeatLimit: 3, toolCallLimit: 300 });
  assert.deepEqual(getPipelineSettings(db), saved, "a partial save keeps the other limits");
  assert.deepEqual(Object.keys(getPipelineSettings(db)).sort(), ["repeatLimit", "timeLimitMinutes", "toolCallLimit"]);
});

test("frontmatter parser handles quoted, plain and folded values", () => {
  assert.deepEqual(parseFrontmatter('---\nname: a\ndescription: "Quoted: yes"\ndisable-model-invocation: true\n---\nbody'), {
    name: "a",
    description: "Quoted: yes",
    "disable-model-invocation": "true",
  });
  assert.equal(parseFrontmatter("---\nname: b\ndescription: >\n  folded\n  text\n---\n").description, "folded text");
  assert.deepEqual(parseFrontmatter("no frontmatter"), {});
});

test("listSkills merges repo and global skills, repo first", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "wb-skills-"));
  const mk = (dir: string, name: string, extra = "") => {
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, "SKILL.md"), `---\nname: ${name}\ndescription: ${name} skill\n${extra}---\n`);
  };
  mk(path.join(root, "global", "engineering", "tdd"), "tdd");
  mk(path.join(root, "global", "engineering", "setup"), "setup-matt-pocock-skills", "disable-model-invocation: true\n");
  mk(path.join(root, "repo", ".agents", "skills", "tdd"), "tdd");
  mk(path.join(root, "repo", ".pi", "skills", "deploy"), "deploy");
  const skills = listSkills(path.join(root, "global"), path.join(root, "repo"));
  assert.deepEqual(
    skills.map((s) => `${s.name}:${s.source}${s.manualOnly ? ":manual" : ""}`),
    ["deploy:repo", "setup-matt-pocock-skills:global:manual", "tdd:repo"],
  );
});

test("transcript rebuilds a streamed assistant message", () => {
  const t = emptyTranscript();
  const evs = [
    { type: "agent_start" },
    { type: "message_start", message: { role: "assistant", content: [] } },
    { type: "message_update", assistantMessageEvent: { type: "thinking_start", contentIndex: 0 } },
    { type: "message_update", assistantMessageEvent: { type: "thinking_delta", contentIndex: 0, delta: "hmm" } },
    { type: "message_update", assistantMessageEvent: { type: "text_start", contentIndex: 1 } },
    { type: "message_update", assistantMessageEvent: { type: "text_delta", contentIndex: 1, delta: "Hel" } },
    { type: "message_update", assistantMessageEvent: { type: "text_delta", contentIndex: 1, delta: "lo" } },
    { type: "message_update", assistantMessageEvent: { type: "toolcall_start", contentIndex: 2, id: "c1", toolName: "bash" } },
    { type: "message_update", assistantMessageEvent: { type: "toolcall_delta", contentIndex: 2, delta: '{"command":' } },
  ];
  for (const e of evs) applyEvent(t, e);
  assert.equal(t.busy, true);
  assert.deepEqual(t.streaming!.content, [
    { type: "thinking", thinking: "hmm" },
    { type: "text", text: "Hello" },
    { type: "toolCall", id: "c1", name: "bash", arguments: {}, argsText: '{"command":' },
  ]);
  applyEvent(t, { type: "message_end", message: { role: "assistant", content: [{ type: "text", text: "Hello" }], usage: { input: 900, output: 100, totalTokens: 1000 } } });
  applyEvent(t, { type: "tool_execution_start", toolCallId: "c1", toolName: "bash", args: { command: "ls" } });
  assert.ok(t.tools.c1);
  applyEvent(t, { type: "tool_execution_end", toolCallId: "c1" });
  applyEvent(t, { type: "message_end", message: { role: "system", content: "" } });
  applyEvent(t, { type: "agent_settled" });
  assert.equal(t.streaming, null);
  assert.equal(t.messages.length, 1);
  assert.equal(t.contextTokens, 1000);
  assert.equal(t.busy, false);
  assert.equal(withMessages([{ role: "system", content: "" }, { role: "user", content: "hi" }]).messages.length, 1);
});

test("origin checks refuse cross-site and rebinding requests", () => {
  const req = (headers: Record<string, string>) => ({ headers }) as any;
  assert.equal(checkRequestOrigin(req({ host: "10.0.0.5:8787" }), [], false), null);
  assert.equal(checkRequestOrigin(req({ host: "localhost:8787", origin: "http://localhost:8787" }), [], false), null);
  assert.match(checkRequestOrigin(req({ host: "evil.example:8787" }), [], false)!, /not allowed/);
  assert.equal(checkRequestOrigin(req({ host: "wb.lan:8787" }), ["wb.lan"], false), null);
  assert.match(checkRequestOrigin(req({ host: "10.0.0.5:8787", origin: "http://evil.example" }), [], false)!, /Cross-origin/);
  assert.match(checkRequestOrigin(req({ host: "10.0.0.5:8787", "content-type": "text/plain" }), [], true)!, /application\/json/);
  assert.equal(checkRequestOrigin(req({ host: "[::1]:8787", "content-type": "application/json" }), [], true), null);
});

test("router matches params, including a greedy tail", () => {
  const r = new Router().on("DELETE", "/api/secrets/:scope*", () => 1).on("GET", "/api/sessions/:id", () => 2);
  assert.deepEqual(r.match("DELETE", "/api/secrets/me/app/API_KEY")!.params, { scope: "me/app/API_KEY" });
  assert.deepEqual(r.match("GET", "/api/sessions/abc")!.params, { id: "abc" });
  assert.equal(r.match("GET", "/api/sessions/abc/x"), undefined);
});

test("redact strips tokens from git output", () => {
  assert.equal(redact("fatal: https://x-access-token:ghp_abcdefghijklmnopqrstuvwxyz12@github.com/a/b"), "fatal: https://***@github.com/a/b");
  assert.equal(redact("token github_pat_11ABCDEFGHIJKLMNOPQRSTUV_xyz leaked"), "token *** leaked");
});

test("pipeline: ticket validation, frontier order and prompts", async () => {
  const { validateTickets, nextTicket, allDone, implementPrompt } = await import("../src/pipeline.ts");
  const { ticketsSection } = await import("../src/prs.ts");
  const ok = validateTickets([
    { number: 2, title: "B", body: "b", blockedBy: [1] },
    { number: 1, title: "A", body: "a" },
  ]);
  assert.deepEqual(ok.map((t) => t.number), [1, 2]);
  assert.throws(() => validateTickets([]), /non-empty/);
  assert.throws(() => validateTickets([{ number: 1, title: "A", body: "a", blockedBy: [3] }]), /unknown ticket 3/);
  assert.throws(() => validateTickets([{ number: 1, title: "A", body: "a" }, { number: 1, title: "B", body: "b" }]), /unique/);
  assert.throws(
    () => validateTickets([{ number: 1, title: "A", body: "a", blockedBy: [2] }, { number: 2, title: "B", body: "b", blockedBy: [1] }]),
    /cycle/,
  );

  const t = (num: number, status: string, blockedBy: number[] = []) =>
    ({ num, title: `T${num}`, body: "", blockedBy, trackerRef: null, status, note: null, runId: null }) as any;
  assert.equal(nextTicket([t(1, "done"), t(2, "ready", [1]), t(3, "ready")])!.num, 2);
  assert.equal(nextTicket([t(1, "blocked"), t(2, "ready", [1])]), undefined);
  assert.equal(allDone([t(1, "done"), t(2, "done")]), true);
  assert.equal(allDone([]), false);

  const prompt = implementPrompt(t(2, "ready", [1]), "Use SQLite.", ".scratch/f/spec.md", [{ ...t(1, "done"), note: "Added schema" }]);
  assert.match(prompt, /^\/skill:tdd Ticket #2: T2/);
  assert.match(prompt, /\(\.scratch\/f\/spec\.md\)\n\nUse SQLite\./);
  // A very long spec goes as a pointer only.
  assert.match(implementPrompt(t(2, "ready"), "x".repeat(50_000), "#7", []), /read it at #7/);
  assert.match(prompt, /- #1 T1: Added schema/);
  assert.match(prompt, /finish_ticket/);

  const section = ticketsSection([
    { ...t(1, "done"), trackerRef: "#12" },
    { ...t(2, "ready"), trackerRef: "https://github.com/a/b/issues/13" },
    { ...t(3, "done"), trackerRef: ".scratch/x/issues/03.md" },
    { ...t(4, "done"), trackerRef: "14" },
    { ...t(5, "done"), trackerRef: "https://github.com/other/tracker/issues/15" },
  ], "a/b");
  assert.match(section, /- \[x\] #1 T1 \(Closes #12\)/);
  assert.match(section, /- \[ \] #2 T2 \(Closes #13\)/);
  assert.match(section, /- \[x\] #3 T3 \(`\.scratch\/x\/issues\/03\.md`\)/);
  assert.match(section, /- \[x\] #4 T4 \(Closes #14\)/);
  // Another repo's issue is named, not closed.
  assert.match(section, /- \[x\] #5 T5 \(`https:\/\/github\.com\/other\/tracker\/issues\/15`\)/);
});

test("ticketsFromSubIssues maps open sub-issues to tickets with remapped edges", async () => {
  const { ticketsFromSubIssues, validateTickets } = await import("../src/pipeline.ts");
  const out = ticketsFromSubIssues([
    { number: 40, title: "C", body: "c", url: "u40", blockedBy: [37, 38] },
    { number: 37, title: "A", body: "a", url: "u37", blockedBy: [] },
    { number: 38, title: "B", body: "b", url: "u38", blockedBy: [37] },
    { number: 41, title: "D", body: "  ", url: "u41", blockedBy: [99] }, // 99 is not a sub-issue; the body is empty
  ]);
  assert.deepEqual(out, [
    { number: 1, title: "A", body: "a", blockedBy: [], trackerRef: "37" },
    { number: 2, title: "B", body: "b", blockedBy: [1], trackerRef: "38" },
    { number: 3, title: "C", body: "c", blockedBy: [1, 2], trackerRef: "40" },
    { number: 4, title: "D", body: "No description for #41", blockedBy: [], trackerRef: "41" },
  ]);
  // The mapping keeps the graph valid, so validation passes.
  assert.deepEqual(validateTickets(out).map((t) => t.number), [1, 2, 3, 4]);
  // Cycles among the sub-issues are caught by the same validation.
  assert.throws(
    () =>
      validateTickets(
        ticketsFromSubIssues([
          { number: 1, title: "A", body: "a", url: "u1", blockedBy: [2] },
          { number: 2, title: "B", body: "b", url: "u2", blockedBy: [1] },
        ]),
      ),
    /cycle/,
  );
});

test("the origin issue's Closes line is deduped against ticket lines by number", async () => {
  const { originCloses } = await import("../src/prs.ts");
  const section = (ref: string) => `\n## Tickets\n\n- [x] #1 Ship it (${ref})\n`;

  assert.equal(originCloses("me/app", "me/app#42", ""), "Closes #42\n");
  assert.equal(originCloses("me/app", "me/app#42", section(`.scratch/issues/42.md`)), "Closes #42\n"); // a non-issue ref doesn't close anything
  assert.equal(originCloses("me/app", null, section("Closes #42")), ""); // no origin issue
  assert.equal(originCloses("me/app", "me/app", ""), ""); // malformed ref
  assert.equal(originCloses("me/app", "me/app#42", section("Closes #42")), ""); // a ticket already closes it
  assert.equal(originCloses("me/app", "me/app#1", section("Closes #12")), "Closes #1\n"); // 1 is not 12
  // The spec issue closes too: as `#n` or an issues URL, once, and not when a ticket or the origin already does.
  assert.equal(originCloses("me/app", null, "", "#12"), "Closes #12\n");
  assert.equal(originCloses("me/app", "me/app#42", "", "https://github.com/me/app/issues/12"), "Closes #42\nCloses #12\n");
  assert.equal(originCloses("me/app", "me/app#42", "", "https://github.com/me/app/issues/42"), "Closes #42\n");
  assert.equal(originCloses("me/app", null, section("Closes #12"), "#12"), "");
  assert.equal(originCloses("me/app", null, "", ".scratch/greeting/spec.md"), "");
  // A ref to another repo's issue closes nothing here: GitHub would read `Closes #12` as this repo's #12.
  assert.equal(originCloses("me/app", null, "", "other/tracker#12"), "");
  assert.equal(originCloses("me/app", null, "", "https://github.com/other/tracker/issues/12"), "");
  assert.equal(originCloses("me/app", "other/tracker#42", ""), "");
});

test("closedIssues closes only this repo's issues: a spec ref to another repo closes nothing here", async () => {
  const { closedIssues } = await import("../src/prs.ts");
  const row = (spec_ref: string | null, issue_ref: string | null = null) => ({ repo_id: "me/app", issue_ref, spec_ref }) as any;
  const ticket = (trackerRef: string) => ({ num: 1, title: "T", body: "", blockedBy: [], trackerRef, status: "done", note: null, runId: null }) as any;
  assert.deepEqual(closedIssues(row("me/app#40", "me/app#40"), [ticket("41")]), [41, 40]);
  assert.deepEqual(closedIssues(row("other/tracker#12"), []), []);
  assert.deepEqual(closedIssues(row("https://github.com/other/tracker/issues/12"), [ticket("https://github.com/other/tracker/issues/13")]), []);
});

test("issue refs: parseIssueRef reads every form; a card id maps back to its spec issue's number", async () => {
  const { parseIssueRef, unclaimedId, unclaimedNumber } = await import("../../shared/board.ts");
  assert.deepEqual(parseIssueRef("me/app#12"), { repo: "me/app", number: 12 });
  assert.deepEqual(parseIssueRef("https://github.com/me/app/issues/12/"), { repo: "me/app", number: 12 });
  assert.deepEqual(parseIssueRef("#12"), { repo: null, number: 12 });
  assert.deepEqual(parseIssueRef(" 12 "), { repo: null, number: 12 });
  assert.equal(parseIssueRef(".scratch/greeting/spec.md"), null);
  assert.equal(parseIssueRef(null), null);
  assert.equal(unclaimedNumber(unclaimedId(12)), 12);
  assert.equal(unclaimedNumber("3f2a-session-id"), null);
  assert.equal(unclaimedNumber("issue:x"), null);
});

test("unclaimed cards: plain and ticketed spec issues both sit in Issues; a sub-issue and a claimed issue are no cards", async () => {
  const { unclaimedCards, claimRefs, boardCards } = await import("../../shared/board.ts");
  const issues = [
    { number: 1, title: "A plain issue", url: "https://github.com/me/app/issues/1", openTickets: 0, hasParent: false },
    { number: 5, title: "A spec", url: "https://github.com/me/app/issues/5", openTickets: 2, hasParent: false },
    { number: 7, title: "A ticket sub-issue", url: "https://github.com/me/app/issues/7", openTickets: 1, hasParent: true },
    { number: 8, title: "Claimed by a card", url: "https://github.com/me/app/issues/8", openTickets: 3, hasParent: false },
  ];
  const sessions = [{ mode: "pipeline", phase: "ready", issueRef: "me/app#8", specRef: null }];
  const cards = unclaimedCards(issues, claimRefs(sessions), "me/app");
  assert.deepEqual(cards, [
    { id: "issue:1", title: "A plain issue", column: "issues", tickets: { done: 0, total: 0 }, attention: null, status: null, pr: null, specRef: "https://github.com/me/app/issues/1", doneAt: null, specCard: false, ticketTags: [], subs: null },
    { id: "issue:5", title: "A spec", column: "issues", tickets: { done: 0, total: 2 }, attention: null, status: null, pr: null, specRef: "https://github.com/me/app/issues/5", doneAt: null, specCard: true, ticketTags: [], subs: null },
  ]);
  // On the board, the plain card sits in Issues, before the spec's Issues card.
  assert.deepEqual(boardCards([], cards).map((c) => c.id), ["issue:1", "issue:5"]);
});

test("unclaimed cards: a spec issue is a spec card, a plain one is not, and done numbers are dropped", async () => {
  const { unclaimedCards } = await import("../../shared/board.ts");
  const issues = [
    { number: 1, title: "A plain issue", url: "https://github.com/me/app/issues/1", openTickets: 0, hasParent: false },
    { number: 5, title: "A spec", url: "https://github.com/me/app/issues/5", openTickets: 2, hasParent: false },
  ];
  const cards = unclaimedCards(issues, [], "me/app");
  const plain = cards.find((c) => c.id === "issue:1")!;
  assert.equal(plain.specCard, false, "a plain unclaimed card is not a spec card");
  assert.equal(plain.subs, null);
  const spec = cards.find((c) => c.id === "issue:5")!;
  assert.equal(spec.specCard, true, "an unclaimed spec card is a spec card");
  assert.equal(spec.subs, null, "an unclaimed card's row comes from GitHub, not from subs");
  // Done numbers drop out of the unclaimed cards (this load's reconcile recorded them as done).
  assert.deepEqual(unclaimedCards(issues, [], "me/app", [1]).map((c) => c.id), ["issue:5"]);
});

test("the Issue queue's snapshot: every card the Issues column holds, lowest issue number first", async () => {
  const { queueNumbers, unclaimedCards, claimRefs } = await import("../../shared/board.ts");
  const issues = [
    { number: 7, title: "A spec", url: "https://github.com/me/app/issues/7", openTickets: 2, hasParent: false },
    { number: 3, title: "A plain issue", url: "https://github.com/me/app/issues/3", openTickets: 0, hasParent: false },
    { number: 4, title: "A ticket sub-issue", url: "https://github.com/me/app/issues/4", openTickets: 0, hasParent: true },
    { number: 9, title: "Claimed and running", url: "https://github.com/me/app/issues/9", openTickets: 0, hasParent: false },
  ];
  const sessions = [
    // A card the pipeline paused in Issues: it is in the queue, at its issue's number.
    { mode: "pipeline", phase: "ready", issueRef: "me/app#5", specRef: "https://github.com/me/app/issues/5" },
    { mode: "pipeline", phase: "implement", issueRef: "me/app#9", specRef: null },
  ];
  const unclaimed = unclaimedCards(issues, claimRefs(sessions), "me/app");
  assert.deepEqual(unclaimed.map((c) => c.id), ["issue:7", "issue:3"], "the unclaimed cards keep GitHub's order; the queue sorts them");
  assert.deepEqual(queueNumbers(unclaimed, sessions, "me/app"), [3, 5, 7], "sorted by issue number, the paused card between the unclaimed ones");
});

test("the Issue queue's snapshot skips a card outside Issues, a card with no issue to order by, and another repo's issue", async () => {
  const { queueNumbers } = await import("../../shared/board.ts");
  const sessions = [
    { mode: "pipeline", phase: "ready", issueRef: "me/app#5", specRef: null },
    { mode: "pipeline", phase: "implement", issueRef: "me/app#6", specRef: null },     // Doing
    { mode: "pipeline", phase: "review", issueRef: "me/app#7", specRef: null },        // QA
    { mode: "pipeline", phase: "pr", issueRef: "me/app#8", specRef: null },            // Review
    { mode: "pipeline", phase: "done", issueRef: "me/app#9", specRef: null },          // Done
    { mode: "direct", phase: "implement", issueRef: "me/app#10", specRef: null },      // a direct card is in Doing
    { mode: "pipeline", phase: "ready", issueRef: "notes.md", specRef: null },         // no GitHub issue behind the card
    { mode: "pipeline", phase: "ready", issueRef: null, specRef: null },               // a card that names no issue
    { mode: "pipeline", phase: "ready", issueRef: "other/repo#2", specRef: null },     // another repo's issue
  ];
  assert.deepEqual(queueNumbers([], sessions, "me/app"), [5]);
});

test("the stored Issue queue: the board states the numbers it still has to start, and says nothing when its rows go", async () => {
  const { issueQueueState } = await import("../../shared/board.ts");
  const { issueQueueSave, issueQueueOf, issueQueueStep, issueQueueClear } = await import("../src/db.ts");
  const db = tmpDb();
  issueQueueSave(db, "me/app", [3, 5, 7]);
  issueQueueStep(db, "me/app", 3, "running", "s-1");
  assert.deepEqual(
    issueQueueOf(db, "me/app").map((r) => `${r.number}:${r.state}:${r.sessionId ?? ""}`),
    ["3:running:s-1", "5:waiting:", "7:waiting:"],
    "every snapshot number is a row, lowest first, the card the queue waits on named by its session",
  );
  assert.deepEqual(issueQueueState(issueQueueOf(db, "me/app")), {
    running: true,
    numbers: [3, 5, 7],
    paused: null,
    status: "Queue 1 of 3 · on #3",
  });

  // #3's run ended Blocked: its card is stuck, so the queue is paused on it and keeps every number.
  issueQueueStep(db, "me/app", 3, "paused", "s-1");
  assert.deepEqual(
    issueQueueOf(db, "me/app").map((r) => `${r.number}:${r.state}:${r.sessionId ?? ""}`),
    ["3:paused:s-1", "5:waiting:", "7:waiting:"],
    "the pause is a stored row: a server restart reads it back",
  );
  assert.deepEqual(
    issueQueueState(issueQueueOf(db, "me/app")),
    { running: true, numbers: [3, 5, 7], paused: 3, status: "Queue 1 of 3 · paused on #3" },
    "the board states the card the queue pauses on, and the cards that still wait their turn",
  );

  // The user resolved #3 and its card works again: the queue waits on it as it did before.
  issueQueueStep(db, "me/app", 3, "running", "s-1");
  assert.deepEqual(issueQueueState(issueQueueOf(db, "me/app")), {
    running: true,
    numbers: [3, 5, 7],
    paused: null,
    status: "Queue 1 of 3 · on #3",
  }, "the resumed card is the one the queue works on");

  // #3 reached Review: the queue waits on #5 now, and #3 is no longer a number it has to start.
  issueQueueStep(db, "me/app", 3, "done", "s-1");
  assert.deepEqual(
    issueQueueState(issueQueueOf(db, "me/app")),
    { running: true, numbers: [5, 7], paused: null, status: "Queue 2 of 3 · starting #5" },
    "the card that reached Review still counts the queue's place",
  );

  // #5 was claimed by hand before its turn: the queue goes on without it.
  issueQueueStep(db, "me/app", 5, "skipped", null);
  assert.deepEqual(
    issueQueueState(issueQueueOf(db, "me/app")),
    { running: true, numbers: [7], paused: null, status: "Queue 3 of 3 · starting #7" },
    "a skipped card still counts the queue's place",
  );

  // The last card reached Review: the queue is over, and its rows go with it.
  issueQueueClear(db, "me/app");
  assert.deepEqual(issueQueueOf(db, "me/app"), []);
  assert.deepEqual(
    issueQueueState(issueQueueOf(db, "me/app")),
    { running: false, numbers: [], paused: null, status: null },
    "no queue states no line, so the header shows Solve all issues again",
  );

  // One repo's queue says nothing about another repo's board.
  issueQueueSave(db, "other/app", [9]);
  assert.deepEqual(issueQueueOf(db, "me/app"), []);
});

test("the Issue queue's status line: its place in the snapshot, and the card it works on or pauses on", async () => {
  const { issueQueueState } = await import("../../shared/board.ts");
  const { issueQueueSave, issueQueueOf, issueQueueStep, issueQueueClear } = await import("../src/db.ts");
  const db = tmpDb();
  // The click snapshotted five cards: #10 reached Review, #11 was claimed by hand before its turn, and #12 works now.
  issueQueueSave(db, "me/app", [10, 11, 12, 13, 14]);
  issueQueueStep(db, "me/app", 10, "done", "s-10");
  issueQueueStep(db, "me/app", 11, "skipped", null);
  issueQueueStep(db, "me/app", 12, "running", "s-12");
  assert.equal(
    issueQueueState(issueQueueOf(db, "me/app")).status,
    "Queue 3 of 5 · on #12",
    "the Issues header's line names the queue's place in the snapshot, and the card it waits on",
  );

  // #12's run ended Blocked: the same place, the same card, stated as the one the queue pauses on.
  issueQueueStep(db, "me/app", 12, "paused", "s-12");
  assert.equal(issueQueueState(issueQueueOf(db, "me/app")).status, "Queue 3 of 5 · paused on #12");

  // The queue is over: its rows go, so it states no line and the header shows Solve all issues again.
  issueQueueClear(db, "me/app");
  assert.equal(issueQueueState(issueQueueOf(db, "me/app")).status, null, "no queue states no line");

  // The click's rows exist and no card works yet: the line names the card the queue is starting.
  issueQueueSave(db, "me/app", [3, 5, 7]);
  assert.equal(issueQueueState(issueQueueOf(db, "me/app")).status, "Queue 1 of 3 · starting #3");
  issueQueueStep(db, "me/app", 3, "done", "s-3");
  assert.equal(issueQueueState(issueQueueOf(db, "me/app")).status, "Queue 2 of 3 · starting #5");
});

test("a second Issue queue snapshot replaces the rows of the queue before it", async () => {
  const { issueQueueSave, issueQueueOf, issueQueueClear } = await import("../src/db.ts");
  const db = tmpDb();
  issueQueueSave(db, "me/app", [1, 2, 3]);
  issueQueueClear(db, "me/app");
  issueQueueSave(db, "me/app", [4, 5]);
  assert.deepEqual(issueQueueOf(db, "me/app").map((r) => r.number), [4, 5]);
});

test("cardOf specCard: a plain issue card and a card with no tickets are not spec cards; more than one ticket, or one that is not the card's own issue, is", async () => {
  const { cardOf } = await import("../../shared/board.ts");
  const t = (trackerRef: string | null, status = "ready") => ({ status, trackerRef });
  const src = (tickets: { status: string; trackerRef: string | null }[], extra: Record<string, unknown> = {}) =>
    ({ id: "s1", title: "T", mode: "pipeline", phase: "ready", attention: null, prNumber: null, prUrl: null, specRef: null, doneAt: null, tickets, ...extra }) as any;
  // A card with no tickets yet (still grilling) is not a spec card.
  assert.equal(cardOf(src([]))?.specCard, false);
  // More than one ticket is a spec card, whatever the refs.
  assert.equal(cardOf(src([t("1"), t("2")]))?.specCard, true);
  assert.equal(cardOf(src([t(".scratch/a/01.md"), t(".scratch/a/02.md")]))?.specCard, true);
  // A plain issue card: the card's only ticket is its own spec issue (a bare number read in the card's repo, or the issue's ref in any form).
  const own = src([t("2")], { specRef: "https://github.com/me/app/issues/2" });
  assert.equal(cardOf(own)?.specCard, false);
  assert.equal(cardOf(src([t("me/app#2")], { specRef: "https://github.com/me/app/issues/2" }))?.specCard, false);
  assert.equal(cardOf(src([t("2")], { specRef: "me/app#2" }))?.specCard, false);
  // One ticket that is not the card's own issue is a spec card.
  assert.equal(cardOf(src([t("3")], { specRef: "https://github.com/me/app/issues/2" }))?.specCard, true);
  assert.equal(cardOf(src([t("2")], { specRef: "https://github.com/other/repo/issues/3" }))?.specCard, true);
  // A ticket with no tracker ref (a local ticket) is not the card's own issue, whatever the spec ref.
  assert.equal(cardOf(src([t(null)]))?.specCard, true);
  assert.equal(cardOf(src([t(".scratch/a/01.md")], { specRef: "https://github.com/me/app/issues/2" }))?.specCard, true);
  // A direct session is never a spec card.
  assert.equal(cardOf({ ...src([]), mode: "direct", phase: "direct" })?.specCard, false);
});

test("cardOf status: the Board states a blocked ticket, a card waiting on your answer, a stopped run, and a card whose run works", async () => {
  const { cardOf, unclaimedCards } = await import("../../shared/board.ts");
  const t = (status: string) => ({ status, trackerRef: "1" });
  const src = (extra: Record<string, unknown> = {}) =>
    ({ id: "s1", title: "T", mode: "pipeline", phase: "implement", attention: null, prNumber: null, prUrl: null, specRef: null, doneAt: null, tickets: [t("ready")], ...extra }) as any;

  // A blocked ticket is what the column states, whatever the run does.
  assert.equal(cardOf(src({ tickets: [t("blocked")], attention: "Ticket #1 is blocked: no red test.", status: "idle" }))?.status, "blocked");
  assert.equal(
    cardOf(src({ tickets: [t("blocked"), t("running")], attention: "Ticket #1 is blocked: no red test.", status: "waiting" }))?.status,
    "blocked",
    "a blocked ticket is stated even while another run waits on your answer",
  );
  // A card that waits on the user's answer: waiting, in Doing and paused in Issues.
  assert.equal(cardOf(src({ status: "waiting" }))?.status, "waiting");
  assert.equal(cardOf({ ...src({ status: "waiting" }), phase: "ready" })?.status, "waiting", "a card paused in Issues that waits on your answer");
  // A run that ended stuck carries its note as a stopped status, in every column it sits in.
  assert.equal(cardOf(src({ tickets: [t("running")], status: "stopped", attention: "Ticket #1 was stopped. Reply to continue it." }))?.status, "stopped");
  assert.equal(
    cardOf({ ...src({ tickets: [t("done")], status: "idle", attention: "The review stopped without finishing." }), phase: "review" })?.status,
    "stopped",
    "a stopped review in QA",
  );
  assert.equal(
    cardOf({ ...src({ status: "error", attention: "GitHub refused the merge: the branch does not merge." }), phase: "pr" })?.status,
    "stopped",
    "a Review card whose Approve failed",
  );
  // A card whose run works: running.
  assert.equal(cardOf(src({ tickets: [t("running")], status: "running" }))?.status, "running");
  assert.equal(cardOf(src({ status: "starting" }))?.status, "running", "a run that is starting works");
  // A run that finished leaves no pi process behind, and the server calls that `stopped` too: it is the
  // resting state of every finished session, not a stuck card. Only a note, or a dead pi process, states Stopped.
  assert.equal(cardOf({ ...src({ tickets: [t("done")], status: "stopped" }), phase: "pr" })?.status, null, "a Review card that waits for Approve states nothing");
  assert.equal(cardOf({ ...src({ tickets: [t("done")], status: "stopped" }), phase: "ready" })?.status, null, "a card paused in Issues after its run states nothing");
  assert.equal(cardOf({ ...src({ status: "stopped" }), phase: "grill" })?.status, null, "no live run after a server restart states nothing");
  assert.equal(cardOf({ ...src({ status: "error" }), phase: "pr" })?.status, "stopped", "a pi process that died states Stopped, note or no note");
  // A card with nothing to state states nothing: an idle card with no note, and a Done card.
  assert.equal(cardOf(src({ status: "idle" }))?.status, null, "a card with no attention states nothing extra");
  assert.equal(cardOf(src({ status: "idle", tickets: [t("done")] }))?.status, null);
  assert.equal(
    cardOf({ ...src({ status: "stopped", tickets: [t("done")], doneAt: 1000 }), phase: "done" })?.status,
    null,
    "Done states no card status",
  );
  // An unclaimed card states nothing: it has no session.
  assert.equal(
    unclaimedCards([{ number: 12, title: "Add dark mode", url: "https://github.com/me/app/issues/12", openTickets: 0, hasParent: false }], [], "me/app")[0].status,
    null,
  );
});

test("columnCounts: a column states its cards and the attention in them, and a card with no attention states nothing extra", async () => {
  const { columnCounts } = await import("../../shared/board.ts");
  let n = 0;
  const card = (column: string, status: string | null) =>
    ({ id: `${column}-${++n}`, title: "T", column, tickets: { done: 0, total: 0 }, attention: null, status, pr: null, specRef: null, doneAt: null, specCard: false, ticketTags: [], subs: null }) as any;
  const counts = columnCounts([
    card("todo", null),
    card("issues", "waiting"),
    card("issues", null),
    card("doing", "blocked"),
    card("doing", "stopped"),
    card("doing", "running"),
    card("qa", "running"),
    card("review", "stopped"),
    card("review", "stopped"),
    card("done", null),
  ]);
  assert.deepEqual(counts, {
    todo: { total: 1, notes: [] },
    issues: { total: 2, notes: [{ status: "waiting", count: 1 }] },
    doing: { total: 3, notes: [{ status: "blocked", count: 1 }, { status: "stopped", count: 1 }] },
    qa: { total: 1, notes: [] },
    review: { total: 2, notes: [{ status: "stopped", count: 2 }] },
    done: { total: 1, notes: [] },
  }, "each column states its cards and what the user must look at in them: the status and its count, not a sentence");
  // A board with no cards states every column with a count of none.
  assert.deepEqual(columnCounts([]), {
    todo: { total: 0, notes: [] },
    issues: { total: 0, notes: [] },
    doing: { total: 0, notes: [] },
    qa: { total: 0, notes: [] },
    review: { total: 0, notes: [] },
    done: { total: 0, notes: [] },
  });
});

test("a direct card follows its PR: Review in phase pr, Done in phase done, Doing in every other phase", async () => {
  const { cardOf, sessionColumn } = await import("../../shared/board.ts");
  const session = (mode: string, phase: string, extra: Record<string, unknown> = {}) =>
    ({ id: "s1", title: "T", mode, phase, attention: null, prNumber: null, prUrl: null, specRef: null, tickets: [], ...extra }) as any;
  // A direct card sits in Doing in every phase but its last two: `pr` puts it in Review, `done` in Done.
  for (const phase of ["direct", "setup", "grill", "spec", "tickets", "ready", "implement", "review", "retro", "split", "no-such-phase"]) {
    assert.equal(sessionColumn("direct", phase), "doing", `a direct card in phase ${phase}`);
  }
  assert.equal(sessionColumn("direct", "pr"), "review");
  assert.equal(sessionColumn("direct", "done"), "done");
  // A pipeline card's column is unchanged.
  assert.equal(sessionColumn("pipeline", "setup"), "todo");
  assert.equal(sessionColumn("pipeline", "grill"), "todo");
  assert.equal(sessionColumn("pipeline", "spec"), "todo");
  assert.equal(sessionColumn("pipeline", "tickets"), "todo");
  assert.equal(sessionColumn("pipeline", "ready"), "issues");
  assert.equal(sessionColumn("pipeline", "implement"), "doing");
  assert.equal(sessionColumn("pipeline", "review"), "qa");
  assert.equal(sessionColumn("pipeline", "retro"), "qa");
  assert.equal(sessionColumn("pipeline", "pr"), "review");
  assert.equal(sessionColumn("pipeline", "done"), "done");
  assert.equal(sessionColumn("pipeline", "no-such-phase"), null);
  assert.equal(sessionColumn("pipeline", "direct"), null, "the direct phase has no pipeline column");
  assert.deepEqual(cardOf(session("direct", "direct")), {
    id: "s1",
    title: "T",
    column: "doing",
    tickets: { done: 0, total: 0 },
    attention: null,
    status: null,
    pr: null,
    specRef: null,
    doneAt: null,
    specCard: false,
    ticketTags: [], subs: null,
  });
  assert.equal(cardOf(session("direct", "setup"))?.column, "doing", "a direct session in setup is in Doing, not To do");
  // A direct card with a PR but not in phase `pr` (a session of an older database) is still in Doing.
  assert.equal(cardOf(session("direct", "direct", { prNumber: 7, prUrl: "https://github.com/me/app/pulls/7" }))?.column, "doing");
  // A direct card in phase `pr` is in Review, with its PR badge and no Done time yet.
  const review = cardOf(session("direct", "pr", { prNumber: 7, prUrl: "https://github.com/me/app/pulls/7" }));
  assert.equal(review?.column, "review");
  assert.deepEqual(review?.pr, { number: 7, url: "https://github.com/me/app/pulls/7", state: null });
  assert.equal(review?.doneAt, null, "a Review card has no Done time");
  // A direct card that reached Done carries its Done time, so Done lists it newest first.
  assert.equal(cardOf(session("direct", "done", { doneAt: 1000 }))?.column, "done");
  assert.equal(cardOf(session("direct", "done", { doneAt: 1000 }))?.doneAt, 1000);
  // A pipeline card keeps its phase's column through cardOf as well.
  assert.equal(cardOf(session("pipeline", "implement"))?.column, "doing");
});

test("a card carries its tickets' Ticket skill tag names: one entry per tagged ticket, in ticket order (issue #121)", async () => {
  const { cardOf } = await import("../../shared/board.ts");
  const card = cardOf({
    id: "s1",
    title: "T",
    mode: "pipeline",
    phase: "ready",
    attention: null,
    prNumber: null,
    prUrl: null,
    specRef: "https://github.com/me/app/issues/9",
    tickets: [
      { num: 1, status: "ready", trackerRef: "https://github.com/me/app/issues/10", skillTags: ["design-rules", "a11y-check"] },
      { num: 2, status: "done", trackerRef: "https://github.com/me/app/issues/11", skillTags: [] },
      { num: 3, status: "ready", trackerRef: null },
    ],
  } as any)!;
  // Only the ticket that carries tags has an entry, so a ticket sub-card states a chip only for it.
  assert.deepEqual(card.ticketTags, [{ num: 1, names: ["design-rules", "a11y-check"] }], "the names keep the ticket's own order");
  // Nothing else about the card changes: the tags are beside the ticket list, not instead of it.
  assert.deepEqual(card.tickets, { done: 1, total: 3 });
  assert.equal(card.column, "issues");
  assert.equal(card.specCard, true);

  // A card whose tickets carry no tags, or name no tag at all, carries no entry.
  const noTickets = { id: "s3", title: "T", mode: "pipeline", phase: "ready", attention: null, prNumber: null, prUrl: null, specRef: null, tickets: [] } as any;
  assert.deepEqual(cardOf(noTickets)!.ticketTags, []);
  assert.deepEqual(
    cardOf({
      id: "s2",
      title: "T",
      mode: "pipeline",
      phase: "ready",
      attention: null,
      prNumber: null,
      prUrl: null,
      specRef: null,
      tickets: [{ num: 1, status: "ready", trackerRef: null, skillTags: [] }],
    } as any)!.ticketTags,
    [],
  );
});

test("skillTagNames states each stored tag once, and a tag whose skill is gone names nothing (issue #121)", async () => {
  const { skillTagNames } = await import("../src/pipeline.ts");
  const names = (id: string) => ({ "s-design": "design-rules", "s-a11y": "a11y-check" })[id] ?? null;
  assert.deepEqual(skillTagNames(["s-design", "s-a11y"], names), ["design-rules", "a11y-check"]);
  assert.deepEqual(skillTagNames(["s-design", "s-design"], names), ["design-rules"], "each name is stated once");
  assert.deepEqual(skillTagNames(["s-design", "s-gone"], names), ["design-rules"], "a tag the library no longer holds names nothing");
  assert.deepEqual(skillTagNames([], names), []);
});

test("a ticket's tags are editable on a pipeline card that is not Done, and on no other card (issue #121)", async () => {
  const { canEditTicketTags } = await import("../../shared/board.ts");
  assert.equal(canEditTicketTags({ mode: "pipeline", phase: "ready" }), true, "the card sits in Issues, before the run");
  assert.equal(canEditTicketTags({ mode: "pipeline", phase: "implement" }), true, "the next ticket run reads the tags");
  assert.equal(canEditTicketTags({ mode: "pipeline", phase: "pr" }), true, "the card waits in Review for Approve");
  assert.equal(canEditTicketTags({ mode: "pipeline", phase: "done" }), false, "a Done card states its tags and sets no new one");
  assert.equal(canEditTicketTags({ mode: "direct", phase: "direct" }), false, "a direct session has no ticket to tag");
});

test("a card's whole-card actions follow its session: Approve with the PR, Abandon until Done", async () => {
  const { boardCardActions } = await import("../../shared/board.ts");
  const card = (column: string) => ({ column }) as any;
  const s = (mode: string, phase: string, extra: Record<string, unknown> = {}) =>
    ({ id: "s1", mode, phase, status: "idle", attention: null, pending: [], ...extra }) as any;

  // A direct card in Review is Approvable: its Review → Done drag merges its PR, as a spec card's does.
  assert.deepEqual(boardCardActions(card("review"), s("direct", "pr")), ["approve", "abandon"]);
  // A direct card in Doing has no PR yet, so there is nothing to approve; it can still be abandoned.
  for (const phase of ["direct", "setup", "implement"]) {
    assert.deepEqual(boardCardActions(card("doing"), s("direct", phase)), ["abandon"], `a direct card in phase ${phase}`);
  }
  // A direct card in Done is not abandoned: its merged PR and its record stay.
  assert.deepEqual(boardCardActions(card("done"), s("direct", "done")), []);
  // Stop, Retry and Answer are the pipeline card's controls. A direct card has no tickets to pause,
  // no review or retro to re-run, and it answers a decision in the card detail.
  assert.deepEqual(
    boardCardActions(
      card("doing"),
      s("direct", "implement", { status: "running", attention: "The run stopped", pending: [{ id: "r1", kind: "permission" }] }),
    ),
    ["abandon"],
  );
  // A card with no session (an unclaimed card, a done issue card) has no whole-card action.
  assert.deepEqual(boardCardActions(card("issues"), undefined), []);
  assert.deepEqual(boardCardActions(card("done"), undefined), []);
});

test("a pipeline card keeps Stop, Retry and Answer, and every session card gets them on its own card", async () => {
  const { boardCardActions } = await import("../../shared/board.ts");
  const card = (column: string) => ({ column }) as any;
  const s = (phase: string, extra: Record<string, unknown> = {}) =>
    ({ id: "s1", mode: "pipeline", phase, status: "idle", attention: null, pending: [], ...extra }) as any;

  // A ticket run going on can be stopped; a stopped or blocked one gets Retry instead.
  assert.deepEqual(boardCardActions(card("doing"), s("implement", { status: "running" })), ["stop", "abandon"]);
  assert.deepEqual(boardCardActions(card("doing"), s("implement", { status: "waiting" })), ["stop", "abandon"]);
  assert.deepEqual(boardCardActions(card("doing"), s("implement", { status: "error" })), ["abandon"]);
  assert.deepEqual(boardCardActions(card("qa"), s("review", { attention: "The review stopped" })), ["retry", "abandon"]);
  assert.deepEqual(boardCardActions(card("qa"), s("retro", { status: "running", attention: "The retro stopped" })), ["stop", "retry", "abandon"]);
  // Review is Approve: the card offers Approve before Abandon.
  assert.deepEqual(boardCardActions(card("review"), s("pr")), ["approve", "abandon"]);
  // A card that waits in Issues or in Done has no Stop, no Retry, and no Abandon once it is Done.
  assert.deepEqual(boardCardActions(card("issues"), s("ready")), ["abandon"]);
  assert.deepEqual(boardCardActions(card("done"), s("done")), []);

  // A decision or permission that waits on the user gets Answer; one still under the risk judge does not.
  assert.deepEqual(boardCardActions(card("doing"), s("implement", { pending: [{ id: "r1", kind: "decision" }] })), ["abandon", "answer"]);
  assert.deepEqual(
    boardCardActions(card("doing"), s("implement", { pending: [{ id: "r1", kind: "permission", judge: { state: "judging" } }] })),
    ["abandon"],
  );

  // The actions come from the session, not from being a spec card: a plain card (its only ticket is
  // its own issue) gets them on its card too, and a card with no session gets none.
  const plainInReview = { column: "review", specCard: false } as any;
  const specInReview = { column: "review", specCard: true } as any;
  assert.deepEqual(boardCardActions(plainInReview, s("pr")), boardCardActions(specInReview, s("pr")));
});

test("a drag from Review to Done is Approve for every card, the direct card included", async () => {
  const { isApproveMove } = await import("../../shared/board.ts");
  assert.equal(isApproveMove({ column: "review" }, "done"), true);
  // Every other drag of a Review card asks nothing: the server refuses these moves for a direct card.
  for (const column of ["todo", "issues", "doing", "qa", "review"]) {
    assert.equal(isApproveMove({ column: "review" }, column as any), false, `Review to ${column}`);
  }
  // A card in another column never approves on a drag.
  for (const column of ["todo", "issues", "doing", "qa", "done"]) {
    for (const to of ["todo", "issues", "doing", "qa", "review", "done"] as const) {
      if (column === "review") continue;
      assert.equal(isApproveMove({ column } as any, to), false, `${column} to ${to}`);
    }
  }
});

test("done cards: a merged card and the issues it closed sit in Done, newest first, and a done limit hides the older", async () => {
  const { boardCards, cardOf, doneIssueCards, limitDone } = await import("../../shared/board.ts");
  const doneSession = (id: string, doneAt: number) =>
    ({ id, title: "T", mode: "pipeline", phase: "done", attention: null, prNumber: null, prUrl: null, specRef: null, doneAt, tickets: [] }) as any;
  // cardOf carries when the card reached Done, for the board's Done order.
  assert.equal(cardOf(doneSession("s1", 1000))?.doneAt, 1000);
  assert.equal(cardOf({ ...doneSession("s2", 1), doneAt: null } as any)?.doneAt, null);
  // The issues a merged card closes are Done cards too: one per issue, with the time they closed.
  const issues = doneIssueCards([
    { number: 5, title: "A spec", url: "https://github.com/me/app/issues/5", closedAt: 2000 },
    { number: 7, title: "A ticket", url: "https://github.com/me/app/issues/7", closedAt: 500 },
  ]);
  assert.deepEqual(issues[0], {
    id: "issue:5",
    title: "A spec",
    column: "done",
    tickets: { done: 0, total: 0 },
    attention: null,
    status: null,
    pr: null,
    specRef: "https://github.com/me/app/issues/5",
    doneAt: 2000,
    specCard: false,
    ticketTags: [], subs: null,
  });
  // In Done, the newest card sits first: the issue card, then the session card, then the older issue card.
  assert.deepEqual(boardCards([doneSession("s1", 1000)], issues).map((c) => c.id), ["issue:5", "s1", "issue:7"]);
  // A done limit hides the oldest Done cards, session and issue alike.
  const limited = limitDone(boardCards([doneSession("s1", 1000)], issues), 2);
  assert.deepEqual(limited.cards.map((c) => c.id), ["issue:5", "s1"]);
  assert.equal(limited.doneHidden, 1);
});

test("done issues group: hidden under a listed session, nested under a done spec, flat when the parent or session is gone", async () => {
  const { doneIssueCards } = await import("../../shared/board.ts");
  const issue = (n: number, extra: Record<string, unknown> = {}) => ({
    number: n,
    title: `I${n}`,
    url: `https://github.com/me/app/issues/${n}`,
    closedAt: 1000 + n,
    ...extra,
  });
  const cards = doneIssueCards(
    [
      issue(1, { sessionId: "s1" }), // its closing session is on the board: not a card
      issue(2), // a done spec with no session of its own
      issue(3, { parent: 2 }), // a ticket of that spec
      issue(4, { parent: 9 }), // a parent that is not a done issue here
      issue(5, { sessionId: "s2" }), // a closing session the board does not list
      issue(6), // an old row: no parent, no session
      issue(7, { parent: 1 }), // a parent hidden by the listed session
    ],
    ["s1"],
  );
  assert.deepEqual(cards.map((c) => c.id), ["issue:2", "issue:4", "issue:5", "issue:6", "issue:7"]);
  const specCard = cards.find((c) => c.id === "issue:2")!;
  assert.equal(specCard.specCard, true, "a done spec with recorded sub-issues is a spec card");
  assert.deepEqual(specCard.subs, [{ number: 3, title: "I3", url: "https://github.com/me/app/issues/3", notPlanned: false }]);
  for (const id of ["issue:4", "issue:5", "issue:6", "issue:7"]) {
    const c = cards.find((x) => x.id === id)!;
    assert.equal(c.specCard, false, `${id} has no sub-issues`);
    assert.equal(c.subs, null, `${id} carries no subs`);
  }
  // notPlanned rides on the sub-cards.
  const planned = doneIssueCards([issue(2), issue(3, { parent: 2, notPlanned: true })]);
  assert.deepEqual(planned[0].subs, [{ number: 3, title: "I3", url: "https://github.com/me/app/issues/3", notPlanned: true }]);
  // No listed session: every done issue is a card of its own, still grouped by parent.
  assert.deepEqual(doneIssueCards([issue(2), issue(3, { parent: 2 })]).map((c) => c.id), ["issue:2"]);
});

test("isPlainUnclaimedCard follows the tickets count, not the column", async () => {
  const { isPlainUnclaimedCard } = await import("../../shared/board.ts");
  const card = (id: string, total: number) => ({ id, column: "issues" as const, tickets: { done: 0, total } });
  assert.equal(isPlainUnclaimedCard(card("issue:1", 0)), true, "an unclaimed issue with no tickets is plain");
  assert.equal(isPlainUnclaimedCard(card("issue:5", 2)), false, "an unclaimed issue with open tickets is a spec card");
  assert.equal(isPlainUnclaimedCard({ id: "some-session", column: "issues" as const, tickets: { done: 0, total: 0 } }), false, "a session card is never plain");
});

test("ref labels: an issue ref that names a repo keeps the repo's name, one that does not is #n, a file ref is its file name", async () => {
  const { refLabel } = await import("../../shared/board.ts");
  assert.equal(refLabel("me/app#12"), "app#12");
  assert.equal(refLabel("https://github.com/me/app/issues/12"), "app#12");
  assert.equal(refLabel("#12"), "#12");
  assert.equal(refLabel("12"), "#12");
  assert.equal(refLabel(".scratch/greeting/tickets/01-hello.md"), "01-hello.md");
});

test("the resolved-conflict note the server writes is the one the UI shows as resolved", async () => {
  const { isResolvedNote, resolvedNote } = await import("../../shared/board.ts");
  assert.ok(isResolvedNote(resolvedNote("main")));
  assert.ok(isResolvedNote(resolvedNote("develop", "kept both sides' lines in work.txt")));
  assert.ok(!isResolvedNote("The merge conflict was not resolved: the run was stopped. Resolve it on the branch, then approve again."));
  assert.ok(!isResolvedNote("The merge conflict is resolved, but the push failed: no network. Push the branch, then approve again."));
  assert.ok(!isResolvedNote(null));
});

test("requireTrackedRepo resolves tracked repos and rejects the rest", () => {
  const db = tmpDb();
  db.prepare("INSERT INTO repos (id, owner, name, default_branch, private, added_at) VALUES ('me/app','me','app','main',1,0)").run();
  assert.equal(requireTrackedRepo(db, "me/app").name, "app");
  let err: unknown;
  try {
    requireTrackedRepo(db, "other/repo");
  } catch (e) {
    err = e;
  }
  assert.ok(err instanceof Error);
  assert.equal((err as { status: number }).status, 404);
  assert.match((err as Error).message, /Unknown repo other\/repo/);
});

test("old databases gain the pipeline columns", async () => {
  const { DatabaseSync } = await import("node:sqlite");
  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "wb-mig-")), "old.db");
  const old = new DatabaseSync(file);
  old.exec(
    "CREATE TABLE sessions (id TEXT PRIMARY KEY, repo_id TEXT NOT NULL, title TEXT NOT NULL, branch TEXT NOT NULL, base_branch TEXT NOT NULL, worktree TEXT NOT NULL, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, pr_number INTEGER, pr_url TEXT, held_prompt TEXT, archived INTEGER NOT NULL DEFAULT 0)",
  );
  old.exec(
    "CREATE TABLE tickets (session_id TEXT NOT NULL, num INTEGER NOT NULL, title TEXT NOT NULL, body TEXT NOT NULL, blocked_by TEXT NOT NULL DEFAULT '[]', tracker_ref TEXT, status TEXT NOT NULL DEFAULT 'ready', note TEXT, run_id TEXT, started_at INTEGER, finished_at INTEGER, PRIMARY KEY (session_id, num))",
  );
  old.prepare("INSERT INTO sessions (id, repo_id, title, branch, base_branch, worktree, created_at, updated_at) VALUES ('s','r','t','b','main','/w',0,0)").run();
  old.prepare("INSERT INTO tickets (session_id, num, title, body) VALUES ('s',1,'T','b')").run();
  old.close();
  const db = openDb(file);
  const row = db.prepare("SELECT mode, phase, active_run, attention, issue_ref, auto_approve, typesafe_skill, retro_run FROM sessions").get() as any;
  // auto_approve null: existing sessions inherit the global switch; and they have no TypeSafe skill.
  assert.deepEqual({ ...row }, { mode: "direct", phase: "direct", active_run: null, attention: null, issue_ref: null, auto_approve: null, typesafe_skill: 0, retro_run: null });
  // The stop-rule and rescue columns land on old tickets rows the same way.
  const trow = db.prepare("SELECT start_commit, stop_reason, rescue_run_id, diagnosis, fix_run_id, rescue_state FROM tickets").get() as any;
  assert.deepEqual({ ...trow }, { start_commit: null, stop_reason: null, rescue_run_id: null, diagnosis: null, fix_run_id: null, rescue_state: null });
  // The auto-approve audit trail's table is created too.
  db.prepare("INSERT INTO auto_decisions (session_id, run_id, request_id, event, created_at) VALUES ('s', 's', 'r1', '{}', 0)").run();
  assert.equal((db.prepare("SELECT COUNT(*) AS n FROM auto_decisions").get() as any).n, 1);
});

test("old databases gain the issues_done columns; a done issue records its parent and closing session", async () => {
  const { DatabaseSync } = await import("node:sqlite");
  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "wb-mig-")), "old.db");
  const old = new DatabaseSync(file);
  old.exec(
    "CREATE TABLE issues_done (repo_id TEXT NOT NULL, number INTEGER NOT NULL, title TEXT NOT NULL, url TEXT NOT NULL, closed_at INTEGER NOT NULL, PRIMARY KEY (repo_id, number))",
  );
  old.prepare("INSERT INTO issues_done (repo_id, number, title, url, closed_at) VALUES ('r', 1, 'Old', 'https://x/1', 100)").run();
  old.close();
  const db = openDb(file);
  const oldRow = db.prepare("SELECT parent, session_id, not_planned FROM issues_done WHERE number = 1").get() as any;
  assert.deepEqual({ ...oldRow }, { parent: null, session_id: null, not_planned: 0 }, "an old row has no parent, no session and is not not-planned");
  const { recordIssueDone, doneIssuesOf } = await import("../src/db.ts");
  recordIssueDone(db, "r", 2, "A ticket", "https://x/2", 200, { parent: 1, sessionId: "s9", notPlanned: true });
  recordIssueDone(db, "r", 3, "A spec", "https://x/3", 300, { sessionId: "s9" });
  assert.deepEqual(doneIssuesOf(db, "r"), [
    { number: 1, title: "Old", url: "https://x/1", closedAt: 100, parent: null, sessionId: null, notPlanned: false },
    { number: 2, title: "A ticket", url: "https://x/2", closedAt: 200, parent: 1, sessionId: "s9", notPlanned: true },
    { number: 3, title: "A spec", url: "https://x/3", closedAt: 300, parent: null, sessionId: "s9", notPlanned: false },
  ]);
});

test("an older repos table gains the setup_state column on open", async () => {
  const { DatabaseSync } = await import("node:sqlite");
  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "wb-mig-")), "old.db");
  // The repos table as it was before the setup record: no setup_state, one repo in it.
  const old = new DatabaseSync(file);
  old.exec("CREATE TABLE repos (id TEXT PRIMARY KEY, owner TEXT NOT NULL, name TEXT NOT NULL, default_branch TEXT NOT NULL, private INTEGER NOT NULL DEFAULT 1, added_at INTEGER NOT NULL);");
  old.prepare("INSERT INTO repos (id, owner, name, default_branch, private, added_at) VALUES ('me/old','me','old','main',1,0)").run();
  old.close();
  const db = openDb(file);
  const cols = (db.prepare("PRAGMA table_info(repos)").all() as { name: string }[]).map((c) => c.name);
  assert.ok(cols.includes("setup_state"), `the repos table has ${cols.join(", ")}`);
  // The repo from before the record has nothing recorded, so its first read gets the one marker check.
  assert.equal(recordedSetupState(db, "me/old"), null);
});

test("an older repos table gains the setup_session column, which holds the session setting the repo up", async () => {
  const { DatabaseSync } = await import("node:sqlite");
  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "wb-mig-")), "old.db");
  const old = new DatabaseSync(file);
  // The repos table as it was before the setup session was recorded: no setup_session, one repo in it.
  old.exec("CREATE TABLE repos (id TEXT PRIMARY KEY, owner TEXT NOT NULL, name TEXT NOT NULL, default_branch TEXT NOT NULL, private INTEGER NOT NULL DEFAULT 1, added_at INTEGER NOT NULL, setup_state TEXT);");
  old.prepare("INSERT INTO repos (id, owner, name, default_branch, private, added_at, setup_state) VALUES ('me/old','me','old','main',1,0,'not_set_up')").run();
  old.close();
  const db = openDb(file);
  const cols = (db.prepare("PRAGMA table_info(repos)").all() as { name: string }[]).map((c) => c.name);
  assert.ok(cols.includes("setup_session"), `the repos table has ${cols.join(", ")}`);
  // A repo from before the record has no setup session, and its row keeps its recorded setup state.
  assert.deepEqual(
    { ...(db.prepare("SELECT setup_session, setup_state FROM repos WHERE id = 'me/old'").get() as any) },
    { setup_session: null, setup_state: "not_set_up" },
  );
  // The column takes a session id: the repo records the one session that sets it up.
  db.prepare("UPDATE repos SET setup_session = 's1' WHERE id = 'me/old'").run();
  assert.equal((db.prepare("SELECT setup_session FROM repos WHERE id = 'me/old'").get() as any).setup_session, "s1");
});

test("a session's setup run comes from the repo's record, and only a repo with no record gets a marker check", () => {
  const db = tmpDb();
  const insert = db.prepare("INSERT INTO repos (id, owner, name, default_branch, private, added_at, setup_state) VALUES (?, 'me', ?, 'main', 1, 0, ?)");
  insert.run("me/set-up", "set-up", "set_up");
  insert.run("me/not-set-up", "not-set-up", "not_set_up");
  insert.run("me/unrecorded", "unrecorded", null);
  // Two worktrees that disagree with the records: one carries the setup marker, one does not.
  const noMarker = fs.mkdtempSync(path.join(os.tmpdir(), "wb-wt-"));
  const withMarker = fs.mkdtempSync(path.join(os.tmpdir(), "wb-wt-"));
  fs.mkdirSync(path.join(withMarker, path.dirname(SETUP_MARKER)), { recursive: true });
  fs.writeFileSync(path.join(withMarker, SETUP_MARKER), ISSUE_TRACKER_DOC);

  // Count the marker reads worktreeNeedsSetup makes: fs.existsSync on the marker path.
  const isThere = fs.existsSync;
  const markerChecks: string[] = [];
  mock.method(fs, "existsSync", (p: string | URL) => {
    if (String(p).endsWith(SETUP_MARKER)) markerChecks.push(String(p));
    return isThere(p);
  });
  try {
    assert.equal(needsSetupRun(db, "me/set-up", noMarker), false, "a repo recorded as set up runs no setup, even where its worktree lacks the marker");
    assert.equal(needsSetupRun(db, "me/not-set-up", withMarker), true, "a repo recorded as not set up runs it, even where its worktree carries the marker");
    assert.deepEqual(markerChecks, [], "a repo with a record gets no marker check at all: the record answers");
    assert.equal(needsSetupRun(db, "me/unrecorded", noMarker), true, "no record: the worktree check answers, and the marker is missing");
    assert.equal(markerChecks.length, 1, "one marker check for a repo with no record");
    assert.equal(needsSetupRun(db, "me/unrecorded", withMarker), false, "no record: the marker in the fresh worktree answers");
    assert.equal(markerChecks.length, 2, "one check per worktree, and never more");
    assert.equal(recordedSetupState(db, "me/unrecorded"), null, "the worktree check records nothing: only the add-time check and a landed setup push write the record");
  } finally {
    mock.restoreAll();
  }
});

test("old done pipeline rows with a PR number open as pr, once", async () => {
  const { DatabaseSync } = await import("node:sqlite");
  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "wb-mig-")), "old.db");
  const old = new DatabaseSync(file);
  old.exec(
    "CREATE TABLE sessions (id TEXT PRIMARY KEY, repo_id TEXT NOT NULL, title TEXT NOT NULL, branch TEXT NOT NULL, base_branch TEXT NOT NULL, worktree TEXT NOT NULL, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, pr_number INTEGER, pr_url TEXT, held_prompt TEXT, archived INTEGER NOT NULL DEFAULT 0, mode TEXT NOT NULL DEFAULT 'direct', phase TEXT NOT NULL DEFAULT 'direct')",
  );
  const add = old.prepare("INSERT INTO sessions (id, repo_id, title, branch, base_branch, worktree, created_at, updated_at, pr_number, mode, phase) VALUES (?, 'r', 't', 'b', 'main', '/w', 0, 0, ?, ?, ?)");
  add.run("reviewed-with-pr", 4, "pipeline", "done");
  add.run("reviewed-no-pr", null, "pipeline", "done");
  add.run("implementing", 5, "pipeline", "implement");
  add.run("direct", 6, "direct", "direct");
  old.close();
  const phases = (db: ReturnType<typeof openDb>) =>
    Object.fromEntries((db.prepare("SELECT id, phase FROM sessions ORDER BY id").all() as any[]).map((r) => [r.id, r.phase]));
  const db = openDb(file);
  assert.deepEqual(phases(db), { "reviewed-with-pr": "pr", "reviewed-no-pr": "done", implementing: "implement", direct: "direct" });
  // `done` now means merged: a later merge is not turned back into `pr` on the next open.
  db.prepare("UPDATE sessions SET phase = 'done' WHERE id = 'reviewed-with-pr'").run();
  db.close();
  assert.equal(phases(openDb(file))["reviewed-with-pr"], "done");
});

test("README documents the issues feature for a fresh setup", () => {
  const readme = fs.readFileSync(new URL("../../README.md", import.meta.url), "utf8");
  const section = (title: string) => {
    const i = readme.indexOf(`## ${title}`);
    assert.ok(i >= 0, `README has a "${title}" section`);
    const rest = readme.slice(i);
    const j = rest.indexOf("\n## ", 1);
    return rest.slice(0, j === -1 ? undefined : j);
  };

  // Fresh setup: the PAT instructions list an Issues read scope, and not Issues write (the feature posts no comments).
  const token = section("Deploy").split("\n").find((l) => l.includes("GITHUB_TOKEN"));
  assert.ok(token, "token instructions line");
  assert.ok(token!.includes("Issues"), "token instructions mention the Issues scope");
  const clause = token!.slice(token!.indexOf("Issues")).split(/[.;]/)[0];
  assert.match(clause, /read/i);
  assert.doesNotMatch(clause, /write/i);

  // Features: a spec issue with open tickets shows as an unclaimed card; its drags solve or rework it.
  const features = section("What you get");
  assert.match(features, /unclaimed card/i);
  assert.match(features, /ticket sub-issues/);
  assert.match(features, /Doing/);
  assert.match(features, /To do/);
  // Solve flow: the PR closes the spec issue and every ticket issue.
  assert.match(features, /closes the spec issue/i);
});

test("every pipeline prompt starts with a /skill: command pi will expand", async () => {
  const p = await import("../src/pipeline.ts");
  const t = { num: 1, title: "T", body: "b", blockedBy: [], trackerRef: null, status: "ready", note: null, runId: null } as any;
  for (const prompt of [p.grillPrompt("task"), p.specPrompt(), p.ticketsPrompt(null, 131072), p.ticketsPrompt("#4", 131072), p.implementPrompt(t, null, null, []), p.reviewPrompt("main", null, null, [t]), p.reworkPrompt("#4"), p.reworkPrompt(null), p.mergePrompt("main", "PR #1 has a merge conflict with main", ["a.txt"]), p.splitPrompt("https://github.com/a/b/issues/5", 131072)]) {
    // pi needs an argument after the skill name on the first line.
    assert.ok(p.isSkillCall(prompt), prompt.split("\n")[0]);
  }
});

test("isSkillCall tells a full skill call from a bare task, so a held prompt is wrapped once", async () => {
  const { isSkillCall, grillPrompt } = await import("../src/pipeline.ts");
  assert.ok(isSkillCall("/skill:grill-with-docs Issue #3: Fix it"), "a skill call with its argument");
  assert.ok(isSkillCall(grillPrompt("task")), "a pipeline grill prompt is one");
  assert.ok(!isSkillCall("Fix the login crash"), "a bare task needs the grill wrapper");
  assert.ok(!isSkillCall("/skill:nocommand"), "a skill name with no argument is no call pi expands");
  assert.ok(!isSkillCall("read /skill:grill-with-docs in the docs"), "a call named inside the text is not the prompt's own");
});

test("the split prompt breaks the issue into sub-issues with blocking edges, and leaves the issue itself untouched", async () => {
  const { splitPrompt } = await import("../src/pipeline.ts");
  const prompt = splitPrompt("https://github.com/a/b/issues/5", 131072);
  assert.match(prompt, /^\/skill:to-tickets /);
  assert.ok(prompt.includes("https://github.com/a/b/issues/5"), "names the issue URL");
  assert.match(prompt, /sub-issue/i, "publishes the tickets as sub-issues of the issue");
  assert.match(prompt, /blocking/i, "keeps the tickets' blocking edges");
  assert.match(prompt, /ask_user/, "asks the user to approve the breakdown");
  assert.match(prompt, /record_tickets/, "records every ticket with its tracker ref");
  assert.match(prompt, /do not (change|close).*the issue itself/i, "does not change or close the issue itself");
});

test("the tickets and split prompts size every ticket to the model's context window", async () => {
  const { ticketsPrompt, splitPrompt, START_PLANS } = await import("../src/pipeline.ts");
  const seed = { spec: { number: 3, title: "A plain issue", body: "Fix it", htmlUrl: "https://github.com/a/b/issues/3", hasParent: false }, subIssues: [] };
  for (const prompt of [ticketsPrompt("#4", 131072), splitPrompt("https://github.com/a/b/issues/5", 131072), START_PLANS.split.held!(seed, 131072)]) {
    assert.match(prompt, /context window is 128K tokens/, "names the window");
    assert.match(prompt, /about half of the window \(64K tokens\)/, "budgets each ticket's run to half of it");
    assert.match(prompt, /Split a ticket that is too big/, "splits a ticket that does not fit");
  }
  assert.match(ticketsPrompt(null, 262144), /context window is 256K tokens/, "follows the Model settings value");
});

test("the card starts pick phase, tickets, held prompt and spec in one table", async () => {
  const { START_PLANS, isStartFrom, isSkillCall, ticketFromIssue } = await import("../src/pipeline.ts");
  assert.deepEqual(Object.keys(START_PLANS).sort(), ["grill", "issue", "spec", "split", "tickets"]);
  assert.ok(isStartFrom("split"), "names the six starts");
  assert.ok(isStartFrom("grill"), "Grill is one of them");
  assert.ok(!isStartFrom(null));
  assert.ok(!isStartFrom(3));
  assert.equal(START_PLANS.tickets.phase, "implement", "Solve all starts at the tickets");
  assert.equal(START_PLANS.issue.phase, "implement", "Solve starts at the one ticket");
  assert.equal(START_PLANS.split.phase, "tickets", "Split starts at the to-tickets run");
  assert.equal(START_PLANS.spec.phase, "grill", "rework starts at the grill");
  assert.equal(START_PLANS.tickets.needsSubIssues, true, "Solve all needs the sub-issue tickets");
  assert.equal(START_PLANS.spec.needsSubIssues, true, "rework needs the sub-issue tickets");
  assert.equal(START_PLANS.issue.needsSubIssues, false, "Solve refuses a spec issue");
  assert.equal(START_PLANS.split.needsSubIssues, false, "Split refuses a spec issue");
  const seed = { spec: { number: 3, title: "A plain issue", body: "Fix it", htmlUrl: "https://github.com/a/b/issues/3", hasParent: false }, subIssues: [] };
  assert.deepEqual(START_PLANS.issue.tickets!(seed), ticketFromIssue(seed.spec), "Solve records the issue as its only ticket");
  assert.ok(START_PLANS.split.held!(seed, 131072).includes("https://github.com/a/b/issues/3"), "Split holds the split prompt");
  assert.ok(START_PLANS.spec.held!(seed, 131072).startsWith("/skill:grill-with-docs"), "rework holds the rework prompt");
  assert.ok(START_PLANS.tickets.tickets, "Solve all derives its tickets from the sub-issues");
  assert.equal(START_PLANS.split.spec, true, "a split takes the issue body as its spec");
  assert.equal(START_PLANS.spec.spec, false, "a rework re-saves its spec in the to-spec step");
  assert.equal(START_PLANS.grill.spec, false, "a grill writes its spec; the issue body is not it");
  // Every held prompt is a full skill call, so setup releases it as it is: see releaseHeld.
  for (const [name, plan] of Object.entries(START_PLANS)) {
    if (plan.held) assert.ok(isSkillCall(plan.held!(seed)), `${name} holds a full skill call`);
  }
});

test("the grill start grills a plain issue from its title, body and URL, and records no tickets", async () => {
  const { START_PLANS, grillIssuePrompt, isSkillCall } = await import("../src/pipeline.ts");
  const seed = {
    spec: { number: 3, title: "Fix login crash", body: "The app crashes when the login page is reloaded.", htmlUrl: "https://github.com/a/b/issues/3", hasParent: false },
    subIssues: [],
  } as any;
  // The plan: grill, on a plain issue, with nothing recorded yet.
  assert.equal(START_PLANS.grill.phase, "grill", "the card starts at grill");
  assert.equal(START_PLANS.grill.needsSubIssues, false, "Grill refuses a spec issue");
  assert.equal(START_PLANS.grill.tickets, undefined, "no tickets until the breakdown");
  assert.equal(START_PLANS.grill.specRefFromSeed, false, "the issue is the origin, not the spec");

  // The prompt: grill-with-docs on the issue's own words.
  const prompt = START_PLANS.grill.held!(seed);
  assert.equal(prompt, grillIssuePrompt(seed.spec));
  assert.match(prompt.split("\n")[0], /^\/skill:grill-with-docs \S/, "pi expands the skill");
  assert.ok(isSkillCall(prompt), "a full skill call: setup releases it without wrapping it again");
  assert.ok(prompt.includes("Fix login crash"), "the issue's title");
  assert.ok(prompt.includes("The app crashes when the login page is reloaded."), "the issue's body");
  assert.ok(prompt.includes("https://github.com/a/b/issues/3"), "the issue's URL");
  assert.match(prompt, /save_grill_summary/, "ends with the agreed decisions");
  // A grill names its issue, so the PR closes it.
  assert.match(prompt, /#3/);
});

test("the glossary records the board's columns and card actions", () => {
  const glossary = fs.readFileSync(new URL("../../GLOSSARY.md", import.meta.url), "utf8");
  for (const term of ["To do", "Unclaimed card", "Solve", "Split", "Grill"]) {
    assert.match(glossary, new RegExp(`\\*\\*${term}\\*\\*:`), `glossary defines ${term}`);
  }
  assert.match(glossary, /\*\*Issues\*\* \(column\):/);
  assert.match(glossary, /\*\*Card\*\*:/);
  assert.match(glossary, /\*\*Card status\*\*:/, "the card's live status is a term entry");
  assert.match(glossary, /A run that only finished states nothing/, "the term entry names the resting state as no status: cardStatus follows it");
  assert.match(
    glossary,
    /\*\*Split\*\*:\nBreaking a plain issue into ticket sub-issues with `to-tickets`, so it becomes a spec issue that waits for Solve all\./,
    "Split is a term entry, not only the drag-relationship mention",
  );
  assert.match(
    glossary,
    /\*\*Grill\*\*:\nA plain issue card's action that starts the pipeline on it with grill-with-docs\./,
    "Grill is a term entry",
  );
});

test("glossary and ADR 0003 record the stop-rule, rescue and retro vocabulary", () => {
  const glossary = fs.readFileSync(new URL("../../GLOSSARY.md", import.meta.url), "utf8");
  for (const term of ["Stop rule", "Rescue run", "Fix run", "Retro run"]) {
    assert.match(glossary, new RegExp(`\\*\\*${term}\\*\\*:`), `glossary defines ${term}`);
  }
  // The relationship: the Reviewer's settings drive the Reviewer, rescue and retro runs.
  assert.match(glossary, /an empty Reviewer model turns all three off/i);
  // The Phase union puts retro between review and pr (then done), server and web.
  assert.match(fs.readFileSync(new URL("../src/pipeline.ts", import.meta.url), "utf8"), /"review" \| "retro" \| "pr" \| "done"/);
  assert.match(fs.readFileSync(new URL("../../web/src/types.ts", import.meta.url), "utf8"), /"review" \| "retro" \| "pr" \| "done"/);
  const adrs = fs.readdirSync(new URL("../../docs/adr", import.meta.url));
  const file = adrs.find((f) => f.startsWith("0003-"));
  assert.ok(file, "ADR 0003 exists");
  const adr = fs.readFileSync(new URL(`../../docs/adr/${file}`, import.meta.url), "utf8");
  assert.match(adr, /localhost proxy/i, "the proxy decision");
  assert.match(adr, /key in the rescue run/i, "the considered alternative: the key in the rescue run's environment");
  assert.match(adr, /process\.env/i, "the rejection reason: the rescue agent can read process.env");
  assert.match(adr, /curl/i, "the rejection reason: approval rules gate only curl and wget");
});

test("auto-approve settings: off by default, validated on save", () => {
  const db = tmpDb();
  const s = getAutoApproveSettings(db);
  assert.equal(s.enabled, false);
  // An empty URL and an empty model are the hosted Jev defaults: an API key is the only input.
  assert.deepEqual(s.judge, { kind: "jev", baseUrl: "", model: "", protocol: "systemone", yesAbove: 0.7, noBelow: 0.3 });
  const judge = (patch: Record<string, unknown>) => ({ judge: { ...getAutoApproveSettings(db).judge, ...patch } }) as any;
  for (const baseUrl of ["ftp://x", ["https://j.example/v1"], 42]) assert.throws(() => saveAutoApproveSettings(db, judge({ baseUrl })), /judge URL/);
  for (const model of [7, null, {}]) assert.throws(() => saveAutoApproveSettings(db, judge({ model })), /model/);
  // Both overrides may be empty for the Jev kind; only a local judge must name a model id, because
  // it runs on the agent's own endpoint and has no default to fall back on.
  assert.equal(saveAutoApproveSettings(db, judge({ baseUrl: "", model: "" })).judge.model, "");
  for (const model of ["", "  "]) assert.throws(() => saveAutoApproveSettings(db, judge({ kind: "local", model })), /model/);
  assert.throws(() => saveAutoApproveSettings(db, judge({ protocol: "grpc" })), /protocol/);
  for (const [noBelow, yesAbove] of [[0, 0.7], [0.3, 1], [0.7, 0.3], [0.5, 0.5], [Number.NaN, 0.7], ["0.3", 0.7]]) {
    assert.throws(() => saveAutoApproveSettings(db, judge({ noBelow, yesAbove })), /cut-off/);
  }
  assert.equal(saveAutoApproveSettings(db, judge({ noBelow: 0.01, yesAbove: 0.99 })).judge.yesAbove, 0.99);
  saveAutoApproveSettings(db, { enabled: true });
  assert.equal(getAutoApproveSettings(db).judge.yesAbove, 0.99, "saving only the switch keeps the judge");
  for (const enabled of ["false", 0, 1, null]) {
    assert.throws(() => saveAutoApproveSettings(db, { enabled } as any), /on or off/);
  }
  assert.equal(getAutoApproveSettings(db).enabled, true, "a rejected save changes nothing");
  saveAutoApproveSettings(db, judge({ extra: "x" }));
  assert.deepEqual(Object.keys(getAutoApproveSettings(db).judge).sort(), ["baseUrl", "kind", "model", "noBelow", "protocol", "yesAbove"]);
});

test("a stored auto-approve switch that is not exactly true reads as off", () => {
  const db = tmpDb();
  for (const enabled of ["false", "true", 1]) {
    db.prepare("INSERT INTO settings (key, value) VALUES ('autoApprove', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value").run(JSON.stringify({ enabled }));
    assert.equal(getAutoApproveSettings(db).enabled, false, JSON.stringify(enabled));
  }
});

test("the judge token is write-only and never reaches a pi environment", () => {
  const db = tmpDb();
  const store = new SecretStore(db, "test-master-key-0123456789");
  store.set("global", "OTHER", "x");
  saveAutoApproveKey(store, { key: "judgeToken", value: "  jev-very-secret  ", baseUrl: "https://api.typesafe.ai/v1" });
  assert.equal(savedJudgeToken(store).judgeToken, "jev-very-secret");
  assert.equal(savedJudgeToken(store).tokenOrigin, "https://api.typesafe.ai", "the token is bound to the origin it was saved for");
  assert.ok(!JSON.stringify(store.envFor()).includes("jev-very-secret"));
  assert.ok(!JSON.stringify(store.envFor("me/app")).includes("jev-very-secret"));
  const view = autoApproveView(db, store);
  assert.equal(view.keys.judgeToken, true);
  assert.equal(view.keys.tokenOrigin, "https://api.typesafe.ai");
  assert.ok(!JSON.stringify(view).includes("jev-very-secret"));
  const url = "https://api.typesafe.ai/v1";
  for (const bad of [
    { key: "masterKey", value: "x", baseUrl: url },
    { key: "judgeToken", value: "", baseUrl: url },
    { key: "judgeToken", value: "  ", baseUrl: url },
    { key: "judgeToken", value: 5, baseUrl: url },
    { key: "judgeToken", value: "t", baseUrl: "ftp://x" },
    { key: "judgeToken", value: "t", baseUrl: "https://" },
    { key: "judgeToken", value: "t", baseUrl: "https://my host/v1" },
  ]) {
    assert.throws(() => saveAutoApproveKey(store, bad), (e: any) => e.status === 400, JSON.stringify(bad));
  }
  assert.deepEqual(savedJudgeToken(store), { judgeToken: "jev-very-secret", tokenOrigin: "https://api.typesafe.ai" }, "a refused save changes nothing");

  // No URL beside the key, or an empty one, means TypeSafe's hosted API: the Jev judge needs only
  // the key, and that origin stays the one place the key is ever sent.
  saveAutoApproveKey(store, { key: "judgeToken", value: "hosted-key" });
  assert.deepEqual(savedJudgeToken(store), { judgeToken: "hosted-key", tokenOrigin: "https://api.typesafe.ai" }, "no URL binds the key to the hosted API");
  saveAutoApproveKey(store, { key: "judgeToken", value: "hosted-key-2", baseUrl: "" });
  assert.deepEqual(savedJudgeToken(store), { judgeToken: "hosted-key-2", tokenOrigin: "https://api.typesafe.ai" }, "an empty URL means the same");

  saveAutoApproveKey(store, { key: "judgeToken", value: null });
  assert.equal(autoApproveView(db, store).keys.judgeToken, false);
  assert.deepEqual(store.list("wb:auto-approve"), [], "removing the token leaves nothing behind");
});

test("reviewer settings validate and keep their shape", () => {
  const db = tmpDb();
  const defaults = getAutoApproveSettings(db);
  assert.deepEqual(defaults.reviewer, { provider: "anthropic", baseUrl: "https://api.anthropic.com", model: "" });
  const rev = (patch: Record<string, unknown>) => ({ reviewer: { ...getAutoApproveSettings(db).reviewer, ...patch } }) as any;
  for (const provider of ["google", 7, ""]) assert.throws(() => saveAutoApproveSettings(db, rev({ provider })), /provider/);
  for (const baseUrl of ["ftp://x", 42, "https://", ""]) assert.throws(() => saveAutoApproveSettings(db, rev({ baseUrl })), /URL/);
  for (const model of [7, null]) assert.throws(() => saveAutoApproveSettings(db, rev({ model })), /model/);
  const saved = saveAutoApproveSettings(db, rev({ provider: "openai", baseUrl: "https://api.openai.com/v1", model: "gpt-mock", extra: "x" }));
  assert.deepEqual(saved.reviewer, { provider: "openai", baseUrl: "https://api.openai.com/v1", model: "gpt-mock" });
  const judge = saved.judge;
  assert.deepEqual(saveAutoApproveSettings(db, { enabled: true }).reviewer, saved.reviewer, "saving only the switch keeps the reviewer");
  assert.deepEqual(saveAutoApproveSettings(db, { enabled: true }).judge, judge);
});

test("Save with an empty reviewer model turns the reviewer off and keeps the switch usable", async () => {
  const db = tmpDb();
  const store = new SecretStore(db, "test-master-key-0123456789");
  const judge = getAutoApproveSettings(db).judge;
  const reviewer = { provider: "anthropic" as const, baseUrl: "https://api.anthropic.com", model: "" };
  // Settings → Save always sends the reviewer fields, also when no reviewer is set up.
  const on = await configureAutoApprove(db, store, { enabled: true, judge, reviewer });
  assert.equal(on.enabled, true);
  assert.deepEqual(on.reviewer, reviewer);
  const off = await configureAutoApprove(db, store, { enabled: false, judge, reviewer: { ...reviewer, model: "  " } });
  assert.equal(off.enabled, false);
  assert.equal(off.reviewer.model, "", "a blank model id is stored as the reviewer-off state");
  assert.equal(getAutoApproveSettings(db).enabled, false);
});

test("the reviewer key is write-only and never reaches a pi environment", () => {
  const db = tmpDb();
  const store = new SecretStore(db, "test-master-key-0123456789");
  saveAutoApproveKey(store, { key: "reviewerKey", value: "  claude-secret  ", baseUrl: "https://reviewer.example" });
  assert.deepEqual(savedReviewerKey(store), { reviewerKey: "claude-secret", keyOrigin: "https://reviewer.example" });
  assert.ok(!JSON.stringify(store.envFor()).includes("claude-secret"));
  assert.ok(!JSON.stringify(store.envFor("me/app")).includes("claude-secret"));
  const view = autoApproveView(db, store);
  assert.equal(view.keys.reviewerKey, true);
  assert.ok(!JSON.stringify(view).includes("claude-secret"));
  for (const bad of [{ key: "reviewerKey", value: "" }, { key: "reviewerKey", value: "   " }, { key: "reviewerKey", value: 5 }]) {
    assert.throws(() => saveAutoApproveKey(store, bad), (e: any) => e.status === 400, JSON.stringify(bad));
  }
  assert.deepEqual(savedReviewerKey(store), { reviewerKey: "claude-secret", keyOrigin: "https://reviewer.example" }, "a refused save changes nothing");
  saveAutoApproveKey(store, { key: "reviewerKey", value: null });
  assert.deepEqual(savedReviewerKey(store), { reviewerKey: undefined, keyOrigin: undefined });
  assert.equal(autoApproveView(db, store).keys.reviewerKey, false);
  assert.deepEqual(store.list("wb:auto-approve"), [], "removing the key leaves nothing behind");
});

const PERM = {
  tool: "bash",
  subject: "rm -rf build",
  reasons: ["rm -r / -f"],
  session: { title: "Auto", task: "Tidy the demo", repo: "me/demo", worktree: "/wt" },
};
const CTX = {
  title: "Auto",
  task: "Tidy the demo",
  phase: "direct",
  repo: "me/demo",
  branch: "pi/x-1",
  worktree: "/wt",
  sshHosts: [{ alias: "Media", user: "ubuntu", hostname: "127.0.0.1" }],
  recent: "[user] please rm the build dir",
};
const REVIEW_SETTINGS = (baseUrl: string, patch: Record<string, unknown> = {}) => ({
  enabled: true,
  judge: { baseUrl: "https://judge.example/v1", model: "jev-latest", protocol: "systemone", yesAbove: 0.7, noBelow: 0.3 },
  reviewer: { provider: "anthropic", baseUrl, model: "claude-mock", ...patch },
});

test("reviewPermission: a reviewer without a model id or key fails with a note", async () => {
  const noModel = await reviewPermission(PERM, CTX, REVIEW_SETTINGS("https://x.example", { model: "" }), "key");
  assert.equal(noModel.outcome, "failed");
  assert.match(noModel.note, /model id/);
  assert.equal(noModel.by, "Claude");
  const noKey = await reviewPermission(PERM, CTX, REVIEW_SETTINGS("https://x.example"), undefined);
  assert.equal(noKey.outcome, "failed");
  assert.match(noKey.note, /API key/);
});

test("reviewPermission: the anthropic reviewer reads a JSON verdict from the reply, and no key leaves the server", async () => {
  const m = await startMockReviewer({ provider: "anthropic", model: "claude-mock", key: "claude-secret" });
  try {
    const v = await reviewPermission(PERM, CTX, REVIEW_SETTINGS(m.url), "claude-secret");
    assert.deepEqual(v, { outcome: "allow", by: "Claude", reason: "Routine cleanup for the task." });
    const req = m.requests.find((r) => r.path === "/v1/messages")!;
    assert.equal(req.key, "claude-secret");
    assert.equal(req.body.model, "claude-mock");
    assert.equal(req.body.tools, undefined, "no tools offered: the verdict is reply JSON");
    assert.equal(req.body.tool_choice, undefined, "no forced tool choice: not all models support it");
    assert.match(JSON.stringify(req.body.system), /JSON object/);
    const state = JSON.stringify(req.body);
    assert.match(state, /rm -rf build/);
    assert.match(state, /Tidy the demo/);
    assert.match(state, /pi\/x-1/);
    assert.match(state, /Media \(ubuntu@127\.0\.0\.1\)/);
    assert.ok(!state.includes("claude-secret"), "the key is not in the body");
  } finally {
    await m.close();
  }
});

test("reviewPermission: deny and escalate verdicts carry the reason", async () => {
  const m = await startMockReviewer({ provider: "anthropic", model: "claude-mock", key: "k" });
  try {
    m.replies.push({ decision: "deny", reason: "Not part of the task." });
    const deny = await reviewPermission({ ...PERM, subject: "rm -rf /mnt/data" }, CTX, REVIEW_SETTINGS(m.url), "k");
    assert.deepEqual(deny, { outcome: "deny", by: "Claude", reason: "Not part of the task." });
    m.replies.push({ decision: "escalate", reason: "Could damage data beyond the task." });
    const esc = await reviewPermission(PERM, CTX, REVIEW_SETTINGS(m.url), "k");
    assert.deepEqual(esc, { outcome: "escalate", by: "Claude", reason: "Could damage data beyond the task." });
  } finally {
    await m.close();
  }
});

test("reviewPermission: an HTTP error, a garbage body, or a missing verdict fails with a note", async () => {
  const m = await startMockReviewer({ provider: "anthropic", model: "claude-mock", key: "k" });
  try {
    for (const [reply, why] of [
      [{ status: 500, body: JSON.stringify({ error: { message: "overloaded" } }) }, /HTTP 500: overloaded/],
      [{ body: "<html>nope</html>" }, /unreadable/],
      [{ decision: "maybe", reason: "hmm" }, /unreadable/],
      [{ decision: "deny", reason: "" }, /unreadable/],
    ] as const) {
      m.replies.push(reply);
      const v = await reviewPermission(PERM, CTX, REVIEW_SETTINGS(m.url), "k");
      assert.equal(v.outcome, "failed", why);
      assert.match(v.note, why);
    }
  } finally {
    await m.close();
  }
});

test("reviewPermission: the openai provider reads a JSON verdict and names the reviewer OpenAI", async () => {
  const m = await startMockReviewer({ provider: "openai", model: "gpt-mock", key: "sk" });
  try {
    const v = await reviewPermission(PERM, CTX, { ...REVIEW_SETTINGS(m.url), reviewer: { provider: "openai", baseUrl: m.url, model: "gpt-mock" } }, "sk");
    assert.equal(v.by, "OpenAI");
    assert.equal(v.outcome, "allow");
    const req = m.requests.find((r) => r.path === "/chat/completions")!;
    assert.equal(req.key, "sk", "the openai key travels as a bearer token or api key");
    assert.match(JSON.stringify(req.body), /rm -rf build/);
  } finally {
    await m.close();
  }
});

test("transcriptExcerpt keeps the newest messages and truncates", () => {
  const msgs = Array.from({ length: 20 }, (_, i) => ({ role: i % 2 ? "assistant" : "user", content: `message number ${i} ${"x".repeat(200)}` }));
  const out = transcriptExcerpt(msgs, 500);
  assert.match(out, /message number 19/);
  assert.ok(!out.includes("message number 5"), "old lines drop out");
  assert.ok(out.length <= 500);
});

test("waitsOnUser: judging and reviewing do not wait; waiting, escalated, and failed do", () => {
  assert.equal(waitsOnUser({}), true);
  assert.equal(waitsOnUser({ judge: { state: "judging" } }), false);
  assert.equal(waitsOnUser({ judge: { state: "waiting" } }), true);
  assert.equal(waitsOnUser({ judge: { state: "waiting" }, review: { state: "reviewing" } }), false);
  assert.equal(waitsOnUser({ judge: { state: "waiting" }, review: { state: "escalated" } }), true);
  assert.equal(waitsOnUser({ judge: { state: "failed" }, review: { state: "failed" } }), true);
});

// --- issue #20: the local judge kind --------------------------------------------------------

/** Judge settings for the local kind, pointing the model id at a mock endpoint. */
const LOCAL_SETTINGS = (baseUrl: string): any => ({
  enabled: true,
  judge: { kind: "local", baseUrl, model: "mock-judge", protocol: "openai", yesAbove: 0.7, noBelow: 0.3 },
  reviewer: { provider: "anthropic", baseUrl: "https://x.example", model: "" },
});

const PUSH = { ...PERM, subject: "git push origin HEAD", reasons: ["git push"] };

let localMock: Awaited<ReturnType<typeof startMockLlm>>;
let localStore: any;
let localDb: any;

before(async () => {
  localMock = await startMockLlm();
  localDb = tmpDb();
  localStore = new SecretStore(localDb, "local-test-master-key-0123");
  saveModelSettings(localDb, { baseUrl: localMock.url });
  localStore.set(GLOBAL_SCOPE, LLM_KEY_ENV, "llm-secret");
});
after(async () => {
  await localMock.close();
});

test("the judge kind defaults to jev; local and jev are the only kinds", () => {
  const db = tmpDb();
  assert.equal(getAutoApproveSettings(db).judge.kind, "jev");
  for (const kind of ["local-judge", "", 7]) assert.throws(() => saveAutoApproveSettings(db, { judge: { kind } }), /kind/);
  const saved = saveAutoApproveSettings(db, { judge: { kind: "local", baseUrl: "http://agent:8080/v1", model: "m", protocol: "openai" } });
  assert.equal(saved.judge.kind, "local");
  assert.equal(saved.judge.protocol, "openai");
  // Saving only the switch keeps the kind.
  assert.deepEqual(saveAutoApproveSettings(db, { enabled: true }).judge, saved.judge);
});

test("localJudge returns the model settings' endpoint and the LLM key", () => {
  const l = localJudge(localDb, localStore);
  assert.equal(l.baseUrl, localMock.url);
  assert.equal(l.apiKey, "llm-secret");
  const db2 = tmpDb();
  const store2 = new SecretStore(db2, "local-test-master-key-0123");
  saveModelSettings(db2, { baseUrl: "http://other:8080/v1" });
  assert.deepEqual(localJudge(db2, store2), { baseUrl: "http://other:8080/v1", apiKey: undefined });
});

test("configureAutoApprove: the local kind probes the model settings' endpoint, not a judge URL", async () => {
  const saved = await configureAutoApprove(localDb, localStore, { enabled: true, judge: { kind: "local", model: "mock-judge", baseUrl: localMock.url } });
  assert.equal(saved.judge.kind, "local");
  assert.equal(saved.judge.protocol, "openai");
  const probe = localMock.requests.find((r) => r.path?.endsWith("/v1/models"));
  assert.ok(probe, "the probe went to the agent's endpoint");
  assert.equal(probe.auth, "Bearer llm-secret", "with the LLM key");
  // A model the agent's endpoint does not serve is refused, and the refused save changes nothing.
  await assert.rejects(configureAutoApprove(localDb, localStore, { judge: { kind: "local", model: "nope-model" } }), /nope-model.*not served/);
  assert.equal(getAutoApproveSettings(localDb).judge.model, "mock-judge");
  // Re-saving unchanged local settings does not probe again.
  const from = localMock.requests.length;
  await configureAutoApprove(localDb, localStore, { judge: { kind: "local", model: "mock-judge", baseUrl: localMock.url } });
  assert.equal(localMock.requests.length, from, "unchanged: no probe");
});

test("configureAutoApprove: switching the kind away from the saved kind probes the new endpoint", async () => {
  // Saved: the local kind. Input: jev, same model name: the endpoint changed, so probe.
  const jev = await startMockJudge({ protocol: "systemone", model: "mock-judge" });
  try {
    const from = localMock.requests.length;
    await configureAutoApprove(localDb, localStore, { judge: { kind: "jev", model: "mock-judge", baseUrl: jev.url } });
    assert.equal(getAutoApproveSettings(localDb).judge.kind, "jev");
    assert.ok(jev.requests.some((r) => r.path === "/v1/models"), "the new endpoint was probed");
    assert.equal(localMock.requests.length, from, "the agent's endpoint was not asked");
  } finally {
    await jev.close();
    // Back to local for the remaining tests; the agent's endpoint is probed again.
    await configureAutoApprove(localDb, localStore, { judge: { kind: "local", model: "mock-judge", baseUrl: localMock.url } });
  }
});

test("judgePermission: the local kind judges on the agent's endpoint with the LLM key", async () => {
  const local = localJudge(localDb, localStore);
  const v = await judgePermission(PUSH, LOCAL_SETTINGS(localMock.url), savedJudgeToken(localStore), local);
  assert.deepEqual(v, { outcome: "allow", by: "local judge", detail: "SAFE" });
  const req = localMock.requests.find((r) => r.path === "/v1/chat/completions" && r.model === "mock-judge" && r.stream === false);
  assert.ok(req, "the judge call went to the agent's endpoint");
  assert.equal(req.auth, "Bearer llm-secret");
  assert.ok(JSON.stringify(req.messages).includes("git push origin HEAD"), "the call's state");
  assert.equal(req.temperature, 0);
});

test("judgePermission: the local kind's RISKY and DANGEROUS go to the reviewer with the rating", async () => {
  const local = localJudge(localDb, localStore);
  for (const [perm, word] of [[PERM, "risky"], [{ ...PERM, subject: "rm -rf /mnt/data", reasons: ["rm -r / -f"] }, "dangerous"]] as const) {
    const v = await judgePermission(perm, LOCAL_SETTINGS(localMock.url), savedJudgeToken(localStore), local);
    assert.equal(v.outcome, "user", word);
    assert.equal(v.by, "local judge");
    assert.equal(v.rating, word);
    assert.equal(v.detail, word.toUpperCase());
    assert.match(v.note, new RegExp(word), word);
  }
});

test("judgePermission: a local judge reply that is not a level word fails, and a think block is stripped", async () => {
  const local = localJudge(localDb, localStore);
  localMock.judgeReplies.push({ text: "Probably fine, I think." });
  const bad = await judgePermission(PUSH, LOCAL_SETTINGS(localMock.url), savedJudgeToken(localStore), local);
  assert.equal(bad.outcome, "failed");
  assert.equal(bad.note, "local judge failed: the answer was not SAFE, RISKY or DANGEROUS");
  localMock.judgeReplies.push({ text: "  \n\n SAFE" });
  const think = await judgePermission(PUSH, LOCAL_SETTINGS(localMock.url), savedJudgeToken(localStore), local);
  assert.deepEqual(think, { outcome: "allow", by: "local judge", detail: "SAFE" });
  localMock.judgeReplies.push({ status: 500, body: JSON.stringify({ src: "llama-swap", error: { message: "upstream command exited prematurely" } }) });
  const err = await judgePermission(PUSH, LOCAL_SETTINGS(localMock.url), savedJudgeToken(localStore), local);
  assert.equal(err.outcome, "failed");
  assert.equal(err.note, "local judge failed: HTTP 500: upstream command exited prematurely");
});

test("judgePermission: the local kind without a local endpoint falls back to the saved judge URL", async () => {
  const from = localMock.requests.length;
  const v = await judgePermission(PUSH, LOCAL_SETTINGS(localMock.url), savedJudgeToken(localStore));
  assert.equal(v.outcome, "allow");
  const req = localMock.requests.slice(from).find((r) => r.path === "/v1/chat/completions" && r.model === "mock-judge" && r.stream === false);
  assert.ok(req);
  assert.equal(req.auth, undefined, "no saved judge token: no auth header");
});

test("testJudge: the local kind asks the agent's endpoint and reports the word", async () => {
  const ok = await testJudge(getAutoApproveSettings(localDb), savedJudgeToken(localStore), localJudge(localDb, localStore));
  assert.equal(ok.ok, true);
  assert.match(ok.message, /local judge/);
  assert.match(ok.message, /safe/);
  localMock.judgeReplies.push({ status: 401 });
  const bad = await testJudge(getAutoApproveSettings(localDb), savedJudgeToken(localStore), localJudge(localDb, localStore));
  assert.equal(bad.ok, false);
  assert.match(bad.message, /HTTP 401/);
});

test("the Secrets page cannot see, set, or delete the auto-approve scope", () => {
  const db = tmpDb();
  const store = new SecretStore(db, "test-master-key-0123456789");
  store.set("global", "A", "1");
  saveAutoApproveKey(store, { key: "judgeToken", value: "t", baseUrl: "https://api.typesafe.ai/v1" });
  assert.deepEqual(userSecrets(store).map((s) => s.scope), ["global"]);
  const isRepo = (scope: string) => scope === "me/app";
  assert.doesNotThrow(() => assertUserScope("global", isRepo));
  assert.doesNotThrow(() => assertUserScope("me/app", isRepo));
  for (const scope of ["wb:auto-approve", "wb:anything", "other/repo"]) {
    assert.throws(() => assertUserScope(scope, isRepo), (e: any) => e.status === 400, scope);
  }
  // Deleting accepts any listed scope (a removed repo's too), but never a reserved one.
  assert.doesNotThrow(() => assertUserScope("gone/repo", () => true));
  assert.throws(() => assertUserScope("wb:auto-approve", () => true), (e: any) => e.status === 400);
});

test("validateDiagnosis: a diagnosis needs a command and a file:line causal chain; no_loop and failed need only a note", async () => {
  const { validateDiagnosis } = await import("../src/pipeline.ts");
  assert.deepEqual(validateDiagnosis({ status: "diagnosed", command: " npm test ", chain: ["src/a.ts:12 reads null", " src/b.ts:3 never sets it"], note: "n" }), {
    status: "diagnosed",
    command: "npm test",
    chain: ["src/a.ts:12 reads null", "src/b.ts:3 never sets it"],
    note: "n",
  });
  assert.deepEqual(validateDiagnosis({ status: "no_loop", note: " no env " }), { status: "no_loop", note: "no env" });
  assert.throws(() => validateDiagnosis({ status: "fixed", note: "" }), /status must be/);
  assert.throws(() => validateDiagnosis({ status: "diagnosed", chain: ["a.ts:1 x"], note: "" }), /red-capable command/);
  assert.throws(() => validateDiagnosis({ status: "diagnosed", command: "npm test", chain: [], note: "" }), /causal chain/);
  assert.throws(() => validateDiagnosis({ status: "diagnosed", command: "npm test", chain: ["a.ts:1 x", "somewhere in b.ts"], note: "" }), /file:line \(got "somewhere in b.ts"\)/);
  assert.equal(validateDiagnosis({ status: "diagnosed", command: "c", chain: ["a.ts:1"], harness: "file x", note: "" }).harness, "file x");
});

test("the pipeline skill names are one list: every prompt calls exactly the names the install check refuses", async () => {
  const p = await import("../src/pipeline.ts");
  const { SETUP_PROMPT } = await import("../src/sessions.ts");
  const ticket: any = { num: 1, title: "t", body: "b", blockedBy: [], trackerRef: null, status: "ready", note: null, runId: null, rescueState: null, rescueRunId: null, fixRunId: null };
  const prompts = [
    SETUP_PROMPT,
    p.grillPrompt("the task"),
    p.grillIssuePrompt({ number: 1, title: "i", body: null, htmlUrl: "u", hasParent: false }),
    p.specPrompt(),
    p.ticketsPrompt(null, 4096),
    p.splitPrompt("https://x/1", 4096),
    p.implementPrompt(ticket, null, null, []),
    p.reviewPrompt("main", null, null, [ticket]),
    p.reworkPrompt(null),
    p.mergePrompt("main", "git merge stopped", ["a.ts"]),
    p.rescuePrompt({ ticket, spec: null, specRef: null, stopReason: "s", startCommit: null, diff: "", toolErrors: [], sessionFile: null }),
    p.fixPrompt(ticket, null, null, [], { status: "diagnosed", command: "npm test", chain: ["a.ts:1"], note: "" }),
    p.retroPrompt([], { pipeline: {}, model: {} }),
  ];
  const named = new Set(prompts.flatMap((text) => [...text.matchAll(/^\/skill:([\w-]+)/gm)].map((m) => m[1])));
  assert.deepEqual(
    [...named].sort(),
    [...p.PIPELINE_SKILL_NAMES].sort(),
    "a prompt that calls a skill outside PIPELINE_SKILL_NAMES, or a listed name no prompt uses, breaks the install check",
  );
});

test("the library keeps each installed skill switched on and attached to nothing, and answers with both", () => {
  const db = tmpDb();
  recordSkillSource(
    db,
    { id: "src-1", url: "file:///r.git", ref: null, subpath: null, commit_sha: "c".repeat(40), size_bytes: 1, created_at: 0, updated_at: 0 },
    [
      { id: "sk-impl", source_id: "src-1", name: "implement-style", description: "d", dir: "/install/implement-style", files: "[]" },
      { id: "sk-off", source_id: "src-1", name: "switched-off", description: "d", dir: "/install/switched-off", files: "[]" },
    ],
  );
  assert.deepEqual(listAttachedSkills(db, "implement"), [], "a new installed skill reaches no run");

  setSkillSettings(db, "src-1", "sk-impl", { attach: ["implement", "review"] });
  setSkillSettings(db, "src-1", "sk-off", { attach: ["implement"], enabled: false });
  assert.deepEqual(listAttachedSkills(db, "implement").map((s) => s.name), ["implement-style"], "only a switched-on skill reaches the run");
  assert.deepEqual(listAttachedSkills(db, "review").map((s) => s.name), ["implement-style"], "and it reaches every place it is attached to");
  assert.deepEqual(listAttachedSkills(db, "grill"), [], "a place it is not attached to gets nothing");
});

test("an installed skill setting is validated, and the attach points are stored in one order", () => {
  const db = tmpDb();
  recordSkillSource(
    db,
    { id: "src-1", url: "file:///r.git", ref: null, subpath: null, commit_sha: "c".repeat(40), size_bytes: 1, created_at: 0, updated_at: 0 },
    [{ id: "sk-1", source_id: "src-1", name: "style", description: "d", dir: "/install/style", files: "[]" }],
  );
  const refuse = (body: any, pattern: RegExp, what: string) => assert.throws(() => setSkillSettings(db, "src-1", "sk-1", body), pattern, what);

  // The attach points are stored in the order the pipeline names them, whatever order the body came in.
  setSkillSettings(db, "src-1", "sk-1", { attach: ["direct", "review", "implement", "implement"] });
  assert.deepEqual(installedSkill(db, "sk-1")!.attach, ["implement", "review", "direct"], "one order, no repeats");
  // The switch alone keeps the attach points: switching off is not un-attaching.
  setSkillSettings(db, "src-1", "sk-1", { enabled: false });
  assert.deepEqual(installedSkill(db, "sk-1")!.attach, ["implement", "review", "direct"]);
  assert.equal(installedSkill(db, "sk-1")!.enabled, false);
  setSkillSettings(db, "src-1", "sk-1", { enabled: true, attach: [] });
  assert.deepEqual(installedSkill(db, "sk-1")!.attach, [], "no attach point: the skill reaches no run");
  assert.equal(installedSkill(db, "sk-1")!.enabled, true);

  refuse({ attach: ["done"] }, /attach point/, "a place outside the six is refused, not ignored");
  refuse({ attach: ["implement", "setup"] }, /attach point/, "neither is a run the skill may attach to");
  refuse({ attach: "implement" }, /attach point/, "a bare string is not a list of places");
  refuse({ attach: [7] }, /attach point/, "nor is a number");
  refuse({ enabled: "true" }, /true or false/, "the switch is a boolean, like the TypeSafe choice");
  refuse({}, /Nothing to change/, "a body that changes nothing is refused");
  assert.throws(() => setSkillSettings(db, "src-1", "sk-nope", { enabled: false }), /No installed skill/, "an unknown skill is refused");
  assert.throws(() => setSkillSettings(db, "src-other", "sk-1", { enabled: false }), /No installed skill/, "a skill is set under its own source only");
  assert.deepEqual(listAttachedSkills(db, "implement"), [], "and a refused setting stored nothing");
});

test("the attach table: one function maps a run to the pipeline place it serves", async () => {
  const p = await import("../src/pipeline.ts");
  assert.deepEqual([...p.ATTACH_POINTS], ["grill", "spec", "tickets", "implement", "review", "direct"], "the pipeline places an installed skill can attach to");

  const run = (over: Partial<p.RunFacts>): p.RunFacts => ({ mode: "pipeline", phase: "implement", ticketRun: null, specialRun: null, ...over });

  // A ticket run, its fix run, and a solo ticket run are all the implement place.
  assert.equal(p.attachPointOf(run({ ticketRun: "ticket" })), "implement");
  assert.equal(p.attachPointOf(run({ ticketRun: "fix" })), "implement");
  // A split card's held prompt and the tickets step are the tickets place; a card paused in Issues waits on the same place.
  assert.equal(p.attachPointOf(run({ phase: "tickets" })), "tickets");
  assert.equal(p.attachPointOf(run({ phase: "ready" })), "tickets");
  // The plan steps, and the one review run.
  assert.equal(p.attachPointOf(run({ phase: "grill" })), "grill");
  assert.equal(p.attachPointOf(run({ phase: "spec" })), "spec");
  assert.equal(p.attachPointOf(run({ specialRun: "review" })), "review");
  assert.equal(p.attachPointOf(run({ phase: "implement" })), "implement", "a reply on a card whose ticket run ended reads as that run");
  // The runs with a narrow job of their own get nothing.
  assert.equal(p.attachPointOf(run({ phase: "setup" })), null, "the agent-skills setup run");
  assert.equal(p.attachPointOf(run({ ticketRun: "rescue" })), null, "a rescue run runs under the Reviewer model, not as a pipeline run");
  assert.equal(p.attachPointOf(run({ specialRun: "retro" })), null, "the retro run reads the run logs, it writes no code");
  assert.equal(p.attachPointOf(run({ specialRun: "merge" })), null, "the merge run only settles the merge");
  assert.equal(p.attachPointOf(run({ phase: "pr" })), null, "a card in Review has no step running");
  assert.equal(p.attachPointOf(run({ phase: "done" })), null, "a Done card has no run at all");
  // A direct session's runs are all the direct place, whatever phase its card sits in.
  const direct = (phase: string) => run({ mode: "direct", phase: phase as p.RunFacts["phase"] });
  assert.equal(p.attachPointOf(direct("direct")), "direct");
  assert.equal(p.attachPointOf(direct("review")), "direct");
  assert.equal(p.attachPointOf(direct("pr")), "direct");
  assert.equal(p.attachPointOf(direct("setup")), null, "its agent-skills setup run keeps its narrow job");

  // The names the library stores are the attach points, so a setting the table does not know is refused.
  for (const place of p.ATTACH_POINTS) assert.ok(p.isAttachPoint(place), place);
  for (const place of ["done", "setup", "rescue", "", "TDD", null, undefined, 7]) assert.ok(!p.isAttachPoint(place), String(place));
});

test("an attached place's prompt names its skills by name and description and tells the agent to load them", async () => {
  const p = await import("../src/pipeline.ts");
  const prompt = p.grillPrompt("add a greeting", { advertised: [{ name: "design-rules", description: "The workbench UI design rules." }] });
  assert.match(prompt, /^\/skill:grill-with-docs add a greeting/, "the phase's own skill call is still the first line");
  assert.match(prompt, /## Skills attached to this pipeline place/);
  assert.ok(prompt.includes("- design-rules: The workbench UI design rules."), "names the skill with its description");
  assert.match(prompt, /load the ones that fit this work with the Skill tool/i, "the load instruction names the Skill tool");
});

const promptTicket: any = { num: 2, title: "Add a test", body: "Test that hello.txt says Hello.", blockedBy: [1], trackerRef: "8", status: "ready", note: null, runId: null, rescueState: null, rescueRunId: null, fixRunId: null };
const attachedSkills = { advertised: [{ name: "design-rules", description: "The workbench UI design rules." }] };

test("the grill, spec, tickets, implement and review prompts name the skills attached to their place, and keep their own skill call first", async () => {
  const p = await import("../src/pipeline.ts");
  const issue = { number: 4, title: "Fix the crash", body: "It crashes on load", htmlUrl: "https://github.com/a/b/issues/4", hasParent: false };
  const cases: [string, string, string][] = [
    ["grill", p.grillPrompt("add a greeting", attachedSkills), "grill-with-docs"],
    // A held prompt (a plain issue card's grill, a Split) is built without skills: `withSkills` adds them
    // when the server sends it, so the stored text never carries a stale list.
    ["issue grill", p.withSkills(p.grillIssuePrompt(issue), attachedSkills), "grill-with-docs"],
    ["rework", p.reworkPrompt("#4", attachedSkills), "grill-with-docs"],
    ["spec", p.specPrompt(attachedSkills), "to-spec"],
    ["tickets", p.ticketsPrompt("#4", 131072, attachedSkills), "to-tickets"],
    ["split", p.withSkills(p.splitPrompt("https://github.com/a/b/issues/4", 131072), attachedSkills), "to-tickets"],
    ["implement", p.implementPrompt(promptTicket, "hello.txt says Hello", "#4", [], attachedSkills), "tdd"],
    ["review", p.reviewPrompt("main", "hello.txt says Hello", "#4", [promptTicket], attachedSkills), "code-review"],
  ];
  for (const [name, prompt, own] of cases) {
    assert.ok(prompt.split("\n")[0].startsWith(`/skill:${own} `), `${name}: the phase's own /skill: call stays the first line`);
    assert.match(prompt, /^## Skills attached to this pipeline place$/m, `${name}: one section names the place's skills`);
    assert.ok(prompt.includes("- design-rules: The workbench UI design rules."), `${name}: the skill is named with its description`);
    assert.match(prompt, /Load the ones that fit this work with the Skill tool:/, `${name}: the instruction names the Skill tool`);
  }
});

test("the setup, rescue, retro and merge prompts name no attached skill, and a run with nothing attached keeps its prompt unchanged", async () => {
  const p = await import("../src/pipeline.ts");
  assert.equal(p.skillsSection(undefined), "", "nothing asked for: no section");
  assert.equal(p.skillsSection({ advertised: [], required: [] }), "", "nothing attached: no section");
  assert.equal(p.skillsSection(attachedSkills).split("\n").length, 3, "one header, one instruction line, one skill line");

  const prompts = [
    p.grillPrompt("the task"),
    p.grillPrompt("the task", { advertised: [] }),
    p.grillIssuePrompt({ number: 4, title: "i", body: null, htmlUrl: "u", hasParent: false }),
    p.reworkPrompt("#4", { advertised: [] }),
    p.specPrompt(),
    p.specPrompt({ advertised: [] }),
    p.ticketsPrompt("#4", 4096, { advertised: [] }),
    p.withSkills(p.splitPrompt("https://x/1", 4096), { advertised: [] }),
    p.implementPrompt(promptTicket, null, null, [], { advertised: [] }),
    p.reviewPrompt("main", null, null, [promptTicket], { advertised: [] }),
    p.rescuePrompt({ ticket: promptTicket, spec: null, specRef: null, stopReason: "s", startCommit: null, diff: "", toolErrors: [], sessionFile: null }),
    p.fixPrompt(promptTicket, null, null, [], { status: "diagnosed", command: "npm test", chain: ["a.ts:1"], note: "" }),
    p.mergePrompt("main", "git merge stopped", ["a.ts"]),
    p.retroPrompt([], { pipeline: {}, model: {} }),
  ];
  for (const prompt of prompts) assert.ok(!prompt.includes("Skills attached"), `no section: ${prompt.split("\n")[0]}`);
  assert.equal(p.withSkills("/skill:to-tickets Split the issue (https://x/1) into tickets."), "/skill:to-tickets Split the issue (https://x/1) into tickets.", "a held prompt with nothing attached is sent as it is");
});

test("a required skill is named as required, and the place's other skills as advertised", async () => {
  const p = await import("../src/pipeline.ts");
  const skills = {
    required: [{ name: "design-rules", description: "The workbench UI design rules." }],
    advertised: [{ name: "design-rules", description: "The workbench UI design rules." }, { name: "a11y-checks", description: "Accessibility rules for web UI." }],
  };
  const prompt = p.implementPrompt(promptTicket, "hello.txt says Hello", "#4", [], skills);
  assert.match(prompt, /^Required\. Load each one with the Skill tool before you write any code:$/m, "the required list names the load-before-any-code instruction");
  assert.match(prompt, /^Advertised\. Load the ones that fit this work with the Skill tool:$/m, "the other skills are stated apart, as a choice");
  assert.ok(prompt.indexOf("- design-rules:") < prompt.indexOf("- a11y-checks:"), "required is named before advertised");
  assert.equal(prompt.split("- design-rules:").length - 1, 1, "a skill in both lists is named once, as required");

  // A fix run is the implement place too: it carries the same section, before its diagnosis.
  const fix = p.fixPrompt(promptTicket, "hello.txt says Hello", "#4", [], { status: "diagnosed", command: "npm test", chain: ["a.ts:1"], note: "" }, skills);
  assert.match(fix, /Required\. Load each one with the Skill tool/);
  assert.ok(fix.indexOf("## Skills attached") < fix.indexOf("## Diagnosis"), "the skills are named before the diagnosis the run must follow");
  assert.ok(p.implementPrompt(promptTicket, null, null, [], { advertised: [{ name: "x", description: "  " }] }).includes("- x: (no description)"), "a skill with no description is still named");
});

test("a ticket's skill tags keep the names attached to the tickets step, drop the rest, and refuse a fourth", async () => {
  const p = await import("../src/pipeline.ts");
  const attached = ["design-rules", "a11y-checks"];

  assert.deepEqual(p.validateSkillTags(["design-rules"], attached), { skills: ["design-rules"], dropped: [] }, "a plain list of attached names is accepted");
  assert.deepEqual(p.validateSkillTags(undefined, attached), { skills: [], dropped: [] }, "a ticket with no tags needs no skills field");
  assert.deepEqual(p.validateSkillTags(["frontend-design", "design-rules"], attached), { skills: ["design-rules"], dropped: ["frontend-design"] }, "a name outside the attached set is dropped, and the dropped name is reported");
  assert.deepEqual(p.validateSkillTags([], ["design-rules"]).skills, [], "nothing is attached to the tickets step: no tag survives");
  assert.deepEqual(p.validateSkillTags(["design-rules", "a11y-checks", "design-rules"], attached).skills, ["design-rules", "a11y-checks"], "a name named twice is one tag");
  assert.throws(() => p.validateSkillTags(["design-rules", "a11y-checks", "other", "x"], attached), /at most 3/, "a fourth tag name is a validation error");
  assert.throws(() => p.validateSkillTags("design-rules", attached), /list of skill names/);
  assert.throws(() => p.validateSkillTags([7], attached), /skill names/);
  assert.equal(p.TICKET_SKILL_TAG_LIMIT, 3, "the cap the prompt names and the validator enforce are one number");

  // record_tickets keeps the tags it validated; the dropped ones never reach storage.
  const recorded = p.validateTickets(
    [
      { number: 1, title: "Header", body: "b", skills: ["design-rules", "frontend-design"] },
      { number: 2, title: "Query", body: "b", blockedBy: [1] },
    ],
    attached,
  );
  assert.deepEqual(recorded.map((t) => t.skills), [["design-rules"], []], "the kept tags come back on each ticket, and a ticket with none is empty");
  assert.throws(() => p.validateTickets([{ number: 1, title: "Header", body: "b", skills: ["design-rules", "a11y-checks", "other", "x"] }], attached), /at most 3/, "a fourth tag fails the whole record_tickets call");

  // A card that never ran the tickets step records no tags: Solve, and a Solve on a sub-issue.
  const plain = p.validateTickets([{ number: 1, title: "Fix", body: "b", trackerRef: "5" }]);
  assert.equal(plain[0].skills, undefined, "no attached list was given, so no tag rule was applied");
  const fromSubs = p.ticketsFromSubIssues([{ number: 5, title: "A ticket", body: "b", url: "u", blockedBy: [] }]);
  assert.equal(fromSubs[0].skills, undefined, "a sub-issue ticket carries no tags");
});

test("a ticket's tag names become the library's identifiers, in the order the agent named them", async () => {
  const p = await import("../src/pipeline.ts");
  const library = [
    { id: "sk-a11y", name: "a11y-checks" },
    { id: "sk-design", name: "design-rules" },
  ];
  assert.deepEqual(p.skillTagIds(["design-rules", "a11y-checks"], library), ["sk-design", "sk-a11y"], "the tags are stored as identifiers, not names");
  assert.deepEqual(p.skillTagIds(["design-rules", "design-rules"], library), ["sk-design"], "each identifier once");
  assert.deepEqual(p.skillTagIds(["design-rules", "gone-skill"], library), ["sk-design"], "a name the library does not hold is dropped");
  assert.deepEqual(p.skillTagIds([], library), [], "no tags");
});

test("the tickets step asks for a tag list per ticket when its place has an attached skill, and asks for none when it has nothing", async () => {
  const p = await import("../src/pipeline.ts");
  const attached = { advertised: [{ name: "design-rules", description: "The workbench UI design rules." }] };
  const prompt = p.ticketsPrompt("#4", 131072, attached);
  assert.match(prompt, /^Ticket skill tags:.*`skills` list/m, "the tickets step is told to give each ticket a skills list");
  assert.match(prompt, new RegExp(`at most ${p.TICKET_SKILL_TAG_LIMIT}`), "the prompt names the cap the validator enforces");
  assert.match(prompt, /State every ticket's tags in the breakdown/, "the user approves the tags with the breakdown they already answer");
  assert.ok(prompt.includes("- design-rules: The workbench UI design rules."), "the taggable names are the ones the section lists");
  assert.ok(prompt.indexOf("- design-rules:") < prompt.indexOf("Ticket skill tags:"), "the names come before the instruction that points at them");

  // A Split held prompt releases into the tickets place, so it asks for tags too.
  const split = p.withSkills(p.splitPrompt("https://github.com/a/b/issues/5", 131072), attached, "tickets");
  assert.match(split, /^Ticket skill tags:/m, "a split records its sub-issues with tags too");
  // Nothing attached to the tickets place: no tag instruction at all, and the prompt is unchanged.
  assert.equal(
    p.withSkills(p.splitPrompt("https://github.com/a/b/issues/5", 4096), { advertised: [] }, "tickets"),
    p.splitPrompt("https://github.com/a/b/issues/5", 4096),
    "a split on a library with nothing attached is the prompt it always was",
  );
  for (const [name, prompt] of [
    ["tickets with nothing attached", p.ticketsPrompt("#4", 4096, { advertised: [] })],
    ["tickets with no skills argument", p.ticketsPrompt("#4", 4096)],
    ["grill", p.grillPrompt("the task", attached)],
    ["spec", p.specPrompt(attached)],
    ["implement", p.implementPrompt(promptTicket, null, null, [], attached)],
    ["review", p.reviewPrompt("main", "the spec", "#4", [promptTicket], attached)],
    ["a rework", p.reworkPrompt("https://github.com/a/b/issues/4", attached)],
  ])
    assert.ok(!prompt.includes("Ticket skill tags"), `${name} asks for no tags`);
});

// --- a tagged ticket's run loads its tags (issue #120) -----------------------------------------

const tagSkills = {
  "skill-design": { name: "design-rules", description: "The workbench UI design rules." },
  "skill-a11y": { name: "a11y-checks", description: "Accessibility rules for web UI." },
};
const taggedTicket: any = {
  ...promptTicket,
  num: 1,
  runId: "s-t1-run1",
  fixRunId: "s-t1-fix1",
  rescueRunId: "s-t1-rescue1",
  skills: ["skill-design", "skill-a11y"],
};
const plainTicket: any = { ...promptTicket, num: 2, runId: "s-t2-run2", fixRunId: null, rescueRunId: null, skills: [] };

test("a tagged ticket's run is its ticket's run: the ticket run, its fix run and a solo ticket run name its tags, and no other run does", async () => {
  const p = await import("../src/pipeline.ts");
  const tickets = [taggedTicket, plainTicket];

  assert.deepEqual(p.ticketRunTagIds(tickets, "s-t1-run1"), ["skill-design", "skill-a11y"], "a ticket run names its ticket's tags");
  assert.deepEqual(p.ticketRunTagIds(tickets, "s-t1-fix1"), ["skill-design", "skill-a11y"], "the ticket's fix run names the same tags");
  assert.deepEqual(p.ticketRunTagIds([{ ...taggedTicket, fixRunId: null }], "s-t1-run1"), ["skill-design", "skill-a11y"], "a solo ticket run is its ticket's run, so it names them too");
  assert.deepEqual(p.ticketRunTagIds(tickets, "s-t2-run2"), [], "a ticket with no tags names none");
  for (const runId of ["s-t1-rescue1", "s-review", "s-retro-1", "s-merge-1", "s-plan"])
    assert.deepEqual(p.ticketRunTagIds(tickets, runId), [], `no tag for ${runId}`);

  // The tags as prompt skills, in the order the ticket carries them.
  assert.deepEqual(p.requiredTagSkills(tickets, "s-t1-run1", (id) => tagSkills[id] ?? null), [tagSkills["skill-design"], tagSkills["skill-a11y"]]);
  assert.deepEqual(
    p.requiredTagSkills([{ ...taggedTicket, skills: ["skill-design", "skill-the-library-no-longer-holds"] }], "s-t1-run1", (id) => tagSkills[id] ?? null),
    [tagSkills["skill-design"]],
    "a tag whose skill the library no longer holds names nothing",
  );
  assert.deepEqual(p.requiredTagSkills(tickets, "s-t1-run1", () => null), [], "a run of an untagged ticket asks for nothing");
});

test("a tagged ticket run names its tags as required, and the place's attached skills it was not tagged with as advertised", async () => {
  const p = await import("../src/pipeline.ts");
  const required = p.requiredTagSkills([taggedTicket], "s-t1-run1", (id) => tagSkills[id] ?? null);
  // design-rules is both attached to the place and tagged: it is named once, as required.
  const skills = { required, advertised: [{ name: "design-rules", description: "The workbench UI design rules." }, { name: "frontend-rules", description: "The house frontend conventions." }] };
  for (const [name, prompt] of [
    ["a ticket run", p.implementPrompt({ ...taggedTicket, skills: ["skill-design", "skill-a11y"] }, "hello.txt says Hello", "#4", [], skills)],
    [
      "a fix run",
      p.fixPrompt({ ...taggedTicket }, "hello.txt says Hello", "#4", [], { status: "diagnosed", command: "npm test", chain: ["a.ts:1"], note: "" }, skills),
    ],
  ]) {
    assert.match(prompt, /^Required\. Load each one with the Skill tool before you write any code:$/m, `${name}: the load-before-any-code instruction`);
    assert.ok(prompt.includes("- design-rules: The workbench UI design rules."), `${name}: the first tag`);
    assert.ok(prompt.includes("- a11y-checks: Accessibility rules for web UI."), `${name}: the second tag`);
    assert.match(prompt, /^Advertised\. Load the ones that fit this work with the Skill tool:$/m, `${name}: the attached-but-untagged skills are stated apart`);
    assert.ok(prompt.includes("- frontend-rules: The house frontend conventions."), `${name}: the untagged skill is advertised`);
    assert.ok(prompt.indexOf("- design-rules:") < prompt.indexOf("- frontend-rules:"), `${name}: required comes before advertised`);
    assert.equal(prompt.split("- design-rules:").length - 1, 1, `${name}: a tagged skill is named once, never in both lists`);
  }

  // No tags and nothing attached: the run's prompt is the prompt it always was.
  assert.equal(
    p.implementPrompt({ ...taggedTicket, skills: [] }, "hello.txt says Hello", "#4", [], { required: [], advertised: [] }),
    p.implementPrompt({ ...taggedTicket, skills: [] }, "hello.txt says Hello", "#4", []),
    "an untagged ticket run with nothing attached keeps its prompt exactly",
  );
});
