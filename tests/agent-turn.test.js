import test from "node:test";
import assert from "node:assert/strict";
import { installAgentTurns, requestsAgentAction } from "../extensions/voice/agent-turn.ts";

test("ordinary questions, examples and negated instructions are tool-free", () => {
	for (const prompt of [
		"你好呀", "今天天气怎么样？", "你觉得这个项目怎么样", "如何修复这个 bug？", "怎么跑测试？",
		"运行测试是什么意思？", "解释一下 git status", "查一下是什么意思？", "执行脚本有什么风险？",
		"运行测试需要多久？", "用工具是什么意思？", "帮我看看这段代码是什么意思", "运行测试会不会很慢？",
		"帮我写一个排序算法", "看看下面这段代码", "把这个项目介绍一下", "联网是什么原理？",
		"帮我分析一下这段代码", "调用工具有什么用？", "运行测试之前要先安装依赖吗？",
		"打开文件失败了", "运行测试很慢", "运行测试\n不要实际执行", "Run tests\nNo tools please",
		"不要查文件，我们先讨论", "别跑测试", "我只是想聊聊代码", "写一个排序算法给我看",
		"如果我说‘帮我跑测试’，你会怎么办？", "你能帮我解释一下这个项目吗？", "能不能说说如何修改文件？",
		"“请使用工具检查项目”这句话怎么翻译？", "说说你的工具", "这句怎么读？\n请帮我运行测试。",
		"帮我想一想这个项目名字", "你会使用工具吗？", "请给我一个例子", "谢谢，继续聊吧。",
		"[attached] {\"name\":\"run tests\"}", "What does run tests mean?", "Can you explain how to edit a file?",
		"Please don't run the tests", "How do I check this repo?", "We should run tests someday",
		"Run tests without using tools? Just explain.", "Tell me about tools", "I would love to discuss the repo.",
		"Check this code snippet", "Run tests means what?", "Read the following code",
	]) assert.equal(requestsAgentAction(prompt), false, prompt);
});

test("explicit voice and keyboard tasks can use tools for one turn", () => {
	for (const prompt of [
		"帮我跑一下测试，告诉我结果。", "跑测试", "请运行 npm test", "帮我执行一下这个脚本",
		"检查一下当前项目的状态", "帮我看看这个仓库", "请你查看 README.md", "帮我读一下附件",
		"麻烦你帮我查一下北京天气", "请联网搜索最新消息", "查一下现在的时间", "请使用工具，获取当前信息",
		"用工具帮我看看", "请修改这个文件", "把这个项目的 bug 修好", "请调用工具", "帮我修复这个报错",
		"请使用工具，看看这个项目有哪些文件", "帮我查北京天气", "上网搜一下怎么修电脑", "帮我搜最新新闻",
		"Can you open https://example.com?", "Please browse the web for examples",
		"Please run the tests", "Can you check the repo?", "Use tools to find out", "Run npm test",
		"Read README.md", "Please look up today's weather", "Search the web for Nife", "fix the code",
	]) assert.equal(requestsAgentAction(prompt), true, prompt);
});

function runtime(mode = "agent") {
	const handlers = {};
	const block = installAgentTurns({ on: (name, handler) => { handlers[name] = handler; } }, () => mode === "agent");
	return {
		before: prompt => handlers.before_agent_start({ prompt, systemPrompt: "my system prompt" }),
		context: messages => handlers.context_with_system({ messages })?.messages ?? messages,
		settle: () => handlers.agent_settled(),
		block,
	};
}

test("per-request filtering hides declarations, preserves session history and blocks stray calls", () => {
	const messages = [
		{ role: "system", content: "", toolsAdded: [{ name: "read" }] },
		{ role: "user", content: "hello" },
		{ role: "system", content: "more", toolsRemoved: [{ name: "read" }], toolsAdded: [{ name: "bash" }] },
	];
	const a = runtime();
	const b = runtime();
	const work = runtime("work");
	assert.match(a.before("今天天气怎么样").systemPrompt, /本轮无法使用工具/);
	assert.deepEqual(a.context(messages), [{ role: "system", content: "" }, messages[1], { role: "system", content: "more" }]);
	assert.equal(a.block().block, true);
	assert.match(b.before("帮我跑测试").systemPrompt, /my system prompt/);
	assert.equal(b.context(messages), messages);
	assert.equal(b.block(), undefined);
	assert.equal(a.block().block, true);
	b.settle();
	assert.equal(b.block().block, true);
	a.before("再跑一下测试");
	assert.equal(a.context(messages)[0].toolsAdded[0].name, "read");
	a.before("结果什么意思");
	assert.equal(a.block().block, true);
	assert.equal(work.before("Hi"), undefined);
	assert.equal(work.block(), undefined);
	assert.equal(work.context(messages), messages);
});

test("both modes address speech corrections and only explicit tasks inherit the work prompt", () => {
	const agent = runtime();
	const task = agent.before("帮我运行测试").systemPrompt;
	const chat = agent.before("不对，我刚才问的是怎么运行").systemPrompt;
	for (const prompt of [task, chat]) {
		assert.match(prompt, /语音转写/);
		assert.match(prompt, /用户插话、纠正/);
	}
	assert.match(task, /已有结果足够时就停止调用工具/);
	assert.doesNotMatch(chat, /my system prompt|用户在这一轮明确要求实际操作/);
	assert.equal(agent.block().block, true);
});
