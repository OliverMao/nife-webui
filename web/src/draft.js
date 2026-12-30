import { reactive } from "./reactivity.js";

// Drafts are tab-local. Never repoint the SSE stream or the outgoing queue
// of the active conversation until the new session has been opened.
export function createDraft({ cwd, mode, host = "", privateMode = false, model, level }) {
	return reactive({
		cwd, mode, host, privateMode, model, level,
		text: "", attachments: [], files: [], pastes: new Map(), preparing: 0,
	});
}

export function hasDraftContent(editor) {
	return Boolean(editor.text || editor.attachments.length || editor.files.length || editor.preparing);
}

// Moving a blank session's input into a draft must leave its pending queue intact.
export function moveInput(source, destination) {
	if (hasDraftContent(destination) || source.preparing || source.attachments.some((image) => image.loading)) return false;
	for (const key of ["text", "pastes", "attachments", "files"]) destination[key] = source[key];
	source.text = "";
	source.pastes = new Map();
	source.attachments = [];
	source.files = [];
	return true;
}

export function draftRequest(draft) {
	const { mode, cwd, host, privateMode } = draft;
	if (privateMode && (host || mode === "agent")) throw new Error("隐私对话仅支持本机工作和聊天模式");
	if (host && mode === "chat") throw new Error("聊天模式不支持远程项目");
	if (!cwd) throw new Error("请先选择项目");
	if (host) return { mode, host, path: cwd };
	return privateMode ? { mode, cwd, private: true } : { mode, cwd };
}

// Configure only the new runtime. A retry after a settings or snapshot
// failure reuses that runtime and never posts to the previous session.
export async function prepareDraft(draft, post) {
	const body = draftRequest(draft);
	const key = JSON.stringify(body);
	if (draft.created?.key !== key) {
		const result = await post("new", body);
		if (!result.ok || !result.data?.sid) throw new Error(result.message || "无法创建会话");
		if (Boolean(result.data.private) !== draft.privateMode) throw new Error("隐私状态不一致，已保留草稿，请检查服务版本");
		draft.created = { key, destination: result.data };
	}
	const destination = draft.created.destination;
	const { model, level } = draft;
	if (model?.id && model.provider) {
		const result = await post("model", { provider: model.provider, id: model.id }, destination.sid);
		if (!result.ok) throw new Error(result.message || "无法设置模型");
	}
	if (level) {
		const result = await post("thinking", { level }, destination.sid);
		if (!result.ok) throw new Error(result.message || "无法设置思考强度");
	}
	return destination;
}
