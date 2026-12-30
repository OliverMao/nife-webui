import { Activity, AttachmentLoading, BusyLabel } from "./Loading.jsx";
import { useEffect, useMemo, useRef, useState } from "react";
import { uploadFile } from "../bridge.js";
import { formatBytes, splitAttachments } from "../files.js";
import { INLINE_MAX_CHARS, INLINE_TOTAL_CHARS, inlineTextOf } from "../inline.js";
import { blobToBase64, imageFileName, previewImage } from "../images.js";
import { dataUrl, imagesOf, textOf } from "../message-utils.js";
import { IMAGE_MAX_COUNT, asImageFile, imageMimeType } from "../paste.js";
import { FileIcon } from "./MessageItem.jsx";

function fileSize(file) {
	if (file.reading) return "读取中…";
	if (typeof file.text === "string") return formatBytes(file.size ?? file.text.length);
	if (!file.path) return file.progress > 0 ? `${Math.round(file.progress * 100)}%` : "上传中…";
	return Number.isFinite(file.size) ? formatBytes(file.size) : "";
}

export default function MessageEdit({
	"data-row": rowIndex,
	item,
	busy = false,
	interrupt = false,
	waiting = false,
	draft = null,
	chat = false,
	s3Upload = false,
	sendKey = "enter",
	onCancel,
	onSubmit,
	onDraft,
	onNotice,
}) {
	const original = useMemo(() => splitAttachments(textOf(item.message.content)), [item]);
	const initial = useMemo(
		() =>
			draft ?? {
				text: original.text,
				images: imagesOf(item.message.content),
				files: original.files,
			},
		[],
	);
	const [text, setText] = useState(initial.text);
	const [images, setImages] = useState(() =>
		initial.images.map((image, index) => ({ ...image, id: index, previewUrl: dataUrl(image) })),
	);
	const [files, setFiles] = useState(() => initial.files.map((file, index) => ({ ...file, id: index })));
	const seq = useRef(Math.max(initial.images.length, initial.files.length));
	const [dragging, setDragging] = useState(false);
	const [pendingDrops, setPendingDrops] = useState(0);
	const box = useRef(null);

	const resize = () => {
		const node = box.current;
		if (!node) return;
		node.style.height = "auto";
		node.style.height = `${Math.min(node.scrollHeight, 220)}px`;
	};

	useEffect(() => {
		const node = box.current;
		if (!node) return;
		node.focus();
		node.setSelectionRange(node.value.length, node.value.length);
		resize();
	}, []);

	const removeImage = (id) => setImages((list) => list.filter((image) => image.id !== id));
	const removeFile = (id) => setFiles((list) => list.filter((file) => file.id !== id));

	const patchFile = (id, patch) => setFiles((list) => list.map((entry) => (entry.id === id ? { ...entry, ...patch } : entry)));

	async function addImages(incoming) {
		const room = IMAGE_MAX_COUNT - images.length;
		if (room <= 0) {
			onNotice?.(`每条消息最多可添加 ${IMAGE_MAX_COUNT} 张图片`);
			return;
		}
		if (incoming.length > room) onNotice?.(`每条消息最多可添加 ${IMAGE_MAX_COUNT} 张图片`);
		for (const file of incoming.slice(0, room)) {
			seq.current += 1;
			const id = `new-${seq.current}`;
			const preview = previewImage(file);
			setImages((list) => [...list, { id, name: file.name, loading: true, previewUrl: preview.url }]);
			const patch = (next) => setImages((list) => list.map((image) => (image.id === id ? { ...image, ...next } : image)));
			try {
				const prepared = await preview.ready();
				patch({ mimeType: prepared.mimeType, previewUrl: prepared.previewUrl });
				if (s3Upload) {
					try {
						const upload = new File([prepared.blob], imageFileName(file.name || "image", prepared.mimeType), {
							type: prepared.mimeType,
						});
						const uploaded = await uploadFile(upload);
						if (uploaded?.upstream === true && uploaded.key && uploaded.url) {
							patch({ key: uploaded.key, url: uploaded.url, loading: false });
							continue;
						}
					} catch {
						// fall through to inline
					}
				}
				patch({ data: await blobToBase64(prepared.blob), loading: false });
			} catch (error) {
				setImages((list) => list.filter((image) => image.id !== id));
				onNotice?.(error instanceof Error ? error.message : "无法读取粘贴的图片");
			}
		}
	}

	async function addFiles(incoming) {
		for (const file of incoming) {
			seq.current += 1;
			const id = `new-${seq.current}`;
			const chip = { id, name: file.name || "file", size: file.size, progress: 0, path: "", reading: chat };
			setFiles((list) => [...list, chip]);
			try {
				if (chat) {
					const value = await inlineTextOf(file);
					if (value.length > INLINE_MAX_CHARS) {
						throw new Error(`聊天模式单个文件不能超过 ${Math.round(INLINE_MAX_CHARS / 1000)}k 字符`);
					}
					const used = files.reduce((total, entry) => total + (entry.text?.length ?? 0), 0);
					if (used + value.length > INLINE_TOTAL_CHARS) {
						throw new Error(`聊天模式每条消息的附件合计不能超过 ${Math.round(INLINE_TOTAL_CHARS / 1000)}k 字符`);
					}
					patchFile(id, { reading: false, progress: 1, text: value });
				} else {
					const uploaded = await uploadFile(file, (fraction) => patchFile(id, { progress: fraction }));
					patchFile(id, { progress: 1, path: uploaded.path, name: uploaded.name || chip.name });
				}
			} catch (error) {
				setFiles((list) => list.filter((entry) => entry.id !== id));
				onNotice?.(error instanceof Error ? error.message : "上传失败");
			}
		}
	}

	function pictureOf(item_, file) {
		const type = item_.type || file.type;
		if (!type || type === file.type) return imageMimeType(file) ? file : null;
		const typed = new File([file], file.name || "image", { type });
		return imageMimeType(typed) ? typed : null;
	}

	function onPaste(event) {
		const pictures = [];
		const rest = [];
		for (const item_ of [...(event.clipboardData?.items ?? [])]) {
			if (item_.kind !== "file") continue;
			const file = item_.getAsFile();
			if (!file) continue;
			const picture = pictureOf(item_, file);
			if (picture) pictures.push(picture);
			else rest.push(file);
		}
		if (pictures.length === 0 && rest.length === 0) return;
		event.preventDefault();
		if (pictures.length > 0) void addImages(pictures);
		if (rest.length > 0) void addFiles(rest);
	}

	const attachDropped = async (dropped) => {
		setPendingDrops((n) => n + 1);
		try {
			const pictures = [];
			const rest = [];
			for (const file of dropped) {
				const picture = await asImageFile(file);
				if (picture) pictures.push(picture);
				else rest.push(file);
			}
			if (pictures.length > 0) await addImages(pictures);
			if (rest.length > 0) await addFiles(rest);
		} catch (error) {
			onNotice?.(error.message || "无法读取附件");
		} finally {
			setPendingDrops((n) => n - 1);
		}
	};

	const uploading = files.some((file) => !file.path && typeof file.text !== "string");
	const preparing = pendingDrops > 0 || images.some((image) => image.loading);
	const empty = !text.trim() && !images.some((image) => !image.loading) && files.length === 0;

	const draftOf = () => ({
		text: text.trim(),
		images: images
			.filter((image) => !image.loading)
			.map(({ name, mimeType, data, key, url, previewUrl }) => ({
				name,
				mimeType,
				...(typeof data === "string" && data ? { data } : { key, url }),
				...(previewUrl ? { previewUrl } : {}),
			})),
		files: files
			.filter((file) => file.path || typeof file.text === "string")
			.map(({ name, path, size, text: fileText }) => ({ name, path, size, text: fileText })),
	});

	useEffect(() => {
		onDraft?.(draftOf());
	}, [text, images, files]);

	const submit = () => {
		if (busy || empty) return;
		if (waiting) {
			onNotice?.("原消息正在保存或处理，请稍后发送");
			return;
		}
		if (uploading) {
			onNotice?.("附件还在上传，请稍候");
			return;
		}
		if (preparing) {
			onNotice?.("图片还在处理中，请稍候");
			return;
		}
		onSubmit?.(draftOf());
	};

	const onKeydown = (event) => {
		if (event.key !== "Enter" || event.altKey || event.isComposing || event.nativeEvent?.isComposing || event.keyCode === 229) return;
		const modifier = event.ctrlKey || event.metaKey;
		if (sendKey === "ctrl-enter" ? !modifier : modifier || event.shiftKey) return;
		event.preventDefault();
		submit();
	};

	return (
		<div data-row={rowIndex} className="msg user flex justify-end">
			<div
				className={[
					"flex w-full max-w-[85%] flex-col gap-2 rounded-2xl border bg-card p-2.5 text-[14px]",
					dragging ? "border-primary" : "border-border",
				].join(" ")}
				onDragOver={(event) => {
					if (!event.dataTransfer?.types.includes("Files")) return;
					event.preventDefault();
					event.stopPropagation();
					event.dataTransfer.dropEffect = "copy";
					setDragging(true);
				}}
				onDragLeave={(event) => {
					if (event.relatedTarget) return;
					setDragging(false);
				}}
				onDrop={(event) => {
					const dropped = [...(event.dataTransfer?.files ?? [])];
					setDragging(false);
					if (dropped.length === 0) return;
					event.preventDefault();
					event.stopPropagation();
					void attachDropped(dropped);
				}}
			>
				{images.length > 0 || files.length > 0 ? (
					<div className="flex flex-wrap gap-2">
						{images.map((image) => (
							<figure
								key={image.id}
								className={["attachment", image.loading ? "loading" : ""].join(" ")}
								title={image.loading ? "准备中…" : image.name || "粘贴的图片"}
							>
								<img src={image.previewUrl || image.url} alt="" />
								{image.loading && <AttachmentLoading />}
								<button type="button" className="attachment-remove" title="移除图片" onClick={() => removeImage(image.id)}>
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
									<span className="text-[10.5px] text-muted-foreground">{fileSize(file)}</span>
								</span>
								<button type="button" className="attachment-remove" title="移除文件" onClick={() => removeFile(file.id)}>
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
				) : null}
				<textarea
					ref={box}
					rows={1}
					value={text}
					className="w-full resize-none bg-transparent text-[14px] leading-relaxed outline-none placeholder:text-muted-foreground/50"
					aria-label="编辑消息内容"
					placeholder="编辑消息"
					disabled={busy}
					onChange={(event) => {
						setText(event.target.value);
						resize();
					}}
					onInput={resize}
					onPaste={onPaste}
					onKeyDown={onKeydown}
				/>
				<div className="flex items-center justify-end gap-2">
					<button
						type="button"
						className="h-7 rounded-lg px-2.5 text-[12px] text-muted-foreground transition-colors hover:bg-accent hover:text-foreground"
						disabled={busy}
						onClick={() => onCancel?.()}
					>
						取消
					</button>
					<button
						type="button"
						className="flex h-7 items-center gap-1 rounded-lg bg-primary px-2.5 text-[12px] font-medium text-primary-foreground transition-opacity disabled:opacity-50"
						disabled={busy || waiting || empty || uploading || preparing}
						title={interrupt ? "停止当前回复，从这条消息重新开始" : "从这条消息重新开始"}
						onClick={submit}
					>
						{busy || uploading || preparing || waiting ? (
							<BusyLabel>{busy ? "处理中" : uploading ? "上传中" : preparing ? "准备中" : "等待保存"}</BusyLabel>
						) : interrupt ? "停止并重新发送" : "重新发送"}
					</button>
				</div>
			</div>
		</div>
	);
}
