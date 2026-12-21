<script setup>
import { computed, onBeforeUnmount, onMounted, reactive, ref, watch } from "vue";
import { api } from "./bridge.js";

const presets = ["1024x1024", "1536x1024", "1024x1536", "auto"];
const saved = ref(null);
const form = reactive({ endpoint: "", model: "", size: "", apiKey: "" });
const customSize = ref(false);
const showCustom = computed(() => customSize.value);
const sizeInPresets = computed(() => !form.size.trim() || presets.includes(form.size.trim()));
// 载入/撤销后，若已保存尺寸不是预设项，则自动切到自定义输入，避免下拉丢失该值。
watch(() => saved.value, () => { customSize.value = Boolean(form.size.trim()) && !presets.includes(form.size.trim()); });
const busy = ref(false);
const error = ref("");
const status = ref("");
const controller = new AbortController();
const fields = ["endpoint", "model", "size"];
const dirty = computed(() => saved.value && (Boolean(form.apiKey.trim()) ||
	fields.some(key => form[key].trim() !== saved.value[key])));
const changedEndpoint = computed(() => saved.value?.hasKey &&
	form.endpoint.trim().replace(/\/+$/, "") !== saved.value.endpoint);

function allowLeave() {
	if (busy.value && saved.value) return false;
	return !dirty.value || window.confirm("放弃尚未保存的图像生成配置？");
}
defineExpose({ allowLeave, reload: () => request() });

function clearFeedback() {
	error.value = "";
	status.value = "";
}

function reset() {
	Object.assign(form, { endpoint: saved.value.endpoint, model: saved.value.model, size: saved.value.size, apiKey: "" });
	clearFeedback();
}

async function request(patch) {
	if (busy.value) return;
	busy.value = true;
	clearFeedback();
	try {
		const response = await fetch(api("image-gen/config"), {
			signal: controller.signal,
			...(patch && { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(patch) }),
		});
		if (!response.ok) {
			error.value = response.status === 404 ? "请先在终端重新加载 WebUI 扩展，再打开设置。" :
				response.status === 400 ? await response.text() : "无法读写图像生成配置，请检查连接和文件权限。";
			return;
		}
		saved.value = await response.json();
		reset();
		if (patch) {
			status.value = patch.clearKey ? "已移除密钥。" : saved.value.hasKey && saved.value.endpoint
				? "已保存，下次生成图片时生效。"
				: "已保存。生成图片前还需配置接口地址和 API Key。";
		}
	} catch {
		if (!controller.signal.aborted) error.value = "无法连接 Nife，请稍后重试。";
	} finally {
		busy.value = false;
	}
}

function save() {
	if (!saved.value || !dirty.value || busy.value) return;
	const patch = { expectedEndpoint: saved.value.endpoint };
	for (const key of fields) {
		if (form[key].trim() !== saved.value[key]) patch[key] = form[key].trim();
	}
	if (form.apiKey.trim()) patch.apiKey = form.apiKey.trim();
	void request(patch);
}

function removeKey() {
	if (!saved.value || busy.value || !window.confirm("移除已保存的图像 API Key？所有项目将暂停使用此密钥。")) return;
	void request({ clearKey: true, expectedEndpoint: saved.value.endpoint });
}

onMounted(() => request());
onBeforeUnmount(() => controller.abort());
</script>

<template>
	<section class="settings-panel" data-settings-label="图像生成">
		<header class="settings-panel-head">
			<div>
				<h1>图像生成</h1>
				<p>配置 <code>image_gen</code> 使用的 OpenAI 兼容接口。终端和本机 Work 对话共用这些设置。</p>
			</div>
		</header>
		<form v-if="saved" class="settings-form" autocomplete="off" @submit.prevent="save" @input="clearFeedback">
			<fieldset :disabled="busy" class="settings-form-grid image-config-fields">
				<label class="settings-field settings-span-2">
					<span>接口地址 <em>Endpoint URL</em></span>
					<input v-model="form.endpoint" type="url" maxlength="2048" spellcheck="false" placeholder="https://api.openai.com/v1" />
				</label>
				<label class="settings-field settings-span-2">
					<span>API Key <em>{{ changedEndpoint ? "请为新接口填写密钥" : saved.hasKey ? "已保存，留空保留原密钥" : "未配置" }}</em></span>
					<input v-model="form.apiKey" type="password" autocomplete="new-password" maxlength="8192" spellcheck="false"
						:placeholder="saved.hasKey ? '输入新密钥以替换' : '输入图像服务的 API Key'" />
				</label>
				<label class="settings-field">
					<span>图像模型 <em>可选</em></span>
					<input v-model="form.model" maxlength="256" spellcheck="false" placeholder="例如 gpt-image-1" />
				</label>
				<label class="settings-field">
					<span>默认尺寸 <em>宽 × 高，留空由服务决定</em></span>
					<select v-if="!showCustom" v-model="form.size">
						<option value="">留空，由服务决定</option>
						<option v-for="size in presets" :key="size" :value="size">{{ size }}</option>
						<option v-if="!sizeInPresets" :value="form.size">{{ form.size }}（自定义）</option>
					</select>
					<input v-else v-model="form.size" maxlength="64" spellcheck="false" placeholder="例如 1024x1024" />
					<button v-if="showCustom" class="size-mode-toggle" type="button" @click="customSize = false">改用预设</button>
					<button v-else class="size-mode-toggle" type="button" @click="customSize = true">自定义尺寸</button>
				</label>
			</fieldset>
			<p v-if="changedEndpoint && !form.apiKey.trim()" class="settings-form-status">更换接口时需重新输入密钥，原密钥不会转发到新地址。</p>
			<div class="settings-form-actions image-config-actions">
				<button class="settings-btn primary" type="submit" :disabled="busy || !dirty">{{ busy ? "保存中…" : "保存设置" }}</button>
				<button v-if="dirty" class="settings-btn" type="button" :disabled="busy" @click="reset">撤销修改</button>
				<button v-if="saved.hasKey && !dirty" class="settings-btn ghost" type="button" :disabled="busy" @click="removeKey">移除密钥</button>
			</div>
			<p v-if="status" class="settings-form-status" role="status">{{ status }}</p>
			<p class="settings-form-note">
				<svg viewBox="0 0 20 20" aria-hidden="true"><circle cx="10" cy="10" r="7.5"/><path d="M10 9.3v3.4"/><circle cx="10" cy="6.7" r=".6" fill="currentColor" stroke="none"/></svg>
				<span>配置自动存入 <code>image-gen.json</code>，生成的图片统一保存到项目目录下的 <code>.gen/image/</code>，无需手动整理。</span>
			</p>
		</form>
		<p v-else-if="busy" class="settings-loading" role="status">正在读取图像生成配置…</p>
		<p v-if="error" class="settings-form-status bad" role="alert">{{ error }}</p>
		<div v-if="error" class="settings-form-actions">
			<button type="button" class="settings-btn" @click="allowLeave() && request()">重新载入</button>
		</div>
	</section>
</template>

<style scoped>
.image-config-fields {
	min-width: 0;
	margin: 0;
	padding: 0;
	border: 0;
}
.image-config-actions { flex-wrap: wrap; }
.size-mode-toggle {
	margin-top: 6px;
	padding: 0;
	border: 0;
	background: none;
	color: var(--text-muted, #8b8b8b);
	font-size: 12px;
	cursor: pointer;
	align-self: flex-start;
}
.size-mode-toggle:hover { color: var(--text, #ddd); }
</style>
