import { BusyLabel } from "./Loading.jsx";
import { useEffect, useMemo, useRef, useState } from "react";
import { api } from "../bridge.js";
import * as S from "../store.js";
import { Panel, Section, Field, inputClass, btnPrimary, btnGhost } from "./settings-ui.jsx";
import { cn } from "@vetta-org/ui/utils";

const PRESETS = ["1024x1024", "1536x1024", "1024x1536", "auto"];

export default function ImageSettings() {
	const [saved, setSaved] = useState(null);
	const [model, setModel] = useState("");
	const [size, setSize] = useState("");
	const [customSize, setCustomSize] = useState(false);
	const [operation, setOperation] = useState(null);
	const busy = operation !== null;
	const [error, setError] = useState("");
	const [status, setStatus] = useState("");
	const controller = useRef(null);
	const busyRef = useRef(false);

	const modelOptions = useMemo(() => {
		const list = Array.isArray(saved?.models) ? saved.models : [];
		if (list.length > 0) return list.map((m) => ({ id: m.id, label: m.name || m.id }));
		return saved?.model ? [{ id: saved.model, label: saved.model }] : [];
	}, [saved]);
	const dirty = saved !== null && (model.trim() !== (saved.model ?? "") || size.trim() !== (saved.size ?? ""));
	const sizeInPresets = !size.trim() || PRESETS.includes(size.trim());

	useEffect(() => {
		S.leaveGuards.images = () => {
			if (busyRef.current && saved) return false;
			return !dirty || window.confirm("放弃尚未保存的图像生成设置？");
		};
		return () => {
			S.leaveGuards.images = null;
			controller.current?.abort();
		};
	}, [dirty, saved]);

	const clearFeedback = () => {
		setError("");
		setStatus("");
	};

	const reset = (data) => {
		setModel(data.model ?? "");
		setSize(data.size ?? "");
		setCustomSize(Boolean((data.size ?? "").trim()) && !PRESETS.includes((data.size ?? "").trim()));
		clearFeedback();
	};

	const load = async () => {
		busyRef.current = true;
		setOperation("load");
		clearFeedback();
		try {
			const response = await fetch(api("image-gen/config"), { signal: controller.current?.signal });
			if (!response.ok) {
				setError(
					response.status === 400
						? await response.text()
						: "无法读取图像生成配置，请检查连接和 models.json 权限。",
				);
				return;
			}
			const data = await response.json();
			setSaved(data);
			reset(data);
		} catch {
			if (!controller.current?.signal.aborted) setError("无法连接 Nife，请稍后重试。");
		} finally {
			busyRef.current = false;
			setOperation(null);
		}
	};

	const save = async () => {
		if (!saved || !dirty || busy) return;
		busyRef.current = true;
		setOperation("save");
		clearFeedback();
		try {
			const response = await fetch(api("image-gen/config"), {
				method: "POST",
				headers: { "content-type": "application/json" },
				body: JSON.stringify({ model: model.trim(), size: size.trim() }),
			});
			if (!response.ok) {
				setError(
					response.status === 400
						? await response.text()
						: "无法保存图像生成配置，请检查连接和 models.json 权限。",
				);
				return;
			}
			const data = await response.json();
			setSaved(data);
			reset(data);
			setStatus("已保存，下次生成图片时生效。");
		} catch {
			if (!controller.current?.signal.aborted) setError("无法连接 Nife，请稍后重试。");
		} finally {
			busyRef.current = false;
			setOperation(null);
		}
	};

	useEffect(() => {
		controller.current = new AbortController();
		void load();
		return () => controller.current?.abort();
	}, []);

	return (
		<Panel title="图像生成" description="选择生图模型和默认分辨率。接口地址与 API Key 在 models.json 的 imageGen 节配置，经「同步」页拉取更新。">
			<Section title="默认设置" label="图像生成">
				<div className="grid grid-cols-1 gap-3 p-3.5 sm:grid-cols-2">
					<Field label="生图模型" className="sm:col-span-2">
						<select className={inputClass} value={model} disabled={busy || !saved || modelOptions.length === 0} onChange={(e) => setModel(e.target.value)}>
							<option value="" disabled>
								请选择生图模型
							</option>
							{modelOptions.map((option) => (
								<option key={option.id} value={option.id}>
									{option.label}
								</option>
							))}
						</select>
					</Field>
					<Field label="默认尺寸" hint="宽 × 高，留空由服务决定">
						{customSize ? (
							<input className={inputClass} value={size} maxLength={64} spellCheck={false} placeholder="例如 1024x1024" disabled={busy || !saved} onChange={(e) => setSize(e.target.value)} />
						) : (
							<select className={inputClass} value={size} disabled={busy || !saved} onChange={(e) => setSize(e.target.value)}>
								<option value="">由服务决定</option>
								{PRESETS.map((preset) => (
									<option key={preset} value={preset}>
										{preset}
									</option>
								))}
							</select>
						)}
						{!customSize && sizeInPresets ? (
							<button type="button" className="mt-1 self-start text-[11px] text-primary hover:underline disabled:opacity-50" disabled={busy || !saved} onClick={() => setCustomSize(true)}>
								改用自定义尺寸
							</button>
						) : customSize ? (
							<button type="button" className="mt-1 self-start text-[11px] text-primary hover:underline disabled:opacity-50" disabled={busy || !saved} onClick={() => setCustomSize(false)}>
								改用预设
							</button>
						) : null}
					</Field>
				</div>
			</Section>
			{saved && modelOptions.length === 0 ? (
				<p className="text-[12px] text-muted-foreground">
					服务器 models.json 的 imageGen.models 还没有模型列表；同步一份带列表的配置后，这里会出现下拉框。
				</p>
			) : null}
			{error ? (
				<p className="text-[12px] text-destructive" role="alert">
					{error}
				</p>
			) : status ? (
				<p className="text-[12px] text-muted-foreground">{status}</p>
			) : null}
			<div className="flex items-center gap-2">
				<button type="button" className={btnPrimary} disabled={!saved || !dirty || busy} onClick={() => void save()}>
					{operation === "save" ? <BusyLabel>保存中</BusyLabel> : "保存设置"}
				</button>
				<button type="button" className={btnGhost} disabled={busy} onClick={() => void load()}>
					{operation === "load" ? <BusyLabel>载入中</BusyLabel> : "重新载入"}
				</button>
			</div>
		</Panel>
	);
}
