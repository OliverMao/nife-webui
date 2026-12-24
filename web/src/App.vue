<script setup>
import { computed, nextTick, onBeforeUnmount, onMounted, reactive, ref, shallowRef, triggerRef, watch } from "vue";
import EffortSlider from "./EffortSlider.vue";
import LiveMessage from "./LiveMessage.vue";
import LiveThinking from "./LiveThinking.vue";
import MessageEdit from "./MessageEdit.vue";
import MessageItem from "./MessageItem.vue";
import MaterialDrawer from "./MaterialDrawer.vue";
import ImageSettings from "./ImageSettings.vue";
import TtsSettings from "./TtsSettings.vue";
import VoiceInputSettings from "./VoiceInputSettings.vue";
import { api, base, passwordGate, sessionFile, sessionSid, setSessionSid, uploadFile } from "./bridge.js";
import { createConversations, observeAbort, sendHead } from "./conversations.js";
import { blobToBase64, imageFileName, previewImage } from "./images.js";
import FileIcon from "./FileIcon.vue";
import { formatBytes } from "./files.js";
import { INLINE_MAX_CHARS, INLINE_TOTAL_CHARS, inlineTextOf } from "./inline.js";
import { audioOf, blocksOf, dataUrl, imagesOf, textOf } from "./message-utils.js";
import { closeViewer, openViewer, viewerImage } from "./image-viewer.js";
import {
	IMAGE_MAX_COUNT,
	asImageFile,
	expandPastes,
	imageFiles,
	imageFromLink,
	imageLinkOf,
	imageProblem,
	pasteMarker,
	readClipboard,
} from "./paste.js";
import { metaOf, previewOf, promptTextOf, queueProblem } from "./queue.js";
import { groupItems, isProcessBlock, stepLabel } from "./transcript.js";
import { VoiceClient, cancelVoiceBeacon } from "./voice.js";
import { createAgentVoice } from "./agent-voice.js";
import { createEchoGuard } from "./speech-guard.js";
import { requestsAgentAction } from "../../extensions/voice/agent-turn.ts";
import AgentStage from "./AgentStage.vue";


// Committed messages live in a shallowRef: objects are plain (not deep-proxied) and the list is
// only invalidated on message boundaries, never per streaming token.
const messages = shallowRef([]);
// Index of messages[0] in the session's full context: the page loads a tail slice, so this is the
// cursor for the previous one, and 0 means the whole history is loaded.
const loadedFrom = ref(0);
const live = ref(null); // { text, thinking } for the message currently streaming
const streaming = ref(false);
const online = ref(false);
const state = ref({ name: "", sessionId: "", cwd: "", model: null, thinkingLevel: "", s3Upload: false });

/**
 * Reading a conversation never needs a runtime, so opening one while all the background slots are
 * busy still shows everything - only the next turn has to wait. Say that once, quietly, instead of
 * letting the send fail first.
 */
const coldHint = computed(() => {
	if (state.value.runtime !== false || (state.value.slots ?? 1) > 0) return "";
	const slots = Math.max(0, Number(state.value.maxSlots ?? 5) - Number(state.value.slots ?? 0));
	return `后台已经有 ${slots} 个对话在运行，停一个后才能在这里发送（阅读不受影响）`;
});
const conversations = createConversations();
const { active, field } = conversations;
const text = field("text");
const switching = ref(false);
const connectionError = ref("");
let transcriptVersion = 0;
let stateRequest = 0;
let metaRequest = 0;
// Voice input: microphone capture + Omni model transcription, inserted at the composer caret. The visible
// interim text lives inside the textarea as a replaceable span (`voiceSpan`), so the input box is
// the one place the transcript appears.
const voice = reactive({ state: "idle", partial: "", committed: "", elapsed: 0 });
// Interactive agent mode: hands-free voice call state + TTS playback state.
const agentCall = reactive({ active: false, muted: false, unavailable: false, phase: "idle", level: 0, caption: "", deadline: 0 });
const agentKeyboard = ref(false);
const agentConfig = ref(null);
const agentSteps = ref([]);
const spokenCaption = ref("");
const ttsState = reactive({ playing: false, pending: 0 });
const voiceClient = shallowRef(null);
let voiceSpan = null; // { start, text } of the text this recording inserted into the textarea
let voiceTimer = 0;
let voiceStartedAt = 0;
const dialogs = ref([]);
const dialog = computed(() => dialogs.value[0]);
const answering = ref(false);
const dialogError = ref("");
const dialogCard = ref(null);
let returnFocus;
watch(() => dialog.value?.id, async id => {
	dialogText.value = dialog.value?.prefill ?? "";
	dialogError.value = "";
	if (id && !returnFocus) returnFocus = document.activeElement;
	await nextTick();
	if (id) dialogCard.value?.querySelector("input,textarea,button")?.focus();
	else {
		returnFocus?.focus();
		returnFocus = null;
	}
});
const dialogText = ref("");
const transcript = ref(null);
const transcriptBody = ref(null);
let resizeObserver;
const inputEl = ref(null);
const composerBox = ref(null);
const fileInput = ref(null);
const sidebarOpen = ref(false);
const collapsed = ref(localStorage.getItem("nife-webui.collapsed") === "1");
// Conversation mode: Work declares the coding tools; Chat declares none and uses nife's chat prompt.
const mode = ref("work");
const modeMenu = ref(false);
const normalizeMode = (value) => (value === "chat" ? "chat" : value === "agent" ? "agent" : "work");
const isChat = computed(() => mode.value === "chat");
const isAgent = computed(() => mode.value === "agent");
const modeLabel = computed(() => (isChat.value ? "Chat" : isAgent.value ? "Agent" : "Work"));
// 隐私对话: the switch controls the conversation you are in *now*, not some future one - on means
// this conversation lives only in the bridge's memory and no session file is ever written. The
// button therefore mirrors the session, so it can never say "private" while a recorded one is open.
const privateBusy = ref(false);
const isPrivateSession = computed(() => state.value.private === true);
const privateMode = computed(() => isPrivateSession.value);
// Conversation search: a centred palette over the page, backed by the bridge's full-text scan.
const searchOpen = ref(false);
const searchQuery = ref("");
const searchInput = ref(null);
const searchBody = ref(null);
const searchIndex = ref(0);
let beforeSearch;
const searchResults = ref([]);
const searchBusy = ref(false);
const searchError = ref("");
let searchTimer = 0;
let searchAbort;
const narrow = ref(false);
// Sidebar metadata is lazy: groups arrive first, transcripts only when a project is expanded.
const groups = ref([]);
const sessionsByProject = ref({});
const sessions = computed(() => Object.values(sessionsByProject.value).flat());
const runningRows = ref([]);
const finishedRunning = reactive(new Map());
const RUNNING_DONE_TTL_MS = 5 * 60 * 1000;
const expandedProjects = ref([]);
const loadingProjects = ref([]);
const groupsMode = ref("");
const currentFile = ref("");
// The footer button publishes this page through nifetun and comes back with the public URL; from the
// public page the same button tears the tunnel down and reloads the local URL. The local origin is
// the only place a disconnect can be requested, because the request cannot survive the tunnel it kills.
const localHost = ["127.0.0.1", "localhost", "::1", "[::1]"].includes(location.hostname);
const connecting = ref(false);
const tunnelMenu = ref(false);
const tunnelPending = computed(() => Boolean(state.value.tunnel?.pending) || connecting.value);
const pageTunnel = computed(() => Boolean(state.value.tunnel?.url));
const tunnelTitle = computed(() => {
	if (tunnelPending.value) return "nifetun: waiting for the approval mail";
	return pageTunnel.value ? "Tunnels (this page is public)" : "Tunnels";
});
/** What the "this page" row does, in one word. */
const pageAction = computed(() => {
	if (tunnelPending.value) return "waiting…";
	if (!pageTunnel.value) return "publish";
	return localHost ? "open" : "disconnect";
});

// The bridge builds the list (it owns the port numbers and drops its own port there), so the page
// only splits it: what the session serves, and what the reader typed in.
const portRows = computed(() => state.value.ports ?? []);
const serverRows = computed(() => portRows.value.filter((row) => row.kind === "server"));
const customRows = computed(() => portRows.value.filter((row) => row.kind === "custom"));
const serviceBusy = ref(0);
const knownServices = new Set();
/** The first load only fills the set: ports that were already there are not news. */
let servicesReady = false;

/** A new port is worth one line, not a dialog: the chip in the footer is the invitation. */
function noteServices(list) {
	const ports = (list ?? []).filter((service) => !knownServices.has(service.port));
	for (const service of ports) knownServices.add(service.port);
	if (!servicesReady) return;
	for (const service of ports) {
		const label = service.cmd ? `${service.cmd} on 127.0.0.1:${service.port}` : `127.0.0.1:${service.port}`;
		showNotice(`nife started ${label} — publish it from the sidebar`);
	}
}

/** Ask nifetun for one more port; the chip turns into a link to the public URL. */
async function publishService(service) {
	if (serviceBusy.value) return;
	serviceBusy.value = service.port;
	try {
		const response = await fetch(api("tunnel"), {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({ action: "up", port: service.port }),
		});
		if (!response.ok) {
			showNotice((await response.text()).slice(0, 200) || "could not publish");
			return;
		}
		const { tunnel, ports } = await response.json();
		state.value.tunnel = tunnel;
		state.value.ports = ports;
		const url = ports?.find((row) => row.port === service.port)?.url ?? "";
		if (url) showNotice(`127.0.0.1:${service.port} -> ${url}`);
		else if (tunnel?.pending) showNotice("waiting for the approval mail");
	} catch {
		showNotice("could not publish");
	} finally {
		serviceBusy.value = 0;
	}
}

// A port nobody detected: the agent may have started a server in a way the tree walk misses, or the
// port is not listening yet. Typing it in the menu is the same `up` call the rows make.
const manualValue = ref("");
const manualBusy = ref(false);

async function publishManual() {
	const text = manualValue.value.trim();
	if (!text || manualBusy.value) return;
	// `3000`, `127.0.0.1:3000` and `localhost:3000` all mean the same tunnel; anything else is refused
	const match = /^(?:(127\.0\.0\.1|localhost):)?(\d{1,5})$/.exec(text);
	const port = match ? Number(match[2]) : 0;
	if (!port || port > 65535) {
		showNotice("port or 127.0.0.1:port, e.g. 3000");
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
			showNotice((await response.text()).slice(0, 200) || "could not publish");
			return;
		}
		const { tunnel, ports } = await response.json();
		state.value.tunnel = tunnel;
		state.value.ports = ports;
		manualValue.value = "";
		const url = ports?.find((row) => row.port === port)?.url ?? "";
		if (url) showNotice(`127.0.0.1:${port} -> ${url}`);
		else if (tunnel?.pending) showNotice("waiting for the approval mail");
	} catch {
		showNotice("could not publish");
	} finally {
		manualBusy.value = false;
	}
}

/** Unpublish one service: the tunnel is asked for this port only, so the page keeps its own. */
async function unpublishService(service) {
	if (serviceBusy.value) return;
	serviceBusy.value = service.port;
	try {
		const response = await fetch(api("tunnel"), {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({ action: "down", port: service.port }),
		});
		if (!response.ok) {
			showNotice((await response.text()).slice(0, 200) || "could not unpublish");
		} else {
			const payload = await response.json();
			state.value.tunnel = payload.tunnel;
			state.value.ports = payload.ports;
		}
	} catch {
		showNotice("could not unpublish");
	} finally {
		serviceBusy.value = 0;
	}
}

async function toggleTunnel() {
	const tunnel = state.value.tunnel;
	if (tunnel?.url) {
		if (localHost) {
			location.href = tunnel.url;
			return;
		}
		// Ask for the teardown from here (keepalive survives the navigation), then hop home: the
		// response cannot come back through the tunnel we are killing, and the local page repeats the
		// request with `tunnel=off` in case this one never made it out.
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
			showNotice((await response.text()).slice(0, 200) || "could not publish");
			connecting.value = false;
			return;
		}
		const { tunnel: next } = await response.json();
		if (next?.url) {
			location.href = next.url;
			return;
		}
		// no URL yet: the approval mail is out, and the state watch reloads once it is clicked
		showNotice("waiting for the approval mail");
	} catch {
		showNotice("could not publish");
		connecting.value = false;
	}
}

// Approved while the page was waiting: follow the URL as soon as the bridge reports it.
watch(
	() => state.value.tunnel?.url,
	(url) => {
		if (url && connecting.value) location.href = url;
	},
);

/** Back from the public page with "tunnel=off": tearing it down has to happen from here. */
async function finishTunnelDisconnect() {
	const params = new URLSearchParams(location.search);
	if (params.get("tunnel") !== "off") return;
	params.delete("tunnel");
	const query = params.toString();
	history.replaceState(null, "", `${location.pathname}${query ? `?${query}` : ""}`);
	await postDetailed("tunnel", { action: "down" });
	await loadState();
}
// Session row with its three-dot menu open: { session, top, left }.
const sessionMenu = ref(null);
// Project header with its three-dot menu open: { group, top, left }.
const groupMenu = ref(null);
// New session: the project choice lives in the composer instead of a modal, because it is part of
// the prompt the user is about to type. `freshSession` marks the empty session the page just made,
// so the chip disappears with the first message - nife fixes a session's cwd at that point.
const freshSession = field("fresh");
const workspaceMenu = ref(false);
const newCwd = ref("");
const newBusy = ref(false);
const newError = ref("");
const newInput = ref(null);
// Directory browser in the picker: the folder on screen, its children, and the home shortcut.
// Devices are the other half of "where does this run": the picker's folder browser follows
// `hostAlias`, and a session created while one is picked records `ssh://<alias>/<path>` as its cwd.
const hostRows = ref([]);
const hostAlias = ref("");
const hostsLoaded = ref(false);
/** New Work starts with a choice: this machine, or a device this extension knows about. */
const hostTab = ref("local");
/** `"new"` or the alias being edited; null when no device form is open. */
const deviceForm = ref(null);
const deviceDraft = ref({ alias: "", host: "", user: "", port: "", identity: "", proxyJump: "", password: "" });
const deviceStatus = ref("");
const deviceBad = ref(false);
const deviceBusy = ref(false);
const hostTesting = ref("");
const hostTestText = reactive({});

const browseDir = ref("");
const browseParent = ref(null);
const browseHome = ref("");
const browseDirs = ref([]);
const browseBusy = ref(false);
const browseError = ref("");
const projectRoot = ref("");
const projectDirs = ref([]);
// Sessions waiting for delete confirmation in the centred modal.
const deleteQueue = ref([]);
// When the queue came from a project header, say so and leave the directory itself alone.
const deleteWorkspace = ref(null);
const deleting = ref(false);
// Inline rename: path of the row being edited, its draft, and the input to focus.
const renaming = ref("");
const renameText = ref("");
const renameEl = ref(null);
// Pinned sessions live on the bridge (and in localStorage as a fallback), shared by every project.
const pinnedPaths = ref([]);
// Rows for the pinned section: pins are paths, and a pinned conversation may live in a group that is
// collapsed and never loaded, so it cannot come from `sessionsByProject`.
const pinnedRows = ref([]);
// Multi-select: rows become checkboxes and the sidebar footer turns into its action bar.
const selecting = ref(false);
const selectedPaths = ref([]);
// Manual context compaction in flight (the bridge also reports automatic ones).
const compacting = field("compacting");
// UI task queue: sent one at a time, only after the previous turn settled. Paused on session
// switches and on Stop, because those are deliberate interruptions.
const queue = field("queue");
const queuePaused = field("paused");
let queueSeq = 0;
const draining = computed(() => active.value.sending !== null);
// Set between a successful POST and the agent_start/agent_settled that follows it, so a second
// send cannot slip out while the just-started turn is not visible as streaming yet.
const turnPending = field("pending");
const menu = ref(null);
const modelQuery = ref("");
const thinkingDraft = ref(null);
// Remote sync (nife-modelhub): the hub address/account/password live on the bridge, not
// in the page. One-time setup, then a single 同步 action saves whatever was typed and
// pulls the catalog; credentials are only asked again when a sync is rejected (401).
const modelhubConfig = reactive({ url: "", username: "", password: "", hasPassword: false, lastSync: {}, effectiveUrl: "", fromEnv: false });
// Sync result labels: one sync updates the hub's single models.json, and every section inside
// it (providers/imageGen/voiceInput/tts/ttsVoices) lands in that same local models.json — the
// voice library merges with the local list instead of replacing it.
const MODELHUB_LABELS = { models: "模型配置", "image-gen": "图像生成", "voice-input": "语音输入", tts: "文字转语音", "tts-voices": "音色" };
const modelhubLoaded = ref(false);
const modelhubBusy = ref(false);
const modelhubError = ref("");
const modelhubMessage = ref("");
const modelhubPasswordInput = ref(null);
// Once the address/account/password are stored, the fields collapse to a one-line summary
// with a 修改 link; a rejected login or an unreachable server expands them again.
const modelhubEditing = ref(false);
const modelhubFormVisible = computed(
	() =>
		modelhubEditing.value ||
		!modelhubConfig.hasPassword ||
		!modelhubConfig.username.trim() ||
		!(modelhubConfig.url.trim() || modelhubConfig.effectiveUrl),
);
// Every section comes from the one hub file, so the old per-document list collapsed to a single
// line: the most recent section record carries the file's version and time.
const modelhubLastSync = computed(() => {
	const records = Object.values(modelhubConfig.lastSync ?? {});
	return records.length ? records.reduce((best, item) => (String(item.at) > String(best.at) ? item : best)) : null;
});
// S3 file store (Settings → 文件存储): always-on object storage. Every upload (page drops, voice
// references, images) lands in the store. Media sent to models travels as inline base64 by default;
// `modelUrls` (opt-in, needs an upstream) switches it to public S3 URLs the server fetches itself.
// Keys live on the bridge (webui.json); the secret is never echoed back to the page.
const s3Config = reactive({
	enabled: true,
	accessKey: "", secretKey: "", hasSecret: false, secretFromEnv: false,
	ttlDays: 7, maxMb: 256,
	modelUrls: false,
	endpointLocal: "", endpointPublic: "", buckets: [],
	upstream: { endpoint: "", bucket: "", region: "us-east-1", accessKey: "", secretKey: "", hasSecret: false, publicBase: "", active: false },
});
const s3Busy = ref(false);
const s3Error = ref("");
const s3UpstreamPreview = computed(() => {
	const up = s3Config.upstream;
	const base = (up.publicBase || `${up.endpoint}/${up.bucket}`).replace(/\/+$/, "");
	return base ? `${base}/文件名` : "";
});
// The model manager: the catalog as rows, with create/edit/delete backed by models.json.
const modelManager = ref(null); // { models, providers, path, writable, warning }
const modelManagerBusy = ref(false);
const modelManagerError = ref("");
const modelFilter = ref("");
const modelProviderFilter = ref(""); // provider selected in the manager's rail
const modelForm = ref(null); // create/edit view over one row
const modelFormOriginal = ref("");
const modelFormError = ref("");
const modelFormDirty = computed(
	() => Boolean(modelForm.value) && JSON.stringify(modelForm.value) !== modelFormOriginal.value,
);
function setModelForm(form) {
	modelForm.value = form;
	modelFormOriginal.value = form ? JSON.stringify(form) : "";
}
const modelDelete = ref(null); // row waiting for the inline delete confirmation

/* ------------------------------------------------------------------ settings
 * One dialog for appearance, chat behaviour, models, devices and about. The old model manager
 * modal becomes the Models tab; everything here is page-local and stored in localStorage.
 */
const SETTINGS_KEY = "nife-webui.settings.v1";
const DEFAULT_SETTINGS = {
	theme: "dark",
	accent: "#6b8fe8",
	density: "comfortable",
	reduceMotion: false,
	sendKey: "enter",
	showStats: "always",
	autoScroll: true,
	explainCommands: true,
	ttsEnabled: true,
	voiceBargeIn: true,
	voiceSendDelay: 1500,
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
		if (typeof stored.ttsEnabled !== "boolean") delete stored.ttsEnabled;
		if (typeof stored.voiceBargeIn !== "boolean") delete stored.voiceBargeIn;
		if (typeof stored.shortcutsEnabled !== "boolean") delete stored.shortcutsEnabled;
		if (!Number.isFinite(Number(stored.voiceSendDelay))) delete stored.voiceSendDelay;
		else stored.voiceSendDelay = Math.min(8000, Math.max(800, Number(stored.voiceSendDelay)));
		return { ...DEFAULT_SETTINGS, ...stored };
	} catch {
		return { ...DEFAULT_SETTINGS };
	}
}
const appSettings = reactive(readStoredSettings());
const settingsOpen = ref(false);
const settingsTab = ref("general");
const imageSettings = ref(null);
const ttsSettings = ref(null);
const updateBusy = ref(false);
const codemodeBusy = ref(false);
let updateNotified = false;
const settingsQuery = ref("");
const settingsContentEl = ref(null);
const settingsSearchEl = ref(null);
let systemThemeQuery = null;
const APPROVAL_MODES = [
	{ value: "full", label: "完全权限", desc: "所有操作直接执行。" },
	{ value: "auto", label: "替我审批", desc: "有风险的操作先自动审核。" },
	{ value: "strict", label: "严格审批", desc: "每次操作都需要你确认。" },
];
const ACCENTS = [
	{ value: "#6b8fe8", label: "蓝色" },
	{ value: "#17b88b", label: "薄荷" },
	{ value: "#c084fc", label: "紫罗兰" },
	{ value: "#f59e0b", label: "琥珀" },
	{ value: "#f2777a", label: "珊瑚" },
	{ value: "#9a9da3", label: "石墨灰" },
];
const settingsTabs = [
	{ id: "general", label: "通用", group: "", icon: "gear", keywords: "appearance theme accent density font motion 外观 主题 强调色 密度 动效" },
	{ id: "chat", label: "对话", group: "", icon: "chat", keywords: "composer send shortcut scroll stats 输入框 发送 快捷键 滚动 统计" },
	{ id: "shortcuts", label: "快捷键", group: "", icon: "keyboard", keywords: "shortcut keybinding keyboard shift tab ctrl model thinking mode work chat 快捷键 键盘 按键 思考强度 切换模型 工作模式" },
	{ id: "voice", label: "语音", group: "", icon: "mic", keywords: "voice input speech microphone agent voice barge in interrupt tts read aloud behavior 语音 输入 识别 麦克风 朗读 打断 停顿 延迟" },
	{ id: "images", label: "图像生成", group: "", icon: "image", keywords: "生图模型 图像模型 默认分辨率 下拉选择 image generation model resolution size image_gen" },
	{ id: "tts", label: "文字转语音", group: "", icon: "speaker", keywords: "tts text to speech voice model format speed reference preview play synthesize 文字转语音 合成 试听 播放 语音 模型 格式 语速 参考 克隆" },
	{ id: "files", label: "文件存储", group: "", icon: "database", keywords: "s3 file storage upload bucket object url base64 文件 存储 上传 桶 对象 直链 模型下载" },
	{ id: "models", label: "模型", group: "工作区", icon: "cube", keywords: "providers endpoints api keys catalog models.json 供应商 接口 密钥 目录" },
	{ id: "sync", label: "同步", group: "工作区", icon: "sync", keywords: "modelhub sync 远程同步 同步全部 服务器 账号 密码 models.json image-gen voice-input tts tts-voices 图像生成 语音 音色" },
	{ id: "devices", label: "设备", group: "工作区", icon: "terminal", keywords: "ssh remote hosts server 远程 主机 服务器" },
	{ id: "about", label: "关于", group: "", icon: "info", keywords: "version paths machine build 版本 路径 机器 构建" },
];
const settingsNavGroups = computed(() => {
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
const settingsTabLabel = (id) => settingsTabs.find((tab) => tab.id === id)?.label ?? id;
const SETTINGS_INDEX = [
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
	{ tab: "voice", label: "Agent 语音", keywords: "agent voice barge in interrupt voice interruption silence delay send after pause 打断 停顿 延迟" },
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
const settingsSearchRows = computed(() => {
	// "log out" only exists while a password gates the bridge; in token mode the row would dangle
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
const settingsSearchGroups = computed(() => {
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
function applyAppSettings() {
	const root = document.documentElement;
	const systemLight =
		typeof matchMedia === "function" && matchMedia("(prefers-color-scheme: light)").matches;
	const theme = appSettings.theme === "system" ? (systemLight ? "light" : "dark") : appSettings.theme;
	root.dataset.theme = theme;
	root.dataset.density = appSettings.density;
	root.dataset.reduceMotion = appSettings.reduceMotion ? "true" : "false";
	root.style.setProperty("--accent", appSettings.accent);
	root.style.setProperty("--accent-soft", `${appSettings.accent}14`);
}
function saveAppSettings() {
	try {
		localStorage.setItem(SETTINGS_KEY, JSON.stringify(appSettings));
	} catch {
		// private mode: the settings still apply to this tab
	}
}
watch(
	appSettings,
	() => {
		applyAppSettings();
		saveAppSettings();
	},
	{ deep: true },
);
applyAppSettings();

async function openSettings(tab = "general") {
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
	settingsContentEl.value?.focus?.({ preventScroll: true });
}

const loggingOut = ref(false);

/** Drop this browser's saved login and hand the reader back to the password gate. */
async function logout() {
	if (loggingOut.value) return;
	loggingOut.value = true;
	try {
		await post("logout");
	} catch {
		// the bridge may already be gone; the gate asks for the password either way
	}
	location.replace(`${base}/`);
}

function closeSettings() {
	if (modelManagerBusy.value || imageSettings.value?.allowLeave() === false || ttsSettings.value?.allowLeave() === false) return;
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

async function switchSettingsTab(tab) {
	if ((tab !== "images" && imageSettings.value?.allowLeave() === false) || (tab !== "tts" && ttsSettings.value?.allowLeave() === false)) return;
	if (tab === "sync") void loadModelhubConfig();
	if (tab === "models") {
		if (!modelManager.value) await openModelManager();
		else void loadModelhubConfig();
	}
	if (tab === "devices" && !hostsLoaded.value) await loadHosts({ force: true });
	settingsTab.value = tab;
	settingsQuery.value = "";
	await nextTick();
	settingsContentEl.value?.scrollTo?.({ top: 0 });
}

async function openSettingsResult(row) {
	if ((row.tab !== "images" && imageSettings.value?.allowLeave() === false) || (row.tab !== "tts" && ttsSettings.value?.allowLeave() === false)) return;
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
	const target = settingsContentEl.value?.querySelector(`[data-settings-label="${escaped}"]`);
	if (target) {
		target.scrollIntoView({ block: "center", behavior: "smooth" });
		target.classList.add("settings-flash");
		window.setTimeout(() => target.classList.remove("settings-flash"), 1400);
	} else if (row.tab === "models") {
		modelFilter.value = row.label;
	}
}

const emptySuggestions = computed(() =>
	isChat.value
		? [
				{ label: "Explain a concept", text: "Explain how " },
				{ label: "Compare options", text: "Compare " },
				{ label: "Think it through", text: "Help me think through " },
			]
		: [
				{ label: "Explain this repo", text: "Explain the structure of this repository." },
				{ label: "Find a bug", text: "Look for a likely bug in this project and explain how to fix it." },
				{ label: "Write tests", text: "Add tests for the most important behavior in this project." },
			],
);

/** Keep Tab inside the settings dialog; the page behind it is not part of this task. */
function trapSettingsFocus(event) {
	const card = event.currentTarget;
	const focusable = [...card.querySelectorAll('button, [href], input, select, textarea, [tabindex]:not([tabindex="-1"])')].filter(
		(node) => !node.disabled && node.offsetParent !== null,
	);
	if (focusable.length === 0) return;
	const first = focusable[0];
	const last = focusable[focusable.length - 1];
	if (event.shiftKey && document.activeElement === first) {
		event.preventDefault();
		last.focus();
	} else if (!event.shiftKey && document.activeElement === last) {
		event.preventDefault();
		first.focus();
	}
}

function useSuggestion(value) {
	text.value = value;
	nextTick(() => {
		resize();
		inputEl.value?.focus();
	});
}

const subagents = ref([]);
const notice = ref("");
const noticeStyle = ref({});
// the bubble animation and the timer that unmounts it share one duration
const NOTICE_MS = 3000;
let noticeTimer;

/**
 * Bubble that surfaces from the middle of the composer box: measure the box so the rise starts
 * where the user is looking and ends above it, whatever the current composer height is.
 */
function showNotice(message) {
	notice.value = message;
	const rect = showComposer.value ? composerBox.value?.getBoundingClientRect() : null;
	noticeStyle.value = rect
		? {
				// horizontally and vertically centred on the input box itself, not the viewport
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

/** Chinese text joins without spaces; Latin words and sentences get one between them. */
function speechNeedsSpace(left, right) {
	if (!left || !right) return false;
	if (/\s$/.test(left) || /^\s/.test(right)) return false;
	const last = left[left.length - 1];
	const first = right[0];
	if (CJK_RE.test(last) || CJK_RE.test(first)) return false;
	if (/[.,!?;:)\]}]/.test(first)) return false;
	return true;
}
function joinSpeech(left, right) {
	if (!left) return right;
	if (!right) return left;
	return speechNeedsSpace(left, right) ? `${left} ${right}` : `${left}${right}`;
}
function voiceComposeText() {
	if (!voice.committed) return voice.partial;
	if (!voice.partial) return voice.committed;
	return speechNeedsSpace(voice.committed, voice.partial)
		? `${voice.committed} ${voice.partial}`
		: `${voice.committed}${voice.partial}`;
}

/**
 * Replace the voice span inside the textarea with the current committed + interim text. The span is
 * tracked by position, so typing before or after it does not lose the insertion point; if the user
 * rewrites the span itself we rebase at the caret and let the next results append there.
 */
function applyVoiceText() {
	const el = inputEl.value;
	const current = text.value ?? "";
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
	text.value = before + next + after;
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
		const node = inputEl.value;
		if (!node) return;
		try {
			node.setSelectionRange(caretStart, caretEnd);
		} catch {
			// selection can be unavailable while disabled
		}
		resize();
	});
}

/** User typing while listening: keep following the span if it is intact, else rebase. */
function onComposerInput() {
	resize();
	if (!voiceClient.value || voice.state === "idle") return;
	const el = inputEl.value;
	const current = text.value ?? "";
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
	const current = text.value ?? "";
	const previous = voiceSpan.text;
	const start = voiceSpan.start;
	voiceSpan = null;
	if (!previous) return;
	const index = current.slice(start, start + previous.length) === previous ? start : current.indexOf(previous);
	if (index < 0) return;
	text.value = current.slice(0, index) + current.slice(index + previous.length);
	nextTick(() => {
		const node = inputEl.value;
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
		const node = inputEl.value;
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
const voiceStatusLabel = computed(() => {
	if (voice.state === "starting") return "正在连接语音…";
	if (voice.state === "stopping") return "正在整理语音…";
	return "正在聆听…";
});
const voiceTimeLabel = computed(() => {
	const total = Math.floor(voice.elapsed / 1000);
	return `${Math.floor(total / 60)}:${String(total % 60).padStart(2, "0")}`;
});

/** Recording ended normally: keep any leftover interim as final text, collapse the caret, reset. */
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

async function startVoice() {
	if (voice.state !== "idle") return;
	if (compacting.value) {
		showNotice("正在压缩上下文，稍后再试");
		return;
	}
	const el = inputEl.value;
	voiceSpan = { start: el?.selectionStart ?? text.value.length, text: "" };
	voice.partial = "";
	voice.committed = "";
	voice.elapsed = 0;
	const client = new VoiceClient({
		onState(state) {
			if (voiceClient.value !== client) return;
			voice.state = state;
			if (state === "listening") startVoiceTimer();
			else if (state === "idle") stopVoiceTimer();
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

async function stopVoice() {
	const client = voiceClient.value;
	if (!client) return;
	try {
		await client.stop();
	} catch {
		// state callbacks settle the UI
	}
}

/** Cancel discards the inserted span; keepText=true leaves the visible text (used by send). */
function cancelVoice(keepText = false) {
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

function toggleVoice() {
	if (voice.state === "idle") void startVoice();
	else void stopVoice();
}

/* ------------------------------------------------------------------ agent mode: TTS + voice loop */
let ttsQueue = [];
let ttsBuffer = "";
let ttsAudio = null;
let ttsAudioUrl = "";
let ttsAbort = null;
let ttsEpoch = 0;
let ttsWarned = "";
let ttsSawDelta = false;
let ttsSkipTurn = false;
let skipPendingSpeech = false;
let playbackContext;
let analyser;
let waveform;
const echoGuard = createEchoGuard();

function playbackReference() {
	if (!analyser || !spokenCaption.value) return undefined;
	analyser.getFloatTimeDomainData(waveform);
	return { samples: waveform, rate: playbackContext.sampleRate };
}

function preparePlayback() {
	if (!appSettings.ttsEnabled || !window.AudioContext) return;
	try {
		playbackContext ??= new AudioContext();
		if (playbackContext.state === "suspended") void playbackContext.resume().catch(() => {});
	} catch {
		// Native playback remains available without Web Audio.
	}
}

function playbackLevel() {
	if (!analyser) return 0;
	analyser.getFloatTimeDomainData(waveform);
	let power = 0;
	for (let i = waveform.length - 1024; i < waveform.length; i++) power += waveform[i] ** 2;
	return Math.sqrt(power / 1024);
}

/** Plain, speakable text: drop code fences, markdown decoration and raw URLs. */
function speakableText(raw) {
	let value = String(raw ?? "");
	value = value.replace(/```[\s\S]*?```/g, " 代码块已省略。 ");
	value = value.replace(/`([^`]+)`/g, "$1");
	value = value.replace(/!\[([^\]]*)\]\([^)]*\)/g, "$1");
	value = value.replace(/\[([^\]]+)\]\([^)]*\)/g, "$1");
	value = value.replace(/https?:\/\/\S+/g, "链接");
	value = value.replace(/^\s{0,3}(#{1,6}|[-*+]|\d+\.)\s+/gm, "");
	value = value.replace(/[*_~>#|]/g, " ");
	value = value.replace(/\s+/g, " ").trim();
	if (value.length > 1200) value = `${value.slice(0, 1200)}…`;
	return value;
}

function showSpeechNotice(message) {
	if (!message || ttsWarned === message) return;
	ttsWarned = message;
	showNotice(`朗读：${message}`);
}

function enqueueSpeech(raw) {
	if (!isAgent.value || !appSettings.ttsEnabled || agentConfig.value?.tts === false || ttsSkipTurn) return;
	const text = speakableText(raw);
	if (!text) return;
	ttsQueue.push(text);
	ttsState.pending = ttsQueue.length;
	void pumpSpeech();
}

function stopSpeech() {
	ttsEpoch += 1;
	if (ttsAbort) {
		try {
			ttsAbort.abort();
		} catch {
			// already aborted
		}
		ttsAbort = null;
	}
	ttsQueue = [];
	ttsBuffer = "";
	ttsState.pending = 0;
	if (ttsAudio) {
		const audio = ttsAudio;
		ttsAudio = null;
		try {
			audio.onended = audio.onerror = null;
			audio.pause();
		} catch {
			// already stopped
		}
	}
	if (ttsAudioUrl) {
		try {
			URL.revokeObjectURL(ttsAudioUrl);
		} catch {
			// already revoked
		}
		ttsAudioUrl = "";
	}
	ttsState.playing = false;
	echoGuard.end();
	spokenCaption.value = "";
	analyser = null;
}

function stopSpeechPlayback() {
	// "停止朗读" during a running turn also skips the rest of that turn's sentences.
	if (!streaming.value && (turnPending.value || draining.value)) skipPendingSpeech = true;
	if (streaming.value || turnPending.value || draining.value) {
		ttsSkipTurn = true;
		ttsBuffer = "";
	}
	stopSpeech();
}

async function pumpSpeech() {
	if (ttsState.playing) return;
	const next = ttsQueue.shift();
	ttsState.pending = ttsQueue.length;
	if (!next) {
		ttsState.playing = false;
		return;
	}
	ttsState.playing = true;
	const epoch = ++ttsEpoch;
	const controller = new AbortController();
	ttsAbort = controller;
	let audio = null;
	let url = "";
	let sourceNode;
	let meter;
	try {
		const response = await fetch(api("tts"), {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({ text: next }),
			signal: controller.signal,
		});
		if (!response.ok) {
			const message = (await response.text()).slice(0, 200) || `TTS failed (${response.status})`;
			throw new Error(message);
		}
		const blob = await response.blob();
		if (epoch !== ttsEpoch) return;
		url = URL.createObjectURL(blob);
		ttsAudioUrl = url;
		audio = new Audio(url);
		ttsAudio = audio;
		if (playbackContext?.state === "running") {
			meter = playbackContext.createAnalyser();
			meter.fftSize = 32768;
			sourceNode = playbackContext.createMediaElementSource(audio);
			sourceNode.connect(meter).connect(playbackContext.destination);
			waveform = new Float32Array(meter.fftSize);
			analyser = meter;
		}
		audio.onplaying = () => {
			if (epoch !== ttsEpoch) return;
			spokenCaption.value = next;
			echoGuard.playing(next);
		};
		await new Promise((resolve) => {
			let settled = false;
			const finish = () => {
				if (settled) return;
				settled = true;
				clearTimeout(timer);
				audio.onended = audio.onerror = null;
				resolve();
			};
			const timer = setTimeout(finish, 60000);
			controller.signal.addEventListener("abort", finish, { once: true });
			audio.onended = finish;
			audio.onerror = () => {
				showSpeechNotice("无法播放音频，请检查语音格式");
				finish();
			};
			const promise = audio.play();
			if (promise && typeof promise.catch === "function") {
				promise.catch((error) => {
					if (error?.name === "NotAllowedError") showSpeechNotice("浏览器拦截了自动播放，点击页面任意位置后再试");
					finish();
				});
			}
		});
	} catch (error) {
		if (epoch === ttsEpoch && error?.name !== "AbortError") {
			showSpeechNotice(error instanceof Error ? error.message : "TTS failed");
			// Do not hammer a dead/unconfigured TTS endpoint with every remaining sentence.
			ttsSkipTurn = true;
			ttsQueue = [];
			ttsState.pending = 0;
		}
	} finally {
		sourceNode?.disconnect();
		meter?.disconnect();
		if (audio) {
			audio.onplaying = null;
			audio.pause();
		}
		if (epoch === ttsEpoch) {
			echoGuard.end();
			spokenCaption.value = "";
			analyser = null;
		}
		if (ttsAbort === controller) ttsAbort = null;
		if (audio && ttsAudio === audio) ttsAudio = null;
		if (url) {
			try {
				URL.revokeObjectURL(url);
			} catch {
				// already revoked
			}
			if (ttsAudioUrl === url) ttsAudioUrl = "";
		}
		if (epoch === ttsEpoch) {
			ttsState.playing = false;
			ttsState.pending = ttsQueue.length;
			if (ttsQueue.length) void pumpSpeech();
		}
	}
}

function toggleTtsEnabled() {
	appSettings.ttsEnabled = !appSettings.ttsEnabled;
	if (!appSettings.ttsEnabled) {
		stopSpeech();
		showNotice("已关闭朗读");
	} else {
		preparePlayback();
		ttsWarned = "";
		ttsSkipTurn = false;
		showNotice("已开启朗读");
	}
}

/** Split streamed assistant text into sentences so TTS can start before the reply finishes. */
function findSpeakBoundary(value) {
	const match = /[。！？!?；;]|\.(?=\s|$)|[\r\n]+/.exec(value);
	return match ? match.index + match[0].length : 0;
}
function ttsFeedDelta(text) {
	if (!isAgent.value || !appSettings.ttsEnabled || agentConfig.value?.tts === false || ttsSkipTurn) return;
	ttsBuffer += text;
	while (ttsBuffer) {
		let cut = findSpeakBoundary(ttsBuffer);
		if (!cut && ttsBuffer.length >= 160) {
			const window = ttsBuffer.slice(0, 160);
			cut = Math.max(window.lastIndexOf("，"), window.lastIndexOf(","), window.lastIndexOf(" ")) + 1;
			if (!cut || cut <= 0) cut = 160;
		}
		if (!cut) break;
		const chunk = ttsBuffer.slice(0, cut);
		ttsBuffer = ttsBuffer.slice(cut);
		enqueueSpeech(chunk);
	}
}
function ttsFlushBuffer() {
	if (!ttsBuffer.trim()) {
		ttsBuffer = "";
		return;
	}
	const text = ttsBuffer;
	ttsBuffer = "";
	if (isAgent.value && appSettings.ttsEnabled) enqueueSpeech(text);
}
function toolSpeechLabel(name) {
	const tool = String(name || "").toLowerCase();
	if (tool === "bash" || tool === "powershell" || tool === "shell" || tool === "exec") return "执行命令";
	if (tool === "read" || tool === "write" || tool === "edit" || tool === "multi_edit") return "处理文件";
	if (tool === "grep" || tool === "find" || tool === "ls" || tool === "web_search") return "搜索信息";
	if (tool === "subagent" || tool === "agent") return "处理子任务";
	if (tool === "codemode") return "运行代码";
	return "使用工具";
}

const composerStopsTask = computed(() => streaming.value && !isAgent.value);
const hasDraft = computed(() => !!text.value.trim() || attachments.value.length > 0 || files.value.length > 0);
const canSend = computed(() => hasDraft.value && online.value && !connectionError.value && !!state.value.sessionId &&
	!switching.value && !newBusy.value && !privateBusy.value && !compacting.value && !editing.value && !preparing.value && !movingBranch.value);
const agentBusy = computed(() => streaming.value || compacting.value || draining.value || turnPending.value ||
	ttsState.playing || queue.value.length > 0);
const agentVoice = createAgentVoice(agentCall, {
	busy: () => agentBusy.value,
	canInterrupt: () => appSettings.voiceBargeIn && !compacting.value && !dialog.value,
	delay: () => appSettings.voiceSendDelay,
	join: joinSpeech,
	playback: playbackReference,
	echoGuard,
	silence: stopSpeechPlayback,
	error: message => showNotice("语音输入：" + message),
	async submit(phrase) {
		// An utterance never submits a pending keyboard draft or attachments.
		if (!online.value || connectionError.value || switching.value) throw new Error("连接中断，恢复后可发送这句话");
		const item = { id: ++queueSeq, text: phrase, images: [], files: [], error: "" };
		const problem = queueProblem(queue.value, item);
		if (problem || editing.value || movingBranch.value || (queuePaused.value && queue.value.length)) {
			agentKeyboard.value = true;
			throw new Error(problem || "这句话已保留，请先处理编辑或暂停的任务");
		}
		freshSession.value = false;
		await deliver(item);
	},
});

watch([agentBusy, () => appSettings.voiceBargeIn, compacting, dialog], () => agentVoice.sync());
watch(online, connected => {
	if (!connected && agentCall.active && !agentCall.muted) agentVoice.pause();
});

function resetAgent() {
	agentVoice.hangup();
	echoGuard.clear();
	skipPendingSpeech = false;
	agentSteps.value = [];
	agentKeyboard.value = false;
}

let configVersion = 0;
async function checkVoiceConfig() {
	const version = ++configVersion;
	agentConfig.value = null;
	try {
		const [voiceResponse, ttsResponse] = await Promise.all([
			fetch(api("voice/config"), { signal: AbortSignal.timeout(8000) }),
			fetch(api("tts/config"), { signal: AbortSignal.timeout(8000) }).catch(() => null),
		]);
		if (!voiceResponse.ok) throw new Error();
		const voice = await voiceResponse.json();
		const ttsData = ttsResponse?.ok ? await ttsResponse.json() : null;
		const tts = Boolean(String(ttsData?.effective?.url || ttsData?.url || "").trim());
		if (version === configVersion) agentConfig.value = { voice: voice?.configured === true, tts };
	} catch {
		if (version === configVersion) agentConfig.value = { error: true, voice: false, tts: false };
	}
}

watch([isAgent, settingsOpen], ([agent, settings], [previous]) => {
	if (agent && !previous && voiceClient.value) cancelVoice(true);
	if (agent && settings && agentCall.active && !agentCall.muted) agentVoice.pause();
	if (agent && !settings) void checkVoiceConfig();
	if (!agent && previous) resetAgent();
});

function startAgentCall() {
	if (agentConfig.value?.error) return checkVoiceConfig();
	if (!agentConfig.value?.voice) return openSettings("voice");
	preparePlayback();
	agentVoice.start();
}

const agentUsesTools = computed(() => requestsAgentAction(text.value));
const agentToolLabel = computed(() => agentUsesTools.value ? "可用工具" : "仅对话");
const showComposer = computed(() => !isAgent.value || (agentKeyboard.value && agentCall.phase !== "editing"));

/** Wait until navigation has rendered and re-enabled the composer before focusing it. */
async function focusComposer() {
	await nextTick();
	if (showComposer.value) inputEl.value?.focus();
}

function toggleAgentKeyboard(focusInput = true) {
	agentKeyboard.value = !agentKeyboard.value;
	menu.value = null;
	if (showComposer.value && focusInput) nextTick(() => inputEl.value?.focus());
}

watch(showComposer, visible => {
	if (visible) nextTick(resize);
});
watch(agentKeyboard, visible => {
	if (visible) nextTick(scrollToBottom);
});
const lastAgentMessage = computed(() => {
	for (let i = messages.value.length - 1; i >= 0; i--) {
		const message = messages.value[i];
		if (message.role !== "assistant" && message.role !== "user") continue;
		const value = textOf(message.content).trim();
		if (value) return { role: message.role, text: value };
	}
	return null;
});
const agentSubtitle = computed(() => {
	if (agentCall.caption) return { role: "user", text: agentCall.caption };
	if (spokenCaption.value || live.value?.text) return { role: "assistant", text: spokenCaption.value || live.value.text };
	return lastAgentMessage.value;
});


let source;
let frame = 0;
let pendingText = "";
let pendingThinking = "";

/** Pairs every tool call with its result once per message boundary, not per token. */
const items = computed(() => {
	const results = new Map();
	for (const message of messages.value) {
		if (message.role === "toolResult" && message.toolCallId) results.set(message.toolCallId, message);
	}
	const list = [];
	const used = new Set();
	for (let position = 0; position < messages.value.length; position += 1) {
		const message = messages.value[position];
		// absolute index in the session context: with paging, messages[0] is not message 0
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
				// A message that reasons and then answers: the reasoning belongs to the run above it, so
				// the transcript reads "Worked · 2 tools · 2 thoughts" followed by the answer, instead
				// of leaving one more "Thought" outside the fold.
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
			// custom / branchSummary / compactionSummary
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

// Thinking and tool calls between answers collapse into one row: the transcript shows the answers,
// and the how-it-got-there stays one click away.
const rows = computed(() => groupItems(items.value));

/**
 * The newest answer of the branch. Retry rewrites the conversation from there, so it is offered on
 * that row alone - an older answer is reached by editing its prompt (or `/tree`) instead.
 */
const lastAnswerIndex = computed(() => {
	let index = -1;
	for (const item of items.value) {
		if (item.kind !== "assistant") continue;
		const answered = item.message.errorMessage || blocksOf(item.message).some((block) => block?.type === "text" && block.text?.trim());
		if (answered) index = Math.max(index, item.index);
	}
	return index;
});

/**
 * Windowing. Mounting every message of a long session costs the browser its layout budget, and the
 * scroll then crawls. Only the tail is rendered: older rows leave the DOM while their exact height
 * moves into a spacer above, so nothing shifts visually. Scrolling up renders WIN_STEP more rows at
 * a time, and the rail on the right jumps task by task instead of dragging a scrollbar thumb.
 */
const WIN_MAX = 60;
const WIN_STEP = 24;
// nothing above the window has been measured yet, so the first open guesses. Every mounted page
// then feeds its measured height back in, so the spacer tracks the real rows instead of drifting
// tens of thousands of pixels away from them on a session full of tool output.
const WIN_ESTIMATE = 88;
const rowHeight = ref(WIN_ESTIMATE);
function learnRowHeight(measured, count) {
	if (!(measured > 0) || count <= 0) return;
	const sample = Math.min(600, Math.max(16, measured / count));
	rowHeight.value = rowHeight.value * 0.5 + sample * 0.5;
}
const runStart = ref(0);
// End of the window. Infinity means "down to the newest row", which is the normal tail view; jumping
// back into history makes it finite so the thousands of rows below the jump target stay unmounted.
const runEnd = ref(Number.POSITIVE_INFINITY);
const padPx = ref(0);
// message index at the top of the viewport, for the highlighted mark; message indices do not move
// when an older page is prepended, row indices do
const topMessage = ref(0);
// true while the view follows the newest message; declared here because the rail's active dot
// depends on it (at the bottom the newest task is the one being read)
const stick = ref(true);
const visibleRows = computed(() => rows.value.slice(runStart.value, runEnd.value));
// the spacer below a parked window: rows after runEnd are not rendered, only their estimated height
const tailPad = computed(() =>
	runEnd.value === Number.POSITIVE_INFINITY ? 0 : Math.max(0, rows.value.length - runEnd.value) * rowHeight.value,
);
// Every task in the session comes from the bridge, so the rail is complete even though only one
// page of messages is loaded: the rail is a map of the whole session, one dot per prompt.
const tasks = computed(() => state.value.tasks ?? []);
const railMarks = computed(() => tasks.value);
// The rail is a window, not the whole list: a long session has hundreds of prompts, and a column
// that tall is unusable. Dots scroll inside it and the arrow buttons page it.
const railList = ref(null);
const railOverflow = ref(false);

function updateRailOverflow() {
	const el = railList.value;
	railOverflow.value = !!el && el.scrollHeight > el.clientHeight + 2;
}

function scrollRail(direction) {
	const el = railList.value;
	if (!el) return;
	const page = Math.max(90, Math.round(el.clientHeight * 0.8));
	el.scrollBy({ top: direction * page, behavior: "smooth" });
}

/** Hover/focus preview for a rail dot: the first line of that prompt, next to the dot. */
const railTip = ref(null);

function showRailTip(event, task) {
	const rect = event.currentTarget.getBoundingClientRect();
	const top = Math.min(Math.max(rect.top + rect.height / 2, 56), window.innerHeight - 56);
	railTip.value = { text: task.label, top };
}

function hideRailTip() {
	railTip.value = null;
}

/** Keeps the dot of the task being read inside the rail window. */
function revealActiveTask() {
	const el = railList.value;
	if (!el) return;
	const dot = el.querySelector(".rail-dot.active");
	if (!(dot instanceof HTMLElement)) return;
	const view = el.getBoundingClientRect();
	const rect = dot.getBoundingClientRect();
	if (rect.top < view.top) el.scrollTop -= view.top - rect.top + 8;
	else if (rect.bottom > view.bottom) el.scrollTop += rect.bottom - view.bottom + 8;
}

const activeTaskIndex = computed(() => {
	const list = tasks.value;
	if (list.length === 0) return -1;
	// Following the tail means the newest message is on screen, not the one at the top of the window:
	// opening the page marks the last task, and scrolling up hands the mark back to the viewport.
	if (stick.value) return list[list.length - 1].index;
	let index = -1;
	for (const task of list) {
		if (task.index > topMessage.value) break;
		index = task.index;
	}
	return index;
});

watch(activeTaskIndex, () => nextTick(revealActiveTask));
// a session switch replaces the whole list: remeasure the window and bring the active dot into it
watch(railMarks, () =>
	nextTick(() => {
		updateRailOverflow();
		revealActiveTask();
	}),
);

// row index for the message a task starts at, so a rail click can land on the row
const rowByMessage = computed(() => {
	const map = new Map();
	rows.value.forEach((row, index) => {
		const first = row.kind === "process" ? row.steps[0] : row;
		if (typeof first?.index === "number") map.set(first.index, index);
	});
	return map;
});

/**
 * Stable identity for a row. `runStart + index` changes on every expansion, and a changed key makes
 * Vue tear the row down and rebuild it - the whole window would remount (and reload its images) on
 * each page of history, which is the flicker that looked like missing content.
 */
const rowKey = (row) => {
	const first = row.kind === "process" ? row.steps[0] : row;
	const index = typeof first?.index === "number" ? first.index : -1;
	// a message split into work + answer shares its index, so the part is part of the identity
	return `${row.kind}:${index}:${first?.part ?? ""}`;
};

/**
 * The live turn carries its own "Working" row (see LiveMessage), so a committed row only shows the
 * indicator in the gap between messages: a tool runs with no assistant message in flight, and the
 * next streaming row has not appeared yet.
 */
const workingRowKey = computed(() => {
	if (!streaming.value || live.value?.thinking || live.value?.text) return "";
	const last = visibleRows.value[visibleRows.value.length - 1];
	return last?.kind === "process" ? rowKey(last) : "";
});

/**
 * Where the streaming reasoning goes. When the transcript already ends in a collapsed run, that row
 * hosts it: the reasoning grows inside the row it will commit into, instead of stacking a second
 * "Working" row under it and merging the two on commit. A parked window keeps its own rows, so the
 * live body is only ever injected at the tail.
 */
const liveRowKey = computed(() => {
	if (!streaming.value || !live.value?.thinking || runEnd.value !== Number.POSITIVE_INFINITY) return "";
	const last = visibleRows.value[visibleRows.value.length - 1];
	return last?.kind === "process" ? rowKey(last) : "";
});
const liveHosted = computed(() => liveRowKey.value !== "");
// reading live.text in the template would re-render the whole row list on every token, so the
// condition that only needs "has the answer started" is a computed that turns into a boolean
const liveHasText = computed(() => Boolean(live.value?.text));

/**
 * A turn is in flight and nothing has arrived yet - the prompt is uploaded, the agent is starting,
 * or the model is prefilling/padding before its first token. That gap can be seconds long and used
 * to look like the page had ignored the send: show the same "Working" line the run will occupy, so
 * it turns into the real row instead of appearing from nowhere.
 */
const waitingForModel = computed(() => {
	if (!streaming.value && !turnPending.value) return false;
	// anything the run itself is already showing takes over: the answer, its reasoning, or a
	// trailing run whose label is already "Working"
	if (liveHasText.value || Boolean(live.value?.thinking)) return false;
	if (workingRowKey.value || liveRowKey.value) return false;
	return true;
});

/**
 * How long the current turn has been running. Every "Working" label ticks it, so a long run shows
 * what it has cost so far instead of an endless spinner. The clock is anchored to the prompt's own
 * timestamp - the moment the user sent it - not to an event boundary: tool calls inside the run
 * never reset it, and after a refresh the snapshot rebuilds the same anchor from the transcript,
 * so the page resumes counting from the send instead of from zero.
 */
// The last committed prompt: while a run is in flight this is the prompt being answered, so its
// timestamp is the one honest start time (it is written by the agent when the prompt lands).
const lastUserStamp = computed(() => {
	for (let i = messages.value.length - 1; i >= 0; i -= 1) {
		const message = messages.value[i];
		if (message?.role === "user" && typeof message.timestamp === "number" && Number.isFinite(message.timestamp)) {
			return message.timestamp;
		}
	}
	return null;
});
// First busy sighting of the current run; only fills the gap before the prompt itself commits.
const runAnchor = ref(null);
const nowTick = ref(0);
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
onBeforeUnmount(() => clearInterval(elapsedTimer));

const turnStartedAt = computed(() => {
	if (!streaming.value && !turnPending.value) return null;
	return lastUserStamp.value ?? runAnchor.value;
});

/** "42s" under a minute, "3:05" under an hour, "1:02:07" beyond - tabular, so it only ticks in place. */
const elapsedLabel = computed(() => {
	if (turnStartedAt.value === null) return "";
	const total = Math.max(0, Math.floor((nowTick.value - turnStartedAt.value) / 1000));
	const pad = (n) => String(n).padStart(2, "0");
	if (total < 60) return `${total}s`;
	const minutes = Math.floor(total / 60);
	if (minutes < 60) return `${minutes}:${pad(total % 60)}`;
	return `${Math.floor(minutes / 60)}:${pad(minutes % 60)}:${pad(total % 60)}`;
});

// Which committed rows the reader has open. Bound back onto <details> so a row that the live turn
// was expanded into can be handed over still open: a body that collapses in the same frame the
// message lands makes the page jump by its whole height.
const openRows = ref(new Set());
function setRowOpen(key, open) {
	const next = new Set(openRows.value);
	if (open) next.add(key);
	else next.delete(key);
	openRows.value = next;
}

/*
 * The reasoning inside a collapsed row is not in the first page (a session full of tool output would
 * ship megabytes of text nobody has asked to see). Opening the row fetches just those messages and
 * merges them back in place: the row keeps its key, its open state and its place in the scroll.
 */
const stepsLoaded = reactive(new Set());
const stepsLoading = reactive(new Set());
const stepsFailed = reactive(new Set());

/** Has this row's payload been stripped? A committed row from the live stream already has it all. */
const rowTrimmed = (row) =>
	row.kind === "process" &&
	row.steps.some(
		(step) => step.message?.trimmed || Object.values(step.results ?? {}).some((result) => result?.trimmed),
	);

async function ensureSteps(row) {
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

/** Replace the trimmed messages with the real ones, by absolute index. */
function mergeSteps(page) {
	const entries = page.messages ?? [];
	for (let i = 0; i < entries.length; i++) {
		const position = page.from + i - loadedFrom.value;
		if (position >= 0 && position < messages.value.length) messages.value[position] = entries[i];
	}
	if (entries.length) triggerRef(messages);
}

function onRowToggle(row, event) {
	const open = Boolean(event.target?.open);
	setRowOpen(rowKey(row), open);
	if (open) void ensureSteps(row);
}

/** `toggle` is not delivered everywhere (headless browsers skip it), so opening is read here too. */
function onRowClick(row, event) {
	if (!event.target?.closest?.("summary")) return;
	// currentTarget is gone by the time the tick runs; the element itself is not
	const details = event.currentTarget;
	nextTick(() => {
		if (!details?.open) return;
		setRowOpen(rowKey(row), true);
		void ensureSteps(row);
	});
}

/** Carry the live row's expanded state over to the committed row it just became. */
function claimLiveRow() {
	if (!transcriptBody.value?.querySelector(".msg.live .process[open]")) return;
	const target = rows.value.filter((row) => row.kind === "process").at(-1);
	if (!target) return;
	const next = new Set(openRows.value);
	next.add(rowKey(target));
	openRows.value = next;
}

/** True while a row is the one producing output: the row hosting the live turn, or the last run. */
const rowWorking = (row) => {
	const key = rowKey(row);
	return key === workingRowKey.value || key === liveRowKey.value;
};

/**
 * The media a process row produced, in step order. A generated picture or a spoken clip is the
 * answer, not the working out: the strip below the row shows them while the row stays folded - an
 * image click opens the shared overlay, a clip plays right there. Only generating tools (image_gen,
 * tts) are promoted; the intermediate pictures a tool picked up along the way (read, and friends)
 * go to the material drawer instead, so a session full of inspection renders does not scatter
 * thumbnails down the transcript. Slimmed tool results keep their media blocks and `toolName` (see
 * the bridge), so this works right after a load.
 */
const GENERATIVE_TOOLS = new Set(["image_gen", "tts"]);
function promotedMedia(row) {
	if (row.kind !== "process") return [];
	const out = [];
	const collect = (toolName, content) => {
		if (!GENERATIVE_TOOLS.has(toolName)) return;
		out.push(...imagesOf(content), ...audioOf(content));
	};
	for (const step of row.steps) {
		if (step.kind === "result") collect(step.message?.toolName, step.message?.content);
		else for (const result of Object.values(step.results ?? {})) collect(result?.toolName, result?.content);
	}
	return out;
}

/**
 * The material drawer gathers every intermediate picture a tool produced (anything but image_gen,
 * which is already the answer) plus generated audio clips. They stay out of the transcript and sit
 * on the right, where pictures open the full-size overlay and audio clips play inline.
 */
const materialItems = computed(() => {
	const out = [];
	for (const message of messages.value) {
		if (message.role !== "toolResult") continue;
		if (message.toolName !== "image_gen") out.push(...imagesOf(message.content));
		out.push(...audioOf(message.content));
	}
	return out;
});
// whether the material drawer is open; the trigger button lives in the topbar beside settings
const materialOpen = ref(false);

const messageOfRow = (index) => {
	const row = rows.value[index];
	const first = row?.kind === "process" ? row.steps[0] : row;
	return typeof first?.index === "number" ? first.index : -1;
};

const rowOf = (index) => transcriptBody.value?.querySelector(`[data-row="${index}"]`) ?? null;
const topOf = (el) => el.getBoundingClientRect().top;

/** The row the reader is looking at: the first one whose bottom is below the viewport top. */
function firstVisible() {
	const el = transcript.value;
	if (!el) return null;
	const limit = topOf(el);
	for (const node of transcriptBody.value?.querySelectorAll("[data-row]") ?? []) {
		const rect = node.getBoundingClientRect();
		if (rect.bottom > limit + 1) {
			const index = Number(node.dataset.row);
			return { index, message: messageOfRow(index), top: rect.top };
		}
	}
	return null;
}

/** Opens the window on the tail of a freshly loaded session. */
function openWindow() {
	const count = rows.value.length;
	runStart.value = Math.max(0, count - WIN_MAX);
	runEnd.value = Number.POSITIVE_INFINITY;
	padPx.value = runStart.value * rowHeight.value;
	topMessage.value = messageOfRow(runStart.value);
}

/**
 * Settled rows leave the DOM and their height moves into the spacer above. Only rows that are
 * already out of sight go: the spacer keeps everything below them exactly where it was, so this is
 * invisible whether the reader sits at the bottom or somewhere in the middle of the history.
 */
function trimWindow() {
	const limit = firstVisible()?.index ?? runStart.value;
	const excess = Math.min(rows.value.length - runStart.value - WIN_MAX, limit - runStart.value);
	if (excess <= 0) return;
	const anchor = rowOf(runStart.value);
	const dropped = rowOf(runStart.value + excess);
	// measured before the update, so the spacer takes exactly the height that leaves the flow
	if (!anchor || !dropped) return;
	const measured = topOf(dropped) - topOf(anchor);
	if (measured > 0) learnRowHeight(measured, excess);
	padPx.value += measured;
	runStart.value += excess;
}

// A long turn keeps appending while the reader is somewhere in the history: follow() is parked in
// that case, so the window would grow back to the whole session without this.
watch(
	() => rows.value.length,
	() => {
		if (!stick.value) trimWindow();
	},
);

let loadingOlder = false;
const hasOlder = computed(() => loadedFrom.value > 0);

/**
 * Pulls the previous page of messages. Every row index has to shift by the number of rows that
 * arrived, and the spacer takes their estimated height: the page lands above the window, so what is
 * on screen does not move.
 */
async function loadOlder() {
	if (loadingOlder || loadedFrom.value === 0) return 0;
	const version = transcriptVersion;
	loadingOlder = true;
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
		// the page lands above the window as a spacer, so the scroll offset has to grow by the same
		// amount: otherwise the rows on screen are pushed down by the new spacer and the reader sees
		// the empty part of it
		const el = transcript.value;
		if (el) {
			writeScrollTop(el, el.scrollTop + grow);
			lastScrollTop = el.scrollTop;
		}
		return added;
	} catch {
		if (version === transcriptVersion) showNotice("无法加载更早的消息，请重试");
		return 0;
	} finally {
		if (version === transcriptVersion) loadingOlder = false;
	}
}

let expanding = false;
const PAD_MARGIN = 600;

/**
 * True while the spacer above the window is in view, or close enough to it that one more scroll
 * would expose it. The lower bound matters as much as the upper one: once the spacer is far above
 * the viewport the reader is inside the rendered rows, and expanding there would mount the whole
 * history on every scroll event.
 */
function padVisible() {
	const el = transcript.value;
	if (!el || runStart.value === 0) return false;
	// how much spacer still sits below the top of the viewport: 0 = the window starts right there
	const behind = padPx.value - el.scrollTop;
	return behind > -PAD_MARGIN && behind < el.clientHeight + PAD_MARGIN;
}

/** True while the unrendered rows below a parked window reach into the viewport. */
function tailPadVisible() {
	const el = transcript.value;
	const body = transcriptBody.value;
	if (!el || !body || runEnd.value === Number.POSITIVE_INFINITY) return false;
	const bottom = body.getBoundingClientRect().bottom - el.getBoundingClientRect().top + el.scrollTop;
	return bottom - (el.scrollTop + el.clientHeight) < PAD_MARGIN;
}

/**
 * Nothing is above the window any more, so the spacer has to go: the estimate it accumulated while
 * rows were unrendered would otherwise show as a gap above the first row. The scroll offset gives
 * the same height back, so the reader keeps looking at the same row.
 */
function settlePad() {
	const el = transcript.value;
	if (runStart.value !== 0 || padPx.value <= 0) return;
	const leftover = padPx.value;
	padPx.value = 0;
	if (el) {
		writeScrollTop(el, Math.max(0, el.scrollTop - leftover));
		lastScrollTop = el.scrollTop;
	}
}

/**
 * Reveals older rows on scroll-up and keeps the row under the cursor exactly where it was.
 *
 * The spacer is an estimate, so it can be taller than the rows it stands for and a reader who
 * scrolls fast can reach it before a single scroll event mounts rows: that is the gap that looked
 * empty. Each pass mounts a page and gives its measured height back to the spacer, and the loop
 * repeats while the spacer is still in view, so the viewport never sits on top of it.
 */
async function expandWindow() {
	if (expanding) return;
	// the window is sitting on the oldest loaded row: the history above it has to arrive first
	if (runStart.value === 0) {
		settlePad();
		if (!hasOlder.value) return;
		if ((await loadOlder()) === 0) return;
	}
	expanding = true;
	try {
		const el = transcript.value;
		if (el) {
			// A drag can drop the reader in the middle of the spacer, so the page that has to be
			// mounted is sized from the gap, not from a fixed step: one pass then covers the screen.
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
				// the rows that entered the window now hold real height: the spacer gives it back,
				// which returns the anchor row to its old position without touching scrollTop
				const delta = topOf(after) - anchor.top;
				learnRowHeight(delta, mounted);
				const taken = Math.min(padPx.value, delta);
				padPx.value -= taken;
				const deficit = delta - taken;
				if (deficit > 0) {
					// the rows were taller than the spacer standing in for them: scroll down by the
					// rest instead of clamping the spacer to 0, which would delete the space above
					// the window and make the browser clamp the scroll position to the new bottom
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
/** Scrolling down inside a parked window renders the next page of rows below, until the tail is real. */
async function extendWindow() {
	if (extending || runEnd.value === Number.POSITIVE_INFINITY) return;
	extending = true;
	try {
		for (let pass = 0; pass < 4; pass += 1) {
			const end = Math.min(rows.value.length, runEnd.value + WIN_STEP);
			if (end <= runEnd.value) break;
			// nothing above runEnd moves: the tail spacer just gives up the rows that become real
			runEnd.value = end >= rows.value.length ? Number.POSITIVE_INFINITY : end;
			await nextTick();
			trimWindow();
			if (!tailPadVisible()) break;
		}
	} finally {
		extending = false;
	}
}

/**
 * Rail click. The task may sit in a page that is not loaded yet, so pull pages until it is; then
 * park the window around its row, so a jump into ancient history does not mount every row below it,
 * and align it with the viewport top.
 */
async function jumpToTask(task) {
	let row = rowByMessage.value.get(task.index);
	if (row === undefined) {
		// the rail knows every prompt, the transcript only knows the loaded ones
		for (let guard = 0; loadedFrom.value > task.index && guard < 40; guard += 1) {
			if ((await loadOlder()) === 0) break;
		}
		row = rowByMessage.value.get(task.index);
	}
	if (row !== undefined) await jumpToRow(row);
}

async function jumpToRow(target) {
	const el = transcript.value;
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

const modelLabel = computed(() => (state.value.model ? (state.value.model.name ?? state.value.model.id) : "model"));

// The bridge can only switch the *bypass* list, not the proxy address: nife builds its HTTP agent
// once at startup. So the row says what it actually does - direct vs through the proxy.
const proxy = computed(
	() => state.value.proxy ?? { configured: false, bypassed: false, http: null, https: null, bypass: "" },
);

/** undici keeps http and https apart, so show both; the scheme is the label, the host is the value. */
const proxyLine = computed(() => {
	const { http, https } = proxy.value;
	const host = (url) => url.replace(/^https?:\/\//i, "");
	if (!http && !https) return "no proxy in this session";
	if (http && http === https) return `http + https ${host(http)}`;
	return [http ? `http ${host(http)}` : "http direct", https ? `https ${host(https)}` : "https direct"].join(" · ");
});

const filteredModels = computed(() => {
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

const isCurrentModel = (model) =>
	state.value.model?.provider === model.provider && state.value.model?.id === model.id;

const sessionTitle = (session) => {
	if (!session) return "";
	const name = (session.name ?? "").trim();
	if (name) return name;
	const first = (session.firstMessage ?? "").trim().replace(/\s+/g, " ");
	return first.length > 60 ? `${first.slice(0, 60)}…` : first || session.id.slice(0, 8);
};

const title = computed(
	() =>
		state.value.name ||
		sessionTitle(sessions.value.find((s) => s.path === currentFile.value)) ||
		`Nife ${modeLabel.value}`,
);

const LABEL_BLUE = [77, 147, 248];
const LABEL_VIOLET = [139, 92, 246];

const thinkingLevels = computed(() => state.value.thinkingLevels ?? []);
const thinkingIndex = computed(() => Math.max(thinkingLevels.value.indexOf(state.value.thinkingLevel), 0));
const thinkingValue = computed(() => thinkingDraft.value ?? thinkingIndex.value);
const thinkingIsOff = computed(
	() => String(thinkingLevels.value[thinkingValue.value] ?? "").trim().toLowerCase() === "off",
);
const thinkingTone = computed(() => {
	if (thinkingIsOff.value || thinkingLevels.value.length < 2) return "";
	const t = Math.max(0, (thinkingValue.value / (thinkingLevels.value.length - 1) - 1 / 3) / (1 - 1 / 3));
	const [r, g, b] = LABEL_BLUE.map((from, i) => Math.round(from + (LABEL_VIOLET[i] - from) * t));
	return `rgb(${r}, ${g}, ${b})`;
});

const compact = (value) => {
	const n = Number(value) || 0;
	if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(1)}M`;
	if (n >= 1_000) return `${Math.round(n / 1000)}k`;
	return String(n);
};

const money = (value) => {
	const cost = Number(value) || 0;
	if (cost === 0) return "";
	return cost < 0.01 ? `$${cost.toFixed(4)}` : `$${cost.toFixed(2)}`;
};

const contextPercent = computed(() => {
	const usage = state.value.usage;
	return usage?.percent != null ? Math.min(100, Math.max(0, usage.percent)) : null;
});



// The composer ring. While compaction runs it creeps toward full with a glow (the real number is
// meaningless mid-summarization), then drops back to the measured percentage when it finishes, and
// the CSS transition animates that decrease.
const sweepPercent = ref(0);
let sweepFrame = 0;

/** Repeating fill while compaction runs: rise -> full -> start over. The bridge decides the end. */
const SWEEP_PERIOD = 2800;
const SWEEP_RISE = 0.82; // rest of the cycle holds at 100%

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
		// first cycle grows from the measured usage, later ones from empty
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

const progressPercent = computed(() => (compacting.value ? sweepPercent.value : (contextPercent.value ?? 0)));

const statsVisible = computed(
	() => appSettings.showStats === "always" || (appSettings.showStats === "done" && !streaming.value),
);
const approvalModeLabel = computed(
	() => APPROVAL_MODES.find((mode) => mode.value === appSettings.approvalMode)?.label ?? "完全权限",
);
const approvalDesc = computed(
	() => APPROVAL_MODES.find((mode) => mode.value === appSettings.approvalMode)?.desc ?? "",
);

const cacheHitRate = computed(() => {
	const stats = state.value.stats;
	if (!stats) return null;
	const { input = 0, cacheRead = 0, cacheWrite = 0 } = stats;
	const prompt = input + cacheRead + cacheWrite;
	if (!Number.isFinite(prompt) || prompt <= 0 || (cacheRead <= 0 && cacheWrite <= 0)) return null;
	return Math.round((cacheRead / prompt) * 100);
});

const usageLine = computed(() => {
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

const usageDetail = computed(() => {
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

const when = (value) => {
	const date = new Date(value);
	const minutes = Math.round((Date.now() - date.getTime()) / 60000);
	if (!Number.isFinite(minutes)) return "";
	if (minutes < 1) return "now";
	if (minutes < 60) return `${minutes}m`;
	if (minutes < 1440) return `${Math.round(minutes / 60)}h`;
	return date.toLocaleDateString();
};

/**
 * Sticky follow. Scrolling up always wins over an incoming message, and it only comes back once the
 * user is within FOLLOW_SLACK of the bottom again. The ref also drives the "Latest" button.
 *
 * The subtlety: the transcript moves the viewport up all by itself. A collapsing thinking block, a
 * tool row folding back, or the live message being replaced by its final version makes the content
 * above shrink, and the browser then clamps scrollTop down. Treating every downward scrollTop move
 * as "the user scrolled up" switched following off for good - that was the "auto-scroll sometimes
 * stops working" bug. So a scroll only counts as user intent when a gesture happened recently;
 * a clamp (no gesture, and it lands exactly on the new bottom) keeps following.
 */
const FOLLOW_SLACK = 64;
// a scroll event this close to the last real gesture is attributed to the user
const GESTURE_MS = 400;
let lastScrollTop = 0;
let lastGestureAt = 0;
// Our own scrollTop writes (anchoring a page, aligning a jump) fire scroll events too. Without this
// they look like the reader scrolling, and a "scroll up" attributed to the browser can call follow()
// and yank the view back to the bottom.
let selfScrollAt = 0;
function writeScrollTop(el, value) {
	selfScrollAt = performance.now();
	el.scrollTop = value;
}
// dragging the scrollbar produces scroll events with no wheel/touch, so the press itself counts
let pointerHeld = false;

function nearBottom() {
	const el = transcript.value;
	if (!el) return true;
	return el.scrollHeight - el.scrollTop - el.clientHeight <= FOLLOW_SLACK;
}

function atBottom() {
	const el = transcript.value;
	if (!el) return true;
	return el.scrollHeight - el.scrollTop - el.clientHeight <= 1;
}

function markGesture() {
	lastGestureAt = performance.now();
}

function onTranscriptScroll() {
	const el = transcript.value;
	if (!el) return;
	if (performance.now() - selfScrollAt < 120) {
		// a scroll we caused: the position is already where the windowing wanted it
		lastScrollTop = el.scrollTop;
		return;
	}
	const first = firstVisible();
	topMessage.value = first?.message ?? messageOfRow(runStart.value);
	// measured against the rendered window, not the scroll container: the spacers themselves are
	// tens of thousands of pixels tall, so an absolute threshold would leave the reader inside one
	if (padVisible()) void expandWindow();
	// runStart 0 means the window sits on the oldest loaded row: there is no spacer to watch, so the
	// scroll position itself is the signal that the history above has to arrive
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
		// the browser clamped us (content shrank) or an image finished loading above: keep following
		if (stick.value) follow();
		return;
	}
	stick.value = false;
}

/**
 * The wheel belongs to whatever is under the pointer. Inner areas have no scrollbar (see the
 * `.transcript *` rule in style.css), so this decides the level: an output or an open run's body
 * takes the wheel while it can still move, and the transcript gets it at the ends and everywhere
 * else. Returns that element, or null when the transcript is next.
 */
function wheelTarget(event) {
	if (!event.deltaY) return null;
	const start = event.target instanceof Element ? event.target : null;
	for (let node = start; node && node !== transcript.value; node = node.parentElement) {
		const overflow = getComputedStyle(node).overflowY;
		if (overflow !== "auto" && overflow !== "scroll") continue;
		const canMove =
			event.deltaY < 0 ? node.scrollTop > 0 : node.scrollTop + node.clientHeight < node.scrollHeight - 1;
		if (canMove) return node;
	}
	return null;
}

/** Wheel direction is checked too: a small nudge up must not be undone by the next chunk. */
function onTranscriptWheel(event) {
	// a real gesture either way: the transcript may take over as soon as the area under the pointer
	// has nowhere left to scroll, and that hand-over must count as the reader's own scroll
	markGesture();
	// an inner area consumed it: the transcript did not move, so following must not detach
	if (wheelTarget(event)) return;
	if (event.deltaY < 0) stick.value = false;
}

/** iOS can defer scroll events during momentum, so a touch away from the bottom detaches at once. */
function onTranscriptTouch() {
	markGesture();
	if (!nearBottom()) stick.value = false;
}

function onTranscriptPointerDown() {
	pointerHeld = true;
	markGesture();
}

function onPointerRelease() {
	pointerHeld = false;
}

const SCROLL_KEYS = new Set(["PageUp", "PageDown", "ArrowUp", "ArrowDown", "Home", "End", " "]);

/**
 * Scroll to the newest message while sticking; a user who scrolled up keeps their position.
 * Batched into one rAF: a send can change the textarea height and add a queue row in the same
 * frame, and scrolling per change is what made the transcript jump.
 */
let followFrame = 0;
let followTries = 0;
function follow(force = false) {
	if (followFrame) return;
	followFrame = requestAnimationFrame(() => {
		followFrame = 0;
		const el = transcript.value;
		if (!el || !stick.value || editing.value) return;
		// Manual scroll: a live turn must not drag the reader back down. Sending and the Latest button
		// pass force so those explicit actions still land on the tail.
		if (!force && !appSettings.autoScroll && streaming.value) {
			stick.value = false;
			return;
		}
		trimWindow();
		writeScrollTop(el, el.scrollHeight);
		// content can grow between reading scrollHeight and writing scrollTop (a markdown delta, an
		// image decoding); one more frame settles it instead of leaving the view a line short
		if (atBottom() || ++followTries > 2) followTries = 0;
		else follow(force);
	});
}

/** Local actions (own prompt, session load, the Latest button) win over a scrolled-up view. */
function scrollToBottom() {
	// the window may be parked in the middle of the history; reopen it on the tail before following
	if (runEnd.value !== Number.POSITIVE_INFINITY || rows.value.length - runStart.value > WIN_MAX * 2) openWindow();
	stick.value = true;
	follow(true);
}

/** Enter sends by default; Ctrl/Cmd+Enter is the alternative. IME composition must finish first. */
function onComposerKeydown(event) {
	if (event.key !== "Enter" || event.altKey || event.isComposing || event.keyCode === 229) return;
	const modifier = event.ctrlKey || event.metaKey;
	const sendWithModifier = appSettings.sendKey === "ctrl-enter";
	if (sendWithModifier ? !modifier : modifier || event.shiftKey) return;
	event.preventDefault();
	send();
}

/** Compact the session context; the bridge resolves with the outcome of the compaction model call. */
async function compactContext() {
	if (compacting.value) return;
	const owner = active.value;
	// the ring is the progress indicator from here on, so the menu has no job left
	menu.value = null;
	compacting.value = true;
	const result = await postDetailed("compact", {});
	if (owner !== active.value) {
		owner.compacting = false;
		return;
	}
	if (!result.ok) {
		compacting.value = false;
		// Every failure is reported: the ring drops back within a frame when nothing changed, so a
		// silent "Already compacted" would look like a dead button.
		showNotice((result.message || "compaction failed").replace(/^error:\s*/i, ""));
		return;
	}
	// no toast on success: the transcript already gains its "Context compacted" row
	await loadState();
	owner.compacting = false;
	if (owner !== active.value) return;
	queuePaused.value = false;
	void drain();
}

/** Coalesces streaming deltas into one DOM update per animation frame. */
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
	else if (delta.type === "error") pendingText += `\n${delta.error?.errorMessage ?? "request failed"}`;
	else return;
	scheduleFlush();
}

function push(message) {
	messages.value.push(message);
	triggerRef(messages);
}

// An ID belongs only to its own bubble. Never carry one over to the next
// prompt if an event arrives twice or a snapshot already included it.
function stampEntryId({ entryId, promptKey }) {
	if (!entryId || !promptKey) return;
	const index = messages.value.findLastIndex(message => message.role === "user" && message.promptKey === promptKey);
	if (index < 0 || messages.value[index].entryId) return;
	messages.value[index] = { ...messages.value[index], entryId };
	if (editing.value?.promptKey === promptKey) editing.value.entryId = entryId;
	triggerRef(messages);
}

/** Sidebar rows of every project that is loaded, so a status event can patch them in place. */
/**
 * The last status the bridge sent for a conversation, plus a clock counting those events.
 *
 * Rows arrive over HTTP while `session_status` travels over the event stream, so a turn that ends
 * while a list request is in flight produces a response computed *before* the end. Storing that
 * response would put the spinner back on a finished conversation - and nothing would fetch again, so
 * it stayed there until a page refresh. A fetch therefore notes the clock and, if any status arrived
 * while it was in flight, its rows pass through this map before they are stored: the event wins,
 * because it is the newer fact.
 */
const liveStatus = new Map();
let statusClock = 0;

function rememberStatus(path, running, done) {
	if (!path) return;
	liveStatus.set(path, { running: Boolean(running), done: Boolean(done) });
	if (!running && done) finishedRunning.set(path, Date.now());
	else if (running) finishedRunning.delete(path);
	statusClock += 1;
}

/** Drop finished copies after a while, so a stale green dot cannot live forever. */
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

function withLiveStatus(rows, clock) {
	if (statusClock === clock) return rows;
	return rows.map((row) => {
		const known = liveStatus.get(row.path);
		return known ? { ...row, ...known } : row;
	});
}

/**
 * Keeps the pinned Running copies in sync for every conversation, not just the open one. The
 * initial list comes from the snapshot; from then on each session_status event is the truth, so a
 * turn that starts or ends in another project moves in and out without reloading the sidebar.
 */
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
		// a row can first arrive through this event instead of the snapshot: keep the 隐私对话 mark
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
	for (const rows of Object.values(sessionsByProject.value)) {
		for (const session of rows) if (session.path === path) Object.assign(session, patch);
	}
	// A pinned conversation is a *copy* of a row in its own list; if the patch misses it, the top of
	// the sidebar keeps spinning over a turn that ended.
	for (const session of pinnedRows.value) if (session.path === path) Object.assign(session, patch);
}

/** A background turn finished while the reader was elsewhere: dot on the row, toast on the page. */
function sessionFinished(payload) {
	const known = sessions.value.find((session) => session.path === payload.path);
	const label = known ? sessionTitle(known) : payload.name || projectName(payload.cwd) || "会话";
	showNotice(`「${label}」已完成`);
	// the row's time and title changed with the turn; the list is cheap enough to re-read
	void loadGroups({ refresh: true });
}

/** Events from another conversation still update its row, but never this transcript. */
function fromOtherSession(payload) {
	if (!payload.sid || payload.sid === sessionSid()) return false;
	// A confirmation raised by a background run still needs an answer, whoever it belongs to.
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

function handle(payload) {
	if (payload.type === "private_closed") {
		const current = sessionSid() === payload.sid;
		conversations.forget(payload.sid);
		runningRows.value = runningRows.value.filter(row => row.sid !== payload.sid);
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
	switch (payload.type) {
		case "message_start":
			if (payload.message?.role === "assistant") {
				live.value = { text: "", thinking: "" };
				pendingText = "";
				pendingThinking = "";
				ttsFlushBuffer();
				ttsSawDelta = false;
				follow();
			}
			break;
		case "message_update":
			applyDelta(payload.delta);
			if (payload.delta?.type === "text_delta" && typeof payload.delta.delta === "string") {
				ttsSawDelta = true;
				ttsFeedDelta(payload.delta.delta);
			}
			break;
		case "message_end": {
			live.value = null;
			pendingText = "";
			pendingThinking = "";
			push(payload.message);
			// the turn just became a committed row: keep it open for the reader who expanded it live
			if (payload.message?.role === "assistant" && blocksOf(payload.message).some(isProcessBlock)) claimLiveRow();
			// A user message is your own action - typed here, sent from the terminal, or drained from
			// the queue - so it brings the view down even if you were reading further up. Assistant
			// messages only follow while the view is already at the bottom.
			if (payload.message?.role === "user") scrollToBottom();
			else follow();
			if (payload.message?.role === "assistant") {
				const hadDelta = ttsSawDelta;
				ttsSawDelta = false;
				ttsFlushBuffer();
				// Providers that do not stream text_delta send the whole message at the end.
				if (!hadDelta) {
					const full = blocksOf(payload.message)
						.filter((block) => block?.type === "text" && typeof block.text === "string")
						.map((block) => block.text)
						.join("\n");
					if (full) {
						ttsFeedDelta(full);
						ttsFlushBuffer();
					}
				}
			}
			break;
		}
		case "tool_execution_start":
			if (isAgent.value) {
				agentSteps.value.push({ id: payload.toolCallId, label: toolSpeechLabel(payload.toolName), status: "running" });
			}
			break;
		case "tool_execution_end": {
			const step = agentSteps.value.find(step => step.id === payload.toolCallId);
			if (step) step.status = payload.isError ? "failed" : "done";
			break;
		}
		case "agent_start":
			streaming.value = true;
			turnPending.value = false;
			agentSteps.value = [];
			ttsSkipTurn = skipPendingSpeech || (agentCall.active && ["starting", "listening"].includes(agentCall.phase));
			skipPendingSpeech = false;
			ttsBuffer = "";
			ttsSawDelta = false;
			break;
		case "agent_settled":
			skipPendingSpeech = false;
			settleCount++;
			streaming.value = false;
			turnPending.value = false;
			// an aborted turn may end without message_end; drop an empty placeholder
			if (live.value && !live.value.text && !live.value.thinking) live.value = null;
			// The bridge reports every abort, including Escape in the terminal: a stopped turn must
			// not be followed by the next queued task without the user asking for it. An empty queue
			// has nothing to hold, so it stays unpaused and the strip stays away.
			observeAbort(active.value, payload.lastAbortId);
			queuePaused.value = payload.aborted && queue.value.length > 0;
			ttsFlushBuffer();
			for (const step of agentSteps.value) {
				if (step.status === "running") step.status = "stopped";
			}
			refreshMeta();
			void drain();
			break;
		case "session_status":
			// the viewed conversation: the local flags already track it, but the row must too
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
			modeMenu.value = false;
			break;
		}
		case "stats":
			// pushed after every committed step, so a long tool loop keeps the footer honest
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
			if (isAgent.value) resetAgent();
			workspaceMenu.value = false;
			// a queued task belongs to the conversation it was typed in
			if (queue.value.length > 0) {
				queuePaused.value = true;
				showNotice("queue paused after the session changed");
			}
			// the prompt being edited belongs to the session that just went away
			cancelEdit();
			void loadState().then(ok => ok && loadGroups({ reveal: true }));
			break;
		case "sessions_changed":
			loadGroups({ refresh: true });
			break;
		case "entry_id":
			stampEntryId(payload);
			break;
		case "session_tree":
			// the leaf moved. The tab that moved it reloads on its own, in order with the prompt it is
			// about to post; the others have to catch up here.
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
			// Compacting is an explicit "keep going": continue the queue without waiting for a Resume
			// click. Refresh before releasing the sweep so the ring animates straight to the new
			// percentage instead of dropping to the stale one first.
			queuePaused.value = false;
			void finishCompaction(active.value);
			break;
		case "dialogs":
			dialogs.value = payload.dialogs ?? [];
			break;
		case "dialog_closed":
			dialogs.value = dialogs.value.filter(request => request.id !== payload.id);
			break;
		case "dialog":
			if (!dialogs.value.some(request => request.id === payload.id)) dialogs.value.push(payload);
			break;
		default:
			break;
	}
}

async function finishCompaction(owner) {
	await loadState();
	owner.compacting = false;
	if (active.value === owner) void drain();
}

// Subscribe before fetching the snapshot. Events that crossed it on the wire
// are replayed only if the snapshot did not already contain them.
const transcriptEvents = new Set(["message_start", "message_update", "message_end", "entry_id", "agent_start", "agent_settled"]);
let snapshotId = 0;
let syncing;
let firstConnection = true;

function connect() {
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
		}
		else if (!state.value.sessionId) connectionError.value = "无法连接 Nife，正在重试";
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

// A newer snapshot (e.g. a terminal session switch) can supersede the one
// requested by onopen. Whichever one commits first restores the connection.
function snapshotReady() {
	if (online.value || source?.readyState !== EventSource.OPEN) return;
	online.value = true;
	if (firstConnection) {
		firstConnection = false;
		void post("approval", { mode: appSettings.approvalMode });
		noteServices(state.value.services);
		setTimeout(() => { servicesReady = true; }, 3000);
		void finishTunnelDisconnect();
		if (!dialog.value && !searchOpen.value) inputEl.value?.focus();
	}
	void loadGroups({ reveal: true, refresh: true });
	void drain();
}

async function loadState(destination, moveDraft = false) {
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
	loadingOlder = false;
	if (state.value.sessionId !== loaded.sessionId || state.value.sid !== loaded.sid) {
		if (voiceClient.value || voice.state !== "idle") cancelVoice(true);
		if (isAgent.value) resetAgent();
		cancelEdit();
		closeViewer();
		materialOpen.value = false;
		nextTick(resize);
	}
	conversations.select(loaded, moveDraft);
	observeAbort(active.value, loaded.lastAbortId);
	setSessionSid(loaded.sid, loaded.private ? "" : loaded.sessionFile);
	const { messages: page, ...metadata } = loaded;
	state.value = metadata;
	// A status that arrived while the snapshot was in flight is newer than the snapshot's list.
	if (statusClock === runningClock) {
		runningRows.value = Array.isArray(loaded.runningSessions) ? loaded.runningSessions : [];
		finishedRunning.clear();
		for (const row of runningRows.value) if (row.done && !row.running) finishedRunning.set(row.path, row.finishedAt ?? Date.now());
		sweepFinishedRunningRows();
	}
	syncTitle();
	// Show an update notification once per page load when the extension is out of date.
	if (loaded.update?.outOfDate && !updateNotified) {
		updateNotified = true;
		setTimeout(() => showNotice(`nife-webui 有新版本 (${loaded.update.latest})，在 Settings → About 更新`), 1500);
	}
	mode.value = normalizeMode(loaded.mode);
	subagents.value = loaded.subagents ?? [];
	// rows are keyed by message index, so an open row means nothing after a session switch; the same
	// goes for "this row already has its steps", which is keyed the same way
	openRows.value = new Set();
	stepsLoaded.clear();
	stepsLoading.clear();
	stepsFailed.clear();
	messages.value = page ?? [];
	loadedFrom.value = loaded.loadedFrom ?? 0;
	streaming.value = Boolean(loaded.streaming);
	// A turn that is still running when the reader comes back: show what it has streamed so far.
	live.value = loaded.live ? { text: loaded.live.text ?? "", thinking: loaded.live.thinking ?? "" } : null;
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

/** Refreshes header fields only; reloading messages would fight the user's scroll. */
async function refreshMeta() {
	const request = ++metaRequest;
	try {
		const response = await fetch(api("state?meta=1"));
		if (!response.ok) return;
		const { messages: _, ...loaded } = await response.json();
		if (request !== metaRequest || loaded.sid !== sessionSid() || loaded.sessionId !== state.value.sessionId) return;
		state.value = { ...state.value, ...loaded };
		syncTitle();
	} catch {
		// Reconnect refreshes the authoritative snapshot.
	}
}

/**
 * The tab is the window's name: many of them are open at once (a server, a WSL distro, Windows),
 * so it reads `WSL:Ubuntu · nife-webui` - machine first, project second. Session switches move the
 * second half without touching the first.
 */
function syncTitle() {
	const machine = state.value?.machine;
	const remote = state.value?.remote;
	// A remote conversation names its device, not this machine: that is the difference between two
	// tabs and the reason the title exists.
	const where = remote ? `ssh:${remote.alias}` : machine?.label;
	const project = remote ? String(remote.path || "").split("/").filter(Boolean).pop() : projectName(state.value?.cwd);
	document.title = [where, project].filter(Boolean).join(" · ") || "Nife";
}

/** `router:/etc` for a device path, the path itself otherwise. */
function cwdLabel(cwd, remote) {
	return remote?.alias ? `${remote.alias}:${cwd}` : String(cwd || "");
}

/** The device list is small and changes rarely: read it when the picker opens, not on every render. */
async function loadHosts({ force = false } = {}) {
	if (hostsLoaded.value && !force) return;
	try {
		const response = await fetch(api("hosts"));
		if (!response.ok) return;
		const data = await response.json();
		hostRows.value = Array.isArray(data.hosts) ? data.hosts : [];
		hostsLoaded.value = true;
	} catch {
		// a picker without devices is still a picker: the local filesystem keeps working
	}
}

/** Switch the picker between this machine and a device. */
function pickHost(alias) {
	const next = alias || "";
	if (next === hostAlias.value) return;
	hostAlias.value = next;
	deviceForm.value = null;
	newCwd.value = "";
	// an empty dir means "nothing picked yet": the footer cannot offer to create a session with the
	// previous machine's path when the new one failed to answer
	browseDir.value = "";
	browseDirs.value = [];
	browseError.value = "";
	void loadBrowse(next ? "~" : state.value.cwd || "~");
}

function switchTab(tab) {
	if (hostTab.value === tab) return;
	hostTab.value = tab;
	deviceForm.value = null;
	deviceStatus.value = "";
	pickHost("");
	newCwd.value = "";
	browseDirs.value = [];
	if (tab === "local") void loadBrowse(state.value.cwd || "~");
	nextTick(() => newInput.value?.focus());
}

/** Only the saved entry knows about a stored password; the page never receives the value itself. */
const deviceHasPassword = computed(() => {
	const alias = deviceForm.value;
	if (!alias) return false;
	return hostRows.value.find((host) => host.alias === alias)?.hasPassword === true;
});

/** Drop the saved password without touching the rest of the entry. */
async function clearDevicePassword() {
	if (!deviceForm.value || deviceBusy.value) return;
	deviceBusy.value = true;
	const result = await postDetailed("hosts/save", {
		alias: deviceForm.value,
		host: deviceDraft.value.host.trim() || hostRows.value.find((host) => host.alias === deviceForm.value)?.host,
		user: deviceDraft.value.user.trim(),
		port: deviceDraft.value.port.trim(),
		identity: deviceDraft.value.identity.trim(),
		proxyJump: deviceDraft.value.proxyJump.trim(),
		clearPassword: true,
	});
	deviceBusy.value = false;
	if (!result.ok) {
		deviceStatus.value = result.message || "清除失败";
		deviceBad.value = true;
		return;
	}
	hostRows.value = Array.isArray(result.data?.hosts) ? result.data.hosts : hostRows.value;
	// the field is a "new password" box: whatever was typed there is not the saved one any more
	deviceDraft.value.password = "";
	await loadHosts({ force: true });
	deviceStatus.value = "已清除密码";
	deviceBad.value = false;
}

/** One line about the last attempt, or what the device said it was. */
function deviceState(host) {
	if (host.status?.error) return "连接失败";
	if (host.status?.ms) return `已连接 · ${host.status.ms}ms`;
	if (host.profile?.os) return host.profile.os;
	return "未测试";
}

function deviceStateTitle(host) {
	const when = host.status?.at ? new Date(host.status.at).toLocaleTimeString() : "";
	if (host.status?.error) return `${when} 连接失败：${host.status.error}`;
	const parts = [host.profile?.os, host.profile?.kernel].filter(Boolean);
	if (when) parts.push(`测试于 ${when}`);
	return parts.join(" · ");
}

async function testHostAlias(host) {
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

async function removeHostAlias(host) {
	if (deviceBusy.value) return;
	if (!window.confirm(`删除设备“${host.alias}”？`)) return;
	deviceBusy.value = true;
	const result = await postDetailed("hosts/remove", { alias: host.alias });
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

function startDeviceForm(host) {
	deviceForm.value = host ? host.alias : "new";
	deviceStatus.value = "";
	deviceBad.value = false;
	deviceDraft.value = {
		alias: host?.alias ?? "",
		host: host?.host ?? "",
		user: host?.user ?? "",
		port: host?.port ? String(host.port) : "",
		identity: host?.identity ?? "",
		proxyJump: host?.proxyJump ?? "",
		// never filled in: the page is not given the stored password, only "there is one"
		password: "",
	};
	nextTick(() => newInput.value?.focus());
}

/** Save what the form says, then let the list show it: the device list is the page's source of truth. */
async function saveDevice() {
	if (deviceBusy.value) return;
	const draft = deviceDraft.value;
	if (!draft.alias.trim() || !draft.host.trim()) {
		deviceStatus.value = "名称和主机都要填";
		deviceBad.value = true;
		return;
	}
	deviceBusy.value = true;
	deviceStatus.value = "";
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
	// the list is what the next pick uses, and it carries what was probed a moment ago
	void loadHosts({ force: true });
}

async function testDevice() {
	if (deviceBusy.value) return;
	const draft = deviceDraft.value;
	if (!draft.alias.trim() || !draft.host.trim()) {
		deviceStatus.value = "名称和主机都要填";
		deviceBad.value = true;
		return;
	}
	deviceBusy.value = true;
	deviceStatus.value = "连接中…";
	deviceBad.value = false;
	// The test runs on the saved entry: save first, so what answered is what the session will use.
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
		// the ssh prefix names the alias, which the form already shows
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

async function removeDevice() {
	if (deviceBusy.value || deviceForm.value === "new") return;
	deviceBusy.value = true;
	const result = await postDetailed("hosts/remove", { alias: deviceForm.value });
	deviceBusy.value = false;
	if (!result.ok) {
		deviceStatus.value = result.message || "删除失败";
		deviceBad.value = true;
		return;
	}
	hostRows.value = Array.isArray(result.data?.hosts) ? result.data.hosts : [];
	deviceForm.value = null;
	deviceStatus.value = "";
	if (hostAlias.value === deviceForm.value) pickHost("");
}

/** The last path segment, for compact project labels next to rows from other projects. */
function projectName(path) {
	return String(path || "").split(/[\\/]/).filter(Boolean).pop() || path || "";
}

/** Only rows from another project need the extra label; the current one is already in the footer. */
const projectTag = (session) => {
	const cwd = session?.cwd || "";
	return cwd && cwd !== state.value.cwd ? projectName(cwd) : "";
};

/** Everything the new-session picker can suggest: default root, its children, this project, history. */
const projectOptions = computed(() => {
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

const filteredProjects = computed(() => {
	const query = newCwd.value.trim().toLowerCase();
	if (!query) return projectOptions.value;
	// A complete choice still shows every alternative; only a partial path narrows the list.
	if (projectOptions.value.some((entry) => entry.path.toLowerCase() === query)) return projectOptions.value;
	return projectOptions.value.filter(
		(entry) => entry.path.toLowerCase().includes(query) || entry.name.toLowerCase().includes(query),
	);
});

/** Breadcrumb segments, so the browser can walk back up without typing a path. */
function pathCrumbs(path) {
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

const browseCrumbs = computed(() => pathCrumbs(browseDir.value));

/** Shortcuts for people who do not know any paths: home, the default root, this project. */
const quickSpots = computed(() => {
	const seen = new Set();
	const list = [];
	// a device has its own home and nothing else in common with this machine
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

/** One level of subdirectories; the empty path means home, the same rule the server applies. */
let browseRequest = 0;
async function loadBrowse(path) {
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

function enterDir(path) {
	if (!path) return;
	void loadBrowse(path);
}

/**
 * Typing a known project's name should open that project, not create a folder called like it: an
 * exact path wins, then an exact name from the filtered list. Anything else is a path to create.
 */
const typedPick = computed(() => {
	const query = newCwd.value.trim().replace(/[\\/]+$/, "");
	if (!query) return null;
	const lower = query.toLowerCase();
	const byPath = projectOptions.value.find(
		(entry) => entry.path.replace(/[\\/]+$/, "").toLowerCase() === lower,
	);
	if (byPath) return byPath;
	return filteredProjects.value.find((entry) => entry.name.toLowerCase() === lower) ?? null;
});

/** The directory the footer button and Enter would start the conversation in. */
const targetPath = computed(() => {
	const query = newCwd.value.trim();
	if (!query) return browseDir.value || "";
	return typedPick.value?.path ?? query;
});

/** A typed path that is not already one of the suggestions still deserves its own row. */
const newPathRow = computed(() => Boolean(newCwd.value.trim()) && !typedPick.value);

/** Temporary local projects are hidden from the recent-project list. */
const targetIsTemp = computed(() =>
	targetPath.value
		.split(/[\\/]+/)
		.some((segment) => segment.toLowerCase() === "tmp" || segment.toLowerCase() === "temp"),
);

async function loadProjects() {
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
const groupCollapsed = (key) => !expandedProjects.value.includes(key);

function expandProject(key) {
	if (!expandedProjects.value.includes(key)) expandedProjects.value = [...expandedProjects.value, key];
}

async function ensureGroup(key, force = false) {
	if (!force && groupLoaded(key)) return;
	const pending = pendingGroups.get(key);
	if (pending) return pending;
	const generation = groupGeneration;
	if (!loadingProjects.value.includes(key)) loadingProjects.value = [...loadingProjects.value, key];
	const job = (async () => {
		try {
			// A device group is one row for the whole machine, so it asks for the device and no path;
			// everything else asks for exactly one local project directory.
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

/**
 * A name longer than the sidebar is still readable: while the pointer is on the row, its content
 * slides left until the end is in view and back. The distance is measured on the fly, so nothing has
 * to know the width in advance and rows that fit never move.
 */
function hoverScrollStart(event) {
	const row = event.target?.closest?.(".session-main, .session-group-toggle");
	if (!row) return;
	const clip = row.querySelector(".session-clip");
	const strip = row.querySelector(".session-scroll");
	if (!clip || !strip) return;
	const overflow = strip.offsetWidth - clip.clientWidth;
	if (overflow <= 6) return;
	// ~150px/s: fast enough to read along with, slow enough not to blur. The cap keeps a very long
	// title from taking forever, and the floor keeps a one-glyph overflow from snapping.
	const distance = overflow + 10;
	strip.style.setProperty("--shift", `-${distance}px`);
	strip.style.setProperty("--marquee-time", `${Math.min(6, Math.max(0.5, distance / 150))}s`);
	strip.classList.add("marquee");
}

function hoverScrollEnd(event) {
	const row = event.target?.closest?.(".session-main, .session-group-toggle");
	if (!row) return;
	// `mouseout` also fires when moving between two children of the same row
	if (event.relatedTarget && row.contains(event.relatedTarget)) return;
	row.querySelector(".session-scroll")?.classList.remove("marquee");
}

async function toggleProjectGroup(group) {
	const key = group.key;
	if (expandedProjects.value.includes(key)) {
		expandedProjects.value = expandedProjects.value.filter((entry) => entry !== key);
		return;
	}
	expandProject(key);
	await ensureGroup(key);
}

/** Reveal a group and load it, used by session switches, search jumps and new sessions. */
async function revealProject(cwd, device) {
	const key = groups.value.find((group) =>
		device ? group.device === device : !group.device && group.cwd === cwd,
	)?.key;
	if (!key) return;
	expandProject(key);
	await ensureGroup(key);
}

let groupRequest = 0;
async function loadGroups(options = {}) {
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
	for (const [key, rows] of Object.entries(sessionsByProject.value)) {
		if (keys.has(key)) kept[key] = rows;
	}
	sessionsByProject.value = kept;
	expandedProjects.value = expandedProjects.value.filter((key) => keys.has(key));
	const current = next.find(group => group.current)?.key;
	if (current !== undefined && (reveal || !expandedProjects.value.length)) expandProject(current);
	const required = new Set(refresh ? Object.keys(kept) : []);
	if (reveal && current !== undefined) required.add(current);
	const first = expandedProjects.value[0];
	if (first !== undefined && !groupLoaded(first)) required.add(first);
	await Promise.all([...required].map(key => ensureGroup(key, true)));
}

/** The pinned conversations, as one always-open group at the top of the list. */
const PINNED_KEY = "__pinned__";

const sessionGroups = computed(() => {
	const pinned = new Set(pinnedPaths.value);
	// Compute counts once per project, including groups whose rows have not been fetched.
	const projectKey = row => row.device ? "device:" + row.device : "local:" + String(row.cwd || "").toLowerCase();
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

const orderedSessions = computed(() => sessionGroups.value.flatMap((group) => group.sessions));
const hasRunningWork = computed(() => runningRows.value.length > 0);

const selectedSessions = computed(() =>
	orderedSessions.value.filter((session) => selectedPaths.value.includes(session.path)),
);
const selectedCount = computed(() => selectedPaths.value.length);
const allSelectedPinned = computed(
	() => selectedSessions.value.length > 0 && selectedSessions.value.every((session) => isPinned(session.path)),
);

const pinKey = (modeValue = mode.value) => `nife-webui.pinned:workspace:${modeValue}`;
let pinsLoadId = 0;

function localPinnedPaths(modeValue) {
	try {
		// Pins belong to the workspace now, not to one project. Carry the old per-directory list over
		// once, then keep every project's pins together.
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

async function loadPinned() {
	const requestedMode = mode.value;
	const loadId = ++pinsLoadId;
	const local = localPinnedPaths(requestedMode);
	try {
		const response = await fetch(api(`pins?mode=${encodeURIComponent(requestedMode)}`));
		if (response.ok) {
			const data = await response.json();
			if (loadId !== pinsLoadId || requestedMode !== mode.value) return;
			const paths = Array.isArray(data.paths) ? data.paths.filter((path) => typeof path === "string") : [];
			// First visit on this machine: carry a browser-local list into the shared server store once.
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
		// The server is the source of truth, but a bridge that cannot answer should not wipe the page.
	}
	if (loadId !== pinsLoadId || requestedMode !== mode.value) return;
	pinnedPaths.value = local;
	if (local.length > 0 && localStorage.getItem(pinKey(requestedMode)) === null) saveLocalPinned(requestedMode);
	void refreshPinnedRows();
}

/** Fetch the rows the pinned section shows. Empty pins means no request at all. */
let pinnedRowsRequest = 0;
async function refreshPinnedRows() {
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

async function savePinned() {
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
		showNotice("could not save pins on the server; kept in this browser only");
	}
}

watch(() => state.value.mode, workspace => {
	if (!workspace) return;
	pinnedPaths.value = [];
	pinnedRows.value = [];
	void loadPinned();
});

// A session stops being "new" the moment it has a message or a turn: the project is settled then.
watch([() => messages.value.length, streaming], ([count, busy]) => {
	if (count > 0 || busy) freshSession.value = false;
});

const isPinned = (path) => pinnedPaths.value.includes(path);

function setPinned(list, pinned) {
	const next = new Set(pinnedPaths.value);
	for (const session of list) {
		if (pinned) next.add(session.path);
		else next.delete(session.path);
	}
	pinnedPaths.value = [...next];
	void savePinned();
	void refreshPinnedRows();
}

/** Place the row menu next to its button, right-aligned enough to stay on screen. */
function toggleSessionMenu(event, session) {
	if (sessionMenu.value?.session.path === session.path) {
		sessionMenu.value = null;
		return;
	}
	const rect = event.currentTarget.getBoundingClientRect();
	const width = 160;
	groupMenu.value = null;
	sessionMenu.value = {
		session,
		top: Math.max(8, Math.min(rect.bottom + 4, window.innerHeight - 150)),
		left: Math.max(8, Math.min(rect.left - 4, window.innerWidth - width - 8)),
	};
}

/** Place the project menu next to its button; group actions do not need a confirmation modal first. */
function toggleGroupMenu(event, group) {
	if (groupMenu.value?.group.key === group.key) {
		groupMenu.value = null;
		return;
	}
	const rect = event.currentTarget.getBoundingClientRect();
	const width = 176;
	sessionMenu.value = null;
	groupMenu.value = {
		group,
		top: Math.max(8, Math.min(rect.bottom + 4, window.innerHeight - 112)),
		left: Math.max(8, Math.min(rect.left - 4, window.innerWidth - width - 8)),
	};
}

function togglePin(session) {
	sessionMenu.value = null;
	const next = !isPinned(session.path);
	setPinned([session], next);
	showNotice(next ? "session pinned" : "session unpinned");
}

function pinSelected() {
	const targets = selectedSessions.value;
	if (!targets.length) return;
	const next = !allSelectedPinned.value;
	setPinned(targets, next);
	showNotice(next ? `${targets.length} sessions pinned` : `${targets.length} sessions unpinned`);
	exitSelect();
}

function enterSelect(session) {
	sessionMenu.value = null;
	tunnelMenu.value = false;
	closeSearch();
	selecting.value = true;
	if (session && !selectedPaths.value.includes(session.path)) {
		selectedPaths.value = [...selectedPaths.value, session.path];
	}
}

function toggleSelected(session) {
	selectedPaths.value = selectedPaths.value.includes(session.path)
		? selectedPaths.value.filter((path) => path !== session.path)
		: [...selectedPaths.value, session.path];
}

function exitSelect() {
	selecting.value = false;
	selectedPaths.value = [];
}

/** Rename in place, like the sidebar editor: Enter commits, Escape or a click elsewhere abandons. */
async function startRename(session) {
	sessionMenu.value = null;
	renaming.value = session.path;
	renameText.value = sessionTitle(session);
	await nextTick();
	const input = Array.isArray(renameEl.value) ? renameEl.value[0] : renameEl.value;
	input?.focus();
	input?.select();
}

function cancelRename() {
	renaming.value = "";
	renameText.value = "";
}

async function commitRename(session) {
	if (renaming.value !== session.path) return;
	const name = renameText.value.trim();
	const current = (session.name ?? "").trim();
	renaming.value = "";
	if (name === current) return;
	const result = await postDetailed("rename", { path: session.path, name });
	if (!result.ok) {
		showNotice(result.message || "could not rename the session");
		return;
	}
	await loadGroups({ refresh: true });
	if (session.path === currentFile.value) await refreshMeta();
}

/** The menu only asks; the modal is where the file actually goes. */
function askDeleteSession(session) {
	sessionMenu.value = null;
	deleteWorkspace.value = null;
	deleteQueue.value = [session];
}

function askDeleteSelected() {
	if (!selectedSessions.value.length) return;
	deleteWorkspace.value = null;
	deleteQueue.value = [...selectedSessions.value];
}

/** New a conversation under this project/device, without opening the composer directory picker. */
async function newSessionInGroup(group) {
	if (selecting.value || newBusy.value) return;
	groupMenu.value = null;
	// Device groups aggregate by machine, not by directory — their cwd is empty by design.
	// Fall back to ~ so the remote side picks a sensible default.
	await startNewSession(group.cwd || "~", { host: group.device || "" });
}

/** A project header deletes its conversations; the project directory and its files stay. */
async function askDeleteProject(group) {
	if (selecting.value) return;
	groupMenu.value = null;
	if (!group.loaded) await ensureGroup(group.key);
	const sessions = sessionsByProject.value[group.key] ?? [];
	if (!sessions.length) {
		showNotice("No sessions to delete");
		return;
	}
	sessionMenu.value = null;
	deleteWorkspace.value = { name: group.name, cwd: group.cwd };
	deleteQueue.value = [...sessions];
}

function cancelDelete() {
	if (deleting.value) return;
	deleteQueue.value = [];
	deleteWorkspace.value = null;
}

/**
 * Delete one session or a selection. The bridge moves the runtime to a fresh session first when the
 * active one is included, so the page just reloads and lands on that workspace's New Work / New Chat screen.
 */
async function confirmDeleteSessions() {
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
			showNotice((await response.text()).slice(0, 200) || "could not delete the session");
			return;
		}
		const payload = await response.json().catch(() => ({}));
		const methods = Array.isArray(payload.methods) ? payload.methods : [];
		const gone = new Set(targets.map((session) => session.path));
		for (const path of gone) conversations.forget(path);
		const kept = {};
		for (const [key, rows] of Object.entries(sessionsByProject.value)) {
			kept[key] = rows.filter((entry) => !gone.has(entry.path));
		}
		sessionsByProject.value = kept;
		selectedPaths.value = selectedPaths.value.filter((path) => !gone.has(path));
		pinnedPaths.value = pinnedPaths.value.filter((path) => !gone.has(path));
		void savePinned();
		if (wasCurrent) {
			// The conversation that was open is gone: start a fresh one in the same project, the way the
			// bridge used to move the runtime to an empty session.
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
				? `${workspace.name}: ${targets.length} sessions deleted`
				: targets.length > 1
					? `${targets.length} sessions deleted`
					: methods[0] === "trash"
						? "session moved to trash"
						: "session deleted",
		);
	} catch {
		showNotice("could not delete the session");
	} finally {
		deleting.value = false;
		deleteQueue.value = [];
		deleteWorkspace.value = null;
	}
}

async function postDetailed(path, body, sid) {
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

async function post(path, body) {
	return (await postDetailed(path, body)).ok;
}

/** The mode is page-wide and takes effect on the next tool call, even mid-turn. */
async function setApprovalMode(mode) {
	if (appSettings.approvalMode === mode) return;
	const previous = appSettings.approvalMode;
	appSettings.approvalMode = mode;
	const result = await postDetailed("approval", { mode });
	if (!result.ok) {
		appSettings.approvalMode = previous;
		showNotice(result.message || "无法切换审批方式");
	}
}

function pickApprovalMode(mode) {
	menu.value = null;
	void setApprovalMode(mode);
}

// Commit the visible conversation only after its snapshot succeeds. A failed or
// superseded request leaves the previous sid, draft, and queue intact.
let navigation = 0;
async function openDestination(target, { fresh = false, moveDraft = false } = {}) {
	const ticket = ++navigation;
	switching.value = true;
	try {
		if (!(await loadState(target, moveDraft)) || ticket !== navigation) return false;
		if (selecting.value) exitSelect();
		sidebarOpen.value = false;
		sessionMenu.value = null;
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

async function attachSession(path, sid) {
	if (switching.value || movingBranch.value || privateBusy.value || newBusy.value || deleting.value) return false;
	if ((sid && sid === sessionSid()) || (path && path === currentFile.value)) {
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

function switchBySid(row) {
	if (row?.sid) return attachSession("", row.sid);
}

/** Close the private conversation for good: it was never written down, so nothing is left behind. */
async function closePrivateSession() {
	if (privateBusy.value || switching.value || movingBranch.value || !isPrivateSession.value) return;
	if (!window.confirm("关闭这个隐私对话？聊天记录不会保存，且无法恢复。")) return;
	navigation++;
	privateBusy.value = true;
	const closedSid = sessionSid();
	let result;
	try {
		result = await postDetailed("close", { sid: sessionSid() });
	} finally {
		// a network error must not leave the switch disabled forever
		privateBusy.value = false;
	}
	if (!result.ok) {
		showNotice(result.message || "could not close the session");
		return;
	}
	showNotice("隐私对话已关闭，未保存会话文件");
	conversations.forget(closedSid);
	await openDestination({ sid: "host" });
	await focusComposer();
}

/**
 * The 隐私 switch: off starts a private conversation right here and now - in the project the
 * current one runs in - and on asks before closing the private conversation you are in. It never
 * leaves a mode hanging over an ordinary conversation: the button is the session's own state.
 */
async function togglePrivateMode() {
	if (privateBusy.value || switching.value || movingBranch.value || newBusy.value) return;
	if (isPrivateSession.value) {
		await closePrivateSession();
		return;
	}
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
		showNotice(result.message || "could not start a private session");
		return;
	}
	if (!result.data?.private) {
		// an old bridge ignores the flag and made an ordinary session: say so instead of pretending
		showNotice("这个 nife 进程还没加载隐私模式：重启 nife（或 /reload）后重试，这次创建的是普通对话");
		await loadState();
		return;
	}
	showNotice("隐私对话已开始，本地不保存会话文件。工具操作和上传仍可能留存。");
	if (!(await openDestination(result.data, { fresh: true }))) return;
	await focusComposer();
}

let pasteSeq = 0;


// Pasted images waiting to be sent: { id, name, mimeType, key, url, previewUrl }.
const attachments = field("attachments");
// Dropped files waiting to be sent: Work has { path, progress }, Chat has { text, reading }.
// A Work file with no path yet is still uploading; a Chat chip reading is still extracting text.
const files = field("files");
const dragging = ref(false);
let imageSeq = 0;
let fileSeq = 0;

function clearComposer() {
	text.value = "";
	attachments.value = [];
	files.value = [];
	active.value.pastes.clear();
	// resize() reads the textarea's scrollHeight, so it has to run after Vue wrote the empty value;
	// measuring in this tick kept the old multi-line height and made the composer shrink later.
	nextTick(resize);
	scrollToBottom();
	inputEl.value?.focus();
}

/** POSTs one item; resolves with the bridge's answer and marks the turn as in flight on success. */
let settleCount = 0;
async function dispatch(item) {
	const owner = active.value;
	const settledAtSend = settleCount;
	const result = await postDetailed("prompt", {
		sessionId: state.value.sessionId,
		text: promptTextOf(item),
		images: item.images.map(({ name, mimeType, data, key, url }) => ({
			name,
			mimeType,
			...(typeof data === "string" && data ? { data } : { key, url }),
		})),
		explainCommands: !isAgent.value && appSettings.explainCommands === true,
		approvalMode: appSettings.approvalMode,
	});
	if (active.value !== owner) return result;
	if (result.ok && !streaming.value && settledAtSend === settleCount) {
		turnPending.value = true;
		owner.pendingSince = Date.now();
	}
	if (!result.ok) skipPendingSpeech = false;
	return result;
}

/**
 * One retry tick for a bridge that answered "busy": the settle event is the real trigger, this only
 * covers the case where that event was missed (reconnect) and the strip would otherwise sit still.
 */
let drainTimer = 0;
function scheduleDrain() {
	if (drainTimer) return;
	drainTimer = window.setTimeout(() => {
		drainTimer = 0;
		void drain();
	}, 800);
}

/** Attachments still being prepared (image resize) or uploaded: nothing can be sent yet. */
const preparing = computed(
	() =>
		active.value.preparing > 0 || attachments.value.some((image) => image.loading) ||
		files.value.some((file) => !file.path && typeof file.text !== "string"),
);

/** The composer as one queue item, or null when it is not sendable yet (the notice says why). */
function composedItem() {
	const value = expandPastes(text.value, active.value.pastes).trim();
	const images = attachments.value.map(({ name, mimeType, data, key, url, previewUrl }) => ({
		name,
		mimeType,
		...(typeof data === "string" && data ? { data } : { key, url }),
		...(previewUrl ? { previewUrl } : {}),
	}));
	const queuedFiles = files.value.map(({ name, path, size, text }) => ({ name, path, size, text }));
	if (files.value.some((file) => !file.path && typeof file.text !== "string")) {
		showNotice("still uploading, try again in a moment");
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

async function send() {
	if (compacting.value || movingBranch.value || switching.value || privateBusy.value || newBusy.value) return false;
	if (!online.value || !state.value.sessionId || connectionError.value) {
		showNotice("连接中断，草稿已保留，请恢复连接后再发送");
		return false;
	}
	// The inline editor owns the send while it is open: its own button (or Cancel) settles it.
	if (editing.value) {
		showNotice("send or cancel the prompt you are editing first");
		return false;
	}
	if (preparing.value) {
		showNotice("still preparing the attachments, try again in a moment");
		return false;
	}
	// The one slash command the page can honour itself: nife's /chat toggles chat mode.
	if (text.value.trim() === "/chat") {
		if (attachments.value.length > 0 || files.value.length > 0) {
			showNotice("send /chat on its own");
			return false;
		}
		if (voice.state !== "idle" || voiceClient.value) cancelVoice(true);
		clearComposer();
		await pickMode(isChat.value ? "work" : "chat");
		return true;
	}
	const item = composedItem();
	if (!item) return false;
	const blocked = queueProblem(queue.value, item);
	if (blocked) {
		showNotice(blocked);
		return false;
	}
	if (isAgent.value) {
		preparePlayback();
		if (agentCall.caption || agentCall.phase === "editing" || agentCall.phase === "stopping") {
			showNotice("正在接收语音，结束这句话后再发送文字");
			return false;
		}
		agentVoice.yieldMic();
	}
	// Sending while listening keeps whatever text is visible (interim included) and stops voice input first.
	if (voice.state !== "idle" || voiceClient.value) cancelVoice(true);
	// The directory choice ends with the first prompt: from here on the session owns its project.
	freshSession.value = false;
	clearComposer();
	await deliver(item);
	return true;
}

/** Send one composed item now, or park it in the queue when the session is not ready for it. */
function deliver(item) {
	// An explicit send while paused runs ahead of the paused queue.
	if (queuePaused.value && !streaming.value && !draining.value) {
		queue.value.unshift(item);
		queuePaused.value = false;
	} else queue.value.push(item);
	return drain();
}

async function drain() {
	const owner = active.value;
	if (editing.value || movingBranch.value || !online.value || connectionError.value || switching.value || !owner.queue.length || owner.queue[0].error ||
		owner.checking || draining.value || queuePaused.value || streaming.value || compacting.value) return;
	if (owner.pending) {
		// Give agent_start time to arrive before consulting the fallback status endpoint.
		if (Date.now() - owner.pendingSince < 800) return scheduleDrain();
		owner.checking = true;
		try {
			const response = await fetch(api("state?meta=1"));
			if (!response.ok) return scheduleDrain();
			const loaded = await response.json();
			if (active.value !== owner || loaded.sessionId !== state.value.sessionId) return;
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
	if (editing.value || movingBranch.value || active.value !== owner || switching.value || streaming.value || !online.value) return;
	const result = await sendHead(owner, dispatch);
	if (active.value !== owner) return;
	if (result && !result.ok && result.message !== "busy") showNotice(result.message || "发送失败");
	// A very fast turn can settle before the HTTP response releases the sending lock.
	if (owner.queue.length && !owner.queue[0].error && !streaming.value && !owner.paused) scheduleDrain();
}

function resumeQueue() {
	queuePaused.value = false;
	if (queue.value[0]?.error) {
		queue.value = queue.value.map((item, index) => (index === 0 ? { ...item, error: "" } : item));
	}
	void drain();
}

function removeQueued(index) {
	queue.value = queue.value.filter((_, position) => position !== index);
	// an empty queue has nothing to hold, so do not leave the next task paused
	if (queue.value.length === 0) queuePaused.value = false;
}

function clearQueue() {
	queue.value = [];
	queuePaused.value = false;
}

/** Pull a queued item back into the composer (it leaves the queue). */
function editQueued(index) {
	if (isAgent.value) agentKeyboard.value = true;
	const item = queue.value[index];
	if (!item) return;
	if (text.value || attachments.value.length || files.value.length || preparing.value) {
		showNotice("请先发送或清空当前草稿，再编辑队列中的任务");
		return;
	}
	if (item.id === active.value.sending) return;
	removeQueued(index);
	active.value.pastes.clear();
	text.value = item.text;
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
		inputEl.value?.focus();
		resize();
	});
}

/**
 * Editing an earlier prompt where it stands. The bubble itself turns into an editor (MessageEdit):
 * nothing is copied into the composer, nothing is destroyed, and the branch only moves when the
 * edited prompt is sent - cancelling just puts the bubble back.
 */
const editing = ref(null); // { entryId, busy }
// A send that has to move the branch first: the post follows, and a second click must not race it.
const movingBranch = ref(false);

function isEditing(row) {
	const target = editing.value;
	if (!target || row.kind !== "user") return false;
	return target.entryId ? row.message.entryId === target.entryId : !!target.promptKey && row.message.promptKey === target.promptKey;
}

function openEdit(item) {
	if (movingBranch.value || switching.value) return;
	if (editing.value) return showNotice("请先发送或取消正在编辑的消息");
	const { entryId, promptKey } = item.message;
	if (!entryId && !promptKey) return showNotice("消息尚未保存，请稍后重试");
	menu.value = null;
	stick.value = false;
	editing.value = { entryId, promptKey, busy: false, draft: null };
}

/** The card's state, kept here so scrolling it out of the rendered window does not undo the edit. */
function keepDraft(draft) {
	if (editing.value) editing.value.draft = draft;
}

function cancelEdit() {
	editing.value = null;
}

function dismissEdit() {
	if (!editing.value || movingBranch.value) return;
	cancelEdit();
	void drain();
}

/** The nearest prompt before an answer, which is the turn "retry" regenerates. */
function promptBefore(index) {
	for (let position = messages.value.length - 1; position >= 0; position -= 1) {
		if (loadedFrom.value + position >= index) continue;
		const message = messages.value[position];
		if (message.role === "user") return message;
	}
	return null;
}

/**
 * Retry an answer: move the branch back to the prompt that produced it and send that prompt again,
 * unchanged. One prompt, a fresh answer, exactly the branch `/tree` would give.
 */
async function retryAnswer(item) {
	if (editing.value || streaming.value || compacting.value || movingBranch.value) {
		showNotice("请先结束当前编辑或任务");
		return;
	}
	const prompt = promptBefore(item.index);
	if (!prompt?.entryId) {
		showNotice("could not find the prompt behind this answer");
		return;
	}
	movingBranch.value = true;
	try {
		const result = await postDetailed("retry", {
			entryId: prompt.entryId,
			explainCommands: !isAgent.value && appSettings.explainCommands === true,
			approvalMode: appSettings.approvalMode,
		});
		if (!result.ok) {
			showNotice(result.message || "could not retry this answer");
			return;
		}
		// A fast retry may already have settled by the time the snapshot arrives.
		await loadState();
	} finally {
		movingBranch.value = false;
	}
}

/** The prompt as one queue item, from what the inline editor still holds. */
function editedItem(draft) {
	queueSeq += 1;
	return { id: queueSeq, text: draft.text, images: draft.images, files: draft.files, error: "" };
}

/**
 * Send the edited prompt: move the branch back to its prompt first (that is what /tree does), then
 * deliver it like any other message, so it becomes a new branch of the same session file.
 */
async function submitEdit(draft) {
	const target = editing.value;
	if (!target || target.busy || movingBranch.value) return;
	if (!online.value || connectionError.value || switching.value) return showNotice("请在恢复连接后重新发送，编辑内容已保留");
	if (!target.entryId) return showNotice("正在保存原消息，请稍后发送");
	if (draining.value || compacting.value || turnPending.value) return showNotice("等待当前请求完成后即可重新发送");
	const owner = active.value;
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
		if (owner !== active.value || editing.value !== target) return;
		if (!moved.ok) {
			showNotice(moved.message || "could not move back to that prompt");
			return;
		}
		editing.value = null;
		// Reload the truncated branch before the prompt is posted: the message that follows must be the
		// only thing appended after it, and the branch the queue lands on has to be the new one.
		const loaded = await loadState();
		// The edited prompt starts the new branch ahead of any queued follow-ups.
		owner.queue.unshift(item);
		if (loaded && owner === active.value) {
			owner.paused = false;
		} else {
			item.error = "分支已切换，刷新会话失败。请检查会话后重试";
			owner.paused = true;
		}
	} finally {
		movingBranch.value = false;
		target.busy = false;
		if (owner === active.value && !editing.value) void drain();
	}
}

async function attachFiles(incoming, owner = active.value) {
	for (const file of incoming) {
		if (owner.attachments.length >= IMAGE_MAX_COUNT) {
			showNotice(`at most ${IMAGE_MAX_COUNT} images per message`);
			return;
		}
		imageSeq += 1;
		const id = imageSeq;
		// The chip and its picture appear before the resize starts; `loading` is what the spinner and
		// the send guard read until the resized bytes are uploaded and the prompt can carry the S3 URL.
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
			if (owner === active.value) showNotice(error instanceof Error ? error.message : "could not read the pasted image");
		}
	}
}

function removeImage(id) {
	const owner = active.value;
	owner.attachments = owner.attachments.filter((image) => image.id !== id);
}

/** Chat has no tools: read the file here and carry its text in the prompt instead of a path. */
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
				throw new Error(`file is too long for Chat (limit ${Math.round(INLINE_MAX_CHARS / 1000)}k characters)`);
			}
			const used = owner.files.reduce((total, entry) => total + (entry.text?.length ?? 0), 0);
			if (used + text.length > INLINE_TOTAL_CHARS) {
				throw new Error(`Chat can inline at most ${Math.round(INLINE_TOTAL_CHARS / 1000)}k characters per message`);
			}
			update({ reading: false, progress: 1, text });
		} catch (error) {
			owner.files = owner.files.filter((entry) => entry.id !== chip.id);
			if (owner === active.value) showNotice(error instanceof Error ? error.message : "could not read the file");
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
			// The server keeps its own generated file name and returns the display name separately.
			update({ progress: 1, path: uploaded.path, name: uploaded.name || chip.name });
		} catch (error) {
			owner.files = owner.files.filter((entry) => entry.id !== chip.id);
			if (owner === active.value) showNotice(error instanceof Error ? error.message : "upload failed");
		}
	}
}

function removeFile(id) {
	files.value = files.value.filter((entry) => entry.id !== id);
}

/** A picked file goes through the same path as a dropped one: images inline, other files upload. */
function onFilePick(event) {
	const picked = [...(event.target?.files ?? [])];
	if (event.target) event.target.value = "";
	if (picked.length > 0) void attachDropped(picked);
}

/** Files dropped anywhere in the page: images attach inline, everything else becomes a path. */
function onDrop(event) {
	if (isAgent.value && dragging.value) agentKeyboard.value = true;
	if (compacting.value || dialog.value || settingsOpen.value || searchOpen.value || switching.value) {
		// the textarea is disabled mid-compaction; dropping would desync the queue
		event.preventDefault();
		dragging.value = false;
		return;
	}
	if (editing.value) {
		// the prompt being edited has its own drop target; the composer is not the one on screen
		dragging.value = false;
		return;
	}
	const files = [...(event.dataTransfer?.files ?? [])];
	const types = [...(event.dataTransfer?.types ?? [])];
	if (files.length === 0) {
		// A drag that started in another page or app can carry a link and no bytes. Left alone the
		// browser would navigate to it, which looks like the page hanging on a drop that "worked".
		if (types.includes("Files") || (!types.includes("text/plain") && types.some((type) => type.startsWith("text/")))) {
			event.preventDefault();
			dragging.value = false;
			void attachLink(event.dataTransfer);
		}
		return;
	}
	event.preventDefault();
	dragging.value = false;
	void attachDropped(files);
}

/**
 * A drop with no bytes: our own pictures travel as `data:`/`blob:` links, so reusing one is a plain
 * fetch and goes through the normal attachment path. A link from somewhere else cannot be read by
 * the page (CORS), so it says so instead of silently doing nothing.
 */
async function attachLink(transfer) {
	const owner = active.value;
	const link = transfer?.getData("text/uri-list") || transfer?.getData("text/plain") || "";
	const own = imageLinkOf(link);
	const file = own ? await imageFromLink(own) : null;
	if (file) {
		if (owner === active.value) await attachFiles([file], owner);
		return;
	}
	showNotice("that drag carried a link, not a file — paste the image instead");
}

/** Split a drop into pictures and files; a type the browser forgot is read from the header. */
async function attachDropped(dropped) {
	const owner = active.value;
	const chat = isChat.value;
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
		if (owner === active.value) showNotice(error.message || "无法读取附件");
	} finally {
		owner.preparing--;
	}
}

function onDragOver(event) {
	if (editing.value) return; // the inline editor highlights itself
	if (!event.dataTransfer?.types.includes("Files")) return;
	event.preventDefault();
	event.dataTransfer.dropEffect = "copy";
	dragging.value = true;
}

function onDragLeave(event) {
	// Ignore the move between child elements; only clear when the pointer leaves the window.
	if (event.relatedTarget) return;
	dragging.value = false;
}

function insertAtCursor(snippet) {
	const node = inputEl.value;
	const start = node?.selectionStart ?? text.value.length;
	const end = node?.selectionEnd ?? start;
	text.value = text.value.slice(0, start) + snippet + text.value.slice(end);
	nextTick(() => {
		if (node) {
			const caret = start + snippet.length;
			node.setSelectionRange(caret, caret);
			node.focus();
		}
		resize();
	});
}

function onPaste(event) {
	if (compacting.value) return;
	const files = imageFiles([...(event.clipboardData?.items ?? [])])
		.map((item) => item.getAsFile())
		.filter(Boolean);
	if (files.length > 0) {
		// Stop the browser from inserting the image's file name or alt text as well.
		event.preventDefault();
		void attachFiles(files);
		return;
	}
	const clip = event.clipboardData?.getData("text/plain");
	if (!clip || !readClipboard(clip).large) return;
	event.preventDefault();
	pasteSeq += 1;
	const { text: body, marker } = pasteMarker(pasteSeq, clip);
	active.value.pastes.set(pasteSeq, body);
	insertAtCursor(marker);
}

async function abort() {
	if (isAgent.value) stopSpeechPlayback();
	// Pause before the request: abort() settles the turn almost immediately, and agent_settled would
	// drain the queue before we ever saw the response. Always pause, so a message typed right after
	// Stop waits instead of starting a new turn the moment the abort lands. No toast: the queue
	// strip already shows the paused state.
	queuePaused.value = true;
	await post("abort");
}

function toggleSidebar() {
	modeMenu.value = false;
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

/** Search is an overlay: it works from the expanded header and the compact pill alike. */
async function openSearch() {
	beforeSearch = document.activeElement;
	modeMenu.value = false;
	if (selecting.value) exitSelect();
	searchOpen.value = true;
	searchQuery.value = "";
	searchResults.value = [];
	searchError.value = "";
	await nextTick();
	searchInput.value?.focus();
}

function closeSearch() {
	if (!searchOpen.value) return;
	nextTick(() => beforeSearch?.focus());
	// Keep the query and results while the fade-out runs; the next open resets them.
	searchOpen.value = false;
	searchBusy.value = false;
	clearTimeout(searchTimer);
	searchAbort?.abort();
	searchAbort = undefined;
}

function toggleSearch() {
	if (searchOpen.value) closeSearch();
	else void openSearch();
}

/** Wait out the keystroke, then ask the bridge; stale responses are aborted, not rendered. */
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
		searchError.value = error instanceof Error ? error.message : "search failed";
	} finally {
		if (searchAbort === controller) {
			searchBusy.value = false;
			searchAbort = undefined;
		}
	}
}

/** Split a snippet into plain/highlighted runs without v-html. */
function highlightParts(text) {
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

/** Open the session behind a hit and park the transcript on the matching message. */
async function openSearchResult(group, match) {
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
	if (isAgent.value) {
		agentKeyboard.value = true;
		await nextTick();
	}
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

function onSearchKey(event) {
	if (event.isComposing || event.keyCode === 229 || searchBusy.value) return;
	if (!["Enter", "ArrowDown", "ArrowUp"].includes(event.key)) return;
	const options = searchBody.value?.querySelectorAll("button");
	if (!options?.length) return;
	event.preventDefault();
	if (event.key === "Enter") {
		options[searchIndex.value]?.click();
		return;
	}
	const step = event.key === "ArrowDown" ? 1 : -1;
	searchIndex.value = (searchIndex.value + options.length + step) % options.length;
	options[searchIndex.value].scrollIntoView({ block: "nearest" });
}

watch([searchResults, searchIndex], () => {
	const options = searchBody.value?.querySelectorAll("button");
	options?.forEach((option, i) => option.classList.toggle("selected", i === searchIndex.value));
	if (searchIndex.value === 0 && searchBody.value) searchBody.value.scrollTop = 0;
}, { flush: "post" });

function toggleMenu(name) {
	menu.value = menu.value === name ? null : name;
	modelQuery.value = "";
}

/** Switch between the coding agent and a plain conversation, then re-read the bridge's truth. */
async function pickMode(next) {
	modeMenu.value = false;
	next = normalizeMode(next);
	if (next === mode.value || switching.value || movingBranch.value || privateBusy.value || newBusy.value) return;
	const ticket = ++navigation;
	const result = await postDetailed("mode", { mode: next });
	if (ticket !== navigation) return;
	if (!result.ok) {
		showNotice(result.message || "could not switch mode");
		return;
	}
	if (await openDestination(result.data)) await focusComposer();
}

/**
 * Global keyboard shortcuts (listed on the 快捷键 settings page): Shift+Tab cycles the thinking
 * level, Ctrl/Cmd+L cycles the models this session can use, Ctrl/Cmd+M toggles Work and Chat,
 * and Ctrl/Cmd+Alt+N starts a new conversation (Ctrl/Cmd+N is only a best-effort fallback because
 * browsers reserve it). They stand down while the page is busy elsewhere - a
 * dialog returns earlier, the settings card, the image viewer and the search palette own their keys -
 * and IME composition owns every key. The switch on the settings page turns all four off together.
 */
function shortcutsIdle() {
	return appSettings.shortcutsEnabled && !settingsOpen.value && !viewerImage.value && !searchOpen.value;
}

function cycleThinkingLevel() {
	const levels = thinkingLevels.value;
	if (levels.length < 2) return showNotice("当前模型没有可切换的思考强度");
	void onThinkingChange((thinkingValue.value + 1) % levels.length);
}

function cycleModel() {
	const models = state.value.models ?? [];
	if (models.length < 2) return showNotice("没有可切换的模型");
	const current = models.findIndex(isCurrentModel);
	void pickModel(models[(current + 1) % models.length]);
}

function toggleWorkChat() {
	if (isAgent.value && agentCall.active) return;
	void pickMode(isChat.value ? "work" : "chat");
}

async function pickModel(model) {
	menu.value = null;
	if (await post("model", { provider: model.provider, id: model.id })) await refreshMeta();
}

/**
 * The model manager. A row is one composed model (not only the credentialed ones: a row with no
 * key yet must stay visible so it can be finished or removed). The forms edit the raw models.json
 * entry behind a row - every field the file accepts is reachable, the rarely used blocks as JSON -
 * and saving re-composes the catalog, so a write that would break the file is rolled back.
 */
const THINKING_LEVELS = ["off", "minimal", "low", "medium", "high", "xhigh", "max"];
// the APIs the composer builds chat clients for; models.json takes any name, hence a datalist
const COMMON_APIS = ["openai-completions", "openai-responses", "anthropic-messages", "google-generative-ai"];
const COST_RATES = ["input", "output", "cacheRead", "cacheWrite"];

/** Rows after the provider rail and the filter box. */
const visibleModels = computed(() => {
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

/** The rail: every provider with the number of rows it owns, busiest first. */
const modelProviderRows = computed(() => {
	const counts = new Map();
	for (const row of modelManager.value?.models ?? []) counts.set(row.provider, (counts.get(row.provider) ?? 0) + 1);
	return (modelManager.value?.providers ?? [])
		.map((provider) => ({ ...provider, rows: counts.get(provider.id) ?? 0 }))
		.sort((left, right) => left.id.localeCompare(right.id));
});

/**
 * The list is grouped by provider: one borderless header per provider carries its endpoint and the
 * way into the provider form, so a long catalog visibly splits into blocks instead of one grey list.
 */
const modelGroups = computed(() => {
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

/** A new row on a provider nife does not have yet must carry its endpoint. */
const modelFormNeedsEndpoint = computed(() => {
	const form = modelForm.value;
	if (!form || form.mode !== "create") return false;
	return !(modelManager.value?.providers ?? []).some((provider) => provider.id === form.provider && provider.defined);
});

/** Base URL and API can be typed whenever the row lands in a models entry - a new provider's own
 *  entry, or an existing provider. modelOverrides has no endpoint field, so it is shown read-only. */
const modelFormEndpoint = computed(() => {
	const form = modelForm.value;
	if (!form) return false;
	if (form.mode === "create") return true;
	return form.mode === "edit" && Boolean(form.canEditEndpoint);
});

const modelFormBlockCount = computed(() => {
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

/** Pretty JSON for a textarea; empty text means "not configured". */
function jsonText(value) {
	return value === undefined || value === null ? "" : JSON.stringify(value, null, 2);
}

function parseJsonObject(text, label) {
	const trimmed = (text ?? "").trim();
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

/** A number from a form field; empty means "leave the key out". */
function readNumber(raw) {
	const text = typeof raw === "string" ? raw.trim() : raw;
	if (text === "" || text === undefined || text === null) return undefined;
	const value = Number(text);
	return Number.isFinite(value) ? value : undefined;
}

function headersToRows(headers) {
	return Object.entries(headers ?? {}).map(([key, value]) => ({ key, value: String(value) }));
}

function rowsToHeaders(rows) {
	const headers = {};
	for (const row of rows ?? []) {
		const key = String(row.key ?? "").trim();
		if (!key) continue;
		headers[key] = String(row.value ?? "");
	}
	return headers;
}

/** The form starts empty and is filled from the raw entry, so nothing the file holds is lost. */
function emptyModelForm(mode) {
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
		// provider-only fields
		apiKey: "",
		hasKey: false,
		clearKey: false,
		oauth: "",
		authHeader: false,
	};
}

function startCreateModel() {
	const providers = modelManager.value?.providers ?? [];
	modelDelete.value = null;
	modelFormError.value = "";
	const form = emptyModelForm("create");
	form.provider = (providers.find((provider) => provider.defined) ?? providers[0])?.id ?? "";
	if (modelProviderFilter.value) form.provider = modelProviderFilter.value;
	setModelForm(form);
}

function startEditModel(row) {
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

/** The provider form: everything the entry holds except its models and its key's value. */
function startEditProvider(provider) {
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

/** A provider that does not exist yet. The id becomes editable; saving writes the entry. */
function startCreateProvider() {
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

function cancelModelForm() {
	if (modelManagerBusy.value) return;
	if (modelFormDirty.value && !window.confirm("Discard unsaved changes?")) return;
	modelForm.value = null;
	modelFormOriginal.value = "";
	modelFormError.value = "";
}

/** Token counts and rates from the form, or the error text that stops the save. */
function readCost(form) {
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

/** thinkingLevelMap, input limits and the prompt cache: short numeric objects, empty = not set. */
function readModelBlocks(form) {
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

async function saveModelForm() {
	const form = modelForm.value;
	if (!form || modelManagerBusy.value) return;
	modelFormError.value = "";
	if (form.mode === "provider") return saveProviderForm(form);
	if (form.mode === "create") {
		if (!String(form.provider ?? "").trim()) {
			modelFormError.value = "Provider is required";
			return;
		}
		if (!String(form.id ?? "").trim()) {
			modelFormError.value = "Model id is required";
			return;
		}
	}
	const contextWindow = readNumber(form.contextWindow);
	if (contextWindow === undefined || contextWindow < 1) {
		modelFormError.value = "Context window must be a number, at least 1";
		return;
	}
	const maxTokens = readNumber(form.maxTokens);
	if (maxTokens === undefined || maxTokens < 1) {
		modelFormError.value = "Max output tokens must be a number, at least 1";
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
		modelFormError.value = result.message || "could not save the model";
		return;
	}
	modelForm.value = null;
	modelFormOriginal.value = "";
	await loadModelManager();
	await loadState();
	showNotice(form.mode === "create" ? "Model added" : "Model saved");
}

async function saveProviderForm(form) {
	if (!String(form.provider ?? "").trim()) {
		modelFormError.value = "Provider id is required";
		return;
	}
	if (!form.defined) {
		if (!String(form.baseUrl ?? "").trim()) {
			modelFormError.value = "Base URL is required for a new provider";
			return;
		}
		if (!String(form.api ?? "").trim()) {
			modelFormError.value = "API is required for a new provider";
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
		modelFormError.value = result.message || "could not save the provider";
		return;
	}
	modelForm.value = null;
	modelFormOriginal.value = "";
	await loadModelManager();
	await loadState();
	showNotice("Provider saved");
}

function askDeleteModel(row) {
	modelForm.value = null;
	modelManagerError.value = "";
	modelDelete.value = { provider: row.provider, id: row.id, name: row.name ?? row.id };
}

async function confirmDeleteModel() {
	const row = modelDelete.value;
	if (!row || modelManagerBusy.value) return;
	modelManagerBusy.value = true;
	const result = await postDetailed("models/delete", { provider: row.provider, id: row.id });
	modelManagerBusy.value = false;
	modelDelete.value = null;
	if (!result.ok) {
		modelManagerError.value = result.message || "could not delete the model";
		return;
	}
	await loadModelManager();
	await loadState();
	showNotice("Model deleted");
}

async function openModelManager() {
	menu.value = null;
	modelManagerError.value = "";
	modelFilter.value = "";
	modelProviderFilter.value = "";
	settingsOpen.value = true;
	settingsTab.value = "models";
	void loadModelhubConfig();
	const response = await fetch(api("models"));
	if (!response.ok) {
		showNotice((await response.text()).slice(0, 200) || "could not load models");
		return;
	}
	try {
		modelManager.value = await response.json();
	} catch {
		showNotice("bad models response");
	}
}

async function loadModelManager() {
	const response = await fetch(api("models"));
	if (!response.ok) {
		modelManagerError.value = (await response.text()).slice(0, 200) || "could not reload models";
		return;
	}
	try {
		modelManager.value = await response.json();
	} catch {
		modelManagerError.value = "bad models response";
	}
}

function closeModelManager() {
	closeSettings();
}

function applyModelhubConfig(data) {
	modelhubConfig.url = typeof data?.url === "string" ? data.url : "";
	modelhubConfig.username = typeof data?.username === "string" ? data.username : "";
	modelhubConfig.password = "";
	modelhubConfig.hasPassword = Boolean(data?.hasPassword);
	modelhubConfig.lastSync = data?.lastSync && typeof data.lastSync === "object" && !Array.isArray(data.lastSync) ? data.lastSync : {};
	modelhubConfig.effectiveUrl = typeof data?.effectiveUrl === "string" ? data.effectiveUrl : "";
	modelhubConfig.fromEnv = Boolean(data?.fromEnv);
}
async function loadModelhubConfig() {
	try {
		const response = await fetch(api("modelhub"));
		if (!response.ok) throw new Error((await response.text()).slice(0, 200) || "could not load modelhub settings");
		applyModelhubConfig(await response.json());
		modelhubLoaded.value = true;
	} catch (error) {
		modelhubError.value = error instanceof Error ? error.message : "could not load modelhub settings";
	}
}
async function saveModelhubSettings({ silent = false } = {}) {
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

function applyS3Config(data) {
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
	// the composer only takes the S3 upload path when URLs are actually handed to models
	state.value.s3Upload = Boolean(up?.active && s3Config.modelUrls);
}
async function loadS3Config() {
	s3Error.value = "";
	try {
		const response = await fetch(api("s3/config"));
		if (!response.ok) throw new Error((await response.text()).slice(0, 200) || "could not load S3 settings");
		applyS3Config(await response.json());
	} catch (error) {
		s3Error.value = error instanceof Error ? error.message : "could not load S3 settings";
	}
}
async function saveS3Settings() {
	if (s3Busy.value) return false;
	s3Busy.value = true;
	s3Error.value = "";
	const body = {
		accessKey: s3Config.accessKey.trim(),
		ttlDays: Number(s3Config.ttlDays),
		maxMb: Number(s3Config.maxMb),
		modelUrls: s3Config.modelUrls === true,
	};
	// a blank secret keeps the stored one
	if (s3Config.secretKey.trim()) body.secretKey = s3Config.secretKey.trim();
	// the upstream block: endpoint/bucket/keys; a blank secret keeps the stored one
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
// One sync per settings page: save whatever is in the credential form (a blank
// password keeps the stored one) and pull only this page's document(s). Other pages
// use the credentials already saved from the 模型 tab; re-typing them is only needed
// after a 401.
async function syncModelhub() {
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
		modelhubPasswordInput.value?.focus();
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
				modelhubPasswordInput.value?.focus();
			} else {
				// Unconfigured or unreachable: show the fields so they can be fixed.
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

async function onThinkingChange(index) {
	const level = thinkingLevels.value[index];
	if (!level) return;
	if (level === state.value.thinkingLevel) {
		thinkingDraft.value = null;
		return;
	}
	thinkingDraft.value = index;
	if (await post("thinking", { level })) await refreshMeta();
	if (thinkingDraft.value === index) thinkingDraft.value = null;
}

/** Turn the proxy off for this session (NO_PROXY=*) or back on, then re-read the truth from nife. */
async function toggleProxy() {
	const bypass = !proxy.value.bypassed;
	const result = await postDetailed("proxy", { bypass });
	if (!result.ok) {
		showNotice(result.message || "proxy switch failed");
		return;
	}
	await loadState();
	showNotice(bypass ? "proxy off · connecting directly" : "proxy on");
}

async function switchTo(path) {
	await attachSession(path);
}

async function doUpdate() {
	if (updateBusy.value) return;
	updateBusy.value = true;
	try {
		const response = await fetch(api("update"), { method: "POST" });
		const text = await response.text();
		if (!response.ok) {
			showNotice(text.slice(0, 200) || "update failed");
			return;
		}
		showNotice("updated — restart nife and hard-refresh the page");
		await loadState();
	} catch (error) {
		showNotice(error.message || "update failed");
	} finally {
		updateBusy.value = false;
	}
}

async function toggleCodemode() {
	if (codemodeBusy.value) return;
	codemodeBusy.value = true;
	const current = state.value.tools?.codemode ?? false;
	try {
		const response = await fetch(api("codemode"), { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ enabled: !current }) });
		if (!response.ok) {
			const text = await response.text();
			showNotice(text.slice(0, 200) || "codemode switch failed");
			return;
		}
		await loadState();
		showNotice(!current ? "codemode on" : "codemode off");
	} catch (error) {
		showNotice(error.message || "codemode switch failed");
	} finally {
		codemodeBusy.value = false;
	}
}

/**
 * New Work / New Chat: start the empty session right away in the last project used, then let the
 * composer's directory chip move it elsewhere until the first prompt arrives.
 */
async function newSession() {
	sidebarOpen.value = false;
	sessionMenu.value = null;
	closeSearch();
	exitSelect();
	workspaceMenu.value = false;
	newError.value = "";
	await loadProjects();
	const cwd = localStorage.getItem("nife-webui.new-cwd") || projectRoot.value || "~/.nife/project";
	await startNewSession(cwd);
}

/**
 * Create and switch to an empty session in `cwd`. From the picker a failure stays inline (the menu
 * is still open); from the sidebar there is no picker to write into, so it becomes a notice.
 */
async function startNewSession(path, { inline = false, host = "" } = {}) {
	if (newBusy.value || switching.value || movingBranch.value || privateBusy.value) return;
	if (inline && preparing.value) return showNotice("请等待附件准备完成后再切换目录");
	const cwd = String(path || "").trim();
	if (!cwd) {
		if (inline) newError.value = "Enter a working directory";
		return;
	}
	navigation++;
	newBusy.value = true;
	newError.value = "";
	// On a device the path is checked there and comes back as `ssh://<alias>/<path>`; locally it is
	// still a directory to create. Inside a private conversation the new one is private too (an
	// incognito window stays incognito); Agent and device conversations are always recorded, so the
	// flag is not even sent for them.
	const wantedPrivate = isPrivateSession.value && !isAgent.value && !host;
	const body = host ? { host, path: cwd, mode: mode.value } : { cwd, mode: mode.value };
	if (wantedPrivate) body.private = true;
	const result = await postDetailed("new", body);
	newBusy.value = false;
	if (!result.ok) {
		const message = result.message || "could not start a new session";
		if (inline) {
			newError.value = message;
		} else {
			showNotice(message);
		}
		return;
	}
	if (result.data?.private) showNotice("隐私对话已开始，本地不保存会话文件。工具操作和上传仍可能留存。");
	else if (wantedPrivate) showNotice("这个 nife 进程还没加载隐私模式：重启 nife（或 /reload）后重试，这次创建的是普通对话");
	if (!(await openDestination(result.data, { fresh: true, moveDraft: inline && !host && !state.value.remote && Boolean(wantedPrivate) === Boolean(result.data?.private) }))) return;
	const resolved = typeof result.data?.cwd === "string" ? result.data.cwd : cwd;
	// the remembered "last picked directory" is a local path; a remote one would be pasted back into
	// a picker that starts on this machine
	if (!host) {
		localStorage.setItem("nife-webui.new-cwd", resolved);
		newCwd.value = resolved;
	}
	await focusComposer();
}

/** Open the project picker above the composer, starting at the directory this session runs in. */
function toggleWorkspacePicker() {
	workspaceMenu.value = !workspaceMenu.value;
	if (!workspaceMenu.value) return;
	newError.value = "";
	newCwd.value = "";
	// the recents list grows while the session runs, so re-read it instead of trusting the first load
	void loadProjects();
	void loadHosts({ force: true });
	// A device conversation opens on its own device and directory. Preselecting 本机 here made
	// picking a folder on that device look like it did nothing: the browser walked this machine.
	const remote = state.value.remote;
	hostAlias.value = remote?.alias ?? "";
	hostTab.value = remote ? "ssh" : "local";
	deviceForm.value = null;
	deviceStatus.value = "";
	browseDir.value = "";
	browseDirs.value = [];
	void loadBrowse(remote?.path || state.value.cwd || browseHome.value || "~");
	nextTick(() => {
		newInput.value?.focus();
		newInput.value?.select();
	});
}

/** Closing with the keyboard has to hand the caret back to the prompt, not to the page. */
function closeWorkspacePicker() {
	if (!workspaceMenu.value) return;
	workspaceMenu.value = false;
	inputEl.value?.focus();
}

/** Picking the directory the session already runs in is a no-op, not another empty session. */
async function pickWorkspace(path) {
	const cwd = String(path || "").trim();
	if (!cwd) return;
	if (!hostAlias.value && cwd === state.value.cwd) {
		closeWorkspacePicker();
		return;
	}
	await startNewSession(cwd, { inline: true, host: hostAlias.value });
}

async function answer(value) {
	const request = dialog.value;
	if (!request || answering.value) return;
	answering.value = true;
	const result = await postDetailed("dialog", { id: request.id, value });
	answering.value = false;
	if (result.ok || result.status === 404) dialogs.value = dialogs.value.filter(entry => entry.id !== request.id);
	else if (dialog.value?.id === request.id) dialogError.value = "回复未送达，请重试";
	nextTick(() => dialogCard.value?.querySelector("input,textarea,button")?.focus());
}

/**
 * Size chip: an upload shows its progress - or just "Uploading…" when the browser reports no total,
 * which is what made a slow drop look stuck at 0% - a sent file its bytes, a restored one neither.
 */
const fileSize = (file) => {
	if (file.reading) return "Reading…";
	if (typeof file.text === "string") return formatBytes(file.size ?? file.text.length);
	if (!file.path) return file.progress > 0 ? `${Math.round(file.progress * 100)}%` : "Uploading…";
	return Number.isFinite(file.size) ? formatBytes(file.size) : "attached";
};

function resize() {
	const node = inputEl.value;
	if (!node) return;
	node.style.height = "auto";
	node.style.height = `${Math.min(node.scrollHeight, 220)}px`;
}

/** Delegated: markdown code blocks carry their own copy button. */
async function onTranscriptClick(event) {
	const button = event.target?.closest?.(".code-copy");
	if (!button) return;
	const code = button.parentElement?.querySelector("code");
	if (!code) return;
	try {
		await navigator.clipboard.writeText(code.textContent ?? "");
		button.textContent = "Copied";
		setTimeout(() => {
			button.textContent = "Copy";
		}, 1200);
	} catch {
		// clipboard blocked; leave the label alone
	}
}

const listeners = new AbortController();
onMounted(async () => {
	const query = window.matchMedia("(max-width: 820px)");
	systemThemeQuery = window.matchMedia("(prefers-color-scheme: light)");
	systemThemeQuery.addEventListener("change", applyAppSettings);
	narrow.value = query.matches;
	query.addEventListener("change", (event) => {
		narrow.value = event.matches;
		// leaving the overlay layout must not leave a hidden "open" sidebar behind
		if (!event.matches) sidebarOpen.value = false;
	}, { signal: listeners.signal });
	window.addEventListener("click", () => {
		menu.value = null;
		tunnelMenu.value = false;
		groupMenu.value = null;
		sessionMenu.value = null;
		modeMenu.value = false;
		workspaceMenu.value = false;
	}, { signal: listeners.signal });
	window.addEventListener("dragover", onDragOver);
	window.addEventListener("dragleave", onDragLeave);
	window.addEventListener("drop", onDrop);
	window.addEventListener("pointerup", onPointerRelease);
	window.addEventListener("pointercancel", onPointerRelease);
	// the rail window depends on layout, so it can only be measured once the app is on screen
	await nextTick();
	updateRailOverflow();
	revealActiveTask();
	window.addEventListener("resize", () => {
		hideRailTip();
		updateRailOverflow();
	}, { signal: listeners.signal });
	window.addEventListener("keydown", (event) => {
		// keyboard scrolling is a gesture too, otherwise PageUp/ArrowUp would be read as a clamp
		if (event.isComposing || event.keyCode === 229) return;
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
			if (event.key === "Tab" && event.shiftKey && !event.ctrlKey && !event.metaKey && !event.altKey) {
				event.preventDefault();
				cycleThinkingLevel();
				return;
			}
			if ((event.ctrlKey || event.metaKey) && !event.altKey && !event.shiftKey && event.key.toLowerCase() === "l") {
				event.preventDefault();
				cycleModel();
				return;
			}
			// Ctrl+N is reserved by browsers such as Chrome and Firefox. Prefer Ctrl+Alt+N, while
			// retaining Ctrl+N as a best-effort fallback for embedded browsers that permit it.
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
		if (isAgent.value && !settingsOpen.value && !dialog.value && !viewerImage.value && !searchOpen.value &&
			!modeMenu.value && !workspaceMenu.value && !menu.value && !deleteQueue.value.length && !renaming.value && !selecting.value && !editing.value) {
			if (sidebarOpen.value) sidebarOpen.value = false;
			else if (agentCall.phase === "editing") return;
			else if (agentKeyboard.value) toggleAgentKeyboard();
			else if (agentCall.active) agentVoice.hangup();
			else return;
			event.preventDefault();
			return;
		}
		if (voice.state !== "idle" || voiceClient.value) {
			event.preventDefault();
			cancelVoice();
			return;
		}
		if (viewerImage.value) {
			closeViewer();
			return;
		}
		menu.value = null;
		tunnelMenu.value = false;
		groupMenu.value = null;
		sessionMenu.value = null;
		if (modeMenu.value) {
			modeMenu.value = false;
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
	}, { signal: listeners.signal });
	connect();
	// Streaming markdown, collapsing tool rows, loading images and a growing textarea all change the
	// transcript height after a scroll; watch the boxes instead of scrolling per token.
	resizeObserver = new ResizeObserver(() => follow());
	if (transcript.value) resizeObserver.observe(transcript.value);
	if (transcriptBody.value) resizeObserver.observe(transcriptBody.value);
});

onBeforeUnmount(() => {
	source?.close();
	source = undefined;
	stateRequest++;
	searchAbort?.abort();
	clearTimeout(searchTimer);
	clearTimeout(noticeTimer);
	cancelAnimationFrame(frame);
	cancelAnimationFrame(followFrame);
	listeners.abort();
	systemThemeQuery?.removeEventListener("change", applyAppSettings);
	cancelAnimationFrame(sweepFrame);
	if (drainTimer) clearTimeout(drainTimer);
	agentVoice.hangup();
	void playbackContext?.close();
	const activeVoice = voiceClient.value;
	if (activeVoice) {
		if (activeVoice.id) cancelVoiceBeacon(activeVoice.id);
		void activeVoice.cancel();
	}
	stopVoiceTimer();
	resizeObserver?.disconnect();
	window.removeEventListener("dragover", onDragOver);
	window.removeEventListener("dragleave", onDragLeave);
	window.removeEventListener("drop", onDrop);
	window.removeEventListener("pointerup", onPointerRelease);
	window.removeEventListener("pointercancel", onPointerRelease);
});
</script>

<template>
	<div class="app" :class="{ collapsed, chat: isChat, agent: isAgent }" :inert="settingsOpen || searchOpen || !!dialog">
		<nav class="sidebar" :class="{ open: sidebarOpen }" :inert="narrow && !sidebarOpen">
			<div v-if="selecting" class="sidebar-head select-head">
				<span class="select-title">已选择 {{ selectedCount }} 个对话</span>
				<button type="button" class="iconbtn" title="退出多选" @click="exitSelect">
					<svg viewBox="0 0 16 16" aria-hidden="true"><path d="M4 4l8 8M12 4l-8 8" /></svg>
				</button>
			</div>
			<div v-else class="sidebar-head">
				<div class="brand-group">
					<span class="brand">Nife</span>
					<button
						type="button"
						class="mode-trigger"
						:class="{ open: modeMenu }"
						:aria-expanded="modeMenu"
						aria-haspopup="menu"
						:aria-label="`Switch workspace, current Nife ${modeLabel}`"
						@click.stop="modeMenu = !modeMenu"
					>
						<span>{{ modeLabel }}</span>
						<svg viewBox="0 0 16 16" aria-hidden="true"><path d="M4.5 6.5L8 10l3.5-3.5" /></svg>
					</button>
					<Transition name="mode-pop">
						<div v-if="modeMenu" class="mode-menu" role="menu" @click.stop>
							<button
								type="button"
								class="mode-option"
								:class="{ active: !isChat && !isAgent }"
								role="menuitemradio"
								:aria-checked="!isChat && !isAgent"
								@click="pickMode('work')"
							>
								<span class="mode-copy">
									<strong>Nife Work</strong>
									<small>构建、调试与发布</small>
								</span>
								<svg v-if="!isChat && !isAgent" class="mode-check" viewBox="0 0 16 16" aria-hidden="true">
									<path d="M3.5 8.5l3 3 6-7" />
								</svg>
							</button>
							<button
								type="button"
								class="mode-option"
								:class="{ active: isChat }"
								role="menuitemradio"
								:aria-checked="isChat"
								@click="pickMode('chat')"
							>
								<span class="mode-copy">
									<strong>Nife Chat</strong>
									<small>专注思考与交流</small>
								</span>
								<svg v-if="isChat" class="mode-check" viewBox="0 0 16 16" aria-hidden="true">
									<path d="M3.5 8.5l3 3 6-7" />
								</svg>
							</button>
							<button
								type="button"
								class="mode-option"
								:class="{ active: isAgent }"
								role="menuitemradio"
								:aria-checked="isAgent"
								@click="pickMode('agent')"
							>
								<span class="mode-copy">
									<strong>Nife Agent</strong>
									<small>自然对话，明确要求时使用工具</small>
								</span>
								<svg v-if="isAgent" class="mode-check" viewBox="0 0 16 16" aria-hidden="true">
									<path d="M3.5 8.5l3 3 6-7" />
								</svg>
							</button>
						</div>
					</Transition>
				</div>
				<div class="head-actions">
					<button
						type="button"
						class="iconbtn"
						:class="{ active: searchOpen }"
						:title="searchOpen ? 'Close search' : 'Search conversations (Ctrl / ⌘ K)'"
						@click.stop="toggleSearch"
					>
						<svg viewBox="0 0 16 16" aria-hidden="true">
							<circle cx="7" cy="7" r="4.2" />
							<path d="M10.2 10.2L14 14" />
						</svg>
					</button>
					<button type="button" class="iconbtn" title="Collapse sidebar" @click.stop="toggleSidebar">
						<svg viewBox="0 0 16 16" aria-hidden="true">
							<rect x="2.5" y="3" width="11" height="10" rx="2" />
							<path d="M6.5 3.5v9" />
						</svg>
					</button>
				</div>
			</div>

			<button v-if="!selecting" type="button" class="new-chat" @click="newSession">
				<svg viewBox="0 0 16 16" aria-hidden="true"><path d="M8 3v10M3 8h10" /></svg>
				{{ isChat ? "New Chat" : isAgent ? "新对话" : "New Work" }}
			</button>

			<template v-if="!selecting && hasRunningWork">
				<div class="section-label">{{ runningRows.some(row => row.private) ? "运行中与隐私对话" : "Running" }}</div>
				<div class="running-list" @mouseover="hoverScrollStart" @mouseout="hoverScrollEnd">
					<div
						v-for="session in runningRows"
						:key="session.path"
						class="session"
						:class="{ current: session.path === currentFile || (session.private && session.sid === sessionSid()) }"
					>
						<button
							type="button"
							class="session-main"
							:title="session.private ? '隐私对话，不保存本地会话文件' : undefined"
							@click="session.private ? switchBySid(session) : switchTo(session.path)"
						>
							<span
								class="session-state"
								:class="session.running ? 'running' : session.done ? 'done' : 'idle'"
								:title="session.running ? '正在后台运行' : session.done ? '后台运行已完成' : '隐私对话'"
								:aria-label="session.running ? 'running' : session.done ? 'done' : 'idle'"
							></span>
							<span class="session-clip">
								<span class="session-scroll">
									<span class="session-copy">
										<span class="session-name">{{ sessionTitle(session) }}</span>
									</span>
									<svg
										v-if="session.private"
										class="session-private"
										viewBox="0 0 16 16"
										aria-hidden="true"
									>
										<path d="M1.5 8s2.5-4 6.5-4 6.5 4 6.5 4-2.5 4-6.5 4-6.5-4-6.5-4z" />
										<circle cx="8" cy="8" r="1.8" />
										<path d="M2.5 13.5l11-11" />
									</svg>
									<svg
										v-if="session.device"
										class="session-ssh"
										viewBox="0 0 16 16"
										aria-hidden="true"
										:title="session.device"
									>
										<path d="M4.5 4.5L1.5 8l3 3.5M11.5 4.5L14.5 8l-3 3.5M9.2 3.2l-2.4 9.6" />
									</svg>
									<span
										v-if="session.cwd && (session.device || (projectTag(session) && projectName(session.cwd) !== sessionTitle(session)))"
										class="session-dir"
										:title="session.cwd"
									>
										{{ projectName(session.cwd) }}
									</span>
								</span>
							</span>
						</button>
					</div>
				</div>
			</template>

			<div v-if="!selecting" class="section-label">{{ isChat ? "Chats" : isAgent ? "Agent" : "Recents" }}</div>
			<div
				class="session-list"
				:class="{ picking: selecting }"
				@mouseover="hoverScrollStart"
				@mouseout="hoverScrollEnd"
			>
				<p v-if="groups.length === 0" class="muted pad">{{ isChat ? "No chats yet." : isAgent ? "还没有对话记录" : "No sessions yet." }}</p>
				<div v-for="group in sessionGroups" :key="group.key" class="session-group">
					<div
						class="session-group-head"
						:class="{ current: group.current, disabled: selecting, pinned: group.pinned }"
						:title="group.pinned ? '置顶的对话' : group.device ? `${group.device}:${group.cwd}` : group.cwd || 'Unknown project'"
					>
						<button
							type="button"
							class="session-group-toggle"
							:aria-expanded="group.pinned ? true : !groupCollapsed(group.key)"
							@click="group.pinned ? undefined : toggleProjectGroup(group)"
						>
							<svg v-if="!group.pinned" class="session-group-chevron" :class="{ collapsed: groupCollapsed(group.key) }" viewBox="0 0 16 16" aria-hidden="true">
								<path d="M4.5 6.5L8 10l3.5-3.5" />
							</svg>
							<svg v-else class="session-group-pin" viewBox="0 0 16 16" aria-hidden="true">
								<path d="M9.6 2.4l4 4-1.7.5-2.3 2.3.5 2.2-1 1L4.4 7.7l1-1 2.2.5L9.9 4.9z" />
								<path d="M6.3 9.7L3 13" />
							</svg>
							<span v-if="group.current" class="session-group-current" title="Current project"></span>
							<svg v-if="group.device" class="session-group-device" viewBox="0 0 16 16" aria-hidden="true">
								<path d="M4.5 4.5L1.5 8l3 3.5M11.5 4.5L14.5 8l-3 3.5M9.2 3.2l-2.4 9.6" />
							</svg>
							<span class="session-clip">
								<span class="session-scroll">
									<span class="session-group-name">{{ group.name }}</span>
								</span>
							</span>
							<span class="session-group-count">{{ group.count }}</span>
						</button>
						<button
							v-if="!selecting && !group.pinned"
							type="button"
							class="session-group-more"
							:class="{ open: groupMenu?.group.key === group.key }"
							title="项目操作"
							aria-label="项目操作"
							@click.stop="toggleGroupMenu($event, group)"
						>
							<svg viewBox="0 0 16 16" aria-hidden="true">
								<circle cx="3.5" cy="8" r="1.2" />
								<circle cx="8" cy="8" r="1.2" />
								<circle cx="12.5" cy="8" r="1.2" />
							</svg>
						</button>
					</div>
					<div class="session-group-body" :class="{ collapsed: groupCollapsed(group.key) && !group.pinned }">
						<div class="session-group-inner">
							<p v-if="group.loading && !group.loaded" class="session-group-hint">Loading…</p>
							<p v-else-if="group.loaded && group.sessions.length === 0" class="session-group-hint">No sessions</p>
				<div
					v-for="session in group.sessions"
					:key="session.path"
					:class="[
						'session',
						session.path === currentFile ? 'current' : '',
						selectedPaths.includes(session.path) ? 'selected' : '',
					]"
				>
					<button v-if="selecting" type="button" class="session-pick" @click="toggleSelected(session)">
						<span class="pick-box" :class="{ checked: selectedPaths.includes(session.path) }">
							<svg v-if="selectedPaths.includes(session.path)" viewBox="0 0 16 16" aria-hidden="true">
								<path d="M3.5 8.5l3 3 6-7" />
							</svg>
						</span>
						<span class="session-copy">
							<span class="session-name">{{ sessionTitle(session) }}</span>
						</span>
					</button>
					<input
						v-else-if="renaming === session.path"
						ref="renameEl"
						v-model="renameText"
						class="session-rename"
						aria-label="Session name"
						@click.stop
						@keydown.enter.prevent="commitRename(session)"
						@keydown.esc.prevent="cancelRename"
						@blur="commitRename(session)"
					/>
					<template v-else>
						<button type="button" class="session-main" @click="switchTo(session.path)">
							<span
								v-if="session.running"
								class="session-state running"
								title="正在后台运行"
								aria-label="running"
							></span>
							<span
								v-else-if="session.done"
								class="session-state done"
								title="已完成，点开查看"
								aria-label="finished"
							></span>
							<span class="session-clip">
								<span class="session-scroll">
									<span class="session-copy">
										<span class="session-name">{{ sessionTitle(session) }}</span>
									</span>
									<svg
										v-if="group.pinned && session.device"
										class="session-ssh"
										viewBox="0 0 16 16"
										aria-hidden="true"
										:title="session.device"
									>
										<path d="M4.5 4.5L1.5 8l3 3.5M11.5 4.5L14.5 8l-3 3.5M9.2 3.2l-2.4 9.6" />
									</svg>
									<span v-if="session.device || group.pinned" class="session-dir" :title="session.cwd">
										{{ projectName(session.cwd) }}
									</span>
									<span v-if="isPinned(session.path)" class="session-pin" title="Pinned">
										<svg viewBox="0 0 16 16" aria-hidden="true">
											<path d="M9.6 2.4l4 4-1.7.5-2.3 2.3.5 2.2-1 1L4.4 7.7l1-1 2.2.5L9.9 4.9z" />
											<path d="M6.3 9.7L3 13" />
										</svg>
									</span>
									<span class="session-when">{{ when(session.modified) }}</span>
								</span>
							</span>
						</button>
						<button
							type="button"
							class="session-more"
							:class="{ open: sessionMenu?.session.path === session.path }"
							title="Session actions"
							aria-label="Session actions"
							@click.stop="toggleSessionMenu($event, session)"
						>
							<svg viewBox="0 0 16 16" aria-hidden="true">
								<circle cx="3.5" cy="8" r="1.2" />
								<circle cx="8" cy="8" r="1.2" />
								<circle cx="12.5" cy="8" r="1.2" />
							</svg>
						</button>
					</template>
				</div>
						</div>
					</div>
				</div>
			</div>

			<div v-if="selecting" class="select-bar">
				<button type="button" class="select-action" :disabled="!selectedCount" @click="pinSelected">
					<svg viewBox="0 0 16 16" aria-hidden="true">
						<path d="M9.6 2.4l4 4-1.7.5-2.3 2.3.5 2.2-1 1L4.4 7.7l1-1 2.2.5L9.9 4.9z" />
						<path d="M6.3 9.7L3 13" />
					</svg>
					<span>{{ allSelectedPinned ? "取消置顶" : "置顶" }}</span>
				</button>
				<span class="select-sep"></span>
				<button type="button" class="select-action danger" :disabled="!selectedCount" @click="askDeleteSelected">
					<svg viewBox="0 0 16 16" aria-hidden="true">
						<path d="M3 4.5h10M6.5 4.5V2.5h3v2M4.8 4.5l.6 9h5.2l.6-9" />
					</svg>
					<span>删除</span>
				</button>
			</div>

			<div v-else class="sidebar-foot">
				<span class="muted ellipsis foot-path">{{ cwdLabel(state.cwd, state.remote) }}</span>
				<button type="button" class="iconbtn foot-settings" title="设置" aria-label="设置" @click.stop="openSettings('general')">
					<svg viewBox="0 0 16 16" aria-hidden="true">
						<path d="M2.5 4h11M2.5 8h11M2.5 12h11" />
						<circle cx="5.5" cy="4" r="1.3" />
						<circle cx="10.5" cy="8" r="1.3" />
						<circle cx="7" cy="12" r="1.3" />
					</svg>
				</button>
				<!-- No nifetun extension, no tunnel control: the bridge reports whether it is usable -->
				<button
					v-if="state.tunnelAvailable"
					type="button"
					class="tunnel-chip"
					:class="{ pending: tunnelPending, open: pageTunnel }"
					:title="tunnelTitle"
					@click.stop="tunnelMenu = !tunnelMenu"
				>
					<span v-if="tunnelPending" class="tunnel-wait"></span>
					<svg v-else-if="pageTunnel && !localHost" viewBox="0 0 16 16" aria-hidden="true">
						<path d="M4 4l8 8M12 4l-8 8" />
					</svg>
					<svg v-else viewBox="0 0 16 16" aria-hidden="true">
						<path d="M6.5 9.5a2.5 2.5 0 0 0 3.6 0l2-2a2.5 2.5 0 0 0-3.5-3.5l-1 1M9.5 6.5a2.5 2.5 0 0 0-3.6 0l-2 2a2.5 2.5 0 0 0 3.5 3.5l1-1" />
					</svg>
					tunnel
				</button>

				<!-- The tunnel menu, the same shape as the model selector: this page first, then the ports
				     the session serves, then a slot for a port nobody detected. The page's own port is
				     never listed: it is what this menu belongs to. -->
				<div v-if="tunnelMenu && state.tunnelAvailable" class="menu tunnel-menu" @click.stop>
					<button type="button" class="menu-item tunnel-page" :disabled="tunnelPending" @click="toggleTunnel">
						<svg viewBox="0 0 16 16" aria-hidden="true">
							<path d="M6.5 9.5a2.5 2.5 0 0 0 3.6 0l2-2a2.5 2.5 0 0 0-3.5-3.5l-1 1M9.5 6.5a2.5 2.5 0 0 0-3.6 0l-2 2a2.5 2.5 0 0 0 3.5 3.5l1-1" />
						</svg>
						<span class="ellipsis">Nife Web</span>
						<span class="tunnel-action" :class="{ waiting: tunnelPending }">{{ pageAction }}</span>
					</button>

					<div class="menu-label">Server</div>
					<div class="menu-list">
						<div v-for="row in serverRows" :key="`server-${row.port}`" class="menu-item tunnel-row">
							<span class="ellipsis" :title="row.cmd ? `${row.cmd} on 127.0.0.1:${row.port}` : `127.0.0.1:${row.port}`">
								<span class="muted">{{ row.port }}</span>
								<template v-if="row.cmd"> · {{ row.cmd }}</template>
							</span>
							<template v-if="row.url">
								<a class="tunnel-row-open" :href="row.url" target="_blank" rel="noreferrer">open</a>
								<button
									type="button"
									class="tunnel-row-x"
									:title="`Stop publishing ${row.port}`"
									@click="unpublishService(row)"
								>
									×
								</button>
							</template>
							<button
								v-else
								type="button"
								class="tunnel-row-plus"
								:disabled="Boolean(serviceBusy)"
								:title="`Publish ${row.port} through nifetun`"
								@click="publishService(row)"
							>
								<span v-if="serviceBusy === row.port" class="tunnel-wait"></span>
								<template v-else>+</template>
							</button>
						</div>
						<p v-if="!serverRows.length" class="muted pad">Nothing listening</p>
					</div>

					<div class="menu-footer">
						<div class="menu-label">Custom Port</div>
						<div v-for="row in customRows" :key="`custom-${row.port}`" class="menu-item tunnel-row">
							<span class="ellipsis muted">{{ row.port }}</span>
							<a class="tunnel-row-open" :href="row.url" target="_blank" rel="noreferrer">open</a>
							<button type="button" class="tunnel-row-x" :title="`Stop publishing ${row.port}`" @click="unpublishService(row)">
								×
							</button>
						</div>
						<input
							v-model="manualValue"
							class="menu-search tunnel-add"
							inputmode="numeric"
							placeholder="port"
							aria-label="Port to publish"
							:disabled="manualBusy"
							@keydown.enter.prevent="publishManual"
							@keydown.esc.prevent="tunnelMenu = false"
						/>
					</div>
				</div>
			</div>
		</nav>

		<!-- Project actions: fixed, so the sidebar scroll box cannot clip the menu. -->
		<Teleport to="body">
			<div
				v-if="groupMenu"
				class="session-menu group-menu"
				:style="{ top: `${groupMenu.top}px`, left: `${groupMenu.left}px` }"
				@click.stop
			>
				<button type="button" class="session-menu-item" @click="newSessionInGroup(groupMenu.group)">
					<svg viewBox="0 0 16 16" aria-hidden="true"><path d="M8 3v10M3 8h10" /></svg>
					<span>新建会话</span>
				</button>
				<div class="session-menu-sep"></div>
				<button type="button" class="session-menu-item danger" @click="askDeleteProject(groupMenu.group)">
					<svg viewBox="0 0 16 16" aria-hidden="true">
						<path d="M3 4.5h10M6.5 4.5V2.5h3v2M4.8 4.5l.6 9h5.2l.6-9" />
					</svg>
					<span>删除项目</span>
				</button>
			</div>
		</Teleport>

		<!-- Session actions: fixed, so the list's scroll box cannot clip the menu. -->
		<Teleport to="body">
			<div
				v-if="sessionMenu"
				class="session-menu"
				:style="{ top: `${sessionMenu.top}px`, left: `${sessionMenu.left}px` }"
				@click.stop
			>
				<button type="button" class="session-menu-item" @click="startRename(sessionMenu.session)">
					<svg viewBox="0 0 16 16" aria-hidden="true">
						<path d="M3 13l.6-3L11 2.6a1.5 1.5 0 0 1 2.1 0l.3.3a1.5 1.5 0 0 1 0 2.1L6 12.4 3 13zM9.8 4.2l2 2" />
					</svg>
					<span>重命名</span>
				</button>
				<button type="button" class="session-menu-item" @click="togglePin(sessionMenu.session)">
					<svg viewBox="0 0 16 16" aria-hidden="true">
						<path d="M9.6 2.4l4 4-1.7.5-2.3 2.3.5 2.2-1 1L4.4 7.7l1-1 2.2.5L9.9 4.9z" />
						<path d="M6.3 9.7L3 13" />
					</svg>
					<span>{{ isPinned(sessionMenu.session.path) ? "取消置顶" : "置顶" }}</span>
				</button>
				<button type="button" class="session-menu-item" @click="enterSelect(sessionMenu.session)">
					<svg viewBox="0 0 16 16" aria-hidden="true">
						<path d="M6 4h7M6 8h7M6 12h7" />
						<rect x="2.5" y="3" width="2" height="2" rx="0.6" />
						<rect x="2.5" y="7" width="2" height="2" rx="0.6" />
						<rect x="2.5" y="11" width="2" height="2" rx="0.6" />
					</svg>
					<span>多选</span>
				</button>
				<div class="session-menu-sep"></div>
				<button type="button" class="session-menu-item danger" @click="askDeleteSession(sessionMenu.session)">
					<svg viewBox="0 0 16 16" aria-hidden="true">
						<path d="M3 4.5h10M6.5 4.5V2.5h3v2M4.8 4.5l.6 9h5.2l.6-9" />
					</svg>
					<span>删除</span>
				</button>
			</div>
		</Teleport>

		<!-- Full-text search: centred palette, animated in and out. -->
		<Teleport to="body">
			<Transition name="search-pop">
				<div v-if="searchOpen" :inert="!!dialog" class="search-modal" @click.self="closeSearch">
					<div class="search-panel" @keydown.tab="trapSettingsFocus" role="dialog" aria-modal="true" aria-label="搜索当前工作区的所有项目">
						<div class="search-input-row">
							<svg viewBox="0 0 16 16" aria-hidden="true">
								<circle cx="7" cy="7" r="4.2" />
								<path d="M10.2 10.2L14 14" />
							</svg>
							<input
								ref="searchInput"
								v-model="searchQuery"
								type="text"
								placeholder="搜索当前工作区的所有项目"
								aria-label="搜索当前工作区的所有项目"
								@keydown.esc.prevent.stop="closeSearch"
								@keydown="onSearchKey"
							/>
							<button type="button" class="search-close" title="Close search" @click="closeSearch">
								<svg viewBox="0 0 16 16" aria-hidden="true"><path d="M4 4l8 8M12 4l-8 8" /></svg>
							</button>
						</div>

						<div ref="searchBody" class="search-body" aria-live="polite">
							<p v-if="!searchQuery.trim()" class="search-hint">搜索当前工作区的标题和消息<br />↑ ↓ 选择结果 · Enter 打开 · Esc 关闭</p>
							<p v-else-if="searchBusy && searchResults.length === 0" class="search-hint">正在搜索…</p>
							<p v-else-if="searchError" class="search-hint error">{{ searchError }}</p>
							<p v-else-if="searchResults.length === 0" class="search-hint">没有找到匹配的内容</p>
							<template v-else>
								<div v-for="group in searchResults" :key="group.path" class="search-group">
									<button type="button" class="search-session" @click="openSearchResult(group, group.matches[0])">
										<span class="search-session-title">{{ sessionTitle(group) }}</span>
										<span v-if="projectTag(group)" class="search-session-project" :title="group.cwd">{{ projectTag(group) }}</span>
										<span class="search-session-date">{{ when(group.modified) }}</span>
									</button>
									<button
										v-for="match in group.matches"
										:key="`${group.path}:${match.entryId}`"
										type="button"
										class="search-match"
										@click="openSearchResult(group, match)"
									>
										<span
											v-for="(part, index) in highlightParts(match.text)"
											:key="index"
											:class="{ hit: part.hit }"
										>{{ part.text }}</span>
									</button>
								</div>
							</template>
						</div>
					</div>
				</div>
			</Transition>
		</Teleport>

		<!-- Narrow screens: the sidebar is an overlay, so tapping anywhere else closes it. -->
		<div v-if="narrow && sidebarOpen" class="sidebar-backdrop" @click="sidebarOpen = false"></div>

		<section class="main">
			<header class="topbar">
				<div v-if="narrow || collapsed" class="top-actions-pill">
					<button type="button" class="iconbtn" title="Open sidebar" @click.stop="toggleSidebar">
						<svg viewBox="0 0 16 16" aria-hidden="true">
							<rect x="2.5" y="3" width="11" height="10" rx="2" />
							<path d="M6.5 3.5v9" />
						</svg>
					</button>
					<button type="button" class="iconbtn" title="Search conversations (Ctrl / ⌘ K)" @click.stop="openSearch">
						<svg viewBox="0 0 16 16" aria-hidden="true">
							<circle cx="7" cy="7" r="4.2" />
							<path d="M10.2 10.2L14 14" />
						</svg>
					</button>
					<button type="button" class="iconbtn" :title="`New ${modeLabel}`" @click.stop="newSession">
						<svg viewBox="0 0 16 16" aria-hidden="true">
							<path d="M13.2 7.8a5.2 5.2 0 0 1-7.6 4.5L3 13l.7-2.6A5.2 5.2 0 1 1 13.2 7.8z" />
							<path d="M8 5.8v4M6 7.8h4" />
						</svg>
					</button>
				</div>
				<div class="titles">
					<strong class="ellipsis">{{ title }}</strong>
				</div>
				<div class="topbar-right">
					<template v-if="isAgent">
						<button type="button" class="iconbtn" :title="agentKeyboard ? '返回语音界面' : '对话记录'"
							:aria-label="agentKeyboard ? '返回语音界面' : '对话记录'" :aria-pressed="agentKeyboard" @click="toggleAgentKeyboard(false)">
							<svg v-if="agentKeyboard" viewBox="0 0 16 16"><path d="M2 7v2m3-5v8m3-10v12m3-10v8m3-5v2"/></svg>
							<svg v-else viewBox="0 0 16 16"><rect x="2.5" y="3" width="11" height="10" rx="2"/><path d="M5.5 6.5h5m-5 3h3"/></svg>
						</button>
						<button v-if="(agentCall.active || agentKeyboard) && agentConfig?.tts" type="button" class="iconbtn" :title="appSettings.ttsEnabled ? '关闭朗读' : '开启朗读'" :aria-label="appSettings.ttsEnabled ? '关闭朗读' : '开启朗读'" @click="toggleTtsEnabled">
							<svg viewBox="0 0 24 24"><path d="M3 9h4l5-4v14l-5-4H3z"/><path v-if="appSettings.ttsEnabled" d="M16 8.5a5 5 0 0 1 0 7m3-10a9 9 0 0 1 0 13"/><path v-else d="m16 10 5 5m0-5-5 5"/></svg>
						</button>
					</template>
					<span v-for="child in subagents" :key="child.id" class="agent-chip" title="Subagent running">
						<span class="agent-dot"></span>
						{{ child.agent || "agent" }}<template v-if="child.count > 1"> ×{{ child.count }}</template>
					</span>
					<button
						v-if="materialItems.length > 0"
						type="button"
						class="iconbtn top-material"
						:class="{ active: materialOpen }"
						:title="`素材 · ${materialItems.length} 项`"
						:aria-label="`素材，${materialItems.length} 项`"
						:aria-expanded="materialOpen"
						@click.stop="materialOpen = !materialOpen"
					>
						<svg viewBox="0 0 16 16" aria-hidden="true">
							<rect x="2.2" y="3.2" width="11.6" height="9.6" rx="1.8" />
							<circle cx="5.4" cy="6.2" r="1.1" />
							<path d="M2.6 11.6l3.1-3.2 2.2 2.1 2.5-3 3 4.1" />
						</svg>
						<span class="material-badge">{{ materialItems.length > 99 ? "99+" : materialItems.length }}</span>
					</button>
					<button
						v-if="!isAgent"
						type="button"
						class="iconbtn private-toggle"
						:class="{ active: privateMode }"
						:aria-pressed="privateMode"
						:aria-label="privateMode ? '关闭隐私对话' : '开启隐私对话'"
						:disabled="privateBusy"
						:title="privateMode ? '隐私对话 · 点击关闭并丢弃本地会话' : '开启隐私对话 · 本地不保存会话文件，工具操作和上传仍可能留存'"
						@click="togglePrivateMode"
					>
						<svg viewBox="0 0 16 16" aria-hidden="true">
							<path d="M1.5 8s2.5-4 6.5-4 6.5 4 6.5 4-2.5 4-6.5 4-6.5-4-6.5-4z" />
							<circle cx="8" cy="8" r="1.8" />
							<path d="M2.5 13.5l11-11" />
						</svg>
						<span v-if="privateMode" class="private-toggle-label">隐私对话</span>
					</button>
					<button type="button" class="iconbtn top-settings" :title="isAgent ? '语音设置' : '设置'" :aria-label="isAgent ? '语音设置' : '设置'" @click.stop="openSettings(isAgent ? 'voice' : 'general')">
						<svg viewBox="0 0 16 16" aria-hidden="true">
							<path d="M2.5 4h11M2.5 8h11M2.5 12h11" />
							<circle cx="5.5" cy="4" r="1.3" />
							<circle cx="10.5" cy="8" r="1.3" />
							<circle cx="7" cy="12" r="1.3" />
						</svg>
					</button>
					<span class="dot" :class="{ busy: streaming, offline: !online }"></span>
				</div>
			</header>

			<main
				v-show="!isAgent || agentKeyboard"
				ref="transcript"
				class="transcript"
				@scroll.passive="onTranscriptScroll"
				@wheel.passive="onTranscriptWheel"
				@touchstart.passive="onTranscriptTouch"
				@pointerdown.passive="onTranscriptPointerDown"
				@click="onTranscriptClick"
			>
				<div ref="transcriptBody" class="transcript-body">
					<div v-if="isAgent && !messages.length && !live && !agentCall.active" class="empty">
						<h1>今天想聊点什么？</h1>
						<p class="muted">在这里打字，或点输入框里的声波图标开始通话。</p>
					</div>
					<div v-if="!isAgent && messages.length === 0 && !live" class="empty">
						<h1>{{ isChat ? "What's on your mind?" : "What should we build?" }}</h1>
						<p class="muted">
							{{
								isPrivateSession
									? "隐私对话不会写入会话历史。关闭后无法恢复。"
									: isChat ? "A quieter space for questions, ideas, and thinking out loud."
									: state.sid === "host" ? "This page drives the session running in your terminal. Anything you send here shows up in the CLI too."
									: "Start a task in this project. You can switch conversations while it runs."
							}}
						</p>
						<div class="empty-actions">
							<button
								v-for="suggestion in emptySuggestions"
								:key="suggestion.label"
								type="button"
								class="empty-action"
								@click="useSuggestion(suggestion.text)"
							>
								{{ suggestion.label }}
							</button>
						</div>
					</div>

					<div
						v-if="padPx > 0 || runStart > 0"
						class="window-pad"
						:style="{ height: `${padPx}px` }"
						aria-hidden="true"
					></div>

					<template v-for="(row, index) in visibleRows" :key="rowKey(row)">
						<details
							v-if="row.kind === 'process'"
							class="process"
							:class="{ failed: row.counts.failed, working: rowWorking(row) }"
							:open="openRows.has(rowKey(row))"
							:data-row="runStart + index"
							@toggle="onRowToggle(row, $event)"
							@click="onRowClick(row, $event)"
						>
							<summary>
								<span class="chev"></span>
								<svg
									v-if="rowWorking(row)"
									class="think-icon spinning"
									viewBox="0 0 16 16"
									aria-hidden="true"
								>
									<path d="M8 1.5v2M8 12.5v2M1.5 8h2M12.5 8h2M3.4 3.4l1.4 1.4M11.2 11.2l1.4 1.4M12.6 3.4l-1.4 1.4M4.8 11.2l-1.4 1.4" />
								</svg>
								<span class="tool-verb">{{ rowWorking(row) ? "Working" : "Worked" }}</span>
								<span v-if="rowWorking(row) && elapsedLabel" class="work-elapsed">{{ elapsedLabel }}</span>
								<span class="tool-arg ellipsis">{{
									rowKey(row) === liveRowKey
										? stepLabel({ tools: row.counts.tools, thoughts: row.counts.thoughts + 1 })
										: stepLabel(row.counts)
								}}</span>
							</summary>
							<div class="process-body">
								<!-- The row opened before its content arrived: say so instead of showing the
								     empty markers the first page carried and letting it look broken. -->
								<div v-if="stepsLoading.has(rowKey(row))" class="steps-loading">
									<svg class="think-icon spinning" viewBox="0 0 16 16" aria-hidden="true">
										<path
											d="M8 1.5v2M8 12.5v2M1.5 8h2M12.5 8h2M3.4 3.4l1.4 1.4M11.2 11.2l1.4 1.4M12.6 3.4l-1.4 1.4M4.8 11.2l-1.4 1.4"
										/>
									</svg>
									<span>loading {{ row.counts.tools + row.counts.thoughts }} steps…</span>
								</div>
								<button
									v-else-if="stepsFailed.has(rowKey(row))"
									type="button"
									class="steps-loading failed"
									@click="ensureSteps(row)"
								>
									could not load the steps · retry
								</button>
								<template v-else>
									<MessageItem v-for="(step, i) in row.steps" :key="i" :item="step" flat />
									<LiveThinking
										v-if="rowKey(row) === liveRowKey"
										:live="live"
										:open="openRows.has(rowKey(row))"
									/>
								</template>
							</div>
						</details>
						<!-- A picture the row produced belongs to the answer, not to the fold: it shows
						     here, below the row, while the row stays collapsed. -->
						<div v-if="row.kind === 'process' && promotedMedia(row).length > 0" class="promoted-images">
							<template v-for="(media, i) in promotedMedia(row)" :key="i">
								<audio v-if="media.type === 'audio'" :src="dataUrl(media)" controls preload="metadata"></audio>
								<button v-else type="button" class="promoted-image" :aria-label="`Show image ${i + 1}`" @click="openViewer(media)">
									<img :src="dataUrl(media)" alt="" />
								</button>
							</template>
						</div>
						<MessageEdit
							v-if="isEditing(row)"
							:item="row"
							:data-row="runStart + index"
							:busy="editing.busy"
							:interrupt="streaming"
							:waiting="!editing.entryId || draining || compacting || turnPending"
							:send-key="appSettings.sendKey"
							:draft="editing.draft"
							:chat="isChat"
							:s3-upload="state.s3Upload"
							@cancel="dismissEdit"
							@submit="submitEdit"
							@draft="keepDraft"
							@notice="showNotice"
						/>
						<MessageItem
							v-if="row.kind !== 'process' && !isEditing(row)"
							:item="row"
							:data-row="runStart + index"
							:retryable="row.index === lastAnswerIndex"
							@edit="openEdit"
							@retry="retryAnswer"
						/>
					</template>

					<!-- Only when there is something to draw: an empty live block still carries its margins,
					     and mounting it for the tick before the first delta arrives made the page blink. -->
					<LiveMessage
						v-if="live && (liveHasText || (!liveHosted && live.thinking))"
						:live="live"
						:hosted="liveHosted"
						:elapsed="elapsedLabel"
					/>

					<!-- The send landed but the run has nothing to show yet: hold the "Working" line for it. -->
					<div v-if="waitingForModel" class="msg waiting" aria-live="polite">
						<!-- the width of the real row's chevron: the line must not jump when it replaces this -->
						<span class="waiting-spacer" aria-hidden="true"></span>
						<svg class="think-icon spinning" viewBox="0 0 16 16" aria-hidden="true">
							<path
								d="M8 1.5v2M8 12.5v2M1.5 8h2M12.5 8h2M3.4 3.4l1.4 1.4M11.2 11.2l1.4 1.4M12.6 3.4l-1.4 1.4M4.8 11.2l-1.4 1.4"
							/>
						</svg>
						<span class="tool-verb">Working</span>
						<span v-if="elapsedLabel" class="work-elapsed">{{ elapsedLabel }}</span>
					</div>

					<div v-if="tailPad > 0" class="window-pad" :style="{ height: `${tailPad}px` }" aria-hidden="true"></div>
				</div>

				<nav v-if="tasks.length > 1" class="rail" aria-label="Tasks">
					<button
						v-if="railOverflow"
						type="button"
						class="rail-nav"
						title="Earlier tasks"
						@click="scrollRail(-1)"
					>
						<svg viewBox="0 0 16 16" aria-hidden="true"><path d="M4 10l4-4 4 4" /></svg>
					</button>
					<div
						ref="railList"
						class="rail-list"
						tabindex="0"
						aria-label="Task list, scrollable"
						@scroll.passive="hideRailTip"
						@keydown.esc="railList?.blur()"
					>
						<button
							v-for="task in railMarks"
							:key="task.index"
							type="button"
							class="rail-dot"
							:class="{ active: task.index === activeTaskIndex }"
							:aria-label="task.label"
							@mouseenter="showRailTip($event, task)"
							@mouseleave="hideRailTip"
							@focus="showRailTip($event, task)"
							@blur="hideRailTip"
							@click="jumpToTask(task)"
						></button>
					</div>
					<button
						v-if="railOverflow"
						type="button"
						class="rail-nav"
						title="Later tasks"
						@click="scrollRail(1)"
					>
						<svg viewBox="0 0 16 16" aria-hidden="true"><path d="M4 6l4 4 4-4" /></svg>
					</button>
				</nav>
				<div v-if="railTip" class="rail-tip" :style="{ top: `${railTip.top}px` }">{{ railTip.text }}</div>
				<button
					v-if="!stick"
					type="button"
					class="jump-latest"
					title="Scroll to the newest message"
					@click="scrollToBottom"
				>
					<svg viewBox="0 0 16 16" aria-hidden="true"><path d="M8 3.5v9M4 8.5l4 4 4-4" /></svg>
					Latest
				</button>
			</main>

			<AgentStage
				v-if="isAgent"
				:project="state.remote ? 'ssh:' + state.remote.alias : projectName(state.cwd)"
				:call="agentCall" :config="agentConfig" :steps="agentSteps" :subtitle="agentSubtitle"
				:playing="ttsState.playing" :speaking="!!spokenCaption" :playback-level="playbackLevel"
				:reading="appSettings.ttsEnabled" :reduce-motion="appSettings.reduceMotion"
				:working="streaming || draining || turnPending" :compacting="compacting" :approval="!!dialog"
				:online="online" :keyboard="agentKeyboard" :barge="appSettings.voiceBargeIn"
				:send-delay="appSettings.voiceSendDelay" :draft="!!text || !!attachments.length || !!files.length"
				@finish="agentVoice.finish"
				@start="startAgentCall" @hangup="agentVoice.hangup" @mute="agentVoice.toggleMute"
				@interrupt="agentVoice.interrupt" @skip="stopSpeechPlayback" @stop="abort"
				@keyboard="toggleAgentKeyboard()" @history="agentKeyboard = true"
				@revise="agentVoice.revise" @retry="agentVoice.retry" @update-caption="agentCall.caption = $event"
				@voice-settings="openSettings('voice')" @reading="toggleTtsEnabled"
			/>

			<form class="composer" @submit.prevent="send">
				<div v-if="connectionError || (!online && state.sessionId)" class="connection-warning" role="status">
					<span>{{ connectionError || "连接中断，正在重连。草稿保留在本页。" }}</span>
					<button type="button" @click="connect">重新连接</button>
				</div>
				<p v-if="notice" role="status" class="composer-notice" :style="noticeStyle">{{ notice }}</p>

				<!-- Opened while every background slot is busy: the transcript is all here, only a new
				     turn has to wait for one to finish. -->
				<p v-if="coldHint" class="composer-cold">{{ coldHint }}</p>

				<!-- queue strip: narrower than the composer box and flush against its top edge -->
				<!-- no items, no strip: a paused empty queue would be a popup with nothing in it -->
				<div v-if="queue.length > 0" class="queue" :class="{ paused: queuePaused }">
					<div class="queue-head">
						<span class="queue-title">
							{{ queuePaused ? "Paused" : "Queue" }} · {{ queue.length }}
						</span>
						<button
							v-if="queuePaused || queue[0]?.error"
							type="button"
							class="queue-action resume"
							@click="resumeQueue"
						>
							{{ queuePaused ? "Resume" : "Retry" }}
						</button>
						<button type="button" class="queue-action" @click="clearQueue" :disabled="draining">Clear</button>
					</div>
					<div v-if="queue.length > 0" class="queue-list">
						<div v-for="(item, index) in queue" :key="item.id" class="queue-item">
							<span class="queue-index">{{ index + 1 }}</span>
							<button
								type="button"
								class="queue-text ellipsis"
								:disabled="item.id === active.sending"
								:title="`Edit: ${previewOf(item.text) || metaOf(item) || 'queued item'}`"
								@click="editQueued(index)"
							>
								{{ previewOf(item.text) || metaOf(item) || "empty" }}
							</button>
							<span v-if="item.error" class="queue-error" :title="item.error">failed</span>
							<span v-else-if="draining && index === 0 && !queuePaused" class="queue-state">sending…</span>
							<span v-else-if="metaOf(item)" class="queue-meta">{{ metaOf(item) }}</span>
							<button
								type="button"
								class="queue-remove"
								:disabled="item.id === active.sending"
								title="Remove from queue"
								@click="removeQueued(index)"
							>
								×
							</button>
						</div>
					</div>
				</div>
				<div v-show="showComposer" ref="composerBox" class="composer-box" :class="{ dragging }">
					<svg
						class="box-progress"
						:class="{ compacting }"
						aria-hidden="true"
						:title="compacting ? 'compacting context' : contextPercent !== null ? `context ${Math.round(contextPercent)}%` : undefined"
					>
						<rect class="progress-track" x="0" y="0" width="100%" height="100%" rx="19" pathLength="100" />
						<rect
							class="progress-value"
							x="0"
							y="0"
							width="100%"
							height="100%"
							rx="19"
							pathLength="100"
							:stroke-dasharray="`${progressPercent} 100`"
						/>
					</svg>
					<!-- New session: where it runs is part of the prompt, not a separate dialog. The chip is
					     only there while the session is empty; the first message settles the directory. -->
					<div v-if="freshSession" class="workspace-row">
						<button
							type="button"
							class="workspace-chip"
							:class="{ open: workspaceMenu }"
							:aria-expanded="workspaceMenu"
							aria-haspopup="dialog"
							:disabled="newBusy"
							title="选择这个对话所在的项目目录"
							@click.stop="toggleWorkspacePicker"
						>
							<svg viewBox="0 0 16 16" aria-hidden="true">
								<path d="M2.2 4.9a1.5 1.5 0 0 1 1.5-1.5h2.2l1.3 1.6h4.9a1.5 1.5 0 0 1 1.5 1.5v4.6a1.5 1.5 0 0 1-1.5 1.5H3.7a1.5 1.5 0 0 1-1.5-1.5z" />
							</svg>
							<span class="workspace-chip-name">
								{{ state.remote ? `ssh:${state.remote.alias}` : projectName(state.cwd) }}
							</span>
							<span class="workspace-chip-path ellipsis">
								{{ state.remote ? state.remote.path : state.cwd }}
							</span>
							<svg class="workspace-chip-caret" viewBox="0 0 16 16" aria-hidden="true">
								<path d="M4.5 6.5L8 10l3.5-3.5" />
							</svg>
						</button>

						<div v-if="workspaceMenu" class="menu workspace-menu" role="dialog" aria-label="选择项目目录" @click.stop>
							<!-- Where the conversation runs comes first: a path means nothing until it is
							     clear whose filesystem it is on. -->
							<!-- Where it runs is the first question, asked before any path: this machine, or a
							     device this extension keeps in its own list. -->
							<div class="workspace-tabs">
								<button
									type="button"
									class="workspace-tab"
									:class="{ on: hostTab === 'local' }"
									@click="switchTab('local')"
								>
									<svg viewBox="0 0 16 16" aria-hidden="true">
										<path d="M2.5 3.5h11v7h-11z" />
										<path d="M5.5 13h5M8 10.5V13" />
									</svg>
									本机
								</button>
								<button
									type="button"
									class="workspace-tab"
									:class="{ on: hostTab === 'ssh' }"
									@click="switchTab('ssh')"
								>
									<svg viewBox="0 0 16 16" aria-hidden="true">
										<path d="M4.5 4.5L1.5 8l3 3.5M11.5 4.5L14.5 8l-3 3.5M9.2 3.2l-2.4 9.6" />
									</svg>
									SSH 设备
								</button>
							</div>

							<!-- device list: pick one, edit one, or add one -->
							<div v-if="hostTab === 'ssh' && !deviceForm && !hostAlias" class="workspace-devices">
								<div v-for="host in hostRows" :key="host.alias" class="workspace-device">
									<button type="button" class="workspace-device-main" @click="pickHost(host.alias)">
										<span class="workspace-device-copy">
											<span class="workspace-device-name">{{ host.alias }}</span>
											<span class="workspace-device-target ellipsis">
												{{ host.user ? `${host.user}@` : "" }}{{ host.host }}{{ host.port ? `:${host.port}` : "" }}
											</span>
										</span>
										<span
											v-if="host.status || host.profile"
											class="workspace-device-state"
											:class="{ online: host.status && !host.status.error, bad: host.status?.error }"
											:title="deviceStateTitle(host)"
										>
											{{ deviceState(host) }}
										</span>
										<svg class="workspace-option-chev" viewBox="0 0 16 16" aria-hidden="true">
											<path d="M6.5 4.5L10 8l-3.5 3.5" />
										</svg>
									</button>
									<button
										type="button"
										class="workspace-device-edit"
										title="编辑这台设备"
										@click="startDeviceForm(host)"
									>
										<svg viewBox="0 0 16 16" aria-hidden="true">
											<path d="M11.2 2.8l2 2L6 12H4v-2z" />
										</svg>
									</button>
								</div>
								<p v-if="!hostRows.length" class="workspace-empty">
									还没有 SSH 设备。加一台，之后就在这里选它。
								</p>
								<button type="button" class="workspace-device-add" @click="startDeviceForm()">
									<svg viewBox="0 0 16 16" aria-hidden="true">
										<path d="M8 3.5v9M3.5 8h9" />
									</svg>
									添加 SSH 设备
								</button>
							</div>

							<!-- the device form: what ssh needs to reach it, nothing else. Labels sit above
							     the inputs so every field can be scanned as one column of values. -->
							<div v-if="deviceForm" class="workspace-device-form">
								<p class="workspace-label wide">
									{{ deviceForm === "new" ? "新设备" : `编辑 ${deviceForm}` }}
								</p>
								<label class="workspace-field">
									<span>名称</span>
									<input v-model="deviceDraft.alias" type="text" spellcheck="false" placeholder="router" />
								</label>
								<label class="workspace-field">
									<span>主机</span>
									<input v-model="deviceDraft.host" type="text" spellcheck="false" placeholder="192.168.1.1" />
								</label>
								<label class="workspace-field">
									<span>用户</span>
									<input v-model="deviceDraft.user" type="text" spellcheck="false" placeholder="root" />
								</label>
								<label class="workspace-field">
									<span>端口</span>
									<input v-model="deviceDraft.port" type="text" inputmode="numeric" placeholder="22" />
								</label>
								<label class="workspace-field wide">
									<span>私钥</span>
									<input
										v-model="deviceDraft.identity"
										type="text"
										spellcheck="false"
										placeholder="~/.ssh/id_ed25519（留空则用 ssh-agent）"
									/>
								</label>
								<label class="workspace-field wide">
									<span>密码<template v-if="deviceHasPassword">（已保存，留空保持不变）</template></span>
									<input
										v-model="deviceDraft.password"
										type="password"
										autocomplete="new-password"
										:placeholder="deviceHasPassword ? '已保存' : '可选：没有密钥时填这里'"
									/>
								</label>
								<label class="workspace-field wide">
									<span>跳板机</span>
									<input v-model="deviceDraft.proxyJump" type="text" spellcheck="false" placeholder="可选" />
								</label>
								<p v-if="deviceStatus" class="workspace-device-status wide" :class="{ bad: deviceBad }">
									{{ deviceStatus }}
								</p>
								<div class="workspace-device-actions wide">
									<button v-if="deviceForm !== 'new'" type="button" class="workspace-link danger" @click="removeDevice()">
										删除
									</button>
									<button
										v-if="deviceHasPassword"
										type="button"
										class="workspace-link"
										@click="clearDevicePassword()"
									>
										清除密码
									</button>
									<span class="workspace-grow"></span>
									<button type="button" class="workspace-cancel" @click="deviceForm = null">取消</button>
									<button type="button" class="workspace-cancel" :disabled="deviceBusy" @click="testDevice()">
										测试连接
									</button>
									<button type="button" class="workspace-go" :disabled="deviceBusy" @click="saveDevice()">
										保存
									</button>
								</div>
							</div>

							<!-- a device is picked: name the directory on it, and a way back up -->
							<div v-if="hostAlias" class="workspace-back">
								<button type="button" @click="pickHost('')">‹ 设备列表</button>
								<span class="workspace-back-name">{{ hostAlias }}</span>
							</div>

							<!-- naming a directory: on this machine, or on the device just picked -->
							<template v-if="hostTab === 'local' || hostAlias">
							<label class="workspace-search">
								<svg viewBox="0 0 16 16" aria-hidden="true">
									<circle cx="7" cy="7" r="4.2" />
									<path d="M10.2 10.2L14 14" />
								</svg>
								<input
									ref="newInput"
									v-model="newCwd"
									type="text"
									autocomplete="off"
									spellcheck="false"
									:placeholder="hostAlias ? `输入 ${hostAlias} 上的路径` : '搜索项目，或直接输入路径'"
									@keydown.enter.prevent="pickWorkspace(targetPath)"
									@keydown.esc.prevent.stop="closeWorkspacePicker()"
								/>
								<button
									v-if="newCwd"
									type="button"
									class="workspace-clear"
									title="清除"
									aria-label="清除"
									@click="newCwd = ''"
								>
									×
								</button>
							</label>

							<!-- typing: known projects, then the typed path as its own "create here" row -->
							<template v-if="newCwd.trim()">
								<button
									v-if="hostAlias"
									type="button"
									class="workspace-option create"
									:disabled="newBusy"
									@click="pickWorkspace(newCwd)"
								>
									<svg viewBox="0 0 16 16" aria-hidden="true">
										<path d="M8 3.5v9M3.5 8h9" />
									</svg>
									<span class="workspace-option-copy">
										<span class="workspace-option-name">在 {{ hostAlias }} 上新建对话</span>
										<span class="workspace-option-path ellipsis">{{ newCwd.trim() }}</span>
									</span>
								</button>
								<div v-else-if="filteredProjects.length" class="workspace-list">
									<button
										v-for="entry in filteredProjects"
										:key="entry.path"
										type="button"
										class="workspace-option"
										:class="{ selected: entry.path === state.cwd }"
										:disabled="newBusy"
										@click="pickWorkspace(entry.path)"
									>
										<svg viewBox="0 0 16 16" aria-hidden="true">
											<path d="M2.2 4.9a1.5 1.5 0 0 1 1.5-1.5h2.2l1.3 1.6h4.9a1.5 1.5 0 0 1 1.5 1.5v4.6a1.5 1.5 0 0 1-1.5 1.5H3.7a1.5 1.5 0 0 1-1.5-1.5z" />
										</svg>
										<span class="workspace-option-copy">
											<span class="workspace-option-name ellipsis">{{ entry.name }}</span>
											<span class="workspace-option-path ellipsis">{{ entry.path }}</span>
										</span>
										<span v-if="entry.path === state.cwd" class="workspace-option-kind">当前</span>
										<span v-else class="workspace-option-kind">
											{{ entry.kind === "default" ? "默认" : entry.kind === "recent" ? "最近" : "项目" }}
										</span>
									</button>
								</div>
								<button
									v-if="newPathRow && !hostAlias"
									type="button"
									class="workspace-option create"
									:disabled="newBusy"
									@click="pickWorkspace(newCwd)"
								>
									<svg viewBox="0 0 16 16" aria-hidden="true">
										<path d="M8 3.5v9M3.5 8h9" />
									</svg>
									<span class="workspace-option-copy">
										<span class="workspace-option-name">在此新建对话</span>
										<span class="workspace-option-path ellipsis">{{ newCwd.trim() }}</span>
									</span>
								</button>
							</template>

							<!-- empty input: browse the filesystem, no path knowledge needed -->
							<template v-else>
								<div class="workspace-quick">
									<p class="workspace-label">常用位置</p>
									<button
										v-for="spot in quickSpots"
										:key="spot.path"
										type="button"
										class="workspace-spot"
										:class="{ selected: spot.path === browseDir }"
										title="打开这个文件夹"
										@click="enterDir(spot.path)"
									>
										<svg v-if="spot.name === '主目录'" viewBox="0 0 16 16" aria-hidden="true">
											<path d="M3 7.4L8 3l5 4.4V13H3z" />
											<path d="M6.4 13V9.5h3.2V13" />
										</svg>
										<svg v-else viewBox="0 0 16 16" aria-hidden="true">
											<path d="M2.2 4.9a1.5 1.5 0 0 1 1.5-1.5h2.2l1.3 1.6h4.9a1.5 1.5 0 0 1 1.5 1.5v4.6a1.5 1.5 0 0 1-1.5 1.5H3.7a1.5 1.5 0 0 1-1.5-1.5z" />
										</svg>
										<span class="workspace-spot-name">{{ spot.name }}</span>
										<span class="workspace-spot-path ellipsis">{{ spot.path }}</span>
									</button>
								</div>

								<div class="workspace-browse">
									<div class="workspace-crumbs">
										<button
											type="button"
											class="workspace-up"
											:disabled="!browseParent"
											title="上一级"
											aria-label="上一级"
											@click="enterDir(browseParent)"
										>
											<svg viewBox="0 0 16 16" aria-hidden="true">
												<path d="M8 12.5v-9M4.5 8L8 4.5 11.5 8" />
											</svg>
										</button>
										<div class="workspace-crumb-row">
											<template v-for="(crumb, index) in browseCrumbs" :key="crumb.path">
												<span v-if="index" class="workspace-crumb-sep" aria-hidden="true">›</span>
												<button
													type="button"
													class="workspace-crumb"
													:title="crumb.path"
													@click="enterDir(crumb.path)"
												>
													{{ crumb.name }}
												</button>
											</template>
										</div>
									</div>

									<div class="workspace-list">
										<p v-if="browseBusy" class="workspace-hint-row">读取文件夹…</p>
										<p v-else-if="browseError" class="workspace-error">{{ browseError }}</p>
										<div v-else-if="!browseDirs.length" class="workspace-blank">
											<span>这个文件夹里没有子文件夹</span>
											<span class="workspace-blank-hint">可以点上方的「主目录」，或直接输入路径</span>
										</div>
										<button
											v-for="dir in browseDirs"
											:key="dir.path"
											type="button"
											class="workspace-option folder"
											@click="enterDir(dir.path)"
										>
											<svg viewBox="0 0 16 16" aria-hidden="true">
												<path d="M2.2 4.9a1.5 1.5 0 0 1 1.5-1.5h2.2l1.3 1.6h4.9a1.5 1.5 0 0 1 1.5 1.5v4.6a1.5 1.5 0 0 1-1.5 1.5H3.7a1.5 1.5 0 0 1-1.5-1.5z" />
											</svg>
											<span class="workspace-option-name ellipsis">{{ dir.name }}</span>
											<svg class="workspace-option-chev" viewBox="0 0 16 16" aria-hidden="true">
												<path d="M6.5 4.5L10 8l-3.5 3.5" />
											</svg>
										</button>
									</div>
								</div>
							</template>

							<p v-if="newError" class="workspace-error">{{ newError }}</p>

							<div class="workspace-foot">
								<span class="workspace-target ellipsis" :title="targetPath">
									{{ hostAlias ? `${hostAlias}:${targetPath}` : targetPath }}
								</span>
								<span v-if="!hostAlias && targetIsTemp" class="workspace-temp" title="临时目录里的会话不在最近列表中显示">临时</span>
								<button type="button" class="workspace-cancel" @click="closeWorkspacePicker()">取消</button>
								<button
									type="button"
									class="workspace-go"
									:disabled="newBusy || !targetPath || (!hostAlias && targetPath === state.cwd)"
									@click="pickWorkspace(targetPath)"
								>
									{{ !hostAlias && targetPath === state.cwd ? "已是当前目录" : "在此新建对话" }}
								</button>
							</div>
							</template>
						</div>
					</div>
					<div v-if="attachments.length > 0 || files.length > 0" class="attachments">
						<figure v-for="image in attachments" :key="image.id" class="attachment" :class="{ loading: image.loading }">
							<img :src="image.previewUrl || image.url" :alt="image.name" :title="image.loading ? 'preparing…' : image.name" />
							<button type="button" class="attachment-remove" title="Remove image" @click="removeImage(image.id)">
								×
							</button>
						</figure>
						<div v-for="file in files" :key="file.id" class="file-chip" :title="file.path || file.name">
							<FileIcon :name="file.name" />
							<span class="file-meta">
								<span class="file-name ellipsis">{{ file.name }}</span>
								<span class="file-size">{{ fileSize(file) }}</span>
							</span>
							<button type="button" class="attachment-remove" title="Remove file" @click="removeFile(file.id)">
								×
							</button>
							<span
							v-if="!file.path && typeof file.text !== 'string'"
							class="file-progress"
							:style="{ width: `${Math.round(file.progress * 100)}%` }"
						></span>
						</div>
					</div>
					<textarea
						ref="inputEl"
						v-model="text"
						rows="1"
						:aria-label="'Message Nife ' + modeLabel"
						:placeholder="isChat ? 'Message Nife Chat' : isAgent ? '给 Nife 发消息…' : 'Describe a task, or ask a question'"
						:disabled="compacting || switching || !state.sessionId"
						@input="onComposerInput"
						@paste="onPaste"
						@keydown="onComposerKeydown"
					></textarea>
					<div
						v-if="!isAgent && voice.state !== 'idle'"
						class="voice-bar" :class="voice.state" role="status" aria-live="polite"
					>
						<span class="voice-pulse" aria-hidden="true"></span>
						<span class="voice-label">{{ voiceStatusLabel }}</span>
						<span v-if="voice.state !== 'starting'" class="voice-time">{{ voiceTimeLabel }}</span>
						<button type="button" class="voice-cancel" title="取消本次语音输入（Esc）" @click="cancelVoice()">取消</button>
					</div>
					<div class="composer-foot">
						<div class="foot-left">
							<input ref="fileInput" type="file" multiple class="file-input-hidden" @change="onFilePick" />
							<div class="menu-wrap">
								<button type="button" class="chip" @click.stop="toggleMenu('model')">
									<span class="ellipsis">{{ modelLabel }}</span>
									<span
										v-if="thinkingLevels.length > 1"
										class="chip-effort"
										:style="thinkingTone ? { color: thinkingTone } : undefined"
									>
										{{ thinkingLevels[thinkingValue] }}
									</span>
									<svg viewBox="0 0 16 16" aria-hidden="true"><path d="M4 6l4 4 4-4" /></svg>
								</button>

								<div v-if="menu === 'model'" class="menu model-menu" @click.stop>
									<input
										v-if="(state.models ?? []).length > 12"
										v-model="modelQuery"
										class="menu-search"
										placeholder="Filter models"
									/>
									<div class="menu-list">
										<button
											v-for="model in filteredModels"
											:key="`${model.provider}/${model.id}`"
											type="button"
											:class="['menu-item', isCurrentModel(model) && 'active']"
											@click="pickModel(model)"
										>
											<span class="ellipsis">{{ model.name || model.id }}</span>
											<span class="menu-hint">{{ model.provider }}</span>
										</button>
										<p v-if="filteredModels.length === 0" class="muted pad">No models</p>
									</div>
									<div v-if="thinkingLevels.length > 1" class="menu-footer">
										<EffortSlider :levels="thinkingLevels" :index="thinkingValue" @change="onThinkingChange" />
									</div>
									<!-- context tools keep their own section: they are actions, not reasoning settings -->
									<div class="menu-footer">
										<div class="menu-label">Tools</div>
										<button
											type="button"
											class="menu-action"
											:disabled="compacting || streaming"
											:title="streaming ? 'Stop the current turn first' : 'Summarize the context so the conversation can continue'"
											@click.stop="compactContext"
										>
											<svg viewBox="0 0 16 16" aria-hidden="true">
												<path d="M3.5 8h9" />
												<path d="M5.2 3.9L8 6.4l2.8-2.5" />
												<path d="M5.2 12.1L8 9.6l2.8 2.5" />
											</svg>
											<span class="ellipsis">{{ compacting ? "Compacting…" : "Compact context" }}</span>
											<span v-if="contextPercent !== null" class="menu-hint">{{ Math.round(contextPercent) }}%</span>
										</button>
									</div>
									<!-- network: the one proxy decision a running session can make (see webui.ts) -->
									<div class="menu-footer">
										<div class="menu-label">Network</div>
										<button
											type="button"
											class="menu-action"
											:disabled="!proxy.configured"
											:title="
												proxy.configured
													? proxy.bypassed
														? 'Requests go straight to the provider, ignoring both proxies this session started with'
														: 'Requests go through the http and https proxies below; the bypass list has no per-scheme switch'
													: 'nife was started without HTTP_PROXY/HTTPS_PROXY, so this session has nothing to switch'
											"
											@click.stop="toggleProxy"
										>
											<svg viewBox="0 0 16 16" aria-hidden="true">
												<circle cx="8" cy="8" r="5.2" />
												<path d="M2.8 8h10.4" />
												<path d="M8 2.8c1.5 1.6 2.3 3.3 2.3 5.2S9.5 11.6 8 13.2C6.5 11.6 5.7 9.9 5.7 8S6.5 4.4 8 2.8" />
											</svg>
											<span class="ellipsis">Proxy</span>
											<span
												class="switch"
												:class="{ on: proxy.configured && !proxy.bypassed, unavailable: !proxy.configured }"
												aria-hidden="true"
											></span>
										</button>
										<p class="proxy-time">{{ proxyLine }}</p>
									</div>
									<!-- manual control over the catalog entry, not over the turn -->
									<div class="menu-footer">
										<div class="menu-label">Model</div>
										<button
											type="button"
											class="menu-action"
											:title="'Add, edit or delete models in models.json'"
											@click.stop="openModelManager"
										>
											<svg viewBox="0 0 16 16" aria-hidden="true">
												<path d="M11.2 2.3l2.5 2.5-8 8-3.4.9.9-3.4 8-8z" />
												<path d="M9.6 4l2.4 2.4" />
											</svg>
											<span class="ellipsis">Manage models</span>
										</button>
									</div>
								</div>
							</div>

							<div v-if="!isChat" class="menu-wrap approval-wrap">
								<button
									type="button"
									class="chip approval-chip"
									:class="{ 'tools-requested': isAgent && agentUsesTools }"
									:title="isAgent && !agentUsesTools ? '本轮仅对话，点击查看工具使用方式' : `${approvalModeLabel}：${approvalDesc}`"
									aria-haspopup="menu"
									:aria-expanded="menu === 'approval'"
									@click.stop="toggleMenu('approval')"
								>
									<svg class="approval-shield" viewBox="0 0 16 16" aria-hidden="true">
										<path d="M8 2.3l4.2 1.6v3.3c0 2.6-1.7 4.5-4.2 5.3-2.5-.8-4.2-2.7-4.2-5.3V3.9L8 2.3z" />
									</svg>
									<span class="ellipsis">{{ isAgent ? agentToolLabel : approvalModeLabel }}</span>
									<svg viewBox="0 0 16 16" aria-hidden="true"><path d="M4 6l4 4 4-4" /></svg>
								</button>
								<div v-if="menu === 'approval'" class="menu approval-menu" @click.stop>
									<template v-if="isAgent">
										<div class="menu-label">本轮 · {{ agentToolLabel }}</div>
										<p class="agent-tool-hint">明确要求操作才会启用工具。也可以用「请使用工具，」或「只聊天，」开头，指定这一轮的方式。</p>
									</template>
									<div class="menu-label">审批权限</div>
									<button
										v-for="mode in APPROVAL_MODES"
										:key="mode.value"
										type="button"
										class="approval-option"
										:class="{ on: appSettings.approvalMode === mode.value }"
										:title="mode.desc"
										@click="pickApprovalMode(mode.value)"
									>
										<span class="approval-option-head">
											<span>{{ mode.label }}</span>
											<svg v-if="appSettings.approvalMode === mode.value" viewBox="0 0 16 16" aria-hidden="true">
												<path d="M3.5 8.5l3 3 6-7" />
											</svg>
										</span>
									</button>
								</div>
							</div>
							<p v-if="!isAgent && usageLine && statsVisible" class="composer-stats" :title="usageDetail" :aria-label="usageDetail">
								<span class="ellipsis">{{ usageLine }}</span>
							</p>
						</div>

						<div class="foot-right">
							<button v-if="isAgent && !agentCall.active" type="button" class="composer-plus"
								:disabled="!online || !agentConfig || compacting" title="开始语音对话" aria-label="开始语音对话"
								@click="startAgentCall">
								<svg viewBox="0 0 16 16" aria-hidden="true"><path d="M2 7v2m3-5v8m3-10v12m3-10v8m3-5v2"/></svg>
							</button>
							<button
								type="button"
								v-if="!isAgent"
								class="composer-plus voice-mic"
								:class="{ recording: voice.state === 'starting' || voice.state === 'listening', busy: voice.state === 'stopping' }"
								:disabled="!online || switching || compacting || voice.state === 'stopping'"
								:title="voice.state === 'idle' ? '语音输入：点击开始，Esc 取消' : '停止语音输入'"
								:aria-label="voice.state === 'idle' ? 'Start voice input' : 'Stop voice input'"
								:aria-pressed="voice.state !== 'idle'"
								@click="toggleVoice"
							>
								<svg v-if="voice.state === 'starting' || voice.state === 'listening'" viewBox="0 0 16 16" aria-hidden="true">
									<rect x="5" y="5" width="6" height="6" rx="1.2" />
								</svg>
								<svg v-else viewBox="0 0 16 16" aria-hidden="true">
									<rect x="6" y="2.2" width="4" height="7.2" rx="2" />
									<path d="M3.8 7.6a4.2 4.2 0 0 0 8.4 0M8 11.8v2M5.8 13.8h4.4" />
								</svg>
							</button>
							<button type="button" class="composer-plus" title="Attach files" aria-label="Attach files" @click="fileInput?.click()">
								<svg viewBox="0 0 16 16" aria-hidden="true"><path d="M8 3.2v9.6M3.2 8h9.6" /></svg>
							</button>
							<button v-if="composerStopsTask && hasDraft" type="button" class="enqueue" :disabled="!canSend"
								title="当前任务结束后发送" @click="send">加入队列</button>
							<button
								type="button"
								class="send"
								:disabled="composerStopsTask ? switching || !online || compacting : !canSend"
								:aria-label="composerStopsTask ? '停止任务' : streaming ? '加入队列' : '发送'"
								:class="{ stop: composerStopsTask, ready: canSend && !composerStopsTask }"
								:title="
									editing
										? 'Finish the prompt you are editing first'
										: preparing
											? 'Preparing the attachments…'
											: composerStopsTask
												? 'Stop'
												: isAgent && streaming ? '加入队列' : 'Send'
								"
								@click="composerStopsTask ? abort() : send()"
							>
								<svg v-if="composerStopsTask" viewBox="0 0 16 16" aria-hidden="true">
									<rect x="4" y="4" width="8" height="8" rx="1.5" />
								</svg>
								<svg v-else viewBox="0 0 16 16" aria-hidden="true">
									<path d="M8 12V4M4 8l4-4 4 4" />
								</svg>
							</button>
						</div>
					</div>
					<!-- compaction owns the session: dim the box and say why it does not take input -->
					<div v-if="compacting" class="composer-mask">
						<span class="composer-mask-spinner"></span>
						<span>Compacting context…</span>
					</div>
				</div>
			</form>
		</section>

		<div v-if="deleteQueue.length" class="modal" @click.self="cancelDelete">
			<div class="modal-card delete-card" role="alertdialog" aria-modal="true">
				<h2 v-if="deleteWorkspace">删除工作区“{{ deleteWorkspace.name }}”？</h2>
				<h2 v-else-if="deleteQueue.length === 1">删除后，该对话将不可恢复</h2>
				<h2 v-else>删除后，这 {{ deleteQueue.length }} 个对话将不可恢复</h2>
				<p v-if="deleteWorkspace">将永久删除其中的 {{ deleteQueue.length }} 个对话；项目目录和文件不会被删除。</p>
				<p v-else-if="deleteQueue.length === 1">该对话的聊天记录将被永久删除。</p>
				<p v-else>这些对话的聊天记录将被永久删除。</p>
				<div class="modal-actions">
					<button type="button" class="ghost" :disabled="deleting" @click="cancelDelete">取消</button>
					<button type="button" class="danger" :disabled="deleting" @click="confirmDeleteSessions">
						{{ deleting ? "删除中…" : deleteWorkspace ? "删除工作区" : deleteQueue.length === 1 ? "删除该对话" : "删除这些对话" }}
					</button>
				</div>
			</div>
		</div>

		<Teleport to="body">
		<div v-if="dialog" class="modal bridge-dialog">
			<div ref="dialogCard" :key="dialog.id" class="modal-card" :class="{ 'approval-card': dialog.approval }"
				role="alertdialog" aria-modal="true" aria-labelledby="dialog-title" @keydown.tab="trapSettingsFocus">
				<h2 id="dialog-title">{{ dialog.title }}<small v-if="dialogs.length > 1"> · 另有 {{ dialogs.length - 1 }} 项待处理</small></h2>
				<p v-if="dialog.workerName" class="dialog-source">{{ dialog.workerName }}</p>
				<p v-if="dialogError" role="alert">{{ dialogError }}</p>
				<p v-if="dialog.message">{{ dialog.message }}</p>
				<pre v-if="dialog.detail" class="approval-command">{{ dialog.detail }}</pre>
				<div v-if="dialog.kind === 'input' || dialog.kind === 'editor'">
					<textarea v-if="dialog.kind === 'editor'" v-model="dialogText" rows="8" :placeholder="dialog.placeholder"></textarea>
					<input v-else v-model="dialogText" type="text" :placeholder="dialog.placeholder" @keydown.enter="!$event.isComposing && answer(dialogText)" />
				</div>
				<div class="modal-actions" :inert="answering">
					<template v-if="dialog.kind === 'confirm'">
						<button type="button" class="ghost" @click="answer(false)">{{ dialog.approval ? "拒绝" : "No" }}</button>
						<button type="button" class="primary" @click="answer(true)">{{ dialog.approval ? "允许" : "Yes" }}</button>
					</template>
					<template v-else-if="dialog.kind === 'select'">
						<button v-for="option in dialog.options" :key="option" type="button" class="ghost" @click="answer(option)">
							{{ option }}
						</button>
						<button type="button" class="ghost" @click="answer(undefined)">Cancel</button>
					</template>
					<template v-else>
						<button type="button" class="ghost" @click="answer(undefined)">Cancel</button>
						<button type="button" class="primary" @click="answer(dialogText)">OK</button>
					</template>
				</div>
			</div>
		</div>

		</Teleport>

	<!-- The model manager: providers on the left, the catalog on the right, forms over models.json. -->
	<!-- Settings: the one dialog for appearance, chat, models, devices and about. -->
	<Teleport to="body">
	<div v-if="settingsOpen" :inert="!!dialog" class="settings-modal" @click.self="closeSettings">
		<div class="settings-card" role="dialog" aria-modal="true" aria-labelledby="settings-title" @keydown.tab="trapSettingsFocus">
			<aside class="settings-rail">
				<div class="settings-rail-head">
					<h2 id="settings-title">设置</h2>
				</div>
				<label class="settings-search">
					<svg viewBox="0 0 16 16" aria-hidden="true">
						<circle cx="7" cy="7" r="4.2" />
						<path d="M10.2 10.2L14 14" />
					</svg>
					<input
						ref="settingsSearchEl"
						v-model="settingsQuery"
						type="text"
						placeholder="搜索设置"
						aria-label="搜索设置"
						@keydown.esc.prevent="settingsQuery = ''"
					/>
					<button
						v-if="settingsQuery"
						type="button"
						class="settings-search-clear"
						title="清除搜索"
						aria-label="清除搜索"
						@click="settingsQuery = ''"
					>
						×
					</button>
				</label>

				<div v-if="settingsSearchGroups" class="settings-search-list">
					<div v-for="group in settingsSearchGroups" :key="group.tab" class="settings-search-group">
						<div class="settings-search-group-label">{{ group.label }}</div>
						<button
							v-for="row in group.rows"
							:key="`${group.tab}:${row.label}:${row.hint || ''}`"
							type="button"
							class="settings-search-item"
							@click="openSettingsResult(row)"
						>
							<span class="ellipsis">{{ row.label }}</span>
							<small v-if="row.hint" class="ellipsis">{{ row.hint }}</small>
						</button>
					</div>
					<p v-if="settingsSearchGroups.length === 0" class="settings-search-empty">无匹配结果</p>
				</div>

				<nav v-else class="settings-nav" aria-label="设置分区">
					<div v-for="group in settingsNavGroups" :key="group.label || 'main'" class="settings-nav-group">
						<div v-if="group.label" class="settings-nav-label">{{ group.label }}</div>
						<button
							v-for="tab in group.tabs"
							:key="tab.id"
							type="button"
							class="settings-nav-item"
							:class="{ active: settingsTab === tab.id }"
							:aria-current="settingsTab === tab.id ? 'page' : undefined"
							@click="switchSettingsTab(tab.id)"
						>
							<svg v-if="tab.icon === 'gear'" viewBox="0 0 16 16" aria-hidden="true">
								<circle cx="8" cy="8" r="2.4" />
								<path d="M8 1.8v1.5M8 12.7v1.5M1.8 8h1.5M12.7 8h1.5M3.6 3.6l1.1 1.1M11.3 11.3l1.1 1.1M12.4 3.6l-1.1 1.1M4.7 11.3l-1.1 1.1" />
							</svg>
							<svg v-else-if="tab.icon === 'chat'" viewBox="0 0 16 16" aria-hidden="true">
								<path d="M3 3.5h10v6H7l-3 2.5v-2.5H3z" />
							</svg>
							<svg v-else-if="tab.icon === 'mic'" viewBox="0 0 16 16" aria-hidden="true">
								<rect x="6" y="2.2" width="4" height="7.2" rx="2" />
								<path d="M3.8 7.6a4.2 4.2 0 0 0 8.4 0M8 11.8v2M5.8 13.8h4.4" />
							</svg>
							<svg v-else-if="tab.icon === 'image'" viewBox="0 0 16 16" aria-hidden="true">
								<rect x="2" y="2.5" width="12" height="11" rx="2" />
								<circle cx="5.7" cy="6" r="1.1" />
								<path d="M2.5 12l3.1-3 2.1 2 3.4-4L14 10" />
							</svg>
							<svg v-else-if="tab.icon === 'cube'" viewBox="0 0 16 16" aria-hidden="true">
								<path d="M8 2.2l5 2.8v6L8 13.8l-5-2.8v-6z" />
								<path d="M3 5l5 2.8L13 5M8 7.8V13.8" />
							</svg>
							<svg v-else-if="tab.icon === 'sync'" viewBox="0 0 16 16" aria-hidden="true">
								<path d="M13.2 8a5.2 5.2 0 1 1-1.5-3.6M13.4 1.8v2.6h-2.6M2.8 8a5.2 5.2 0 0 1 1.5 3.6M2.6 14.2v-2.6h2.6" />
							</svg>
							<svg v-else-if="tab.icon === 'terminal'" viewBox="0 0 16 16" aria-hidden="true">
								<rect x="2.5" y="3" width="11" height="10" rx="1.5" />
								<path d="M5 6l2 2-2 2M9 10h2.5" />
							</svg>
							<svg v-else-if="tab.icon === 'keyboard'" viewBox="0 0 16 16" aria-hidden="true" stroke-linecap="round">
								<rect x="1.8" y="4.2" width="12.4" height="7.6" rx="1.6" />
								<path d="M4.3 6.7h.01M6.9 6.7h.01M9.5 6.7h.01M11.9 6.7h.01M4.3 8.9h.01M6.9 8.9h.01M9.5 8.9h.01M11.9 8.9h.01M5.8 10.6h4.4" />
							</svg>
							<svg v-else-if="tab.icon === 'database'" viewBox="0 0 16 16" aria-hidden="true">
								<ellipse cx="8" cy="4" rx="5" ry="1.8" />
								<path d="M3 4v8c0 1 2.2 1.8 5 1.8s5-.8 5-1.8V4M3 8c0 1 2.2 1.8 5 1.8s5-.8 5-1.8" />
							</svg>
							<svg v-else-if="tab.icon === 'speaker'" viewBox="0 0 16 16" aria-hidden="true">
								<path d="M3 6.2h2.4L9 3.2v9.6L5.4 9.8H3z" />
								<path d="M11.4 5.6a3.4 3.4 0 0 1 0 4.8M13.4 3.8a6 6 0 0 1 0 8.4" />
							</svg>
							<svg v-else viewBox="0 0 16 16" aria-hidden="true">
								<circle cx="8" cy="8" r="5.5" />
								<path d="M8 7.2v3.2M8 5.2v.2" />
							</svg>
							<span>{{ tab.label }}</span>
						</button>
					</div>
				</nav>

				<div class="settings-rail-foot" :title="state.cwd">
					<span class="ellipsis">{{ state.version ? `v${state.version}` : "dev" }}</span>
					<span class="settings-rail-dot"></span>
					<span class="ellipsis">{{ cwdLabel(state.cwd, state.remote) }}</span>
				</div>
			</aside>

			<main class="settings-main">
				<button type="button" class="settings-close" title="关闭设置" aria-label="关闭设置" @click="closeSettings">
					<svg viewBox="0 0 16 16" aria-hidden="true"><path d="M4.5 4.5l7 7M11.5 4.5l-7 7" /></svg>
				</button>
				<div
					ref="settingsContentEl"
					class="settings-content"
					:class="{ 'settings-content-fixed': settingsTab === 'models' }"
					tabindex="-1"
				>
					<section v-if="settingsTab === 'general'" class="settings-panel">
						<header class="settings-panel-head">
							<div>
								<h1>通用</h1>
								<p>Nife Web 在这台机器上的外观与交互。</p>
							</div>
						</header>

						<div class="settings-section" data-settings-label="主题">
							<div class="settings-row">
								<div class="settings-row-copy">
									<span class="settings-row-label">主题</span>
									<span class="settings-row-desc">深色、浅色，或跟随系统外观。</span>
								</div>
								<div class="settings-segmented">
									<button
										v-for="option in [{ value: 'dark', label: '深色' }, { value: 'light', label: '浅色' }, { value: 'system', label: '跟随系统' }]"
										:key="option.value"
										type="button"
										:class="{ on: appSettings.theme === option.value }"
										@click="appSettings.theme = option.value"
									>
										{{ option.label }}
									</button>
								</div>
							</div>
						</div>

						<div class="settings-section" data-settings-label="强调色">
							<div class="settings-row">
								<div class="settings-row-copy">
									<span class="settings-row-label">强调色</span>
									<span class="settings-row-desc">用于选中态、焦点边框和发送按钮。</span>
								</div>
								<div class="settings-swatches">
									<button
										v-for="accent in ACCENTS"
										:key="accent.value"
										type="button"
										class="settings-swatch"
										:class="{ on: appSettings.accent === accent.value }"
										:style="{ '--swatch': accent.value }"
										:title="accent.label"
										:aria-label="accent.label"
										@click="appSettings.accent = accent.value"
									></button>
								</div>
							</div>
						</div>

						<div class="settings-section" data-settings-label="界面密度">
							<div class="settings-row">
								<div class="settings-row-copy">
									<span class="settings-row-label">界面密度</span>
									<span class="settings-row-desc">舒适模式留白更多；紧凑模式能显示更多内容。</span>
								</div>
								<div class="settings-segmented">
									<button
										v-for="option in [{ value: 'comfortable', label: '舒适' }, { value: 'compact', label: '紧凑' }]"
										:key="option.value"
										type="button"
										:class="{ on: appSettings.density === option.value }"
										@click="appSettings.density = option.value"
									>
										{{ option.label }}
									</button>
								</div>
							</div>
						</div>

						<div class="settings-section" data-settings-label="减少动态效果">
							<div class="settings-row">
								<div class="settings-row-copy">
									<span class="settings-row-label">减少动态效果</span>
									<span class="settings-row-desc">关闭跑马灯、弹窗和对话记录的动画。</span>
								</div>
								<button
									type="button"
									class="settings-switch"
									:class="{ on: appSettings.reduceMotion }"
									role="switch"
									:aria-checked="appSettings.reduceMotion"
									@click="appSettings.reduceMotion = !appSettings.reduceMotion"
								>
									<span></span>
								</button>
							</div>
						</div>

						<!-- Only while a password gates the bridge: in token mode there is no login to drop. -->
						<div v-if="state.auth === 'password'" class="settings-section" data-settings-label="退出登录">
							<div class="settings-row">
								<div class="settings-row-copy">
									<span class="settings-row-label">退出登录</span>
									<span class="settings-row-desc">清除这个浏览器记住的登录状态；下次打开需要重新输入密码。</span>
								</div>
								<button type="button" class="settings-logout" :disabled="loggingOut" @click="logout">
									{{ loggingOut ? "退出中…" : "退出登录" }}
								</button>
							</div>
						</div>
					</section>

					<section v-else-if="settingsTab === 'chat'" class="settings-panel">
						<header class="settings-panel-head">
							<div>
								<h1>对话</h1>
								<p>回复流式输出时，输入框和对话记录的行为。</p>
							</div>
						</header>

						<div class="settings-section" data-settings-label="发送快捷键">
							<div class="settings-row">
								<div class="settings-row-copy">
									<span class="settings-row-label">发送快捷键</span>
									<span class="settings-row-desc">另一个键用于换行。</span>
								</div>
								<div class="settings-segmented">
									<button type="button" :class="{ on: appSettings.sendKey === 'enter' }" @click="appSettings.sendKey = 'enter'">Enter</button>
									<button type="button" :class="{ on: appSettings.sendKey === 'ctrl-enter' }" @click="appSettings.sendKey = 'ctrl-enter'">Ctrl / ⌘ + Enter</button>
								</div>
							</div>
						</div>

						<div class="settings-section" data-settings-label="用量统计">
							<div class="settings-row">
								<div class="settings-row-copy">
									<span class="settings-row-label">用量统计</span>
									<span class="settings-row-desc">在输入框下方显示上下文、缓存命中率和花费；悬停查看 token 详情。</span>
								</div>
								<div class="settings-segmented">
									<button type="button" :class="{ on: appSettings.showStats === 'always' }" @click="appSettings.showStats = 'always'">始终</button>
									<button type="button" :class="{ on: appSettings.showStats === 'done' }" @click="appSettings.showStats = 'done'">完成时</button>
									<button type="button" :class="{ on: appSettings.showStats === 'off' }" @click="appSettings.showStats = 'off'">关闭</button>
								</div>
							</div>
						</div>

						<div class="settings-section" data-settings-label="自动滚动">
							<div class="settings-row">
								<div class="settings-row-copy">
									<span class="settings-row-label">自动滚动</span>
									<span class="settings-row-desc">回复生成时自动跟随新内容。手动模式会保持当前阅读位置。</span>
								</div>
								<button
									type="button"
									class="settings-switch"
									:class="{ on: appSettings.autoScroll }"
									role="switch"
									:aria-checked="appSettings.autoScroll"
									@click="appSettings.autoScroll = !appSettings.autoScroll"
								>
									<span></span>
								</button>
							</div>
						</div>

						<div class="settings-section" data-settings-label="命令说明">
							<div class="settings-row">
								<div class="settings-row-copy">
									<span class="settings-row-label">命令说明</span>
									<span class="settings-row-desc">
										{{ isAgent ? "普通对话不使用工具。明确提出操作后，Agent 才可使用工具，语音只汇报关键进展和结果。" : "后台运行会在每次工具调用前写一句简短说明，而不是静默执行。" }}
									</span>
								</div>
								<button
									type="button"
									class="settings-switch"
									:class="{ on: !isAgent && appSettings.explainCommands }"
									:disabled="isAgent"
									role="switch"
									:aria-checked="!isAgent && appSettings.explainCommands"
									@click="appSettings.explainCommands = !appSettings.explainCommands"
								>
									<span></span>
								</button>
							</div>
						</div>

					<div class="settings-section" data-settings-label="Codemode" v-if="state.tools?.codemodeAvailable">
						<div class="settings-row">
							<div class="settings-row-copy">
								<span class="settings-row-label">Codemode</span>
								<span class="settings-row-desc">模型编写 JavaScript 并行调用其他工具；只有脚本输出会返回给模型。</span>
							</div>
							<button
								type="button"
								class="settings-switch"
								:class="{ on: state.tools?.codemode }"
								:disabled="codemodeBusy"
								role="switch"
								:aria-checked="state.tools?.codemode"
								@click="toggleCodemode"
							>
								<span></span>
							</button>
						</div>
					</div>
					</section>

					<section v-else-if="settingsTab === 'shortcuts'" class="settings-panel">
						<header class="settings-panel-head">
							<div>
								<h1>快捷键</h1>
								<p>全局键盘快捷键。弹窗、设置、图片查看与搜索面板打开时不会触发。</p>
							</div>
						</header>
						<div class="settings-section" data-settings-label="快捷键">
							<div class="settings-row">
								<div class="settings-row-copy">
									<span class="settings-row-label">启用全局快捷键</span>
									<span class="settings-row-desc">关闭后，下面四个快捷键不再响应。</span>
								</div>
								<button
									type="button"
									class="settings-switch"
									:class="{ on: appSettings.shortcutsEnabled }"
									role="switch"
									:aria-checked="appSettings.shortcutsEnabled"
									@click="appSettings.shortcutsEnabled = !appSettings.shortcutsEnabled"
								>
									<span></span>
								</button>
							</div>
							<div class="settings-row">
								<div class="settings-row-copy">
									<span class="settings-row-label">切换思考强度</span>
									<span class="settings-row-desc">在模型支持的强度间循环切换。</span>
								</div>
								<span class="settings-keys"><kbd>Shift</kbd>+<kbd>Tab</kbd></span>
							</div>
							<div class="settings-row">
								<div class="settings-row-copy">
									<span class="settings-row-label">切换模型</span>
									<span class="settings-row-desc">在当前会话可用的模型列表间循环切换。</span>
								</div>
								<span class="settings-keys"><kbd>Ctrl / ⌘</kbd>+<kbd>L</kbd></span>
							</div>
							<div class="settings-row">
								<div class="settings-row-copy">
									<span class="settings-row-label">新建对话</span>
									<span class="settings-row-desc">在上次使用的项目中创建一个空对话，避免浏览器保留的 Ctrl+N。</span>
								</div>
								<span class="settings-keys"><kbd>Ctrl / ⌘</kbd>+<kbd>Alt / ⌥</kbd>+<kbd>N</kbd></span>
							</div>
							<div class="settings-row">
								<div class="settings-row-copy">
									<span class="settings-row-label">切换 Work / Chat</span>
									<span class="settings-row-desc">在两种工作模式间切换，落地为新的空对话。</span>
								</div>
								<span class="settings-keys"><kbd>Ctrl / ⌘</kbd>+<kbd>M</kbd></span>
							</div>
						</div>
						<div class="settings-section" data-settings-label="其他快捷键">
							<div class="settings-row">
								<div class="settings-row-copy">
									<span class="settings-row-label">搜索对话</span>
									<span class="settings-row-desc">全文搜索当前工作区的所有项目。</span>
								</div>
								<span class="settings-keys"><kbd>Ctrl / ⌘</kbd>+<kbd>K</kbd></span>
							</div>
							<div class="settings-row">
								<div class="settings-row-copy">
									<span class="settings-row-label">打开 / 关闭设置</span>
									<span class="settings-row-desc">随时呼出设置面板。</span>
								</div>
								<span class="settings-keys"><kbd>Ctrl / ⌘</kbd>+<kbd>,</kbd></span>
							</div>
							<div class="settings-row">
								<div class="settings-row-copy">
									<span class="settings-row-label">发送消息</span>
									<span class="settings-row-desc">另一种组合用于换行，可在「对话」设置里交换。</span>
								</div>
								<span class="settings-keys"><kbd>Enter</kbd>或<kbd>Ctrl / ⌘ + Enter</kbd></span>
							</div>
							<div class="settings-row">
								<div class="settings-row-copy">
									<span class="settings-row-label">关闭弹层 / 停止语音</span>
									<span class="settings-row-desc">退出当前弹层、选择或语音输入。</span>
								</div>
								<span class="settings-keys"><kbd>Esc</kbd></span>
							</div>
						</div>
					</section>

					<section v-else-if="settingsTab === 'voice'" class="settings-panel">
						<header class="settings-panel-head">
							<div>
								<h1>语音</h1>
								<p>语音输入使用 models.json 里的 Omni 模型直接识别音频；朗读与合成的行为设置见下方和「文字转语音」标签。</p>
							</div>
						</header>

						<VoiceInputSettings />

						<div class="settings-section" data-settings-label="在 Agent 模式下朗读回复">
							<div class="settings-row">
								<div class="settings-row-copy">
									<span class="settings-row-label">在 Agent 模式下朗读回复</span>
									<span class="settings-row-desc">朗读回复和关键进展。也可以用通话界面顶部的朗读开关。</span>
								</div>
								<button
									type="button"
									class="settings-switch"
									:class="{ on: appSettings.ttsEnabled }"
									role="switch"
									:aria-checked="appSettings.ttsEnabled"
									@click="toggleTtsEnabled"
								>
									<span></span>
								</button>
							</div>
						</div>

						<div class="settings-section" data-settings-label="Agent 语音">
							<div class="settings-section-head"><h2>Agent 语音</h2></div>
							<div class="settings-row">
								<div class="settings-row-copy">
									<span class="settings-row-label">语音打断（barge-in）</span>
									<span class="settings-row-desc">检测到疑似人声后，会用所选的 Omni 语音输入模型确认。与朗读内容不同的话才会打断播放，后台任务继续执行。关闭后仍可手动接话。</span>
								</div>
								<button
									type="button"
									class="settings-switch"
									:class="{ on: appSettings.voiceBargeIn }"
									role="switch"
									:aria-checked="appSettings.voiceBargeIn"
									@click="appSettings.voiceBargeIn = !appSettings.voiceBargeIn"
								>
									<span></span>
								</button>
							</div>
							<div class="settings-row">
								<div class="settings-row-copy">
									<span class="settings-row-label">停顿后发送等待</span>
									<span class="settings-row-desc">说完后这么久没有新的语音/识别结果才自动发送，避免思考停顿被当成说完。默认 1.5s。</span>
								</div>
								<div class="settings-segmented">
									<button
										v-for="option in [{ v: 1500, l: '1.5s' }, { v: 2500, l: '2.5s' }, { v: 4000, l: '4s' }, { v: 6000, l: '6s' }]"
										:key="option.v"
										type="button"
										:class="{ on: appSettings.voiceSendDelay === option.v }"
										@click="appSettings.voiceSendDelay = option.v"
									>
										{{ option.l }}
									</button>
								</div>
							</div>
						</div>

					</section>

					<ImageSettings v-else-if="settingsTab === 'images'" ref="imageSettings" />

					<TtsSettings v-else-if="settingsTab === 'tts'" ref="ttsSettings" />

					<section v-else-if="settingsTab === 'files'" class="settings-panel">
						<header class="settings-panel-head">
							<div>
								<h1>文件存储</h1>
								<p>所有上传文件（拖拽附件、语音参考等）自动进入 S3 对象存储。发给推理模型的图片与语音输入（ASR）默认以 base64 内联；配置上游 S3 并打开下方开关后，改为上传并发送 URL。TTS 音色/参考音频不受开关影响，配置上游后始终以 URL 传递。</p>
							</div>
						</header>

						<div class="settings-section" data-settings-label="上游 S3">
							<div class="settings-section-head"><h2>上游 S3（可选）</h2></div>
							<p class="mm-sync-note mm-sync-note-sub">填写后，上传会同时用 SigV4 签名推送（path-style）到你的 S3 服务，并返回公网地址，任何机器都能下载，无需 tunnel。留空则只用 bridge 本地存储。</p>
							<div class="settings-form-grid">
								<label class="settings-field">
									<span>Endpoint</span>
									<input v-model="s3Config.upstream.endpoint" type="url" placeholder="https://s3fs.example.com" spellcheck="false" autocomplete="off" />
								</label>
								<label class="settings-field">
									<span>Bucket</span>
									<input v-model="s3Config.upstream.bucket" type="text" placeholder="nife" spellcheck="false" autocomplete="off" />
								</label>
								<label class="settings-field">
									<span>Region</span>
									<input v-model="s3Config.upstream.region" type="text" placeholder="us-east-1" spellcheck="false" autocomplete="off" />
								</label>
								<label class="settings-field">
									<span>公网 Base URL</span>
									<input v-model="s3Config.upstream.publicBase" type="text" placeholder="默认 endpoint/bucket" spellcheck="false" autocomplete="off" />
								</label>
								<label class="settings-field">
									<span>AccessKey</span>
									<input v-model="s3Config.upstream.accessKey" type="text" spellcheck="false" autocomplete="off" placeholder="留空则不启用上游" />
								</label>
								<label class="settings-field">
									<span>SecretKey<template v-if="s3Config.upstream.hasSecret">（已保存）</template></span>
									<input v-model="s3Config.upstream.secretKey" type="password" autocomplete="new-password" :placeholder="s3Config.upstream.hasSecret ? '已保存——留空则保留' : '无需则留空'" />
								</label>
							</div>
							<p v-if="s3Config.upstream.active" class="settings-form-status">下载前缀：<code>{{ s3UpstreamPreview }}</code></p>
							<div class="settings-row">
								<div class="settings-row-copy">
									<span class="settings-row-label">给模型发送 S3 URL</span>
									<span class="settings-row-desc">默认图片（LLM）与语音输入（ASR）音频以 base64 内联发给推理服务。开启后（需已配置有效上游 S3）改为上传到上游并发送 URL，由模型服务器自行下载——仅当推理服务能访问该 S3 地址时才开启。TTS 音色不走这个开关。</span>
								</div>
								<button
									type="button"
									class="settings-switch"
									:class="{ on: s3Config.modelUrls }"
									role="switch"
									:aria-checked="s3Config.modelUrls"
									@click="s3Config.modelUrls = !s3Config.modelUrls"
								>
									<span></span>
								</button>
							</div>
						</div>

						<div class="settings-section" data-settings-label="S3 端点">
							<div class="settings-section-head"><h2>端点</h2></div>
							<div class="settings-row">
								<div class="settings-row-copy">
									<span class="settings-row-label">本地端点</span>
									<span class="settings-row-desc"><code>{{ s3Config.endpointLocal }}</code></span>
								</div>
							</div>
							<div class="settings-row">
								<div class="settings-row-copy">
									<span class="settings-row-label">公网端点</span>
									<span v-if="s3Config.endpointPublic" class="settings-row-desc"><code>{{ s3Config.endpointPublic }}</code> —— 跨机器的模型用这个地址下载。</span>
									<span v-else class="settings-row-desc">未发布 tunnel：仅本机模型可下载。需要跨机器时在侧栏底部发布端口。</span>
								</div>
							</div>
						</div>

						<div class="settings-section" data-settings-label="S3 密钥与限额">
							<div class="settings-section-head"><h2>密钥与限额</h2></div>
							<div class="settings-form-grid">
								<label class="settings-field">
									<span>AccessKey</span>
									<input v-model="s3Config.accessKey" type="text" spellcheck="false" autocomplete="off" placeholder="留空则自动生成" />
								</label>
								<label class="settings-field">
									<span>SecretKey<template v-if="s3Config.hasSecret">（已保存）</template></span>
									<input v-model="s3Config.secretKey" type="password" autocomplete="new-password" :placeholder="s3Config.hasSecret ? '已保存——留空则保留' : '留空则自动生成'" />
								</label>
								<label class="settings-field">
									<span>保留天数</span>
									<input v-model="s3Config.ttlDays" type="number" min="0" max="3650" step="1" />
								</label>
								<label class="settings-field">
									<span>单对象上限（MB）</span>
									<input v-model="s3Config.maxMb" type="number" min="1" max="10240" step="1" />
								</label>
							</div>
							<p v-if="s3Config.secretFromEnv" class="settings-form-status">SecretKey 由环境变量 <code>NIFE_WEBUI_S3_SECRET_KEY</code> 指定，界面中的修改不会生效。</p>
							<p class="mm-sync-note mm-sync-note-sub">本地存储的保留/限额与密钥。保留 0 天 = 不自动清理，启动时清除超期对象。标准 S3 工具（aws cli / boto3）用 AccessKey/SecretKey 直连本地端点；页面上传走 bridge 认证，无需签名。</p>
						</div>

						<div class="settings-section" data-settings-label="存储桶">
							<div class="settings-section-head"><h2>存储桶</h2></div>
							<div v-if="s3Config.buckets.length" class="settings-form-grid">
								<div v-for="bucket in s3Config.buckets" :key="bucket" class="settings-field">
									<span>{{ bucket }}</span>
									<code>{{ s3Config.endpointLocal }}/{{ bucket }}/</code>
								</div>
							</div>
							<p v-else class="settings-empty">还没有存储桶：页面上传会自动写入 uploads 桶；其他桶用 S3 客户端创建（PUT /桶名）。</p>
						</div>

						<div class="settings-section" data-settings-label="保存文件存储设置">
							<div class="settings-form-actions">
								<button type="button" class="settings-btn primary" :disabled="s3Busy" @click="saveS3Settings()">{{ s3Busy ? "保存中…" : "保存" }}</button>
							</div>
							<p v-if="s3Error" class="mm-error" role="alert">{{ s3Error }}</p>
						</div>
					</section>

					<section v-else-if="settingsTab === 'devices'" class="settings-panel">
						<header class="settings-panel-head">
							<div>
								<h1>设备</h1>
								<p>此页面可以在这些 SSH 主机上运行对话。不会在主机上安装任何东西。</p>
							</div>
							<div class="settings-panel-actions">
								<button type="button" class="settings-btn" data-settings-label="添加 SSH 设备" :disabled="deviceBusy" @click="startDeviceForm()">添加设备</button>
							</div>
						</header>

						<div class="settings-section" data-settings-label="SSH 设备">
							<div v-for="host in hostRows" :key="host.alias" class="settings-device" :data-settings-label="host.alias">
								<div class="settings-device-copy">
									<span class="settings-device-name">{{ host.alias }}</span>
									<span class="settings-device-target">
										{{ host.user ? `${host.user}@` : "" }}{{ host.host }}{{ host.port ? `:${host.port}` : "" }}
									</span>
									<span v-if="host.profile" class="settings-device-meta">
										{{ host.profile.os || host.profile.kernel || "未知" }} · {{ host.profile.user || "" }}
									</span>
									<span v-if="hostTestText[host.alias]" class="settings-device-test">{{ hostTestText[host.alias] }}</span>
								</div>
								<span
									class="settings-device-state"
									:class="{ ok: host.status && !host.status.error, bad: host.status?.error }"
									:title="deviceStateTitle(host)"
								>
									{{ deviceState(host) }}
								</span>
								<div class="settings-device-actions">
									<button type="button" class="settings-icon-btn" title="测试连接" :disabled="Boolean(hostTesting)" @click="testHostAlias(host)">
										<svg viewBox="0 0 16 16" aria-hidden="true"><path d="M3 8.5l3 3 7-7" /></svg>
									</button>
									<button type="button" class="settings-icon-btn" title="编辑设备" @click="startDeviceForm(host)">
										<svg viewBox="0 0 16 16" aria-hidden="true"><path d="M11.2 2.8l2 2L6 12H4v-2z" /></svg>
									</button>
									<button type="button" class="settings-icon-btn danger" title="移除设备" @click="removeHostAlias(host)">
										<svg viewBox="0 0 16 16" aria-hidden="true"><path d="M3 4.5h10M6.5 4.5V2.5h3v2M4.8 4.5l.6 9h5.2l.6-9" /></svg>
									</button>
								</div>
							</div>
							<p v-if="!hostRows.length" class="settings-empty">还没有 SSH 设备。添加一个即可在另一台机器上运行对话。</p>
						</div>

						<div v-if="deviceForm" class="settings-section settings-device-form">
							<div class="settings-section-head">
								<h2 class="settings-form-title">{{ deviceForm === "new" ? "新建设备" : `编辑 ${deviceForm}` }}</h2>
							</div>
							<div class="settings-form-grid">
								<label class="settings-field">
									<span>名称</span>
									<input v-model="deviceDraft.alias" type="text" spellcheck="false" placeholder="router" />
								</label>
								<label class="settings-field">
									<span>主机</span>
									<input v-model="deviceDraft.host" type="text" spellcheck="false" placeholder="192.168.1.1" />
								</label>
								<label class="settings-field">
									<span>用户</span>
									<input v-model="deviceDraft.user" type="text" spellcheck="false" placeholder="root" />
								</label>
								<label class="settings-field">
									<span>端口</span>
									<input v-model="deviceDraft.port" type="text" inputmode="numeric" placeholder="22" />
								</label>
								<label class="settings-field settings-span-2">
									<span>身份文件</span>
									<input v-model="deviceDraft.identity" type="text" spellcheck="false" placeholder="~/.ssh/id_ed25519（留空使用 ssh-agent）" />
								</label>
								<label class="settings-field settings-span-2">
									<span>密码<template v-if="deviceHasPassword">（已保存——留空则保留）</template></span>
									<input v-model="deviceDraft.password" type="password" autocomplete="new-password" :placeholder="deviceHasPassword ? '已保存' : '没有密钥时可选'" />
								</label>
								<label class="settings-field settings-span-2">
									<span>代理跳转</span>
									<input v-model="deviceDraft.proxyJump" type="text" spellcheck="false" placeholder="可选" />
								</label>
							</div>
							<p v-if="deviceStatus" class="settings-form-status" :class="{ bad: deviceBad }">{{ deviceStatus }}</p>
							<div class="settings-form-actions">
								<button v-if="deviceForm !== 'new'" type="button" class="settings-btn danger" :disabled="deviceBusy" @click="removeDevice()">移除</button>
								<button v-if="deviceHasPassword" type="button" class="settings-btn ghost" :disabled="deviceBusy" @click="clearDevicePassword()">清除密码</button>
								<span class="settings-grow"></span>
								<button type="button" class="settings-btn ghost" :disabled="deviceBusy" @click="deviceForm = null">取消</button>
								<button type="button" class="settings-btn ghost" :disabled="deviceBusy" @click="testDevice()">测试</button>
								<button type="button" class="settings-btn primary" :disabled="deviceBusy" @click="saveDevice()">保存</button>
							</div>
						</div>
					</section>

					<section v-else-if="settingsTab === 'about'" class="settings-panel">
						<header class="settings-panel-head">
							<div>
								<h1>关于</h1>
								<p>此页面正在运行的内容以及文件保存位置。</p>
							</div>
						</header>
						<div class="settings-section" data-settings-label="版本">
							<div class="settings-about-row"><span>版本</span><strong>{{ state.version || "dev" }}</strong></div>
							<div class="settings-about-row" v-if="state.update?.current"><span>提交</span><code>{{ state.update.current }}</code></div>
							<div class="settings-about-row" v-if="state.update?.outOfDate">
								<span>更新</span>
								<strong>
									<a href="#" @click.prevent="doUpdate" :class="{ 'update-busy': updateBusy }">
										{{ updateBusy ? "更新中…" : `→ ${state.update.latest}` }}
									</a>
								</strong>
							</div>
							<div class="settings-about-row"><span>机器</span><strong>{{ state.machine?.label || "未知" }}</strong></div>
							<div class="settings-about-row"><span>主机</span><strong>{{ state.machine?.host || "未知" }}</strong></div>
						</div>
						<div class="settings-section" data-settings-label="路径">
							<div class="settings-about-row"><span>Agent 目录</span><code>{{ state.paths?.agent || "—" }}</code></div>
							<div class="settings-about-row"><span>models.json</span><code>{{ state.paths?.models || "—" }}</code></div>
							<div class="settings-about-row"><span>会话</span><code>{{ state.paths?.sessions || "—" }}</code></div>
							<div class="settings-about-row"><span>当前会话</span><code>{{ state.paths?.session || currentFile || "—" }}</code></div>
						</div>
					</section>

					<section v-else-if="settingsTab === 'sync'" class="settings-panel">
						<header class="settings-panel-head">
							<div>
								<h1>同步</h1>
								<p>从 nife-modelhub 一键同步模型、图像生成、语音和音色配置。</p>
							</div>
						</header>
						<section class="mm-sync">
							<h3>远程同步 · nife-modelhub</h3>
							<p class="mm-sync-note">
								填写一次服务器地址和账号密码，之后点「同步全部」即可更新全部配置，无需手动下载、复制文件。服务器端只有一份 models.json：模型、图像生成、语音输入、文字转语音与音色全部写进本地同一个 models.json；音色与本机已有列表合并（保留本机独有音色）。
							</p>
							<p class="mm-sync-note mm-sync-note-sub">
								每次同步前自动备份当前文件；某份配置异常或无法加载时只跳过它，本地文件保持不变。
								服务器地址与账号密码仅存储在本机桥接端，不会发送到浏览器。
								<template v-if="modelhubConfig.fromEnv">当前服务器地址由环境变量 <code>NIFE_WEBUI_MODELHUB_URL</code> 指定，界面中的修改不会覆盖它。</template>
							</p>
							<div v-if="modelhubFormVisible" class="settings-form-grid">
								<label class="settings-field settings-span-2">
									<span>服务器地址</span>
									<input v-model="modelhubConfig.url" type="url" placeholder="https://models.example.com" autocomplete="off" spellcheck="false" />
								</label>
								<label class="settings-field">
									<span>账号</span>
									<input v-model="modelhubConfig.username" type="text" placeholder="alice" autocomplete="username" spellcheck="false" />
								</label>
								<label class="settings-field">
									<span>密码{{ modelhubConfig.hasPassword ? "（已保存，留空不修改）" : "" }}</span>
									<input ref="modelhubPasswordInput" v-model="modelhubConfig.password" type="password" placeholder="••••••••" autocomplete="current-password" />
								</label>
							</div>
							<div v-else class="mm-sync-account">
								<span class="ellipsis" :title="`${modelhubConfig.effectiveUrl || modelhubConfig.url} · ${modelhubConfig.username}`">
									{{ modelhubConfig.effectiveUrl || modelhubConfig.url }} · {{ modelhubConfig.username }}
								</span>
								<button type="button" class="mm-link" @click="modelhubEditing = true">修改</button>
							</div>
							<p v-if="modelhubLastSync" class="mm-sync-note mm-sync-note-sub">
								上次同步<span v-if="modelhubLastSync.version"> · v{{ modelhubLastSync.version }}</span> · {{ modelhubLastSync.at }}
							</p>
							<div class="mm-sync-actions">
								<button type="button" class="settings-btn" :disabled="modelhubBusy" @click="syncModelhub">
									{{ modelhubBusy ? "同步中…" : "同步全部" }}
								</button>
								<span v-if="modelhubFormVisible" class="mm-sync-hint">填写一次即可，之后点「同步全部」更新所有配置。</span>
							</div>
							<p v-if="modelhubError" class="mm-error" role="alert">{{ modelhubError }}</p>
							<p v-else-if="modelhubMessage" class="settings-form-status">{{ modelhubMessage }}</p>
						</section>
					</section>

					<section v-else class="settings-panel settings-models">
						<header class="settings-panel-head">
							<div>
								<h1>模型</h1>
								<p data-settings-label="models.json">
									来自以下文件的供应商和模型
									<code :title="modelManager?.path">{{ modelManager?.path || "models.json" }}</code>。
								</p>
							</div>
							<div v-if="!modelForm" class="settings-panel-actions">
								<button type="button" class="settings-btn" data-settings-label="添加模型" :disabled="modelManagerBusy" @click="startCreateModel">
									添加模型
								</button>
								<button type="button" class="settings-btn" data-settings-label="添加供应商" :disabled="modelManagerBusy" @click="startCreateProvider">
									添加供应商
								</button>
								<button type="button" class="settings-btn ghost" :disabled="modelManagerBusy" @click="loadModelManager">
									重新载入
								</button>
							</div>
						</header>

						<template v-if="modelManager">
							<p v-if="modelManager.warning" class="mm-error" role="alert">{{ modelManager.warning }}</p>

			<!-- one form at a time: a model, a new model, or a provider -->
			<template v-if="modelForm">
				<div class="mm-editor">
					<div class="mm-editor-head">
						<button type="button" class="mm-back" :disabled="modelManagerBusy" title="返回" @click="cancelModelForm">
							<svg viewBox="0 0 16 16" aria-hidden="true"><path d="M9.8 3.8l-4.2 4.2 4.2 4.2" /></svg>
						</button>
						<h3 class="mm-editor-title ellipsis">
							{{
								modelForm.mode === "create"
									? "新建模型"
									: modelForm.mode === "provider"
										? modelForm.defined
											? modelForm.provider
											: "新建供应商"
										: modelForm.name || modelForm.id
							}}
						</h3>
						<span class="mm-chip ellipsis">
							{{
								modelForm.mode === "create"
									? modelForm.provider || "供应商"
									: modelForm.mode === "provider"
										? modelForm.defined
											? "供应商"
											: "新建供应商"
										: `${modelForm.provider} · ${modelForm.id}`
							}}
						</span>
					</div>

					<div class="mm-editor-body">
						<!-- provider: everything the entry holds except its models and the key's value -->
						<template v-if="modelForm.mode === 'provider'">
							<section class="mm-section">
								<div class="mm-section-head"><h4>{{ modelForm.mode === "provider" ? "供应商" : "接口" }}</h4></div>
								<div class="mm-grid">
									<label class="mm-field">
										<span>标识</span>
										<input v-if="modelForm.defined" :value="modelForm.provider" disabled />
										<input v-else v-model.trim="modelForm.provider" spellcheck="false" placeholder="供应商标识" />
									</label>
									<label class="mm-field">
										<span>名称</span>
										<input v-model="modelForm.name" maxlength="200" placeholder="显示名称" />
									</label>
									<label class="mm-field mm-span-2">
										<span>Base URL <em>未单独设置时由所有模型共用</em></span>
										<input v-model.trim="modelForm.baseUrl" spellcheck="false" placeholder="https://host/v1" />
									</label>
									<label class="mm-field">
										<span>API</span>
										<input v-model.trim="modelForm.api" list="mm-apis" spellcheck="false" placeholder="openai-completions" />
									</label>
									<label class="mm-field">
										<span>认证头 <em>将密钥作为 Authorization 发送</em></span>
										<span class="mm-switch"><input type="checkbox" v-model="modelForm.authHeader" /></span>
									</label>
									<label class="mm-field mm-span-2">
										<span>API 密钥 <em>直接填写、$ENV_VAR 或 !command</em></span>
										<input
											v-model="modelForm.apiKey"
											type="password"
											autocomplete="off"
											spellcheck="false"
											:placeholder="modelForm.hasKey ? '已存储——输入以替换' : '未存储'"
										/>
									</label>
									<label v-if="modelForm.hasKey" class="mm-check mm-span-2">
										<input type="checkbox" v-model="modelForm.clearKey" />
										<span>移除已存储的密钥</span>
									</label>
								</div>
							</section>
							<section class="mm-section">
								<div class="mm-section-head"><h4>高级</h4></div>
								<p class="mm-label">请求头</p>
								<div class="mm-kv">
									<div v-for="(header, index) in modelForm.headers" :key="index" class="mm-kv-row">
										<input v-model="header.key" placeholder="x-header" spellcheck="false" />
										<input v-model="header.value" placeholder="值" spellcheck="false" />
										<button type="button" class="mm-kv-remove" title="移除" @click="modelForm.headers.splice(index, 1)">×</button>
									</div>
									<button type="button" class="mm-add-row" @click="modelForm.headers.push({ key: '', value: '' })">+ 请求头</button>
								</div>
								<label class="mm-field mm-span-2 mm-textarea">
									<span>兼容性 <em>JSON</em></span>
									<textarea v-model="modelForm.compatText" rows="5" spellcheck="false" placeholder="{ &quot;supportsStore&quot;: true }"></textarea>
								</label>
							</section>
						</template>

						<!-- model: identity, endpoint, capabilities, pricing, then the long tail -->
						<template v-else>
							<section class="mm-section">
								<div class="mm-grid">
									<template v-if="modelForm.mode === 'create'">
										<label class="mm-field">
											<span>供应商</span>
											<input v-model.trim="modelForm.provider" list="mm-providers" spellcheck="false" placeholder="供应商标识" />
										</label>
										<label class="mm-field">
											<span>模型标识</span>
											<input v-model.trim="modelForm.id" maxlength="200" spellcheck="false" placeholder="发送给 API 的 id" />
										</label>
									</template>
									<label class="mm-field mm-span-2">
										<span>名称</span>
										<input v-model="modelForm.name" maxlength="200" :placeholder="modelForm.id || '显示名称'" />
									</label>
									<template v-if="modelFormEndpoint">
										<label class="mm-field mm-span-2">
											<span>Base URL <em>留空则继承供应商</em></span>
											<input
												v-model.trim="modelForm.baseUrl"
												spellcheck="false"
												:placeholder="modelForm.inheritedEndpoint || 'https://host/v1'"
											/>
										</label>
										<label class="mm-field">
											<span>API</span>
											<input v-model.trim="modelForm.api" list="mm-apis" spellcheck="false" placeholder="继承" />
										</label>
										<label v-if="modelFormNeedsEndpoint" class="mm-field">
											<span>API 密钥 <em>存储在新的供应商上</em></span>
											<input v-model="modelForm.apiKey" spellcheck="false" placeholder="sk-… 或 $ENV_VAR" />
										</label>
									</template>
								</div>
								<p v-if="!modelFormEndpoint && modelForm.mode === 'edit'" class="mm-note">
									modelOverrides 条目没有自己的接口——它使用所属供应商的接口。
									<button type="button" class="mm-link" @click="startEditProvider(modelForm.provider)">
										编辑 {{ modelForm.provider }}
									</button>
								</p>
							</section>
							<section class="mm-section">
								<div class="mm-section-head"><h4>能力</h4></div>
								<div class="mm-grid">
									<label class="mm-field">
										<span>上下文窗口</span>
										<input v-model="modelForm.contextWindow" type="number" min="1" step="1" />
									</label>
									<label class="mm-field">
										<span>最大输出 token</span>
										<input v-model="modelForm.maxTokens" type="number" min="1" step="1" />
									</label>
									<label class="mm-check">
										<input type="checkbox" v-model="modelForm.reasoning" />
										<span>推理模型</span>
									</label>
									<div class="mm-checks">
										<span class="mm-label">输入</span>
										<label class="mm-check"><input type="checkbox" checked disabled /><span>文本</span></label>
										<label class="mm-check"><input type="checkbox" value="image" v-model="modelForm.input" /><span>图像</span></label>
									</div>
								</div>
							</section>

							<section class="mm-section">
								<div class="mm-section-head"><h4>定价</h4><span class="mm-hint">每 100 万 token</span></div>
								<div class="mm-grid mm-grid-4">
									<label class="mm-field"><span>输入</span><input v-model="modelForm.cost.input" type="number" min="0" step="any" /></label>
									<label class="mm-field"><span>输出</span><input v-model="modelForm.cost.output" type="number" min="0" step="any" /></label>
									<label class="mm-field"><span>缓存读取</span><input v-model="modelForm.cost.cacheRead" type="number" min="0" step="any" /></label>
									<label class="mm-field"><span>缓存写入</span><input v-model="modelForm.cost.cacheWrite" type="number" min="0" step="any" /></label>
								</div>
								<div v-if="modelForm.tiers.length > 0" class="mm-tiers">
									<div class="mm-tier mm-tier-head">
										<span>超过 token</span><span>输入</span><span>输出</span><span>缓存读取</span><span>缓存写入</span><span></span>
									</div>
									<div v-for="(tier, index) in modelForm.tiers" :key="index" class="mm-tier">
										<input v-model="tier.inputTokensAbove" type="number" min="1" step="1" />
										<input v-model="tier.input" type="number" min="0" step="any" />
										<input v-model="tier.output" type="number" min="0" step="any" />
										<input v-model="tier.cacheRead" type="number" min="0" step="any" />
										<input v-model="tier.cacheWrite" type="number" min="0" step="any" />
										<button type="button" class="mm-kv-remove" title="移除档位" @click="modelForm.tiers.splice(index, 1)">×</button>
									</div>
								</div>
								<button
									type="button"
									class="mm-add-row"
									@click="modelForm.tiers.push({ inputTokensAbove: 200000, input: 0, output: 0, cacheRead: 0, cacheWrite: 0 })"
								>
									+ 定价档位
								</button>
							</section>

							<section class="mm-section">
								<details class="mm-advanced" :open="modelFormBlockCount > 0">
									<summary>
										<h4>高级</h4>
										<span class="mm-hint">已配置 {{ modelFormBlockCount }} 项</span>
									</summary>
									<div class="mm-adv-body">
										<p class="mm-label">思考级别 <em>要展示的值，<code>null</code> 表示隐藏</em></p>
										<div class="mm-grid mm-grid-7">
											<label v-for="level in THINKING_LEVELS" :key="level" class="mm-field mm-field-tiny">
												<span>{{ level }}</span>
												<input v-model="modelForm.levels[level]" spellcheck="false" placeholder="—" />
											</label>
										</div>
										<p class="mm-label">输入限制</p>
										<div class="mm-grid mm-grid-4">
											<label class="mm-field"><span>请求字节数</span><input v-model="modelForm.limits.maxRequestBytes" type="number" min="1" step="1" /></label>
											<label class="mm-field"><span>图片数 / 消息</span><input v-model="modelForm.limits.maxPerMessage" type="number" min="1" step="1" /></label>
											<label class="mm-field"><span>图片数 / 请求</span><input v-model="modelForm.limits.maxPerRequest" type="number" min="1" step="1" /></label>
											<label class="mm-field"><span>缩放宽度</span><input v-model="modelForm.limits.maxWidth" type="number" min="1" step="1" /></label>
											<label class="mm-field"><span>缩放高度</span><input v-model="modelForm.limits.maxHeight" type="number" min="1" step="1" /></label>
											<label class="mm-field"><span>缩放字节数</span><input v-model="modelForm.limits.maxBytes" type="number" min="1" step="1" /></label>
											<label class="mm-field"><span>JPEG 质量</span><input v-model="modelForm.limits.jpegQuality" type="number" min="1" max="100" step="1" /></label>
										</div>
										<p class="mm-label">提示词缓存</p>
										<div class="mm-grid mm-grid-4">
											<label class="mm-field"><span>短（分钟）</span><input v-model="modelForm.promptCache.short" type="number" min="1" step="any" /></label>
											<label class="mm-field"><span>长（分钟）</span><input v-model="modelForm.promptCache.long" type="number" min="1" step="any" /></label>
										</div>
										<p class="mm-label">请求头</p>
										<div class="mm-kv">
											<div v-for="(header, index) in modelForm.headers" :key="index" class="mm-kv-row">
												<input v-model="header.key" placeholder="x-header" spellcheck="false" />
												<input v-model="header.value" placeholder="值" spellcheck="false" />
												<button type="button" class="mm-kv-remove" title="移除" @click="modelForm.headers.splice(index, 1)">×</button>
											</div>
											<button type="button" class="mm-add-row" @click="modelForm.headers.push({ key: '', value: '' })">+ 请求头</button>
										</div>
										<label class="mm-field mm-textarea">
											<span>兼容性 <em>JSON</em></span>
											<textarea v-model="modelForm.compatText" rows="5" spellcheck="false" placeholder="{ &quot;supportsStore&quot;: true }"></textarea>
										</label>
										<label class="mm-field mm-textarea">
											<span>采样参数 <em>JSON</em></span>
											<textarea v-model="modelForm.samplingText" rows="4" spellcheck="false" placeholder="{ &quot;temperature&quot;: 0.7 }"></textarea>
										</label>
										<label class="mm-field mm-textarea">
											<span>按思考级别的采样参数 <em>JSON，按级别键控</em></span>
											<textarea v-model="modelForm.samplingLevelText" rows="4" spellcheck="false" placeholder="{ &quot;high&quot;: { &quot;temperature&quot;: 1 } }"></textarea>
										</label>
									</div>
								</details>
							</section>
						</template>
					</div>

					<p v-if="modelFormError" class="mm-error" role="alert">{{ modelFormError }}</p>
					<footer class="mm-actions">
						<span class="mm-save-state" :class="{ dirty: modelFormDirty }">
							{{
								modelForm.mode === "create" || (modelForm.mode === "provider" && !modelForm.defined)
									? "尚未保存"
									: modelFormDirty
										? "有未保存的改动"
										: "已保存"
							}}
						</span>
						<span class="settings-grow"></span>
						<button type="button" class="mm-secondary" :disabled="modelManagerBusy" @click="cancelModelForm">取消</button>
						<button
							type="button"
							class="mm-primary"
							:disabled="modelManagerBusy || !modelManager.writable || (modelForm.mode === 'edit' && !modelFormDirty) || (modelForm.mode === 'provider' && modelForm.defined && !modelFormDirty)"
							@click="saveModelForm"
						>
							{{ modelManagerBusy ? "保存中…" : modelForm.mode === "create" ? "添加模型" : "保存" }}
						</button>
					</footer>
				</div>
			</template>

			<!-- the catalog: a provider rail on the left, the rows of the selected providers on the right -->
			<template v-else>
				<div class="mm-body">
					<aside class="mm-rail">
						<button
							type="button"
							class="mm-rail-row"
							:class="{ active: !modelProviderFilter }"
							@click="modelProviderFilter = ''"
						>
							<span class="mm-rail-name">全部模型</span>
							<span class="mm-rail-count">{{ modelManager.models.length }}</span>
						</button>
						<button
							v-for="provider in modelProviderRows"
							:key="provider.id"
							type="button"
							class="mm-rail-row"
							:class="{ active: modelProviderFilter === provider.id }"
							:title="provider.defined ? provider.id : `${provider.id} — 由扩展注册`"
							@click="modelProviderFilter = modelProviderFilter === provider.id ? '' : provider.id"
						>
							<span class="mm-rail-name ellipsis">{{ provider.id }}</span>
							<span v-if="!provider.defined" class="mm-rail-ext">扩展</span>
							<span class="mm-rail-count">{{ provider.rows }}</span>
						</button>
					</aside>

					<section class="mm-main">
						<div class="mm-toolbar">
							<input v-model="modelFilter" class="mm-filter" placeholder="筛选模型" />
							<span class="mm-toolbar-count">{{ visibleModels.length }} / {{ modelManager.models.length }}</span>
						</div>

						<p v-if="modelManagerError" class="mm-error" role="alert">{{ modelManagerError }}</p>

						<div class="mm-rows">
							<div v-for="group in modelGroups" :key="group.provider" class="mm-group">
								<div class="mm-group-head" :data-settings-label="group.provider">
									<span class="mm-group-label">供应商</span>
									<p class="mm-group-name ellipsis" :title="group.provider">{{ group.provider }}</p>
									<p class="mm-group-url ellipsis" :title="group.info?.entry?.baseUrl">
										{{ group.info?.entry?.baseUrl || "无接口" }}
									</p>
									<button
										v-if="group.info?.defined"
										type="button"
										class="mm-group-edit"
										@click="startEditProvider(group.info)"
									>
										编辑
									</button>
									<span v-else class="mm-group-ext">扩展</span>
								</div>
							<div
								v-for="row in group.rows"
								:key="`${row.provider}/${row.id}`"
								class="mm-row"
								:class="{ current: row.current }"
								:data-settings-label="row.name || row.id"
							>
								<template v-if="modelDelete && modelDelete.provider === row.provider && modelDelete.id === row.id">
									<p class="mm-row-confirm">删除“{{ modelDelete.name }}”？</p>
									<div class="mm-row-actions">
										<button type="button" class="mm-secondary" :disabled="modelManagerBusy" @click="modelDelete = null">取消</button>
										<button type="button" class="mm-danger" :disabled="modelManagerBusy" @click="confirmDeleteModel">
											{{ modelManagerBusy ? "删除中…" : "删除" }}
										</button>
									</div>
								</template>
								<template v-else>
									<button type="button" class="mm-row-main" @click="startEditModel(row)">
										<span class="mm-row-line">
											<span class="mm-row-name ellipsis">{{ row.name || row.id }}</span>
											<span v-if="row.current" class="mm-tag current">当前</span>
											<span v-if="row.source === 'overrides'" class="mm-tag" title="作为 modelOverrides 条目存储">覆盖</span>
											<span v-if="!row.available" class="mm-tag warn" title="此供应商还没有凭据">无密钥</span>
											<span
												v-if="row.blocks.length > 0"
												class="mm-tag"
												:title="`还设置了 ${row.blocks.join(', ')}`"
											>
												{{ row.blocks.length }} 项高级
											</span>
										</span>
										<span class="mm-row-line mm-row-sub">
											<span class="mm-row-mono ellipsis">{{ row.id }}</span>
											<span class="mm-row-mono">{{ compact(row.contextWindow) }} ctx · {{ compact(row.maxTokens) }} 输出</span>
											<span class="mm-row-mono ellipsis">{{ row.endpoint || "无接口" }}</span>
										</span>
									</button>
									<div class="mm-row-actions">
										<button type="button" class="mm-icon" title="编辑此模型" @click="startEditModel(row)">
											<svg viewBox="0 0 16 16" aria-hidden="true">
												<path d="M11.2 2.3l2.5 2.5-8 8-3.4.9.9-3.4 8-8z" />
												<path d="M9.6 4l2.4 2.4" />
											</svg>
										</button>
										<button
											type="button"
											class="mm-icon"
											:disabled="row.source === 'none'"
											:title="row.source === 'none' ? 'models.json 中没有可删除的项' : '删除此模型'"
											@click="askDeleteModel(row)"
										>
											<svg viewBox="0 0 16 16" aria-hidden="true">
												<path d="M3.5 4.5h9M6.5 4.5V3h3v1.5M5 4.5l.5 8h5l.5-8" />
											</svg>
										</button>
									</div>
								</template>
							</div>
							</div>
							<p v-if="visibleModels.length === 0" class="mm-empty">没有模型</p>
						</div>
					</section>
				</div>
				<datalist id="mm-apis">
					<option v-for="name in COMMON_APIS" :key="name" :value="name" />
				</datalist>
				<datalist id="mm-providers">
					<option v-for="provider in modelProviderRows" :key="provider.id" :value="provider.id" />
				</datalist>
			</template>
						</template>
						<p v-else class="settings-loading">{{ modelManagerError || "正在载入模型…" }}</p>
					</section>
				</div>
			</main>
		</div>
	</div>
	</Teleport>
	<!-- The material folder folds out from the right edge and gathers the intermediate pictures.
	     It teleports to body itself, so it sits here beside the viewer overlay. -->
	<MaterialDrawer :items="materialItems" :open="materialOpen" @close="materialOpen = false" />
	<!-- One overlay for every picture in the transcript: prompt attachments, answer blocks and tool
	     results (an MCP image generator) all hand their block to image-viewer.js. -->
	<Teleport to="body">
		<div v-if="viewerImage" class="image-viewer" @click="closeViewer()">
			<img :src="dataUrl(viewerImage)" alt="" />
		</div>
	</Teleport>
	</div>
</template>
