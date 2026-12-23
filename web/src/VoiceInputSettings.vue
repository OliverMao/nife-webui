<script setup>
import { onBeforeUnmount, onMounted, reactive, ref } from "vue";
import { api } from "./bridge.js";

// Voice input through an Omni model on its own endpoint: the voiceInput record in models.json is
// self-contained (url + apiKey + model id + language) and deliberately not tied to the provider
// catalog — editing catalog models never touches (or is touched by) this configuration.
const form = reactive({ url: "", apiKey: "", model: "", language: "auto" });
const status = reactive({ configured: false, hasKey: false, effective: null, error: "" });
const busy = ref(false);
const message = ref("");
const error = ref("");
const controller = new AbortController();

function apply(data) {
	form.url = typeof data?.url === "string" ? data.url : "";
	// the key is never echoed back: a blank field keeps the stored one
	form.apiKey = "";
	form.model = typeof data?.model === "string" ? data.model : "";
	form.language = typeof data?.language === "string" && data.language ? data.language : "auto";
	status.configured = data?.configured === true;
	status.hasKey = data?.hasKey === true;
	status.effective = data?.effective && typeof data.effective === "object" ? data.effective : null;
	status.error = typeof data?.error === "string" ? data.error : "";
}

async function load() {
	busy.value = true;
	error.value = "";
	try {
		const response = await fetch(api("voice/config"), { signal: controller.signal });
		if (!response.ok) throw new Error((await response.text()).slice(0, 200) || "无法读取语音输入配置");
		apply(await response.json());
	} catch (caught) {
		if (!controller.signal.aborted) error.value = caught instanceof Error ? caught.message : "无法读取语音输入配置";
	} finally {
		busy.value = false;
	}
}

async function save() {
	if (busy.value) return;
	const url = form.url.trim();
	const model = form.model.trim();
	if (!url) {
		error.value = "请填写接口地址（url）";
		return;
	}
	if (!model) {
		error.value = "请填写模型 id";
		return;
	}
	busy.value = true;
	error.value = "";
	message.value = "";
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
		message.value = "已保存，语音输入将使用该接口。";
	} catch (caught) {
		if (!controller.signal.aborted) error.value = caught instanceof Error ? caught.message : "无法保存语音输入配置";
	} finally {
		busy.value = false;
	}
}

async function test() {
	if (busy.value) return;
	busy.value = true;
	error.value = "";
	message.value = "";
	try {
		const response = await fetch(api("voice/test"), { method: "POST", headers: { "content-type": "application/json" }, body: "{}" });
		const data = await response.json().catch(() => null);
		if (!response.ok || !data?.ok) throw new Error(data?.message || `测试失败（${response.status}）`);
		message.value = data.message || "连接成功";
	} catch (caught) {
		if (!controller.signal.aborted) error.value = caught instanceof Error ? caught.message : "测试失败";
	} finally {
		busy.value = false;
	}
}

onMounted(() => {
	void load();
});
onBeforeUnmount(() => controller.abort());
</script>

<template>
	<div class="settings-section" data-settings-label="语音输入模型">
		<div class="settings-section-head"><h2>语音输入模型（Omni）</h2></div>
		<p class="mm-sync-note mm-sync-note-sub">
			麦克风录音直接交给配置的 Omni 接口识别。配置在 models.json 的 voiceInput 节：接口地址 + 密钥 + 模型 id，独立于模型目录，改目录模型不会互相影响。模型需要支持 OpenAI 兼容的音频输入。
		</p>
		<div class="settings-form-grid">
			<label class="settings-field settings-span-2">
				<span>接口地址 url</span>
				<input v-model="form.url" type="url" spellcheck="false" autocomplete="off" :disabled="busy" placeholder="http://asr-host:8000/v1" />
			</label>
			<label class="settings-field">
				<span>API 密钥</span>
				<input v-model="form.apiKey" type="password" autocomplete="new-password" :disabled="busy" :placeholder="status.hasKey ? '已保存——留空则保留' : '无需则留空'" />
			</label>
			<label class="settings-field">
				<span>语言 language</span>
				<input v-model="form.language" type="text" spellcheck="false" autocomplete="off" :disabled="busy" placeholder="auto / zh / en" />
			</label>
			<label class="settings-field settings-span-2">
				<span>模型</span>
				<input v-model="form.model" type="text" spellcheck="false" autocomplete="off" :disabled="busy" placeholder="服务端提供的模型 id，如 Qwen/Qwen3-Omni" />
			</label>
		</div>
		<p v-if="status.configured && status.effective" class="settings-form-status">
			当前使用：<code>{{ status.effective.model }}</code> · <code>{{ status.effective.endpoint }}</code>
		</p>
		<p v-else-if="status.error" class="settings-form-status bad" role="alert">{{ status.error }}</p>
		<div class="settings-form-actions">
			<button type="button" class="settings-btn primary" :disabled="busy" @click="save">{{ busy ? "处理中…" : "保存" }}</button>
			<button type="button" class="settings-btn ghost" :disabled="busy" @click="test">测试模型</button>
		</div>
		<p v-if="error" class="settings-form-status bad" role="alert">{{ error }}</p>
		<p v-else-if="message" class="settings-form-status">{{ message }}</p>
	</div>
</template>