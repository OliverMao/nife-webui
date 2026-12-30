import { BusyLabel } from "./Loading.jsx";
import { useEffect, useRef, useState } from "react";
import { api } from "../bridge.js";
import * as S from "../store.js";
import { Panel, Section, Field, inputClass, textareaClass, btnPrimary, btnGhost } from "./settings-ui.jsx";
import { cn } from "@vetta-org/ui/utils";

const FORMATS = ["wav", "mp3", "flac", "opus", "aac"];
const SAMPLE_TEXT = "文章本天成，妙手偶得之。[pause] 粹然无疵瑕，[pause] 岂复须人为？";
const RANDOM_VOICE = "__random__";
const AUDIO_MAX_BYTES = 20 * 1024 * 1024;
const AUDIO_NAME_RE = /\.(wav|mp3|ogg|oga|opus|m4a|aac|flac|webm)$/i;

function encodeWav(pcm, sampleRate) {
	const header = new ArrayBuffer(44);
	const view = new DataView(header);
	const ascii = (offset, text) => {
		for (let i = 0; i < text.length; i += 1) view.setUint8(offset + i, text.charCodeAt(i));
	};
	ascii(0, "RIFF");
	view.setUint32(4, 36 + pcm.length * 2, true);
	ascii(8, "WAVE");
	ascii(12, "fmt ");
	view.setUint32(16, 16, true);
	view.setUint16(20, 1, true);
	view.setUint16(22, 1, true);
	view.setUint32(24, sampleRate, true);
	view.setUint32(28, sampleRate * 2, true);
	view.setUint16(32, 2, true);
	view.setUint16(34, 16, true);
	ascii(36, "data");
	view.setUint32(40, pcm.length * 2, true);
	return new Blob([header, pcm], { type: "audio/wav" });
}

async function decodeToPcm16Wav(file, rate) {
	const Ctor = window.AudioContext || window.webkitAudioContext;
	if (!Ctor) throw new Error("此浏览器不支持 Web Audio，无法自动转写；请手动填写参考文本");
	const context = new Ctor();
	let decoded;
	try {
		decoded = await context.decodeAudioData(await file.arrayBuffer());
	} finally {
		void context.close().catch(() => {});
	}
	const Offline = window.OfflineAudioContext || window.webkitOfflineAudioContext;
	let samples;
	if (Offline) {
		const offline = new Offline(1, Math.max(1, Math.ceil(decoded.duration * rate)), rate);
		const source = offline.createBufferSource();
		source.buffer = decoded;
		source.connect(offline.destination);
		source.start();
		samples = (await offline.startRendering()).getChannelData(0);
	} else {
		if (decoded.sampleRate !== rate) throw new Error("无法重采样音频，请提供 16 kHz WAV");
		samples = decoded.getChannelData(0);
	}
	const pcm = new Int16Array(samples.length);
	for (let i = 0; i < samples.length; i += 1) {
		const value = Math.max(-1, Math.min(1, samples[i]));
		pcm[i] = value < 0 ? Math.round(value * 0x8000) : Math.round(value * 0x7fff);
	}
	return encodeWav(pcm, rate);
}

export default function TtsSettings() {
	const [saved, setSaved] = useState(null);
	const [form, setForm] = useState({
		voice: "", model: "", format: "wav", speed: 1, maxNewTokens: 2048, stream: false,
		referenceMode: "auto", referenceAudio: "", referenceText: "",
	});
	const [models, setModels] = useState([]);
	const [operation, setOperation] = useState(null);
	const busy = operation !== null;
	const [playing, setPlaying] = useState(false);
	const [error, setError] = useState("");
	const [status, setStatus] = useState("");
	const [previewText, setPreviewText] = useState(SAMPLE_TEXT);
	const [previewUrl, setPreviewUrl] = useState("");
	const [previewError, setPreviewError] = useState("");
	const [voices, setVoices] = useState({ active: "", random: false, defaultId: "", resolvedId: "", voices: [] });
	const [voicesBusy, setVoicesBusy] = useState(false);
	const [activeVoice, setActiveVoice] = useState("");
	const [voiceBusy, setVoiceBusy] = useState(false);
	const [voiceSaving, setVoiceSaving] = useState(false);
	const [voiceForm, setVoiceForm] = useState(null);
	const controller = useRef(null);
	const voiceFileInput = useRef(null);
	const editAudioInput = useRef(null);
	const previewObjectUrl = useRef("");
	const busyRef = useRef(false);
	const playingRef = useRef(false);
	const voiceBusyRef = useRef(false);
	const voiceSavingRef = useRef(false);

	const dirty = saved !== null && (
		form.voice.trim() !== (saved.voice ?? "")
		|| form.model.trim() !== (saved.model ?? "")
		|| form.format !== (saved.format ?? "wav")
		|| Number(form.speed) !== Number(saved.speed ?? 1)
		|| Number(form.maxNewTokens) !== Number(saved.maxNewTokens ?? 2048)
		|| form.stream !== (saved.stream ?? false)
		|| form.referenceMode !== (saved.referenceMode ?? "auto")
		|| form.referenceAudio.trim() !== (saved.referenceAudio ?? "")
		|| form.referenceText !== (saved.referenceText ?? "")
	);

	useEffect(() => {
		busyRef.current = busy;
		playingRef.current = playing;
		voiceBusyRef.current = voiceBusy;
		voiceSavingRef.current = voiceSaving;
	}, [busy, playing, voiceBusy, voiceSaving]);

	useEffect(() => {
		S.leaveGuards.tts = () => {
			if (busyRef.current || playingRef.current || voiceBusyRef.current || voiceSavingRef.current) return false;
			return !dirty || window.confirm("放弃尚未保存的文字转语音设置？");
		};
		return () => {
			S.leaveGuards.tts = null;
		};
	}, [dirty]);

	const modelOptions = (() => {
		const list = [...models];
		const current = form.model.trim();
		if (current && !list.includes(current)) list.unshift(current);
		return list;
	})();
	const resolvedVoiceName = voices.voices.find((v) => v.id === voices.resolvedId)?.name ?? "";
	const currentVoiceLabel = voices.random ? "随机音色（不指定）" : resolvedVoiceName || "无";
	const isVoiceSelected = (voice) => {
		if (voices.random) return false;
		return activeVoice === voice.id || (activeVoice === "" && voice.isDefault === true);
	};

	const clearFeedback = () => {
		setError("");
		setStatus("");
	};

	const resetForm = (data) => {
		setForm({
			voice: data.voice ?? "",
			model: data.model ?? "",
			format: data.format ?? "wav",
			speed: data.speed ?? 1,
			maxNewTokens: data.maxNewTokens ?? 2048,
			stream: data.stream ?? false,
			referenceMode: data.referenceMode ?? "auto",
			referenceAudio: data.referenceAudio ?? "",
			referenceText: data.referenceText ?? "",
		});
		clearFeedback();
	};

	const applyVoices = (data) => {
		const next = {
			active: typeof data?.active === "string" ? data.active : "",
			random: data?.random === true,
			defaultId: typeof data?.defaultId === "string" ? data.defaultId : "",
			resolvedId: typeof data?.resolvedId === "string" ? data.resolvedId : "",
			voices: Array.isArray(data?.voices) ? data.voices : [],
		};
		setVoices(next);
		setActiveVoice(next.random ? RANDOM_VOICE : next.active);
	};

	const load = async () => {
		setOperation("load");
		clearFeedback();
		try {
			const response = await fetch(api("tts/config"), { signal: controller.current?.signal });
			if (!response.ok) {
				setError(response.status === 400 ? await response.text() : "无法读取文字转语音配置，请检查连接和 models.json 权限。");
				return;
			}
			const data = await response.json();
			setSaved(data);
			resetForm(data);
		} catch {
			if (!controller.current?.signal.aborted) setError("无法连接 Nife，请稍后重试。");
		} finally {
			setOperation(null);
		}
	};

	const loadVoices = async () => {
		setVoicesBusy(true);
		try {
			const response = await fetch(api("tts/voices"), { signal: controller.current?.signal });
			if (response.ok) applyVoices(await response.json());
		} catch {
			// supplementary
		} finally {
			setVoicesBusy(false);
		}
	};

	const loadModels = async () => {
		try {
			const response = await fetch(api("tts/models"), { signal: controller.current?.signal });
			if (response.ok) {
				const data = await response.json();
				setModels(Array.isArray(data.models) ? data.models.filter((m) => typeof m === "string") : []);
			}
		} catch {
			// supplementary
		}
	};

	const selectVoice = async (value) => {
		setActiveVoice(value);
		setVoicesBusy(true);
		try {
			const response = await fetch(api("tts/voices/select"), {
				method: "POST",
				headers: { "content-type": "application/json" },
				body: JSON.stringify(value === RANDOM_VOICE ? { random: true } : { active: value }),
				signal: controller.current?.signal,
			});
			if (response.ok) applyVoices(await response.json());
		} catch {
			if (!controller.current?.signal.aborted) setError("无法保存音色选择。");
		} finally {
			setVoicesBusy(false);
		}
	};

	const chooseVoice = (value) => {
		if (voicesBusy) return;
		void selectVoice(value);
	};

	const prepareVoice = async (file) => {
		const looksAudio = (file.type || "").startsWith("audio/") || AUDIO_NAME_RE.test(file.name || "");
		if (!looksAudio) {
			setError("请选择音频文件（wav / mp3 / ogg / m4a / flac …）");
			return;
		}
		if (file.size > AUDIO_MAX_BYTES) {
			setError("音频过大（上限 20 MB）");
			return;
		}
		setVoiceBusy(true);
		setVoiceForm(null);
		setError("");
		try {
			const wav = await decodeToPcm16Wav(file, 16000);
			const response = await fetch(api("voice/transcribe"), {
				method: "POST",
				headers: { "content-type": "audio/wav" },
				body: wav,
				signal: controller.current?.signal,
			});
			let refText = "";
			if (response.ok) {
				const data = await response.json().catch(() => null);
				refText = typeof data?.text === "string" ? data.text.trim() : "";
			} else {
				setError(`自动转写失败（${response.status}），参考文本可手动填写。`);
			}
			setVoiceForm({ mode: "add", id: "", name: (file.name || "voice").replace(/\.[^.]+$/, ""), refText, file, isDefault: false });
		} catch (err) {
			if (!controller.current?.signal.aborted) setError(err instanceof Error ? err.message : "参考音频处理失败");
		} finally {
			setVoiceBusy(false);
		}
	};

	const onVoiceFileChange = (event) => {
		const file = event.target.files?.[0];
		event.target.value = "";
		if (file) void prepareVoice(file);
	};

	const onEditAudioChange = (event) => {
		const file = event.target.files?.[0];
		event.target.value = "";
		if (!file || !voiceForm) return;
		const looksAudio = (file.type || "").startsWith("audio/") || AUDIO_NAME_RE.test(file.name || "");
		if (!looksAudio) {
			setError("请选择音频文件（wav / mp3 / ogg / m4a / flac …）");
			return;
		}
		if (file.size > AUDIO_MAX_BYTES) {
			setError("音频过大（上限 20 MB）");
			return;
		}
		setError("");
		setVoiceForm((f) => (f ? { ...f, file } : f));
	};

	const startEditVoice = (voice) => {
		if (voicesBusy || voiceBusy || voiceSaving || !voice?.id) return;
		if (voice.isDefault) return;
		clearFeedback();
		setVoiceForm({ mode: "edit", id: voice.id, name: voice.name, refText: voice.refText ?? "", file: null, isDefault: voice.isDefault === true });
	};

	const confirmVoice = async () => {
		const state = voiceForm;
		if (!state || voiceSaving) return;
		const name = state.name.trim();
		if (!name) {
			setError("请填写音色名称");
			return;
		}
		if (state.mode === "add" && !state.file) {
			setError("请选择音频文件");
			return;
		}
		setVoiceSaving(true);
		setError("");
		try {
			let response;
			if (state.mode === "add" || state.file) {
				const headers = {
					"content-type": "application/octet-stream",
					"x-file-name": encodeURIComponent(state.file.name || "voice.wav"),
					"x-voice-name": encodeURIComponent(name),
					"x-ref-text": encodeURIComponent(state.refText.trim()),
				};
				if (state.mode === "edit") headers["x-voice-id"] = encodeURIComponent(state.id);
				if (state.isDefault) headers["x-voice-default"] = "1";
				response = await fetch(api("tts/voices"), { method: "POST", headers, body: state.file, signal: controller.current?.signal });
			} else {
				const existing = voices.voices.find((voice) => voice.id === state.id);
				response = await fetch(api("tts/voices"), {
					method: "POST",
					headers: { "content-type": "application/json" },
					body: JSON.stringify({
						id: state.id,
						name,
						refAudio: existing?.refAudio ?? "",
						refText: state.refText.trim(),
						isDefault: state.isDefault,
					}),
					signal: controller.current?.signal,
				});
			}
			if (!response.ok) {
				setError((await response.text()).slice(0, 240) || `保存音色失败（${response.status}）`);
				return;
			}
			applyVoices(await response.json());
			setVoiceForm(null);
			setStatus(state.mode === "add" ? `已添加音色「${name}」。` : `已更新音色「${name}」。`);
		} catch (err) {
			if (!controller.current?.signal.aborted) setError(err instanceof Error ? err.message : "保存音色失败");
		} finally {
			setVoiceSaving(false);
		}
	};

	const removeVoice = async (voice) => {
		if (voicesBusy || !voice?.id) return;
		if (!window.confirm(`删除音色「${voice.name}」？`)) return;
		setVoicesBusy(true);
		setError("");
		try {
			const response = await fetch(api(`tts/voices?id=${encodeURIComponent(voice.id)}`), { method: "DELETE", signal: controller.current?.signal });
			if (response.ok) {
				applyVoices(await response.json());
				if (voiceForm?.id === voice.id) setVoiceForm(null);
				setStatus(`已删除音色「${voice.name}」。`);
			} else {
				setError((await response.text()).slice(0, 160) || "删除音色失败");
			}
		} catch {
			if (!controller.current?.signal.aborted) setError("删除音色失败");
		} finally {
			setVoicesBusy(false);
		}
	};

	const save = async () => {
		if (!saved || !dirty || busy) return;
		const maxNewTokens = Number(form.maxNewTokens);
		if (!Number.isInteger(maxNewTokens) || maxNewTokens < 0 || maxNewTokens > 32768) {
			setError("最长生成 max_new_tokens 必须是 0–32768 的整数");
			return;
		}
		setOperation("save");
		clearFeedback();
		try {
			const response = await fetch(api("tts/config"), {
				method: "POST",
				headers: { "content-type": "application/json" },
				body: JSON.stringify({
					voice: form.voice.trim(),
					model: form.model.trim(),
					format: form.format,
					speed: Number(form.speed),
					maxNewTokens,
					stream: form.stream,
					referenceMode: form.referenceMode,
					referenceAudio: form.referenceAudio.trim(),
					referenceText: form.referenceText,
				}),
			});
			if (!response.ok) {
				setError(response.status === 400 ? await response.text() : "无法保存文字转语音配置，请检查连接和 models.json 权限。");
				return;
			}
			const data = await response.json();
			setSaved(data);
			resetForm(data);
			setStatus("已保存，试听与朗读将使用新配置。");
		} catch {
			if (!controller.current?.signal.aborted) setError("无法连接 Nife，请稍后重试。");
		} finally {
			setOperation(null);
		}
	};

	const clearPreview = () => {
		if (previewObjectUrl.current) URL.revokeObjectURL(previewObjectUrl.current);
		previewObjectUrl.current = "";
		setPreviewUrl("");
		setPreviewError("");
	};

	const preview = async () => {
		const value = previewText.trim();
		if (!value || playing) return;
		setPlaying(true);
		setPreviewError("");
		try {
			const response = await fetch(api("tts"), {
				method: "POST",
				headers: { "content-type": "application/json" },
				body: JSON.stringify({ text: value }),
				signal: controller.current?.signal,
			});
			if (!response.ok) {
				setPreviewError((await response.text()).slice(0, 240) || `合成失败（${response.status}）`);
				return;
			}
			const blob = await response.blob();
			if (previewObjectUrl.current) URL.revokeObjectURL(previewObjectUrl.current);
			previewObjectUrl.current = URL.createObjectURL(blob);
			setPreviewUrl(previewObjectUrl.current);
		} catch (err) {
			if (!controller.current?.signal.aborted) setPreviewError(err instanceof Error ? err.message : "无法连接 Nife。");
		} finally {
			setPlaying(false);
		}
	};

	useEffect(() => {
		controller.current = new AbortController();
		void load();
		void loadVoices();
		void loadModels();
		return () => {
			controller.current?.abort();
			if (previewObjectUrl.current) URL.revokeObjectURL(previewObjectUrl.current);
		};
	}, []);

	const set = (key) => (event) => setForm((f) => ({ ...f, [key]: event.target.value }));

	return (
		<Panel title="文字转语音" description="配置合成语音、选择音色并直接试听播放。接口地址与 API Key 在 models.json 的 tts 节配置，经「同步」页拉取（与图像生成一致）。">
			<Section title="合成设置" label="合成设置">
				<div className="grid grid-cols-1 gap-3 p-3.5 sm:grid-cols-2">
					<Field label="模型 model">
						<select className={inputClass} value={form.model} disabled={busy || !saved} onChange={set("model")}>
							{modelOptions.map((m) => (
								<option key={m} value={m}>
									{m}
								</option>
							))}
						</select>
					</Field>
					<Field label="输出格式 format">
						<select className={inputClass} value={form.format} disabled={busy || !saved} onChange={set("format")}>
							{FORMATS.map((item) => (
								<option key={item} value={item}>
									{item}
								</option>
							))}
						</select>
					</Field>
					<Field label="语速 speed（0.25–4）">
						<input className={inputClass} value={form.speed} type="number" min="0.25" max="4" step="0.05" disabled={busy || !saved} onChange={set("speed")} />
					</Field>
					<Field label="最长生成 max_new_tokens（0=服务端默认）">
						<input className={inputClass} value={form.maxNewTokens} type="number" min="0" max="32768" step="1" disabled={busy || !saved} onChange={set("maxNewTokens")} />
					</Field>
					<label className="flex items-center gap-2 text-[12px] text-foreground sm:col-span-2">
						<input type="checkbox" checked={form.stream} disabled={busy || !saved} onChange={(e) => setForm((f) => ({ ...f, stream: e.target.checked }))} />
						<span>流式</span>
					</label>
				</div>
			</Section>

			<Section title="音色" label="音色">
				<div className="flex flex-col gap-1 p-2">
					{voicesBusy && <span className="px-2.5 text-xs text-muted-foreground"><BusyLabel>正在更新音色</BusyLabel></span>}
					<button
						type="button"
						className={cn(
							"flex w-full items-center gap-2 rounded-lg border px-2.5 py-1.5 text-left text-[12.5px] transition-colors",
							voices.random ? "border-primary bg-accent" : "border-transparent hover:bg-accent/60",
						)}
						disabled={voicesBusy}
						onClick={() => chooseVoice(RANDOM_VOICE)}
					>
						<span className={cn("flex h-3 w-3 shrink-0 items-center justify-center rounded-full border", voices.random ? "border-primary" : "border-muted-foreground/60")}>
							{voices.random ? <span className="h-1.5 w-1.5 rounded-full bg-primary" /> : null}
						</span>
						<span className="min-w-0 flex-1 truncate">随机音色（不指定，由服务端随机选择）</span>
					</button>
					{voices.voices.map((item) => (
						<div
							key={item.id}
							className={cn(
								"flex items-center gap-2 rounded-lg border px-2.5 py-1.5 text-[12.5px] transition-colors",
								isVoiceSelected(item) ? "border-primary bg-accent" : "border-transparent hover:bg-accent/60",
							)}
							onClick={() => chooseVoice(item.id)}
						>
							<span className={cn("flex h-3 w-3 shrink-0 items-center justify-center rounded-full border", isVoiceSelected(item) ? "border-primary" : "border-muted-foreground/60")}>
								{isVoiceSelected(item) ? <span className="h-1.5 w-1.5 rounded-full bg-primary" /> : null}
							</span>
							<span className="min-w-0 flex-1 truncate">
								{item.name}
								{item.isDefault ? "（默认）" : ""}
							</span>
							{!item.isDefault ? (
								<>
									<button
										type="button"
										className="rounded-md px-1.5 py-0.5 text-[11px] text-muted-foreground hover:bg-accent hover:text-foreground disabled:opacity-40"
										disabled={voicesBusy || voiceBusy || voiceSaving || Boolean(voiceForm)}
										onClick={(e) => {
											e.stopPropagation();
											startEditVoice(item);
										}}
									>
										编辑
									</button>
									<button
										type="button"
										className="rounded-md px-1.5 py-0.5 text-[11px] text-muted-foreground hover:bg-accent hover:text-foreground disabled:opacity-40"
										disabled={voicesBusy || voiceBusy || voiceSaving || Boolean(voiceForm)}
										onClick={(e) => {
											e.stopPropagation();
											void removeVoice(item);
										}}
									>
										删除
									</button>
								</>
							) : null}
						</div>
					))}
				</div>
				{voices.voices.length === 0 ? (
					<p className="px-3.5 pb-2 text-[11.5px] text-muted-foreground">音色库为空：可以保持随机音色（不指定），或先添加音色再选择。</p>
				) : null}
				<div className="flex items-center gap-2 px-3.5 pb-3">
					<button
						type="button"
						className={btnGhost}
						disabled={voicesBusy || voiceBusy || voiceSaving || Boolean(voiceForm)}
						onClick={() => voiceFileInput.current?.click()}
					>
						{voiceBusy ? <BusyLabel>转写中</BusyLabel> : "添加音色…"}
					</button>
				</div>
				<input ref={voiceFileInput} type="file" accept="audio/*,.wav,.mp3,.ogg,.m4a,.aac,.flac,.webm" hidden onChange={onVoiceFileChange} />
				{voiceForm ? (
					<div className="mx-3.5 mb-3 flex flex-col gap-2 rounded-lg border border-border/60 p-2.5">
						<div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
							<Field label="音色名称">
								<input
									className={inputClass}
									value={voiceForm.name}
									spellCheck={false}
									autoComplete="off"
									disabled={voiceSaving}
									placeholder="如：旁白 / 客服女声"
									onChange={(e) => setVoiceForm((f) => (f ? { ...f, name: e.target.value } : f))}
								/>
							</Field>
							<Field label="参考文本（参考音频说了什么，留空则不发送）" className="sm:col-span-2">
								<textarea
									className={textareaClass}
									value={voiceForm.refText}
									rows={2}
									disabled={voiceSaving}
									placeholder="Omni 模型已自动转写，可修改"
									onChange={(e) => setVoiceForm((f) => (f ? { ...f, refText: e.target.value } : f))}
								/>
							</Field>
						</div>
						{voiceForm.file ? <p className="text-[11.5px] text-muted-foreground">音频：{voiceForm.file.name}</p> : null}
						<div className="flex items-center gap-2">
							{voiceForm.mode === "add" ? (
								<button type="button" className={btnGhost} disabled={voiceSaving || voiceBusy} onClick={() => voiceFileInput.current?.click()}>
									重新选择音频…
								</button>
							) : (
								<button type="button" className={btnGhost} disabled={voiceSaving} onClick={() => editAudioInput.current?.click()}>
									替换音频…
								</button>
							)}
							<button type="button" className={btnPrimary} disabled={voiceSaving} onClick={() => void confirmVoice()}>
								{voiceSaving ? <BusyLabel>保存中</BusyLabel> : voiceForm.mode === "add" ? "确认添加" : "确认修改"}
							</button>
							<button type="button" className={btnGhost} disabled={voiceSaving} onClick={() => setVoiceForm(null)}>
								取消
							</button>
						</div>
					</div>
				) : null}
				<input ref={editAudioInput} type="file" accept="audio/*,.wav,.mp3,.ogg,.m4a,.aac,.flac,.webm" hidden onChange={onEditAudioChange} />
				<p className="px-3.5 pb-2 text-[11.5px] text-muted-foreground">
					当前使用：{currentVoiceLabel}
					{form.referenceAudio.trim() ? "（配置里有自定义参考音频，将以它为准——可在 models.json 的 tts 节清空）" : ""}
				</p>
				{saved ? (
					<p className="px-3.5 pb-2 text-[11.5px] text-muted-foreground">
						接口：<code className="rounded bg-secondary px-1 py-px">{saved.effective?.url || "未配置"}</code>
						{saved.hasKey ? " · 密钥已配置" : " · 密钥未配置"}
					</p>
				) : null}
				<div className="flex items-center gap-2 px-3.5 pb-3">
					<button type="button" className={btnPrimary} disabled={!saved || !dirty || busy} onClick={() => void save()}>
						{operation === "save" ? <BusyLabel>保存中</BusyLabel> : "保存设置"}
					</button>
					<button type="button" className={btnGhost} disabled={busy} onClick={() => void load()}>
						{operation === "load" ? <BusyLabel>载入中</BusyLabel> : "重新载入"}
					</button>
				</div>
				{error ? (
					<p className="px-3.5 pb-3 text-[11.5px] text-destructive" role="alert">
						{error}
					</p>
				) : status ? (
					<p className="px-3.5 pb-3 text-[11.5px] text-muted-foreground">{status}</p>
				) : null}
			</Section>

			<Section title="试听播放" label="试听播放">
				<div className="flex flex-col gap-2 p-3.5">
					<Field label="要合成的文本">
						<textarea className={textareaClass} value={previewText} rows={3} disabled={playing} placeholder="输入文本，点「生成并播放」" onChange={(e) => setPreviewText(e.target.value)} />
					</Field>
					<p className="text-[11px] leading-relaxed text-muted-foreground">
						多说话人：在文本里用 <code className="rounded bg-secondary px-1 py-px">&lt;|speaker:0|&gt;</code> … <code className="rounded bg-secondary px-1 py-px">&lt;|speaker:15|&gt;</code> 标记角色，例如{" "}
						<code className="rounded bg-secondary px-1 py-px">&lt;|speaker:0|&gt;你好。&lt;|speaker:1|&gt;早安。</code>
					</p>
					<div className="flex items-center gap-2">
						<button type="button" className={btnPrimary} disabled={playing || !previewText.trim()} onClick={() => void preview()}>
							{playing ? <BusyLabel>合成中</BusyLabel> : "生成并播放"}
						</button>
						{previewUrl ? (
							<button type="button" className={btnGhost} onClick={clearPreview}>
								清除
							</button>
						) : null}
					</div>
					{previewError ? (
						<p className="text-[11.5px] text-destructive" role="alert">
							{previewError}
						</p>
					) : null}
					{previewUrl ? (
						<audio
							key={previewUrl}
							src={previewUrl}
							controls
							className="w-full"
							ref={(el) => {
								if (el && el.dataset.autoplayed !== previewUrl) {
									el.dataset.autoplayed = previewUrl;
									void el.play().catch(() => {});
								}
							}}
						/>
					) : null}
					<p className="text-[11px] leading-relaxed text-muted-foreground">
						试听使用已保存的配置与所选音色（或随机音色）；改了设置或音色请先保存。配置了上游 S3 时，参考音频与音色以公网 URL 传给合成服务（与 modelUrls 开关无关）。
					</p>
				</div>
			</Section>
		</Panel>
	);
}
