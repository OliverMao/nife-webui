import { Activity, BusyLabel } from "./Loading.jsx";
import { useState } from "react";
import { SidebarPanel, SidebarTopBar } from "@vetta-org/theme-ui/sidebar";
import { ProjectsPanelView } from "@vetta-org/theme-ui/project/ProjectsPanelView";
import { ProjectGroupView } from "@vetta-org/theme-ui/project/ProjectGroupView";
import { SessionRowView } from "@vetta-org/theme-ui/project/SessionRowView";
import { GlassButton } from "@vetta-org/ui/glass-button";
import { cn } from "@vetta-org/ui/utils";
import { useTracked } from "../hooks.js";
import * as S from "../store.js";
import TunnelMenu from "./TunnelMenu.jsx";

const navItemClass =
	"no-drag relative z-20 flex w-full items-center gap-2 rounded-md px-2 py-1.5 text-left text-[13px] transition-colors";

function Navigation() {
	const draft = useTracked(() => Boolean(S.draft.value));
	return (
		<div className="sidebar-nav">
			<button type="button" className={cn(navItemClass, "hover:bg-accent/60", draft && "bg-accent")} onClick={() => void S.newSession()}>
				<span className="icon-[solar--pen-2-linear] size-4" />新会话
			</button>
			<button type="button" className={cn(navItemClass, "hover:bg-accent/60")} onClick={S.openSearch}>
				<span className="icon-[solar--magnifer-linear] size-4" />搜索对话
				<kbd className="ml-auto text-[11px] text-muted-foreground">Ctrl K</kbd>
			</button>
			<button type="button" className={cn(navItemClass, "hover:bg-accent/60")} onClick={() => void S.openModelManager()}>
				<span className="icon-[solar--widget-2-linear] size-4" />模型管理
			</button>
		</div>
	);
}

function SessionRow({ session, opts = {} }) {
	const { active, renaming, pinned } = useTracked(() => ({
		active: !S.draft.value && (session.private ? session.sid === S.state.value.sid : Boolean(session.path && session.path === S.currentFile.value)),
		renaming: Boolean(session.path && S.renaming.value === session.path),
		pinned: opts.pinned ?? S.isPinned(session.path),
	}));
	const label = S.sessionTitle(session) || session.name || session.path || "会话";
	const row = (
		<SessionRowView
			key={session.path || session.sid || label}
			active={active}
			label={label}
			sessionPath={session.path}
			pinned={pinned}
			running={false}
			scheduled={false}
			waiting={false}
			renaming={renaming}
			moreLabel="会话操作"
			titleExtra={session.device ? `ssh:${session.device}` : session.cwd}
			iconClassName={session.running ? "invisible" : session.private ? "icon-[solar--lock-keyhole-linear]" : undefined}
			onOpenContextMenu={(event) => session.private ? event.preventDefault() : S.openSessionMenu(event, session)}
			onRename={(name) => void S.commitRename(session, name)}
			onRenameDone={S.cancelRename}
			onSelect={() => {
				if (opts.onSelect) opts.onSelect();
				else if (session.private && session.sid) S.switchBySid(session);
				else void S.switchTo(session.path);
			}}
		/>
	);
	// The theme only accepts an icon class. Reserve its 14px slot next to the pin.
	return (
		<div className="relative">
			{row}
			{session.running && !renaming && (
				<Activity className="pointer-events-none absolute left-4 top-1/2 -translate-y-1/2 text-primary" variant="signal" label="运行中" />
			)}
		</div>
	);
}

function RunningSection() {
	const rows = useTracked(() => S.runningRows.value);
	const sections = [
		["运行中", rows.filter((row) => row.running)],
		["刚刚完成", rows.filter((row) => row.done && !row.running)],
	];
	return sections.map(([title, items]) => items.length > 0 && (
		<section key={title} className="mb-3 px-1.5">
			<h2 className="sidebar-caption">{title}<span>{items.length}</span></h2>
			{items.map((row) => <SessionRow key={row.sid || row.path}
				session={{ ...row, name: row.name || S.projectName(row.cwd) || title }}
				opts={{ pinned: false }} />)}
		</section>
	));
}

function GroupView({ group, scrollParent }) {
	const [showAll, setShowAll] = useState(false);
	const { expanded, selected } = useTracked(() => ({
		expanded: !S.groupCollapsed(group.key),
		selected: S.draft.value ? "" : S.currentFile.value,
	}));
	const sessions = group.sessions ?? [];
	const limit = 6;
	const visible = showAll ? sessions : sessions.slice(0, limit);
	const active = sessions.find((session) => session.path === selected);
	if (!showAll && active && !visible.includes(active)) visible[limit - 1] = active;
	if (group.pinned) return (
		<section className="mb-3 px-1">
			<h2 className="sidebar-caption">置顶<span>{sessions.length}</span></h2>
			{sessions.map((session) => <SessionRow key={session.path} session={session} />)}
		</section>
	);
	const loading = expanded && group.loading;
	const running = !expanded && sessions.some((session) => session.running);
	return (
		<ProjectGroupView
			projectRow={{
				badge: undefined,
				displayName: (
					<>
						{(loading || running) && (
							<Activity className="mr-1.5 text-primary" variant={loading ? "orbit" : "signal"} label={loading ? "载入会话" : "运行中"} />
						)}
						{group.name}
					</>
				),
				expanded,
				hasRunning: false,
				hasWaiting: false,
				isActive: group.current && Boolean(selected) && (!expanded || !active),
				newSessionTitle: "新建会话",
				onCollapse: () => void S.toggleProjectGroup(group),
				onExpand: () => void S.toggleProjectGroup(group),
				onNavigateProject: () => {
					S.expandProject(group.key);
					void S.ensureGroup(group.key);
				},
				onNewSession: () => void S.newSessionInGroup(group),
				onOpenContextMenu: (event) => S.openGroupMenu(event, group),
				projectCwd: group.cwd,
				projectType: "normal",
				remote: Boolean(group.device),
			}}
			emptySessions={
				<p className="px-2.5 py-1.5 pl-[36px] text-[12px] text-muted-foreground">
					{group.loading ? "载入中…" : "暂无会话"}
				</p>
			}
			sessions={{
				expanded,
				hasMore: sessions.length > limit,
				loading: false,
				labels: { collapse: "收起", expand: "显示全部 " + sessions.length + " 个会话" },
				onToggleShowAll: () => setShowAll(!showAll),
				scrollParent,
				sessions: visible.map((session) => ({ ...session, active: session.path === selected, key: session.path || session.sid })),
				showAll,
				renderSession: (session) => <SessionRow key={session.key} session={session} />,
			}}
		/>
	);
}

function SelectBar({ count, allPinned }) {
	if (count === 0) return null;
	return (
		<div className="flex items-center gap-2 px-2 py-1.5">
			<GlassButton
				icon={<span className="icon-[solar--pin-linear] h-3.5 w-3.5" aria-hidden="true" />}
				onClick={S.pinSelected}
			>
				{allPinned ? "取消置顶" : "置顶"}
			</GlassButton>
			<GlassButton
				className="text-destructive"
				icon={<span className="icon-[solar--trash-bin-trash-linear] h-3.5 w-3.5" aria-hidden="true" />}
				onClick={S.askDeleteSelected}
			>
				删除
			</GlassButton>
		</div>
	);
}

function PickingList({ scrollParent }) {
	const sessions = useTracked(() => S.orderedSessions.value);
	const selected = useTracked(() => S.selectedPaths.value);
	return (
		<div className="min-h-0 flex-1 overflow-y-auto px-1.5 pb-2">
			<div className="space-y-px">
				{sessions.map((session) => {
					const checked = selected.includes(session.path);
					return (
						<button
							key={session.path}
							type="button"
							className="flex w-full items-center gap-2 rounded-lg px-2 py-1.5 text-left text-[13px] hover:bg-accent/50"
							onClick={() => S.toggleSelected(session)}
						>
							<span
								className={cn(
									"flex h-3.5 w-3.5 shrink-0 items-center justify-center rounded-[4px] border",
									checked ? "border-primary bg-primary text-primary-foreground" : "border-border",
								)}
							>
								{checked ? <span className="icon-[solar--check-read-linear] h-3 w-3" aria-hidden="true" /> : null}
							</span>
							<span className="min-w-0 flex-1 truncate">{S.sessionTitle(session)}</span>
						</button>
					);
				})}
			</div>
		</div>
	);
}

export default function Sidebar({ floating, width, onResize, onResizeEnd }) {
	const [scrollEl, setScrollEl] = useState(null);
	const [modeOpen, setModeOpen] = useState(false);
	const tracked = useTracked(() => ({
		groups: S.sessionGroups.value,
		mode: S.mode.value,
		online: S.online.value,
		selecting: S.selecting.value,
		selectedCount: S.selectedCount.value,
		allPinned: S.allSelectedPinned.value,
		cwd: S.cwdLabel(S.state.value.cwd, S.state.value.remote),
		version: S.state.value.version,
		tunnelAvailable: S.state.value.tunnelAvailable,
	}));
	const { groups, selecting, selectedCount, allPinned, cwd } = tracked;

	const projects = groups.filter((group) => !group.pinned);
	const pinned = groups.find((group) => group.pinned);
	const sections = [
		{ key: "running", content: <RunningSection /> },
		{ key: "projects", content: (
			<div className="px-1.5">
				{pinned && <GroupView group={pinned} scrollParent={scrollEl} />}
				<h2 className="sidebar-caption">项目<span>{projects.length}</span></h2>
				{projects.map((group) => (
					<GroupView key={group.key} group={group} scrollParent={scrollEl} />
				))}
				{!projects.length && <p className="px-2 py-1 text-xs text-muted-foreground">{tracked.online ? "暂无项目记录" : <BusyLabel>正在连接</BusyLabel>}</p>}
			</div>
		) },
	];

	return (
		<SidebarPanel
			width={width}
			onResize={onResize}
			onResizeEnd={onResizeEnd}
			className="sidebar-surface"
			contentClassName=""
		>
			<SidebarTopBar
				floating={floating}
				brandIcon={<span className="inline-flex items-center gap-2 text-[15px] font-semibold tracking-tight"><svg width="18" height="18" viewBox="0 0 20 20" fill="none" aria-hidden="true"><path d="M3 16V4l14 12V4" stroke="currentColor" strokeWidth="3.5" strokeLinejoin="round" strokeLinecap="round" /><path d="M3 16v-5" stroke="var(--primary)" strokeWidth="3.5" strokeLinecap="round" /></svg>Nife</span>}
				labels={{ hide: "隐藏侧边栏" }}
				onCollapse={S.toggleSidebar}

			/>
			{selecting ? (
				<div className="flex shrink-0 items-center justify-between px-2.5 pb-1 pt-1">
					<span className="text-[12px] font-medium text-muted-foreground">已选择 {selectedCount} 个对话</span>
					<GlassButton
						aria-label="退出多选"
						title="退出多选"
						icon={<span className="icon-[solar--close-circle-linear] h-4 w-4" aria-hidden="true" />}
						onClick={S.exitSelect}
					/>
				</div>
			) : (
				<Navigation />
			)}

			{selecting ? (
				<PickingList scrollParent={scrollEl} />
			) : (
				<ProjectsPanelView
					className=""
					bottomInset={0}
					showEmpty={false}
					emptyState={null}
					menus={null}
					scrollElement={scrollEl}
					onScrollRef={setScrollEl}
					quickScrollLabels={{ top: "回到顶部", bottom: "去底部" }}
					sections={sections}
				/>
			)}

			<div className="relative z-20 shrink-0 px-2 py-2">
				{selecting ? (
					<SelectBar count={selectedCount} allPinned={allPinned} />
				) : (
					<div className="flex min-w-0 items-center gap-1.5">
						<GlassButton
							aria-label="设置"
							title="设置"
							icon={<span className="icon-[solar--settings-linear] h-4 w-4" aria-hidden="true" />}
							onClick={() => { if (floating) S.sidebarOpen.value = false; void S.openSettings("general"); }}
						/>
						{tracked.tunnelAvailable ? <TunnelMenu /> : null}
						<div className="relative flex min-w-0 flex-1 justify-center" onBlur={(event) => {
							if (!event.currentTarget.contains(event.relatedTarget)) setModeOpen(false);
						}} onKeyDown={(event) => {
							if (event.key === "Escape") { event.stopPropagation(); setModeOpen(false); }
						}}>
							<button type="button" className="mode-toggle" title={cwd} aria-label="切换会话列表" aria-expanded={modeOpen} onClick={() => setModeOpen(!modeOpen)}>
								{tracked.mode === "chat" ? "聊天" : tracked.mode === "agent" ? "Agent" : "工作"}
								<span className="icon-[solar--alt-arrow-down-linear] size-3.5" />
							</button>
							{modeOpen && <div className="absolute bottom-full mb-2 w-32 rounded-xl border bg-popover p-1 shadow-lg">
								{[["work","工作"], ["chat","聊天"], ["agent","Agent"]].map(([key, label]) => (
									<button type="button" key={key} className="flex w-full items-center justify-between rounded-lg px-2 py-1.5 text-[13px] hover:bg-accent"
										aria-pressed={tracked.mode === key} onClick={() => {setModeOpen(false); void S.pickMode(key);}}>
										{label}{tracked.mode === key && <span className="icon-[solar--check-read-linear] size-4" />}
									</button>
								))}
							</div>}
						</div>
						<GlassButton title="多选会话" aria-label="多选会话" disabled={!groups.length}
							icon={<span className="icon-[solar--checklist-minimalistic-linear] size-4" />}
							onClick={() => void S.selectAllGroups()} />
					</div>
				)}
			</div>
		</SidebarPanel>
	);
}
