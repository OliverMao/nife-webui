import assert from "node:assert/strict";
import test from "node:test";
import { computed, createTracker, nextTick, reactive, ref, runTraced, watch } from "../web/src/reactivity.js";
import { createDraft, draftRequest, hasDraftContent, moveInput, prepareDraft } from "../web/src/draft.js";
import { createConversations, sendHead } from "../web/src/conversations.js";

test("nextTick awaits callbacks and forwards the callback result", async () => {
	let calls = 0;
	const done = nextTick(() => ++calls);
	assert.equal(calls, 0);
	assert.equal(await done, 1);
	assert.equal(calls, 1);
});

test("immediate reads cannot swallow chained updates, stale dependencies detach", async () => {
	const first = ref("a");
	const second = ref("b");
	const useFirst = ref(true);
	const selected = computed(() => useFirst.value ? first.value : second.value);
	const label = computed(() => selected.value.toUpperCase());
	const seen = [];
	const subscription = watch(label, (value) => seen.push(value));
	first.value = "c";
	assert.equal(selected.value, "c");
	assert.equal(label.value, "C");
	await nextTick();
	useFirst.value = false;
	await nextTick();
	const tracker = createTracker(() => assert.fail("obsolete branch notified"));
	runTraced(tracker, () => label.value);
	first.value = "d";
	tracker.dispose();
	subscription.stop();
	assert.deepEqual(seen, ["C", "B"]);
});

test("deep settings watch tracks writes, added keys, and replacement subtrees", async () => {
	const settings = reactive({ theme: "dark", nested: { color: "blue" } });
	let calls = 0;
	const sub = watch(settings, () => ++calls, { deep: true });
	settings.theme = "light";
	settings.nested.color = "red";
	await nextTick();
	settings.nested.extra = true;
	await nextTick();
	delete settings.nested.extra;
	await nextTick();
	assert.equal(calls, 3);
	sub.stop();
});

test("draft creation is local and remote, private and chat targets stay distinct", () => {
	const d = createDraft({ cwd: "/repo", mode: "work", privateMode: true });
	assert.deepEqual(draftRequest(d), { cwd: "/repo", mode: "work", private: true });
	d.host = "test";
	assert.throws(() => draftRequest(d));
	d.privateMode = false;
	assert.deepEqual(draftRequest(d), { host: "test", path: "/repo", mode: "work" });
	d.mode = "chat";
	assert.throws(() => draftRequest(d));
});

test("retry after model failure retains input and configures only the created session", async () => {
	const d = createDraft({ mode: "work", cwd: "/repo", model: {provider:"p",id:"a"}, level:"high" });
	d.text = "first message";
	const calls = [];
	const post = async (action, body, sid) => {
		calls.push([action, sid]);
		if (action === "new") return { ok: true, data: { sid: "child" } };
		return {ok: calls.length !== 2};
	};
	await assert.rejects(prepareDraft(d, post));
	assert.equal(d.text, "first message");
	assert.equal((await prepareDraft(d, post)).sid, "child");
	assert.deepEqual(calls, [["new", undefined], ["model", "child"], ["model", "child"], ["thinking", "child"]]);
});

test("a private draft refuses a server that silently downgraded it", async () => {
	const d = createDraft({ cwd: "/repo", mode: "chat", privateMode: true });
	await assert.rejects(prepareDraft(d, async () => ({ok:true, data:{sid:"public"}})), /隐私/);
	assert.equal(d.created, undefined);
});

test("moving input keeps paste data and attachments together without moving a queue", () => {
	const old = createDraft({ cwd: "/repo", mode: "work" });
	const next = createDraft({ cwd: "/repo", mode: "work" });
	old.text = "test";
	old.pastes.set("key", "long input");
	old.files = [{ path: "a.txt" }];
	old.queue = [{ id: 1 }];
	assert.equal(moveInput(old, next), true);
	assert.equal(hasDraftContent(old), false);
	assert.deepEqual(old.queue, [{ id: 1 }]);
	assert.equal(next.queue, undefined);
	assert.equal(next.pastes.get("key"), "long input");
	assert.equal(next.files[0].path, "a.txt");
	assert.equal(next.text, "test");
});

test("an occupied draft or unfinished upload prevents an input transfer", () => {
	const old = createDraft({ cwd: "/repo", mode: "work" });
	const next = createDraft({ cwd: "/repo", mode: "work" });
	old.text = "current";
	next.text = "other";
	assert.equal(moveInput(old, next), false);
	assert.equal(next.text, "other");
	next.text = "";
	old.attachments = [{ loading: true }];
	assert.equal(moveInput(old, next), false);
	assert.equal(old.text, "current");
	assert.equal(hasDraftContent(next), false);
});

test("queue subscribers see failures and acknowledgements even without a session change", async () => {
	const conversations = createConversations();
	const owner = conversations.active.value;
	owner.queue = [{ id: 1 }];
	const queue = conversations.field("queue");
	const status = computed(() => queue.value[0]?.error || (queue.value.length ? "waiting" : "empty"));
	assert.equal(status.value, "waiting");
	await sendHead(owner, async () => ({ ok: false, message: "offline" }));
	assert.equal(status.value, "offline");
	owner.queue = [{ id: 1 }];
	assert.equal(status.value, "waiting");
	await sendHead(owner, async () => ({ ok: true }));
	assert.equal(status.value, "empty");
});
