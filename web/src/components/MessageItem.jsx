import { BusyLabel } from "./Loading.jsx";
import { cn } from "@vetta-org/ui/utils";
import { useEffect, useRef, useState } from "react";
import { FILE_ICONS, fileKind, splitAttachments } from "../files.js";
import { openViewer } from "../image-viewer.js";
import { audioOf, blocksOf, dataUrl, imagesOf, mdOf, stampOf, textOf, toolArg, toolLabel } from "../message-utils.js";
import { failedTool, groupBlocks, stepLabel } from "../transcript.js";
import { useTracked } from "../hooks.js";
import { mathRenderer } from "../markdown.js";

export function FileIcon({ name, className = "h-3.5 w-3.5 shrink-0" }) {
	const kind = fileKind(name);
	return (
		<svg className={className} viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
			{FILE_ICONS[kind].map((shape, i) =>
				shape.circle ? (
					<circle key={i} cx={shape.circle[0]} cy={shape.circle[1]} r={shape.circle[2]} />
				) : (
					<path key={i} d={shape.d} />
				),
			)}
		</svg>
	);
}

export function BlockItem({ block, results, flat = false }) {
	const result = results?.[block.id];
	const resultText = textOf(result?.content);
	if (block.type === "text") {
		const html = mdOf(block);
		return <div className="md" dangerouslySetInnerHTML={{ __html: html }} />;
	}
	if (block.type === "image") {
		return (
			<button type="button" className="overflow-hidden rounded-xl border border-border max-w-xs" aria-label="查看图片" onClick={() => openViewer(block)}>
				<img src={dataUrl(block)} alt="" className="block max-h-80 w-auto" />
			</button>
		);
	}
	if (block.type === "thinking") {
		return <div className="think-body">{block.thinking}</div>;
	}
	if (block.type === "toolCall") {
		return (
			<details className={["tool group/tool rounded-lg", result?.isError ? "border-destructive/40" : ""].join(" ")}>
				<summary className="flex cursor-pointer list-none items-center gap-1.5 rounded-lg px-1.5 py-1 text-[12px] text-muted-foreground transition-colors hover:bg-accent/50 hover:text-foreground [&::-webkit-details-marker]:hidden">
					<span className="icon-[solar--alt-arrow-right-linear] h-3 w-3 shrink-0 transition-transform group-open/tool:rotate-90" aria-hidden="true" />
					<span className="shrink-0 font-medium text-foreground/90">{toolLabel(block)}</span>
					<span className="min-w-0 truncate">{toolArg(block)}</span>
					{!result ? <span className="ml-auto shrink-0 text-[11px] text-primary"><BusyLabel>运行中</BusyLabel></span> : null}
				</summary>
				<div className="ml-3 mt-1 flex flex-col gap-2 border-l border-border pl-3">
					<pre className="overflow-x-auto rounded-lg border border-border bg-black/20 p-2 font-mono text-[11.5px] leading-relaxed text-foreground/90">
						{JSON.stringify(block.arguments ?? {}, null, 2)}
					</pre>
					{resultText ? <div className="whitespace-pre-wrap text-[13px] text-foreground/90">{resultText}</div> : null}
				</div>
			</details>
		);
	}
	return null;
}

function useCopy() {
	const [copied, setCopied] = useState(false);
	const timer = useRef(0);
	useEffect(() => () => clearTimeout(timer.current), []);
	const copy = async (value) => {
		if (!value) return;
		try {
			await navigator.clipboard.writeText(value);
			setCopied(true);
			clearTimeout(timer.current);
			timer.current = setTimeout(() => setCopied(false), 1200);
		} catch {
			// clipboard blocked: leave the icon alone
		}
	};
	return { copied, copy };
}

const GENERATIVE_TOOLS = new Set(["image_gen", "tts"]);

function segmentMedia(segment, results) {
	if (segment.kind !== "process") return [];
	const media = [];
	for (const block of segment.blocks) {
		if (block?.type !== "toolCall" || !GENERATIVE_TOOLS.has(block.name)) continue;
		const result = results?.[block.id];
		if (!result) continue;
		media.push(...imagesOf(result.content), ...audioOf(result.content));
	}
	return media;
}

function noticeLabel(message) {
	if (message.role === "compactionMarker") return `上下文已压缩 · ${compactCount(message.tokensBefore)} tokens`;
	if (message.role === "compactionSummary") return "上下文已压缩";
	if (message.role === "branchSummary") return "分支摘要";
	if (message.customType) return `提示 (${message.customType})`;
	return message.role ? `提示 (${message.role})` : "提示";
}
function compactCount(value) {
	const count = Number(value) || 0;
	if (count >= 1_000_000) return `${(count / 1_000_000).toFixed(1)}M`;
	if (count >= 1000) return `${(count / 1000).toFixed(1)}k`;
	return String(count);
}
function noticeText(message) {
	if (message.summary) return message.summary;
	return textOf(message.content);
}

function MediaStrip({ media }) {
	if (!media?.length) return null;
	return (
		<div className="flex flex-wrap items-start gap-2">
			{media.map((item, i) =>
				item.type === "audio" ? (
					<audio key={i} src={dataUrl(item)} controls preload="metadata" className="max-w-full" />
				) : (
					<button key={i} type="button" className="overflow-hidden rounded-xl border border-border" aria-label={`查看图片 ${i + 1}`} onClick={() => openViewer(item)}>
						<img src={dataUrl(item)} alt="" className="block max-h-64 w-auto" />
					</button>
				),
			)}
		</div>
	);
}

function MessageFooter({ stamp, user = false, children }) {
	if (!stamp && !children) return null;
	return (
		<div className={cn("flex min-h-6 items-center gap-1", user && "flex-row-reverse")}>
			{stamp && <time className="px-1 text-[11px] text-muted-foreground/70" title={stamp.full}>{stamp.label}</time>}
			{children}
		</div>
	);
}

export default function MessageItem({ item, flat = false, retryable = false, onEdit, onRetry }) {
	const { copied, copy } = useCopy();

	// Subscribe to math renderer arrival so cached markdown re-renders once KaTeX loads.
	useTracked(() => mathRenderer.value);

	if (item.kind === "user") {
		const editable = item.message?.role === "user" && Boolean(item.message.entryId || item.message.promptKey);
		const userContent = splitAttachments(textOf(item.message.content));
		const promptImages = imagesOf(item.message.content);
		const stamp = stampOf(item.message);
		return (
			<div className="msg user flex flex-col items-end gap-1">
				{promptImages.length > 0 ? (
					<div className="flex flex-wrap justify-end gap-1.5">
						{promptImages.map((image, i) => (
							<button
								key={i}
								type="button"
								className="overflow-hidden rounded-xl border border-border"
								aria-label={`查看图片 ${i + 1}`}
								onClick={() => openViewer(image)}
							>
								<img src={dataUrl(image)} alt="" className="block max-h-48 w-auto max-w-[240px] object-cover" />
							</button>
						))}
					</div>
				) : null}
				{userContent.text || userContent.files.length > 0 ? (
					<div className="flex max-w-[85%] flex-col gap-2 rounded-2xl border border-border/50 bg-accent px-3.5 py-2 text-[14px] leading-relaxed text-foreground">
						{userContent.text ? <div className="whitespace-pre-wrap break-words">{userContent.text}</div> : null}
						{userContent.files.length > 0 ? (
							<div className="flex flex-wrap gap-1.5">
								{userContent.files.map((file, i) => (
									<span
										key={i}
										className="inline-flex max-w-[220px] items-center gap-1.5 rounded-md bg-black/10 px-1.5 py-0.5 text-[11.5px] text-foreground/90 dark:bg-white/10"
										title={file.path || file.name}
									>
										<FileIcon name={file.name} className="h-3 w-3 shrink-0" />
										<span className="truncate">{file.name}</span>
									</span>
								))}
							</div>
						) : null}
					</div>
				) : null}
				<MessageFooter stamp={stamp} user>
					{editable || userContent.text ? (
						<div className="flex items-center gap-0.5 opacity-0 transition-opacity group-hover/msg:opacity-100 group-focus-within/msg:opacity-100 msg-actions">
							{userContent.text ? (
								<button
									type="button"
									className="flex h-6 w-6 items-center justify-center rounded-md text-muted-foreground hover:bg-accent hover:text-foreground"
									title={copied ? "已复制" : "复制提问"}
									aria-label={copied ? "已复制" : "复制提问"}
									onClick={() => void copy(userContent.text)}
								>
									<span className={copied ? "icon-[solar--check-read-linear] h-3.5 w-3.5" : "icon-[solar--copy-linear] h-3.5 w-3.5"} aria-hidden="true" />
								</button>
							) : null}
							{editable && <button
								type="button"
								className="flex h-6 w-6 items-center justify-center rounded-md text-muted-foreground hover:bg-accent hover:text-foreground"
								title="编辑这条消息并从这里重新发送"
								aria-label="编辑消息"
								onClick={() => onEdit?.(item)}
							>
								<span className="icon-[solar--pen-2-linear] h-3.5 w-3.5" aria-hidden="true" />
							</button>}
						</div>
					) : null}
				</MessageFooter>
			</div>
		);
	}

	if (item.kind === "assistant") {
		const blocks = blocksOf(item.message);
		const segments = flat
			? blocks.map((block) => ({ kind: "block", block }))
			: groupBlocks(blocks);
		const answerText = !flat && item.kind === "assistant" ? textOf(item.message.content).trim() : "";
		const stamp = stampOf(item.message);
		const answerActions = !flat && Boolean(answerText || (retryable && item.message?.errorMessage));
		return (
			<div className="msg assistant group/msg flex flex-col gap-2">
				{segments.map((segment, i) =>
					segment.kind === "process" ? (
						<div key={i} className="flex flex-col gap-2">
							<details
								className={[
									"process group/proc rounded-lg",
									failedTool(segment.blocks, item.results) ? "failed" : "",
								].join(" ")}
							>
								<summary className="flex cursor-pointer list-none items-center gap-1.5 rounded-lg px-1 py-1 text-[12px] text-muted-foreground transition-colors hover:bg-accent/40 hover:text-foreground [&::-webkit-details-marker]:hidden">
									<span className="icon-[solar--alt-arrow-right-linear] h-3 w-3 shrink-0 transition-transform group-open/proc:rotate-90" aria-hidden="true" />
									<span className="shrink-0 font-medium text-foreground/85">已完成</span>
									<span className="min-w-0 truncate">{stepLabel(segment.counts)}</span>
								</summary>
								<div className="ml-3 mt-1 flex flex-col gap-2 border-l border-border pl-3">
									{segment.blocks.map((block, j) => (
										<BlockItem key={j} block={block} results={item.results} flat />
									))}
								</div>
							</details>
							<MediaStrip media={segmentMedia(segment, item.results)} />
						</div>
					) : (
						<BlockItem key={i} block={segment.block} results={item.results} />
					),
				)}
				{item.message.errorMessage ? (
					<div className="text-[13.5px] text-destructive">{item.message.errorMessage}</div>
				) : null}
				<MessageFooter stamp={stamp}>
					{answerActions ? (
						<div className="flex items-center gap-0.5 opacity-0 transition-opacity group-hover/msg:opacity-100 group-focus-within/msg:opacity-100 msg-actions">
							{answerText ? (
								<button
									type="button"
									className="flex h-6 w-6 items-center justify-center rounded-md text-muted-foreground hover:bg-accent hover:text-foreground"
									title={copied ? "已复制" : "复制回复"}
									aria-label={copied ? "已复制" : "复制回复"}
									onClick={() => void copy(answerText)}
								>
									<span className={copied ? "icon-[solar--check-read-linear] h-3.5 w-3.5" : "icon-[solar--copy-linear] h-3.5 w-3.5"} aria-hidden="true" />
								</button>
							) : null}
							{retryable ? (
								<button
									type="button"
									className="flex h-6 w-6 items-center justify-center rounded-md text-muted-foreground hover:bg-accent hover:text-foreground"
									title="重新生成"
									aria-label="重新生成"
									onClick={() => onRetry?.(item)}
								>
									<span className="icon-[solar--refresh-linear] h-3.5 w-3.5" aria-hidden="true" />
								</button>
							) : null}
						</div>
					) : null}
				</MessageFooter>
			</div>
		);
	}

	if (item.kind === "bash") {
		return (
			<div className="msg other">
				<details className={["tool group/tool rounded-lg", item.message.exitCode ? "border-destructive/40" : ""].join(" ")}>
					<summary className="flex cursor-pointer list-none items-center gap-1.5 rounded-lg px-1.5 py-1 text-[12px] text-muted-foreground transition-colors hover:bg-accent/50 hover:text-foreground [&::-webkit-details-marker]:hidden">
						<span className="icon-[solar--alt-arrow-right-linear] h-3 w-3 shrink-0 transition-transform group-open/tool:rotate-90" aria-hidden="true" />
						<span className="shrink-0 font-medium text-foreground/90">已执行</span>
						<span className="min-w-0 truncate">{item.message.command}</span>
						{item.message.exitCode ? <span className="ml-auto shrink-0 text-[11px] text-destructive">{item.message.exitCode}</span> : null}
					</summary>
					<div className="ml-3 mt-1 border-l border-border pl-3">
						<div className="whitespace-pre-wrap text-[13px] text-foreground/90">{item.message.output}</div>
					</div>
				</details>
			</div>
		);
	}

	if (item.kind === "result") {
		const resultImages = item.message?.toolName === "image_gen" ? imagesOf(item.message?.content) : [];
		return (
			<div className="msg other">
				<details className={["tool group/tool rounded-lg", item.message.isError ? "border-destructive/40" : ""].join(" ")}>
					<summary className="flex cursor-pointer list-none items-center gap-1.5 rounded-lg px-1.5 py-1 text-[12px] text-muted-foreground transition-colors hover:bg-accent/50 hover:text-foreground [&::-webkit-details-marker]:hidden">
						<span className="icon-[solar--alt-arrow-right-linear] h-3 w-3 shrink-0 transition-transform group-open/tool:rotate-90" aria-hidden="true" />
						<span className="shrink-0 font-medium text-foreground/90">{item.message.toolName}</span>
					</summary>
					<div className="ml-3 mt-1 flex flex-col gap-2 border-l border-border pl-3">
						{textOf(item.message.content) ? (
							<div className="whitespace-pre-wrap text-[13px] text-foreground/90">{textOf(item.message.content)}</div>
						) : null}
						{resultImages.length > 0 ? (
							<div className="flex flex-wrap gap-2">
								{resultImages.map((image, i) => (
									<button
										key={i}
										type="button"
										className="overflow-hidden rounded-xl border border-border"
										aria-label={`查看图片 ${i + 1}`}
										onClick={() => openViewer(image)}
									>
										<img src={dataUrl(image)} alt="" className="block max-h-64 w-auto" />
									</button>
								))}
							</div>
						) : null}
					</div>
				</details>
			</div>
		);
	}

	// notice
	return (
		<div className="msg notice">
			<details className="notice group/notice">
				<summary className="flex cursor-pointer list-none items-center gap-1.5 text-[12px] text-muted-foreground transition-colors hover:text-foreground [&::-webkit-details-marker]:hidden">
					<span className="icon-[solar--alt-arrow-right-linear] h-3 w-3 shrink-0 transition-transform group-open/notice:rotate-90" aria-hidden="true" />
					<span className="font-medium">{noticeLabel(item.message)}</span>
				</summary>
				<div className="think-body">{noticeText(item.message)}</div>
			</details>
		</div>
	);
}
