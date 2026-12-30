import { Activity, AttachmentLoading, BusyLabel } from "./Loading.jsx";
import { useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import {
	MessageInputRoot,
	MessageInputSurface,
	MessageInputContent,
	MessageInputToolbar,
	MessageInputToolbarLeading,
	MessageInputToolbarTrailing,
} from "@vetta-org/theme-ui/chat/MessageInputView";
import { SendButton } from "@vetta-org/theme-ui/chat/SendButton";
import { ContextRingView, CIRCUMFERENCE } from "@vetta-org/theme-ui/chat/ContextRingView";
import { cn } from "@vetta-org/ui/utils";
import { useTracked } from "../hooks.js";
import * as S from "../store.js";
import { FileIcon } from "./MessageItem.jsx";
import EffortSlider from "./EffortSlider.jsx";

const chipClass =
	"inline-flex h-7 max-w-[220px] shrink-0 items-center gap-1.5 rounded-full px-2.5 text-[12px] text-foreground transition-colors hover:bg-accent/70 data-[open=true]:bg-accent";

// Menus must escape the scrolling landing page and stay inside the viewport.
function Popup({ anchor, children, width = 304 }) {
	const panel = useRef(null);
	useLayoutEffect(() => {
		const node = panel.current;
		const place = () => {
			if (!anchor.current) return;
			const rect = anchor.current.getBoundingClientRect();
			const above = rect.top - 18;
			const below = window.innerHeight - rect.bottom - 18;
			const up = above >= Math.min(node.scrollHeight, 340) || above >= below;
			node.style.maxHeight = Math.max(100, up ? above : below) + "px";
			node.style.top = (up ? Math.max(8, rect.top - node.offsetHeight - 6) : rect.bottom + 6) + "px";
			node.style.left = Math.max(8, Math.min(rect.left, window.innerWidth - node.offsetWidth - 8)) + "px";
		};
		place();
		const observer = new ResizeObserver(place);
		observer.observe(node);
		window.addEventListener("resize", place);
		window.addEventListener("scroll", place, true);
		return () => {
			observer.disconnect();
			window.removeEventListener("resize", place);
			window.removeEventListener("scroll", place, true);
		};
	}, [anchor]);
	return createPortal(
		<div ref={panel} className="composer-menu fixed z-[70] max-w-[calc(100vw-16px)] overflow-y-auto rounded-xl border bg-popover p-1.5 text-popover-foreground shadow-xl"
			style={{ width }} onClick={(event) => event.stopPropagation()} onKeyDown={(event) => {
				if (event.key === "Escape") {event.stopPropagation(); S.menu.value = null; anchor.current?.focus();}
			}}>
			{children}
		</div>, document.body
	);
}

function ModelChip() {
	const anchor = useRef(null);
	const t = useTracked(() => ({
		label: S.modelLabel.value,
		open: S.menu.value === "model",
		levels: S.thinkingLevels.value.map(S.thinkingLevelLabel),
		thinkingValue: S.thinkingValue.value,
		thinkingTone: S.thinkingTone.value,
		query: S.modelQuery.value,
		models: S.filteredModels.value,
		allCount: (S.state.value.models ?? []).length,
		currentModel: S.composerModel.value,
		draft: Boolean(S.draft.value),
		streaming: S.streaming.value,
		contextPercent: S.contextPercent.value,
		compacting: S.compacting.value,
		proxy: S.proxy.value,
		proxyLine: S.proxyLine.value,
	}));
	return (
		<div className="relative">
			<button
				type="button"
				ref={anchor}
				aria-expanded={t.open}
				className={cn(chipClass, "model-choice")}
				data-open={t.open}
				onClick={(event) => {
					event.stopPropagation();
					S.toggleMenu("model");
				}}
			>
				<span className="min-w-0 truncate">{t.label}</span>
				{t.levels.length > 1 ? (
					<span className="shrink-0 font-semibold" style={t.thinkingTone ? { color: t.thinkingTone } : undefined}>
						{t.levels[t.thinkingValue]}
					</span>
				) : null}
				<span className="icon-[solar--alt-arrow-down-linear] h-3 w-3 shrink-0 text-muted-foreground" aria-hidden="true" />
			</button>
			{t.open ? (
				<Popup anchor={anchor} width={320}>
					{t.allCount > 12 ? (
						<input
							autoFocus
							value={t.query}
							className="mb-1 h-7 w-full rounded-lg border border-border bg-secondary px-2 text-[12px] outline-none focus-visible:border-primary/60"
							placeholder="搜索模型"
							onChange={(event) => {
								S.modelQuery.value = event.target.value;
							}}
						/>
					) : null}
					<div className="max-h-60 overflow-y-auto">
						{t.models.length === 0 ? (
							<p className="px-2 py-1.5 text-[12px] text-muted-foreground">暂无可用模型</p>
						) : (
							t.models.map((model) => {
								const active = S.isCurrentModel(model);
								return (
									<button
										key={`${model.provider}/${model.id}`}
										type="button"
										className={cn(
											"flex w-full items-center gap-2 rounded-lg px-2 py-1.5 text-left text-[12.5px] transition-colors hover:bg-foreground/[0.07]",
											active && "bg-accent font-medium",
										)}
										onClick={() => void S.pickModel(model)}
									>
										<span className="min-w-0 flex-1 truncate">{model.name || model.id}</span>
										<span className="shrink-0 text-[11px] text-muted-foreground">{model.provider}</span>
									</button>
								);
							})
						)}
					</div>
					{t.levels.length > 1 ? (
						<div className="mt-1 border-t border-border/60 px-1 pt-2">
							<EffortSlider levels={t.levels} index={t.thinkingValue} onChange={(index) => void S.onThinkingChange(index)} />
						</div>
					) : null}
					<div className="mt-1 border-t border-border/60 px-1 pt-1.5">
						<div className="mb-0.5 text-[10.5px] font-medium uppercase tracking-wide text-muted-foreground">工具</div>
						<button
							type="button"
							className="flex w-full items-center gap-2 rounded-lg px-1.5 py-1.5 text-left text-[12px] transition-colors hover:bg-foreground/[0.07] disabled:opacity-50"
							disabled={t.compacting || t.streaming || t.draft}
							title={t.streaming ? "请先停止当前任务" : "压缩对话上下文"}
							onClick={() => void S.compactContext()}
						>
							{t.compacting ? <Activity /> : <span className="icon-[solar--minimize-square-2-linear] h-3.5 w-3.5 shrink-0" aria-hidden="true" />}
							<span className="min-w-0 flex-1 truncate">{t.compacting ? "压缩中…" : "压缩上下文"}</span>
							{t.contextPercent !== null ? (
								<span className="shrink-0 text-[11px] text-muted-foreground">{Math.round(t.contextPercent)}%</span>
							) : null}
						</button>
					</div>
					<div className="mt-1 border-t border-border/60 px-1 pt-1.5">
						<div className="mb-0.5 text-[10.5px] font-medium uppercase tracking-wide text-muted-foreground">网络</div>
						<button
							type="button"
							className="flex w-full items-center gap-2 rounded-lg px-1.5 py-1.5 text-left text-[12px] transition-colors hover:bg-foreground/[0.07] disabled:opacity-50"
							disabled={!t.proxy.configured || t.draft}
							title={
								t.proxy.configured
									? t.proxy.bypassed
										? "本会话直接连接模型服务，跳过 HTTP 和 HTTPS 代理"
										: "本会话使用下方的 HTTP 和 HTTPS 代理"
									: "Nife 启动时未配置 HTTP_PROXY 或 HTTPS_PROXY"
							}
							onClick={() => void S.toggleProxy()}
						>
							<span className="icon-[solar--earth-linear] h-3.5 w-3.5 shrink-0" aria-hidden="true" />
							<span className="min-w-0 flex-1 truncate">代理</span>
							<span
								className={cn(
									"relative inline-flex h-3.5 w-6 shrink-0 items-center rounded-full transition-colors",
									t.proxy.configured && !t.proxy.bypassed ? "bg-primary" : "bg-input",
									!t.proxy.configured && "opacity-50",
								)}
							>
								<span
									className={cn(
										"block h-3 w-3 rounded-full bg-background transition-transform",
										t.proxy.configured && !t.proxy.bypassed ? "translate-x-3" : "translate-x-0.5",
									)}
								/>
							</span>
						</button>
						<p className="px-1.5 pb-0.5 text-[10.5px] text-muted-foreground">{t.proxyLine}</p>
					</div>
					<div className="mt-1 border-t border-border/60 px-1 pt-1.5">
						<div className="mb-0.5 text-[10.5px] font-medium uppercase tracking-wide text-muted-foreground">模型</div>
						<button
							type="button"
							className="flex w-full items-center gap-2 rounded-lg px-1.5 py-1.5 text-left text-[12px] transition-colors hover:bg-foreground/[0.07]"
							title="添加、编辑或删除模型"
							onClick={() => void S.openModelManager()}
						>
							<span className="icon-[solar--pen-2-linear] h-3.5 w-3.5 shrink-0" aria-hidden="true" />
							<span className="min-w-0 flex-1 truncate">管理模型</span>
						</button>
					</div>
				</Popup>
			) : null}
		</div>
	);
}

function ApprovalChip() {
	const anchor = useRef(null);
	const t = useTracked(() => ({
		open: S.menu.value === "approval",
		label: S.approvalModeLabel.value,
		desc: S.approvalDesc.value,
		mode: S.appSettings.approvalMode,
	}));
	return (
		<div className="relative">
			<button
				type="button"
				ref={anchor}
				className={cn(chipClass, "approval-choice")}
				data-open={t.open}
				title={`${t.label}：${t.desc}`}
				aria-haspopup="menu"
				aria-expanded={t.open}
				onClick={(event) => {
					event.stopPropagation();
					S.toggleMenu("approval");
				}}
			>
				<span className="icon-[solar--shield-check-linear] h-3.5 w-3.5 shrink-0" aria-hidden="true" />
				<span className="min-w-0 truncate">{t.label}</span>
				<span className="icon-[solar--alt-arrow-down-linear] h-3 w-3 shrink-0 text-muted-foreground" aria-hidden="true" />
			</button>
			{t.open ? (
				<Popup anchor={anchor} width={256}>
					<div className="px-1.5 pb-1 text-[10.5px] font-medium uppercase tracking-wide text-muted-foreground">审批权限</div>
					{S.APPROVAL_MODES.map((mode) => (
						<button
							key={mode.value}
							type="button"
							className={cn(
								"flex w-full items-center gap-2 rounded-lg px-2 py-1.5 text-left text-[12.5px] transition-colors hover:bg-foreground/[0.07]",
								t.mode === mode.value && "font-medium",
							)}
							title={mode.desc}
							onClick={() => S.pickApprovalMode(mode.value)}
						>
							<span className="min-w-0 flex-1">
								<span className="block">{mode.label}</span>
								<span className="block text-[10.5px] font-normal text-muted-foreground">{mode.desc}</span>
							</span>
							{t.mode === mode.value ? (
								<span className="icon-[solar--check-read-linear] h-3.5 w-3.5 shrink-0 text-primary" aria-hidden="true" />
							) : null}
						</button>
					))}
				</Popup>
			) : null}
		</div>
	);
}

function QueueStrip() {
	const t = useTracked(() => ({
		items: S.queue.value,
		paused: S.queuePaused.value,
		draining: S.draining.value,
		sending: S.activeConversation.value.sending,
	}));
	if (t.items.length === 0) return null;
	return (
		<div className="mx-auto mb-2 w-full max-w-2xl">
			<div
				className={cn(
					"rounded-xl border bg-card/80 px-2.5 py-2 text-[12px]",
					t.paused ? "border-amber-500/40" : "border-border/60",
				)}
			>
				<div className="mb-1 flex items-center gap-2">
					<span className="font-medium text-foreground">
						{t.paused ? "已暂停" : "队列"} · {t.items.length}
					</span>
					{t.paused || t.items[0]?.error ? (
						<button
							type="button"
							className="rounded-md bg-primary/15 px-1.5 py-0.5 text-[11px] font-medium text-primary hover:bg-primary/25"
							onClick={S.resumeQueue}
						>
							{t.paused ? "继续" : "重试"}
						</button>
					) : null}
					<button
						type="button"
						className="ml-auto rounded-md px-1.5 py-0.5 text-[11px] text-muted-foreground hover:bg-accent hover:text-foreground"
						disabled={t.draining}
						onClick={S.clearQueue}
					>
						清空
					</button>
				</div>
				<div className="flex max-h-32 flex-col gap-1 overflow-y-auto">
					{t.items.map((item, index) => (
						<div key={item.id} className="flex items-center gap-1.5">
							<span className="w-4 shrink-0 text-right text-[11px] tabular-nums text-muted-foreground">{index + 1}</span>
							<button
								type="button"
								className="min-w-0 flex-1 truncate rounded px-1 py-0.5 text-left hover:bg-accent disabled:opacity-60"
								disabled={item.id === t.sending}
								title={`编辑：${S.previewOf(item.text) || S.metaOf(item) || "待发消息"}`}
								onClick={() => S.editQueued(index)}
							>
								{S.previewOf(item.text) || S.metaOf(item) || "空消息"}
							</button>
							{item.error ? (
								<span className="shrink-0 text-[11px] text-destructive" title={item.error}>
									发送失败
								</span>
							) : t.draining && index === 0 && !t.paused ? (
								<span className="shrink-0 text-[11px] text-muted-foreground"><BusyLabel>发送中</BusyLabel></span>
							) : S.metaOf(item) ? (
								<span className="shrink-0 text-[11px] text-muted-foreground">{S.metaOf(item)}</span>
							) : null}
							<button
								type="button"
								className="shrink-0 rounded px-1 text-muted-foreground hover:bg-accent hover:text-foreground"
								title="移出队列"
								disabled={item.id === t.sending}
								onClick={() => S.removeQueued(index)}
							>
								×
							</button>
						</div>
					))}
				</div>
			</div>
		</div>
	);
}

function Attachments({ images, files }) {
	if (images.length === 0 && files.length === 0) return null;
	return (
		<div className="flex flex-wrap gap-2 px-3 pt-2.5">
			{images.map((image) => (
				<figure key={image.id} className={cn("attachment", image.loading && "loading")}>
					<img src={image.previewUrl || image.url} alt={image.name} title={image.loading ? "准备中…" : image.name} />
					{image.loading && <AttachmentLoading />}
					<button type="button" className="attachment-remove" title="移除图片" onClick={() => S.removeImage(image.id)}>
						×
					</button>
				</figure>
			))}
			{files.map((file) => (
				<div
					key={file.id}
					className="relative flex min-w-0 items-center gap-1.5 rounded-lg border border-border/60 bg-secondary/60 px-2 py-1.5 text-[12px]"
					title={file.path || file.name}
				>
					{!file.path && typeof file.text !== "string" ? <Activity /> : <FileIcon name={file.name} />}
					<span className="flex min-w-0 flex-col">
						<span className="max-w-[140px] truncate">{file.name}</span>
						<span className="text-[10.5px] text-muted-foreground">{S.fileSize(file)}</span>
					</span>
					<button type="button" className="attachment-remove" title="移除文件" onClick={() => S.removeFile(file.id)}>
						×
					</button>
					{!file.path && typeof file.text !== "string" ? (
						<span
							className="absolute bottom-0 left-0 h-0.5 rounded-full bg-primary"
							style={{ width: `${Math.round(file.progress * 100)}%` }}
						/>
					) : null}
				</div>
			))}
		</div>
	);
}

function VoiceBar() {
	const t = useTracked(() => ({
		state: S.voice.state,
		label: S.voiceStatusLabel.value,
		time: S.voiceTimeLabel.value,
	}));
	if (t.state === "idle") return null;
	return (
		<div className="mx-3 mb-1 flex items-center gap-2 rounded-lg bg-primary/10 px-2.5 py-1.5 text-[12px]" role="status" aria-live="polite">
			<Activity variant="signal" size={16} className="text-primary" />
			<span className="font-medium text-foreground">{t.label}</span>
			{t.state !== "starting" ? <span className="tabular-nums text-muted-foreground">{t.time}</span> : null}
			<button
				type="button"
				className="ml-auto text-muted-foreground hover:text-foreground"
				title="取消本次语音输入（Esc）"
				onClick={() => S.cancelVoice()}
			>
				取消
			</button>
		</div>
	);
}

export function WorkspaceChip() {
	const t = useTracked(() => ({
		open: S.workspaceMenu.value,
		cwd: S.draft.value?.cwd ?? S.state.value.cwd,
		remote: S.draft.value ? (S.draft.value.host ? { alias: S.draft.value.host, path: S.draft.value.cwd } : null) : S.state.value.remote,
		busy: S.newBusy.value,
	}));
	const name = t.remote ? `ssh:${t.remote.alias}` : S.projectName(t.cwd);
	return (
		<div className="min-w-0">
			<button
				type="button"
				className="project-choice"
				aria-expanded={t.open}
				aria-haspopup="dialog"
				disabled={t.busy}
				title={t.remote ? t.remote.path : t.cwd || "选择项目"}
				aria-label="选择项目"
				onClick={(event) => {
					event.stopPropagation();
					S.menu.value = null;
					S.toggleWorkspacePicker();
				}}
			>
				<span className="icon-[solar--folder-linear] h-3.5 w-3.5 shrink-0 text-muted-foreground" aria-hidden="true" />
				<span className="truncate">{name || "选择项目"}</span>
				<span className="icon-[solar--arrow-right-up-linear] size-3 shrink-0" aria-hidden="true" />
			</button>
		</div>
	);
}

export function WorkspacePicker() {
	const t = useTracked(() => ({
		open: S.workspaceMenu.value,
		hostTab: S.hostTab.value,
		hostAlias: S.hostAlias.value,
		hosts: S.hostRows.value,
		loadingHosts: S.hostRequests.value > 0,
		hostsLoaded: S.hostsLoaded.value,
		deviceForm: S.deviceForm.value,
		deviceStatus: S.deviceStatus.value,
		deviceBad: S.deviceBad.value,
		deviceBusy: S.deviceBusy.value,
		deviceHasPassword: S.deviceHasPassword.value,
		hostTesting: S.hostTesting.value,
		hostTestText: { ...S.hostTestText },
		newCwd: S.newCwd.value,
		newBusy: S.newBusy.value,
		newError: S.newError.value,
		projects: S.filteredProjects.value,
		hasTyped: Boolean(S.newCwd.value.trim()),
		typedPick: Boolean(S.typedPick.value),
		newPathRow: S.newPathRow.value,
		targetPath: S.targetPath.value,
		targetIsTemp: S.targetIsTemp.value,
		cwd: S.draft.value?.cwd ?? S.state.value.cwd,
		allowRemote: S.composerMode.value !== "chat" && !S.privateMode.value,
		browseDir: S.browseDir.value,
		browseParent: S.browseParent.value,
		browseDirs: S.browseDirs.value,
		browseBusy: S.browseBusy.value,
		browseError: S.browseError.value,
		browseCrumbs: S.browseCrumbs.value,
		quickSpots: S.quickSpots.value,
		deviceDraft: { ...S.deviceDraft },
	}));
	if (!t.open) return null;
	const draft = t.deviceDraft;
	const fieldClass =
		"h-7 w-full rounded-lg border border-border bg-secondary px-2 text-[12px] outline-none focus-visible:border-primary/60";
	const optionClass =
		"flex w-full items-center gap-2 rounded-lg px-2 py-1.5 text-left text-[12px] transition-colors hover:bg-foreground/[0.07] disabled:opacity-50";
	return createPortal(
		<div className="fixed inset-0 z-[75] grid place-items-center bg-black/30 p-3 backdrop-blur-[2px]" onClick={S.closeWorkspacePicker}>
		<div
			className="max-h-[80dvh] w-full min-w-0 max-w-[540px] overflow-y-auto rounded-2xl border bg-popover p-3 text-popover-foreground shadow-xl"
			aria-modal="true"
			role="dialog"
			aria-label="选择项目目录"
			onClick={(event) => event.stopPropagation()}
		>
			<div className="mb-2 flex gap-1 rounded-lg bg-black/[0.04] p-0.5 dark:bg-white/[0.04]">
				<button
					type="button"
					className={cn(
						"flex flex-1 items-center justify-center gap-1.5 rounded-md px-2 py-1 text-[12px]",
						t.hostTab === "local" ? "bg-background font-medium shadow-sm" : "text-muted-foreground",
					)}
					onClick={() => S.switchTab("local")}
				>
					<span className="icon-[solar--monitor-linear] h-3.5 w-3.5" aria-hidden="true" />
					本机
				</button>
				<button
					type="button"
					className={cn(
						"flex flex-1 items-center justify-center gap-1.5 rounded-md px-2 py-1 text-[12px]",
						t.hostTab === "ssh" ? "bg-background font-medium shadow-sm" : "text-muted-foreground",
					)}
					disabled={!t.allowRemote}
					title={t.allowRemote ? "SSH 设备" : "当前模式不支持远程项目"}
					onClick={() => S.switchTab("ssh")}
				>
					<span className="icon-[solar--server-square-linear] h-3.5 w-3.5" aria-hidden="true" />
					SSH 设备
				</button>
			</div>

			{t.hostTab === "ssh" && !t.deviceForm && !t.hostAlias ? (
				<div className="flex flex-col gap-1">
					{t.hosts.map((host) => (
						<div key={host.alias} className="flex items-center gap-1">
							<button type="button" className={cn(optionClass, "min-w-0 flex-1")} onClick={() => S.pickHost(host.alias)}>
								<span className="icon-[solar--server-square-linear] h-3.5 w-3.5 shrink-0" aria-hidden="true" />
								<span className="min-w-0 flex-1">
									<span className="block truncate font-medium">{host.alias}</span>
									<span className="block truncate text-[10.5px] text-muted-foreground">
										{host.user ? `${host.user}@` : ""}
										{host.host}
										{host.port ? `:${host.port}` : ""}
									</span>
								</span>
								<span className="shrink-0 text-[10.5px] text-muted-foreground">{S.deviceState(host)}</span>
							</button>
							<button
								type="button"
								className="flex h-6 w-6 shrink-0 items-center justify-center rounded-md text-muted-foreground hover:bg-accent hover:text-foreground"
								title="编辑这台设备"
								onClick={() => S.startDeviceForm(host)}
							>
								<span className="icon-[solar--pen-2-linear] h-3.5 w-3.5" aria-hidden="true" />
							</button>
						</div>
					))}
					{t.loadingHosts && !t.hosts.length ? (
						<p className="px-2 py-2 text-xs text-muted-foreground"><BusyLabel>正在载入设备</BusyLabel></p>
					) : t.hosts.length === 0 ? (
						<p className="px-1.5 py-1 text-[11.5px] text-muted-foreground">还没有 SSH 设备。加一台，之后就在这里选它。</p>
					) : null}
					<button
						type="button"
						className="flex items-center gap-1.5 rounded-lg px-2 py-1 text-[12px] text-primary hover:bg-primary/10"
						onClick={() => S.startDeviceForm()}
					>
						<span className="icon-[solar--add-circle-linear] h-3.5 w-3.5" aria-hidden="true" />
						添加 SSH 设备
					</button>
				</div>
			) : null}

			{t.deviceForm ? (
				<div className="flex flex-col gap-1.5 rounded-lg border border-border/60 p-2">
					<p className="text-[11.5px] font-medium">{t.deviceForm === "new" ? "新设备" : `编辑 ${t.deviceForm}`}</p>
					<div className="grid grid-cols-2 gap-1.5">
						<label className="flex flex-col gap-0.5 text-[10.5px] text-muted-foreground">
							<span>名称</span>
							<input className={fieldClass} value={draft.alias}onChange={(e) => { S.deviceDraft.alias = e.target.value; }} />
						</label>
						<label className="flex flex-col gap-0.5 text-[10.5px] text-muted-foreground">
							<span>主机</span>
							<input className={fieldClass} value={draft.host} spellCheck={false} placeholder="192.168.1.1" onChange={(e) => { S.deviceDraft.host = e.target.value; }} />
						</label>
						<label className="flex flex-col gap-0.5 text-[10.5px] text-muted-foreground">
							<span>用户</span>
							<input className={fieldClass} value={draft.user} spellCheck={false} placeholder="root" onChange={(e) => { S.deviceDraft.user = e.target.value; }} />
						</label>
						<label className="flex flex-col gap-0.5 text-[10.5px] text-muted-foreground">
							<span>端口</span>
							<input className={fieldClass} value={draft.port} inputMode="numeric" placeholder="22" onChange={(e) => { S.deviceDraft.port = e.target.value; }} />
						</label>
					</div>
					<label className="flex flex-col gap-0.5 text-[10.5px] text-muted-foreground">
						<span>私钥</span>
						<input className={fieldClass} value={draft.identity} spellCheck={false} placeholder="~/.ssh/id_ed25519（留空则用 ssh-agent）" onChange={(e) => { S.deviceDraft.identity = e.target.value; }} />
					</label>
					<label className="flex flex-col gap-0.5 text-[10.5px] text-muted-foreground">
						<span>密码{t.deviceHasPassword ? "（已保存，留空保持不变）" : ""}</span>
						<input
							className={fieldClass}
							type="password"
							autoComplete="new-password"
							value={draft.password}
							placeholder={t.deviceHasPassword ? "已保存" : "可选：没有密钥时填这里"}
							onChange={(e) => { S.deviceDraft.password = e.target.value; }}
						/>
					</label>
					<label className="flex flex-col gap-0.5 text-[10.5px] text-muted-foreground">
						<span>跳板机</span>
						<input className={fieldClass} value={draft.proxyJump} spellCheck={false} placeholder="可选" onChange={(e) => { S.deviceDraft.proxyJump = e.target.value; }} />
					</label>
					{t.deviceStatus ? (
						<p className={cn("text-[11.5px]", t.deviceBad ? "text-destructive" : "text-muted-foreground")}>{t.deviceBusy ? <BusyLabel>{t.deviceStatus}</BusyLabel> : t.deviceStatus}</p>
					) : null}
					<div className="flex items-center gap-1.5">
						{t.deviceForm !== "new" ? (
							<button type="button" className="text-[11.5px] text-destructive hover:underline" onClick={() => void S.removeDevice()}>
								删除
							</button>
						) : null}
						{t.deviceHasPassword ? (
							<button type="button" className="text-[11.5px] text-muted-foreground hover:underline" onClick={() => void S.clearDevicePassword()}>
								清除密码
							</button>
						) : null}
						<button
							type="button"
							className="ml-auto h-7 rounded-lg px-2 text-[11.5px] text-muted-foreground hover:bg-accent"
							onClick={() => (S.deviceForm.value = null)}
						>
							取消
						</button>
						<button
							type="button"
							className="h-7 rounded-lg px-2 text-[11.5px] text-foreground hover:bg-accent disabled:opacity-50"
							disabled={t.deviceBusy}
							onClick={() => void S.testDevice()}
						>
							测试连接
						</button>
						<button
							type="button"
							className="h-7 rounded-lg bg-primary px-2.5 text-[11.5px] font-medium text-primary-foreground disabled:opacity-50"
							disabled={t.deviceBusy}
							onClick={() => void S.saveDevice()}
						>
							保存
						</button>
					</div>
				</div>
			) : null}

			{t.hostAlias ? (
				<div className="mb-1 flex items-center gap-2 text-[12px]">
					<button type="button" className="text-muted-foreground hover:text-foreground" onClick={() => S.pickHost("")}>
						‹ 设备列表
					</button>
					<span className="font-medium">{t.hostAlias}</span>
				</div>
			) : null}

			{t.hostTab === "local" || t.hostAlias ? (
				<>
					<label className="relative flex items-center">
						<span className="icon-[solar--magnifer-linear] pointer-events-none absolute left-2 h-3.5 w-3.5 text-muted-foreground" aria-hidden="true" />
						<input
							ref={(el) => {
								S.dom.newInput = el;
							}}
							autoFocus value={t.newCwd}
							className="h-8 w-full rounded-lg border border-border bg-secondary pl-7 pr-7 text-[12px] outline-none focus-visible:border-primary/60"
							type="text"
							autoComplete="off"
							spellCheck={false}
							placeholder={t.hostAlias ? `输入 ${t.hostAlias} 上的路径` : "搜索项目，或直接输入路径"}
							onChange={(e) => {
								S.newCwd.value = e.target.value;
							}}
							onKeyDown={(e) => {
								if (e.key === "Enter") {
									e.preventDefault();
									void S.pickWorkspace(S.targetPath.value);
								} else if (e.key === "Escape") {
									e.preventDefault();
									S.closeWorkspacePicker();
								}
							}}
						/>
						{t.newCwd ? (
							<button
								type="button"
								className="absolute right-1.5 flex h-5 w-5 items-center justify-center rounded text-muted-foreground hover:text-foreground"
								title="清除"
								aria-label="清除"
								onClick={() => {
									S.newCwd.value = "";
								}}
							>
								×
							</button>
						) : null}
					</label>

					{t.hasTyped ? (
						<div className="mt-1 flex flex-col gap-0.5">
							{t.hostAlias ? (
								<button type="button" className={optionClass} disabled={t.newBusy} onClick={() => void S.pickWorkspace(S.newCwd.value)}>
									<span className="icon-[solar--add-circle-linear] h-3.5 w-3.5 shrink-0" aria-hidden="true" />
									<span className="min-w-0 flex-1">
										<span className="block">在 {t.hostAlias} 上新建对话</span>
										<span className="block truncate text-[10.5px] text-muted-foreground">{S.newCwd.value.trim()}</span>
									</span>
								</button>
							) : t.projects.length > 0 ? (
								<div className="flex max-h-48 flex-col gap-0.5 overflow-y-auto">
									{t.projects.map((entry) => (
										<button
											key={entry.path}
											type="button"
											className={optionClass}
											disabled={t.newBusy}
											onClick={() => void S.pickWorkspace(entry.path)}
										>
											<span className="icon-[solar--folder-linear] h-3.5 w-3.5 shrink-0" aria-hidden="true" />
											<span className="min-w-0 flex-1">
												<span className="block truncate font-medium">{entry.name}</span>
												<span className="block truncate text-[10.5px] text-muted-foreground">{entry.path}</span>
											</span>
											<span className="shrink-0 text-[10.5px] text-muted-foreground">
												{entry.path === t.cwd ? "当前" : entry.kind === "default" ? "默认" : entry.kind === "recent" ? "最近" : "项目"}
											</span>
										</button>
									))}
								</div>
							) : null}
							{t.newPathRow && !t.hostAlias ? (
								<button type="button" className={optionClass} disabled={t.newBusy} onClick={() => void S.pickWorkspace(S.newCwd.value)}>
									<span className="icon-[solar--add-circle-linear] h-3.5 w-3.5 shrink-0" aria-hidden="true" />
									<span className="min-w-0 flex-1">
										<span className="block">选择此项目</span>
										<span className="block truncate text-[10.5px] text-muted-foreground">{S.newCwd.value.trim()}</span>
									</span>
								</button>
							) : null}
						</div>
					) : (
						<div className="mt-1 flex flex-col gap-2">
							<div>
								<p className="mb-1 text-[10.5px] font-medium uppercase tracking-wide text-muted-foreground">常用位置</p>
								<div className="flex flex-wrap gap-1">
									{t.quickSpots.map((spot) => (
										<button
											key={spot.path}
											type="button"
											className={cn(
												"flex max-w-full items-center gap-1 rounded-lg border border-border/60 px-2 py-1 text-[11.5px] hover:bg-accent",
												spot.path === t.browseDir && "border-primary/50 bg-accent",
											)}
											title="打开这个文件夹"
											onClick={() => S.enterDir(spot.path)}
										>
											<span className="truncate">{spot.name}</span>
										</button>
									))}
								</div>
							</div>
							<div className="flex items-center gap-1">
								<button
									type="button"
									className="flex h-6 w-6 shrink-0 items-center justify-center rounded-md text-muted-foreground hover:bg-accent hover:text-foreground disabled:opacity-30"
									disabled={!t.browseParent}
									title="上一级"
									aria-label="上一级"
									onClick={() => t.browseParent && S.enterDir(t.browseParent)}
								>
									<span className="icon-[solar--alt-arrow-up-linear] h-3.5 w-3.5" aria-hidden="true" />
								</button>
								<div className="flex min-w-0 flex-1 items-center gap-0.5 overflow-x-auto text-[11.5px]">
									{t.browseCrumbs.map((crumb, index) => (
										<span key={crumb.path} className="flex shrink-0 items-center gap-0.5">
											{index ? <span className="text-muted-foreground">›</span> : null}
											<button
												type="button"
												className="rounded px-1 py-0.5 text-muted-foreground hover:bg-accent hover:text-foreground"
												title={crumb.path}
												onClick={() => S.enterDir(crumb.path)}
											>
												{crumb.name}
											</button>
										</span>
									))}
								</div>
							</div>
							<div className="flex max-h-52 flex-col gap-0.5 overflow-y-auto">
								{t.browseBusy ? (
									<p className="px-2 py-1 text-[11.5px] text-muted-foreground"><BusyLabel>读取文件夹</BusyLabel></p>
								) : t.browseError ? (
									<p className="px-2 py-1 text-[11.5px] text-destructive">{t.browseError}</p>
								) : t.browseDirs.length === 0 ? (
									<p className="px-2 py-1 text-[11.5px] text-muted-foreground">这个文件夹里没有子文件夹，可以点上方的「主目录」或直接输入路径</p>
								) : (
									t.browseDirs.map((dir) => (
										<button key={dir.path} type="button" className={optionClass} onClick={() => S.enterDir(dir.path)}>
											<span className="icon-[solar--folder-linear] h-3.5 w-3.5 shrink-0" aria-hidden="true" />
											<span className="min-w-0 flex-1 truncate">{dir.name}</span>
											<span className="icon-[solar--alt-arrow-right-linear] h-3 w-3 shrink-0 text-muted-foreground" aria-hidden="true" />
										</button>
									))
								)}
							</div>
						</div>
					)}
				</>
			) : null}

			{t.newError ? <p className="mt-1.5 text-[11.5px] text-destructive">{t.newError}</p> : null}

			<div className="mt-2 flex items-center gap-1.5 border-t border-border/60 pt-2">
				<span className="min-w-0 flex-1 truncate text-[11px] text-muted-foreground" title={t.targetPath}>
					{t.hostAlias ? `${t.hostAlias}:${t.targetPath}` : t.targetPath}
				</span>
				{!t.hostAlias && t.targetIsTemp ? (
					<span className="shrink-0 rounded bg-secondary px-1 py-px text-[10px] text-muted-foreground" title="临时目录里的会话不在最近列表中显示">
						临时
					</span>
				) : null}
				<button type="button" className="h-7 shrink-0 rounded-lg px-2 text-[11.5px] text-muted-foreground hover:bg-accent" onClick={S.closeWorkspacePicker}>
					取消
				</button>
				<button
					type="button"
					className="h-7 shrink-0 rounded-lg bg-primary px-2.5 text-[11.5px] font-medium text-primary-foreground disabled:opacity-50"
					disabled={t.newBusy || !t.targetPath || (!t.hostAlias && t.targetPath === t.cwd)}
					onClick={() => void S.pickWorkspace(S.targetPath.value)}
				>
					{t.newBusy ? <BusyLabel>创建中</BusyLabel> : !t.hostAlias && t.targetPath === t.cwd ? "已是当前目录" : "在此新建对话"}
				</button>
			</div>
		</div>
		</div>, document.body
	);
}

function AddMenu() {
	const anchor = useRef(null);
	const open = useTracked(() => S.menu.value === "add");
	const suggestions = useTracked(() => S.emptySuggestions.value);
	return (
		<>
			<button type="button" className="composer-tool" ref={anchor} aria-label="附件与快捷指令" title="附件与快捷指令" aria-expanded={open}
				onClick={(event) => { event.stopPropagation(); S.toggleMenu("add"); }}>
				<span className="icon-[solar--widget-add-linear] size-[18px]" />
			</button>
			{open && <Popup anchor={anchor} width={208}>
				<button type="button" className="add-action" onClick={() => { S.menu.value = null; S.dom.fileInput?.click(); }}>
					<span className="icon-[solar--paperclip-linear] size-4" />添加文件或图片
				</button>
				<div className="mt-1 border-t px-2 pt-2 pb-1 text-xs text-muted-foreground">快捷指令</div>
				{suggestions.map((item) => (
					<button type="button" className="add-action" key={item.label} onClick={() => {
						S.menu.value = null;
						if (S.composerText.value) S.insertAtCursor(item.text);
						else S.useSuggestion(item.text);
					}}>{item.label}</button>
				))}
			</Popup>}
		</>
	);
}

export default function Composer({ home = false }) {
	const t = useTracked(() => ({
		connectionError: S.connectionError.value,
		online: S.online.value,
		sessionId: S.state.value.sessionId,
		switching: S.switching.value,
		compacting: S.compacting.value,
		streaming: S.streaming.value,
		canSend: S.canSend.value,
		hasDraft: S.hasDraft.value,
		composerStopsTask: S.composerStopsTask.value,
		preparing: S.preparing.value,
		editing: Boolean(S.editing.value),
		text: S.composerText.value,
		attachments: S.attachments.value,
		files: S.files.value,
		dragging: S.dragging.value,
		draft: Boolean(S.draft.value),
		busy: S.newBusy.value,
		voiceState: S.voice.state,
		voiceBusy: S.voice.state === "stopping",
		statsVisible: S.statsVisible.value,
		usageLine: S.usageLine.value,
		usageDetail: S.usageDetail.value,
		progress: S.progressPercent.value,
		contextPercent: S.contextPercent.value,
		draining: S.draining.value,
		turnPending: S.turnPending.value,
		modeLabel: { work: "工作", chat: "聊天", agent: "Agent" }[S.composerMode.value],
		isChat: S.composerMode.value === "chat",
		expanded: Boolean(S.workspaceMenu.value),
		queueCount: S.draft.value ? 0 : S.queue.value.length,
	}));

	const textareaRef = (el) => {
		S.dom.inputEl = el;
	};
	const boxRef = (el) => {
		S.dom.composerBox = el;
	};
	const fileRef = (el) => {
		S.dom.fileInput = el;
	};
	const [isFocused, setIsFocused] = useState(false);

	useLayoutEffect(() => {
		S.resize();
	}, [t.text]);

	useLayoutEffect(() => {
		if (t.busy || t.switching || !t.sessionId || document.activeElement !== document.body) return;
		if (!S.dialog.value && !S.searchOpen.value && !S.settingsOpen.value && !S.viewerImage.value &&
			!S.workspaceMenu.value && !S.menu.value && !S.editing.value && !S.narrow.value) {
			S.dom.inputEl?.focus({ preventScroll: true });
		}
	}, [t.busy, t.switching, t.sessionId]);

	const ctxPercent = t.progress;
	const ringColor = ctxPercent >= 90 ? "var(--destructive)" : ctxPercent >= 70 ? "#f59e0b" : "var(--primary)";

	return (
		<form
			aria-busy={t.busy || t.switching}
			inert={t.busy || t.switching}
			className="composer relative shrink-0 px-2 pb-3 pt-1 sm:px-4 sm:pb-4"
			onSubmit={(event) => {
				event.preventDefault();
				void S.send();
			}}
		>
			{t.connectionError || (!t.online && t.sessionId) ? (
				<div className="mx-auto mb-2 flex w-full max-w-2xl items-center gap-2 rounded-lg border border-amber-500/40 bg-amber-500/10 px-2.5 py-1.5 text-[12px] text-amber-200" role="status">
					{!t.online && !t.connectionError && <Activity />}
					<span className="min-w-0 flex-1">{t.connectionError || "连接中断，正在重连。草稿保留在本页。"}</span>
					<button type="button" className="shrink-0 rounded-md px-1.5 py-0.5 text-[11.5px] underline hover:no-underline" onClick={S.connect}>
						重新连接
					</button>
				</div>
			) : null}

			{!t.draft && <QueueStrip />}

			<MessageInputRoot focused={isFocused} topConnected={t.queueCount > 0}>
				<div className="relative mx-auto w-full max-w-2xl" data-pet-anchor="">
					<MessageInputSurface ref={boxRef}
						className={cn(
							t.dragging && "border-primary/60",
							t.expanded && "relative z-50",
						)}
					>
						<MessageInputContent>
							{t.preparing && !t.attachments.length && !t.files.length && (
								<div className="px-3 pt-2 text-xs text-muted-foreground"><BusyLabel>正在读取附件</BusyLabel></div>
							)}
							<Attachments images={t.attachments} files={t.files} />
							<textarea
								ref={textareaRef}
								rows={1}
								value={t.text}
								className="max-h-[220px] w-full resize-none bg-transparent px-3.5 pb-1 pt-3 text-[14px] leading-relaxed outline-none disabled:opacity-60"
								aria-label={`给 Nife 发送消息（${t.modeLabel}）`}
								placeholder={
									t.isChat ? "给 Nife 发消息…" : "描述任务，或直接向 Nife 提问…"
								}
								disabled={(!t.draft && t.compacting) || t.busy || t.switching || !t.sessionId}
								onFocus={() => setIsFocused(true)}
								onBlur={() => setIsFocused(false)}
								onInput={(event) => {
									S.composerText.value = event.target.value;
									S.onComposerInput();
								}}
								onChange={(event) => {
									S.composerText.value = event.target.value;
								}}
								onPaste={S.onPaste}
								onKeyDown={S.onComposerKeydown}
							/>
							<VoiceBar />
							<MessageInputToolbar>
								<MessageInputToolbarLeading>
									<AddMenu />
									{!t.isChat && <ApprovalChip />}
									{!home && t.statsVisible && t.usageLine ? (
										<p className="ml-1 min-w-0 truncate text-[11px] text-muted-foreground" title={t.usageDetail}>
											{t.usageLine}
										</p>
									) : null}
								</MessageInputToolbarLeading>
								<MessageInputToolbarTrailing>
									{!home && !t.compacting && <ContextRingView
										percent={t.contextPercent ?? 0}
										offset={CIRCUMFERENCE * (1 - Math.min(100, Math.max(0, t.contextPercent ?? 0)) / 100)}
										color={ringColor}
										isCompacting={false}
										tooltip={t.usageDetail || t.usageLine || "上下文用量"}
										className="mr-1"
									/>}
									<button
										type="button"
										className={cn(
											"flex h-7 w-7 items-center justify-center rounded-full text-muted-foreground transition-colors hover:bg-accent hover:text-foreground disabled:opacity-40",
											(t.voiceState === "starting" || t.voiceState === "listening") && "bg-primary/15 text-primary",
										)}
										disabled={!t.online || t.switching || t.busy || (!t.draft && t.compacting) || t.voiceBusy}
										title={t.voiceState === "idle" ? "语音输入：点击开始，Esc 取消" : "停止语音输入"}
										aria-label={t.voiceState === "idle" ? "开始语音输入" : "停止语音输入"}
										aria-pressed={t.voiceState !== "idle"}
										onClick={S.toggleVoice}
									>
										<span
											className={cn(
												"h-4 w-4",
												t.voiceState === "starting" || t.voiceState === "listening"
													? "icon-[solar--pause-linear]"
													: "icon-[solar--microphone-linear]",
											)}
											aria-hidden="true"
										/>
									</button>
									<ModelChip />
									<input ref={fileRef} type="file" multiple className="hidden" onChange={S.onFilePick} />
									{t.composerStopsTask && t.hasDraft ? (
										<button
											type="button"
											className="h-7 shrink-0 rounded-lg bg-secondary px-2.5 text-[11.5px] font-medium text-foreground transition-colors hover:bg-accent disabled:opacity-40"
											disabled={!t.canSend}
											title="当前任务结束后发送"
											onClick={() => void S.send()}
										>
											加入队列
										</button>
									) : null}
									{t.busy || t.switching ? (
										<button type="button" disabled aria-busy="true" className="h-8 shrink-0 rounded-full bg-primary px-2.5 text-xs text-primary-foreground">
											<BusyLabel>{t.busy ? "创建中" : "切换中"}</BusyLabel>
										</button>
									) : (
										<SendButton
											canSend={t.canSend}
											isStreaming={t.composerStopsTask}
											labels={{ sendMessage: "发送", stopGenerating: "停止任务" }}
											onSend={() => void S.send()}
											onAbort={() => void S.abort()}
										/>
									)}
								</MessageInputToolbarTrailing>
							</MessageInputToolbar>
						</MessageInputContent>
					</MessageInputSurface>
					{!t.draft && t.compacting ? (
						<div className="absolute inset-0 z-20 flex items-center justify-center gap-2 rounded-[20px] bg-background/60 text-[12px] font-medium text-foreground backdrop-blur-sm">
							<BusyLabel>正在压缩上下文</BusyLabel>
						</div>
					) : null}
				</div>
			</MessageInputRoot>
		</form>
	);
}
