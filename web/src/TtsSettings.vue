<script setup>
import { computed, nextTick, onBeforeUnmount, onMounted, reactive, ref } from "vue";
import { api } from "./bridge.js";

// Text-to-speech settings, the voice library, and a play preview — the voice counterpart of
// ImageSettings. The endpoint / API key live in the tts section of models.json and arrive through
// the 同步 page (like imageGen); this form edits the synthesis settings.
//
// The voice list is the single place voices are managed: click a row to select it, edit/delete
// inline, and 添加音色 turns a picked audio file into a named library voice (the Omni voice-input
// model transcribes it so the reference text fills itself). There is deliberately no second
// "custom reference" path — one audio file means one library voice.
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
const AUDIO_MAX_BYTES = 20 * 1024 * 1024;
const AUDIO_NAME_RE = /\.(wav|mp3|ogg|oga|opus|m4a|aac|flac|webm)$/i;

const saved = ref(null); // the public tts config the server reports
const form = reactive({
	voice: "",
	model: "",
	format: "wav",
	speed: 1,
	maxNewTokens: 2048,
	stream: false,
	referenceMode: "auto",
	// the stored cloning reference: no UI edits it any more (the voice library owns that), but the
	// values round-trip through save so a config set by sync/models.json keeps working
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
	if (busy.value || playing.value || voiceBusy.value || voiceSaving.value) return false;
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
		// the list is supplementary: a failed load must not break the settings page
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

function chooseVoice(value) {
	if (voicesBusy.value) return;
	activeVoice.value = value;
	void selectVoice();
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

/* ------------------------------------------------------------------ voice library management */

// One form serves add and edit: { mode, id, name, refText, file, isDefault }. Adding picks an
// audio file, transcribes it through the Omni voice-input model, then confirms name + reference
// text; editing changes the name/text and may swap the audio (same file, no re-transcribe).
const voiceFileInput = ref(null);
const editAudioInput = ref(null);
const voiceBusy = ref(false); // transcription in flight
const voiceSaving = ref(false); // confirm in flight
const voiceForm = ref(null);

function pickVoiceFile() {
	if (voicesBusy.value || voiceBusy.value || voiceSaving.value) return;
	voiceFileInput.value?.click();
}

function onVoiceFileChange(event) {
	const file = event.target.files?.[0];
	event.target.value = "";
	if (file) void prepareVoice(file);
}

function pickEditAudio() {
	if (voiceSaving.value) return;
	editAudioInput.value?.click();
}

function onEditAudioChange(event) {
	const file = event.target.files?.[0];
	event.target.value = "";
	if (!file || !voiceForm.value) return;
	const looksAudio = (file.type || "").startsWith("audio/") || AUDIO_NAME_RE.test(file.name || "");
	if (!looksAudio) {
		error.value = "请选择音频文件（wav / mp3 / ogg / m4a / flac …）";
		return;
	}
	if (file.size > AUDIO_MAX_BYTES) {
		error.value = "音频过大（上限 20 MB）";
		return;
	}
	error.value = "";
	voiceForm.value.file = file;
}

async function prepareVoice(file) {
	const looksAudio = (file.type || "").startsWith("audio/") || AUDIO_NAME_RE.test(file.name || "");
	if (!looksAudio) {
		error.value = "请选择音频文件（wav / mp3 / ogg / m4a / flac …）";
		return;
	}
	if (file.size > AUDIO_MAX_BYTES) {
		error.value = "音频过大（上限 20 MB）";
		return;
	}
	voiceBusy.value = true;
	voiceForm.value = null;
	error.value = "";
	try {
		// transcribe first so the form opens with the reference text already filled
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
		voiceForm.value = {
			mode: "add",
			id: "",
			name: (file.name || "voice").replace(/\.[^.]+$/, ""),
			refText,
			file,
			isDefault: false,
		};
	} catch (err) {
		if (!controller.signal.aborted) error.value = err instanceof Error ? err.message : "参考音频处理失败";
	} finally {
		voiceBusy.value = false;
	}
}

function startEdit(voice) {
	if (voicesBusy.value || voiceBusy.value || voiceSaving.value || !voice?.id) return;
	// the default voice is the stable anchor: it is not editable, user-added voices are
	if (voice.isDefault) return;
	clearFeedback();
	voiceForm.value = {
		mode: "edit",
		id: voice.id,
		name: voice.name,
		refText: voice.refText ?? "",
		file: null,
		isDefault: voice.isDefault === true,
	};
}

function cancelVoice() {
	voiceForm.value = null;
}

async function confirmVoice() {
	const state = voiceForm.value;
	if (!state || voiceSaving.value) return;
	const name = state.name.trim();
	if (!name) {
		error.value = "请填写音色名称";
		return;
	}
	if (state.mode === "add" && !state.file) {
		error.value = "请选择音频文件";
		return;
	}
	voiceSaving.value = true;
	error.value = "";
	try {
		let response;
		if (state.mode === "add" || state.file) {
			// multipart carries the audio bytes; x-voice-id makes an edit replace that voice
			const headers = {
				"content-type": "application/octet-stream",
				"x-file-name": encodeURIComponent(state.file.name || "voice.wav"),
				"x-voice-name": encodeURIComponent(name),
				"x-ref-text": encodeURIComponent(state.refText.trim()),
			};
			if (state.mode === "edit") headers["x-voice-id"] = encodeURIComponent(state.id);
			if (state.isDefault) headers["x-voice-default"] = "1";
			response = await fetch(api("tts/voices"), { method: "POST", headers, body: state.file, signal: controller.signal });
		} else {
			// name/text only: JSON replace, keeping the stored locator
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
				signal: controller.signal,
			});
		}
		if (!response.ok) {
			error.value = (await response.text()).slice(0, 240) || `保存音色失败（${response.status}）`;
			return;
		}
		applyVoices(await response.json());
		voiceForm.value = null;
		status.value = state.mode === "add" ? `已添加音色「${name}」。` : `已更新音色「${name}」。`;
	} catch (err) {
		if (!controller.signal.aborted) error.value = err instanceof Error ? err.message : "保存音色失败";
	} finally {
		voiceSaving.value = false;
	}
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
			if (voiceForm.value?.id === voice.id) voiceForm.value = null;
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
			<div class="voice-list">
				<button type="button" class="voice-row" :class="{ selected: voices.random }" :disabled="voicesBusy" @click="chooseVoice(RANDOM_VOICE)">
					<span class="voice-row-name">随机音色（不指定，由服务端随机选择）</span>
				</button>
				<button type="button" class="voice-row" :class="{ selected: !voices.random && !activeVoice }" :disabled="voicesBusy" @click="chooseVoice('')">
					<span class="voice-row-name">跟随默认音色{{ defaultVoiceName ? `（${defaultVoiceName}）` : "" }}</span>
				</button>
				<div
					v-for="item in voices.voices"
					:key="item.id"
					class="voice-row voice-row-item"
					:class="{ selected: !voices.random && activeVoice === item.id }"
					@click="chooseVoice(item.id)"
				>
					<span class="voice-row-name">{{ item.name }}<template v-if="item.isDefault">（默认）</template></span>
					<button
						type="button"
						class="settings-btn ghost"
						:disabled="voicesBusy || voiceBusy || voiceSaving || !!voiceForm || item.isDefault"
						:title="item.isDefault ? '默认音色不可编辑；要换参考内容请添加新音色' : ''"
						@click.stop="startEdit(item)"
					>
						编辑
					</button>
					<button type="button" class="settings-btn ghost" :disabled="voicesBusy || voiceBusy || voiceSaving || !!voiceForm" @click.stop="removeVoice(item)">删除</button>
				</div>
			</div>
			<p v-if="!voices.voices.length" class="settings-form-status">音色库为空：可以保持随机音色（不指定），或先添加音色再选择。</p>
			<div class="settings-form-actions">
				<button type="button" class="settings-btn ghost" :disabled="voicesBusy || voiceBusy || voiceSaving || !!voiceForm" @click="pickVoiceFile">{{ voiceBusy ? "转写中…" : "添加音色…" }}</button>
			</div>
			<input ref="voiceFileInput" type="file" accept="audio/*,.wav,.mp3,.ogg,.m4a,.aac,.flac,.webm" hidden @change="onVoiceFileChange" />
			<div v-if="voiceForm" class="voice-add">
				<div class="settings-form-grid">
					<label class="settings-field">
						<span>音色名称</span>
						<input v-model="voiceForm.name" type="text" spellcheck="false" autocomplete="off" :disabled="voiceSaving" placeholder="如：旁白 / 客服女声" />
					</label>
					<label class="settings-field settings-span-2">
						<span>参考文本（参考音频说了什么，留空则不发送）</span>
						<textarea v-model="voiceForm.refText" rows="2" :disabled="voiceSaving" placeholder="Omni 模型已自动转写，可修改"></textarea>
					</label>
				</div>
				<p v-if="voiceForm.file" class="settings-form-status voice-file-note">音频：{{ voiceForm.file.name }}</p>
				<div class="settings-form-actions">
					<button v-if="voiceForm.mode === 'add'" type="button" class="settings-btn ghost" :disabled="voiceSaving || voiceBusy" @click="pickVoiceFile">重新选择音频…</button>
					<button v-else type="button" class="settings-btn ghost" :disabled="voiceSaving" @click="pickEditAudio">替换音频…</button>
					<button type="button" class="settings-btn primary" :disabled="voiceSaving" @click="confirmVoice">{{ voiceSaving ? "保存中…" : (voiceForm.mode === "add" ? "确认添加" : "确认修改") }}</button>
					<button type="button" class="settings-btn ghost" :disabled="voiceSaving" @click="cancelVoice">取消</button>
				</div>
			</div>
			<input ref="editAudioInput" type="file" accept="audio/*,.wav,.mp3,.ogg,.m4a,.aac,.flac,.webm" hidden @change="onEditAudioChange" />
			<p class="settings-form-status">当前使用：{{ currentVoiceLabel }}<template v-if="form.referenceAudio.trim()">（配置里有自定义参考音频，将以它为准——可在 models.json 的 tts 节清空）</template></p>

			<details class="settings-advanced">
				<summary>高级（可选）</summary>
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
.voice-list {
	display: flex;
	flex-direction: column;
	gap: 4px;
}
.voice-row {
	display: flex;
	align-items: center;
	gap: 8px;
	width: 100%;
	padding: 7px 10px;
	border: 1px solid transparent;
	border-radius: 8px;
	background: transparent;
	color: var(--text);
	font-size: 12.5px;
	text-align: left;
	cursor: pointer;
}
.voice-row:disabled {
	cursor: default;
	opacity: 0.6;
}
.voice-row:hover:not(:disabled) {
	background: var(--hover);
}
.voice-row.selected {
	border-color: var(--accent);
	background: var(--active);
}
.voice-row-name {
	flex: 1;
	min-width: 0;
	overflow: hidden;
	text-overflow: ellipsis;
	white-space: nowrap;
}
.voice-row .settings-btn {
	flex-shrink: 0;
}
.voice-add {
	margin-top: 8px;
	padding: 10px;
	border: 1px solid var(--line);
	border-radius: 8px;
}
.voice-file-note {
	margin-top: 0;
}
</style>