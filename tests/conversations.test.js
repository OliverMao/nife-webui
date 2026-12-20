import test from "node:test";
import assert from "node:assert/strict";
import { createConversations, observeAbort, sendHead } from "../web/src/conversations.js";
import { expandPastes, pasteMarker } from "../web/src/paste.js";

const host = { sessionId: "terminal", sid: "host" };
const worker = { sessionFile: "file.jsonl", sessionId: "file", sid: "worker" };
const secret = { private: true, sid: "hidden" };

test("draft, attachments, large pastes and pause state belong to their conversation", () => {
	const store = createConversations();
	const text = store.field("text");
	store.select(host);
	text.value = "terminal draft";
	store.select(secret);
	const privateDraft = store.active.value;
	const { marker } = pasteMarker(1, "private paste");
	text.value = marker;
	privateDraft.pastes.set(1, "private paste");
	privateDraft.files.push({ name: "private" });
	privateDraft.queue.push({ id: 1 });
	privateDraft.paused = true;
	store.select(worker);
	assert.equal(text.value, "");
	assert.equal(store.active.value.files.length, 0);
	assert.equal(store.active.value.queue.length, 0);
	assert.equal(store.active.value.paused, false);
	store.select(secret);
	assert.equal(expandPastes(text.value, store.active.value.pastes), "private paste");
	assert.equal(store.active.value.paused, true);
	store.forget(secret.sid);
	store.select(host);
	assert.equal(text.value, "terminal draft");
	store.select(secret);
	assert.equal(text.value, "");
	assert.equal(store.active.value.queue.length, 0);
});

test("changing the empty project's directory carries its draft once, never the queue", () => {
	const store = createConversations();
	store.select(host);
	store.active.value.text = "continue here";
	store.active.value.queue.push({ id: 1 });
	store.select(worker, true);
	assert.equal(store.active.value.text, "continue here");
	assert.equal(store.active.value.queue.length, 0);
	store.select(host);
	assert.equal(store.active.value.text, "");
	assert.deepEqual(store.active.value.queue, [{ id: 1 }]);
});

test("a terminal draft survives the creation of the first session file, even while parked", () => {
	for (const park of [false, true]) {
		const store = createConversations();
		store.select(host);
		const original = store.active.value;
		original.text = "keep";
		if (park) store.select(worker);
		const persisted = { ...host, sessionFile: "terminal.jsonl" };
		store.select(persisted);
		assert.equal(store.active.value, original);
		store.select(worker);
		store.select({ ...persisted, sid: "worker-2" });
		assert.equal(store.active.value.text, "keep");
	}
});

test("a stop missed during reconnect pauses the queue once and respects explicit resume", () => {
	const owner = createConversations().active.value;
	owner.queue.push({ id: 1 });
	observeAbort(owner, "first");
	assert.equal(owner.paused, true);
	owner.paused = false;
	observeAbort(owner, "first");
	assert.equal(owner.paused, false);
	observeAbort(owner, "second");
	assert.equal(owner.paused, true);
});

test("a slow acknowledgement removes exactly one item in the original conversation", async () => {
	const store = createConversations();
	store.select(worker);
	const owner = store.active.value;
	owner.queue.push({ id: 1 }, { id: 2 });
	const ack = Promise.withResolvers();
	const sending = sendHead(owner, () => ack.promise);
	await sendHead(owner, () => assert.fail("overlapping send"));
	store.select(host);
	store.active.value.queue.push({ id: 3 });
	ack.resolve({ ok: true });
	await sending;
	assert.deepEqual(store.active.value.queue, [{ id: 3 }]);
	store.select({ ...worker, sid: "reconnected" });
	assert.deepEqual(store.active.value.queue, [{ id: 2 }]);
	assert.equal(store.active.value.sending, null);
});

test("a failed send stays once and requires explicit retry, busy is transient", async () => {
	const owner = createConversations().active.value;
	owner.queue.push({ id: 1 });
	await sendHead(owner, () => ({ ok: false, message: "busy" }));
	assert.deepEqual(owner.queue, [{ id: 1 }]);
	await sendHead(owner, () => ({ ok: false, message: "offline" }));
	assert.deepEqual(owner.queue, [{ id: 1, error: "offline" }]);
	await sendHead(owner, () => assert.fail("silent retry"));
	owner.queue[0].error = "";
	await sendHead(owner, () => ({ ok: true }));
	assert.equal(owner.queue.length, 0);
});

test("clearing and adding a new item during a send cannot remove the new head", async () => {
	const owner = createConversations().active.value;
	owner.queue.push({ id: 1 });
	const sending = sendHead(owner, () => ({ ok: true }));
	owner.queue = [{ id: 2 }];
	await sending;
	assert.deepEqual(owner.queue, [{ id: 2 }]);
});
