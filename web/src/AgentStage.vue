<script setup>
import { computed, nextTick, onBeforeUnmount, ref, watch } from "vue";
import AgentOrb from "./AgentOrb.vue";
import { requestsAgentAction } from "../../extensions/voice/agent-turn.ts";

const props = defineProps({
	call: Object, config: Object, steps: Array, subtitle: Object, playbackLevel: Function,
	working: Boolean, compacting: Boolean, approval: Boolean, playing: Boolean, speaking: Boolean,
	reading: Boolean, reduceMotion: Boolean, barge: Boolean, keyboard: Boolean, online: Boolean,
	sendDelay: Number, draft: Boolean, project: String,
});
const emit = defineEmits(["start", "mute", "hangup", "interrupt", "skip", "stop", "keyboard", "history", "finish", "revise", "retry", "updateCaption", "reading", "voiceSettings"]);

const editor = ref(null);
const revising = computed(() => props.call.phase === "editing");
const actionRequested = computed(() => props.call.caption && requestsAgentAction(props.call.caption));
watch(revising, async editing => {
	if (!editing) return;
	await nextTick();
	editor.value?.focus();
});
const listening = computed(() => props.call.phase === "listening");
const canSpeak = computed(() => props.call.active && !props.call.muted &&
	["monitor", "idle"].includes(props.call.phase) && !props.compacting && !props.approval);
const missing = computed(() => props.config && !props.config.error && !props.config.voice);
const startLabel = computed(() => {
	if (!props.config) return "正在连接";
	if (props.config.error) return "重新连接";
	return missing.value ? "设置语音" : "开始对话";
});
const status = computed(() => {
	if (!props.online) return "正在重新连接";
	if (revising.value) return "核对语音 · 麦克风已暂停";
	if (props.approval) return "等待你确认";
	if (props.compacting) return "正在整理上下文";
	if (props.call.phase === "starting") return "正在打开麦克风";
	if (props.call.phase === "stopping") return "正在整理语音";
	if (listening.value) return props.call.caption ? "正在听" : "我在听";
	if (props.playing) return props.speaking ? "正在回答" : "正在准备朗读";
	if (props.working) return props.steps.length ? "正在处理" : "正在思考";
	if (props.call.muted) return "麦克风已静音";
	if (props.call.active) return "等待上一条消息";
	if (props.subtitle) return props.subtitle.role === "user" ? "你" : "Nife";
	return "今天想聊点什么？";
});
const hint = computed(() => {
	if (revising.value) return "";
	if (!props.online) return "连接恢复后可以继续";
	if (props.call.muted) return "点麦克风继续说话";
	if (props.call.phase === "starting") return "首次使用需要允许麦克风访问";
	if (listening.value && props.call.caption) return "";
	if (canSpeak.value) return props.barge && !props.call.unavailable ? "可以直接插话" : "点「我来说」接话";
	if (listening.value) return "说完稍作停顿，会自动发送";
	if (props.working || props.playing || props.approval || props.call.active) return "";
	if (props.config?.error) return "语音服务暂时不可用，可以先用键盘聊";
	if (missing.value) return "选择 Omni 语音输入模型，或用键盘直接聊";
	if (props.config && !props.config.tts && props.reading) return "当前使用文字回复";
	return "";
});

const caption = computed(() => {
	if (revising.value || (props.keyboard && !props.call.caption)) return "";
	return props.subtitle?.text?.replace(/\s+/g, " ").trim() || "";
});
const visibleCaption = computed(() => {
	const value = caption.value;
	const limit = props.keyboard ? 54 : 96;
	if (value.length <= limit) return value;
	return props.call.caption || props.working ? "…" + value.slice(-limit) : value.slice(0, limit) + "…";
});
const progress = computed(() => {
	const current = props.steps.find(s => s.status === "running");
	if (current) return "正在" + current.label;
	const failed = props.steps.filter(s => s.status === "failed").length;
	if (failed) return failed + " 个步骤未完成";
	if (props.steps.some(s => s.status === "stopped")) return "执行已停止";
	return props.steps.length ? "已完成 " + props.steps.length + " 步" : "";
});

const orbMode = computed(() => {
	if (props.approval) return "approval";
	if (props.speaking) return "speaking";
	if (props.call.muted) return "muted";
	if (listening.value) return "listening";
	if (props.working || props.playing) return "thinking";
	return "idle";
});
const orbAction = computed(() => {
	if (props.approval || props.compacting || !props.online) return "";
	if (canSpeak.value) return "接话";
	if (props.playing) return "跳过朗读";
	if (listening.value && props.call.caption) return "立即发送";
	if (props.call.active && props.call.muted) return "打开麦克风";
	return !props.call.active && props.config && props.online ? startLabel.value : "";
});
function pressOrb() {
	if (canSpeak.value) emit("interrupt");
	else if (props.playing) emit("skip");
	else if (listening.value && props.call.caption) emit("finish");
	else if (props.call.muted) emit("mute");
	else if (!props.call.active) emit("start");
}
function level() {
	return props.speaking ? props.playbackLevel() : listening.value ? props.call.level : 0;
}

const elapsed = ref("");
let timer;
watch(() => props.call.active, active => {
	clearInterval(timer);
	if (!active) return;
	const start = Date.now();
	elapsed.value = "00:00";
	timer = setInterval(() => {
		const secs = Math.floor((Date.now() - start) / 1000);
		elapsed.value = String(Math.floor(secs / 60)).padStart(2, "0") + ":" + String(secs % 60).padStart(2, "0");
	}, 1000);
}, { immediate: true });
onBeforeUnmount(() => clearInterval(timer));
</script>

<template>
	<section v-if="!keyboard || call.active || working || playing" class="stage"
		:class="{ typing: keyboard, connected: call.active, revising }" aria-label="语音对话">
		<div v-if="!keyboard || call.active" class="center">
			<div class="focus">
				<button v-if="!keyboard && !revising" class="orb" type="button" :aria-label="orbAction || status" :disabled="!orbAction" @click="pressOrb">
					<AgentOrb :level="level" :mode="orbMode" :active="call.active || playing || working" :reduced="reduceMotion" />
				</button>
				<div class="copy" :class="{ captioned: caption }">
					<h1 role="status" aria-live="polite">
						<span v-if="call.active" class="activity" :class="{ muted: call.muted || revising }"></span>
						{{ status }}
						<time v-if="call.active" aria-hidden="true">{{ elapsed }}</time>
					</h1>
					<textarea v-if="revising" ref="editor" class="correction" rows="3" aria-label="修改这句话"
						:value="call.caption" @input="$emit('updateCaption', $event.target.value)"
						@keydown.enter.exact="event => { if (!event.isComposing) { event.preventDefault(); if (online) $emit('finish'); } }"></textarea>
					<button v-else-if="caption" class="caption" type="button" dir="auto" title="查看完整对话" @click="!call.caption && $emit('history')" :disabled="!!call.caption">{{ visibleCaption }}</button>
					<p v-if="hint && !keyboard" class="hint">{{ hint }}</p>
					<div v-if="revising || (listening && call.caption)" class="phrase-actions">
						<span v-if="actionRequested" class="tool-flag">可用工具</span>
						<button type="button" :disabled="!online" @click="$emit('retry')">重说</button>
						<button v-if="!revising" type="button" @click="$emit('revise')">修改</button>
						<button type="button" class="finish" :disabled="!call.caption.trim() || !online" @click="$emit('finish')">
							<svg v-if="!revising" viewBox="0 0 20 20"><circle cx="10" cy="10" r="8"/><circle v-if="call.deadline" :key="call.deadline" cx="10" cy="10" r="8" pathLength="1" :style="{ animationDuration: sendDelay + 'ms' }"/></svg>
							{{ revising ? "发送" : "立即发送" }}
						</button>
					</div>
				</div>
			</div>
		</div>
		<div v-if="working || (!keyboard && progress) || playing || canSpeak" class="actions">
			<button v-if="progress && !keyboard" type="button" @click="$emit('history')">
				<span v-if="project" class="project ellipsis">{{ project }}</span>{{ progress }}
				<svg viewBox="0 0 20 20"><path d="m8 5 5 5-5 5"/></svg>
			</button>
			<button v-if="canSpeak" type="button" @click="$emit('interrupt')">我来说</button>
			<button v-else-if="playing" type="button" @click="$emit('skip')">跳过朗读</button>
			<button v-if="working" type="button" @click="$emit('stop')">{{ steps.length ? "停止任务" : "停止生成" }}</button>
		</div>
		<div v-if="!keyboard || call.active" class="dock">
			<button v-if="call.active" v-show="!revising" type="button" class="side" :class="{ muted: call.muted }" :aria-pressed="call.muted" :disabled="!online && call.muted"
				:title="call.muted ? '取消静音' : '麦克风静音'" :aria-label="call.muted ? '取消静音' : '麦克风静音'" @click="$emit('mute')">
				<svg viewBox="0 0 24 24"><rect x="9" y="2.5" width="6" height="12.5" rx="3"/><path d="M5 11a7 7 0 0 0 14 0m-7 7v3m-3 0h6"/><path v-if="call.muted" d="M3 3l18 18"/></svg>
			</button>
			<button v-else type="button" class="side" :aria-pressed="reading && config?.tts === true"
				:title="!config?.tts ? '设置语音朗读' : reading ? '关闭朗读' : '开启朗读'"
				:aria-label="!config?.tts ? '设置语音朗读' : reading ? '关闭朗读' : '开启朗读'"
				@click="$emit(config?.tts ? 'reading' : 'voiceSettings')">
				<svg viewBox="0 0 24 24"><path d="M3 9h4l5-4v14l-5-4H3z"/><path v-if="reading && config?.tts" d="M16 8.5a5 5 0 0 1 0 7m3-10a9 9 0 0 1 0 13"/><path v-else d="m16 10 5 5m0-5-5 5"/></svg>
			</button>
			<button v-if="call.active" type="button" class="primary hangup" aria-label="结束通话" title="结束通话，后台任务继续（Esc）" @click="$emit('hangup')">
				<svg viewBox="0 0 24 24"><path d="M2 13q10-10 20 0v3h-5l-1-4q-4-2-8 0l-1 4H2z"/></svg><span v-if="!keyboard">结束通话</span>
			</button>
			<button v-else type="button" class="primary" :disabled="!online || !config || compacting" @click="$emit('start')">
				<svg viewBox="0 0 24 24"><path d="M3 10v4m4-9v14m5-16v18m5-14v10m4-7v4"/></svg>
				{{ startLabel }}
			</button>
			<button v-if="!keyboard && !revising" type="button" class="side" aria-label="键盘输入"
				title="键盘输入" @click="$emit('keyboard')">
				<svg viewBox="0 0 24 24"><rect x="2" y="5" width="20" height="14" rx="3"/><path d="M6 9h.1M10 9h.1M14 9h.1M18 9h.1M6 12h.1M10 12h.1M14 12h.1M18 12h.1M8 15h8"/></svg>
				<span v-if="draft" class="draft"></span>
			</button>
		</div>
	</section>
</template>

<style scoped>
.stage {
	flex: 1;
	min-height: 0;
	display: flex;
	flex-direction: column;
	align-items: center;
	justify-content: center;
	padding: 0 16px clamp(32px, 8dvh, 90px);
	text-align: center;
	container-type: size;
}
.center {
	flex: 1;
	display: grid;
	width: 100%;
	min-height: 0;
	align-items: center;
	justify-items: center;
	overflow-y: auto;
	scrollbar-width: thin;
}
.focus {
	width: min(100%, 660px);
	display: flex;
	flex-direction: column;
	align-items: center;
	padding-bottom: 2vh;
}
.orb {
	position: relative;
	width: clamp(155px, min(49cqh, 70cqw), 386px);
	aspect-ratio: 1;
	padding: 0;
	border-radius: 50%;
	flex: none;
	transition: transform 350ms ease;
}
.orb::before {
	content: "";
	position: absolute;
	inset: 9%;
	border-radius: 50%;
	z-index: -1;
	box-shadow: -20px -30px 86px #3cb4ff38, 18px 34px 110px #4f46ff54;
}
.orb:not(:disabled):hover { transform: scale(1.035); }
.orb:not(:disabled):active { transform: scale(.965); }
.orb:disabled, .caption:disabled { cursor: default; }
.copy { margin-top: clamp(8px, 2.8cqh, 29px); min-height: 90px; width: 100%; }
h1 {
	font-size: clamp(23px, 3.5cqh, 32px);
	line-height: 1.5;
	font-weight: 500;
	margin: 0;
	display: flex;
	align-items: center;
	justify-content: center;
	gap: 9px;
	letter-spacing: .025em;
}
.activity { width: 7px; height: 7px; border-radius: 100%; background: #61e6c5; box-shadow: 0 0 13px #61e6c55c; }
.activity.muted { background: var(--muted); box-shadow: none; }
time { font: 13px/1.2 var(--mono); color: var(--muted); font-variant-numeric: tabular-nums; }
.connected h1, .captioned h1 { font-size: 15px; color: var(--muted); font-weight: 450; }
.connected:not(.typing) .copy:not(.captioned) h1 { font-size: 20px; color: var(--text); }
.caption { padding: 0; margin-top: 11px; font-size: clamp(18px, 3.1cqh, 25px); line-height: 1.67; letter-spacing: .025em; overflow-wrap: anywhere; white-space: normal; }
.hint { font-size: 14px; color: var(--muted); margin: 11px 0 0; }
.correction {
	display: block;
	width: 100%;
	margin: 14px auto 0;
	border-radius: 14px;
	border: 1px solid var(--line);
	background: var(--agent-control);
	font: inherit;
	color: var(--text);
	padding: 12px 16px;
	resize: vertical;
	max-height: 30dvh;
}
.correction:focus { outline: 1px solid var(--accent); }
.phrase-actions { display: flex; align-items: center; justify-content: center; margin-top: 10px; flex-wrap: wrap; }
.phrase-actions button { padding: 6px 11px; color: var(--muted); border-radius: 20px; font-size: 14px; }
.phrase-actions button:hover { color: var(--text); background: var(--agent-hover); }
.phrase-actions .finish { display: inline-flex; align-items: center; gap: 6px; color: var(--text); background: var(--agent-control); }
.finish:disabled { opacity: .5; cursor: default; }
.tool-flag { color: var(--accent); font-size: 12px; margin-right: 6px; }
.finish svg { width: 18px; height: 18px; transform: rotate(-90deg); stroke-width: 2; }
.finish circle:first-child { opacity: .25; }
.finish circle + circle { stroke: var(--text); stroke-dasharray: 1; animation: count linear forwards; }
@keyframes count { to { stroke-dashoffset: 1; } }
.dock, .actions, .dock button, .actions button {
	display: flex;
	align-items: center;
	justify-content: center;
	flex: none;
}
.actions { flex-wrap: wrap; margin: 0 0 17px; }
.actions button { font-size: 13px; color: var(--muted); padding: 7px 11px; border-radius: 22px; gap: 5px; }
.actions svg { width: 14px; height: 14px; }
.actions button:hover { color: var(--text); background: var(--agent-hover); }
.project { max-width: 124px; margin-right: 5px; }
.dock { gap: clamp(12px, 2vw, 20px); }
.dock button {
	position: relative;
	height: 56px;
	border-radius: 50px;
	transition: transform .18s, background .2s, box-shadow .2s;
}
.dock svg { width: 22px; height: 22px; stroke-width: 1.7; }
.dock button:not(:disabled):hover { transform: translateY(-2px); }
.dock button:not(:disabled):active { transform: scale(.96); }
.dock button:disabled { cursor: default; opacity: .65; }
.side {
	width: 56px;
	background: var(--agent-control);
	border: 1px solid var(--agent-edge);
	color: var(--text);
	box-shadow: inset 0 1px rgb(255 255 255 / 4%);
}
.side:hover, .side[aria-expanded=true], .side.muted { background: var(--agent-hover); }
.side.muted { color: var(--error); }
.primary {
	min-width: 166px;
	gap: 11px;
	font-size: 16px;
	font-weight: 600;
	color: var(--bg);
	background: var(--text);
	box-shadow: 0 6px 28px rgb(0 0 0 / 10%);
}
.primary svg { stroke-width: 2.2; }
.hangup { background: #eb535c; color: white; }
.draft { position: absolute; width: 7px; height: 7px; background: var(--accent); border-radius: 50%; top: 6px; right: 5px; }
/* A live call stays accessible above the regular text composer. */
.typing {
	flex: none;
	container-type: inline-size;
	width: min(calc(100% - 28px), 860px);
	margin: 0 auto 10px;
	padding: 0;
	flex-direction: row;
	gap: 8px;
	flex-wrap: wrap;
	justify-content: flex-end;
}
.typing .center { flex: 1 1 154px; justify-items: start; }
.typing .focus { padding: 0; width: 100%; }
.typing .copy { margin: 0; min-height: 0; }
.typing .copy h1 { font-size: 13px; justify-content: flex-start; color: var(--muted); }
.typing .caption { display: block; text-align: left; margin-top: 4px; font-size: 14px; }
.typing .phrase-actions { justify-content: flex-start; margin-top: 4px; }
.typing .phrase-actions button { font-size: 13px; padding: 5px 8px; }
.typing .actions { margin: 0; }
.typing .dock { gap: 6px; }
.typing .dock button { height: 34px; width: 34px; min-width: 0; }
.typing .dock svg { width: 17px; height: 17px; }
.typing:has(.phrase-actions) { align-items: flex-end; }
.typing:has(.phrase-actions) .center { flex-basis: 250px; }
@container (height < 540px) {
	.orb { width: min(41cqh, 58cqw); }
	.focus { padding: 0; }
	.copy { margin-top: 0; min-height: 60px; }
	.caption { font-size: 17px; }
	.actions { margin-bottom: 4px; }
}
@container (height < 315px) {
	.orb { width: 72px; }
	.focus { flex-direction: row; gap: 12px; justify-content: center; }
	.copy { width: auto; min-height: 0; }
	.hint { display: none; }
	.caption { font-size: 15px; margin-top: 3px; }
	.actions button { padding-block: 2px; }
}
@container (width < 480px) {
	.dock { gap: 12px; }
	.dock button { height: 50px; }
	.side { width: 50px; }
	.primary { min-width: 146px; font-size: 15px; }
	.project { display: none; }
	.caption { font-size: 18px; }
}
@media (prefers-reduced-motion: reduce) {
	.orb, .dock button { transition: none; }
	.finish circle + circle { animation: none; }
}
</style>
