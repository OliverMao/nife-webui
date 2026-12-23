import { VoiceClient, startCapture } from "./voice.js";
import { isInterruption, speechCandidate } from "./speech-guard.js";

// Retain one second locally. After a barge-in keep recording while the voice-input session opens.
// Transfer the same device to VoiceClient so there's no second permission prompt or capture gap.
export async function monitorSpeech(sampleRate, onSpeech, capture = startCapture, playback) {
	let sink;
	let chunks = [];
	let triggered = false;
	const stream = await capture({
		sampleRate,
		onChunk(bytes) {
			if (sink) return sink.onChunk(bytes);
			chunks.push(bytes);
			if (chunks.length > (triggered ? 50 : 5)) chunks.shift();
			if (!triggered && speechCandidate(bytes, sampleRate, playback)) {
				triggered = true;
				onSpeech();
			}
		},
		onLevel(level) {
			sink?.onLevel(level);
		},
	});
	return {
		sampleRate,
		begin() {
			// Ignore ambient audio from the previous answer on a normal handover.
			if (!triggered) chunks = [];
			triggered = true;
		},
		connect(handlers) {
			sink = handlers;
			for (const bytes of chunks) sink.onChunk(bytes);
			chunks = [];
		},
		stop: () => stream.stop(),
	};
}

// State is owned by the page. Only this controller opens the Agent microphone. An active
// recognizer owns its audio until finalization, even if the previous task settles meanwhile.
export function createAgentVoice(state, {
	busy, canInterrupt, delay, submit, silence, error, join,
	playback, echoGuard, makeClient = h => new VoiceClient(h), captureMic = startCapture,
}) {
	let client = null;
	let monitor = null;
	let generation = 0;
	let sampleRate = 16000;
	let timer;
	let probeTimer;
	let lastActivity = 0;
	let noise = 0.006;
	let probing = false;

	function cancelTimers() {
		clearTimeout(timer);
		clearTimeout(probeTimer);
		state.deadline = 0;
	}

	function release() {
		generation++;
		cancelTimers();
		probing = false;
		const old = client;
		client = null;
		void old?.cancel();
		void monitor?.stop();
		monitor = null;
		state.level = 0;
		state.caption = "";
		state.phase = "idle";
	}

	function hangup() {
		state.active = false;
		state.muted = false;
		release();
		silence();
	}

	function fail(message) {
		hangup();
		error(message);
	}

	// An acoustic candidate borrows the same buffered microphone, but remains invisible:
	// never mute TTS, change the caption, or queue a message before transcription confirms speech.
	function confirm(interrupt) {
		probing = false;
		clearTimeout(probeTimer);
		if (interrupt) silence();
		state.phase = client?.state || "listening";
	}

	// Keep corrections separate from the composer's unsent text and attachments.
	// Invalidate the old recognizer before exposing an editable copy.
	function revise() {
		if (!client || !state.caption.trim()) return;
		const value = state.caption;
		release();
		state.caption = value;
		state.phase = "editing";
	}

	function pause() {
		if (!state.active || state.muted || state.phase === "editing") return;
		if (client && state.caption.trim()) revise();
		else toggleMute();
	}

	function retry() {
		if (!state.active || !["editing", "listening"].includes(state.phase)) return;
		release();
		if (!state.muted) void listen();
	}

	async function sendPhrase(phrase) {
		const ticket = generation;
		state.phase = "stopping";
		try {
			if (phrase) await submit(phrase);
		} catch (e) {
			if (ticket === generation) {
				state.caption = phrase;
				state.phase = "editing";
				error(e.message || "语音发送失败");
			}
			return;
		}
		if (ticket !== generation) return;
		state.caption = "";
		state.phase = "idle";
		sync();
	}

	function finish() {
		if (state.phase === "editing" && state.caption.trim()) return sendPhrase(state.caption.trim());
		if (!client || state.phase !== "listening" || !state.caption.trim()) return;
		const current = client;
		cancelTimers();
		state.phase = "stopping";
		void current.stop().catch(() => {
			if (current === client) fail("无法结束录音，请重试");
		});
	}

	async function listen(probe = false, tookOver = probe) {
		if (!state.active || state.muted || client) return;
		const capture = monitor;
		capture?.begin();
		monitor = null;
		const ticket = ++generation;
		probing = probe;
		state.phase = probe ? "monitor" : "starting";
		state.caption = "";
		noise = 0.006;
		lastActivity = 0;
		let committed = "";
		let partial = "";
		let checkEcho = probe ? echoGuard?.forProbe() : null;
		const checkUntil = Date.now() + 12000;
		const current = () => ticket === generation && client === session;
		function schedule() {
			if (!current()) return;
			clearTimeout(timer);
			state.deadline = 0;
			if (state.phase !== "listening" || !state.caption.trim()) return;
			state.deadline = lastActivity + delay();
			const remaining = state.deadline - Date.now();
			if (remaining <= 0) finish();
			else timer = setTimeout(schedule, remaining);
		}
		function update(raw, final) {
			if (!current()) return;
			if (!probing && Date.now() > checkUntil) checkEcho = null;
			const value = (checkEcho ?? echoGuard?.filter)?.(raw) ?? raw;
			if (probing) {
				if (!canInterrupt() || !isInterruption(value, final)) return;
				confirm(true);
			}
			if (final) {
				if (value) checkEcho = null;
				committed = join(committed, value);
				partial = "";
			} else {
				partial = value;
			}
			const next = join(committed, partial);
			if (next === state.caption) return;
			state.caption = next;
			lastActivity = Date.now();
			schedule();
		}
		function failed(message) {
			if (!current()) return;
			if (!probing) {
				if (!state.caption.trim()) return fail(message);
				revise();
				error("识别中断，请核对后发送");
				return;
			}
			// A failed check must never interrupt the answer. Leave manual takeover available.
			release();
			state.unavailable = true;
			error("暂时无法自动识别插话，仍可手动接话");
			sync();
		}
		const session = makeClient({
			onState(phase) {
				if (!current() || phase === "idle") return;
				if (!probing) state.phase = phase;
				if (phase === "listening") {
					sampleRate = session.sampleRate;
					if (probing) {
						// Some recognition servers only flush a final transcript on stop.
						probeTimer = setTimeout(() => {
							if (current() && probing) void session.stop().catch(() => failed("语音输入超时"));
						}, 4000);
					} else schedule();
				}
			},
			onPartial: value => update(value, false),
			onFinal: value => update(value, true),
			onLevel(level) {
				if (!current() || probing || state.phase !== "listening") return;
				state.level = level;
				if (level < 0.03) noise = noise * 0.97 + level * 0.03;
				// The same deadline governs transcription and acoustic activity. A slow partial
				// must never close the mic while the speaker is still talking.
				if (level >= Math.min(0.05, Math.max(0.012, noise * 2.5))) {
					lastActivity = Date.now();
					schedule();
				}
			},
			onError: failed,
			async onClosed({ confirmed = true } = {}) {
				if (!current()) return;
				if (!confirmed && !probing) return failed("等待语音输入结果超时");
				cancelTimers();
				state.level = 0;
				const phrase = probing ? "" : state.caption.trim();
				probing = false;
				client = null;
				// Playback-only commands are local. They must never cancel work or start
				// another model turn that immediately speaks again.
				const skip = tookOver && /^(?:停止朗读|暂停朗读|别读了|不用读了|别念了|stop speaking|stop reading)[。！.!]*$/i.test(phrase);
				await sendPhrase(skip ? "" : phrase);
			},
		});
		client = session;
		try {
			await session.start(capture);
		} catch (e) {
			failed(e.message || "无法打开麦克风");
		}
	}

	function interrupt() {
		if (!state.active || state.muted || !["monitor", "idle"].includes(state.phase)) return;
		// A timed-out probe has already stopped capturing. A manual takeover needs
		// a fresh microphone and must ignore the old recognizer's late result.
		if (probing && client?.state === "stopping") release();
		if (probing) return confirm(true);
		if (client) return;
		silence();
		void listen(false, true);
	}

	async function sync() {
		if (!state.active || state.muted || state.phase === "editing" || state.phase === "stopping") return;
		if (probing && !busy()) confirm(false);
		if (probing && !canInterrupt()) release();
		if (client) return;
		if (!busy()) {
			void listen();
			return;
		}
		if (!canInterrupt() || state.unavailable) {
			if (state.phase !== "idle") release();
			return;
		}
		if (state.phase === "monitor") return;
		const ticket = ++generation;
		state.phase = "monitor";
		try {
			const stream = await monitorSpeech(sampleRate, () => {
				if (ticket === generation && monitor && canInterrupt()) void listen(true);
			}, captureMic, playback);
			if (ticket !== generation) await stream.stop();
			else monitor = stream;
		} catch {
			if (ticket !== generation) return;
			state.unavailable = true;
			state.phase = "idle";
			error("无法检测插话，仍可手动接话");
		}
	}

	function start() {
		if (state.active) return;
		state.active = true;
		state.unavailable = false;
		sync();
	}

	function toggleMute() {
		if (!state.active || state.phase === "editing") return;
		state.muted = !state.muted;
		if (state.muted) release();
		else sync();
	}

	function yieldMic() {
		// Keyboard sends temporarily release voice input. The busy watcher will rearm it after playback.
		if (client && !state.caption) release();
	}

	return { start, hangup, sync, interrupt, toggleMute, yieldMic, finish, revise, retry, pause };
}
