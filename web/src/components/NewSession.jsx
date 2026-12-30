import { NewSessionPageLayoutView } from "@vetta-org/theme-ui/chat/NewSessionPageLayoutView";
import { useTracked } from "../hooks.js";
import * as S from "../store.js";
import Composer, { WorkspaceChip, WorkspacePicker } from "./Composer.jsx";

const modes = [
	["work", "工作", "icon-[solar--code-linear]"],
	["chat", "聊天", "icon-[solar--chat-round-linear]"],
	["agent", "Agent", "icon-[solar--cpu-linear]"],
];

function Welcome() {
	const t = useTracked(() => ({
		mode: S.composerMode.value,
		privateMode: S.privateMode.value,
		host: !S.draft.value && S.state.value.sid === "host",
		busy: S.newBusy.value || S.switching.value,
	}));
	const subtitle = t.privateMode ? "隐私对话不会写入历史记录，关闭后无法恢复。"
		: t.host ? "已连接终端会话，这里的消息也会显示在终端中。"
		: t.mode === "chat" ? "聊聊你的想法，或者一起理清问题。"
		: "选择项目，描述你想完成的任务。";
	return (
		<div className="welcome w-full px-2 sm:px-4">
			<div className="mx-auto w-full max-w-2xl">
				<h1>{t.mode === "chat" ? "今天想聊点什么？" : "今天想做点什么？"}</h1>
				<p>{subtitle}</p>
				<div className="welcome-options">
					<div role="group" aria-label="会话模式" className="mode-options">
						{modes.map(([mode, label, icon]) => (
							<button key={mode} type="button" disabled={t.busy} title={label} aria-label={label}
								aria-pressed={mode === t.mode} onClick={() => void S.chooseDraftMode(mode)}>
								<span aria-hidden="true" className={icon + " size-4"} />
								{mode === t.mode && label}
							</button>
						))}
					</div>
					<WorkspaceChip />
				</div>
			</div>
		</div>
	);
}

export default function NewSession() {
	return (
		<>
			<NewSessionPageLayoutView
				dropZone={(children) => <section className="new-session relative flex min-h-0 flex-1 flex-col">{children}</section>}
				hero={<Welcome />}
				inputBar={<Composer home />}
				isShort={false}
			/>
			<WorkspacePicker />
		</>
	);
}
