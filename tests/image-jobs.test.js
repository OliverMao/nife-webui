import test from "node:test";
import assert from "node:assert/strict";
import { snapshotImageJobs, updateImageJobs } from "../web/src/image-jobs.js";

const start = (toolCallId, args = {}) => ({ type: "tool_execution_start", toolCallId, toolName: "image_gen", args });
const result = toolCallId => ({ type: "message_end", message: { role: "toolResult", toolCallId } });
const call = id => ({ type: "toolCall", name: "image_gen", id });

test("only image generation starts a placeholder, keeping just the display metadata", () => {
	const e = start("a", { size: "1536x1024", prompt: "private", apiKey: "secret", images: ["ref"] });
	assert.deepEqual(updateImageJobs([], { ...e, toolName: "read" }), []);
	const jobs = updateImageJobs([], e);
	assert.deepEqual(jobs, [{ type: "image-loading", id: "a", edit: false, ratio: 1.5 }]);
	assert.equal(updateImageJobs(jobs, e), jobs);
	assert.equal(updateImageJobs([], start("b", { size: "auto" }))[0].ratio, 1);
});

test("concurrent edit and generate calls finish independently in either event order", () => {
	const jobs = updateImageJobs(updateImageJobs([], start("a")), start("b", { mode: "edit", size: "1024x1536" }));
	const remaining = updateImageJobs(jobs, result("a"));
	assert.deepEqual(remaining, [{ type: "image-loading", id: "b", edit: true, ratio: 2 / 3 }]);
	assert.deepEqual(updateImageJobs(remaining, { type: "tool_execution_end", toolCallId: "a" }), remaining);
	assert.deepEqual(updateImageJobs(remaining, { type: "tool_execution_end", toolCallId: "b", isError: true }), []);
	for (const type of ["agent_settled", "worker_error", "agent_start"]) {
		assert.deepEqual(updateImageJobs(jobs, { type, aborted: true }), []);
	}
});

test("reconnect restores just unfinished calls in the current batch, never historical ones", () => {
	const history = [
		{ role: "assistant", content: [call("old")] },
		{ role: "user", content: "draw" },
		{ role: "assistant", content: [call("a"), call("b"), { ...call("c"), name: "read" }] },
		result("a").message,
	];
	assert.deepEqual(snapshotImageJobs(history, false), []);
	assert.deepEqual(snapshotImageJobs(history, true), updateImageJobs([], start("b")));
	assert.deepEqual(snapshotImageJobs([...history, { role: "user" }], true), []);
	assert.deepEqual(snapshotImageJobs([...history, { role: "assistant", content: [] }], true), []);
});
