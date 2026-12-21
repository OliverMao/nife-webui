<script setup>
import { computed, onBeforeUnmount, onMounted, reactive, ref } from "vue";
import { api } from "./bridge.js";

// The image page only picks which configured image model to use and the default
// resolution. Endpoint / API key live in the imageGen section of models.json and
// arrive through the 同步 page, so they are not edited here.
const presets = ["1024x1024", "1536x1024", "1024x1536", "auto"];
const saved = ref(null); // { endpoint, model, size, hasKey, models }
const form = reactive({ model: "", size: "" });
const customSize = ref(false);
const showCustom = computed(() => customSize.value);
const sizeInPresets = computed(() => !form.size.trim() || presets.includes(form.size.trim()));
const busy = ref(false);
const error = ref("");
const status = ref("");
const controller = new AbortController();

// Dropdown options: the hub's imageGen.models list, falling back to the current model.
const modelOptions = computed(() => {
	const list = Array.isArray(saved.value?.models) ? saved.value.models : [];
	if (list.length > 0) return list.map((model) => ({ id: model.id, label: model.name || model.id }));
	return saved.value?.model ? [{ id: saved.value.model, label: saved.value.model }] : [];
});
const dirty = computed(
	() => saved.value !== null && (form.model.trim() !== (saved.value.model ?? "") || form.size.trim() !== (saved.value.size ?? "")),
);

function allowLeave() {
	if (busy.value && saved.value) return false;
	return !dirty.value || window.confirm("放弃尚未保存的图像生成设置？");
}
defineExpose({ allowLeave });

function clearFeedback() {
	error.value = "";
	status.value = "";
}

function reset() {
	form.model = saved.value.model ?? "";
	form.size = saved.value.size ?? "";
	customSize.value = Boolean(form.size.trim()) && !presets.includes(form.size.trim());
	clearFeedback();
}

async function load() {
	busy.value = true;
	clearFeedback();
	try {
		const response = await fetch(api("image-gen/config"), { signal: controller.signal });
		if (!response.ok) {
			error.value =
				response.status === 400
					? await response.text()
					: "无法读取图像生成配置，请检查连接和 models.json 权限。";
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

async function save() {
	if (!saved.value || !dirty.value || busy.value) return;
	busy.value = true;
	clearFeedback();
	try {
		const response = await fetch(api("image-gen/config"), {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({ model: form.model.trim(), size: form.size.trim() }),
		});
		if (!response.ok) {
			error.value =
				response.status === 400
					? await response.text()
					: "无法保存图像生成配置，请检查连接和 models.json 权限。";
			return;
		}
		saved.value = await response.json();
		reset();
		status.value = "已保存，下次生成图片时生效。";
	} catch {
		if (!controller.signal.aborted) error.value = "无法连接 Nife，请稍后重试。";
	} finally {
		busy.value = false;
	}
}

onMounted(load);
onBeforeUnmount(() => controller.abort());
</script>

<template>
	<section class="settings-panel">
		<header class="settings-panel-head">
			<div>
				<h1>图像生成</h1>
				<p>选择生图模型和默认分辨率。接口地址与 API Key 在 models.json 的 imageGen 节配置，经「同步」页拉取更新。</p>
			</div>
		</header>

		<div class="settings-form" data-settings-label="图像生成">
			<div class="settings-form-grid">
				<label class="settings-field settings-span-2">
					<span>生图模型</span>
					<select v-model="form.model" :disabled="busy || !saved || modelOptions.length === 0">
						<option value="" disabled>请选择生图模型</option>
						<option v-for="option in modelOptions" :key="option.id" :value="option.id">{{ option.label }}</option>
					</select>
				</label>
				<label class="settings-field">
					<span>默认尺寸 宽 × 高，留空由服务决定</span>
					<select v-if="!showCustom" v-model="form.size" :disabled="busy || !saved">
						<option value="">由服务决定</option>
						<option v-for="preset in presets" :key="preset" :value="preset">{{ preset }}</option>
					</select>
					<input v-else v-model="form.size" maxlength="64" spellcheck="false" placeholder="例如 1024x1024" :disabled="busy || !saved" />
					<button
						v-if="!showCustom && sizeInPresets"
						type="button"
						class="mm-link settings-self-link"
						:disabled="busy || !saved"
						@click="customSize = true"
					>
						改用自定义尺寸
					</button>
					<button v-else-if="showCustom" type="button" class="mm-link settings-self-link" :disabled="busy || !saved" @click="customSize = false">
						改用预设
					</button>
				</label>
			</div>
			<p v-if="saved && modelOptions.length === 0" class="settings-form-status">
				服务器 models.json 的 imageGen.models 还没有模型列表；同步一份带列表的配置后，这里会出现下拉框。
			</p>
			<p v-if="error" class="settings-form-status bad" role="alert">{{ error }}</p>
			<p v-else-if="status" class="settings-form-status">{{ status }}</p>
			<div class="settings-form-actions">
				<button type="button" class="settings-btn primary" :disabled="!saved || !dirty || busy" @click="save">
					{{ busy ? "保存中…" : "保存设置" }}
				</button>
				<button type="button" class="settings-btn ghost" :disabled="busy" @click="load">重新载入</button>
			</div>
		</div>
	</section>
</template>
