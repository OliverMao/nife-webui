import { Activity } from "./Loading.jsx";
import { PageHeaderFrame } from "@vetta-org/theme-ui/app-shell/PageHeaderFrame";
import { PageHeaderTitle } from "@vetta-org/theme-ui/app-shell/PageHeaderTitle";
import { PageHeaderActionGroup } from "@vetta-org/theme-ui/app-shell/PageHeaderActionGroup";
import { ButtonGroup, ButtonGroupItem } from "@vetta-org/ui/button-group";
import { GlassButton } from "@vetta-org/ui/glass-button";
import { cn } from "@vetta-org/ui/utils";
import { useTracked } from "../hooks.js";
import * as S from "../store.js";

function SubagentChip({ child }) {
	return (
		<span className="inline-flex h-5 shrink-0 items-center gap-1 rounded-full bg-secondary px-1.5 text-[10px] font-medium text-secondary-foreground">
			<span className="inline-flex h-1.5 w-1.5 rounded-full bg-primary" />
			{child.agent || "agent"}
			{child.count > 1 ? <span>×{child.count}</span> : null}
		</span>
	);
}

export default function Topbar() {
	const t = useTracked(() => ({
		title: S.title.value,
		landing: S.landing.value,
		draft: Boolean(S.draft.value),
		mode: S.composerMode.value,
		cwd: S.projectName(S.draft.value?.cwd ?? S.state.value.cwd),
		collapsed: S.collapsed.value,
		narrow: S.narrow.value,
		subagents: S.draft.value ? [] : S.subagents.value,
		materialCount: S.draft.value ? 0 : S.materialItems.value.length,
		materialOpen: S.materialOpen.value,
		privateMode: S.privateMode.value,
		privateBusy: S.privateBusy.value || S.newBusy.value,
		changingPrivacy: S.privateBusy.value,
		online: S.online.value,
		streaming: S.streaming.value,
	}));
	const triggerVisible = t.collapsed || t.narrow;

	return (
		<PageHeaderFrame className="app-page-header !mb-0" triggerVisible={false}>
			<div className="no-drag flex min-w-0 items-center gap-1.5">
				{triggerVisible ? (
					<ButtonGroup blur={false} className="shrink-0">
						<ButtonGroupItem
							title="展开侧边栏"
							aria-label="展开侧边栏"
							onClick={t.narrow ? () => (S.sidebarOpen.value = true) : S.toggleSidebar}
							icon={<span className="icon-[solar--sidebar-minimalistic-linear] h-4 w-4" />}
						/>
						<ButtonGroupItem
							title="新会话"
							aria-label="新会话"
							onClick={() => void S.newSession()}
							icon={<span className="icon-[solar--pen-2-linear] h-4 w-4" />}
						/>
					</ButtonGroup>
				) : null}
				<PageHeaderTitle title={t.landing ? (t.draft ? "新会话" : t.mode === "chat" ? "聊天" : t.mode === "agent" ? "Agent" : "工作") : t.title || "Nife"} />
				{t.landing && <span className="hidden truncate text-[12px] text-muted-foreground/80 sm:inline">{t.cwd}</span>}
			</div>
			<PageHeaderActionGroup>
				{t.subagents.map((child) => (
					<SubagentChip key={child.id} child={child} />
				))}
				{t.materialCount > 0 ? (
					<GlassButton
						active={t.materialOpen}
						title={`素材 · ${t.materialCount} 项`}
						aria-label={`素材，${t.materialCount} 项`}
						icon={<span className="icon-[solar--gallery-linear] h-4 w-4" aria-hidden="true" />}
						onClick={() => {
							S.materialOpen.value = !S.materialOpen.value;
						}}
					/>
				) : null}
				<GlassButton
					active={t.privateMode}
					disabled={t.privateBusy}
					aria-pressed={t.privateMode}
					aria-label={t.privateMode ? "关闭隐私对话" : "开启隐私对话"}
					title={
						t.draft && t.privateMode ? "关闭草稿的隐私模式" : t.privateMode
							? "隐私对话 · 点击关闭并丢弃本地会话"
							: "开启隐私对话 · 本地不保存会话文件，工具操作和上传仍可能留存"
					}
					icon={t.changingPrivacy ? <Activity size={16} /> :
						<span
							className={cn(
								"h-4 w-4",
								t.privateMode ? "icon-[solar--eye-closed-linear]" : "icon-[solar--eye-linear]",
							)}
							aria-hidden="true"
						/>
					}
					onClick={() => void S.togglePrivateMode()}
				/>
				{triggerVisible && (
					<GlassButton title="设置" aria-label="设置" icon={<span className="icon-[solar--settings-linear] h-4 w-4" />} onClick={() => void S.openSettings("general")} />
				)}
				{t.online && t.streaming ? (
					<Activity variant="signal" size={16} className="text-primary" label="运行中" />
				) : (
					<span className={cn("mx-1 inline-block h-2 w-2 rounded-full", t.online ? "bg-emerald-500" : "bg-destructive")}
						title={t.online ? "在线" : "离线"} />
				)}
			</PageHeaderActionGroup>
		</PageHeaderFrame>
	);
}
