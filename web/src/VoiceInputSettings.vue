<script setup>
import { computed, onBeforeUnmount, onMounted, reactive, ref } from "vue";
import { api } from "./bridge.js";

// Voice input through an Omni model, two ways: a standalone endpoint the record carries itself
// (url + key + model id — for ASR deployments outside the model catalog), or a models.json catalog
// pick (provider/model dropdown, auto-detect when empty). Both talk OpenAI-compatible audio input.

const models = ref([]);
const selected = ref("");
const form = reactive({ url: "", apiKey: "", model: "", language: "auto" });
const status = reactive({ configured: false, auto: false, standalone: false, hasKey: false, effective: null, declaresAudio: true, error: "" });
const standalone = computed(() => form.url.trim() !== "");
const busy = ref(false);
const message = ref("");
const error = ref("");
const controller = new AbortController();

const choices = computed(() => {
	const rows = [...models.value].filter((row) => row && typeof row.provider === "string" && typeof row.id === "string");
	rows.sort((left, right) => {
		const score = (row) => {
			const input = Array.isArray(row.input) ? row.input.map(String) : [];
			return input.includes("audio") || /omni/i.test(`${row.provider} ${row.id} ${row.name ?? ""}`) ? 0 : 1;
		};
		return score(left) - score(right)
			|| String(left.provider).localeCompare(String(right.provider))
			|| String(left.id).localeCompare(String(right.id));
	});
	return rows.map((row) => {
		// models whose catalog entry never declares audio often sit behind a gateway that
		// silently drops the audio part; mark them so the choice is informed
		const input = Array.isArray(row.input) ? row.input.map(String) : [];
		const suffix = input.includes("audio") ? "" : "（未声明音频）";
		return {
			value: JSON.stringify([row.provider, row.id]),
			label: `${row.name || row.id} — ${row.provider}/${row.id}${suffix}`,
		};
	});
});

function apply(data) {
	const provider = typeof data?.provider === "string" ? data.provider : "";
	const model = typeof data?.model === "string" ? data.model : "";
	form.url = typeof data?.url === "string" ? data.url : "";
	// the key is never echoed back: a blank field keeps the stored one
	form.apiKey = "";
	form.model = model;
	form.language = typeof data?.language === "string" && data.language ? data.language : "auto";
	status.configured = data?.configured === true;
	status.auto = data?.auto === true;
	status.standalone = data?.standalone === true;
	status.hasKey = data?.hasKey === true;
	status.effective = data?.effective && typeof data.effective === "object" ? data.effective : null;
	// only an explicit false warns: older bridges may not report the declaration at all
	status.declaresAudio = data?.effective?.declaresAudio !== false;
	status.error = typeof data?.error === "string" ? data.error : "";
	selected.value = !form.url.trim() && provider && model ? JSON.stringify([provider, model]) : "";
}

/** Keep the free-text model in sync with the catalog dropdown so mode switches carry the id over. */
function syncCatalogModel() {
	if (standalone.value) return;
	form.model = chosen().model;
}

async function load() {
	busy.value = true;
	error.value = "";
	try {
		const [configResponse, modelsResponse] = await Promise.all([
			fetch(api("voice/config"), { signal: controller.signal }),
			fetch(api("models"), { signal: controller.signal }),
		]);
		if (!configResponse.ok) throw new Error((await configResponse.text()).slice(0, 200) || "无法读取语音输入配置");
		apply(await configResponse.json());
		if (modelsResponse.ok) {
			const data = await modelsResponse.json();
			models.value = Array.isArray(data?.models) ? data.models : [];
		}
	} catch (caught) {
		if (!controller.signal.aborted) error.value = caught instanceof Error ? caught.message : "无法读取语音输入配置";
	} finally {
		busy.value = false;
	}
}

function chosen() {
	if (!selected.value) return { provider: "", model: "" };
	try {
		const value = JSON.parse(selected.value);
		if (Array.isArray(value) && typeof value[0] === "string" && typeof value[1] === "string") {
			return { provider: value[0], model: value[1] };
		}
	} catch {
		// fall through
	}
	return { provider: "", model: "" };
}

async function save() {
	if (busy.value) return;
	busy.value = true;
	error.value = "";
	message.value = "";
	const body = { url: form.url.trim(), language: form.language.trim() || "auto" };
	if (form.apiKey.trim()) body.apiKey = form.apiKey.trim();
	if (standalone.value) {
		const model = form.model.trim();
		if (!model) {
			busy.value = false;
			error.value = "独立接口模式下请填写模型 id";
			return;
		}
		body.model = model;
		body.provider = "";
	} else {
		const { provider, model } = chosen();
		body.provider = provider;
		body.model = model;
	}
	try {
		const response = await fetch(api("voice/config"), {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify(body),
		});
		if (!response.ok) throw new Error((await response.text()).slice(0, 240) || "无法保存语音输入配置");
		apply(await response.json());
		message.value = "已保存，语音输入将使用该模型。";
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
			麦克风录音直接交给配置的 Omni 模型识别：填了接口地址就用该独立部署的服务（地址 + 密钥 + 模型 id，不走模型目录），留空则沿用 models.json 目录里的 provider/model。模型需要支持 OpenAI 兼容的音频输入。
		</p>
		<div class="settings-form-grid">
			<label class="settings-field settings-span-2">
				<span>接口地址 url（独立 ASR/Omni 服务，留空则用模型目录）</span>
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
				<input v-if="standalone" v-model="form.model" type="text" spellcheck="false" autocomplete="off" :disabled="busy" placeholder="服务端提供的模型 id，如 Qwen/Qwen3-Omni" />
				<select v-else v-model="selected" :disabled="busy" @change="syncCatalogModel">
					<option value="">自动检测（名称含 Omni 或声明音频输入）</option>
					<option v-for="choice in choices" :key="choice.value" :value="choice.value">{{ choice.label }}</option>
				</select>
			</label>
		</div>
		<p v-if="status.configured && status.effective" class="settings-form-status">
			当前使用：<template v-if="status.effective.provider"><code>{{ status.effective.provider }}/</code></template><code>{{ status.effective.model }}</code>
			<template v-if="status.auto">（自动检测）</template>
			<template v-else-if="status.standalone">（独立接口）</template>
			· <code>{{ status.effective.endpoint }}</code>
		</p>
		<p v-else-if="status.error" class="settings-form-status bad" role="alert">{{ status.error }}</p>
		<p v-if="status.configured && status.effective && !status.declaresAudio" class="settings-form-status warn" role="alert">
			该模型在目录中未声明音频输入：服务端可能收不到音频（转写结果不可用或为幻觉）。请换一个声明了音频输入的模型，或确认其服务端真正支持 OpenAI 兼容音频输入。
		</p>
		<div class="settings-form-actions">
			<button type="button" class="settings-btn primary" :disabled="busy" @click="save">{{ busy ? "处理中…" : "保存" }}</button>
			<button type="button" class="settings-btn ghost" :disabled="busy" @click="test">测试模型</button>
		</div>
		<p v-if="error" class="settings-form-status bad" role="alert">{{ error }}</p>
		<p v-else-if="message" class="settings-form-status">{{ message }}</p>
	</div>
</template>
