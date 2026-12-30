import { Activity, BusyLabel } from "./Loading.jsx";
import { useEffect, useRef } from "react";
import { cn } from "@vetta-org/ui/utils";
import { useTracked } from "../hooks.js";
import * as S from "../store.js";
import { dataUrl } from "../message-utils.js";
import { openViewer } from "../image-viewer.js";
import MessageItem from "./MessageItem.jsx";
import MessageEdit from "./MessageEdit.jsx";
import LiveMessage from "./LiveMessage.jsx";
import ImageGeneration from "./ImageGeneration.jsx";

function PromotedMedia({ media }) {
	if (!media?.length) return null;
	return (
		<div className="mt-1 flex flex-wrap items-start gap-2">
			{media.map((item, i) =>
				item.type === "image-loading" ? (
					<ImageGeneration key={item.id} job={item} />
				) : item.type === "audio" ? (
					<audio key={i} src={dataUrl(item)} controls preload="metadata" className="max-w-full" />
				) : (
					<button
						key={i}
						type="button"
						className="overflow-hidden rounded-xl border border-border"
						aria-label={`查看图片 ${i + 1}`}
						onClick={() => openViewer(item)}
					>
						<img src={dataUrl(item)} alt="" className="block max-h-60 w-auto" />
					</button>
				),
			)}
		</div>
	);
}

function ProcessRow({ row, rowIndex, rowKeyValue, generating }) {
	const open = useTracked(() => S.openRows.value.has(rowKeyValue));
	const loading = useTracked(() => S.stepsLoading.has(rowKeyValue));
	const failed = useTracked(() => S.stepsFailed.has(rowKeyValue));
	const working = useTracked(() => S.rowWorking(row));
	const liveRow = useTracked(() => S.liveRowKey.value === rowKeyValue);
	const elapsed = useTracked(() => S.elapsedLabel.value);
	const counts = liveRow ? { tools: row.counts.tools, thoughts: row.counts.thoughts + 1 } : row.counts;

	return (
		<details
			className={cn("process group/proc rounded-lg", row.counts.failed && "failed")}
			open={open}
			data-row={rowIndex}
			onToggle={(event) => S.onRowToggle(row, event)}
		>
			<summary className="flex cursor-pointer list-none items-center gap-1.5 rounded-lg px-1 py-1 text-[12px] text-muted-foreground transition-colors hover:bg-accent/40 hover:text-foreground [&::-webkit-details-marker]:hidden">
				<span
					className={cn(
						"icon-[solar--alt-arrow-right-linear] h-3 w-3 shrink-0 transition-transform",
						open && "rotate-90",
					)}
					aria-hidden="true"
				/>
				{working && !generating ? (
					<Activity variant="signal" size={16} className="text-primary" />
				) : null}
				{!generating && <span className="shrink-0 font-medium text-foreground/85">{working ? "处理中" : row.counts.failed ? "有步骤失败" : "已完成"}</span>}
				<span className="min-w-0 truncate">{S.stepLabel(counts)}</span>
				{(working || generating) && elapsed ? <span className="shrink-0 tabular-nums">{elapsed}</span> : null}
			</summary>
			<div className="ml-3 mt-1 flex flex-col gap-2 border-l border-border pl-3">
				{loading ? (
					<div className="flex items-center gap-1.5 text-[12px] text-muted-foreground">
						<Activity className="text-primary" />
						<span>正在加载 {row.counts.tools + row.counts.thoughts} 个步骤…</span>
					</div>
				) : failed ? (
					<button
						type="button"
						className="text-left text-[12px] text-destructive hover:underline"
						onClick={() => void S.ensureSteps(row)}
					>
						无法加载步骤，点击重试
					</button>
				) : (
					<>
						{row.steps.map((step, i) => (
							<MessageItem key={i} item={step} flat />
						))}
						{liveRow ? <LiveThinkingInRow /> : null}
					</>
				)}
			</div>
		</details>
	);
}

function LiveThinkingInRow() {
	// LiveThinking needs the live thinking text; reuse LiveMessage's logic via a tiny inline copy.
	const thinking = useTracked(() => S.live.value?.thinking ?? "");
	const open = useTracked(() => S.openRows.value.has(S.liveRowKey.value));
	const el = useRef(null);
	useEffect(() => {
		if (!open || !el.current) return;
		const node = el.current;
		node.scrollTop = node.scrollHeight;
	}, [thinking, open]);
	if (!open) return null;
	return (
		<div ref={el} className="think-body streaming">
			{thinking}
		</div>
	);
}

function Row({ row, index }) {
	const key = S.rowKey(row);
	const rowIndex = S.runStart.value + index;
	const live = useTracked(() => ({
		editing: S.editing.value,
		editBusy: S.editing.value?.busy,
		entryId: S.editing.value?.entryId,
		streaming: S.streaming.value,
		imageJobs: row.kind === "process" ? S.imageJobs.value : null,
		draining: S.draining.value,
		compacting: S.compacting.value,
		turnPending: S.turnPending.value,
		lastAnswerIndex: S.lastAnswerIndex.value,
		chat: S.isChat.value,
		s3Upload: S.state.value.s3Upload,
		sendKey: S.appSettings.sendKey,
	}));
	if (row.kind === "process") {
		const media = S.promotedMedia(row, live.imageJobs);
		const generating = media.some(item => item.type === "image-loading");
		return (
			<div className="flex flex-col gap-2">
				<ProcessRow row={row} rowIndex={rowIndex} rowKeyValue={key} generating={generating} />
				<PromotedMedia media={media} />
			</div>
		);
	}
	const editing = S.isEditing(row);
	const retryable = row.index === live.lastAnswerIndex;
	if (editing) {
		const target = live.editing;
		return (
			<MessageEdit
				item={row}
				data-row={rowIndex}
				busy={live.editBusy}
				interrupt={live.streaming}
				waiting={!live.entryId || live.draining || live.compacting || live.turnPending}
				sendKey={live.sendKey}
				draft={target?.draft}
				chat={live.chat}
				s3Upload={live.s3Upload}
				onCancel={S.dismissEdit}
				onSubmit={S.submitEdit}
				onDraft={S.keepDraft}
				onNotice={S.showNotice}
			/>
		);
	}
	return (
		<div className="group/msg" data-row={rowIndex}>
			<MessageItem
				item={row}
				retryable={retryable}
				onEdit={S.openEdit}
				onRetry={S.retryAnswer}
			/>
		</div>
	);
}

function Rail() {
	const tasks = useTracked(() => S.tasks.value);
	const marks = useTracked(() => S.railMarks.value);
	const active = useTracked(() => S.activeTaskIndex.value);
	const overflow = useTracked(() => S.railOverflow.value);
	const tip = useTracked(() => S.railTip.value);
	if (tasks.length <= 1) return null;
	const setRail = (el) => {
		S.dom.railList = el;
	};
	return (
		<>
			<nav className="absolute right-2 top-1/2 z-10 flex -translate-y-1/2 flex-col items-center gap-1" aria-label="提问导航">
				{overflow ? (
					<button
						type="button"
						className="flex h-5 w-5 items-center justify-center rounded-md text-muted-foreground hover:bg-accent hover:text-foreground"
						title="更早的提问"
						onClick={() => S.scrollRail(-1)}
					>
						<span className="icon-[solar--alt-arrow-up-linear] h-3 w-3" aria-hidden="true" />
					</button>
				) : null}
				<div
					ref={setRail}
					className="no-scrollbar flex max-h-[40vh] flex-col items-center gap-1.5 overflow-y-auto px-0.5 py-1"
					tabIndex={0}
					aria-label="提问列表，可滚动"
					onScroll={S.hideRailTip}
					onKeyDown={(event) => {
						if (event.key === "Escape") event.currentTarget.blur();
					}}
				>
					{marks.map((task) => (
						<button
							key={task.index}
							type="button"
							className={cn("rail-dot shrink-0", task.index === active && "active")}
							aria-label={task.label}
							onMouseEnter={(event) => S.showRailTip(event, task)}
							onMouseLeave={S.hideRailTip}
							onFocus={(event) => S.showRailTip(event, task)}
							onBlur={S.hideRailTip}
							onClick={() => void S.jumpToTask(task)}
						/>
					))}
				</div>
				{overflow ? (
					<button
						type="button"
						className="flex h-5 w-5 items-center justify-center rounded-md text-muted-foreground hover:bg-accent hover:text-foreground"
						title="后续提问"
						onClick={() => S.scrollRail(1)}
					>
						<span className="icon-[solar--alt-arrow-down-linear] h-3 w-3" aria-hidden="true" />
					</button>
				) : null}
			</nav>
			{tip ? (
				<div
					className="pointer-events-none fixed left-auto right-6 z-30 max-w-[240px] -translate-y-1/2 truncate rounded-lg border border-border bg-popover px-2 py-1 text-[11.5px] text-popover-foreground shadow-md"
					style={{ top: `${tip.top}px` }}
				>
					{tip.text}
				</div>
			) : null}
		</>
	);
}

export default function Transcript() {
	const t = useTracked(() => ({
		visibleRows: S.visibleRows.value,
		loadingOlder: S.loadingOlder.value,
		runStart: S.runStart.value,
		padPx: S.padPx.value,
		tailPad: S.tailPad.value,
		live: S.live.value,
		liveHasText: S.liveHasText.value,
		liveHosted: S.liveHosted.value,
		liveThinking: Boolean(S.live.value?.thinking),
		waitingForModel: S.waitingForModel.value,
		unplacedImages: S.unplacedImageJobs.value,
		elapsed: S.elapsedLabel.value,
		stick: S.stick.value,
	}));

	return (
		<div className="relative flex min-h-0 flex-1 flex-col">
			<section
				aria-label="对话记录"
				ref={S.setTranscriptNode}
				className="transcript presence-scrollbar message-feed-fade relative min-h-0 flex-1 overflow-y-auto"
				onScroll={S.onTranscriptScroll}
				onWheel={S.onTranscriptWheel}
				onTouchStart={S.onTranscriptTouch}
				onPointerDown={S.onTranscriptPointerDown}
				onClick={S.onTranscriptClick}
			>
				<div ref={S.setTranscriptBodyNode} className="transcript-body relative mx-auto flex w-full max-w-[712px] flex-col gap-5 px-4 sm:px-5 pb-8 pt-4">
					{t.padPx > 0 || t.runStart > 0 ? (
						<div className="window-pad shrink-0" style={{ height: `${t.padPx}px` }} aria-hidden="true" />
					) : null}

					{t.visibleRows.map((row, index) => (
						<Row key={S.rowKey(row)} row={row} index={index} />
					))}

					{t.live && (t.liveHasText || (!t.liveHosted && t.liveThinking)) ? <LiveMessage /> : null}
					<PromotedMedia media={t.unplacedImages} />

					{t.waitingForModel ? (
						<div className="msg waiting flex items-center gap-1.5 py-1 text-[12px] text-muted-foreground" aria-live="polite">
							<span className="inline-block w-3.5 shrink-0" aria-hidden="true" />
							<Activity variant="signal" size={16} className="text-primary" />
							<span className="font-medium text-foreground/85">处理中</span>
							{t.elapsed ? <span className="tabular-nums">{t.elapsed}</span> : null}
						</div>
					) : null}

					{t.tailPad > 0 ? (
						<div className="window-pad shrink-0" style={{ height: `${t.tailPad}px` }} aria-hidden="true" />
					) : null}
				</div>
			</section>
			{t.loadingOlder && (
				<div className="pointer-events-none absolute inset-x-0 top-2 flex justify-center">
					<span className="rounded-full border border-border bg-background px-3 py-1 text-xs text-muted-foreground shadow-sm">
						<BusyLabel>正在加载历史消息</BusyLabel>
					</span>
				</div>
			)}
			<Rail />
			{!t.stick ? (
				<button
					type="button"
					className="absolute bottom-4 left-1/2 z-20 flex -translate-x-1/2 items-center gap-1.5 rounded-full border border-border/60 bg-popover px-3 py-1.5 text-[12px] text-popover-foreground shadow-md transition-colors hover:bg-accent"
					title="跳到最新消息"
					onClick={S.scrollToBottom}
				>
					<span className="icon-[solar--alt-arrow-down-linear] h-3.5 w-3.5" aria-hidden="true" />
					最新消息
				</button>
			) : null}
		</div>
	);
}
