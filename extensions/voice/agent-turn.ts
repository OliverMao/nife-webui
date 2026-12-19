import type { ExtensionAPI } from "nife-coding-agent";

// Only an instruction in the current user turn can open tools. Conversation history, quoted
// examples, pasted files and the assistant's suggested next step never grant access.
export function requestsAgentAction(prompt: string): boolean {
	const input = prompt.trim().split(/\r?\n\[attached\] /, 1)[0].normalize("NFKC");
	const first = input.split(/\r?\n/, 1)[0].trim();
	if (!first || first.startsWith("[attached") || /^[>"'“‘「『\x60]/.test(first)) return false;
	// A second line can narrow permission, never expand it.
	if (/只聊天|仅对话|(?:不要|不用|禁止|别|不许)(?:实际|真的|任何|再|使用|调用)*(?:操作|执行|调用|运行|工具)|\b(?:no tools?|do not execute|don['’]t (?:use tools|execute))\b/i.test(input)) return false;
	const text = first.replace(/“[^”]*”|「[^」]*」|"[^"]*"|\x60[^\x60]*\x60/g, "…").toLowerCase();
	const zh = text.replace(/\s+/g, "");
	// Err on the side of conversation for hypotheticals, instructions about commands and refusals.
	if (/不要|不用|不必|无需|别(?:再|去|用|查|动|改|调|执|跑|搜|读|写|打|帮|做)|禁止|只(?:想|是)?(?:聊|说|讲|解释|讨论|回答)|先不|暂不/.test(zh)) return false;
	if (/\b(?:do not|don['’]t|never|without|no tools?|just (?:talk|explain|discuss|tell me))\b/.test(text)) return false;

	const request = zh
		.replace(/^(?:嗨|你好|好的?|嗯|那|对了|然后|接下来|现在|nife)[,，。!！、]*/i, "")
		.replace(/^(?:(?:请你|请|麻烦你?|能不能|可以|能否|能|帮我|替我|给我|帮忙|你|先|再|去|直接|实际|现在)[,，、]*)+/, "");
	if (/^(?:怎么|怎样|如何|为什么|如果|假如|什么|是否|讲|解释|介绍|教|告诉|讨论|分析一下为什么|说说)/.test(request)) return false;
	// A direct request to look something up may itself include a question.
	if (/^(?:用|使用|调用|启用|允许使用|允许调用|通过)(?:一下|下)?(?:你的|可用的|相关的)?工具(?:来|帮|去|[,:。!、]|$|查|搜|读|看|检查|执行|跑|打|改|修|写|分|做|获)/.test(request)) return true;
	if (/^(?:查一下|搜索|联网搜索|查询|查下|上网查|搜一下)(?:是?什么意思|是什么|有什么用|有什么风险|的意思)[吗呢啊吧?。!]*$/.test(request)) return false;
	if (/^(?:联网(?:搜索|查|搜)|上网(?:查|搜)|搜索|搜一下|搜一搜|查一下|查一查|查询|查找|检索|查下|浏览网页|打开网页|访问(?:http|网站))/.test(request)) return true;
	if (zh !== request && /^(?:查(?!看)|搜).+/.test(request)) return true;
	if (/(?:太慢|好慢|很慢|失败了?|出错了?|不成功|卡住了?|很麻烦|好麻烦|没反应|没用|没必要|好烦|很难|太难)[啊啦了呢嘛吧?。!]*$/.test(request)) return false;
	if (/(?:怎么|如何|为什么|什么是|是什么意思|是什么|多久|多长时间|多少钱|有必要|是否需要|会不会|可不可以|能不能|有什么|有没有|哪些|哪种|好不好|有用吗|是不是|对吗|安全吗|意味着什么|举个例子|会怎样|的原理|的步骤|的方法|的命令|的意思|之前要|需要什么|要注意什么)/.test(request)) return false;
	if (/^(?:看看?|分析|检查|读|解释|理解)(?:一下|下)?(?:下面|以下|这段|这句|这行|这份|我贴的)/.test(request)) return false;
	if (/^把/.test(request) && !/(?:修好|改成|改为|删掉|删除|移到|保存|写入|打开|跑起来|启动|部署|提交|更新|重命名|列出来)/.test(request)) return false;
	if (/^(?:运行|执行|跑(?:一遍|一下|下|个|一轮)?|启动|重启|编译|构建|部署|安装|提交|推送|拉取|克隆|切换分支|打包)(?:一下|下|一遍)?(?:项目|测试|单测|单元测试|应用|开发服务|服务|脚本|代码|指令|命令|终端|仓库|程序|用例|所有|本地|这个|当前|npm|pnpm|yarn|git|python|node|bash|cargo|go|make|…)/.test(request)) return true;
	if (/^(?:检查|查看|看一?下|看看|读取?|打开|列出|扫描|分析|排查|定位|调试|修改|改一下|修复|修一下|更新|编辑|写入|保存|创建|新建|删除|重命名|整理|总结|对比|把)(?:一下|下)?[^。!?]{0,28}(?:项目|仓库|工作区|代码库|源码|代码|文件|目录|附件|日志|分支|依赖|报错|bug|故障|提交|测试|改动|变更|git|readme|[a-z0-9_-]+\.[a-z]{1,8}|[\\/])/.test(request)) return true;

	const en = text
		.replace(/^(?:hey |hi )?nife[,! ]+/i, "")
		.replace(/^(?:(?:please|now|actually|can you|could you|would you|will you|help me|go ahead and|i want you to)[ ,]+)+/, "");
	if (/^(?:use|invoke|enable|call) (?:a |the |your |available )?tools?\b/.test(en)) return true;
	if (/^(?:search (?:the )?(?:web|internet|repo|project|files?|for)\b|look up\b|browse |(?:fetch|open) https?:\/\/)/.test(en)) return true;
	if (/\b(?:what does|how (?:do|to|long|much)|what if|why|mean[sd]?|for example|this (?:code snippet|line of code)|the following code)\b/.test(en)) return false;
	return /^(?:run|execute|build|test|compile|check|inspect|read|open|list|scan|debug|fix|edit|update|write|create|save|delete|rename|install|deploy|commit|push|pull|review|summarize)\s+.{0,50}(?:\b(?:tests?|suite|project|repo(?:sitory)?|workspace|code(?:base)?|files?|folder|directory|logs?|branch|server|build|script|commands?|changes|diff|git|npm|pnpm|yarn|pytest|python|node|cargo|bash|readme|attachments?)\b|[\w-]+\.\w+|[\\/])/.test(en);
}

const VOICE = `你是 Nife，正在和用户实时对话。用用户正在使用的语言，像熟悉上下文的同事一样接话。
先回应用户最新的意思。用户插话、纠正或换话题时，按最新要求继续，不要重播上一段。用户只是想聊聊时，顺着话题自然回应。
通常先用一两句给出结论和最有用的细节。需要深入解释或用户要求展开时再展开。表达适合朗读，避免开场套话、重复问题、念出格式标记、长链接或日志，也不必每次都反问。
你收到的可能是语音转写。结合上下文理解口误、同音词和说话时的停顿。关键的人名、数字、文件名或操作对象有歧义时，只问一句具体的问题。不要编造没听清的部分，也不要声称听到了原始音频。`;

const CONVERSATION = VOICE + `

当前只对话。根据已知信息直接回答，讨论做法时可以举例。不要把讨论、举例或上轮任务当成新的执行请求。
本轮无法使用工具。不要假装查询、执行或在后台继续工作。确实需要外部信息时，简短说明还缺什么，必要时提示用户可以直接说“帮我查一下…”。无需主动解释工具权限。`;

const TASK = VOICE + `

用户在这一轮明确要求实际操作。只完成本轮指定的目标，已有结果足够时就停止调用工具。不要顺带扫描项目、扩大修改范围或自动继续旧任务。
执行进度会显示在界面上，避免逐步播报命令。需要用户决定或遇到阻碍时再打断。最后先说实际结果和验证情况，失败或未验证的部分要明确说清。`;

// This is per runtime, not global. Project the model's request instead of changing the session's
// active tools: nife persists tool loadouts in the transcript, including across reload and retry.
export function installAgentTurns(api: ExtensionAPI, isAgent: () => boolean) {
	let task = false;
	api.on("before_agent_start", event => {
		task = false;
		if (!isAgent()) return;
		task = requestsAgentAction(event.prompt);
		return { systemPrompt: task ? event.systemPrompt + "\n\n" + TASK : CONVERSATION };
	});
	api.on("context_with_system", event => {
		if (!isAgent() || task) return;
		return {
			messages: event.messages.map(message => {
				if (message.role !== "system") return message;
				const { toolsAdded, toolsRemoved, ...rest } = message;
				return rest;
			}),
		};
	});
	api.on("agent_settled", () => { task = false; });

	// Even a provider that emits a tool call without a declaration cannot execute it.
	return () => isAgent() && !task
		? { block: true as const, reason: "本轮是对话，请直接回答。需要实际操作时，请用户明确提出请求。" }
		: undefined;
}
