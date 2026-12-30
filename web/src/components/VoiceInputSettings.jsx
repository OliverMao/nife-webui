import { BusyLabel } from "./Loading.jsx";
import { useEffect, useRef, useState } from "react";
import { api } from "../bridge.js";
import { Section, Field, inputClass, btnPrimary, btnGhost } from "./settings-ui.jsx";

export default function VoiceInputSettings() {
	const [form, setForm] = useState({ url: "", apiKey: "", model: "", language: "auto" });
	const [status, setStatus] = useState({ configured: false, hasKey: false, effective: null, error: "" });
	const [operation, setOperation] = useState(null);
	const busy = operation !== null;
	const [message, setMessage] = useState("");
	const [error, setError] = useState("");
	const controller = useRef(null);

	const apply = (data) => {
		setForm({
			url: typeof data?.url === "string" ? data.url : "",
			apiKey: "",
			model: typeof data?.model === "string" ? data.model : "",
			language: typeof data?.language === "string" && data.language ? data.language : "auto",
		});
		setStatus({
			configured: data?.configured === true,
			hasKey: data?.hasKey === true,
			effective: data?.effective && typeof data.effective === "object" ? data.effective : null,
			error: typeof data?.error === "string" ? data.error : "",
		});
	};

	const load = async () => {
		setOperation("load");
		setError("");
		try {
			const response = await fetch(api("voice/config"), { signal: controller.current?.signal });
			if (!response.ok) throw new Error((await response.text()).slice(0, 200) || "无法读取语音输入配置");
			apply(await response.json());
		} catch (caught) {
			if (!controller.current?.signal.aborted) setError(caught instanceof Error ? caught.message : "无法读取语音输入配置");
		} finally {
			setOperation(null);
		}
	};

	const save = async () => {
		if (busy) return;
		const url = form.url.trim();
		const model = form.model.trim();
		if (!url) {
			setError("请填写接口地址（url）");
			return;
		}
		if (!model) {
			setError("请填写模型 id");
			return;
		}
		setOperation("save");
		setError("");
		setMessage("");
		try {
			const body = { url, model, language: form.language.trim() || "auto" };
			if (form.apiKey.trim()) body.apiKey = form.apiKey.trim();
			const response = await fetch(api("voice/config"), {
				method: "POST",
				headers: { "content-type": "application/json" },
				body: JSON.stringify(body),
			});
			if (!response.ok) throw new Error((await response.text()).slice(0, 240) || "无法保存语音输入配置");
			apply(await response.json());
			setMessage("已保存，语音输入将使用该接口。");
		} catch (caught) {
			if (!controller.current?.signal.aborted) setError(caught instanceof Error ? caught.message : "无法保存语音输入配置");
		} finally {
			setOperation(null);
		}
	};

	const test = async () => {
		if (busy) return;
		setOperation("test");
		setError("");
		setMessage("");
		try {
			const response = await fetch(api("voice/test"), { method: "POST", headers: { "content-type": "application/json" }, body: "{}" });
			const data = await response.json().catch(() => null);
			if (!response.ok || !data?.ok) throw new Error(data?.message || `测试失败（${response.status}）`);
			setMessage(data.message || "连接成功");
		} catch (caught) {
			if (!controller.current?.signal.aborted) setError(caught instanceof Error ? caught.message : "测试失败");
		} finally {
			setOperation(null);
		}
	};

	useEffect(() => {
		controller.current = new AbortController();
		void load();
		return () => controller.current?.abort();
	}, []);

	const set = (key) => (event) => setForm((f) => ({ ...f, [key]: event.target.value }));

	return (
		<Section title="语音输入模型（Omni）" label="语音输入模型">
			<p className="px-3.5 pt-3 text-[11.5px] leading-relaxed text-muted-foreground">
				麦克风录音直接交给配置的 Omni 接口识别。配置在 models.json 的 voiceInput 节：接口地址 + 密钥 + 模型 id，独立于模型目录，改目录模型不会互相影响。模型需要支持 OpenAI 兼容的音频输入。
			</p>
			<div className="grid grid-cols-1 gap-3 p-3.5 sm:grid-cols-2">
				<Field label="接口地址 url" className="sm:col-span-2">
					<input className={inputClass} value={form.url} spellCheck={false} autoComplete="off" disabled={busy} placeholder="http://asr-host:8000/v1" onChange={set("url")} />
				</Field>
				<Field label="API 密钥">
					<input className={inputClass} value={form.apiKey} type="password" autoComplete="new-password" disabled={busy} placeholder={status.hasKey ? "已保存——留空则保留" : "无需则留空"} onChange={set("apiKey")} />
				</Field>
				<Field label="语言 language">
					<input className={inputClass} value={form.language} spellCheck={false} autoComplete="off" disabled={busy} placeholder="auto / zh / en" onChange={set("language")} />
				</Field>
				<Field label="模型" className="sm:col-span-2">
					<input className={inputClass} value={form.model} spellCheck={false} autoComplete="off" disabled={busy} placeholder="服务端提供的模型 id，如 Qwen/Qwen3-Omni" onChange={set("model")} />
				</Field>
			</div>
			{status.configured && status.effective ? (
				<p className="px-3.5 text-[11.5px] text-muted-foreground">
					当前使用：<code className="rounded bg-secondary px-1 py-px text-[11px]">{status.effective.model}</code> ·{" "}
					<code className="rounded bg-secondary px-1 py-px text-[11px]">{status.effective.endpoint}</code>
				</p>
			) : status.error ? (
				<p className="px-3.5 text-[11.5px] text-destructive" role="alert">
					{status.error}
				</p>
			) : null}
			<div className="flex items-center gap-2 px-3.5 pb-3">
				{operation === "load" && <BusyLabel>载入中</BusyLabel>}
				<button type="button" className={btnPrimary} disabled={busy} onClick={() => void save()}>
					{operation === "save" ? <BusyLabel>保存中</BusyLabel> : "保存"}
				</button>
				<button type="button" className={btnGhost} disabled={busy} onClick={() => void test()}>
					{operation === "test" ? <BusyLabel>测试中</BusyLabel> : "测试模型"}
				</button>
			</div>
			{error ? (
				<p className="px-3.5 pb-3 text-[11.5px] text-destructive" role="alert">
					{error}
				</p>
			) : message ? (
				<p className="px-3.5 pb-3 text-[11.5px] text-muted-foreground">{message}</p>
			) : null}
		</Section>
	);
}
