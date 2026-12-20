// Browser microphone capture + streaming ASR client.
//
// The microphone is captured through an AudioWorklet (ScriptProcessor fallback), converted to
// mono PCM16 at the rate the bridge asked for (16 kHz, or 24 kHz for OpenAI Realtime), and pushed in
// ~200 ms chunks to POST /api/asr/audio. Transcript events arrive over SSE on /api/asr/events as
// `partial` (current interim text) and `final` (committed utterance) messages.
import { api, base, token } from "./bridge.js";

export class VoiceError extends Error {
	constructor(message, code = 0) {
		super(message);
		this.name = "VoiceError";
		this.code = code;
	}
}

const WORKLET_SOURCE = `
class NifePcmCapture extends AudioWorkletProcessor {
	process(inputs) {
		const input = inputs[0];
		const channel = input && input[0];
		if (channel) {
			const copy = new Float32Array(channel.length);
			copy.set(channel);
			this.port.postMessage(copy, [copy.buffer]);
		}
		return true;
	}
}
registerProcessor("nife-pcm-capture", NifePcmCapture);
`;

/** Linear-interpolation resampler for the fallback where AudioContext ignores the requested rate. */
class Resampler {
	constructor(fromRate, toRate) {
		this.step = fromRate / toRate;
		this.nextPos = 0;
		this.last = null;
	}
	process(input) {
		if (!input || input.length === 0) return input;
		if (Math.abs(this.step - 1) < 1e-9) return input;
		let buffer;
		if (this.last === null) {
			buffer = input;
		} else {
			buffer = new Float32Array(input.length + 1);
			buffer[0] = this.last;
			buffer.set(input, 1);
		}
		const out = [];
		let pos = this.nextPos;
		while (pos < buffer.length - 1) {
			const index = Math.floor(pos);
			const fraction = pos - index;
			out.push(buffer[index] + (buffer[index + 1] - buffer[index]) * fraction);
			pos += this.step;
		}
		this.nextPos = pos - (buffer.length - 1);
		if (this.nextPos < 0) this.nextPos = 0;
		this.last = buffer[buffer.length - 1];
		return Float32Array.from(out);
	}
}

const BATCH_MS = 200;

/**
 * Open the microphone and return a handle whose `stop()` flushes the tail and releases the device.
 * `onChunk(Uint8Array)` receives little-endian PCM16 bytes.
 */
export async function startCapture({ sampleRate, onChunk, onLevel }) {
	if (!navigator.mediaDevices?.getUserMedia) {
		throw new VoiceError("microphone unavailable: open this page via localhost or https");
	}
	let stream;
	try {
		stream = await navigator.mediaDevices.getUserMedia({
			audio: { channelCount: 1, echoCancellation: true, noiseSuppression: true, autoGainControl: true },
			video: false,
		});
	} catch (error) {
		const name = error?.name || "";
		if (name === "NotAllowedError" || name === "SecurityError") throw new VoiceError("microphone permission was denied");
		if (name === "NotFoundError" || name === "DevicesNotFoundError") throw new VoiceError("no microphone was found");
		if (name === "NotReadableError") throw new VoiceError("the microphone is in use by another application");
		throw new VoiceError(error?.message || "could not open the microphone");
	}
	const Ctor = window.AudioContext || window.webkitAudioContext;
	if (!Ctor) {
		for (const track of stream.getTracks()) track.stop();
		throw new VoiceError("Web Audio is not supported in this browser");
	}
	let context;
	try {
		try {
			context = new Ctor({ sampleRate });
		} catch {
			context = new Ctor();
		}
		return await connectCapture(stream, context, sampleRate, onChunk, onLevel);
	} catch (error) {
		for (const track of stream.getTracks()) track.stop();
		await context?.close().catch(() => {});
		throw error;
	}
}

async function connectCapture(stream, context, sampleRate, onChunk, onLevel) {
	try {
		await context.resume?.();
	} catch {
		// the click that started us is normally enough; audio still flows once resumed
	}

	const source = context.createMediaStreamSource(stream);
	const sink = context.createGain();
	sink.gain.value = 0;
	sink.connect(context.destination);
	const resampler = new Resampler(context.sampleRate, sampleRate);
	let batches = [];
	let samples = 0;
	let energySum = 0;
	let energySamples = 0;
	let stopped = false;
	let flushed = false;
	const batchSize = Math.max(1, Math.round((sampleRate * BATCH_MS) / 1000));
	let workletUrl = "";

	function flush() {
		if (samples === 0) return;
		const bytes = new Uint8Array(samples * 2);
		const view = new DataView(bytes.buffer);
		let offset = 0;
		for (const batch of batches) {
			for (let i = 0; i < batch.length; i += 1) {
				view.setInt16(offset, batch[i], true);
				offset += 2;
			}
		}
		batches = [];
		samples = 0;
		const level = energySamples > 0 ? Math.sqrt(energySum / energySamples) : 0;
		energySum = 0;
		energySamples = 0;
		try {
			onChunk(bytes);
		} catch {
			// the client reports transport failures itself
		}
		try {
			onLevel?.(level);
		} catch {
			// level feedback is advisory only
		}
	}

	function handleFloat(input) {
		if (stopped) return;
		const resampled = resampler.process(input);
		if (!resampled || resampled.length === 0) return;
		const pcm = new Int16Array(resampled.length);
		let energy = 0;
		for (let i = 0; i < resampled.length; i += 1) {
			const raw = resampled[i];
			energy += raw * raw;
			const value = Math.max(-1, Math.min(1, raw));
			pcm[i] = value < 0 ? Math.round(value * 0x8000) : Math.round(value * 0x7fff);
		}
		energySum += energy;
		energySamples += resampled.length;
		batches.push(pcm);
		samples += pcm.length;
		if (samples >= batchSize) flush();
	}

	let node;
	try {
		workletUrl = URL.createObjectURL(new Blob([WORKLET_SOURCE], { type: "application/javascript" }));
		await context.audioWorklet.addModule(workletUrl);
		node = new AudioWorkletNode(context, "nife-pcm-capture", {
			numberOfInputs: 1,
			numberOfOutputs: 1,
			channelCount: 1,
			channelCountMode: "explicit",
		});
		node.port.onmessage = (event) => {
			if (event.data instanceof Float32Array) handleFloat(event.data);
		};
		source.connect(node);
		node.connect(sink);
	} catch {
		// Safari/older browsers without AudioWorklet: ScriptProcessor is deprecated but universal.
		node = context.createScriptProcessor(4096, 1, 1);
		node.onaudioprocess = (event) => {
			handleFloat(new Float32Array(event.inputBuffer.getChannelData(0)));
		};
		source.connect(node);
		node.connect(sink);
	} finally {
		if (workletUrl) URL.revokeObjectURL(workletUrl);
	}

	return {
		sampleRate: context.sampleRate,
		async stop() {
			if (!stopped) {
				stopped = true;
				try {
					source.disconnect();
				} catch {
					// already disconnected
				}
				try {
					node.disconnect();
				} catch {
					// already disconnected
				}
				try {
					sink.disconnect();
				} catch {
					// already disconnected
				}
				for (const track of stream.getTracks()) {
					try {
						track.stop();
					} catch {
						// already stopped
					}
				}
				try {
					await context.close();
				} catch {
					// already closed
				}
			}
			if (!flushed) {
				flushed = true;
				flush();
			}
		},
	};
}

/**
 * One recording session. Emits callbacks: onState('starting'|'listening'|'stopping'|'idle'),
 * onPartial(text), onFinal(text), onError(message) and onClosed().
 */
export class VoiceClient {
	constructor(handlers = {}) {
		this.handlers = handlers;
		this.id = "";
		this.sampleRate = 16000;
		this.capture = null;
		this.events = null;
		this.queue = Promise.resolve();
		this.state = "idle";
		this.closed = false;
		this.aborted = false;
		this.stopPromise = null;
		this.eventErrors = 0;
		this.upload = new AbortController();
		this.lastError = "";
		this.doneResolve = null;
		this.donePromise = new Promise((resolve) => {
			this.doneResolve = resolve;
		});
	}

	setState(state) {
		if (this.state === state) return;
		this.state = state;
		this.handlers.onState?.(state);
	}

	reportError(message) {
		const value = String(message || "ASR failed");
		if (value === this.lastError) return;
		this.lastError = value;
		this.handlers.onError?.(value);
	}

	async start(bufferedCapture = null) {
		this.capture = bufferedCapture;
		this.setState("starting");
		try {
			await this.begin(bufferedCapture);
		} catch (error) {
			await this.cancel();
			throw error;
		}
	}

	async begin(bufferedCapture) {
		let response;
		try {
			response = await fetch(api("asr/start"), {
				method: "POST",
				headers: { "content-type": "application/json" },
				body: "{}",
			});
		} catch {
			this.setState("idle");
			throw new VoiceError("could not reach the WebUI bridge");
		}
		if (!response.ok) {
			const message = (await response.text()).slice(0, 240) || `ASR start failed (${response.status})`;
			this.setState("idle");
			throw new VoiceError(message, response.status);
		}
		let info;
		try {
			info = await response.json();
		} catch {
			this.setState("idle");
			throw new VoiceError("bad ASR start response");
		}
		this.id = String(info.id || "");
		this.sampleRate = Number(info.sampleRate) || 16000;
		if (!this.id) {
			this.setState("idle");
			throw new VoiceError("ASR session was not created");
		}
		if (this.aborted || this.closed) {
			// Cancelled while /asr/start was still in flight: release the server session too.
			void this.remote("cancel");
			return;
		}
		try {
			this.openEvents();
			const handlers = {
				sampleRate: this.sampleRate,
				onChunk: (bytes) => this.sendChunk(bytes),
				onLevel: (level) => this.handlers.onLevel?.(level),
			};
			if (bufferedCapture) {
				// Joining a running reply can precede the first ASR negotiation. Keep the
				// buffered utterance even when the bridge asks for 24 kHz instead of 16.
				if (bufferedCapture.sampleRate !== this.sampleRate) {
					const converter = new Resampler(bufferedCapture.sampleRate, this.sampleRate);
					handlers.onChunk = bytes => {
						const pcm = new Int16Array(bytes.buffer, bytes.byteOffset, bytes.byteLength / 2);
						const converted = Int16Array.from(converter.process(pcm));
						if (converted.length) this.sendChunk(new Uint8Array(converted.buffer));
					};
				}
				bufferedCapture.connect(handlers);
			} else {
				this.capture = await startCapture(handlers);
			}
		} catch (error) {
			throw error instanceof VoiceError ? error : new VoiceError(error?.message || "could not open the microphone");
		}
		if (this.aborted || this.closed) {
			try {
				await this.capture.stop();
			} catch {
				// already stopping
			}
			void this.remote("cancel");
			this.closeEvents();
			return;
		}
		this.setState("listening");
	}

	openEvents() {
		const url = `${base}/api/asr/events?t=${encodeURIComponent(token)}&id=${encodeURIComponent(this.id)}`;
		const events = new EventSource(url);
		this.events = events;
		events.onmessage = (event) => {
			if (this.events !== events) return;
			let payload;
			try {
				payload = JSON.parse(event.data);
			} catch {
				return;
			}
			this.dispatch(payload);
		};
		events.onerror = () => {
			if (this.closed || this.state === "idle" || !this.events) return;
			if (this.events !== events) return;
			this.eventErrors += 1;
			if (events.readyState === 2 || this.eventErrors >= 5) {
				// EventSource retries forever against a 404; stop it once the stream is clearly gone.
				this.reportError("lost the ASR event stream");
				this.closeEvents();
				void this.stop().catch(() => {});
			}
		};
	}

	dispatch(payload) {
		if (this.closed || this.aborted || !payload) return;
		this.eventErrors = 0;
		switch (payload.type) {
			case "partial":
				this.handlers.onPartial?.(String(payload.text || ""));
				break;
			case "final":
				this.handlers.onFinal?.(String(payload.text || ""));
				break;
			case "error":
				this.reportError(String(payload.message || "ASR error"));
				// The bridge ends the session right after an error; release the microphone too.
				if (this.state === "listening") void this.stop().catch(() => {});
				break;
			case "done":
				this.finishEvents(true);
				// A server that ends on its own should release the microphone too, not leave it hot.
				if (this.state === "listening" || this.state === "starting") void this.stop().catch(() => {});
				break;
			default:
				break;
		}
	}

	sendChunk(bytes) {
		if (this.aborted || this.closed) return;
		this.queue = this.queue.then(async () => {
			if (this.aborted || this.closed || this.upload.signal.aborted) return;
			try {
				const response = await fetch(api(`asr/audio?id=${encodeURIComponent(this.id)}`), {
					method: "POST",
					headers: { "content-type": "application/octet-stream" },
					body: bytes,
					signal: AbortSignal.any([this.upload.signal, AbortSignal.timeout(15000)]),
				});
				if (response.status === 404) throw new Error("ASR session expired");
				if (!response.ok) throw new Error(`ASR audio rejected (${response.status})`);
			} catch (error) {
				if (this.aborted || this.upload.signal.aborted) return;
				this.upload.abort();
				this.finishEvents();
				this.reportError(error instanceof Error ? error.message : "could not send audio");
				void this.stop().catch(() => {});
			}
		});
	}

	async remote(action, keepalive = false) {
		if (!this.id) return;
		try {
			await fetch(api(`asr/${action}?id=${encodeURIComponent(this.id)}`), { method: "POST", keepalive });
		} catch {
			// the bridge's 15 s detach timer cleans up if this never arrives
		}
	}

	finishEvents(confirmed = false) {
		if (this.events) {
			try {
				this.events.close();
			} catch {
				// already closed
			}
			this.events = null;
		}
		this.doneResolve?.(confirmed);
	}

	closeEvents() {
		this.finishEvents();
	}

	async stop() {
		if (this.stopPromise) return this.stopPromise;
		if (this.state === "starting") {
			await this.cancel();
			this.handlers.onClosed?.({ confirmed: false });
			return;
		}
		this.stopPromise = (async () => {
			if (this.closed) return;
			this.setState("stopping");
			try {
				await this.capture?.stop();
			} catch {
				// device already gone
			}
			// Wait for every chunk queued by capture (including the final flush) to reach the bridge.
			await this.queue.catch(() => {});
			if (this.aborted) {
				this.finishEvents();
				this.closed = true;
				this.setState("idle");
				return;
			}
			// HTTP completion only acknowledges the request. The transcript travels over
			// a separate SSE connection, so only its done event confirms a complete turn.
			void this.remote("stop");
			let timer;
			const confirmed = await Promise.race([
				this.donePromise,
				new Promise(resolve => { timer = setTimeout(() => resolve(false), 6000); }),
			]);
			clearTimeout(timer);
			this.finishEvents();
			this.closed = true;
			this.setState("idle");
			if (!this.aborted) this.handlers.onClosed?.({ confirmed });
		})();
		return this.stopPromise;
	}

	async cancel() {
		if (this.closed) return;
		this.aborted = true;
		this.upload.abort();
		try {
			await this.capture?.stop();
		} catch {
			// already gone
		}
		void this.remote("cancel", true);
		this.closeEvents();
		this.closed = true;
		this.queue = Promise.resolve();
		this.setState("idle");
	}
}

/** Best-effort teardown for page unload: keeps the POST alive without waiting for the answer. */
export function cancelVoiceBeacon(id) {
	if (!id) return;
	try {
		fetch(api(`asr/cancel?id=${encodeURIComponent(id)}`), { method: "POST", keepalive: true }).catch(() => {});
	} catch {
		// ignore
	}
}
