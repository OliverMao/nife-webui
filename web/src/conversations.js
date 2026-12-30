import { computed, reactive, shallowRef } from "./reactivity.js";

// Kept only in this tab. Async work holds its original object even while another
// conversation is visible, including uploads that finish after a switch.
function conversation() {
	return reactive({
		text: "", attachments: [], files: [], pastes: new Map(), preparing: 0,
		queue: [], paused: false, sending: null, checking: false, pending: false,
		fresh: false, compacting: false, lastAbortId: undefined,
	});
}

export function createConversations() {
	const saved = new Map();
	const active = shallowRef(conversation());
	let key;
	const field = (name) => computed({
		get: () => active.value[name],
		set: (value) => { active.value[name] = value; },
	});
	function select(session, moveDraft = false) {
		const next = session.private ? session.sid : session.sessionFile || session.sessionId;
		// A terminal conversation can gain its first file while a draft or send is pending.
		const previousKey = !session.private && session.sessionFile && session.sessionId;
		if (previousKey && previousKey === key) key = next;
		if (key === next) return false;
		const old = active.value;
		if (key && (old.text || old.attachments.length || old.files.length || old.preparing ||
			old.queue.length || old.sending || old.compacting)) saved.set(key, old);
		const target = saved.get(next) ?? (previousKey ? saved.get(previousKey) : undefined) ?? conversation();
		saved.delete(next);
		if (previousKey) saved.delete(previousKey);
		if (moveDraft && !old.preparing && !target.text && !target.files.length && !target.attachments.length) {
			for (const name of ["text", "attachments", "files", "pastes"]) target[name] = old[name];
			old.text = "";
			old.attachments = [];
			old.files = [];
			old.pastes = new Map();
		}
		active.value = target;
		key = next;
		return true;
	}
	function forget(id) {
		saved.delete(id);
		if (id === key) {
			key = undefined;
			active.value = conversation();
		}
	}
	return { active, field, select, forget, parked: (id) => saved.get(id) };
}

// The snapshot also carries the most recent abort, including stops during an SSE outage.
// A later refresh must never undo an explicit Resume for that same stop.
export function observeAbort(owner, lastAbortId) {
	if (!lastAbortId || owner.lastAbortId === lastAbortId) return;
	owner.lastAbortId = lastAbortId;
	if (owner.queue.length) owner.paused = true;
}

// A request may finish after Clear, after another item was added, or in another
// tab view. Acknowledge only its own id, never whichever row is currently first.
export async function sendHead(owner, post) {
	const head = owner.queue[0];
	if (!head || head.error || owner.paused || owner.sending || owner.checking || owner.compacting) return;
	owner.sending = head.id;
	try {
		const result = await post(head);
		if (owner.queue[0]?.id !== head.id) return;
		if (result.ok) owner.queue = owner.queue.slice(1);
		else if (result.message !== "busy") owner.queue = [{ ...head, error: result.message || "发送失败" }, ...owner.queue.slice(1)];
		return result;
	} finally {
		owner.sending = null;
	}
}
