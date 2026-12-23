import { mathRenderer, renderMarkdown } from "./markdown.js";

const htmlCache = new WeakMap();

/** Markdown is rendered once per block; committed blocks never change. */
export const mdOf = (block) => {
	const renderer = mathRenderer.value;
	let cached = htmlCache.get(block);
	if (!cached || cached.renderer !== renderer) {
		cached = { renderer, html: renderMarkdown(block.text) };
		htmlCache.set(block, cached);
	}
	return cached.html;
};

export const blocksOf = (message) => (Array.isArray(message.content) ? message.content : []);

const pad2 = (n) => String(n).padStart(2, "0");

/**
 * The message's own timestamp (epoch ms, set by the agent when it was appended), ready for display:
 * a short label for the row - time today, date+time earlier - and the full value for the tooltip.
 * A message without a usable timestamp renders no label at all.
 */
export function stampOf(message) {
	const value = message?.timestamp;
	if (typeof value !== "number" || !Number.isFinite(value)) return null;
	const date = new Date(value);
	if (Number.isNaN(date.getTime())) return null;
	const hm = `${pad2(date.getHours())}:${pad2(date.getMinutes())}`;
	const full = `${date.getFullYear()}-${pad2(date.getMonth() + 1)}-${pad2(date.getDate())} ${hm}:${pad2(date.getSeconds())}`;
	const now = new Date();
	const label = date.toDateString() === now.toDateString()
		? hm
		: date.getFullYear() === now.getFullYear()
			? `${pad2(date.getMonth() + 1)}-${pad2(date.getDate())} ${hm}`
			: full.slice(0, 16);
	return { label, full };
}

export const imagesOf = (content) => (Array.isArray(content) ? content.filter((b) => b?.type === "image") : []);

/** Speech clips a tool (tts) handed back; same base64+mimeType shape as image blocks. */
export const audioOf = (content) => (Array.isArray(content) ? content.filter((b) => b?.type === "audio") : []);

export const dataUrl = (image) => {
	if (typeof image?.url === "string" && image.url) return image.url;
	if (typeof image?.data === "string" && /^https?:\/\//i.test(image.data)) return image.data;
	return `data:${image.mimeType};base64,${image.data}`;
};

export const textOf = (content) => {
	if (typeof content === "string") return content;
	if (!Array.isArray(content)) return "";
	return content
		.filter((b) => b?.type === "text")
		.map((b) => b.text)
		.join("\n");
};

const VERBS = {
	bash: "Ran",
	read: "Read",
	write: "Wrote",
	edit: "Edited",
	grep: "Searched",
	find: "Listed",
	ls: "Listed",
	web_search: "Searched web",
	web_fetch: "Fetched",
	image_gen: "Generated",
	subagent: "Delegated",
};
const ARG_KEYS = ["command", "file_path", "path", "pattern", "query", "url", "prompt"];

export const toolLabel = (block) => VERBS[block.name] ?? block.name;

export const toolArg = (block) => {
	const args = block.arguments ?? {};
	if (block.name === "subagent") {
		const first = Array.isArray(args.tasks) ? args.tasks[0] : Array.isArray(args.chain) ? args.chain[0] : undefined;
		const agent = typeof args.agent === "string" ? args.agent : (first?.agent ?? "");
		const task = typeof args.task === "string" ? args.task : (first?.task ?? "");
		const label = [agent, task].filter(Boolean).join(" · ");
		const extra = Array.isArray(args.tasks) ? args.tasks.length - 1 : Array.isArray(args.chain) ? args.chain.length - 1 : 0;
		const text = extra > 0 ? `${label} (+${extra})` : label;
		return text.length > 90 ? `${text.slice(0, 90)}…` : text;
	}
	const key = ARG_KEYS.find((k) => typeof args[k] === "string");
	if (!key) return "";
	const value = args[key].trim().replace(/\s+/g, " ");
	return value.length > 90 ? `${value.slice(0, 90)}…` : value;
};
