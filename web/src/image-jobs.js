// Keep only presentation metadata. Tool arguments may contain credentials or input images.
function imageJob(id, args) {
	const size = typeof args?.size === "string" && args.size.match(/^(\d{1,5})\s*[x×]\s*(\d{1,5})$/i);
	const ratio = size && +size[1] && +size[2] ? +size[1] / +size[2] : 1;
	return { type: "image-loading", id, edit: args?.mode === "edit", ratio: Math.min(2, Math.max(0.5, ratio)) };
}

export function updateImageJobs(jobs, event) {
	switch (event.type) {
		case "agent_start":
		case "agent_settled":
		case "worker_error":
			return jobs.length ? [] : jobs;
		case "tool_execution_start":
			if (event.toolName !== "image_gen" || !event.toolCallId || jobs.some(job => job.id === event.toolCallId)) return jobs;
			return [...jobs, imageJob(event.toolCallId, event.args)];
		case "message_end":
			if (event.message?.role !== "toolResult") return jobs;
			return jobs.filter(job => job.id !== event.message.toolCallId);
		case "tool_execution_end":
			return jobs.filter(job => job.id !== event.toolCallId);
		default:
			return jobs;
	}
}

// The start event may predate a reconnect. Only the latest assistant tool batch
// can still be running. Never revive unresolved calls from earlier turns.
export function snapshotImageJobs(messages, streaming) {
	if (!streaming) return [];
	const finished = new Set();
	for (let i = messages.length - 1; i >= 0; i--) {
		const message = messages[i];
		if (message.role === "toolResult") finished.add(message.toolCallId);
		if (message.role === "user") break;
		if (message.role !== "assistant") continue;
		if (message.errorMessage || !Array.isArray(message.content)) break;
		return message.content
			.filter(block => block?.type === "toolCall" && block.name === "image_gen" && block.id && !finished.has(block.id))
			.map(block => imageJob(block.id, block.arguments));
	}
	return [];
}
