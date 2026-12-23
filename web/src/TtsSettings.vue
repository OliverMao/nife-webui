<script setup>
import { computed, nextTick, onBeforeUnmount, onMounted, reactive, ref } from "vue";
import { api } from "./bridge.js";

// Text-to-speech settings, the voice library picker, and a play preview — the voice counterpart of
// ImageSettings. The endpoint / API key live in the tts section of models.json and arrive through
// the 同步 page (like imageGen); this form edits the synthesis settings and the cloning reference.
// Voices are a curated library (its own `ttsVoices` section): pick one, or leave it on the default.
// An explicit referenceAudio in the form overrides the picked voice; otherwise the active/default
// voice supplies the reference and synthesis composes the rest automatically.
const FORMATS = ["wav", "mp3", "flac", "opus", "aac"];
const REFERENCE_MODES = [
	{ v: "auto", l: "auto（自动）" },
	{ v: "url", l: "url（服务端直接下载）" },
	{ v: "voice", l: "voice（vLLM-Omni 上传）" },
	{ v: "inline", l: "inline（base64 内联）" },
	{ v: "input-id", l: "input-id（传统）" },
];
const SAMPLE_TEXT = "文章本天成，妙手偶得之。[pause] 粹然无疵瑕，[pause] 岂复须人为？";
const RANDOM_VOICE = "__random__";

const saved = ref(null); // the public tts config the server reports
const form = reactive({
	voice: "",
	model: "",
	format: "wav",
	speed: 1,
	maxNewTokens: 2048,
	stream: false,
	referenceMode: "auto",
	referenceAudio: "",
	referenceText: "",
});
const models = ref([]); // model ids the endpoint serves, for the model dropdown
const busy = ref(false); // config load/save in flight
const playing = ref(false); // preview synthesis in flight
const error = ref("");
const status = ref("");
const previewText = ref(SAMPLE_TEXT);
const previewUrl = ref("");
const previewError = ref("");
const previewAudioEl = ref(null);
const controller = new AbortController();
let previewObjectUrl = "";

// The voice library: which voice is active ("" = follow default) and the resolved one in use.
// The dropdown also carries a random sentinel: no voice/reference is sent, so the server picks one.
const voices = reactive({ active: "", random: false, defaultId: "", resolvedId: "", voices: [] });
const voicesBusy = ref(false);
const activeVoice = ref("");

const dirty = computed(() => saved.value !== null && (
	form.voice.trim() !== (saved.value.voice ?? "")
	|| form.model.trim() !== (saved.value.model ?? "")
	|| form.format !== (saved.value.format ?? "wav")
	|| Number(form.speed) !== Number(saved.value.speed ?? 1)
	|| Number(form.maxNewTokens) !== Number(saved.value.maxNewTokens ?? 2048)
	|| form.stream !== (saved.value.stream ?? false)
	|| form.referenceMode !== (saved.value.referenceMode ?? "auto")
	|| form.referenceAudio.trim() !== (saved.value.referenceAudio ?? "")
	|| form.referenceText !== (saved.value.referenceText ?? "")
));
const modelOptions = computed(() => {
	const list = [...models.value];
	const current = form.model.trim();
	if (current && !list.includes(current)) list.unshift(current);
	return list;
});
const defaultVoiceName = computed(() => voices.voices.find((voice) => voice.id === voices.defaultId)?.name ?? "");
const resolvedVoiceName = computed(() => voices.voices.find((voice) => voice.id === voices.resolvedId)?.name ?? "");
const currentVoiceLabel = computed(() => (voices.random ? "随机音色（不指定）" : resolvedVoiceName.value || "无"));

function allowLeave() {
	if (busy.value || playing.value || referenceBusy.value) return false;
	return !dirty.value || window.confirm("放弃尚未保存的文字转语音设置？");
}
defineExpose({ allowLeave });

function clearFeedback() {
	error.value = "";
	status.value = "";
}

function reset() {
	form.voice = saved.value.voice ?? "";
	form.model = saved.value.model ?? "";
	form.format = saved.value.format ?? "wav";
	form.speed = saved.value.speed ?? 1;
	form.maxNewTokens = saved.value.maxNewTokens ?? 2048;
	form.stream = saved.value.stream ?? false;
	form.referenceMode = saved.value.referenceMode ?? "auto";
	form.referenceAudio = saved.value.referenceAudio ?? "";
	form.referenceText = saved.value.referenceText ?? "";
	clearFeedback();
}

function applyVoices(data) {
	voices.active = typeof data?.active === "string" ? data.active : "";
	voices.random = data?.random === true;
	voices.defaultId = typeof data?.defaultId === "string" ? data.defaultId : "";
	voices.resolvedId = typeof data?.resolvedId === "string" ? data.resolvedId : "";
	voices.voices = Array.isArray(data?.voices) ? data.voices : [];
	activeVoice.value = voices.random ? RANDOM_VOICE : voices.active;
}

async function load() {
	busy.value = true;
	clearFeedback();
	try {
		const response = await fetch(api("tts/config"), { signal: controller.signal });
		if (!response.ok) {
			error.value =
				response.status === 400
					? await response.text()
					: "无法读取文字转语音配置，请检查连接和 models.json 权限。";
			return;
		}
		saved.value = await response.json();
		reset();
	} catch {
		if (!controller.signal.aborted) error.value = "无法连接 Nife，请稍后重试。";
	} finally {
		busy.value = false;
	}
}

async function loadVoices() {
	voicesBusy.value = true;
	try {
		const response = await fetch(api("tts/voices"), { signal: controller.signal });
		if (response.ok) applyVoices(await response.json());
	} catch {
		// the picker is supplementary: a failed load must not break the settings page
	} finally {
		voicesBusy.value = false;
	}
}

async function loadModels() {
	try {
		const response = await fetch(api("tts/models"), { signal: controller.signal });
		if (response.ok) {
			const data = await response.json();
			models.value = Array.isArray(data.models) ? data.models.filter((m) => typeof m === "string") : [];
		}
	} catch {
		// the model list is supplementary: a failed load leaves the dropdown on the saved model
	}
}

async function selectVoice() {
	voicesBusy.value = true;
	try {
		const response = await fetch(api("tts/voices/select"), {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify(activeVoice.value === RANDOM_VOICE ? { random: true } : { active: activeVoice.value }),
			signal: controller.signal,
		});
		if (response.ok) applyVoices(await response.json());
	} catch {
		if (!controller.signal.aborted) error.value = "无法保存音色选择。";
	} finally {
		voicesBusy.value = false;
	}
}

// Voice library management: add (pick an audio file, transcribe it through the Omni voice-input
// model, confirm name + reference text, then one multipart add — the bridge stores the audio and,
// with an upstream configured, hands synthesis its public URL) and remove.
const voiceFileInput = ref(null);
const voiceBusy = ref(false);
const voiceSaving = ref(false);
const voiceAdd = ref(null); // { name, refText } confirm form, null when not adding
const voicePendingFile = ref(null);

function pickVoiceFile() {
	if (voicesBusy.value || voiceBusy.value || voiceSaving.value) return;
	voiceFileInput.value?.click();
}

function onVoiceFileChange(event) {
	const file = event.target.files?.[0];
	event.target.value = "";
	if (file) void prepareVoice(file);
}

async function prepareVoice(file) {
	const looksAudio = (file.type || "").startsWith("audio/") || AUDIO_NAME_RE.test(file.name || "");
	if (!looksAudio) {
		error.value = "请选择音频文件（wav / mp3 / ogg / m4a / flac …）";
		return;
	}
	if (file.size > REFERENCE_MAX_BYTES) {
		error.value = "音频过大（上限 20 MB）";
		return;
	}
	voiceBusy.value = true;
	voiceAdd.value = null;
	voicePendingFile.value = null;
	error.value = "";
	try {
		// transcribe first so the confirm form opens with the reference text already filled
		const wav = await decodeToPcm16Wav(file, 16000);
		const response = await fetch(api("voice/transcribe"), {
			method: "POST",
			headers: { "content-type": "audio/wav" },
			body: wav,
			signal: controller.signal,
		});
		let refText = "";
		if (response.ok) {
			const data = await response.json().catch(() => null);
			refText = typeof data?.text === "string" ? data.text.trim() : "";
		} else {
			error.value = `自动转写失败（${response.status}），参考文本可手动填写。`;
		}
		voicePendingFile.value = file;
		voiceAdd.value = {
			name: (file.name || "voice").replace(/\.[^.]+$/, ""),
			refText,
		};
	} catch (err) {
		if (!controller.signal.aborted) error.value = err instanceof Error ? err.message : "参考音频处理失败";
	} finally {
		voiceBusy.value = false;
	}
}

async function confirmAddVoice() {
	const file = voicePendingFile.value;
	const info = voiceAdd.value;
	if (!file || !info || voiceSaving.value) return;
	const name = info.name.trim();
	if (!name) {
		error.value = "请填写音色名称";
		return;
	}
	voiceSaving.value = true;
	error.value = "";
	try {
		const response = await fetch(api("tts/voices"), {
			method: "POST",
			headers: {
				"content-type": "application/octet-stream",
				"x-file-name": encodeURIComponent(file.name || "voice.wav"),
				"x-voice-name": encodeURIComponent(name),
				"x-ref-text": encodeURIComponent(info.refText.trim()),
			},
			body: file,
			signal: controller.signal,
		});
		if (!response.ok) {
			error.value = (await response.text()).slice(0, 240) || `添加音色失败（${response.status}）`;
			return;
		}
		applyVoices(await response.json());
		voiceAdd.value = null;
		voicePendingFile.value = null;
		status.value = `已添加音色「${name}」。`;
	} catch (err) {
		if (!controller.signal.aborted) error.value = err instanceof Error ? err.message : "添加音色失败";
	} finally {
		voiceSaving.value = false;
	}
}

function cancelAddVoice() {
	voiceAdd.value = null;
	voicePendingFile.value = null;
}

async function removeVoice(voice) {
	if (voicesBusy.value || !voice?.id) return;
	if (!window.confirm(`删除音色「${voice.name}」？`)) return;
	voicesBusy.value = true;
	error.value = "";
	try {
		const response = await fetch(api(`tts/voices?id=${encodeURIComponent(voice.id)}`), {
			method: "DELETE",
			signal: controller.signal,
		});
		if (response.ok) {
			applyVoices(await response.json());
			status.value = `已删除音色「${voice.name}」。`;
		} else {
			error.value = (await response.text()).slice(0, 160) || "删除音色失败";
		}
	} catch {
		if (!controller.signal.aborted) error.value = "删除音色失败";
	} finally {
		voicesBusy.value = false;
	}
}

// The cloning reference file picker: a picked/dropped audio file is uploaded to the bridge (a
// persistent local path becomes the locator) and transcribed through the Omni voice-input model,
// which fills the reference text. The path/URL field itself stays editable for manual entries.
const referenceFileInput = ref(null);
const referenceBusy = ref(false);
const referenceHint = ref("");
const referenceDrag = ref(false);
const referenceWarning = ref("");
// the flow in flight: its own controller backs the cancel button and the hard timeout
const referenceAbort = ref(null);
const REFERENCE_MAX_BYTES = 20 * 1024 * 1024;
const REFERENCE_TIMEOUT_MS = 150_000;
const AUDIO_NAME_RE = /\.(wav|mp3|ogg|oga|opus|m4a|aac|flac|webm)$/i;

function pickReferenceFile() {
	if (referenceBusy.value || busy.value || !saved.value) return;
	referenceFileInput.value?.click();
}

function onReferenceFileChange(event) {
	const file = event.target.files?.[0];
	// reset first so picking the same file again still fires change
	event.target.value = "";
	if (file) void useReferenceFile(file);
}

function onReferenceDrop(event) {
	referenceDrag.value = false;
	const file = [...(event.dataTransfer?.files ?? [])][0];
	if (file) void useReferenceFile(file);
}

/** Minimal 44-byte WAV header + PCM16 payload — the shape /api/voice/transcribe expects. */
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

/** Decode any browser-playable audio file and render it to mono PCM16 at `rate` (OfflineAudioContext resamples). */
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

async function useReferenceFile(file) {
	if (referenceBusy.value) return;
	const looksAudio = (file.type || "").startsWith("audio/") || AUDIO_NAME_RE.test(file.name || "");
	if (!looksAudio) {
		clearFeedback();
		error.value = "请选择音频文件（wav / mp3 / ogg / m4a / flac …）";
		return;
	}
	if (file.size > REFERENCE_MAX_BYTES) {
		clearFeedback();
		error.value = "参考音频过大（上限 20 MB）";
		return;
	}
	referenceBusy.value = true;
	referenceWarning.value = "";
	clearFeedback();
	const abort = new AbortController();
	referenceAbort.value = abort;
	// an omni gateway can hang for a long time; never wait forever, and let the user cancel
	const signal = AbortSignal.any([controller.signal, abort.signal, AbortSignal.timeout(REFERENCE_TIMEOUT_MS)]);
	try {
		referenceHint.value = "正在上传参考音频…";
		const upload = await fetch(api("tts/reference"), {
			method: "POST",
			headers: {
				"content-type": "application/octet-stream",
				"x-file-name": encodeURIComponent(file.name || "reference.wav"),
			},
			body: file,
			signal,
		});
		if (!upload.ok) {
			error.value = (await upload.text()).slice(0, 240) || `参考音频上传失败（${upload.status}）`;
			return;
		}
		const info = await upload.json();
		form.referenceAudio = typeof info.path === "string" ? info.path : "";
		// The locator is set; now transcribe through the Omni voice-input model so the text fills itself.
		referenceHint.value = "正在用 Omni 模型转写…";
		const wav = await decodeToPcm16Wav(file, 16000);
		const response = await fetch(api("voice/transcribe"), {
			method: "POST",
			headers: { "content-type": "audio/wav" },
			body: wav,
			signal,
		});
		if (!response.ok) {
			error.value = `参考音频已填入，但转写失败：${(await response.text()).slice(0, 160) || response.status}`;
			return;
		}
		const data = await response.json();
		const text = typeof data.text === "string" ? data.text.trim() : "";
		referenceWarning.value = typeof data.warning === "string" ? data.warning : "";
		if (text) {
			form.referenceText = text;
			status.value = "已填入参考音频与转写文本，请核对后点「保存设置」生效。";
		} else {
			status.value = "已填入参考音频，但未识别出文本——参考文本可手动填写。";
		}
	} catch (err) {
		if (controller.signal.aborted) {
			// the settings dialog is closing; say nothing
		} else if (abort.signal.aborted) {
			status.value = "已取消转写；参考音频路径已填入，转写文本可手动填写。";
		} else if (signal.reason?.name === "TimeoutError") {
			error.value = `转写超时（超过 ${Math.round(REFERENCE_TIMEOUT_MS / 1000)} 秒）：参考音频已填入，可点「重新载入」后重试或更换转写模型。`;
		} else {
			error.value = err instanceof Error ? err.message : "参考音频处理失败";
		}
	} finally {
		referenceBusy.value = false;
		referenceHint.value = "";
		referenceDrag.value = false;
		referenceAbort.value = null;
	}
}

async function save() {
	if (!saved.value || !dirty.value || busy.value) return;
	const maxNewTokens = Number(form.maxNewTokens);
	if (!Number.isInteger(maxNewTokens) || maxNewTokens < 0 || maxNewTokens > 32768) {
		error.value = "最长生成 max_new_tokens 必须是 0–32768 的整数";
		return;
	}
	busy.value = true;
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
			error.value =
				response.status === 400
					? await response.text()
					: "无法保存文字转语音配置，请检查连接和 models.json 权限。";
			return;
		}
		saved.value = await response.json();
		reset();
		status.value = "已保存，试听与朗读将使用新配置。";
	} catch {
		if (!controller.signal.aborted) error.value = "无法连接 Nife，请稍后重试。";
	} finally {
		busy.value = false;
	}
}

async function preview() {
	const text = previewText.value.trim();
	if (!text || playing.value) return;
	playing.value = true;
	previewError.value = "";
	try {
		const response = await fetch(api("tts"), {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({ text }),
			signal: controller.signal,
		});
		if (!response.ok) {
			previewError.value = (await response.text()).slice(0, 240) || `合成失败（${response.status}）`;
			return;
		}
		const blob = await response.blob();
		if (previewObjectUrl) URL.revokeObjectURL(previewObjectUrl);
		previewObjectUrl = URL.createObjectURL(blob);
		previewUrl.value = previewObjectUrl;
		// The click is a user gesture; play once the element has the new src. Browsers that block
		// autoplay still show native controls so the clip is one tap away.
		await nextTick();
		const audio = previewAudioEl.value;
		if (audio) void audio.play().catch(() => {});
	} catch (err) {
		if (!controller.signal.aborted) previewError.value = err instanceof Error ? err.message : "无法连接 Nife。";
	} finally {
		playing.value = false;
	}
}

function clearPreview() {
	if (previewObjectUrl) URL.revokeObjectURL(previewObjectUrl);
	previewObjectUrl = "";
	previewUrl.value = "";
	previewError.value = "";
}

onMounted(() => {
	void load();
	void loadVoices();
	void loadModels();
});
onBeforeUnmount(() => {
	controller.abort();
	clearPreview();
});
</script>

<template>
	<section class="settings-panel">
		<header class="settings-panel-head">
			<div>
				<h1>文字转语音</h1>
				<p>配置合成语音、选择音色并直接试听播放。接口地址与 API Key 在 models.json 的 tts 节配置，经「同步」页拉取（与图像生成一致）。</p>
			</div>
		</header>

		<div class="settings-form" data-settings-label="合成设置">
			<div class="settings-section-head"><h2>合成设置</h2></div>
			<div class="settings-form-grid">
				<label class="settings-field">
					<span>模型 model</span>
					<select v-model="form.model" :disabled="busy || !saved">
						<option v-for="m in modelOptions" :key="m" :value="m">{{ m }}</option>
					</select>
				</label>
				<label class="settings-field">
					<span>输出格式 format</span>
					<select v-model="form.format" :disabled="busy || !saved">
						<option v-for="item in FORMATS" :key="item" :value="item">{{ item }}</option>
					</select>
				</label>
				<label class="settings-field">
					<span>语速 speed（0.25–4）</span>
					<input v-model="form.speed" type="number" min="0.25" max="4" step="0.05" :disabled="busy || !saved" />
				</label>
				<label class="settings-field">
					<span>最长生成 max_new_tokens（0=服务端默认）</span>
					<input v-model="form.maxNewTokens" type="number" min="0" max="32768" step="1" :disabled="busy || !saved" />
				</label>
				<label class="settings-check">
					<input v-model="form.stream" type="checkbox" :disabled="busy || !saved" />
					<span>流式响应 stream — 边生成边推送 PCM，避免慢合成触发网关超时（524）；输出自动封装为 WAV</span>
				</label>
			</div>
			<p class="mm-sync-note mm-sync-note-sub">Drama 3 约 21.5 帧/秒：500 约 23 秒，2048 约 95 秒；超长文本请同时开启 stream，让服务端分段流式生成。</p>

			<div class="settings-section-head"><h2>音色</h2></div>
			<div class="settings-form-grid">
				<label class="settings-field settings-span-2">
					<span>音色</span>
					<select v-model="activeVoice" :disabled="voicesBusy" @change="selectVoice">
						<option :value="RANDOM_VOICE">随机音色（不指定，由服务端随机选择）</option>
						<option value="">跟随默认音色{{ defaultVoiceName ? `（${defaultVoiceName}）` : "" }}</option>
						<option v-for="item in voices.voices" :key="item.id" :value="item.id">{{ item.name }}{{ item.isDefault ? "（默认）" : "" }}</option>
					</select>
				</label>
			</div>
			<div v-if="voices.voices.length" class="voice-manage">
				<div v-for="item in voices.voices" :key="item.id" class="voice-manage-row">
					<span class="voice-manage-name">{{ item.name }}<template v-if="item.isDefault">（默认）</template></span>
					<button type="button" class="settings-btn ghost" :disabled="voicesBusy" @click="removeVoice(item)">删除</button>
				</div>
			</div>
			<p v-if="!voices.voices.length" class="settings-form-status">音色库为空：可以保持随机音色（不指定），或先添加音色再选择。</p>
			<div class="settings-form-actions">
				<button type="button" class="settings-btn ghost" :disabled="voicesBusy || voiceBusy || voiceSaving" @click="pickVoiceFile">{{ voiceBusy ? "转写中…" : "添加音色…" }}</button>
			</div>
			<input ref="voiceFileInput" type="file" accept="audio/*,.wav,.mp3,.ogg,.m4a,.aac,.flac,.webm" hidden @change="onVoiceFileChange" />
			<div v-if="voiceAdd" class="voice-add">
				<div class="settings-form-grid">
					<label class="settings-field">
						<span>音色名称</span>
						<input v-model="voiceAdd.name" type="text" spellcheck="false" autocomplete="off" :disabled="voiceSaving" placeholder="如：旁白 / 客服女声" />
					</label>
					<label class="settings-field settings-span-2">
						<span>参考文本（参考音频说了什么，留空则不发送）</span>
						<textarea v-model="voiceAdd.refText" rows="2" :disabled="voiceSaving" placeholder="Omni 模型已自动转写，可修改"></textarea>
					</label>
				</div>
				<div class="settings-form-actions">
					<button type="button" class="settings-btn primary" :disabled="voiceSaving" @click="confirmAddVoice">{{ voiceSaving ? "添加中…" : "确认添加" }}</button>
					<button type="button" class="settings-btn ghost" :disabled="voiceSaving" @click="cancelAddVoice">取消</button>
				</div>
			</div>
			<p class="settings-form-status">当前使用：{{ currentVoiceLabel }}<template v-if="form.referenceAudio.trim()">（已填写自定义参考音频，将以它为准）</template></p>

			<details class="settings-advanced">
				<summary>高级声音克隆（可选）</summary>
				<div class="settings-form-grid">
					<label class="settings-field">
						<span>说话人 voice（随机音色时省略）</span>
						<input v-model="form.voice" type="text" spellcheck="false" autocomplete="off" :disabled="busy || !saved" placeholder="default / alloy / 已上传音色名" />
					</label>
					<label class="settings-field">
						<span>参考模式 referenceMode</span>
						<select v-model="form.referenceMode" :disabled="busy || !saved">
							<option v-for="item in REFERENCE_MODES" :key="item.v" :value="item.v">{{ item.l }}</option>
						</select>
					</label>
					<div
						class="settings-field settings-span-2 reference-drop"
						:class="{ dragging: referenceDrag }"
						@dragover.prevent="referenceDrag = true"
						@dragleave="referenceDrag = false"
						@drop.prevent="onReferenceDrop"
					>
						<span>自定义参考音频（拖拽或点击「选择音频」上传，Omni 模型自动转写；也可填写路径/URL，覆盖上方音色/随机选择）</span>
						<div class="reference-row">
							<input v-model="form.referenceAudio" type="text" spellcheck="false" autocomplete="off" :disabled="busy || !saved || referenceBusy" placeholder="留空则使用上方选择的音色" />
							<button v-if="!referenceBusy" type="button" class="settings-btn ghost" :disabled="busy || !saved" @click="pickReferenceFile">选择音频…</button>
							<span v-else class="reference-busy" role="status">
								<span class="reference-spinner" aria-hidden="true"></span>
								{{ referenceHint }}
								<button type="button" class="settings-btn ghost" @click="referenceAbort?.abort()">取消</button>
							</span>
						</div>
						<input ref="referenceFileInput" type="file" accept="audio/*,.wav,.mp3,.ogg,.m4a,.aac,.flac,.webm" hidden @change="onReferenceFileChange" />
						<p v-if="referenceWarning" class="settings-form-status warn" role="alert">{{ referenceWarning }}</p>
					</div>
					<label class="settings-field settings-span-2">
						<span>参考文本（参考音频说了什么）</span>
						<textarea v-model="form.referenceText" rows="2" :disabled="busy || !saved" placeholder="参考音频的转录文本"></textarea>
					</label>
				</div>
			</details>

			<p v-if="saved" class="settings-form-status">
				接口：<code>{{ saved.effective?.url || "未配置" }}</code>
				<template v-if="saved.hasKey"> · 密钥已配置</template>
				<template v-else> · 密钥未配置</template>
			</p>

			<div class="settings-form-actions">
				<button type="button" class="settings-btn primary" :disabled="!saved || !dirty || busy" @click="save">
					{{ busy ? "保存中…" : "保存设置" }}
				</button>
				<button type="button" class="settings-btn ghost" :disabled="busy" @click="load">重新载入</button>
			</div>
			<p v-if="error" class="settings-form-status bad" role="alert">{{ error }}</p>
			<p v-else-if="status" class="settings-form-status">{{ status }}</p>
		</div>

		<div class="settings-form" data-settings-label="试听播放">
			<div class="settings-section-head"><h2>试听播放</h2></div>
			<label class="settings-field settings-span-2">
				<span>要合成的文本</span>
				<textarea v-model="previewText" rows="3" :disabled="playing" placeholder="输入文本，点「生成并播放」"></textarea>
			</label>
			<p class="mm-sync-note mm-sync-note-sub">多说话人：在文本里用 <code>&lt;|speaker:0|&gt;</code> … <code>&lt;|speaker:15|&gt;</code> 标记角色，例如 <code>&lt;|speaker:0|&gt;你好。&lt;|speaker:1|&gt;早安。</code></p>
			<div class="settings-form-actions">
				<button type="button" class="settings-btn primary" :disabled="playing || !previewText.trim()" @click="preview">
					{{ playing ? "合成中…" : "生成并播放" }}
				</button>
				<button v-if="previewUrl" type="button" class="settings-btn ghost" @click="clearPreview">清除</button>
			</div>
			<p v-if="previewError" class="settings-form-status bad" role="alert">{{ previewError }}</p>
			<audio v-if="previewUrl" ref="previewAudioEl" :src="previewUrl" controls style="width: 100%; margin-top: 8px;"></audio>
			<p class="mm-sync-note mm-sync-note-sub">试听使用已保存的配置与所选音色（或随机音色）；改了设置或音色请先保存。配置了上游 S3 时，参考音频与音色以公网 URL 传给合成服务（与 modelUrls 开关无关）。</p>
		</div>
	</section>
</template>

<style scoped>
.reference-drop {
	border: 1px dashed transparent;
	border-radius: 8px;
	padding: 6px;
	margin: -6px;
}
.reference-drop.dragging {
	border-color: var(--accent);
	background: #26262b;
}
.reference-row {
	display: flex;
	gap: 8px;
	align-items: center;
}
.reference-row input {
	flex: 1;
	min-width: 0;
}
.reference-row .settings-btn {
	flex-shrink: 0;
	white-space: nowrap;
}
.reference-busy {
	display: inline-flex;
	align-items: center;
	gap: 8px;
	flex-shrink: 0;
	white-space: nowrap;
	color: var(--muted);
	font-size: 11.5px;
}
.reference-spinner {
	width: 14px;
	height: 14px;
	border: 2px solid var(--muted);
	border-top-color: transparent;
	border-radius: 50%;
	animation: reference-spin 0.8s linear infinite;
}
@keyframes reference-spin {
	to {
		transform: rotate(360deg);
	}
}
@media (prefers-reduced-motion: reduce) {
	.reference-spinner {
		animation: none;
	}
}
.voice-manage {
	display: flex;
	flex-direction: column;
	gap: 6px;
	margin-top: 4px;
}
.voice-manage-row {
	display: flex;
	align-items: center;
	justify-content: space-between;
	gap: 8px;
}
.voice-manage-name {
	min-width: 0;
	overflow: hidden;
	text-overflow: ellipsis;
	white-space: nowrap;
	font-size: 12px;
	color: var(--text);
}
.voice-add {
	margin-top: 8px;
	padding: 10px;
	border: 1px solid var(--line);
	border-radius: 8px;
}
</style>