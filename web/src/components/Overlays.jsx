import { BusyLabel } from "./Loading.jsx";
import { useContext, useEffect, useRef, useState } from "react";
import { ContextMenuView } from "@vetta-org/theme-ui/shared/ContextMenuView";
import { Button } from "@vetta-org/ui/button";
import { cn } from "@vetta-org/ui/utils";
import { openViewer } from "../image-viewer.js";
import { dataUrl } from "../message-utils.js";
import { useTracked } from "../hooks.js";
import * as S from "../store.js";

export function ContextMenuHost() {
	const menu = useTracked(() => S.contextMenu.value);
	if (!menu) return null;
	return <ContextMenuView items={menu.nodes} x={menu.x} y={menu.y} onClose={S.closeContextMenu} />;
}

const cardClass = "relative w-full max-w-[min(30rem,calc(100%-2rem))] rounded-2xl bg-popover p-5 text-popover-foreground shadow-2xl ring-1 ring-black/5";

export function BridgeDialog() {
	const t = useTracked(() => ({
		dialog: S.dialog.value,
		count: S.dialogs.value.length,
		answering: S.answering.value,
		error: S.dialogError.value,
	}));
	const [text, setText] = useState("");
	const cardRef = useRef(null);
	const dialog = t.dialog;

	useEffect(() => {
		setText(dialog?.prefill ?? "");
	}, [dialog?.id]);

	useEffect(() => {
		const node = cardRef.current;
		if (!node) return;
		S.dom.dialogCard = node;
		if (dialog) node.querySelector("input,textarea,button")?.focus();
	}, [dialog?.id]);

	if (!dialog) return null;

	const answer = (value) => void S.answer(value);

	return (
		<div className="fixed inset-0 z-[90] flex items-center justify-center bg-black/40 p-4 backdrop-blur-sm">
			<div ref={cardRef} key={dialog.id} className={cardClass} role="alertdialog" aria-modal="true" aria-labelledby="dialog-title">
				<h2 id="dialog-title" className="text-[16px] font-semibold leading-snug">
					{dialog.title}
					{t.count > 1 ? <small className="ml-1 text-[12px] font-normal text-muted-foreground">· 另有 {t.count - 1} 项待处理</small> : null}
				</h2>
				{dialog.workerName ? <p className="mt-0.5 text-[12px] text-muted-foreground">{dialog.workerName}</p> : null}
				{t.error ? (
					<p className="mt-2 text-[12.5px] text-destructive" role="alert">
						{t.error}
					</p>
				) : null}
				{dialog.message ? <p className="mt-2 whitespace-pre-wrap text-[13.5px] leading-relaxed text-foreground/90">{dialog.message}</p> : null}
				{dialog.detail ? (
					<pre className="mt-2.5 max-h-64 overflow-auto rounded-lg border border-border bg-black/20 p-2.5 font-mono text-[12px] leading-relaxed text-foreground/90">
						{dialog.detail}
					</pre>
				) : null}
				{dialog.kind === "input" || dialog.kind === "editor" ? (
					<div className="mt-3">
						{dialog.kind === "editor" ? (
							<textarea
								value={text}
								rows={8}
								placeholder={dialog.placeholder}
								className="w-full rounded-lg border border-border bg-secondary p-2.5 text-[13px] outline-none focus-visible:border-primary/60"
								onChange={(event) => setText(event.target.value)}
							/>
						) : (
							<input
								value={text}
								placeholder={dialog.placeholder}
								className="h-9 w-full rounded-lg border border-border bg-secondary px-2.5 text-[13px] outline-none focus-visible:border-primary/60"
								onChange={(event) => setText(event.target.value)}
								onKeyDown={(event) => {
									if (event.key === "Enter" && !event.nativeEvent.isComposing) answer(text);
								}}
							/>
						)}
					</div>
				) : null}
				<div className={cn("mt-4 flex flex-wrap items-center justify-end gap-2", t.answering && "pointer-events-none opacity-60")}>
					{dialog.kind === "confirm" ? (
						<>
							<Button variant="ghost" onClick={() => answer(false)}>
								{dialog.approval ? "拒绝" : "No"}
							</Button>
							<Button variant="primary" onClick={() => answer(true)}>
								{dialog.approval ? "允许" : "Yes"}
							</Button>
						</>
					) : dialog.kind === "select" ? (
						<>
							{(dialog.options ?? []).map((option) => (
								<Button key={option} variant="ghost" onClick={() => answer(option)}>
									{option}
								</Button>
							))}
							<Button variant="ghost" onClick={() => answer(undefined)}>
								Cancel
							</Button>
						</>
					) : (
						<>
							<Button variant="ghost" onClick={() => answer(undefined)}>
								Cancel
							</Button>
							<Button variant="primary" onClick={() => answer(text)}>
								OK
							</Button>
						</>
					)}
				</div>
			</div>
		</div>
	);
}

export function DeleteConfirm() {
	const t = useTracked(() => ({
		queue: S.deleteQueue.value,
		workspace: S.deleteWorkspace.value,
		deleting: S.deleting.value,
	}));
	if (t.queue.length === 0) return null;
	const single = t.queue.length === 1;
	return (
		<div
			className="fixed inset-0 z-[90] flex items-center justify-center bg-black/40 p-4 backdrop-blur-sm"
			onClick={(event) => {
				if (event.target === event.currentTarget) S.cancelDelete();
			}}
		>
			<div className={cardClass} role="alertdialog" aria-modal="true">
				<h2 className="text-[16px] font-semibold leading-snug">
					{t.workspace ? `删除工作区“${t.workspace.name}”？` : single ? "删除后，该对话将不可恢复" : `删除后，这 ${t.queue.length} 个对话将不可恢复`}
				</h2>
				<p className="mt-2 text-[13px] text-muted-foreground">
					{t.workspace
						? `将永久删除其中的 ${t.queue.length} 个对话；项目目录和文件不会被删除。`
						: single
							? "该对话的聊天记录将被永久删除。"
							: "这些对话的聊天记录将被永久删除。"}
				</p>
				<div className="mt-4 flex items-center justify-end gap-2">
					<Button variant="ghost" disabled={t.deleting} onClick={S.cancelDelete}>
						取消
					</Button>
					<Button variant="destructive" disabled={t.deleting} onClick={() => void S.confirmDeleteSessions()}>
						{t.deleting ? <BusyLabel>删除中</BusyLabel> : t.workspace ? "删除工作区" : single ? "删除该对话" : "删除这些对话"}
					</Button>
				</div>
			</div>
		</div>
	);
}

export function MaterialDrawer() {
	const t = useTracked(() => ({
		open: S.materialOpen.value,
		items: S.materialItems.value,
	}));
	if (!t.open || t.items.length === 0) return null;
	return (
		<aside className="fixed right-3 top-14 z-40 flex max-h-[70vh] w-72 flex-col overflow-hidden rounded-xl border border-border bg-popover shadow-xl" aria-label="素材">
			<header className="flex items-center justify-between border-b border-border/60 px-3 py-2">
				<span className="flex items-center gap-1.5 text-[13px] font-medium">
					素材
					<span className="rounded-full bg-secondary px-1.5 text-[11px] text-muted-foreground">{t.items.length}</span>
				</span>
				<button
					type="button"
					className="flex h-6 w-6 items-center justify-center rounded-md text-muted-foreground hover:bg-accent hover:text-foreground"
					aria-label="关闭"
					onClick={() => {
						S.materialOpen.value = false;
					}}
				>
					×
				</button>
			</header>
			<div className="grid grid-cols-3 gap-1.5 overflow-y-auto p-2">
				{t.items.map((item, i) =>
					item.type === "image" ? (
						<button
							key={i}
							type="button"
							className="overflow-hidden rounded-lg border border-border"
							aria-label={`查看第 ${i + 1} 项`}
							onClick={() => openViewer(item)}
						>
							<img src={dataUrl(item)} alt="" loading="lazy" className="block h-20 w-full object-cover" />
						</button>
					) : (
						<div key={i} className="col-span-3 flex flex-col gap-1 rounded-lg border border-border p-1.5">
							<span className="text-[11px] text-muted-foreground">音频 {i + 1}</span>
							<audio src={dataUrl(item)} controls preload="metadata" className="w-full" />
						</div>
					),
				)}
			</div>
		</aside>
	);
}

export function ImageViewer() {
	const image = useTracked(() => S.viewerImage.value);
	if (!image) return null;
	return (
		<div
			className="fixed inset-0 z-[95] flex items-center justify-center bg-black/80 p-6 backdrop-blur-sm"
			onClick={() => S.closeViewer()}
		>
			<img src={dataUrl(image)} alt="" className="max-h-full max-w-full rounded-lg object-contain shadow-2xl" />
		</div>
	);
}

export function Notice() {
	const t = useTracked(() => ({
		message: S.notice.value,
		style: S.noticeStyle.value,
	}));
	if (!t.message) return null;
	return (
		<div
			className="pointer-events-none fixed z-[100] -translate-x-1/2 -translate-y-1/2 rounded-full border border-border bg-popover px-3.5 py-1.5 text-[12px] font-medium text-popover-foreground shadow-lg"
			role="status"
			style={{ left: t.style.left ?? "50%", bottom: "max(20px, env(safe-area-inset-bottom))", maxWidth: "90vw" }}
		>
			{t.message}
		</div>
	);
}
