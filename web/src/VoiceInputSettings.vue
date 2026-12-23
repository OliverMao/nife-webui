<script setup>
import { computed, onBeforeUnmount, onMounted, reactive, ref } from "vue";
import { api } from "./bridge.js";

// Voice input through an Omni LLM from the models.json catalog: pick one model (or let the bridge
// auto-detect an omni/audio model) and record with the microphone; no separate ASR endpoint/key.

const models = ref([]);
const selected = ref("");
const form = reactive({ language: "auto" });
const status = reactive({ configured: false, auto: false, effective: null, declaresAudio: true, error: "" });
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
	form.language = typeof data?.language === "string" && data.language ? data.language : "auto";
	status.configured = data?.configured === true;
	status.auto = data?.auto === true;
	status.effective = data?.effective && typeof data.effective === "object" ? data.effective : null;
	// only an explicit false warns: older bridges may not report the declaration at all
	status.declaresAudio = data?.effective?.declaresAudio !== false;
	status.error = typeof data?.error === "string" ? data.error : "";
	selected.value = provider && model ? JSON.stringify([provider, model]) : "";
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
	const { provider, model } = chosen();
	try {
		const response = await fetch(api("voice/config"), {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({ provider, model, language: form.language.trim() || "auto" }),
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
			麦克风录音直接交给 models.json 中配置的 Omni 模型识别，不再使用单独的 ASR 服务。模型需要支持 OpenAI 兼容的音频输入。
		</p>
		<div class="settings-form-grid">
			<label class="settings-field settings-span-2">
				<span>模型</span>
				<select v-model="selected" :disabled="busy">
					<option value="">自动检测（名称含 Omni 或声明音频输入）</option>
					<option v-for="choice in choices" :key="choice.value" :value="choice.value">{{ choice.label }}</option>
				</select>
			</label>
			<label class="settings-field">
				<span>语言 language</span>
				<input v-model="form.language" type="text" spellcheck="false" autocomplete="off" :disabled="busy" placeholder="auto / zh / en" />
			</label>
		</div>
		<p v-if="status.configured && status.effective" class="settings-form-status">
			当前使用：<code>{{ status.effective.provider }}/{{ status.effective.model }}</code>
			<template v-if="status.auto">（自动检测）</template>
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
