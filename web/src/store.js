import { createDraft, hasDraftContent, moveInput, prepareDraft } from "./draft.js";
import { computed, nextTick, reactive, reactiveSet, ref, shallowRef, triggerRef, watch } from "./reactivity.js";
import { api, base, passwordGate, sessionFile, sessionSid, setSessionSid, uploadFile } from "./bridge.js";
import { createConversations, observeAbort, sendHead } from "./conversations.js";
import { blobToBase64, imageFileName, previewImage } from "./images.js";
import { audioOf, blocksOf, dataUrl, imagesOf, textOf } from "./message-utils.js";
import { closeViewer, openViewer, viewerImage } from "./image-viewer.js";
import { snapshotImageJobs, updateImageJobs } from "./image-jobs.js";
import { IMAGE_MAX_COUNT, asImageFile, expandPastes, imageFiles, imageFromLink, imageLinkOf, imageProblem, pasteMarker, readClipboard } from "./paste.js";
import { metaOf, previewOf, promptTextOf, queueProblem } from "./queue.js";
export { metaOf, previewOf };
import { groupItems, isProcessBlock, isProcessItem, stepLabel } from "./transcript.js";
import { VoiceClient, cancelVoiceBeacon } from "./voice.js";
import { INLINE_MAX_CHARS, INLINE_TOTAL_CHARS, inlineTextOf } from "./inline.js";
import { formatBytes, splitAttachments } from "./files.js";

/* ------------------------------------------------------------------ shared DOM refs */
export const dom = {
	transcript: null,
	transcriptBody: null,
	inputEl: null,
	composerBox: null,
	fileInput: null,
	railList: null,
	settingsContentEl: null,
	settingsSearchEl: null,
	searchInput: null,
	searchBody: null,
	newInput: null,
	modelhubPasswordInput: null,
	dialogCard: null,
};

const refs = {
	settingsContentEl: () => dom.settingsContentEl,
	settingsSearchEl: () => dom.settingsSearchEl,
	searchInput: () => dom.searchInput,
	searchBody: () => dom.searchBody,
	modelhubPasswordInput: () => dom.modelhubPasswordInput,
	dialogCard: () => dom.dialogCard,
	railList: () => dom.railList,
};

/* ------------------------------------------------------------------ session core */
export const messages = shallowRef([]);
export const loadedFrom = ref(0);
export const live = ref(null);
export const streaming = ref(false);
export const imageJobs = shallowRef([]);
export const online = ref(false);
export const state = ref(reactive({
	name: "",
	sessionId: "",
	cwd: "",
	model: null,
	thinkingLevel: "",
	s3Upload: false,
}));
export const switching = ref(false);
export const connectionError = ref("");

export const coldHint = computed(() => {
	if (state.value.runtime !== false || (state.value.slots ?? 1) > 0) return "";
	const slots = Math.max(0, Number(state.value.maxSlots ?? 5) - Number(state.value.slots ?? 0));
	return `后台已经有 ${slots} 个对话在运行，停一个后才能在这里发送（阅读不受影响）`;
});

const conversations = createConversations();
export const activeConversation = conversations.active;
const { field } = conversations;

/* ------------------------------------------------------------------ tunnel / services */
export const localHost = ["127.0.0.1", "localhost", "::1", "[::1]"].includes(location.hostname);
export const connecting = ref(false);
export const tunnelMenu = ref(false);
export const tunnelPending = computed(() => Boolean(state.value.tunnel?.pending) || connecting.value);
export const pageTunnel = computed(() => Boolean(state.value.tunnel?.url));
export const tunnelTitle = computed(() => {
	if (tunnelPending.value) return "端口发布：等待邮件确认";
	return pageTunnel.value ? "端口发布（本页面已公开）" : "端口发布";
});
export const pageAction = computed(() => {
	if (tunnelPending.value) return "等待确认…";
	if (!pageTunnel.value) return "发布";
	return localHost ? "打开" : "断开";
});
const portRows = computed(() => state.value.ports ?? []);
export const serverRows = computed(() => portRows.value.filter((row) => row.kind === "server"));
export const customRows = computed(() => portRows.value.filter((row) => row.kind === "custom"));
export const serviceBusy = ref(0);
const knownServices = new Set();
let servicesReady = false;

function noteServices(list) {
	const ports = (list ?? []).filter((service) => !knownServices.has(service.port));
	for (const service of ports) knownServices.add(service.port);
	if (!servicesReady) return;
	for (const service of ports) {
		const label = service.cmd ? `${service.cmd} on 127.0.0.1:${service.port}` : `127.0.0.1:${service.port}`;
		showNotice(`Nife 已启动 ${label}，可从侧栏发布`);
	}
}

export async function publishService(service) {
	if (serviceBusy.value) return;
	serviceBusy.value = service.port;
	try {
		const response = await fetch(api("tunnel"), {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({ action: "up", port: service.port }),
		});
		if (!response.ok) {
			showNotice((await response.text()).slice(0, 200) || "发布失败");
			return;
		}
		const { tunnel, ports } = await response.json();
		state.value.tunnel = tunnel;
		state.value.ports = ports;
		const url = ports?.find((row) => row.port === service.port)?.url ?? "";
		if (url) showNotice(`127.0.0.1:${service.port} -> ${url}`);
		else if (tunnel?.pending) showNotice("等待邮件确认");
	} catch {
		showNotice("发布失败");
	} finally {
		serviceBusy.value = 0;
	}
}

export const manualValue = ref("");
export const manualBusy = ref(false);

export async function publishManual() {
	const text = manualValue.value.trim();
	if (!text || manualBusy.value) return;
	const match = /^(?:(127\.0\.0\.1|localhost):)?(\d{1,5})$/.exec(text);
	const port = match ? Number(match[2]) : 0;
	if (!port || port > 65535) {
		showNotice("请输入端口号，例如 3000，或 127.0.0.1:3000");
		return;
	}
	manualBusy.value = true;
	try {
		const response = await fetch(api("tunnel"), {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({ action: "up", port }),
		});
		if (!response.ok) {
			showNotice((await response.text()).slice(0, 200) || "发布失败");
			return;
		}
		const { tunnel, ports } = await response.json();
		state.value.tunnel = tunnel;
		state.value.ports = ports;
		manualValue.value = "";
		const url = ports?.find((row) => row.port === port)?.url ?? "";
		if (url) showNotice(`127.0.0.1:${port} -> ${url}`);
		else if (tunnel?.pending) showNotice("等待邮件确认");
	} catch {
		showNotice("发布失败");
	} finally {
		manualBusy.value = false;
	}
}

export async function unpublishService(service) {
	if (serviceBusy.value) return;
	serviceBusy.value = service.port;
	try {
		const response = await fetch(api("tunnel"), {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({ action: "down", port: service.port }),
		});
		if (!response.ok) {
			showNotice((await response.text()).slice(0, 200) || "取消发布失败");
		} else {
			const payload = await response.json();
			state.value.tunnel = payload.tunnel;
			state.value.ports = payload.ports;
		}
	} catch {
		showNotice("取消发布失败");
	} finally {
		serviceBusy.value = 0;
	}
}

export async function toggleTunnel() {
	const tunnel = state.value.tunnel;
	if (tunnel?.url) {
		if (localHost) {
			location.href = tunnel.url;
			return;
		}
		tunnelMenu.value = false;
		void fetch(api("tunnel"), {
			method: "POST",
			keepalive: true,
			headers: { "content-type": "application/json" },
			body: JSON.stringify({ action: "down" }),
		}).catch(() => {});
		location.href = `${tunnel.localUrl}&tunnel=off`;
		return;
	}
	if (tunnelPending.value) return;
	connecting.value = true;
	try {
		const response = await fetch(api("tunnel"), {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({ action: "up" }),
		});
		if (!response.ok) {
			showNotice((await response.text()).slice(0, 200) || "发布失败");
			connecting.value = false;
			return;
		}
		const { tunnel: next } = await response.json();
		if (next?.url) {
			location.href = next.url;
			return;
		}
		showNotice("等待邮件确认");
	} catch {
		showNotice("发布失败");
		connecting.value = false;
	}
}

watch(() => state.value.tunnel?.url, (url) => {
	if (url && connecting.value) location.href = url;
});

async function finishTunnelDisconnect() {
	const params = new URLSearchParams(location.search);
	if (params.get("tunnel") !== "off") return;
	params.delete("tunnel");
	const query = params.toString();
	history.replaceState(null, "", `${location.pathname}${query ? `?${query}` : ""}`);
	await postDetailed("tunnel", { action: "down" });
	await loadState();
}

/* ------------------------------------------------------------------ context menus (theme-ui ContextMenuView) */
export const contextMenu = ref(null); // { x, y, nodes }

export function openContextMenu(event, nodes) {
	const x = event.clientX ?? 0;
	const y = event.clientY ?? 0;
	contextMenu.value = { x, y, nodes };
}

export function closeContextMenu() {
	contextMenu.value = null;
}

/* ------------------------------------------------------------------ new-session workspace picker */
export const freshSession = field("fresh");
export const workspaceMenu = ref(false);
export const newCwd = ref("");
export const newBusy = ref(false);
export const newError = ref("");
export const hostRows = ref([]);
export const hostAlias = ref("");
export const hostsLoaded = ref(false);
export const hostTab = ref("local");
export const deviceForm = ref(null);
export const deviceDraft = reactive({ alias: "", host: "", user: "", port: "", identity: "", proxyJump: "", password: "" });
export const deviceStatus = ref("");
export const deviceBad = ref(false);
export const deviceBusy = ref(false);
export const hostTesting = ref("");
export const hostTestText = reactive({});
export const browseDir = ref("");
export const browseParent = ref(null);
export const browseHome = ref("");
export const browseDirs = ref([]);
export const browseBusy = ref(false);
export const browseError = ref("");
export const projectRoot = ref("");
export const projectDirs = ref([]);
export const deleteQueue = ref([]);
export const deleteWorkspace = ref(null);
export const deleting = ref(false);
export const renaming = ref("");
export const renameText = ref("");
export const pinnedPaths = ref([]);
export const pinnedRows = ref([]);
export const selecting = ref(false);
export const selectedPaths = ref([]);
export const compacting = field("compacting");
export const queue = field("queue");
export const queuePaused = field("paused");
let queueSeq = 0;
export const draining = computed(() => activeConversation.value.sending !== null);
export const turnPending = field("pending");
export const menu = ref(null); // 'model' | 'approval'
export const modelQuery = ref("");
export const thinkingDraft = ref(null);

/* ------------------------------------------------------------------ settings */
export const SETTINGS_KEY = "nife-webui.settings.v1";
export const DEFAULT_SETTINGS = {
	theme: "dark",
	texture: true,
	ornament: true,
	petPosition: null,
	petMobilePosition: null,
	accent: "#6b8fe8",
	density: "comfortable",
	reduceMotion: false,
	sendKey: "enter",
	showStats: "always",
	autoScroll: true,
	explainCommands: true,
	approvalMode: "full",
	shortcutsEnabled: true,
};

function readStoredSettings() {
	try {
		const raw = JSON.parse(localStorage.getItem(SETTINGS_KEY) || "{}");
		const stored = raw && typeof raw === "object" ? { ...raw } : {};
		delete stored.fontSize;
		if (stored.approvalMode !== "full" && stored.approvalMode !== "auto" && stored.approvalMode !== "strict") {
			delete stored.approvalMode;
		}
		if (typeof stored.shortcutsEnabled !== "boolean") delete stored.shortcutsEnabled;
		return { ...DEFAULT_SETTINGS, ...stored };
	} catch {
		return { ...DEFAULT_SETTINGS };
	}
}

export const appSettings = reactive(readStoredSettings());
export const settingsOpen = ref(false);
export const settingsTab = ref("general");
export const updateBusy = ref(false);
export const codemodeBusy = ref(false);
export const loggingOut = ref(false);
export const settingsQuery = ref("");
// Dirty-state guards exposed by settings panes (image / tts): key -> () => boolean
export const leaveGuards = { images: null, tts: null };
export let updateNotified = false;

export const APPROVAL_MODES = [
	{ value: "full", label: "完全权限", desc: "所有操作直接执行。" },
	{ value: "auto", label: "替我审批", desc: "有风险的操作先自动审核。" },
	{ value: "strict", label: "严格审批", desc: "每次操作都需要你确认。" },
];
export const ACCENTS = [
	{ value: "#6b8fe8", label: "蓝色" },
	{ value: "#17b88b", label: "薄荷" },
	{ value: "#c084fc", label: "紫罗兰" },
	{ value: "#f59e0b", label: "琥珀" },
	{ value: "#f2777a", label: "珊瑚" },
	{ value: "#9a9da3", label: "石墨灰" },
];
export const settingsTabs = [
	{ id: "general", label: "通用", group: "", icon: "gear", keywords: "appearance theme accent density font motion 外观 主题 强调色 密度 动效" },
	{ id: "chat", label: "对话", group: "", icon: "chat", keywords: "composer send shortcut scroll stats 输入框 发送 快捷键 滚动 统计" },
	{ id: "shortcuts", label: "快捷键", group: "", icon: "keyboard", keywords: "shortcut keybinding keyboard shift tab ctrl model thinking mode work chat 快捷键 键盘 按键 思考强度 切换模型 工作模式" },
	{ id: "voice", label: "语音", group: "", icon: "mic", keywords: "voice input speech microphone 语音 输入 识别 麦克风" },
	{ id: "images", label: "图像生成", group: "", icon: "image", keywords: "生图模型 图像模型 默认分辨率 下拉选择 image generation model resolution size image_gen" },
	{ id: "tts", label: "文字转语音", group: "", icon: "speaker", keywords: "tts text to speech voice model format speed reference preview play synthesize 文字转语音 合成 试听 播放 语音 模型 格式 语速 参考 克隆" },
	{ id: "files", label: "文件存储", group: "", icon: "database", keywords: "s3 file storage upload bucket object url base64 文件 存储 上传 桶 对象 直链 模型下载" },
	{ id: "models", label: "模型", group: "工作区", icon: "cube", keywords: "providers endpoints api keys catalog models.json 供应商 接口 密钥 目录" },
	{ id: "sync", label: "同步", group: "工作区", icon: "sync", keywords: "modelhub sync 远程同步 同步全部 服务器 账号 密码 models.json image-gen voice-input tts tts-voices 图像生成 语音 音色" },
	{ id: "devices", label: "设备", group: "工作区", icon: "terminal", keywords: "ssh remote hosts server 远程 主机 服务器" },
	{ id: "about", label: "关于", group: "", icon: "info", keywords: "version paths machine build 版本 路径 机器 构建" },
];
export const settingsNavGroups = computed(() => {
	const groups = [];
	for (const tab of settingsTabs) {
		let group = groups.find((entry) => entry.label === tab.group);
		if (!group) {
			group = { label: tab.group, tabs: [] };
			groups.push(group);
		}
		group.tabs.push(tab);
	}
	return groups;
});
export const settingsTabLabel = (id) => settingsTabs.find((tab) => tab.id === id)?.label ?? id;

const SETTINGS_INDEX = [
	{ tab: "general", label: "涂鸦背景", keywords: "texture doodle wallpaper 背景 壁纸 纹理" },
	{ tab: "general", label: "常驻宠物", keywords: "ornament mascot naigai cat pet 吉祥物 奶盖 英短 乳白 小猫 输入框装饰 互动 归位" },
	{ tab: "general", label: "主题", keywords: "theme dark light system appearance color 深色 浅色 系统 外观 颜色" },
	{ tab: "general", label: "退出登录", keywords: "logout sign out password access 退出 登录 密码 访问" },
	{ tab: "general", label: "强调色", keywords: "accent color highlight 颜色 高亮" },
	{ tab: "general", label: "界面密度", keywords: "density compact comfortable spacing 紧凑 舒适 间距" },
	{ tab: "general", label: "减少动态效果", keywords: "motion animation accessibility 动效 动画 无障碍" },
	{ tab: "chat", label: "发送快捷键", keywords: "send shortcut enter ctrl enter keyboard 回车 快捷键" },
	{ tab: "chat", label: "自动滚动", keywords: "auto scroll follow transcript 滚动 跟随" },
	{ tab: "chat", label: "命令说明", keywords: "command explanations worker tool call explain narration 工具 调用 说明" },
	{ tab: "chat", label: "用量统计", keywords: "usage stats tokens context cache hit rate price cost 用量 token 上下文 缓存 花费" },
	{ tab: "shortcuts", label: "快捷键", keywords: "shortcut keybinding keyboard shift tab ctrl m l 快捷键 键盘 按键 思考强度 切换模型 工作模式 启用" },
	{ tab: "voice", label: "语音输入模型", keywords: "voice input speech microphone omni 语音 输入 识别 麦克风" },
	{ tab: "images", label: "图像生成", keywords: "生图模型 图像模型 默认分辨率 下拉选择 image generation model resolution size image_gen 图片生成" },
	{ tab: "tts", label: "试听播放", keywords: "tts preview play synthesize audio 试听 播放 合成 语音" },
	{ tab: "tts", label: "合成设置", keywords: "tts voice model format speed reference clone 语音 模型 格式 语速 参考 克隆" },
	{ tab: "files", label: "S3 密钥", keywords: "s3 access key secret credentials 密钥 访问 签名" },
	{ tab: "files", label: "保留与限额", keywords: "s3 ttl retention max size days mb 保留 天数 上限 清理" },
	{ tab: "models", label: "添加模型", action: "add-model", keywords: "new model create 新建 创建" },
	{ tab: "models", label: "添加供应商", action: "add-provider", keywords: "new provider endpoint 新建 接口" },
	{ tab: "models", label: "models.json", keywords: "path file reload 路径 文件 重新载入" },
	{ tab: "sync", label: "远程同步", keywords: "modelhub sync 拉取 远程 服务器 同步 账号 密码 models.json image-gen voice-input tts tts-voices 音色" },
	{ tab: "sync", label: "同步全部配置", keywords: "sync all models image voice voice-input tts tts-voices 图像生成 语音 模型 音色" },
	{ tab: "devices", label: "添加 SSH 设备", action: "add-device", keywords: "new device host ssh 新建 主机" },
	{ tab: "devices", label: "SSH 设备", keywords: "ssh devices remote hosts keys password 远程 主机 密钥 密码" },
	{ tab: "about", label: "版本", keywords: "version build release 构建 发布" },
	{ tab: "about", label: "路径", keywords: "paths models.json sessions agent directory 目录 会话" },
];

export const settingsSearchRows = computed(() => {
	const rows = SETTINGS_INDEX.filter((row) => row.label !== "退出登录" || state.value.auth === "password");
	for (const model of state.value.models ?? []) {
		rows.push({
			tab: "models",
			label: model.name || model.id,
			hint: model.provider,
			provider: model.provider,
			keywords: `${model.id} ${model.provider}`,
		});
	}
	for (const provider of modelManager.value?.providers ?? []) {
		rows.push({
			tab: "models",
			label: provider.id,
			hint: provider.baseUrl || "provider",
			provider: provider.id,
			keywords: `provider ${provider.id} ${provider.baseUrl ?? ""}`,
		});
	}
	for (const host of hostRows.value) {
		rows.push({
			tab: "devices",
			label: host.alias,
			hint: `${host.user ? `${host.user}@` : ""}${host.host}`,
			keywords: `ssh ${host.alias} ${host.host}`,
		});
	}
	return rows;
});

export const settingsSearchGroups = computed(() => {
	const query = settingsQuery.value.trim().toLowerCase();
	if (!query) return null;
	const groups = new Map();
	for (const row of settingsSearchRows.value) {
		const hay = `${row.label} ${row.hint ?? ""} ${row.keywords ?? ""}`.toLowerCase();
		if (!hay.includes(query)) continue;
		if (!groups.has(row.tab)) groups.set(row.tab, []);
		const list = groups.get(row.tab);
		if (list.length < 12) list.push(row);
	}
	return [...groups].map(([tab, rows]) => ({ tab, label: settingsTabLabel(tab), rows }));
});

export function applyAppSettings() {
	const root = document.documentElement;
	const systemLight = typeof matchMedia === "function" && matchMedia("(prefers-color-scheme: light)").matches;
	const theme = appSettings.theme === "system" ? (systemLight ? "light" : "dark") : appSettings.theme;
	root.dataset.mode = theme === "light" ? "light" : "dark";
	root.dataset.density = appSettings.density;
	root.dataset.reduceMotion = appSettings.reduceMotion ? "true" : "false";
	root.style.setProperty("--primary", appSettings.accent);
	root.style.setProperty("--ring", appSettings.accent);
}

function saveAppSettings() {
	try {
		localStorage.setItem(SETTINGS_KEY, JSON.stringify(appSettings));
	} catch {
		// private mode: the settings still apply to this tab
	}
}

watch(appSettings, () => {
	applyAppSettings();
	saveAppSettings();
}, { deep: true });
applyAppSettings();

/* ------------------------------------------------------------------ model manager state */
export const modelManager = ref(null);
export const modelManagerBusy = ref(false);
export const modelManagerError = ref("");
export const modelFilter = ref("");
export const modelProviderFilter = ref("");
export const modelForm = ref(null);
export const modelFormOriginal = ref("");
export const modelFormError = ref("");
export const modelFormDirty = computed(
	() => Boolean(modelForm.value) && JSON.stringify(modelForm.value) !== modelFormOriginal.value,
);
export function setModelForm(form) {
	modelForm.value = form;
	modelFormOriginal.value = form ? JSON.stringify(form) : "";
}
export const modelDelete = ref(null);
export const THINKING_LEVELS = ["off", "minimal", "low", "medium", "high", "xhigh", "max"];
export const thinkingLevelLabel = (level) => level.charAt(0).toUpperCase() + level.slice(1);
export const COMMON_APIS = ["openai-completions", "openai-responses", "anthropic-messages", "google-generative-ai"];
const COST_RATES = ["input", "output", "cacheRead", "cacheWrite"];

export const visibleModels = computed(() => {
	const query = modelFilter.value.trim().toLowerCase();
	const provider = modelProviderFilter.value;
	return (modelManager.value?.models ?? []).filter((row) => {
		if (provider && row.provider !== provider) return false;
		if (!query) return true;
		return (
			row.id.toLowerCase().includes(query) ||
			String(row.name ?? "").toLowerCase().includes(query) ||
			row.provider.toLowerCase().includes(query)
		);
	});
});

export const modelProviderRows = computed(() => {
	const counts = new Map();
	for (const row of modelManager.value?.models ?? []) counts.set(row.provider, (counts.get(row.provider) ?? 0) + 1);
	return (modelManager.value?.providers ?? [])
		.map((provider) => ({ ...provider, rows: counts.get(provider.id) ?? 0 }))
		.sort((left, right) => left.id.localeCompare(right.id));
});

export const modelGroups = computed(() => {
	const groups = new Map();
	for (const row of visibleModels.value) {
		if (!groups.has(row.provider)) groups.set(row.provider, []);
		groups.get(row.provider).push(row);
	}
	return [...groups.entries()]
		.sort(([left], [right]) => left.localeCompare(right))
		.map(([provider, rows]) => ({
			provider,
			rows: rows.sort((left, right) => String(left.name ?? left.id).localeCompare(String(right.name ?? right.id))),
			info: modelProviderRows.value.find((entry) => entry.id === provider) ?? null,
		}));
});

export const modelFormNeedsEndpoint = computed(() => {
	const form = modelForm.value;
	if (!form || form.mode !== "create") return false;
	return !(modelManager.value?.providers ?? []).some((provider) => provider.id === form.provider && provider.defined);
});

export const modelFormEndpoint = computed(() => {
	const form = modelForm.value;
	if (!form) return false;
	if (form.mode === "create") return true;
	return form.mode === "edit" && Boolean(form.canEditEndpoint);
});

export const modelFormBlockCount = computed(() => {
	const form = modelForm.value;
	if (!form || form.mode === "provider") return 0;
	return [
		form.compatText,
		form.samplingText,
		form.samplingLevelText,
		Object.values(form.levels ?? {}).some(Boolean),
		Object.values(form.limits ?? {}).some((value) => value !== "" && value !== undefined && value !== null),
		form.promptCache?.short !== "" || form.promptCache?.long !== "",
		(form.headers ?? []).length,
	].filter(Boolean).length;
});

export function jsonText(value) {
	return value === undefined || value === null ? "" : JSON.stringify(value, null, 2);
}

export function parseJsonObject(textValue, label) {
	const trimmed = (textValue ?? "").trim();
	if (!trimmed) return { value: null };
	let value;
	try {
		value = JSON.parse(trimmed);
	} catch (error) {
		return { error: `${label} is not valid JSON: ${error.message}` };
	}
	if (!value || typeof value !== "object" || Array.isArray(value)) return { error: `${label} must be a JSON object` };
	return { value };
}

export function readNumber(raw) {
	const textValue = typeof raw === "string" ? raw.trim() : raw;
	if (textValue === "" || textValue === undefined || textValue === null) return undefined;
	const value = Number(textValue);
	return Number.isFinite(value) ? value : undefined;
}

export function headersToRows(headers) {
	return Object.entries(headers ?? {}).map(([key, value]) => ({ key, value: String(value) }));
}

export function rowsToHeaders(rows) {
	const headers = {};
	for (const row of rows ?? []) {
		const key = String(row.key ?? "").trim();
		if (!key) continue;
		headers[key] = String(row.value ?? "");
	}
	return headers;
}

export function emptyModelForm(mode) {
	return {
		mode,
		provider: "",
		id: "",
		name: "",
		reasoning: false,
		input: ["text"],
		contextWindow: 128000,
		maxTokens: 16384,
		baseUrl: "",
		api: "",
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		tiers: [],
		levels: Object.fromEntries(THINKING_LEVELS.map((level) => [level, ""])),
		limits: {
			maxRequestBytes: "",
			maxPerMessage: "",
			maxPerRequest: "",
			maxWidth: "",
			maxHeight: "",
			maxBytes: "",
			jpegQuality: "",
		},
		promptCache: { short: "", long: "" },
		headers: [],
		compatText: "",
		samplingText: "",
		samplingLevelText: "",
		canEditEndpoint: true,
		endpointSource: "inherited",
		inheritedEndpoint: "",
		apiKey: "",
		hasKey: false,
		clearKey: false,
		oauth: "",
		authHeader: false,
		defined: true,
	};
}

export function startCreateModel() {
	const providers = modelManager.value?.providers ?? [];
	modelDelete.value = null;
	modelFormError.value = "";
	const form = emptyModelForm("create");
	form.provider = (providers.find((provider) => provider.defined) ?? providers[0])?.id ?? "";
	if (modelProviderFilter.value) form.provider = modelProviderFilter.value;
	setModelForm(form);
}

export function startEditModel(row) {
	modelDelete.value = null;
	modelFormError.value = "";
	const entry = (row.source === "models" ? row.entry : row.override) ?? {};
	const form = emptyModelForm("edit");
	form.provider = row.provider;
	form.id = row.id;
	form.name = entry.name ?? row.name ?? row.id;
	form.reasoning = entry.reasoning ?? Boolean(row.reasoning);
	form.input = Array.isArray(entry.input) && entry.input.length ? [...entry.input] : ["text"];
	form.contextWindow = entry.contextWindow ?? row.contextWindow;
	form.maxTokens = entry.maxTokens ?? row.maxTokens;
	form.baseUrl = entry.baseUrl ?? "";
	form.api = entry.api ?? "";
	form.cost = { ...row.cost };
	form.tiers = Array.isArray(entry.cost?.tiers) ? entry.cost.tiers.map((tier) => ({ ...tier })) : [];
	form.levels = Object.fromEntries(
		THINKING_LEVELS.map((level) => {
			const value = entry.thinkingLevelMap?.[level];
			return [level, value === undefined ? "" : value === null ? "null" : String(value)];
		}),
	);
	const images = entry.inputLimits?.images ?? {};
	form.limits = {
		maxRequestBytes: entry.inputLimits?.maxRequestBytes ?? "",
		maxPerMessage: images.maxPerMessage ?? "",
		maxPerRequest: images.maxPerRequest ?? "",
		maxWidth: images.resize?.maxWidth ?? "",
		maxHeight: images.resize?.maxHeight ?? "",
		maxBytes: images.resize?.maxBytes ?? "",
		jpegQuality: images.resize?.jpegQuality ?? "",
	};
	form.promptCache = { short: entry.promptCache?.short ?? "", long: entry.promptCache?.long ?? "" };
	form.headers = headersToRows(entry.headers);
	form.compatText = jsonText(entry.compat);
	form.samplingText = jsonText(entry.samplingParams);
	form.samplingLevelText = jsonText(entry.samplingParamsByThinkingLevel);
	form.canEditEndpoint = row.source === "models";
	form.endpointSource = row.endpointSource ?? "inherited";
	form.inheritedEndpoint = row.endpoint ?? "";
	setModelForm(form);
}

export function startEditProvider(provider) {
	const row =
		typeof provider === "string"
			? (modelProviderRows.value.find((entry) => entry.id === provider) ?? {
					id: provider,
					defined: true,
					hasKey: false,
					entry: {},
				})
			: provider;
	const entry = row.entry ?? {};
	modelDelete.value = null;
	modelFormError.value = "";
	const form = emptyModelForm("provider");
	form.provider = row.id;
	form.name = entry.name ?? "";
	form.baseUrl = entry.baseUrl ?? "";
	form.api = entry.api ?? "";
	form.oauth = entry.oauth === "radius" ? "radius" : "";
	form.authHeader = Boolean(entry.authHeader);
	form.headers = headersToRows(entry.headers);
	form.compatText = jsonText(entry.compat);
	form.hasKey = Boolean(row.hasKey);
	form.defined = row.defined !== false;
	setModelForm(form);
}

export function startCreateProvider() {
	const form = emptyModelForm("provider");
	form.provider = "";
	form.name = "";
	form.baseUrl = "";
	form.api = "openai-completions";
	form.defined = false;
	modelDelete.value = null;
	modelFormError.value = "";
	setModelForm(form);
}

export function cancelModelForm() {
	if (modelManagerBusy.value) return;
	if (modelFormDirty.value && !window.confirm("Discard unsaved changes?")) return;
	modelForm.value = null;
	modelFormOriginal.value = "";
	modelFormError.value = "";
}

export { COST_RATES };

export function readCost(form) {
	const cost = {};
	for (const key of COST_RATES) {
		const value = readNumber(form.cost?.[key]);
		if (value === undefined) {
			cost[key] = 0;
			continue;
		}
		if (value < 0) return { error: `Cost ${key} must be a number, at least 0` };
		cost[key] = value;
	}
	const tiers = [];
	for (const [index, tier] of (form.tiers ?? []).entries()) {
		const above = readNumber(tier.inputTokensAbove);
		if (above === undefined || above < 1) {
			return { error: `Tier ${index + 1}: tokens above must be a number, at least 1` };
		}
		const rates = { inputTokensAbove: Math.round(above) };
		for (const key of COST_RATES) {
			const value = readNumber(tier[key]) ?? 0;
			if (value < 0) return { error: `Tier ${index + 1}: ${key} must be a number, at least 0` };
			rates[key] = value;
		}
		tiers.push(rates);
	}
	cost.tiers = tiers;
	return { cost };
}

export function readModelBlocks(form) {
	const levels = {};
	for (const level of THINKING_LEVELS) {
		const raw = String(form.levels?.[level] ?? "").trim();
		if (!raw) continue;
		levels[level] = raw === "null" ? null : raw;
	}
	const limits = {};
	const maxRequestBytes = readNumber(form.limits?.maxRequestBytes);
	if (maxRequestBytes !== undefined) limits.maxRequestBytes = Math.round(maxRequestBytes);
	const images = {};
	const maxPerMessage = readNumber(form.limits?.maxPerMessage);
	if (maxPerMessage !== undefined) images.maxPerMessage = Math.round(maxPerMessage);
	const maxPerRequest = readNumber(form.limits?.maxPerRequest);
	if (maxPerRequest !== undefined) images.maxPerRequest = Math.round(maxPerRequest);
	const resize = {};
	const maxWidth = readNumber(form.limits?.maxWidth);
	if (maxWidth !== undefined) resize.maxWidth = Math.round(maxWidth);
	const maxHeight = readNumber(form.limits?.maxHeight);
	if (maxHeight !== undefined) resize.maxHeight = Math.round(maxHeight);
	const maxBytes = readNumber(form.limits?.maxBytes);
	if (maxBytes !== undefined) resize.maxBytes = Math.round(maxBytes);
	const jpegQuality = readNumber(form.limits?.jpegQuality);
	if (jpegQuality !== undefined) resize.jpegQuality = Math.round(jpegQuality);
	if (Object.keys(resize).length > 0) images.resize = resize;
	if (Object.keys(images).length > 0) limits.images = images;
	const promptCache = {};
	const short = readNumber(form.promptCache?.short);
	if (short !== undefined) promptCache.short = short;
	const long = readNumber(form.promptCache?.long);
	if (long !== undefined) promptCache.long = long;
	return { levels, limits, promptCache };
}

export async function saveModelForm() {
	const form = modelForm.value;
	if (!form || modelManagerBusy.value) return;
	modelFormError.value = "";
	if (form.mode === "provider") return saveProviderForm(form);
	if (form.mode === "create") {
		if (!String(form.provider ?? "").trim()) {
			modelFormError.value = "请选择供应商";
			return;
		}
		if (!String(form.id ?? "").trim()) {
			modelFormError.value = "请填写模型 ID";
			return;
		}
	}
	const contextWindow = readNumber(form.contextWindow);
	if (contextWindow === undefined || contextWindow < 1) {
		modelFormError.value = "上下文窗口必须是大于等于 1 的数值";
		return;
	}
	const maxTokens = readNumber(form.maxTokens);
	if (maxTokens === undefined || maxTokens < 1) {
		modelFormError.value = "最大输出 token 数必须是大于等于 1 的数值";
		return;
	}
	const { cost, error: costError } = readCost(form);
	if (costError) {
		modelFormError.value = costError;
		return;
	}
	const compat = parseJsonObject(form.compatText, "Compat");
	if (compat.error) {
		modelFormError.value = compat.error;
		return;
	}
	const sampling = parseJsonObject(form.samplingText, "Sampling params");
	if (sampling.error) {
		modelFormError.value = sampling.error;
		return;
	}
	const samplingLevel = parseJsonObject(form.samplingLevelText, "Sampling per thinking level");
	if (samplingLevel.error) {
		modelFormError.value = samplingLevel.error;
		return;
	}
	for (const level of Object.keys(samplingLevel.value ?? {})) {
		if (!THINKING_LEVELS.includes(level)) {
			modelFormError.value = `Unknown thinking level "${level}" in sampling per thinking level`;
			return;
		}
	}
	const fixed = readModelBlocks(form);
	modelManagerBusy.value = true;
	const fields = {
		name: form.name,
		reasoning: form.reasoning,
		input: form.input,
		contextWindow: Math.round(contextWindow),
		maxTokens: Math.round(maxTokens),
		cost,
		thinkingLevelMap: fixed.levels,
		inputLimits: fixed.limits,
		promptCache: fixed.promptCache,
		headers: rowsToHeaders(form.headers),
		compat: compat.value,
		samplingParams: sampling.value,
		samplingParamsByThinkingLevel: samplingLevel.value,
		...(modelFormEndpoint.value ? { baseUrl: form.baseUrl, api: form.api } : {}),
	};
	const result =
		form.mode === "create"
			? await postDetailed("models", {
					provider: form.provider,
					id: form.id,
					...fields,
					...(modelFormNeedsEndpoint.value ? { apiKey: form.apiKey } : {}),
				})
			: await postDetailed("models/update", { provider: form.provider, id: form.id, ...fields });
	modelManagerBusy.value = false;
	if (!result.ok) {
		modelFormError.value = result.message || "无法保存模型";
		return;
	}
	modelForm.value = null;
	modelFormOriginal.value = "";
	await loadModelManager();
	await loadState();
	showNotice(form.mode === "create" ? "已添加模型" : "已保存模型");
}

async function saveProviderForm(form) {
	if (!String(form.provider ?? "").trim()) {
		modelFormError.value = "请填写供应商 ID";
		return;
	}
	if (!form.defined) {
		if (!String(form.baseUrl ?? "").trim()) {
			modelFormError.value = "请填写新供应商的服务地址";
			return;
		}
		if (!String(form.api ?? "").trim()) {
			modelFormError.value = "请选择新供应商的 API 类型";
			return;
		}
	}
	const compat = parseJsonObject(form.compatText, "Compat");
	if (compat.error) {
		modelFormError.value = compat.error;
		return;
	}
	modelManagerBusy.value = true;
	const result = await postDetailed("models/provider", {
		provider: form.provider,
		create: !form.defined,
		name: form.name,
		baseUrl: form.baseUrl,
		api: form.api,
		oauth: form.oauth,
		authHeader: form.authHeader,
		headers: rowsToHeaders(form.headers),
		compat: compat.value,
		...(form.apiKey.trim() ? { apiKey: form.apiKey } : {}),
		...(form.clearKey ? { clearApiKey: true } : {}),
	});
	modelManagerBusy.value = false;
	if (!result.ok) {
		modelFormError.value = result.message || "无法保存供应商";
		return;
	}
	modelForm.value = null;
	modelFormOriginal.value = "";
	await loadModelManager();
	await loadState();
	showNotice("已保存供应商");
}

export function askDeleteModel(row) {
	modelForm.value = null;
	modelManagerError.value = "";
	modelDelete.value = { provider: row.provider, id: row.id, name: row.name ?? row.id };
}

export async function confirmDeleteModel() {
	const row = modelDelete.value;
	if (!row || modelManagerBusy.value) return;
	modelManagerBusy.value = true;
	const result = await postDetailed("models/delete", { provider: row.provider, id: row.id });
	modelManagerBusy.value = false;
	modelDelete.value = null;
	if (!result.ok) {
		modelManagerError.value = result.message || "无法删除模型";
		return;
	}
	await loadModelManager();
	await loadState();
	showNotice("模型已删除");
}

export async function openModelManager() {
	menu.value = null;
	modelManagerError.value = "";
	modelFilter.value = "";
	modelProviderFilter.value = "";
	settingsOpen.value = true;
	settingsTab.value = "models";
	void loadModelhubConfig();
	await loadModelManager();
}

export const modelRequests = ref(0);

export async function loadModelManager() {
	modelRequests.value++;
	modelManagerError.value = "";
	try {
		const response = await fetch(api("models"));
		if (!response.ok) {
			modelManagerError.value = (await response.text()).slice(0, 200) || "无法读取模型列表";
			return;
		}
		modelManager.value = await response.json();
	} catch {
		modelManagerError.value = "无法读取模型列表，请检查连接后重试";
	} finally {
		modelRequests.value--;
	}
}

export function closeModelManager() {
	closeSettings();
}

/* ------------------------------------------------------------------ modelhub sync */
export const modelhubConfig = reactive({ url: "", username: "", password: "", hasPassword: false, lastSync: {}, effectiveUrl: "", fromEnv: false });
const MODELHUB_LABELS = { models: "模型配置", "image-gen": "图像生成", "voice-input": "语音输入", tts: "文字转语音", "tts-voices": "音色" };
export const modelhubLoaded = ref(false);
export const modelhubBusy = ref(false);
export const modelhubError = ref("");
export const modelhubMessage = ref("");
export const modelhubEditing = ref(false);
export const modelhubFormVisible = computed(
	() =>
		modelhubEditing.value ||
		!modelhubConfig.hasPassword ||
		!modelhubConfig.username.trim() ||
		!(modelhubConfig.url.trim() || modelhubConfig.effectiveUrl),
);
export const modelhubLastSync = computed(() => {
	const records = Object.values(modelhubConfig.lastSync ?? {});
	return records.length ? records.reduce((best, item) => (String(item.at) > String(best.at) ? item : best)) : null;
});

export function applyModelhubConfig(data) {
	modelhubConfig.url = typeof data?.url === "string" ? data.url : "";
	modelhubConfig.username = typeof data?.username === "string" ? data.username : "";
	modelhubConfig.password = "";
	modelhubConfig.hasPassword = Boolean(data?.hasPassword);
	modelhubConfig.lastSync = data?.lastSync && typeof data.lastSync === "object" && !Array.isArray(data.lastSync) ? data.lastSync : {};
	modelhubConfig.effectiveUrl = typeof data?.effectiveUrl === "string" ? data.effectiveUrl : "";
	modelhubConfig.fromEnv = Boolean(data?.fromEnv);
}
export async function loadModelhubConfig() {
	try {
		const response = await fetch(api("modelhub"));
		if (!response.ok) throw new Error((await response.text()).slice(0, 200) || "could not load modelhub settings");
		applyModelhubConfig(await response.json());
		modelhubLoaded.value = true;
	} catch (error) {
		modelhubError.value = error instanceof Error ? error.message : "could not load modelhub settings";
	}
}
export async function saveModelhubSettings({ silent = false } = {}) {
	if (modelhubBusy.value) return false;
	modelhubBusy.value = true;
	modelhubError.value = "";
	modelhubMessage.value = "";
	const body = { url: modelhubConfig.url.trim(), username: modelhubConfig.username.trim() };
	if (modelhubConfig.password.trim()) body.password = modelhubConfig.password.trim();
	try {
		const response = await fetch(api("modelhub"), {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify(body),
		});
		if (!response.ok) throw new Error((await response.text()).slice(0, 240) || "could not save modelhub settings");
		applyModelhubConfig(await response.json());
		modelhubLoaded.value = true;
		if (!silent) showNotice("远程同步设置已保存");
		return true;
	} catch (error) {
		modelhubError.value = error instanceof Error ? error.message : "could not save modelhub settings";
		return false;
	} finally {
		modelhubBusy.value = false;
	}
}

/* ------------------------------------------------------------------ S3 config */
export const s3Config = reactive({
	enabled: true,
	accessKey: "",
	secretKey: "",
	hasSecret: false,
	secretFromEnv: false,
	ttlDays: 7,
	maxMb: 256,
	modelUrls: false,
	endpointLocal: "",
	endpointPublic: "",
	buckets: [],
	upstream: { endpoint: "", bucket: "", region: "us-east-1", accessKey: "", secretKey: "", hasSecret: false, publicBase: "", active: false },
});
export const s3Busy = ref(false);
export const s3Error = ref("");
export const s3UpstreamPreview = computed(() => {
	const up = s3Config.upstream;
	const base = (up.publicBase || `${up.endpoint}/${up.bucket}`).replace(/\/+$/, "");
	return base ? `${base}/文件名` : "";
});

export function applyS3Config(data) {
	s3Config.enabled = Boolean(data?.enabled);
	s3Config.accessKey = typeof data?.accessKey === "string" ? data.accessKey : "";
	s3Config.secretKey = "";
	s3Config.hasSecret = Boolean(data?.hasSecret);
	s3Config.secretFromEnv = Boolean(data?.secretFromEnv);
	s3Config.ttlDays = Number.isFinite(Number(data?.ttlDays)) ? Number(data.ttlDays) : 7;
	s3Config.maxMb = Number.isFinite(Number(data?.maxMb)) ? Number(data.maxMb) : 256;
	s3Config.modelUrls = Boolean(data?.modelUrls);
	s3Config.endpointLocal = typeof data?.endpointLocal === "string" ? data.endpointLocal : "";
	s3Config.endpointPublic = typeof data?.endpointPublic === "string" ? data.endpointPublic : "";
	s3Config.buckets = Array.isArray(data?.buckets) ? data.buckets : [];
	const up = data?.upstream && typeof data.upstream === "object" ? data.upstream : null;
	s3Config.upstream.endpoint = typeof up?.endpoint === "string" ? up.endpoint : "";
	s3Config.upstream.bucket = typeof up?.bucket === "string" ? up.bucket : "";
	s3Config.upstream.region = typeof up?.region === "string" && up.region ? up.region : "us-east-1";
	s3Config.upstream.accessKey = typeof up?.accessKey === "string" ? up.accessKey : "";
	s3Config.upstream.secretKey = "";
	s3Config.upstream.hasSecret = Boolean(up?.hasSecret);
	s3Config.upstream.publicBase = typeof up?.publicBase === "string" ? up.publicBase : "";
	s3Config.upstream.active = Boolean(up?.active);
	state.value.s3Upload = Boolean(up?.active && s3Config.modelUrls);
}
export async function loadS3Config() {
	s3Error.value = "";
	try {
		const response = await fetch(api("s3/config"));
		if (!response.ok) throw new Error((await response.text()).slice(0, 200) || "could not load S3 settings");
		applyS3Config(await response.json());
	} catch (error) {
		s3Error.value = error instanceof Error ? error.message : "could not load S3 settings";
	}
}
export async function saveS3Settings() {
	if (s3Busy.value) return false;
	s3Busy.value = true;
	s3Error.value = "";
	const body = {
		accessKey: s3Config.accessKey.trim(),
		ttlDays: Number(s3Config.ttlDays),
		maxMb: Number(s3Config.maxMb),
		modelUrls: s3Config.modelUrls === true,
	};
	if (s3Config.secretKey.trim()) body.secretKey = s3Config.secretKey.trim();
	const upstream = {
		endpoint: s3Config.upstream.endpoint.trim(),
		bucket: s3Config.upstream.bucket.trim(),
		region: s3Config.upstream.region.trim(),
		accessKey: s3Config.upstream.accessKey.trim(),
		publicBase: s3Config.upstream.publicBase.trim(),
	};
	if (s3Config.upstream.secretKey.trim()) upstream.secretKey = s3Config.upstream.secretKey.trim();
	body.upstream = upstream;
	try {
		const response = await fetch(api("s3/config"), {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify(body),
		});
		if (!response.ok) throw new Error((await response.text()).slice(0, 240) || "could not save S3 settings");
		applyS3Config(await response.json());
		showNotice("文件存储设置已保存");
		return true;
	} catch (error) {
		s3Error.value = error instanceof Error ? error.message : "could not save S3 settings";
		return false;
	} finally {
		s3Busy.value = false;
	}
}

export async function syncModelhub() {
	if (modelhubBusy.value) return;
	if (!modelhubConfig.url.trim() && !modelhubConfig.effectiveUrl) {
		modelhubError.value = "请填写服务器地址";
		return;
	}
	if (!modelhubConfig.username.trim()) {
		modelhubError.value = "请填写账号";
		return;
	}
	if (!modelhubConfig.password.trim() && !modelhubConfig.hasPassword) {
		modelhubError.value = "请填写密码";
		refs.modelhubPasswordInput()?.focus();
		return;
	}
	if (!(await saveModelhubSettings({ silent: true }))) return;
	modelhubBusy.value = true;
	modelhubMessage.value = "";
	try {
		const response = await fetch(api("modelhub/sync"), { method: "POST", headers: { "content-type": "application/json" }, body: "{}" });
		if (!response.ok) {
			const message = (await response.text()).slice(0, 240) || "同步失败";
			if (response.status === 401) {
				modelhubEditing.value = true;
				modelhubError.value = "登录失败，请重新填写账号和密码后再次同步";
				await nextTick();
				refs.modelhubPasswordInput()?.focus();
			} else {
				if (message.includes("无法连接") || message.includes("请先填写")) modelhubEditing.value = true;
				modelhubError.value = message;
			}
			return;
		}
		const data = await response.json();
		modelhubEditing.value = false;
		const results = Array.isArray(data.results) ? data.results : [];
		const labelOf = (doc) => MODELHUB_LABELS[doc] ?? doc;
		const synced = results.filter((result) => result.status === "synced");
		const failed = results.filter((result) => result.status === "failed");
		if (failed.length > 0) {
			modelhubError.value = `部分同步失败：${failed.map((result) => `${labelOf(result.doc)}：${result.error}`).join("；")}`;
		} else if (synced.length > 0) {
			modelhubMessage.value = `已同步 ${synced.length} 项配置（${synced.map((result) => `${labelOf(result.doc)} v${result.version}`).join("、")}），旧文件已自动备份`;
		} else {
			modelhubMessage.value = "服务器上还没有发布任何配置";
		}
		await loadModelManager();
		await loadModelhubConfig();
		showNotice(failed.length > 0 ? "部分配置同步失败" : "已同步最新配置");
	} catch (error) {
		modelhubEditing.value = true;
		modelhubError.value = error instanceof Error ? error.message : "同步失败";
	} finally {
		modelhubBusy.value = false;
	}
}

/* ------------------------------------------------------------------ switching / leading */
export async function openSettings(tab = "general") {
	settingsOpen.value = true;
	settingsTab.value = tab;
	settingsQuery.value = "";
	menu.value = null;
	if (tab === "sync") void loadModelhubConfig();
	if (tab === "files") void loadS3Config();
	if (tab === "models") await openModelManager();
	else if (!modelManager.value) void loadModelManager();
	if (tab === "devices" && !hostsLoaded.value) await loadHosts({ force: true });
	else void loadHosts();
	await nextTick();
	refs.settingsContentEl()?.focus?.({ preventScroll: true });
}

/** Drop this browser's saved login and hand the reader back to the password gate. */
export async function logout() {
	if (loggingOut.value) return;
	loggingOut.value = true;
	try {
		await post("logout");
	} catch {
		// the bridge may already be gone; the gate asks for the password either way
	}
	location.replace(`${base}/`);
}

export function closeSettings() {
	if (modelManagerBusy.value || leaveGuards.images?.() === false || leaveGuards.tts?.() === false) return;
	if (modelForm.value && modelFormDirty.value && !window.confirm("Discard unsaved changes?")) return;
	settingsOpen.value = false;
	settingsTab.value = "general";
	settingsQuery.value = "";
	modelForm.value = null;
	modelFormOriginal.value = "";
	modelDelete.value = null;
	modelFormError.value = "";
	modelManagerError.value = "";
}

export async function switchSettingsTab(tab) {
	if ((tab !== "images" && leaveGuards.images?.() === false) || (tab !== "tts" && leaveGuards.tts?.() === false)) return;
	if (tab === "sync") void loadModelhubConfig();
	if (tab === "models") {
		if (!modelManager.value) await openModelManager();
		else void loadModelhubConfig();
	}
	if (tab === "devices" && !hostsLoaded.value) await loadHosts({ force: true });
	settingsTab.value = tab;
	settingsQuery.value = "";
	await nextTick();
	refs.settingsContentEl()?.scrollTo?.({ top: 0 });
}

export async function openSettingsResult(row) {
	if ((row.tab !== "images" && leaveGuards.images?.() === false) || (row.tab !== "tts" && leaveGuards.tts?.() === false)) return;
	settingsQuery.value = "";
	if (row.tab === "models" && modelForm.value) {
		cancelModelForm();
		if (modelForm.value) return;
	}
	if (row.tab === "sync") void loadModelhubConfig();
	if (row.tab === "models") {
		if (!modelManager.value) await openModelManager();
		else void loadModelhubConfig();
	}
	if (row.tab === "devices" && !hostsLoaded.value) await loadHosts({ force: true });
	if (row.tab === "models") {
		modelFilter.value = "";
		modelProviderFilter.value = row.provider ?? "";
	}
	settingsTab.value = row.tab;
	await nextTick();
	if (row.action === "add-model") {
		startCreateModel();
		return;
	}
	if (row.action === "add-provider") {
		startCreateProvider();
		return;
	}
	if (row.action === "add-device") {
		startDeviceForm();
		return;
	}
	const escaped =
		typeof CSS !== "undefined" && typeof CSS.escape === "function"
			? CSS.escape(row.label)
			: String(row.label).replace(/["\\]/g, "\\$&");
	const target = refs.settingsContentEl()?.querySelector(`[data-settings-label="${escaped}"]`);
	if (target) {
		target.scrollIntoView({ block: "center", behavior: "smooth" });
		target.classList.add("settings-flash");
		window.setTimeout(() => target.classList.remove("settings-flash"), 1400);
	} else if (row.tab === "models") {
		modelFilter.value = row.label;
	}
}

export const emptySuggestions = computed(() =>
	composerMode.value === "chat"
		? [
			{ label: "解释概念", text: "请用简单的例子解释" },
			{ label: "比较方案", text: "请帮我比较以下方案的利弊：" },
			{ label: "整理思路", text: "帮我梳理一下这个问题：" },
		]
		: [
			{ label: "了解项目", text: "介绍这个项目的结构和主要模块。" },
			{ label: "排查问题", text: "检查这个项目中可能存在的问题，并说明修复方案。" },
			{ label: "补充测试", text: "为这个项目的核心功能补充测试。" },
		],
);

export function useSuggestion(value) {
	composerText.value = value;
	nextTick(() => {
		resize();
		dom.inputEl?.focus?.();
	});
}

/* ------------------------------------------------------------------ notice */
export const subagents = ref([]);
export const notice = ref("");
export const noticeStyle = ref({});
const NOTICE_MS = 3000;
let noticeTimer;

export function showNotice(message) {
	notice.value = message;
	const rect = dom.composerBox?.getBoundingClientRect() ?? null;
	noticeStyle.value = rect
		? {
				left: `${Math.round(rect.left + rect.width / 2)}px`,
				bottom: `${Math.round(window.innerHeight - (rect.top + rect.height / 2))}px`,
				"--rise": `-${Math.round(rect.height / 2 + 22)}px`,
			}
		: {};
	clearTimeout(noticeTimer);
	noticeTimer = setTimeout(() => (notice.value = ""), NOTICE_MS);
}

/* ------------------------------------------------------------------ voice input runtime */
const CJK_RE = /[\u2e80-\u9fff\uf900-\ufaff\u3040-\u30ff\uac00-\ud7af\uff00-\uffef]/;

function speechNeedsSpace(left, right) {
	if (!left || !right) return false;
	if (/\s$/.test(left) || /^\s/.test(right)) return false;
	const last = left[left.length - 1];
	const first = right[0];
	if (CJK_RE.test(last) || CJK_RE.test(first)) return false;
	if (/[.,!?;:)\]}]/.test(first)) return false;
	return true;
}
export function joinSpeech(left, right) {
	if (!left) return right;
	if (!right) return left;
	return speechNeedsSpace(left, right) ? `${left} ${right}` : `${left}${right}`;
}

export const voice = reactive({ state: "idle", partial: "", committed: "", elapsed: 0 });
const voiceClient = shallowRef(null);
let voiceSpan = null;
let voiceTimer = 0;
let voiceStartedAt = 0;

function voiceComposeText() {
	if (!voice.committed) return voice.partial;
	if (!voice.partial) return voice.committed;
	return speechNeedsSpace(voice.committed, voice.partial) ? `${voice.committed} ${voice.partial}` : `${voice.committed}${voice.partial}`;
}

function applyVoiceText() {
	const el = dom.inputEl;
	const current = composerText.value ?? "";
	if (!voiceSpan) voiceSpan = { start: el?.selectionStart ?? current.length, text: "" };
	const previous = voiceSpan.text;
	if (previous && current.slice(voiceSpan.start, voiceSpan.start + previous.length) !== previous) {
		const found = current.indexOf(previous);
		if (found >= 0) {
			voiceSpan.start = found;
		} else {
			voiceSpan = { start: el?.selectionStart ?? current.length, text: "" };
			voice.committed = "";
			voice.partial = "";
			nextTick(resize);
			return;
		}
	}
	const start = voiceSpan.start;
	const oldEnd = start + previous.length;
	const next = voiceComposeText();
	const before = current.slice(0, start);
	const after = current.slice(oldEnd);
	const selStart = el?.selectionStart ?? oldEnd;
	const selEnd = el?.selectionEnd ?? oldEnd;
	composerText.value = before + next + after;
	voiceSpan = { start, text: next };
	const delta = next.length - previous.length;
	const map = (pos) => {
		if (pos >= oldEnd) return pos + delta;
		if (pos > start) return start + next.length;
		return pos;
	};
	const caretStart = Math.max(0, map(selStart));
	const caretEnd = Math.max(0, map(selEnd));
	nextTick(() => {
		const node = dom.inputEl;
		if (!node) return;
		try {
			node.setSelectionRange(caretStart, caretEnd);
		} catch {
			// selection can be unavailable while disabled
		}
		resize();
	});
}

export function onComposerInput() {
	resize();
	if (!voiceClient.value || voice.state === "idle") return;
	const el = dom.inputEl;
	const current = composerText.value ?? "";
	const previous = voiceSpan?.text ?? "";
	if (previous) {
		const expected = voiceSpan.start;
		const pos = current.slice(expected, expected + previous.length) === previous ? expected : current.indexOf(previous);
		if (pos >= 0) {
			voiceSpan.start = pos;
			return;
		}
	}
	voiceSpan = { start: el?.selectionStart ?? current.length, text: "" };
	voice.committed = "";
	voice.partial = "";
}

function removeVoiceSpan() {
	if (!voiceSpan) return;
	const current = composerText.value ?? "";
	const previous = voiceSpan.text;
	const start = voiceSpan.start;
	voiceSpan = null;
	if (!previous) return;
	const index = current.slice(start, start + previous.length) === previous ? start : current.indexOf(previous);
	if (index < 0) return;
	composerText.value = current.slice(0, index) + current.slice(index + previous.length);
	nextTick(() => {
		const node = dom.inputEl;
		if (node) {
			try {
				node.setSelectionRange(index, index);
				node.focus();
			} catch {
				// ignore
			}
		}
		resize();
	});
}

function commitVoiceSpan() {
	if (!voiceSpan) return;
	const end = voiceSpan.start + voiceSpan.text.length;
	voiceSpan = null;
	nextTick(() => {
		const node = dom.inputEl;
		if (node) {
			try {
				node.setSelectionRange(end, end);
				node.focus();
			} catch {
				// ignore
			}
		}
		resize();
	});
}

function startVoiceTimer() {
	stopVoiceTimer();
	voiceStartedAt = Date.now();
	voice.elapsed = 0;
	voiceTimer = window.setInterval(() => {
		voice.elapsed = Date.now() - voiceStartedAt;
	}, 250);
}
function stopVoiceTimer() {
	if (!voiceTimer) return;
	clearInterval(voiceTimer);
	voiceTimer = 0;
}
function resetVoiceRuntime() {
	stopVoiceTimer();
	voice.state = "idle";
	voice.partial = "";
	voice.committed = "";
	voice.elapsed = 0;
	voiceClient.value = null;
	voiceSpan = null;
}
export const voiceStatusLabel = computed(() => {
	if (voice.state === "starting") return "正在连接语音…";
	if (voice.state === "stopping") return "正在整理语音…";
	return "正在聆听…";
});
export const voiceTimeLabel = computed(() => {
	const total = Math.floor(voice.elapsed / 1000);
	return `${Math.floor(total / 60)}:${String(total % 60).padStart(2, "0")}`;
});

function finalizeVoiceClient(client) {
	if (voiceClient.value !== client) return;
	if (voice.partial) {
		voice.committed = joinSpeech(voice.committed, voice.partial);
		voice.partial = "";
	}
	applyVoiceText();
	commitVoiceSpan();
	resetVoiceRuntime();
	nextTick(resize);
}

export async function startVoice() {
	if (voice.state !== "idle") return;
	if (compacting.value) {
		showNotice("正在压缩上下文，稍后再试");
		return;
	}
	const el = dom.inputEl;
	voiceSpan = { start: el?.selectionStart ?? composerText.value.length, text: "" };
	voice.partial = "";
	voice.committed = "";
	voice.elapsed = 0;
	const client = new VoiceClient({
		onState(next) {
			if (voiceClient.value !== client) return;
			voice.state = next;
			if (next === "listening") startVoiceTimer();
			else if (next === "idle") stopVoiceTimer();
		},
		onPartial(value) {
			if (voiceClient.value !== client) return;
			voice.partial = value;
			applyVoiceText();
		},
		onFinal(value) {
			if (voiceClient.value !== client || !value) return;
			voice.committed = joinSpeech(voice.committed, value);
			voice.partial = "";
			applyVoiceText();
		},
		onError(message) {
			if (voiceClient.value !== client) return;
			showNotice(`语音输入：${message}`);
		},
		onClosed() {
			finalizeVoiceClient(client);
		},
	});
	voiceClient.value = client;
	try {
		await client.start();
	} catch (error) {
		if (voiceClient.value !== client) return;
		resetVoiceRuntime();
		if (error?.code === 409) {
			showNotice("先选择语音输入用的 Omni 模型");
			void openSettings("voice");
		} else {
			showNotice(`语音输入：${error?.message || "无法启动"}`);
		}
	}
}

export async function stopVoice() {
	const client = voiceClient.value;
	if (!client) return;
	try {
		await client.stop();
	} catch {
		// state callbacks settle the UI
	}
}

export function cancelVoice(keepText = false) {
	const client = voiceClient.value;
	if (!keepText) removeVoiceSpan();
	voiceClient.value = null;
	stopVoiceTimer();
	voice.state = "idle";
	voice.partial = "";
	voice.committed = "";
	voice.elapsed = 0;
	voiceSpan = null;
	if (client) void client.cancel();
	if (!keepText) nextTick(resize);
}

export function toggleVoice() {
	if (voice.state === "idle") void startVoice();
	else void stopVoice();
}

/* ------------------------------------------------------------------ mode + composer */
export const mode = ref("work");
export const normalizeMode = (value) => (value === "agent" ? "agent" : value === "chat" ? "chat" : "work");
export const isChat = computed(() => mode.value === "chat");
export const modeLabel = computed(() => (mode.value === "agent" ? "Agent" : isChat.value ? "Chat" : "Work"));

export const privateBusy = ref(false);
export const isPrivateSession = computed(() => state.value.private === true);
export const privateMode = computed(() => draft.value?.privateMode ?? isPrivateSession.value);

// The composer can edit a new draft while the current session continues running.
export const draft = shallowRef(null);
let parkedDraft = null;
export const editor = computed(() => draft.value ?? activeConversation.value);
export const composerMode = computed(() => draft.value?.mode ?? mode.value);
export const composerModel = computed(() => draft.value?.model ?? state.value.model);
export const landing = computed(() => Boolean(draft.value) ||
	(!messages.value.length && !loadedFrom.value && !live.value && !streaming.value && !turnPending.value &&
	 !draining.value && !queue.value.length && !editing.value));
function editorField(key) {
	return computed({
		get: () => editor.value[key],
		set: (value) => { editor.value[key] = value; },
	});
}
export const composerText = editorField("text");
export const attachments = editorField("attachments");
export const files = editorField("files");
export const dragging = ref(false);
let imageSeq = 0;
let fileSeq = 0;
let pasteSeq = 0;

/* ------------------------------------------------------------------ sidebar: groups & sessions */
export const groups = ref([]);
export const sessionsByProject = ref({});
export const sessions = computed(() => Object.values(sessionsByProject.value).flat());
export const runningRows = ref([]);
const finishedRunning = new Map();
const RUNNING_DONE_TTL_MS = 5 * 60 * 1000;
export const expandedProjects = ref([]);
export const loadingProjects = ref([]);
export const groupsMode = ref("");
export const currentFile = ref("");

/* ------------------------------------------------------------------ paths helpers */
export function projectName(path) {
	return String(path || "").split(/[\\/]/).filter(Boolean).pop() || path || "";
}
export const projectTag = (session) => {
	const cwd = session?.cwd || "";
	return cwd && cwd !== state.value.cwd ? projectName(cwd) : "";
};
export const cwdLabel = (cwd, remote) => (remote?.alias ? `${remote.alias}:${cwd}` : String(cwd || ""));

/* ------------------------------------------------------------------ new session picker */
export const projectOptions = computed(() => {
	const seen = new Set();
	const list = [];
	const add = (path, name, kind) => {
		const clean = String(path || "").trim();
		if (!clean || seen.has(clean)) return;
		seen.add(clean);
		list.push({ path: clean, name: name || projectName(clean), kind });
	};
	add(projectRoot.value, "project", "default");
	for (const entry of projectDirs.value) add(entry.path, entry.name, entry.kind);
	add(state.value.cwd, projectName(state.value.cwd), "current");
	for (const session of sessions.value) add(session.cwd, projectName(session.cwd), "recent");
	return list;
});

export const filteredProjects = computed(() => {
	const query = newCwd.value.trim().toLowerCase();
	if (!query) return projectOptions.value;
	if (projectOptions.value.some((entry) => entry.path.toLowerCase() === query)) return projectOptions.value;
	return projectOptions.value.filter(
		(entry) => entry.path.toLowerCase().includes(query) || entry.name.toLowerCase().includes(query),
	);
});

export function pathCrumbs(path) {
	const value = String(path || "");
	const sep = value.includes("\\") && !value.includes("/") ? "\\" : "/";
	const parts = value.split(/[\\/]/).filter(Boolean);
	const crumbs = [];
	let acc = value.startsWith(sep) ? sep : "";
	if (acc) crumbs.push({ name: sep, path: sep });
	for (const part of parts) {
		if (!acc) acc = /^[A-Za-z]:$/.test(part) ? part + sep : part;
		else acc = acc.endsWith(sep) ? acc + part : acc + sep + part;
		crumbs.push({ name: part, path: acc });
	}
	return crumbs;
}

export const browseCrumbs = computed(() => pathCrumbs(browseDir.value));

export const quickSpots = computed(() => {
	const seen = new Set();
	const list = [];
	if (hostAlias.value) {
		if (browseHome.value) list.push({ name: "主目录", path: browseHome.value });
		return list;
	}
	const add = (name, path) => {
		const clean = String(path || "").trim();
		if (!clean || seen.has(clean)) return;
		seen.add(clean);
		list.push({ name, path: clean });
	};
	add("主目录", browseHome.value);
	add("默认项目目录", projectRoot.value);
	add("当前项目", state.value.cwd);
	return list;
});

let browseRequest = 0;
export async function loadBrowse(path) {
	const request = ++browseRequest;
	browseBusy.value = true;
	browseError.value = "";
	try {
		const suffix = hostAlias.value ? `&host=${encodeURIComponent(hostAlias.value)}` : "";
		const response = await fetch(api(`dirs?path=${encodeURIComponent(path ?? "")}${suffix}`));
		if (!response.ok) {
			const message = (await response.text()).slice(0, 200);
			if (request === browseRequest) browseError.value = message || "无法打开这个文件夹";
			return;
		}
		const data = await response.json();
		if (request !== browseRequest) return;
		browseDir.value = data.path ?? "";
		browseParent.value = data.parent ?? null;
		browseHome.value = data.home || browseHome.value;
		browseDirs.value = Array.isArray(data.dirs) ? data.dirs : [];
	} catch {
		if (request === browseRequest) browseError.value = "无法打开这个文件夹";
	} finally {
		if (request === browseRequest) browseBusy.value = false;
	}
}

export function enterDir(path) {
	if (!path) return;
	void loadBrowse(path);
}

export const typedPick = computed(() => {
	const query = newCwd.value.trim().replace(/[\\/]+$/, "");
	if (!query) return null;
	const lower = query.toLowerCase();
	const byPath = projectOptions.value.find(
		(entry) => entry.path.replace(/[\\/]+$/, "").toLowerCase() === lower,
	);
	if (byPath) return byPath;
	return filteredProjects.value.find((entry) => entry.name.toLowerCase() === lower) ?? null;
});

export const targetPath = computed(() => {
	const query = newCwd.value.trim();
	if (!query) return browseDir.value || "";
	return typedPick.value?.path ?? query;
});

export const newPathRow = computed(() => Boolean(newCwd.value.trim()) && !typedPick.value);

export const targetIsTemp = computed(() =>
	targetPath.value
		.split(/[\\/]+/)
		.some((segment) => segment.toLowerCase() === "tmp" || segment.toLowerCase() === "temp"),
);

export async function loadProjects() {
	try {
		const response = await fetch(api("projects"));
		if (!response.ok) return;
		const data = await response.json();
		projectRoot.value = data.default || "";
		projectDirs.value = Array.isArray(data.projects) ? data.projects : [];
	} catch {
		// the text field still accepts a path when discovery fails
	}
}

const pendingGroups = new Map();
let groupGeneration = 0;
const groupLoaded = (key) => Object.prototype.hasOwnProperty.call(sessionsByProject.value, key);
export const groupCollapsed = (key) => !expandedProjects.value.includes(key);

export function expandProject(key) {
	if (!expandedProjects.value.includes(key)) expandedProjects.value = [...expandedProjects.value, key];
}

export async function ensureGroup(key, force = false) {
	if (!force && groupLoaded(key)) return;
	const pending = pendingGroups.get(key);
	if (pending) return pending;
	const generation = groupGeneration;
	if (!loadingProjects.value.includes(key)) loadingProjects.value = [...loadingProjects.value, key];
	const job = (async () => {
		try {
			const group = groups.value.find((entry) => entry.key === key);
			const query = group?.device
				? `device=${encodeURIComponent(group.device)}`
				: `cwd=${encodeURIComponent(group?.cwd ?? key)}`;
			const clock = statusClock;
			const response = await fetch(api(`sessions?${query}`));
			if (!response.ok) return;
			const data = await response.json();
			if (generation !== groupGeneration) return;
			sessionsByProject.value = {
				...sessionsByProject.value,
				[key]: withLiveStatus(Array.isArray(data.sessions) ? data.sessions : [], clock),
			};
		} catch {
			// the group stays folded-empty; opening it again retries
		} finally {
			if (generation === groupGeneration) {
				loadingProjects.value = loadingProjects.value.filter((entry) => entry !== key);
				pendingGroups.delete(key);
			}
		}
	})();
	pendingGroups.set(key, job);
	return job;
}

export async function toggleProjectGroup(group) {
	const key = group.key;
	if (expandedProjects.value.includes(key)) {
		expandedProjects.value = expandedProjects.value.filter((entry) => entry !== key);
		return;
	}
	expandProject(key);
	await ensureGroup(key);
}

export async function revealProject(cwd, device) {
	const key = groups.value.find((group) =>
		device ? group.device === device : !group.device && group.cwd === cwd,
	)?.key;
	if (!key) return;
	expandProject(key);
	await ensureGroup(key);
}

let groupRequest = 0;
export async function loadGroups(options = {}) {
	const request = ++groupRequest;
	const { refresh = false, reveal = false } = options;
	const response = await fetch(api("groups")).catch(() => null);
	if (!response?.ok) return;
	const data = await response.json().catch(() => null);
	if (!data || request !== groupRequest || data.mode !== mode.value) return;
	const next = Array.isArray(data.groups) ? data.groups : [];
	groups.value = next;
	void refreshPinnedRows();
	if (groupsMode.value !== (data.mode || "work")) {
		groupsMode.value = data.mode || "work";
		groupGeneration += 1;
		pendingGroups.clear();
		expandedProjects.value = [];
		sessionsByProject.value = {};
		loadingProjects.value = [];
	}
	const keys = new Set(next.map((group) => group.key));
	const kept = {};
	for (const [key, rowsOfGroup] of Object.entries(sessionsByProject.value)) {
		if (keys.has(key)) kept[key] = rowsOfGroup;
	}
	sessionsByProject.value = kept;
	expandedProjects.value = expandedProjects.value.filter((key) => keys.has(key));
	const current = next.find((group) => group.current)?.key;
	if (current !== undefined && (reveal || !expandedProjects.value.length)) expandProject(current);
	const required = new Set(refresh ? Object.keys(kept) : []);
	if (reveal && current !== undefined) required.add(current);
	const first = expandedProjects.value[0];
	if (first !== undefined && !groupLoaded(first)) required.add(first);
	await Promise.all([...required].map((key) => ensureGroup(key, true)));
}

export const PINNED_KEY = "__pinned__";

export const sessionGroups = computed(() => {
	const pinned = new Set(pinnedPaths.value);
	const projectKey = (row) => (row.device ? "device:" + row.device : "local:" + String(row.cwd || "").toLowerCase());
	const counts = new Map();
	for (const row of pinnedRows.value) {
		const key = projectKey(row);
		counts.set(key, (counts.get(key) ?? 0) + 1);
	}
	const groupsOut = [];
	for (const group of groups.value) {
		const key = group.key;
		const loaded = groupLoaded(key);
		const raw = (sessionsByProject.value[key] ?? []).filter((session) => !pinned.has(session.path));
		const hidden = counts.get(projectKey(group)) ?? 0;
		const count = (loaded ? raw.length : group.count) - (loaded ? 0 : hidden);
		if (count <= 0) continue;
		groupsOut.push({
			...group,
			key,
			loaded,
			loading: loadingProjects.value.includes(key),
			count,
			sessions: raw,
		});
	}
	if (pinnedRows.value.length === 0) return groupsOut;
	return [
		{
			key: PINNED_KEY,
			pinned: true,
			name: "置顶",
			cwd: "",
			loaded: true,
			loading: false,
			count: pinnedRows.value.length,
			modified: new Date(),
			current: false,
			sessions: pinnedRows.value,
		},
		...groupsOut,
	];
});

export const orderedSessions = computed(() => sessionGroups.value.flatMap((group) => group.sessions));
export const hasRunningWork = computed(() => runningRows.value.length > 0);
export const selectedSessions = computed(() =>
	orderedSessions.value.filter((session) => selectedPaths.value.includes(session.path)),
);
export const selectedCount = computed(() => selectedPaths.value.length);
export const allSelectedPinned = computed(
	() => selectedSessions.value.length > 0 && selectedSessions.value.every((session) => isPinned(session.path)),
);

const pinKey = (modeValue = mode.value) => `nife-webui.pinned:workspace:${modeValue}`;
let pinsLoadId = 0;

function localPinnedPaths(modeValue) {
	try {
		const key = pinKey(modeValue);
		const oldKey = `nife-webui.pinned:${state.value.cwd || ""}:${modeValue}`;
		const olderKey = `nife-webui.pinned:${state.value.cwd || ""}`;
		const raw = localStorage.getItem(key) ?? localStorage.getItem(oldKey) ?? (modeValue === "work" ? localStorage.getItem(olderKey) : null);
		const parsed = JSON.parse(raw ?? "[]");
		return Array.isArray(parsed) ? parsed.filter((path) => typeof path === "string") : [];
	} catch {
		return [];
	}
}

export async function loadPinned() {
	const requestedMode = mode.value;
	const loadId = ++pinsLoadId;
	const local = localPinnedPaths(requestedMode);
	try {
		const response = await fetch(api(`pins?mode=${encodeURIComponent(requestedMode)}`));
		if (response.ok) {
			const data = await response.json();
			if (loadId !== pinsLoadId || requestedMode !== mode.value) return;
			const paths = Array.isArray(data.paths) ? data.paths.filter((path) => typeof path === "string") : [];
			if (paths.length === 0 && local.length > 0) {
				pinnedPaths.value = local;
				void savePinned();
				void refreshPinnedRows();
			} else {
				pinnedPaths.value = paths;
				void refreshPinnedRows();
			}
			return;
		}
	} catch {
		// fall through to local
	}
	if (loadId !== pinsLoadId || requestedMode !== mode.value) return;
	pinnedPaths.value = local;
	if (local.length > 0 && localStorage.getItem(pinKey(requestedMode)) === null) saveLocalPinned(requestedMode);
	void refreshPinnedRows();
}

let pinnedRowsRequest = 0;
export async function refreshPinnedRows() {
	const request = ++pinnedRowsRequest;
	const workspace = mode.value;
	const paths = pinnedPaths.value.filter((entry) => typeof entry === "string" && entry.length > 0);
	if (paths.length === 0) {
		pinnedRows.value = [];
		return;
	}
	try {
		const clock = statusClock;
		const { ok, data } = await postDetailed("sessions/pins", { paths });
		if (!ok || !data) return;
		if (request !== pinnedRowsRequest || workspace !== mode.value) return;
		pinnedRows.value = withLiveStatus(Array.isArray(data.sessions) ? data.sessions : [], clock);
	} catch {
		// a section that cannot load is better empty than wrong
	}
}

function saveLocalPinned(modeValue = mode.value) {
	try {
		localStorage.setItem(pinKey(modeValue), JSON.stringify(pinnedPaths.value));
	} catch {
		// storage can be disabled; the server copy still survives a reload
	}
}

export async function savePinned() {
	const requestedMode = mode.value;
	pinsLoadId += 1;
	saveLocalPinned(requestedMode);
	try {
		const response = await fetch(api("pins"), {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({ mode: requestedMode, paths: pinnedPaths.value }),
		});
		if (!response.ok) throw new Error((await response.text()).slice(0, 120) || "could not save pins");
	} catch {
		showNotice("服务端保存失败，置顶仅在当前浏览器生效");
	}
}

watch(() => state.value.mode, (workspace) => {
	if (!workspace) return;
	pinnedPaths.value = [];
	pinnedRows.value = [];
	void loadPinned();
});

watch([() => messages.value.length, streaming], ([count, busy]) => {
	if (count > 0 || busy) freshSession.value = false;
});

export const isPinned = (path) => pinnedPaths.value.includes(path);

export function setPinned(list, pinned) {
	const next = new Set(pinnedPaths.value);
	for (const session of list) {
		if (pinned) next.add(session.path);
		else next.delete(session.path);
	}
	pinnedPaths.value = [...next];
	void savePinned();
	void refreshPinnedRows();
}

/* ------------------------------------------------------------------ context menus for sessions/groups */
export function openSessionMenu(event, session) {
	event.preventDefault?.();
	event.stopPropagation?.();
	menu.value = null;
	openContextMenu(event, [
		{
			kind: "item",
			id: "rename",
			label: "重命名",
			iconClassName: "icon-[solar--pen-2-linear]",
			onSelect: () => {
				closeContextMenu();
				startRename(session);
			},
		},
		{
			kind: "item",
			id: "pin",
			label: isPinned(session.path) ? "取消置顶" : "置顶",
			iconClassName: "icon-[solar--pin-linear]",
			onSelect: () => {
				closeContextMenu();
				togglePin(session);
			},
		},
		{
			kind: "item",
			id: "select",
			label: "多选",
			iconClassName: "icon-[solar--checklist-minimalistic-linear]",
			onSelect: () => {
				closeContextMenu();
				enterSelect(session);
			},
		},
		{ kind: "separator", id: "sep" },
		{
			kind: "item",
			id: "delete",
			label: "删除",
			iconClassName: "icon-[solar--trash-bin-trash-linear]",
			danger: true,
			onSelect: () => {
				closeContextMenu();
				askDeleteSession(session);
			},
		},
	]);
}

export function openGroupMenu(event, group) {
	event.preventDefault?.();
	event.stopPropagation?.();
	menu.value = null;
	openContextMenu(event, [
		{
			kind: "item",
			id: "new-session",
			label: "新建会话",
			iconClassName: "icon-[solar--add-circle-linear]",
			onSelect: () => {
				closeContextMenu();
				void newSessionInGroup(group);
			},
		},
		{ kind: "separator", id: "sep" },
		{
			kind: "item",
			id: "delete-sessions",
			label: "删除项目（清空会话）",
			iconClassName: "icon-[solar--trash-bin-trash-linear]",
			danger: true,
			disabled: group.pinned,
			onSelect: () => {
				closeContextMenu();
				void askDeleteProject(group);
			},
		},
	]);
}

export function togglePin(session) {
	closeContextMenu();
	const next = !isPinned(session.path);
	setPinned([session], next);
	showNotice(next ? "会话已置顶" : "已取消置顶");
}

export function pinSelected() {
	const targets = selectedSessions.value;
	if (!targets.length) return;
	const next = !allSelectedPinned.value;
	setPinned(targets, next);
	showNotice(next ? `已置顶 ${targets.length} 个会话` : `已取消 ${targets.length} 个会话的置顶`);
	exitSelect();
}

export function selectAllGroups() {
	enterSelect();
	for (const group of groups.value) void ensureGroup(group.key);
}

export function enterSelect(session) {
	closeContextMenu();
	tunnelMenu.value = false;
	closeSearch();
	selecting.value = true;
	if (session && !selectedPaths.value.includes(session.path)) {
		selectedPaths.value = [...selectedPaths.value, session.path];
	}
}

export function toggleSelected(session) {
	selectedPaths.value = selectedPaths.value.includes(session.path)
		? selectedPaths.value.filter((path) => path !== session.path)
		: [...selectedPaths.value, session.path];
}

export function exitSelect() {
	selecting.value = false;
	selectedPaths.value = [];
}

export function startRename(session) {
	closeContextMenu();
	renaming.value = session.path;
	renameText.value = sessionTitle(session);
}

export function cancelRename() {
	renaming.value = "";
	renameText.value = "";
}

export async function commitRename(session, name) {
	if (renaming.value !== session.path) return;
	const trimmed = String(name ?? "").trim();
	const current = (session.name ?? "").trim();
	renaming.value = "";
	if (trimmed === current) return;
	const result = await postDetailed("rename", { path: session.path, name: trimmed });
	if (!result.ok) {
		showNotice(result.message || "无法重命名会话");
		return;
	}
	await loadGroups({ refresh: true });
	if (session.path === currentFile.value) await refreshMeta();
}

export function askDeleteSession(session) {
	closeContextMenu();
	deleteWorkspace.value = null;
	deleteQueue.value = [session];
}

export function askDeleteSelected() {
	if (!selectedSessions.value.length) return;
	deleteWorkspace.value = null;
	deleteQueue.value = [...selectedSessions.value];
}

export async function newSessionInGroup(group) {
	if (selecting.value || newBusy.value) return;
	closeContextMenu();
	await newSession(group);
}

export async function askDeleteProject(group) {
	if (selecting.value) return;
	closeContextMenu();
	if (!group.loaded) await ensureGroup(group.key);
	const list = sessionsByProject.value[group.key] ?? [];
	if (!list.length) {
		showNotice("没有可删除的会话");
		return;
	}
	deleteWorkspace.value = { name: group.name, cwd: group.cwd };
	deleteQueue.value = [...list];
}

export function cancelDelete() {
	if (deleting.value) return;
	deleteQueue.value = [];
	deleteWorkspace.value = null;
}

export async function confirmDeleteSessions() {
	const targets = deleteQueue.value;
	if (!targets.length || deleting.value) return;
	const workspace = deleteWorkspace.value;
	const wasCurrent = targets.some((session) => session.path === currentFile.value);
	deleting.value = true;
	try {
		const response = await fetch(api("delete"), {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({ paths: targets.map((session) => session.path) }),
		});
		if (!response.ok) {
			showNotice((await response.text()).slice(0, 200) || "删除会话失败");
			return;
		}
		const payload = await response.json().catch(() => ({}));
		const methods = Array.isArray(payload.methods) ? payload.methods : [];
		const gone = new Set(targets.map((session) => session.path));
		for (const path of gone) conversations.forget(path);
		const kept = {};
		for (const [key, rowsOfGroup] of Object.entries(sessionsByProject.value)) {
			kept[key] = rowsOfGroup.filter((entry) => !gone.has(entry.path));
		}
		sessionsByProject.value = kept;
		selectedPaths.value = selectedPaths.value.filter((path) => !gone.has(path));
		pinnedPaths.value = pinnedPaths.value.filter((path) => !gone.has(path));
		void savePinned();
		if (wasCurrent) {
			const removed = targets.find((session) => session.path === currentFile.value);
			const cwd = removed?.cwd || state.value.cwd;
			const device = removed?.device;
			const body = device ? { host: device, path: cwd, mode: mode.value } : { cwd, mode: mode.value };
			const opened = await postDetailed("new", body, "host");
			await openDestination(opened.ok ? opened.data : { sid: "host" }, { fresh: opened.ok });
			if (!opened.ok) showNotice(opened.message || "无法创建新会话");
		}
		await loadGroups({ refresh: true });
		exitSelect();
		if (workspace && localStorage.getItem("nife-webui.new-cwd") === workspace.cwd) {
			localStorage.removeItem("nife-webui.new-cwd");
		}
		showNotice(
			workspace
				? `${workspace.name}: 已删除 ${targets.length} 个会话`
				: targets.length > 1
					? `已删除 ${targets.length} 个会话`
					: methods[0] === "trash"
						? "会话已移到回收站"
						: "会话已删除",
		);
	} catch {
		showNotice("删除会话失败");
	} finally {
		deleting.value = false;
		deleteQueue.value = [];
		deleteWorkspace.value = null;
	}
}

/* ------------------------------------------------------------------ helpers: post */
export async function postDetailed(path, body, sid) {
	try {
		return await requestPost(path, body, sid);
	} catch (error) {
		return { ok: false, message: error.message || "连接失败，请重试", data: null };
	}
}

async function requestPost(path, body, sid) {
	const response = await fetch(api(path, sid), {
		method: "POST",
		headers: { "content-type": "application/json" },
		body: body === undefined ? undefined : JSON.stringify(body),
	});
	const text = await response.text();
	if (!response.ok) return { ok: false, status: response.status, message: text.slice(0, 200), data: null };
	let data = null;
	try {
		data = JSON.parse(text);
	} catch {
		// some endpoints answer with a plain "ok"
	}
	return { ok: true, message: "", data };
}

export async function post(path, body) {
	return (await postDetailed(path, body)).ok;
}

export async function setApprovalMode(next) {
	if (appSettings.approvalMode === next) return;
	const previous = appSettings.approvalMode;
	appSettings.approvalMode = next;
	const result = await postDetailed("approval", { mode: next });
	if (!result.ok) {
		appSettings.approvalMode = previous;
		showNotice(result.message || "无法切换审批方式");
	}
}

export function pickApprovalMode(next) {
	menu.value = null;
	void setApprovalMode(next);
}

/* ------------------------------------------------------------------ navigation */
let navigation = 0;
export async function openDestination(target, { fresh = false, moveDraft = false } = {}) {
	const ticket = ++navigation;
	switching.value = true;
	try {
		if (!(await loadState(target, moveDraft)) || ticket !== navigation) return false;
		leaveDraft();
		if (selecting.value) exitSelect();
		sidebarOpen.value = false;
		closeContextMenu();
		workspaceMenu.value = false;
		if (fresh) freshSession.value = true;
		void loadGroups({ reveal: true });
		return true;
	} finally {
		if (ticket === navigation) {
			switching.value = false;
			void drain();
		}
	}
}

export async function attachSession(path, sid) {
	if (switching.value || movingBranch.value || privateBusy.value || newBusy.value || deleting.value) return false;
	if ((sid && sid === sessionSid()) || (path && path === currentFile.value)) {
		leaveDraft();
		void focusComposer();
		sidebarOpen.value = false;
		return true;
	}
	const ticket = ++navigation;
	const result = await postDetailed("attach", sid ? { sid } : { path });
	if (ticket !== navigation) return false;
	if (!result.ok) {
		showNotice(result.message === "session gone" ? "这个隐私对话已结束，本地未保存会话文件" : result.message || "无法打开会话");
		return false;
	}
	return openDestination(result.data);
}

export function switchBySid(row) {
	if (row?.sid) return attachSession("", row.sid);
}

export async function closePrivateSession() {
	if (privateBusy.value || switching.value || movingBranch.value || !isPrivateSession.value) return;
	if (!window.confirm("关闭这个隐私对话？聊天记录不会保存，且无法恢复。")) return;
	navigation++;
	privateBusy.value = true;
	const closedSid = sessionSid();
	let result;
	try {
		result = await postDetailed("close", { sid: sessionSid() });
	} finally {
		privateBusy.value = false;
	}
	if (!result.ok) {
		showNotice(result.message || "无法关闭会话");
		return;
	}
	showNotice("隐私对话已关闭，未保存会话文件");
	conversations.forget(closedSid);
	await openDestination({ sid: "host" });
	await focusComposer();
}

export async function togglePrivateMode() {
	if (privateBusy.value || switching.value || movingBranch.value || newBusy.value) return;
	if (draft.value) {
		if (draft.value.host || draft.value.mode === "agent") return showNotice("隐私对话仅支持本机工作和聊天模式");
		draft.value.privateMode = !draft.value.privateMode;
		return;
	}
	if (isPrivateSession.value) {
		await closePrivateSession();
		return;
	}
	if (mode.value === "agent") return showNotice("隐私对话仅支持工作和聊天模式");
	if (state.value.remote) {
		showNotice("隐私模式暂不支持设备上的对话");
		return;
	}
	navigation++;
	privateBusy.value = true;
	const cwd = state.value.cwd || projectRoot.value || "~/.nife/project";
	let result;
	try {
		result = await postDetailed("new", { cwd, mode: mode.value, private: true });
	} finally {
		privateBusy.value = false;
	}
	if (!result.ok) {
		showNotice(result.message || "无法开启隐私对话");
		return;
	}
	if (!result.data?.private) {
		showNotice("这个 nife 进程还没加载隐私模式：重启 nife（或 /reload）后重试，这次创建的是普通对话");
		await loadState();
		return;
	}
	showNotice("隐私对话已开始，本地不保存会话文件。工具操作和上传仍可能留存。");
	if (!(await openDestination(result.data, { fresh: true }))) return;
	await focusComposer();
}

/* ------------------------------------------------------------------ send / queue */
export function clearComposer() {
	composerText.value = "";
	attachments.value = [];
	files.value = [];
	editor.value.pastes.clear();
	nextTick(resize);
	scrollToBottom();
	dom.inputEl?.focus();
}

let settleCount = 0;
async function dispatch(item) {
	const owner = activeConversation.value;
	const settledAtSend = settleCount;
	const result = await postDetailed("prompt", {
		sessionId: state.value.sessionId,
		text: promptTextOf(item),
		images: item.images.map(({ name, mimeType, data, key, url }) => ({
			name,
			mimeType,
			...(typeof data === "string" && data ? { data } : { key, url }),
		})),
		explainCommands: appSettings.explainCommands === true,
		approvalMode: appSettings.approvalMode,
	});
	if (activeConversation.value !== owner) return result;
	if (result.ok && !streaming.value && settledAtSend === settleCount) {
		turnPending.value = true;
		owner.pendingSince = Date.now();
	}
	return result;
}

let drainTimer = 0;
export function scheduleDrain() {
	if (drainTimer) return;
	drainTimer = window.setTimeout(() => {
		drainTimer = 0;
		void drain();
	}, 800);
}

export const preparing = computed(
	() =>
		editor.value.preparing > 0 || attachments.value.some((image) => image.loading) ||
		files.value.some((file) => !file.path && typeof file.text !== "string"),
);

export function composedItem() {
	const value = expandPastes(composerText.value, editor.value.pastes).trim();
	const images = attachments.value.map(({ name, mimeType, data, key, url, previewUrl }) => ({
		name,
		mimeType,
		...(typeof data === "string" && data ? { data } : { key, url }),
		...(previewUrl ? { previewUrl } : {}),
	}));
	const queuedFiles = files.value.map(({ name, path, size, text }) => ({ name, path, size, text }));
	if (files.value.some((file) => !file.path && typeof file.text !== "string")) {
		showNotice("附件还在上传，请稍候");
		return null;
	}
	if (!value && images.length === 0 && queuedFiles.length === 0) return null;
	const problem = imageProblem(images);
	if (problem) {
		showNotice(problem);
		return null;
	}
	queueSeq += 1;
	return { id: queueSeq, text: value, images, files: queuedFiles, error: "" };
}

export async function send() {
	if ((!draft.value && compacting.value) || movingBranch.value || switching.value || privateBusy.value || newBusy.value) return false;
	if (!online.value || !state.value.sessionId || connectionError.value) {
		showNotice("连接中断，草稿已保留，请恢复连接后再发送");
		return false;
	}
	if (editing.value) {
		showNotice("请先发送或取消正在编辑的消息");
		return false;
	}
	if (preparing.value) {
		showNotice("附件还在准备中，请稍候");
		return false;
	}
	if (composerText.value.trim() === "/chat") {
		if (attachments.value.length > 0 || files.value.length > 0) {
			showNotice("请单独发送 /chat，不能附带文件");
			return false;
		}
		if (voice.state !== "idle" || voiceClient.value) cancelVoice(true);
		clearComposer();
		await toggleWorkChat();
		return true;
	}
	const item = composedItem();
	if (!item) return false;
	const blocked = queueProblem(draft.value ? [] : queue.value, item);
	if (blocked) {
		showNotice(blocked);
		return false;
	}
	if (voice.state !== "idle" || voiceClient.value) cancelVoice(true);
	if (draft.value) {
		const pending = draft.value;
		menu.value = null;
		workspaceMenu.value = false;
		newBusy.value = true;
		try {
			const target = await prepareDraft(pending, postDetailed);
			if (draft.value !== pending || !(await openDestination(target))) return false;
			if (!pending.host) {
				try { localStorage.setItem("nife-webui.new-cwd", target.cwd || pending.cwd); } catch {}
			}
			parkedDraft = null;
		} catch (error) {
			showNotice(error.message || "未能创建会话，已保留草稿");
			return false;
		} finally {
			newBusy.value = false;
		}
	}
	freshSession.value = false;
	clearComposer();
	await deliver(item);
	return true;
}

export function deliver(item) {
	if (queuePaused.value && !streaming.value && !draining.value) {
		queue.value = [item, ...queue.value];
		queuePaused.value = false;
	} else queue.value = [...queue.value, item];
	return drain();
}

export async function drain() {
	const owner = activeConversation.value;
	if (editing.value || movingBranch.value || !online.value || connectionError.value || switching.value || !owner.queue.length || owner.queue[0].error ||
		owner.checking || draining.value || queuePaused.value || streaming.value || compacting.value) return;
	if (owner.pending) {
		if (Date.now() - owner.pendingSince < 800) return scheduleDrain();
		owner.checking = true;
		try {
			const response = await fetch(api("state?meta=1"));
			if (!response.ok) return scheduleDrain();
			const loaded = await response.json();
			if (activeConversation.value !== owner || loaded.sessionId !== state.value.sessionId) return;
			observeAbort(owner, loaded.lastAbortId);
			if (loaded.streaming) return;
			owner.pending = false;
		} catch {
			scheduleDrain();
			return;
		} finally {
			owner.checking = false;
		}
	}
	if (editing.value || movingBranch.value || activeConversation.value !== owner || switching.value || streaming.value || !online.value) return;
	const result = await sendHead(owner, dispatch);
	if (activeConversation.value !== owner) return;
	if (result && !result.ok && result.message !== "busy") showNotice(result.message || "发送失败");
	if (owner.queue.length && !owner.queue[0].error && !streaming.value && !owner.paused) scheduleDrain();
}

export function resumeQueue() {
	queuePaused.value = false;
	if (queue.value[0]?.error) {
		queue.value = queue.value.map((item, index) => (index === 0 ? { ...item, error: "" } : item));
	}
	void drain();
}

export function removeQueued(index) {
	queue.value = queue.value.filter((_, position) => position !== index);
	if (queue.value.length === 0) queuePaused.value = false;
}

export function clearQueue() {
	queue.value = [];
	queuePaused.value = false;
}

export function editQueued(index) {
	const item = queue.value[index];
	if (!item) return;
	if (composerText.value || attachments.value.length || files.value.length || preparing.value) {
		showNotice("请先发送或清空当前草稿，再编辑队列中的任务");
		return;
	}
	if (item.id === activeConversation.value.sending) return;
	removeQueued(index);
	activeConversation.value.pastes.clear();
	composerText.value = item.text;
	attachments.value = item.images.map((image, position) => {
		imageSeq += 1;
		const previewUrl = image.previewUrl ||
			(typeof image.data === "string" && image.data ? `data:${image.mimeType};base64,${image.data}` : image.url);
		return {
			id: imageSeq,
			name: image.name || `image ${position + 1}`,
			mimeType: image.mimeType,
			data: image.data,
			key: image.key,
			url: image.url,
			previewUrl,
		};
	});
	files.value = item.files.map((file) => {
		fileSeq += 1;
		return { id: fileSeq, name: file.name, size: file.size, progress: 1, path: file.path, text: file.text };
	});
	nextTick(() => {
		dom.inputEl?.focus();
		resize();
	});
}

/* ------------------------------------------------------------------ editing & retry */
export const editing = ref(null);
export const movingBranch = ref(false);

export function isEditing(row) {
	const target = editing.value;
	if (!target || row.kind !== "user") return false;
	return target.entryId ? row.message.entryId === target.entryId : !!target.promptKey && row.message.promptKey === target.promptKey;
}

export function openEdit(item) {
	if (movingBranch.value || switching.value) return;
	if (editing.value) return showNotice("请先发送或取消正在编辑的消息");
	const { entryId, promptKey } = item.message;
	if (!entryId && !promptKey) return showNotice("消息尚未保存，请稍后重试");
	menu.value = null;
	stick.value = false;
	editing.value = reactive({ entryId, promptKey, busy: false, draft: null });
}

export function keepDraft(draft) {
	if (editing.value) editing.value.draft = draft;
}

export function cancelEdit() {
	editing.value = null;
}

export function dismissEdit() {
	if (!editing.value || movingBranch.value) return;
	cancelEdit();
	nextTick(() => {
		if (editing.value || !dom.transcript) return;
		stick.value = atBottom();
		if (document.activeElement === document.body && !narrow.value && !settingsOpen.value && !searchOpen.value && !dialog.value) {
			dom.inputEl?.focus({ preventScroll: true });
		}
	});
	void drain();
}

function promptBefore(index) {
	for (let position = messages.value.length - 1; position >= 0; position -= 1) {
		if (loadedFrom.value + position >= index) continue;
		const message = messages.value[position];
		if (message.role === "user") return message;
	}
	return null;
}

export async function retryAnswer(item) {
	if (editing.value || streaming.value || compacting.value || movingBranch.value) {
		showNotice("请先结束当前编辑或任务");
		return;
	}
	const prompt = promptBefore(item.index);
	if (!prompt?.entryId) {
		showNotice("找不到这条回复对应的提问");
		return;
	}
	movingBranch.value = true;
	try {
		const result = await postDetailed("retry", {
			entryId: prompt.entryId,
			explainCommands: appSettings.explainCommands === true,
			approvalMode: appSettings.approvalMode,
		});
		if (!result.ok) {
			showNotice(result.message || "无法重新生成回复");
			return;
		}
		await loadState();
	} finally {
		movingBranch.value = false;
	}
}

function editedItem(draft) {
	queueSeq += 1;
	return { id: queueSeq, text: draft.text, images: draft.images, files: draft.files, error: "" };
}

export async function submitEdit(draft) {
	const target = editing.value;
	if (!target || target.busy || movingBranch.value) return;
	if (!online.value || connectionError.value || switching.value) return showNotice("请在恢复连接后重新发送，编辑内容已保留");
	if (!target.entryId) return showNotice("正在保存原消息，请稍后发送");
	if (draining.value || compacting.value || turnPending.value) return showNotice("等待当前请求完成后即可重新发送");
	const owner = activeConversation.value;
	const item = editedItem(draft);
	const blocked = queueProblem(queue.value, item);
	if (blocked) {
		showNotice(blocked);
		return;
	}
	target.busy = true;
	movingBranch.value = true;
	try {
		const moved = await postDetailed("tree", {
			entryId: target.entryId, sessionId: state.value.sessionId, interrupt: streaming.value,
		});
		if (owner !== activeConversation.value || editing.value !== target) return;
		if (!moved.ok) {
			showNotice(moved.message || "无法回到这条消息，请重试");
			return;
		}
		editing.value = null;
		const loaded = await loadState();
		owner.queue = [item, ...owner.queue];
		if (loaded && owner === activeConversation.value) {
			owner.paused = false;
		} else {
			item.error = "分支已切换，刷新会话失败。请检查会话后重试";
			owner.paused = true;
		}
	} finally {
		movingBranch.value = false;
		target.busy = false;
		if (owner === activeConversation.value && !editing.value) void drain();
	}
}

/* ------------------------------------------------------------------ attachments */
export async function attachFiles(incoming, owner = editor.value) {
	for (const file of incoming) {
		if (owner.attachments.length >= IMAGE_MAX_COUNT) {
			showNotice(`每条消息最多可添加 ${IMAGE_MAX_COUNT} 张图片`);
			return;
		}
		imageSeq += 1;
		const id = imageSeq;
		const preview = previewImage(file);
		owner.attachments = [
			...owner.attachments,
			{ id, name: file.name || `pasted image ${id}`, loading: true, previewUrl: preview.url },
		];
		const patch = (next) => {
			owner.attachments = owner.attachments.map((image) => (image.id === id ? { ...image, ...next } : image));
		};
		try {
			const prepared = await preview.ready();
			patch({ mimeType: prepared.mimeType, previewUrl: prepared.previewUrl });
			if (state.value.s3Upload) {
				try {
					const upload = new File(
						[prepared.blob],
						imageFileName(file.name || "image", prepared.mimeType),
						{ type: prepared.mimeType },
					);
					const uploaded = await uploadFile(upload, undefined, sessionSid());
					if (uploaded?.upstream === true && uploaded.key && uploaded.url) {
						patch({ key: uploaded.key, url: uploaded.url, loading: false });
						continue;
					}
				} catch {
					// the S3 upload failed: fall through to the inline base64 path
				}
			}
			patch({ data: await blobToBase64(prepared.blob), loading: false });
		} catch (error) {
			owner.attachments = owner.attachments.filter((image) => image.id !== id);
			if (owner === editor.value) showNotice(error instanceof Error ? error.message : "无法读取粘贴的图片");
		}
	}
}

export function removeImage(id) {
	const owner = editor.value;
	owner.attachments = owner.attachments.filter((image) => image.id !== id);
}

async function inlineFiles(dropped, owner) {
	for (const file of dropped) {
		fileSeq += 1;
		const chip = {
			id: fileSeq,
			name: file.name || `file ${fileSeq}`,
			size: file.size,
			progress: 0,
			path: "",
			reading: true,
		};
		owner.files = [...owner.files, chip];
		const update = (patch) => {
			owner.files = owner.files.map((entry) => (entry.id === chip.id ? { ...entry, ...patch } : entry));
		};
		try {
			const text = await inlineTextOf(file);
			if (text.length > INLINE_MAX_CHARS) {
				throw new Error(`聊天模式单个文件不能超过 ${Math.round(INLINE_MAX_CHARS / 1000)}k 字符`);
			}
			const used = owner.files.reduce((total, entry) => total + (entry.text?.length ?? 0), 0);
			if (used + text.length > INLINE_TOTAL_CHARS) {
				throw new Error(`聊天模式每条消息的附件合计不能超过 ${Math.round(INLINE_TOTAL_CHARS / 1000)}k 字符`);
			}
			update({ reading: false, progress: 1, text });
		} catch (error) {
			owner.files = owner.files.filter((entry) => entry.id !== chip.id);
			if (owner === editor.value) showNotice(error instanceof Error ? error.message : "无法读取文件");
		}
	}
}

async function uploadFiles(dropped, owner, sid) {
	for (const file of dropped) {
		fileSeq += 1;
		const chip = { id: fileSeq, name: file.name || `file ${fileSeq}`, size: file.size, progress: 0, path: "" };
		owner.files = [...owner.files, chip];
		const update = (patch) => {
			owner.files = owner.files.map((entry) => (entry.id === chip.id ? { ...entry, ...patch } : entry));
		};
		try {
			const uploaded = await uploadFile(file, (fraction) => update({ progress: fraction }), sid);
			update({ progress: 1, path: uploaded.path, name: uploaded.name || chip.name });
		} catch (error) {
			owner.files = owner.files.filter((entry) => entry.id !== chip.id);
			if (owner === editor.value) showNotice(error instanceof Error ? error.message : "上传失败");
		}
	}
}

export function removeFile(id) {
	files.value = files.value.filter((entry) => entry.id !== id);
}

export function onFilePick(event) {
	const picked = [...(event.target?.files ?? [])];
	if (event.target) event.target.value = "";
	if (picked.length > 0) void attachDropped(picked);
}

export function onDrop(event) {
	if (newBusy.value || (!draft.value && compacting.value) || dialog.value || settingsOpen.value || searchOpen.value || switching.value) {
		event.preventDefault();
		dragging.value = false;
		return;
	}
	if (editing.value) {
		dragging.value = false;
		return;
	}
	const droppedFiles = [...(event.dataTransfer?.files ?? [])];
	const types = [...(event.dataTransfer?.types ?? [])];
	if (droppedFiles.length === 0) {
		if (types.includes("Files") || (!types.includes("text/plain") && types.some((type) => type.startsWith("text/")))) {
			event.preventDefault();
			dragging.value = false;
			void attachLink(event.dataTransfer);
		}
		return;
	}
	event.preventDefault();
	dragging.value = false;
	void attachDropped(droppedFiles);
}

async function attachLink(transfer) {
	const owner = editor.value;
	const link = transfer?.getData("text/uri-list") || transfer?.getData("text/plain") || "";
	const own = imageLinkOf(link);
	const file = own ? await imageFromLink(own) : null;
	if (file) {
		if (owner === editor.value) await attachFiles([file], owner);
		return;
	}
	showNotice("拖入的是链接，请改为粘贴图片");
}

async function attachDropped(dropped) {
	const owner = editor.value;
	const chat = composerMode.value === "chat";
	const sid = sessionSid();
	owner.preparing++;
	try {
		const images = [];
		const others = [];
		for (const file of dropped) {
			const picture = await asImageFile(file);
			if (picture) images.push(picture);
			else others.push(file);
		}
		if (images.length) await attachFiles(images, owner);
		if (others.length) {
			if (chat) await inlineFiles(others, owner);
			else await uploadFiles(others, owner, sid);
		}
	} catch (error) {
		if (owner === editor.value) showNotice(error.message || "无法读取附件");
	} finally {
		owner.preparing--;
	}
}

export function onDragOver(event) {
	if (editing.value) return;
	if (!event.dataTransfer?.types.includes("Files")) return;
	event.preventDefault();
	event.dataTransfer.dropEffect = "copy";
	dragging.value = true;
}

export function onDragLeave(event) {
	if (event.relatedTarget) return;
	dragging.value = false;
}

export function insertAtCursor(snippet) {
	const node = dom.inputEl;
	const start = node?.selectionStart ?? composerText.value.length;
	const end = node?.selectionEnd ?? start;
	composerText.value = composerText.value.slice(0, start) + snippet + composerText.value.slice(end);
	nextTick(() => {
		if (node) {
			const caret = start + snippet.length;
			node.setSelectionRange(caret, caret);
			node.focus();
		}
		resize();
	});
}

export function onPaste(event) {
	if (newBusy.value || (!draft.value && compacting.value)) return;
	const pasted = imageFiles([...(event.clipboardData?.items ?? [])])
		.map((item) => item.getAsFile())
		.filter(Boolean);
	if (pasted.length > 0) {
		event.preventDefault();
		void attachFiles(pasted);
		return;
	}
	const clip = event.clipboardData?.getData("text/plain");
	if (!clip || !readClipboard(clip).large) return;
	event.preventDefault();
	pasteSeq += 1;
	const { text: body, marker } = pasteMarker(pasteSeq, clip);
	editor.value.pastes.set(pasteSeq, body);
	insertAtCursor(marker);
}

export async function abort() {
	queuePaused.value = true;
	await post("abort");
}

/* ------------------------------------------------------------------ transcript: items & rows */
let source;
let frame = 0;
let pendingText = "";
let pendingThinking = "";

export const items = computed(() => {
	const results = new Map();
	for (const message of messages.value) {
		if (message.role === "toolResult" && message.toolCallId) results.set(message.toolCallId, message);
	}
	const list = [];
	const used = new Set();
	for (let position = 0; position < messages.value.length; position += 1) {
		const message = messages.value[position];
		const index = loadedFrom.value + position;
		if (message.role === "toolResult") continue;
		if (message.role === "assistant") {
			const own = {};
			for (const block of blocksOf(message)) {
				if (block?.type === "toolCall" && results.has(block.id)) {
					own[block.id] = results.get(block.id);
					used.add(block.id);
				}
			}
			const blocks = blocksOf(message);
			const answer = blocks.some((block) => (block?.type === "text" && block.text?.trim()) || block?.type === "image");
			if (answer && blocks.some(isProcessBlock)) {
				list.push({
					kind: "assistant",
					part: "work",
					message: { ...message, content: blocks.filter(isProcessBlock) },
					results: own,
					index,
				});
				list.push({
					kind: "assistant",
					part: "answer",
					message: { ...message, content: blocks.filter((block) => !isProcessBlock(block)) },
					results: own,
					index,
				});
			} else {
				list.push({ kind: "assistant", message, results: own, index });
			}
		} else if (message.role === "user") {
			list.push({ kind: "user", message, results: {}, index });
		} else if (message.role === "bashExecution") {
			list.push({ kind: "bash", message, results: {}, index });
		} else {
			list.push({ kind: "notice", message, results: {}, index });
		}
	}
	for (let position = 0; position < messages.value.length; position += 1) {
		const message = messages.value[position];
		if (message.role === "toolResult" && !used.has(message.toolCallId)) {
			list.push({ kind: "result", message, results: {}, index: loadedFrom.value + position });
		}
	}
	return list;
});

export const rows = computed(() => groupItems(items.value));

export const lastAnswerIndex = computed(() => {
	let index = -1;
	for (const item of items.value) {
		if (item.kind !== "assistant") continue;
		const answered = item.message.errorMessage || blocksOf(item.message).some((block) => block?.type === "text" && block.text?.trim());
		if (answered) index = Math.max(index, item.index);
	}
	return index;
});

/* ------------------------------------------------------------------ transcript: windowing */
const WIN_MAX = 60;
const WIN_STEP = 24;
const WIN_ESTIMATE = 88;
export const rowHeight = ref(WIN_ESTIMATE);
function learnRowHeight(measured, count) {
	if (!(measured > 0) || count <= 0) return;
	const sample = Math.min(600, Math.max(16, measured / count));
	rowHeight.value = rowHeight.value * 0.5 + sample * 0.5;
}
export const runStart = ref(0);
export const runEnd = ref(Number.POSITIVE_INFINITY);
export const padPx = ref(0);
export const topMessage = ref(0);
export const stick = ref(true);
export const visibleRows = computed(() => rows.value.slice(runStart.value, runEnd.value));
export const tailPad = computed(() =>
	runEnd.value === Number.POSITIVE_INFINITY ? 0 : Math.max(0, rows.value.length - runEnd.value) * rowHeight.value,
);
export const tasks = computed(() => state.value.tasks ?? []);
export const railMarks = computed(() => tasks.value);
export const railOverflow = ref(false);

function onRailResize() {
	hideRailTip();
	updateRailOverflow();
}

export function updateRailOverflow() {
	const el = refs.railList();
	railOverflow.value = !!el && el.scrollHeight > el.clientHeight + 2;
}

export function scrollRail(direction) {
	const el = refs.railList();
	if (!el) return;
	const page = Math.max(90, Math.round(el.clientHeight * 0.8));
	el.scrollBy({ top: direction * page, behavior: "smooth" });
}

export const railTip = ref(null);

export function showRailTip(event, task) {
	const rect = event.currentTarget.getBoundingClientRect();
	const top = Math.min(Math.max(rect.top + rect.height / 2, 56), window.innerHeight - 56);
	railTip.value = { text: task.label, top };
}

export function hideRailTip() {
	railTip.value = null;
}

export function revealActiveTask() {
	const el = refs.railList();
	if (!el) return;
	const dot = el.querySelector(".rail-dot.active");
	if (!(dot instanceof HTMLElement)) return;
	const view = el.getBoundingClientRect();
	const rect = dot.getBoundingClientRect();
	if (rect.top < view.top) el.scrollTop -= view.top - rect.top + 8;
	else if (rect.bottom > view.bottom) el.scrollTop += rect.bottom - view.bottom + 8;
}

export const activeTaskIndex = computed(() => {
	const list = tasks.value;
	if (list.length === 0) return -1;
	if (stick.value) return list[list.length - 1].index;
	let index = -1;
	for (const task of list) {
		if (task.index > topMessage.value) break;
		index = task.index;
	}
	return index;
});

watch(activeTaskIndex, () => nextTick(revealActiveTask));
watch(railMarks, () =>
	nextTick(() => {
		updateRailOverflow();
		revealActiveTask();
	}),
);

export const rowByMessage = computed(() => {
	const map = new Map();
	rows.value.forEach((row, index) => {
		const first = row.kind === "process" ? row.steps[0] : row;
		if (typeof first?.index === "number") map.set(first.index, index);
	});
	return map;
});

export const rowKey = (row) => {
	const first = row.kind === "process" ? row.steps[0] : row;
	const index = typeof first?.index === "number" ? first.index : -1;
	return `${row.kind}:${index}:${first?.part ?? ""}`;
};

export const workingRowKey = computed(() => {
	if (!streaming.value || live.value?.thinking || live.value?.text) return "";
	const last = visibleRows.value[visibleRows.value.length - 1];
	return last?.kind === "process" ? rowKey(last) : "";
});

export const liveRowKey = computed(() => {
	if (!streaming.value || !live.value?.thinking || runEnd.value !== Number.POSITIVE_INFINITY) return "";
	const last = visibleRows.value[visibleRows.value.length - 1];
	return last?.kind === "process" ? rowKey(last) : "";
});
export const liveHosted = computed(() => liveRowKey.value !== "");
export const liveHasText = computed(() => Boolean(live.value?.text));

export const waitingForModel = computed(() => {
	if (imageJobs.value.length) return false;
	if (!streaming.value && !turnPending.value) return false;
	if (liveHasText.value || Boolean(live.value?.thinking)) return false;
	if (workingRowKey.value || liveRowKey.value) return false;
	return true;
});

const lastUserStamp = computed(() => {
	for (let i = messages.value.length - 1; i >= 0; i -= 1) {
		const message = messages.value[i];
		if (message?.role === "user" && typeof message.timestamp === "number" && Number.isFinite(message.timestamp)) {
			return message.timestamp;
		}
	}
	return null;
});
const runAnchor = ref(null);
export const nowTick = ref(0);
let elapsedTimer = null;
watch([streaming, turnPending], () => {
	const busy = streaming.value || turnPending.value;
	if (busy) {
		if (runAnchor.value === null) {
			runAnchor.value = Date.now();
			nowTick.value = runAnchor.value;
		}
		if (!elapsedTimer) elapsedTimer = setInterval(() => (nowTick.value = Date.now()), 1000);
	} else {
		runAnchor.value = null;
		clearInterval(elapsedTimer);
		elapsedTimer = null;
	}
}, { immediate: true });

export const turnStartedAt = computed(() => {
	if (!streaming.value && !turnPending.value) return null;
	return lastUserStamp.value ?? runAnchor.value;
});

export const elapsedLabel = computed(() => {
	if (turnStartedAt.value === null) return "";
	const total = Math.max(0, Math.floor((nowTick.value - turnStartedAt.value) / 1000));
	const pad = (n) => String(n).padStart(2, "0");
	if (total < 60) return `${total}s`;
	const minutes = Math.floor(total / 60);
	if (minutes < 60) return `${minutes}:${pad(total % 60)}`;
	return `${Math.floor(minutes / 60)}:${pad(minutes % 60)}:${pad(total % 60)}`;
});

export const openRows = ref(new Set());
export function setRowOpen(key, open) {
	const next = new Set(openRows.value);
	if (open) next.add(key);
	else next.delete(key);
	openRows.value = next;
}

export const stepsLoaded = reactiveSet();
export const stepsLoading = reactiveSet();
export const stepsFailed = reactiveSet();

const rowTrimmed = (row) =>
	row.kind === "process" &&
	row.steps.some(
		(step) => step.message?.trimmed || Object.values(step.results ?? {}).some((result) => result?.trimmed),
	);

let transcriptVersion = 0;

export async function ensureSteps(row) {
	const key = rowKey(row);
	if (!rowTrimmed(row) || stepsLoaded.has(key) || stepsLoading.has(key)) return;
	const version = transcriptVersion;
	stepsLoading.add(key);
	stepsFailed.delete(key);
	const first = row.steps[0]?.index ?? 0;
	const last = row.steps[row.steps.length - 1]?.index ?? first;
	try {
		const response = await fetch(api(`steps?from=${first}&to=${last}`));
		if (!response.ok) throw new Error(`steps ${response.status}`);
		const page = await response.json();
		if (version !== transcriptVersion) return;
		mergeSteps(page);
		stepsLoaded.add(key);
	} catch {
		if (version === transcriptVersion) stepsFailed.add(key);
	} finally {
		if (version === transcriptVersion) stepsLoading.delete(key);
	}
}

function mergeSteps(page) {
	const entries = page.messages ?? [];
	for (let i = 0; i < entries.length; i++) {
		const position = page.from + i - loadedFrom.value;
		if (position >= 0 && position < messages.value.length) messages.value[position] = entries[i];
	}
	if (entries.length) triggerRef(messages);
}

export function onRowToggle(row, event) {
	const open = Boolean(event.target?.open);
	setRowOpen(rowKey(row), open);
	if (open) void ensureSteps(row);
}

export function claimLiveRow() {
	if (!dom.transcriptBody?.querySelector(".msg.live .process[open]")) return;
	const target = rows.value.filter((row) => row.kind === "process").at(-1);
	if (!target) return;
	const next = new Set(openRows.value);
	next.add(rowKey(target));
	openRows.value = next;
}

export const rowWorking = (row) => {
	const key = rowKey(row);
	return key === workingRowKey.value || key === liveRowKey.value;
};

const GENERATIVE_TOOLS = new Set(["image_gen", "tts"]);
// Some hosts start execution before the assistant row has arrived.
export const unplacedImageJobs = computed(() => {
	if (!imageJobs.value.length) return [];
	const placed = new Set();
	for (const row of rows.value) {
		if (row.kind !== "process") continue;
		for (const step of row.steps) {
			for (const block of blocksOf(step.message)) if (block?.type === "toolCall") placed.add(block.id);
		}
	}
	return imageJobs.value.filter(job => !placed.has(job.id));
});

export function promotedMedia(row, jobs = []) {
	if (row.kind !== "process") return [];
	const out = [];
	const collect = (toolName, content) => {
		if (!GENERATIVE_TOOLS.has(toolName)) return;
		out.push(...imagesOf(content), ...audioOf(content));
	};
	for (const step of row.steps) {
		if (step.kind === "result") collect(step.message?.toolName, step.message?.content);
		else for (const block of blocksOf(step.message)) {
			if (block?.type !== "toolCall") continue;
			const result = step.results?.[block.id];
			if (result) collect(result.toolName ?? block.name, result.content);
			else if (block.name === "image_gen") {
				const job = jobs.find(job => job.id === block.id);
				if (job) out.push(job);
			}
		}
	}
	return out;
}

export const materialItems = computed(() => {
	const out = [];
	for (const message of messages.value) {
		if (message.role !== "toolResult") continue;
		if (message.toolName !== "image_gen") out.push(...imagesOf(message.content));
		out.push(...audioOf(message.content));
	}
	return out;
});
export const materialOpen = ref(false);

export const messageOfRow = (index) => {
	const row = rows.value[index];
	const first = row?.kind === "process" ? row.steps[0] : row;
	return typeof first?.index === "number" ? first.index : -1;
};
const rowOf = (index) => dom.transcriptBody?.querySelector(`[data-row="${index}"]`) ?? null;
const topOf = (el) => el.getBoundingClientRect().top;

export function firstVisible() {
	const el = dom.transcript;
	if (!el) return null;
	const limit = topOf(el);
	for (const node of dom.transcriptBody?.querySelectorAll("[data-row]") ?? []) {
		const rect = node.getBoundingClientRect();
		if (rect.bottom > limit + 1) {
			const index = Number(node.dataset.row);
			return { index, message: messageOfRow(index), top: rect.top };
		}
	}
	return null;
}

export function openWindow() {
	const count = rows.value.length;
	runStart.value = Math.max(0, count - WIN_MAX);
	runEnd.value = Number.POSITIVE_INFINITY;
	padPx.value = runStart.value * rowHeight.value;
	topMessage.value = messageOfRow(runStart.value);
}

export function trimWindow() {
	const limit = firstVisible()?.index ?? runStart.value;
	const excess = Math.min(rows.value.length - runStart.value - WIN_MAX, limit - runStart.value);
	if (excess <= 0) return;
	const anchor = rowOf(runStart.value);
	const dropped = rowOf(runStart.value + excess);
	if (!anchor || !dropped) return;
	const measured = topOf(dropped) - topOf(anchor);
	if (measured > 0) learnRowHeight(measured, excess);
	padPx.value += measured;
	runStart.value += excess;
}

watch(() => rows.value.length, () => {
	if (!stick.value) trimWindow();
});

export const loadingOlder = ref(false);
export const hasOlder = computed(() => loadedFrom.value > 0);

export async function loadOlder() {
	if (loadingOlder.value || loadedFrom.value === 0) return 0;
	const version = transcriptVersion;
	loadingOlder.value = true;
	try {
		const response = await fetch(api(`messages?before=${loadedFrom.value}`));
		if (!response.ok) return 0;
		const page = await response.json();
		if (version !== transcriptVersion) return 0;
		const older = page.messages ?? [];
		const before = rows.value.length;
		messages.value = [...older, ...messages.value];
		loadedFrom.value = page.from ?? 0;
		const added = rows.value.length - before;
		if (added === 0) return 0;
		const grow = added * rowHeight.value;
		runStart.value += added;
		if (runEnd.value !== Number.POSITIVE_INFINITY) runEnd.value += added;
		padPx.value += grow;
		await nextTick();
		const el = dom.transcript;
		if (el) {
			writeScrollTop(el, el.scrollTop + grow);
			lastScrollTop = el.scrollTop;
		}
		return added;
	} catch {
		if (version === transcriptVersion) showNotice("无法加载更早的消息，请重试");
		return 0;
	} finally {
		if (version === transcriptVersion) loadingOlder.value = false;
	}
}

let expanding = false;
const PAD_MARGIN = 600;

export function padVisible() {
	const el = dom.transcript;
	if (!el || runStart.value === 0) return false;
	const behind = padPx.value - el.scrollTop;
	return behind > -PAD_MARGIN && behind < el.clientHeight + PAD_MARGIN;
}

export function tailPadVisible() {
	const el = dom.transcript;
	const body = dom.transcriptBody;
	if (!el || !body || runEnd.value === Number.POSITIVE_INFINITY) return false;
	const bottom = body.getBoundingClientRect().bottom - el.getBoundingClientRect().top + el.scrollTop;
	return bottom - (el.scrollTop + el.clientHeight) < PAD_MARGIN;
}

function settlePad() {
	const el = dom.transcript;
	if (runStart.value !== 0 || padPx.value <= 0) return;
	const leftover = padPx.value;
	padPx.value = 0;
	if (el) {
		writeScrollTop(el, Math.max(0, el.scrollTop - leftover));
		lastScrollTop = el.scrollTop;
	}
}

export async function expandWindow() {
	if (expanding) return;
	if (runStart.value === 0) {
		settlePad();
		if (!hasOlder.value) return;
		if ((await loadOlder()) === 0) return;
	}
	expanding = true;
	try {
		const el = dom.transcript;
		if (el) {
			for (let pass = 0; pass < 3; pass += 1) {
				const behind = padPx.value - el.scrollTop;
				if (behind < -PAD_MARGIN) break;
				const need = behind > 0 ? Math.ceil(behind / rowHeight.value) + WIN_STEP : WIN_STEP;
				const step = Math.min(need, WIN_MAX * 3);
				const anchor = firstVisible();
				const before = runStart.value;
				runStart.value = Math.max(0, before - step);
				const mounted = before - runStart.value;
				if (mounted === 0) break;
				await nextTick();
				const after = anchor && rowOf(anchor.index);
				if (!after || !anchor) break;
				const delta = topOf(after) - anchor.top;
				learnRowHeight(delta, mounted);
				const taken = Math.min(padPx.value, delta);
				padPx.value -= taken;
				const deficit = delta - taken;
				if (deficit > 0) {
					writeScrollTop(el, el.scrollTop + deficit);
					lastScrollTop = el.scrollTop;
				}
			}
		}
		settlePad();
	} finally {
		expanding = false;
	}
}

let extending = false;
export async function extendWindow() {
	if (extending || runEnd.value === Number.POSITIVE_INFINITY) return;
	extending = true;
	try {
		for (let pass = 0; pass < 4; pass += 1) {
			const end = Math.min(rows.value.length, runEnd.value + WIN_STEP);
			if (end <= runEnd.value) break;
			runEnd.value = end >= rows.value.length ? Number.POSITIVE_INFINITY : end;
			await nextTick();
			trimWindow();
			if (!tailPadVisible()) break;
		}
	} finally {
		extending = false;
	}
}

export async function jumpToTask(task) {
	let row = rowByMessage.value.get(task.index);
	if (row === undefined) {
		for (let guard = 0; loadedFrom.value > task.index && guard < 40; guard += 1) {
			if ((await loadOlder()) === 0) break;
		}
		row = rowByMessage.value.get(task.index);
	}
	if (row !== undefined) await jumpToRow(row);
}

export async function jumpToRow(target) {
	const el = dom.transcript;
	if (!el) return;
	const windowEnd = Math.min(runEnd.value, rows.value.length);
	if (target < runStart.value || target >= windowEnd - 2) {
		runStart.value = Math.max(0, target - 4);
		const end = Math.min(rows.value.length, target + WIN_STEP + 8);
		runEnd.value = end >= rows.value.length ? Number.POSITIVE_INFINITY : end;
		padPx.value = runStart.value * rowHeight.value;
		await nextTick();
	}
	const node = rowOf(target);
	if (!node) return;
	writeScrollTop(el, el.scrollTop + (topOf(node) - topOf(el)));
	lastScrollTop = el.scrollTop;
	topMessage.value = messageOfRow(target);
	stick.value = nearBottom();
}

/* ------------------------------------------------------------------ transcript: follow / scroll */
const FOLLOW_SLACK = 64;
const GESTURE_MS = 400;
let lastScrollTop = 0;
let lastGestureAt = 0;
let selfScrollAt = 0;
export let pointerHeld = false;

export function writeScrollTop(el, value) {
	selfScrollAt = performance.now();
	el.scrollTop = value;
}

export function nearBottom() {
	const el = dom.transcript;
	if (!el) return true;
	return el.scrollHeight - el.scrollTop - el.clientHeight <= FOLLOW_SLACK;
}

export function atBottom() {
	const el = dom.transcript;
	if (!el) return true;
	return el.scrollHeight - el.scrollTop - el.clientHeight <= 1;
}

export function markGesture() {
	lastGestureAt = performance.now();
}

export function onTranscriptScroll() {
	const el = dom.transcript;
	if (!el) return;
	if (performance.now() - selfScrollAt < 120) {
		lastScrollTop = el.scrollTop;
		return;
	}
	const first = firstVisible();
	topMessage.value = first?.message ?? messageOfRow(runStart.value);
	if (padVisible()) void expandWindow();
	else if (hasOlder.value && runStart.value === 0 && el.scrollTop < 400) void expandWindow();
	else if (tailPadVisible()) void extendWindow();
	const movedUp = el.scrollTop < lastScrollTop - 2;
	lastScrollTop = el.scrollTop;
	if (!movedUp) {
		stick.value = nearBottom();
		return;
	}
	const fromUser = pointerHeld || performance.now() - lastGestureAt < GESTURE_MS;
	if (!fromUser) {
		if (stick.value) follow();
		return;
	}
	stick.value = false;
}

function wheelTarget(event) {
	if (!event.deltaY) return null;
	const start = event.target instanceof Element ? event.target : null;
	for (let node = start; node && node !== dom.transcript; node = node.parentElement) {
		const overflow = getComputedStyle(node).overflowY;
		if (overflow !== "auto" && overflow !== "scroll") continue;
		const canMove =
			event.deltaY < 0 ? node.scrollTop > 0 : node.scrollTop + node.clientHeight < node.scrollHeight - 1;
		if (canMove) return node;
	}
	return null;
}

export function onTranscriptWheel(event) {
	markGesture();
	if (wheelTarget(event)) return;
	if (event.deltaY < 0 && dom.transcript?.scrollTop > 0) stick.value = false;
}

export function onTranscriptTouch() {
	markGesture();
	if (!nearBottom()) stick.value = false;
}

export function onTranscriptPointerDown() {
	pointerHeld = true;
	markGesture();
}

export function onPointerRelease() {
	pointerHeld = false;
}

export const SCROLL_KEYS = new Set(["PageUp", "PageDown", "ArrowUp", "ArrowDown", "Home", "End", " "]);

let followFrame = 0;
let followTries = 0;
export function follow(force = false) {
	if (followFrame) return;
	followFrame = requestAnimationFrame(() => {
		followFrame = 0;
		const el = dom.transcript;
		if (!el || !stick.value || editing.value) return;
		if (!force && !appSettings.autoScroll && streaming.value) {
			stick.value = false;
			return;
		}
		trimWindow();
		writeScrollTop(el, el.scrollHeight);
		if (atBottom() || ++followTries > 2) followTries = 0;
		else follow(force);
	});
}

export function scrollToBottom() {
	if (runEnd.value !== Number.POSITIVE_INFINITY || rows.value.length - runStart.value > WIN_MAX * 2) openWindow();
	stick.value = true;
	follow(true);
}

/* ------------------------------------------------------------------ composer: model/thinking/proxy/stats */
export const modelLabel = computed(() => (composerModel.value?.name || composerModel.value?.id || "选择模型"));
export const proxy = computed(
	() => state.value.proxy ?? { configured: false, bypassed: false, http: null, https: null, bypass: "" },
);
export const proxyLine = computed(() => {
	const { http, https } = proxy.value;
	const host = (url) => url.replace(/^https?:\/\//i, "");
	if (!http && !https) return "当前会话未配置代理";
	if (http && http === https) return `http + https ${host(http)}`;
	return [http ? `http ${host(http)}` : "http direct", https ? `https ${host(https)}` : "https direct"].join(" · ");
});
export const filteredModels = computed(() => {
	const query = modelQuery.value.trim().toLowerCase();
	const models = state.value.models ?? [];
	if (!query) return models;
	return models.filter(
		(model) =>
			model.id.toLowerCase().includes(query) ||
			(model.name ?? "").toLowerCase().includes(query) ||
			model.provider.toLowerCase().includes(query),
	);
});
export const isCurrentModel = (model) =>
	composerModel.value?.provider === model.provider && composerModel.value?.id === model.id;

export const sessionTitle = (session) => {
	if (!session) return "";
	const name = (session.name ?? "").trim();
	if (name) return name;
	const first = (session.firstMessage ?? "").trim().replace(/\s+/g, " ");
	return first.length > 60 ? `${first.slice(0, 60)}…` : first || String(session.id || session.sid || "未命名对话").slice(0, 8);
};

export const title = computed(
	() =>
		state.value.name ||
		sessionTitle(sessions.value.find((s) => s.path === currentFile.value)) ||
		`Nife ${modeLabel.value}`,
);

const LABEL_BLUE = [77, 147, 248];
const LABEL_VIOLET = [139, 92, 246];
export const thinkingLevels = computed(() => state.value.thinkingLevels ?? []);
export const thinkingIndex = computed(() => Math.max(thinkingLevels.value.indexOf(draft.value?.level ?? state.value.thinkingLevel), 0));
export const thinkingValue = computed(() => thinkingDraft.value ?? thinkingIndex.value);
const thinkingIsOff = computed(
	() => String(thinkingLevels.value[thinkingValue.value] ?? "").trim().toLowerCase() === "off",
);
export const thinkingTone = computed(() => {
	if (thinkingIsOff.value || thinkingLevels.value.length < 2) return "";
	const t = Math.max(0, (thinkingValue.value / (thinkingLevels.value.length - 1) - 1 / 3) / (1 - 1 / 3));
	const [r, g, b] = LABEL_BLUE.map((from, i) => Math.round(from + (LABEL_VIOLET[i] - from) * t));
	return `rgb(${r}, ${g}, ${b})`;
});

export const compact = (value) => {
	const n = Number(value) || 0;
	if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(1)}M`;
	if (n >= 1_000) return `${Math.round(n / 1000)}k`;
	return String(n);
};
export const money = (value) => {
	const cost = Number(value) || 0;
	if (cost === 0) return "";
	return cost < 0.01 ? `$${cost.toFixed(4)}` : `$${cost.toFixed(2)}`;
};

export const contextPercent = computed(() => {
	const usage = state.value.usage;
	return usage?.percent != null ? Math.min(100, Math.max(0, usage.percent)) : null;
});

export const sweepPercent = ref(0);
let sweepFrame = 0;
const SWEEP_PERIOD = 2800;
const SWEEP_RISE = 0.82;
function startSweep() {
	const base = contextPercent.value ?? 0;
	cancelAnimationFrame(sweepFrame);
	const startedAt = performance.now();
	const step = (now) => {
		if (!compacting.value) {
			sweepFrame = 0;
			return;
		}
		const elapsed = now - startedAt;
		const cycle = Math.floor(elapsed / SWEEP_PERIOD);
		const phase = (elapsed % SWEEP_PERIOD) / SWEEP_PERIOD;
		const floor = cycle === 0 ? base : 0;
		const t = Math.min(phase / SWEEP_RISE, 1);
		sweepPercent.value = floor + (100 - floor) * (1 - (1 - t) ** 3);
		sweepFrame = requestAnimationFrame(step);
	};
	sweepFrame = requestAnimationFrame(step);
}
watch(compacting, (running) => {
	if (running) {
		startSweep();
		return;
	}
	cancelAnimationFrame(sweepFrame);
	sweepFrame = 0;
});
export const progressPercent = computed(() => (compacting.value ? sweepPercent.value : (contextPercent.value ?? 0)));
export const statsVisible = computed(
	() => appSettings.showStats === "always" || (appSettings.showStats === "done" && !streaming.value),
);
export const approvalModeLabel = computed(
	() => APPROVAL_MODES.find((modeItem) => modeItem.value === appSettings.approvalMode)?.label ?? "完全权限",
);
export const approvalDesc = computed(
	() => APPROVAL_MODES.find((modeItem) => modeItem.value === appSettings.approvalMode)?.desc ?? "",
);
export const cacheHitRate = computed(() => {
	const stats = state.value.stats;
	if (!stats) return null;
	const { input = 0, cacheRead = 0, cacheWrite = 0 } = stats;
	const prompt = input + cacheRead + cacheWrite;
	if (!Number.isFinite(prompt) || prompt <= 0 || (cacheRead <= 0 && cacheWrite <= 0)) return null;
	return Math.round((cacheRead / prompt) * 100);
});
export const usageLine = computed(() => {
	const stats = state.value.stats;
	const usage = state.value.usage;
	const parts = [];
	if (usage?.contextWindow) {
		parts.push(
			usage.percent != null
				? `context ${compact(usage.tokens)} / ${compact(usage.contextWindow)} (${Math.round(usage.percent)}%)`
				: `context — / ${compact(usage.contextWindow)}`,
		);
	}
	if (cacheHitRate.value != null) parts.push(`cache ${cacheHitRate.value}%`);
	const cost = stats ? money(stats.cost) : "";
	if (cost) parts.push(cost);
	return parts.join(" · ");
});
export const usageDetail = computed(() => {
	const stats = state.value.stats;
	const usage = state.value.usage;
	const parts = [];
	if (stats) parts.push(`${stats.messages ?? 0} msgs`, `${stats.toolCalls ?? 0} tools`);
	if (usage?.contextWindow) {
		parts.push(
			usage.percent != null
				? `context ${compact(usage.tokens)} / ${compact(usage.contextWindow)} (${Math.round(usage.percent)}%)`
				: `context — / ${compact(usage.contextWindow)}`,
		);
	}
	if (stats) {
		parts.push(`in ${compact(stats.input)} out ${compact(stats.output)}`);
		if (stats.cacheRead || stats.cacheWrite) {
			const rate = cacheHitRate.value != null ? ` (${cacheHitRate.value}%)` : "";
			parts.push(`cache ${compact(stats.cacheRead)}${rate}`);
		}
		const cost = money(stats.cost);
		if (cost) parts.push(cost);
	}
	return parts.join(" · ");
});

export const when = (value) => {
	const date = new Date(value);
	const minutes = Math.round((Date.now() - date.getTime()) / 60000);
	if (!Number.isFinite(minutes)) return "";
	if (minutes < 1) return "now";
	if (minutes < 60) return `${minutes}m`;
	if (minutes < 1440) return `${Math.round(minutes / 60)}h`;
	return date.toLocaleDateString();
};

export function onComposerKeydown(event) {
	if (event.key !== "Enter" || event.altKey || event.isComposing || event.nativeEvent?.isComposing || event.keyCode === 229) return;
	const modifier = event.ctrlKey || event.metaKey;
	const sendWithModifier = appSettings.sendKey === "ctrl-enter";
	if (sendWithModifier ? !modifier : modifier || event.shiftKey) return;
	event.preventDefault();
	send();
}

export async function compactContext() {
	if (compacting.value) return;
	const owner = activeConversation.value;
	menu.value = null;
	compacting.value = true;
	const result = await postDetailed("compact", {});
	if (owner !== activeConversation.value) {
		owner.compacting = false;
		return;
	}
	if (!result.ok) {
		compacting.value = false;
		showNotice((result.message || "上下文压缩失败").replace(/^error:\s*/i, ""));
		return;
	}
	await loadState();
	owner.compacting = false;
	if (owner !== activeConversation.value) return;
	queuePaused.value = false;
	void drain();
}

/* ------------------------------------------------------------------ streaming deltas */
function scheduleFlush() {
	if (frame) return;
	frame = requestAnimationFrame(() => {
		frame = 0;
		if (!live.value) {
			pendingText = "";
			pendingThinking = "";
			return;
		}
		if (pendingText) {
			live.value.text += pendingText;
			pendingText = "";
		}
		if (pendingThinking) {
			live.value.thinking += pendingThinking;
			pendingThinking = "";
		}
	});
}

function applyDelta(delta) {
	if (!delta) return;
	if (delta.type === "text_delta") pendingText += delta.delta;
	else if (delta.type === "thinking_delta") pendingThinking += delta.delta;
	else if (delta.type === "error") pendingText += `\n${delta.error?.errorMessage ?? "请求失败"}`;
	else return;
	scheduleFlush();
}

function push(message) {
	messages.value.push(message);
	triggerRef(messages);
}

function stampEntryId({ entryId, promptKey }) {
	if (!entryId || !promptKey) return;
	const index = messages.value.findLastIndex((message) => message.role === "user" && message.promptKey === promptKey);
	if (index < 0 || messages.value[index].entryId) return;
	messages.value[index] = { ...messages.value[index], entryId };
	if (editing.value?.promptKey === promptKey) editing.value.entryId = entryId;
	triggerRef(messages);
}

/* ------------------------------------------------------------------ running/pinned status sync */
const liveStatus = new Map();
let statusClock = 0;

function rememberStatus(path, running, done) {
	if (!path) return;
	liveStatus.set(path, { running: Boolean(running), done: Boolean(done) });
	if (!running && done) finishedRunning.set(path, Date.now());
	else if (running) finishedRunning.delete(path);
	statusClock += 1;
}

function sweepFinishedRunningRows() {
	const now = Date.now();
	let expired = 0;
	for (const [path, started] of finishedRunning) {
		if (now - started >= RUNNING_DONE_TTL_MS) {
			finishedRunning.delete(path);
			expired += 1;
		}
	}
	if (!expired) return;
	const kept = runningRows.value.filter((row) => row.private || row.running || !row.done || finishedRunning.has(row.path));
	if (kept.length !== runningRows.value.length) runningRows.value = kept;
}

function withLiveStatus(list, clock) {
	if (statusClock === clock) return list;
	return list.map((row) => {
		const known = liveStatus.get(row.path);
		return known ? { ...row, ...known } : row;
	});
}

function trackRunning(payload) {
	if (payload.type !== "session_status" || !payload.path) return;
	const path = payload.path;
	const existing = runningRows.value.find((row) => row.path === path);
	const running = Boolean(payload.running);
	const done = !running && Boolean(payload.done);
	const row = {
		...(existing ?? {}),
		sid: payload.sid ?? existing?.sid,
		path,
		name: payload.name || existing?.name || projectName(payload.cwd) || "Running",
		cwd: payload.cwd || existing?.cwd || "",
		...(payload.device || existing?.device ? { device: payload.device || existing.device } : {}),
		...(payload.private || existing?.private ? { private: Boolean(payload.private ?? existing?.private) } : {}),
		running,
		done,
	};
	if (running) {
		finishedRunning.delete(path);
		row.finishedAt = undefined;
	} else if (done) {
		finishedRunning.set(path, existing?.finishedAt ?? Date.now());
		row.finishedAt = finishedRunning.get(path);
	} else {
		finishedRunning.delete(path);
		if (row.private) {
			runningRows.value = [row, ...runningRows.value.filter((entry) => entry.path !== path)];
			return;
		}
		if (!existing) return;
		runningRows.value = runningRows.value.filter((entry) => entry.path !== path);
		return;
	}
	runningRows.value = existing
		? runningRows.value.map((entry) => (entry.path === path ? row : entry))
		: [row, ...runningRows.value];
}

function patchSessionRow(path, patch) {
	if (!path) return;
	if ("running" in patch) rememberStatus(path, patch.running, patch.done);
	let touched = false;
	for (const list of Object.values(sessionsByProject.value)) {
		for (const session of list) {
			if (session.path === path) {
				Object.assign(session, patch);
				touched = true;
			}
		}
	}
	for (const session of pinnedRows.value) {
		if (session.path === path) {
			Object.assign(session, patch);
			touched = true;
		}
	}
	if (touched) {
		triggerRef(sessionsByProject);
		triggerRef(pinnedRows);
	}
}

function sessionFinished(payload) {
	const known = sessions.value.find((session) => session.path === payload.path);
	const label = known ? sessionTitle(known) : payload.name || projectName(payload.cwd) || "会话";
	showNotice(`「${label}」已完成`);
	void loadGroups({ refresh: true });
}

function fromOtherSession(payload) {
	if (!payload.sid || payload.sid === sessionSid()) return false;
	if (payload.type === "dialog") return false;
	if (payload.type === "session_status") {
		patchSessionRow(payload.path, { running: Boolean(payload.running), done: Boolean(payload.done) });
		if (!payload.running && payload.done) sessionFinished(payload);
		return true;
	}
	if (payload.type === "sessions_changed" || payload.type === "notice") {
		if (payload.type === "notice" && payload.text) showNotice(payload.text);
		if (payload.type === "sessions_changed") void loadGroups({ refresh: true });
		return true;
	}
	return true;
}

/* ------------------------------------------------------------------ dialogs (bridge) */
export const dialogs = ref([]);
export const dialog = computed(() => dialogs.value[0]);
export const answering = ref(false);
export const dialogError = ref("");

export async function answer(value) {
	const request = dialog.value;
	if (!request || answering.value) return;
	answering.value = true;
	const result = await postDetailed("dialog", { id: request.id, value });
	answering.value = false;
	if (result.ok || result.status === 404) dialogs.value = dialogs.value.filter((entry) => entry.id !== request.id);
	else if (dialog.value?.id === request.id) dialogError.value = "回复未送达，请重试";
	await nextTick();
	refs.dialogCard()?.querySelector("input,textarea,button")?.focus();
}

/* ------------------------------------------------------------------ SSE handling */
export function handle(payload) {
	if (payload.type === "private_closed") {
		const current = sessionSid() === payload.sid;
		conversations.forget(payload.sid);
		runningRows.value = runningRows.value.filter((row) => row.sid !== payload.sid);
		finishedRunning.delete(payload.path);
		liveStatus.delete(payload.path);
		if (current && !privateBusy.value) {
			showNotice("这个隐私对话已结束，本地未保存会话文件");
			void openDestination({ sid: "host" });
		}
		return;
	}
	if (payload.type === "compaction_end") {
		const parked = conversations.parked(payload.private ? payload.sid : payload.path);
		if (parked) parked.compacting = false;
	}
	if (payload.type === "agent_settled") {
		const parked = conversations.parked(payload.private ? payload.sid : payload.path);
		if (parked) {
			parked.pending = false;
			if (payload.aborted) {
				observeAbort(parked, payload.lastAbortId);
				parked.paused = parked.queue.length > 0;
			}
		}
	}
	trackRunning(payload);
	if (fromOtherSession(payload)) return;
	if (payload.type !== "message_update") imageJobs.value = updateImageJobs(imageJobs.value, payload);
	switch (payload.type) {
		case "message_start":
			if (payload.message?.role === "assistant") {
				live.value = reactive({ text: "", thinking: "" });
				pendingText = "";
				pendingThinking = "";
				follow();
			}
			break;
		case "message_update":
			applyDelta(payload.delta);
			break;
		case "message_end": {
			live.value = null;
			pendingText = "";
			pendingThinking = "";
			push(payload.message);
			if (payload.message?.role === "assistant" && blocksOf(payload.message).some(isProcessBlock)) claimLiveRow();
			if (payload.message?.role === "user") scrollToBottom();
			else follow();
			break;
		}
		case "agent_start":
			streaming.value = true;
			turnPending.value = false;
			break;
		case "agent_settled":
			settleCount++;
			streaming.value = false;
			turnPending.value = false;
			if (live.value && !live.value.text && !live.value.thinking) live.value = null;
			observeAbort(activeConversation.value, payload.lastAbortId);
			queuePaused.value = payload.aborted && queue.value.length > 0;
			refreshMeta();
			void drain();
			break;
		case "session_status":
			patchSessionRow(payload.path, { running: Boolean(payload.running), done: Boolean(payload.done) });
			break;
		case "session_info_changed":
			state.value.name = payload.name;
			break;
		case "notice":
			if (payload.text) showNotice(payload.text);
			break;
		case "worker_error":
			showNotice(payload.error || "后台会话发生错误");
			break;
		case "state_changed":
			void refreshMeta();
			break;
		case "mode_changed": {
			const next = normalizeMode(payload.mode);
			if (next !== mode.value && !syncing) void loadState();
			break;
		}
		case "stats":
			state.value.stats = payload.stats;
			state.value.usage = payload.usage ?? null;
			break;
		case "subagents":
			subagents.value = payload.running ?? [];
			break;
		case "tunnel":
			state.value.tunnel = payload.tunnel;
			if (payload.ports) state.value.ports = payload.ports;
			break;
		case "services":
			state.value.services = payload.services;
			if (payload.ports) state.value.ports = payload.ports;
			noteServices(payload.services);
			break;
		case "thinking_level_changed":
			state.value.thinkingLevel = payload.level;
			thinkingDraft.value = null;
			break;
		case "session_start":
		case "session_switch":
			if (payload.type === "session_switch" && payload.sid) break;
			workspaceMenu.value = false;
			if (queue.value.length > 0) {
				queuePaused.value = true;
				showNotice("会话已切换，待发送队列已暂停");
			}
			cancelEdit();
			void loadState().then((ok) => ok && loadGroups({ reveal: true }));
			break;
		case "sessions_changed":
			loadGroups({ refresh: true });
			break;
		case "entry_id":
			stampEntryId(payload);
			break;
		case "session_tree":
			if (!movingBranch.value) loadState().catch(() => {});
			break;
		case "compaction_start":
			compacting.value = true;
			break;
		case "compaction_end":
			if (!payload.ok) {
				compacting.value = false;
				break;
			}
			queuePaused.value = false;
			void finishCompaction(activeConversation.value);
			break;
		case "dialogs":
			dialogs.value = payload.dialogs ?? [];
			break;
		case "dialog_closed":
			dialogs.value = dialogs.value.filter((request) => request.id !== payload.id);
			break;
		case "dialog":
			if (!dialogs.value.some((request) => request.id === payload.id)) dialogs.value = [...dialogs.value, payload];
			break;
		default:
			break;
	}
}

async function finishCompaction(owner) {
	await loadState();
	owner.compacting = false;
	if (activeConversation.value === owner) void drain();
}

const transcriptEvents = new Set(["message_start", "message_update", "message_end", "entry_id", "agent_start", "agent_settled",
	"tool_execution_start", "tool_execution_end"]);
let snapshotId = 0;
let syncing;
let firstConnection = true;

export function connect() {
	source?.close();
	online.value = false;
	source = new EventSource(api("events"));
	const stream = source;
	source.onopen = async () => {
		if (source !== stream) return;
		await loadState();
	};
	source.onerror = async () => {
		if (source !== stream) return;
		online.value = false;
		if (stream.readyState === EventSource.CLOSED) {
			if (await passwordGate()) return;
			connectionError.value = "连接失败，请检查终端里的 /webui 链接和凭证";
		} else if (!state.value.sessionId) connectionError.value = "无法连接 Nife，正在重试";
	};
	source.onmessage = (event) => {
		if (source !== stream) return;
		const payload = JSON.parse(event.data);
		const id = Number(event.lastEventId);
		if (id && transcriptEvents.has(payload.type)) {
			if (syncing && payload.sid === syncing.target) {
				syncing.events.push({ id, payload });
				return;
			}
			if (payload.sid === sessionSid() && id <= snapshotId) return;
		}
		handle(payload);
	};
}

function snapshotReady() {
	if (online.value || source?.readyState !== EventSource.OPEN) return;
	online.value = true;
	if (firstConnection) {
		firstConnection = false;
		void post("approval", { mode: appSettings.approvalMode });
		noteServices(state.value.services);
		setTimeout(() => {
			servicesReady = true;
		}, 3000);
		void finishTunnelDisconnect();
		if (!dialog.value && !searchOpen.value) dom.inputEl?.focus();
	}
	void loadGroups({ reveal: true, refresh: true });
	void drain();
}

let stateRequest = 0;
let metaRequest = 0;

export async function loadState(destination, moveDraft = false) {
	if (switching.value && !destination) return false;
	const request = ++stateRequest;
	const runningClock = statusClock;
	let target = destination?.sid || sessionSid();
	const buffer = { target, events: syncing?.target === target ? syncing.events : [] };
	syncing = buffer;
	let loaded;
	try {
		let response = await fetch(api("state", target));
		if (request !== stateRequest) return false;
		if (response.status === 404 && !destination) {
			const path = sessionFile();
			if (path) {
				const reattach = await postDetailed("attach", { path });
				if (request !== stateRequest) return false;
				target = reattach.ok ? reattach.data?.sid : "host";
			} else {
				conversations.forget(target);
				target = "host";
			}
			if (target === "host") showNotice("原会话已结束，已返回终端会话");
			buffer.target = target;
			buffer.events.length = 0;
			response = await fetch(api("state", target));
		}
		if (!response.ok) {
			if (response.status === 401 && (await passwordGate())) return false;
			throw new Error(response.status === 401 ? "连接凭证已失效，请打开终端里最新的 /webui 链接" : `无法载入会话（${response.status}）`);
		}
		loaded = await response.json();
		if (request !== stateRequest) return false;
		if (loaded.sid !== target) throw new Error("会话已变化，请重试");
	} catch (error) {
		if (request !== stateRequest) return false;
		if (!state.value.sessionId || !destination) connectionError.value = error.message;
		else showNotice(error.message || "无法打开会话");
		for (const { id, payload } of buffer.events) {
			if (target !== sessionSid() || id > snapshotId) handle(payload);
		}
		return false;
	} finally {
		if (syncing === buffer) syncing = undefined;
	}
	connectionError.value = "";
	metaRequest++;
	transcriptVersion++;
	loadingOlder.value = false;
	if (state.value.sessionId !== loaded.sessionId || state.value.sid !== loaded.sid) {
		if (voiceClient.value || voice.state !== "idle") cancelVoice(true);
		cancelEdit();
		closeViewer();
		materialOpen.value = false;
		nextTick(resize);
	}
	conversations.select(loaded, moveDraft);
	observeAbort(activeConversation.value, loaded.lastAbortId);
	setSessionSid(loaded.sid, loaded.private ? "" : loaded.sessionFile);
	const { messages: page, ...metadata } = loaded;
	state.value = reactive(metadata);
	if (statusClock === runningClock) {
		runningRows.value = Array.isArray(loaded.runningSessions) ? loaded.runningSessions : [];
		finishedRunning.clear();
		for (const row of runningRows.value) if (row.done && !row.running) finishedRunning.set(row.path, row.finishedAt ?? Date.now());
		sweepFinishedRunningRows();
	}
	syncTitle();
	if (loaded.update?.outOfDate && !updateNotified) {
		updateNotified = true;
		setTimeout(() => showNotice(`nife-webui 有新版本 (${loaded.update.latest})，在「设置 → 关于」更新`), 1500);
	}
	mode.value = normalizeMode(loaded.mode);
	subagents.value = loaded.subagents ?? [];
	openRows.value = new Set();
	stepsLoaded.clear();
	stepsLoading.clear();
	stepsFailed.clear();
	messages.value = page ?? [];
	loadedFrom.value = loaded.loadedFrom ?? 0;
	streaming.value = Boolean(loaded.streaming);
	imageJobs.value = snapshotImageJobs(messages.value, streaming.value);
	live.value = loaded.live ? reactive({ text: loaded.live.text ?? "", thinking: loaded.live.thinking ?? "" }) : null;
	pendingText = "";
	pendingThinking = "";
	currentFile.value = loaded.sessionFile || "";
	turnPending.value = false;
	openWindow();
	scrollToBottom();
	snapshotId = loaded.eventId ?? 0;
	for (const { id, payload } of buffer.events) if (id > snapshotId) handle(payload);
	snapshotReady();
	return true;
}

export async function refreshMeta() {
	const request = ++metaRequest;
	try {
		const response = await fetch(api("state?meta=1"));
		if (!response.ok) return;
		const { messages: _, ...loaded } = await response.json();
		if (request !== metaRequest || loaded.sid !== sessionSid() || loaded.sessionId !== state.value.sessionId) return;
		state.value = reactive({ ...state.value, ...loaded });
		syncTitle();
	} catch {
		// Reconnect refreshes the authoritative snapshot.
	}
}

export function syncTitle() {
	const machine = state.value?.machine;
	const remote = state.value?.remote;
	const where = remote ? `ssh:${remote.alias}` : machine?.label;
	const project = remote ? String(remote.path || "").split("/").filter(Boolean).pop() : projectName(state.value?.cwd);
	document.title = [where, project].filter(Boolean).join(" · ") || "Nife";
}

/* ------------------------------------------------------------------ lifecycle */
let resizeObserver = null;
let mediaQuery = null;
let mediaHandler = null;
let systemThemeQuery = null;
let keyHandler = null;
const trackedNodes = { transcript: null, transcriptBody: null };

export function setTranscriptNode(el) {
	dom.transcript = el;
	if (resizeObserver && el !== trackedNodes.transcript) {
		if (trackedNodes.transcript) resizeObserver.unobserve(trackedNodes.transcript);
		if (el) resizeObserver.observe(el);
		trackedNodes.transcript = el;
	}
}

export function setTranscriptBodyNode(el) {
	dom.transcriptBody = el;
	if (resizeObserver && el !== trackedNodes.transcriptBody) {
		if (trackedNodes.transcriptBody) resizeObserver.unobserve(trackedNodes.transcriptBody);
		if (el) resizeObserver.observe(el);
		trackedNodes.transcriptBody = el;
	}
}

function closePopupMenus() {
	menu.value = null;
	tunnelMenu.value = false;
	contextMenu.value = null;
	workspaceMenu.value = false;
}

export function mount() {
	mediaQuery = window.matchMedia("(max-width: 820px)");
	systemThemeQuery = window.matchMedia("(prefers-color-scheme: light)");
	systemThemeQuery.addEventListener("change", applyAppSettings);
	narrow.value = mediaQuery.matches;
	mediaHandler = (event) => {
		narrow.value = event.matches;
		if (!event.matches) sidebarOpen.value = false;
	};
	mediaQuery.addEventListener("change", mediaHandler);

	window.addEventListener("click", closePopupMenus);
	window.addEventListener("dragover", onDragOver);
	window.addEventListener("dragleave", onDragLeave);
	window.addEventListener("drop", onDrop);
	window.addEventListener("pointerup", onPointerRelease);
	window.addEventListener("pointercancel", onPointerRelease);
	window.addEventListener("resize", onRailResize);

	keyHandler = (event) => {
		if (event.defaultPrevented || event.isComposing || event.keyCode === 229) return;
		if (dialog.value) {
			if (event.key === "Escape") {
				event.preventDefault();
				void answer(undefined);
			}
			return;
		}
		if (SCROLL_KEYS.has(event.key)) markGesture();
		if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === "k" && !settingsOpen.value && !viewerImage.value) {
			event.preventDefault();
			toggleSearch();
			return;
		}
		if ((event.metaKey || event.ctrlKey) && event.key === ",") {
			event.preventDefault();
			if (settingsOpen.value) closeSettings();
			else void openSettings("general");
			return;
		}
		if (shortcutsIdle()) {
			if (event.target === dom.inputEl && event.key === "Tab" && event.shiftKey && !event.ctrlKey && !event.metaKey && !event.altKey) {
				event.preventDefault();
				cycleThinkingLevel();
				return;
			}
			if ((event.ctrlKey || event.metaKey) && !event.altKey && !event.shiftKey && event.key.toLowerCase() === "l") {
				event.preventDefault();
				cycleModel();
				return;
			}
			const newConversationKey = event.code === "KeyN" || event.key.toLowerCase() === "n";
			if ((event.ctrlKey || event.metaKey) && !event.shiftKey && newConversationKey) {
				event.preventDefault();
				void newSession();
				return;
			}
			if ((event.ctrlKey || event.metaKey) && !event.altKey && !event.shiftKey && event.key.toLowerCase() === "m") {
				event.preventDefault();
				toggleWorkChat();
				return;
			}
		}
		if (event.key !== "Escape") return;
		if (voice.state !== "idle" || voiceClient.value) {
			event.preventDefault();
			cancelVoice();
			return;
		}
		if (viewerImage.value) {
			closeViewer();
			return;
		}
		if (menu.value || tunnelMenu.value || contextMenu.value) {
			menu.value = null;
			tunnelMenu.value = false;
			contextMenu.value = null;
			return;
		}
		if (workspaceMenu.value) {
			closeWorkspacePicker();
			return;
		}
		if (deleteQueue.value.length) {
			cancelDelete();
			return;
		}
		if (renaming.value) {
			cancelRename();
			return;
		}
		if (selecting.value) {
			exitSelect();
			return;
		}
		if (searchOpen.value) {
			closeSearch();
			return;
		}
		if (settingsOpen.value) {
			if (modelForm.value) {
				cancelModelForm();
				return;
			}
			closeSettings();
			return;
		}
		dismissEdit();
		if (narrow.value) sidebarOpen.value = false;
	};
	window.addEventListener("keydown", keyHandler);

	connect();

	resizeObserver = new ResizeObserver(() => follow());
	if (dom.transcript) {
		resizeObserver.observe(dom.transcript);
		trackedNodes.transcript = dom.transcript;
	}
	if (dom.transcriptBody) {
		resizeObserver.observe(dom.transcriptBody);
		trackedNodes.transcriptBody = dom.transcriptBody;
	}
	nextTick(() => {
		updateRailOverflow();
		revealActiveTask();
	});
}

export function unmount() {
	source?.close();
	source = undefined;
	stateRequest++;
	searchAbort?.abort();
	clearTimeout(searchTimer);
	clearTimeout(noticeTimer);
	cancelAnimationFrame(frame);
	cancelAnimationFrame(followFrame);
	systemThemeQuery?.removeEventListener("change", applyAppSettings);
	cancelAnimationFrame(sweepFrame);
	if (drainTimer) clearTimeout(drainTimer);
	const activeVoice = voiceClient.value;
	if (activeVoice) {
		if (activeVoice.id) cancelVoiceBeacon(activeVoice.id);
		void activeVoice.cancel();
	}
	stopVoiceTimer();
	clearInterval(elapsedTimer);
	elapsedTimer = null;
	resizeObserver?.disconnect();
	resizeObserver = null;
	if (mediaQuery && mediaHandler) mediaQuery.removeEventListener("change", mediaHandler);
	if (keyHandler) window.removeEventListener("keydown", keyHandler);
	window.removeEventListener("click", closePopupMenus);
	window.removeEventListener("dragover", onDragOver);
	window.removeEventListener("dragleave", onDragLeave);
	window.removeEventListener("drop", onDrop);
	window.removeEventListener("pointerup", onPointerRelease);
	window.removeEventListener("pointercancel", onPointerRelease);
	window.removeEventListener("resize", onRailResize);
}

/* ------------------------------------------------------------------ misc helpers exported for UI */
export const composerStopsTask = computed(() => !draft.value && streaming.value);
export const hasDraft = computed(() => !!composerText.value.trim() || attachments.value.length > 0 || files.value.length > 0);
export const canSend = computed(
	() =>
		hasDraft.value && online.value && !connectionError.value && !!state.value.sessionId &&
		!switching.value && !newBusy.value && !privateBusy.value && (draft.value || !compacting.value) && !editing.value && !preparing.value && !movingBranch.value,
);

export function fileSize(file) {
	if (file.reading) return "读取中…";
	if (typeof file.text === "string") return formatBytes(file.size ?? file.text.length);
	if (!file.path) return file.progress > 0 ? `${Math.round(file.progress * 100)}%` : "上传中…";
	return Number.isFinite(file.size) ? formatBytes(file.size) : "attached";
}

export function resize() {
	const node = dom.inputEl;
	if (!node) return;
	node.style.height = "auto";
	node.style.height = `${Math.min(node.scrollHeight, 220)}px`;
}

export async function onTranscriptClick(event) {
	const button = event.target?.closest?.(".code-copy");
	if (!button) return;
	const code = button.parentElement?.querySelector("code");
	if (!code) return;
	try {
		await navigator.clipboard.writeText(code.textContent ?? "");
		button.textContent = "已复制";
		setTimeout(() => {
			button.textContent = "复制";
		}, 1200);
	} catch {
		// clipboard blocked; leave the label alone
	}
}

export async function onThinkingChange(index) {
	if (newBusy.value) return;
	const level = thinkingLevels.value[index];
	if (!level) return;
	if (draft.value) { draft.value.level = level; return; }
	if (level === state.value.thinkingLevel) {
		thinkingDraft.value = null;
		return;
	}
	thinkingDraft.value = index;
	if (await post("thinking", { level })) await refreshMeta();
	if (thinkingDraft.value === index) thinkingDraft.value = null;
}

/* ------------------------------------------------------------------ re-exports used by UI */
export { viewerImage, closeViewer, openViewer } from "./image-viewer.js";
export { stepLabel } from "./transcript.js";

/* ------------------------------------------------------------------ hosts (SSH devices) */
export const hostRequests = ref(0);

export async function loadHosts({ force = false } = {}) {
	if (hostsLoaded.value && !force) return;
	hostRequests.value++;
	try {
		const response = await fetch(api("hosts"));
		if (!response.ok) return;
		const data = await response.json();
		hostRows.value = Array.isArray(data.hosts) ? data.hosts : [];
		hostsLoaded.value = true;
	} catch {
		// a picker without devices is still a picker: the local filesystem keeps working
	} finally {
		hostRequests.value--;
	}
}

export function pickHost(alias) {
	const next = alias || "";
	if (next === hostAlias.value) return;
	hostAlias.value = next;
	deviceForm.value = null;
	newCwd.value = "";
	browseDir.value = "";
	browseDirs.value = [];
	browseError.value = "";
	void loadBrowse(next ? "~" : state.value.cwd || "~");
}

export function switchTab(tab) {
	if (hostTab.value === tab) return;
	hostTab.value = tab;
	deviceForm.value = null;
	deviceStatus.value = "";
	pickHost("");
	newCwd.value = "";
	browseDirs.value = [];
	if (tab === "local") void loadBrowse(state.value.cwd || "~");
	nextTick(() => dom.newInput?.focus?.());
}

export const deviceHasPassword = computed(() => {
	const alias = deviceForm.value;
	if (!alias) return false;
	return hostRows.value.find((host) => host.alias === alias)?.hasPassword === true;
});

export async function clearDevicePassword() {
	if (!deviceForm.value || deviceBusy.value) return;
	deviceBusy.value = true;
	deviceBad.value = false;
	deviceStatus.value = "正在清除密码";
	const result = await postDetailed("hosts/save", {
		alias: deviceForm.value,
		host: deviceDraft.host.trim() || hostRows.value.find((host) => host.alias === deviceForm.value)?.host,
		user: deviceDraft.user.trim(),
		port: deviceDraft.port.trim(),
		identity: deviceDraft.identity.trim(),
		proxyJump: deviceDraft.proxyJump.trim(),
		clearPassword: true,
	});
	deviceBusy.value = false;
	if (!result.ok) {
		deviceStatus.value = result.message || "清除失败";
		deviceBad.value = true;
		return;
	}
	hostRows.value = Array.isArray(result.data?.hosts) ? result.data.hosts : hostRows.value;
	deviceDraft.password = "";
	deviceStatus.value = "已清除密码";
	await loadHosts({ force: true });
	deviceBad.value = false;
}

export function deviceState(host) {
	if (host.status?.error) return "连接失败";
	if (host.status?.ms) return `已连接 · ${host.status.ms}ms`;
	if (host.profile?.os) return host.profile.os;
	return "未测试";
}

export function deviceStateTitle(host) {
	const at = host.status?.at ? new Date(host.status.at).toLocaleTimeString() : "";
	if (host.status?.error) return `${at} 连接失败：${host.status.error}`;
	const parts = [host.profile?.os, host.profile?.kernel].filter(Boolean);
	if (at) parts.push(`测试于 ${at}`);
	return parts.join(" · ");
}

export async function testHostAlias(host) {
	if (hostTesting.value) return;
	hostTesting.value = host.alias;
	hostTestText[host.alias] = "连接中…";
	const result = await postDetailed("hosts/test", { alias: host.alias });
	hostTesting.value = "";
	if (!result.ok) {
		hostTestText[host.alias] = result.message || "连接失败";
		return;
	}
	const profile = result.data?.profile ?? {};
	hostTestText[host.alias] = `连接成功 · ${profile.os || profile.kernel || "unknown"} · ${profile.user || ""} · ${result.data?.ms ?? "?"}ms`;
	hostRows.value = hostRows.value.map((entry) =>
		entry.alias === host.alias
			? { ...entry, profile, status: { at: Date.now(), ms: result.data?.ms } }
			: entry,
	);
}

export const removingHost = ref("");

export async function removeHostAlias(host) {
	if (deviceBusy.value) return;
	if (!window.confirm(`删除设备“${host.alias}”？`)) return;
	deviceBusy.value = true;
	removingHost.value = host.alias;
	const result = await postDetailed("hosts/remove", { alias: host.alias });
	removingHost.value = "";
	deviceBusy.value = false;
	if (!result.ok) {
		showNotice(result.message || "删除失败");
		return;
	}
	hostRows.value = Array.isArray(result.data?.hosts)
		? result.data.hosts
		: hostRows.value.filter((entry) => entry.alias !== host.alias);
	showNotice("设备已删除");
}

export function startDeviceForm(host) {
	deviceForm.value = host ? host.alias : "new";
	deviceStatus.value = "";
	deviceBad.value = false;
	Object.assign(deviceDraft, {
		alias: host?.alias ?? "",
		host: host?.host ?? "",
		user: host?.user ?? "",
		port: host?.port ? String(host.port) : "",
		identity: host?.identity ?? "",
		proxyJump: host?.proxyJump ?? "",
		password: "",
	});
	nextTick(() => dom.newInput?.focus?.());
}

export async function saveDevice() {
	if (deviceBusy.value) return;
	const draft = deviceDraft;
	if (!draft.alias.trim() || !draft.host.trim()) {
		deviceStatus.value = "名称和主机都要填";
		deviceBad.value = true;
		return;
	}
	deviceBusy.value = true;
	deviceStatus.value = "保存中";
	deviceBad.value = false;
	const result = await postDetailed("hosts/save", {
		alias: draft.alias.trim(),
		host: draft.host.trim(),
		user: draft.user.trim(),
		port: draft.port.trim(),
		identity: draft.identity.trim(),
		proxyJump: draft.proxyJump.trim(),
		password: draft.password.trim(),
	});
	deviceBusy.value = false;
	if (!result.ok) {
		deviceStatus.value = result.message || "保存失败";
		deviceBad.value = true;
		return;
	}
	hostRows.value = Array.isArray(result.data?.hosts) ? result.data.hosts : hostRows.value;
	hostsLoaded.value = true;
	deviceForm.value = null;
	deviceStatus.value = "";
	void loadHosts({ force: true });
}

export async function testDevice() {
	if (deviceBusy.value) return;
	const draft = deviceDraft;
	if (!draft.alias.trim() || !draft.host.trim()) {
		deviceStatus.value = "名称和主机都要填";
		deviceBad.value = true;
		return;
	}
	deviceBusy.value = true;
	deviceStatus.value = "连接中";
	deviceBad.value = false;
	const saved = await postDetailed("hosts/save", {
		alias: draft.alias.trim(),
		host: draft.host.trim(),
		user: draft.user.trim(),
		port: draft.port.trim(),
		identity: draft.identity.trim(),
		proxyJump: draft.proxyJump.trim(),
		password: draft.password.trim(),
	});
	if (!saved.ok) {
		deviceBusy.value = false;
		deviceStatus.value = saved.message || "保存失败";
		deviceBad.value = true;
		return;
	}
	hostRows.value = Array.isArray(saved.data?.hosts) ? saved.data.hosts : hostRows.value;
	const result = await postDetailed("hosts/test", { alias: draft.alias.trim() });
	deviceBusy.value = false;
	if (!result.ok) {
		deviceStatus.value = result.message || "连接失败";
		deviceBad.value = true;
		return;
	}
	if (!result.data?.ok) {
		deviceStatus.value = String(result.data?.error ?? "连接失败").replace(/^ssh [^:]+: connection [^-]*- /, "");
		deviceBad.value = true;
		return;
	}
	const profile = result.data.profile ?? {};
	const tools = Array.isArray(profile.tools) ? profile.tools.length : 0;
	deviceStatus.value = `连接成功 · ${profile.os || profile.kernel || "unknown"} · ${profile.user || ""}${profile.root ? " (root)" : ""} · ${tools} 个常用命令 · ${result.data.ms}ms`;
	deviceBad.value = false;
	await loadHosts({ force: true });
}

export async function removeDevice() {
	if (deviceBusy.value || deviceForm.value === "new") return;
	deviceBusy.value = true;
	deviceBad.value = false;
	deviceStatus.value = "删除中";
	const result = await postDetailed("hosts/remove", { alias: deviceForm.value });
	deviceBusy.value = false;
	if (!result.ok) {
		deviceStatus.value = result.message || "删除失败";
		deviceBad.value = true;
		return;
	}
	hostRows.value = Array.isArray(result.data?.hosts) ? result.data.hosts : [];
	const removed = deviceForm.value;
	deviceForm.value = null;
	deviceStatus.value = "";
	if (hostAlias.value === removed) pickHost("");
}

/* ------------------------------------------------------------------ sidebar collapse / search */
export const sidebarOpen = ref(false);
export const collapsed = ref(localStorage.getItem("nife-webui.collapsed") === "1");
export const narrow = ref(false);
export const petPosition = computed({
	get: () => narrow.value ? appSettings.petMobilePosition : appSettings.petPosition,
	set: (value) => { appSettings[narrow.value ? "petMobilePosition" : "petPosition"] = value; },
});
export const searchOpen = ref(false);
export const searchQuery = ref("");
export const searchIndex = ref(0);
let beforeSearch;
export const searchResults = ref([]);
export const searchBusy = ref(false);
export const searchError = ref("");
let searchTimer = 0;
let searchAbort;

export function toggleSidebar() {
	if (narrow.value) {
		sidebarOpen.value = !sidebarOpen.value;
		return;
	}
	collapsed.value = !collapsed.value;
	localStorage.setItem("nife-webui.collapsed", collapsed.value ? "1" : "0");
	if (collapsed.value) {
		closeSearch();
		exitSelect();
	}
}

export async function openSearch() {
	beforeSearch = document.activeElement;
	if (selecting.value) exitSelect();
	searchOpen.value = true;
	searchQuery.value = "";
	searchResults.value = [];
	searchError.value = "";
	await nextTick();
	dom.searchInput?.focus();
}

export function closeSearch() {
	if (!searchOpen.value) return;
	nextTick(() => beforeSearch?.focus?.());
	searchOpen.value = false;
	searchBusy.value = false;
	clearTimeout(searchTimer);
	searchAbort?.abort();
	searchAbort = undefined;
}

export function toggleSearch() {
	if (searchOpen.value) closeSearch();
	else void openSearch();
}

function scheduleSearch() {
	clearTimeout(searchTimer);
	searchAbort?.abort();
	searchAbort = undefined;
	searchError.value = "";
	searchIndex.value = 0;
	searchResults.value = [];
	const query = searchQuery.value.trim();
	if (!query || !searchOpen.value) {
		searchBusy.value = false;
		return;
	}
	searchBusy.value = true;
	searchTimer = setTimeout(() => void runSearch(query), 250);
}

watch(searchQuery, scheduleSearch);

async function runSearch(query) {
	const controller = new AbortController();
	searchAbort = controller;
	try {
		const response = await fetch(api(`search?q=${encodeURIComponent(query)}`), { signal: controller.signal });
		if (!response.ok) throw new Error((await response.text()).slice(0, 200) || `search ${response.status}`);
		const payload = await response.json();
		if (searchAbort !== controller || searchQuery.value.trim() !== query) return;
		searchResults.value = payload.results ?? [];
	} catch (error) {
		if (controller.signal.aborted || error?.name === "AbortError") return;
		searchError.value = error instanceof Error ? error.message : "搜索失败";
	} finally {
		if (searchAbort === controller) {
			searchBusy.value = false;
			searchAbort = undefined;
		}
	}
}

export function highlightParts(text) {
	const query = searchQuery.value.trim();
	if (!query) return [{ text, hit: false }];
	const parts = [];
	const lower = text.toLowerCase();
	const needle = query.toLowerCase();
	let from = 0;
	for (;;) {
		const at = lower.indexOf(needle, from);
		if (at < 0) break;
		if (at > from) parts.push({ text: text.slice(from, at), hit: false });
		parts.push({ text: text.slice(at, at + needle.length), hit: true });
		from = at + needle.length;
	}
	if (from < text.length) parts.push({ text: text.slice(from), hit: false });
	return parts;
}

export async function openSearchResult(group, match) {
	const entryId = match?.entryId ?? group.matches?.[0]?.entryId ?? "";
	const path = group.path;
	closeSearch();
	if (group.cwd) await revealProject(group.cwd, group.device);
	if (path !== currentFile.value) {
		if (!(await attachSession(path))) return;
	}
	if (entryId) await revealEntry(entryId);
}

async function revealEntry(entryId) {
	const find = () => messages.value.findIndex((message) => message.entryId === entryId);
	let index = find();
	for (let guard = 0; index < 0 && loadedFrom.value > 0 && guard < 40; guard += 1) {
		if ((await loadOlder()) === 0) break;
		index = find();
	}
	if (index < 0) return;
	const row = rowByMessage.value.get(loadedFrom.value + index);
	if (row !== undefined) await jumpToRow(row);
}

/* ------------------------------------------------------------------ mode / model actions */
export function toggleMenu(name) {
	menu.value = menu.value === name ? null : name;
	modelQuery.value = "";
}

export async function pickMode(next) {
	next = normalizeMode(next);
	if (newBusy.value) return;
	if (draft.value && next === mode.value) { leaveDraft(); void focusComposer(); return; }
	if (next === mode.value || switching.value || movingBranch.value || privateBusy.value || newBusy.value) return;
	const ticket = ++navigation;
	const result = await postDetailed("mode", { mode: next });
	if (ticket !== navigation) return;
	if (!result.ok) {
		showNotice(result.message || "无法切换模式");
		return;
	}
	if (await openDestination(result.data)) await focusComposer();
}

export function shortcutsIdle() {
	return appSettings.shortcutsEnabled && !settingsOpen.value && !viewerImage.value && !searchOpen.value;
}

export function cycleThinkingLevel() {
	const levels = thinkingLevels.value;
	if (levels.length < 2) return showNotice("当前模型没有可切换的思考强度");
	void onThinkingChange((thinkingValue.value + 1) % levels.length);
}

export function cycleModel() {
	const models = state.value.models ?? [];
	if (models.length < 2) return showNotice("没有可切换的模型");
	const current = models.findIndex(isCurrentModel);
	void pickModel(models[(current + 1) % models.length]);
}

export function toggleWorkChat() {
	const next = composerMode.value === "chat" ? "work" : "chat";
	return draft.value ? chooseDraftMode(next) : pickMode(next);
}

export async function pickModel(model) {
	if (newBusy.value || switching.value) return;
	menu.value = null;
	void focusComposer();
	if (draft.value) { draft.value.model = model; return; }
	if (await post("model", { provider: model.provider, id: model.id })) await refreshMeta();
}

export async function toggleProxy() {
	const bypass = !proxy.value.bypassed;
	const result = await postDetailed("proxy", { bypass });
	if (!result.ok) {
		showNotice(result.message || "切换代理失败");
		return;
	}
	await loadState();
	showNotice(bypass ? "代理已关闭，正在直接连接" : "代理已开启");
}

export async function switchTo(path) {
	await attachSession(path);
}

export async function doUpdate() {
	if (updateBusy.value) return;
	updateBusy.value = true;
	try {
		const response = await fetch(api("update"), { method: "POST" });
		const text = await response.text();
		if (!response.ok) {
			showNotice(text.slice(0, 200) || "更新失败");
			return;
		}
		showNotice("已更新，请重启 Nife 并强制刷新页面");
		await loadState();
	} catch (error) {
		showNotice(error.message || "更新失败");
	} finally {
		updateBusy.value = false;
	}
}

export async function toggleCodemode() {
	if (codemodeBusy.value) return;
	codemodeBusy.value = true;
	const current = state.value.tools?.codemode ?? false;
	try {
		const response = await fetch(api("codemode"), {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({ enabled: !current }),
		});
		if (!response.ok) {
			const text = await response.text();
			showNotice(text.slice(0, 200) || "切换 Codemode 失败");
			return;
		}
		await loadState();
		showNotice(!current ? "codemode on" : "codemode off");
	} catch (error) {
		showNotice(error.message || "切换 Codemode 失败");
	} finally {
		codemodeBusy.value = false;
	}
}

/* ------------------------------------------------------------------ new session / workspace picker */
export function leaveDraft() {
	if (!draft.value) return;
	if (voice.state !== "idle" || voiceClient.value) cancelVoice(true);
	parkedDraft = hasDraftContent(draft.value) ? draft.value : null;
	draft.value = null;
	menu.value = null;
	workspaceMenu.value = false;
}

export async function newSession(group) {
	if (switching.value || movingBranch.value || newBusy.value || privateBusy.value) return;
	if (editing.value) return showNotice("请先发送或取消正在编辑的消息");
	if (voice.state !== "idle" || voiceClient.value) cancelVoice(true);
	navigation++;
	sidebarOpen.value = false;
	closeContextMenu();
	closeSearch();
	exitSelect();
	menu.value = null;
	workspaceMenu.value = false;
	newError.value = "";
	materialOpen.value = false;
	const chosen = group && !group.pinned ? group : null;
	if (chosen?.device && (privateMode.value || mode.value === "chat")) {
		return showNotice("请先切换为非隐私工作模式，再选择远程项目");
	}
	let cwd = projectRoot.value || "~/.nife/project";
	try { cwd = localStorage.getItem("nife-webui.new-cwd") || cwd; } catch {}
	const current = draft.value ?? parkedDraft;
	if (current) {
		if (chosen && !setDraftProject(current, chosen.cwd || "~", chosen.device || "")) return;
		draft.value = current;
	} else {
		draft.value = createDraft({
			cwd: chosen ? chosen.cwd || "~" : state.value.remote ? cwd : state.value.cwd || cwd,
			host: chosen?.device || "",
			mode: mode.value,
			model: state.value.model,
			level: state.value.thinkingLevel,
			privateMode: isPrivateSession.value,
		});
	}
	parkedDraft = null;
	void loadProjects();
	await focusComposer();
}

function setDraftProject(current, cwd, host) {
	if (host && (current.privateMode || current.mode === "chat")) {
		showNotice("请先切换为非隐私工作模式，再选择远程项目");
		return false;
	}
	current.cwd = cwd;
	current.host = host;
	return true;
}

function ensureEditorDraft() {
	if (draft.value) return true;
	if (parkedDraft && hasDraftContent(parkedDraft)) {
		showNotice("另有未发送的草稿，请点「新会话」处理。当前输入已保留。");
		return false;
	}
	const remote = state.value.remote;
	const pending = createDraft({
		cwd: remote?.path || state.value.cwd || projectRoot.value || "~/.nife/project",
		host: remote?.alias || "",
		mode: mode.value,
		model: state.value.model,
		level: state.value.thinkingLevel,
		privateMode: isPrivateSession.value,
	});
	if (preparing.value || !moveInput(editor.value, pending)) {
		showNotice("请等待附件准备完成");
		return false;
	}
	navigation++;
	parkedDraft = null;
	draft.value = pending;
	return true;
}

export async function chooseDraftMode(next) {
	if (newBusy.value || switching.value || next === composerMode.value) return;
	if (preparing.value || files.value.length) return showNotice("请先移除文件附件再切换模式");
	if ((next === "chat" && (draft.value ? draft.value.host : state.value.remote)) ||
		(next === "agent" && privateMode.value)) return showNotice("当前项目或隐私设置不支持这个模式");
	if (!ensureEditorDraft()) return;
	draft.value.mode = next;
	await focusComposer();
}

export function toggleWorkspacePicker() {
	workspaceMenu.value = !workspaceMenu.value;
	if (!workspaceMenu.value) return;
	newError.value = "";
	newCwd.value = "";
	void loadProjects();
	void loadHosts({ force: true });
	const remote = draft.value ? (draft.value.host ? { alias: draft.value.host, path: draft.value.cwd } : null) : state.value.remote;
	hostAlias.value = remote?.alias ?? "";
	hostTab.value = remote ? "ssh" : "local";
	deviceForm.value = null;
	deviceStatus.value = "";
	browseDir.value = "";
	browseDirs.value = [];
	void loadBrowse(remote?.path || draft.value?.cwd || state.value.cwd || browseHome.value || "~");
	nextTick(() => {
		dom.newInput?.focus?.();
		dom.newInput?.select?.();
	});
}

export function closeWorkspacePicker() {
	if (!workspaceMenu.value) return;
	workspaceMenu.value = false;
	dom.inputEl?.focus();
}

export async function pickWorkspace(path) {
	const cwd = String(path || "").trim();
	if (!cwd || switching.value || newBusy.value) return;
	const host = hostAlias.value;
	if (!ensureEditorDraft()) return;
	if (setDraftProject(draft.value, cwd, host)) closeWorkspacePicker();
}

export async function focusComposer() {
	await nextTick();
	dom.inputEl?.focus();
}
