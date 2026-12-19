// The monitor never stops playback on volume alone. These inexpensive microphone checks
// decide when to request a transcript. Speech recognition makes the interruption decision.
const RATE = 8000;
const FRAME = 256; // 32 ms, about two periods even for a low voice

function downsample(samples, rate, target, scale) {
	const step = rate / target;
	const result = new Float32Array(Math.floor(samples.length / step));
	let cursor = 0;
	for (let i = 0; i < result.length; i++) {
		const end = Math.round((i + 1) * step);
		let sum = 0;
		const count = end - cursor;
		while (cursor < end) sum += samples[cursor++];
		result[i] = sum * scale / count;
	}
	return result;
}

// Prefer a short, energetic portion of the mic buffer for matching. Normalized correlation
// tolerates gain changes, polarity inversion and an unknown delay through speaker + room.
function playbackMatch(input, playback) {
	if (!playback?.samples?.length) return false;
	const rate = 4000;
	const mic = downsample(input, RATE, rate, 1);
	const ref = downsample(playback.samples, playback.rate, rate, 1);
	const width = 320;
	let start = 0;
	let energy = 0;
	for (let i = 0; i + width <= mic.length; i += 80) {
		let sum = 0;
		for (let j = 0; j < width; j++) sum += mic[i + j] ** 2;
		if (sum > energy) {
			start = i;
			energy = sum;
		}
	}
	if (!energy || ref.length < width) return false;
	let power = 0;
	for (let i = 0; i < width; i++) power += ref[i] ** 2;
	for (let i = 0; i + width <= ref.length; i++) {
		if (i > 0) power += ref[i + width - 1] ** 2 - ref[i - 1] ** 2;
		if (power < 0.0001) continue;
		let dot = 0;
		for (let j = 0; j < width; j++) dot += mic[start + j] * ref[i + j];
		if (dot * dot > 0.36 * energy * power) return true;
	}
	return false;
}

// Voiced speech has a changing harmonic structure. Test pitch periodicity in overlapping
// frames, rejecting impulses, broadband noise, steady tones and low-frequency rumble.
function voiceFrame(samples, start) {
	let power = 0;
	let diff = 0;
	let crossings = 0;
	for (let i = start; i < start + FRAME; i++) {
		const value = samples[i];
		power += value * value;
		if (i === start) continue;
		diff += (value - samples[i - 1]) ** 2;
		if ((value < 0) !== (samples[i - 1] < 0)) crossings++;
	}
	if (power < FRAME * 0.005 ** 2 || crossings < 4 || crossings > 110 || diff < power * 0.008) return false;
	let peak = 0;
	for (let lag = 18; lag <= 110; lag++) {
		let dot = 0;
		let a = 0;
		let b = 0;
		for (let i = start; i < start + FRAME - lag; i++) {
			const x = samples[i];
			const y = samples[i + lag];
			dot += x * y;
			a += x * x;
			b += y * y;
		}
		if (dot > 0 && a && b) peak = Math.max(peak, dot / Math.sqrt(a * b));
	}
	return peak > 0.48 && peak < 0.9995;
}

export function speechCandidate(bytes, sampleRate, playback) {
	const pcm = new Int16Array(bytes.buffer, bytes.byteOffset, bytes.byteLength / 2);
	const samples = downsample(pcm, sampleRate, RATE, 1 / 32768);
	let voiced = 0;
	for (let i = 0; i + FRAME <= samples.length; i += FRAME / 2) {
		if (voiceFrame(samples, i)) voiced++;
		if (voiced >= 3) return !playbackMatch(samples, playback?.());
	}
	return false;
}

function normalized(text) {
	return text.normalize("NFKC").toLowerCase().replace(/[^\p{L}\p{N}]/gu, "");
}

const TAKEOVER = /^(?:停|停下|等等|等下|等一下|慢点|打住|不对|stop|wait|pause)$/;

// Minimum edit distance to any span of the recent playback, so delayed ASR fragments
// still match when the recognizer drops punctuation, repeats a word or mishears a syllable.
function resemblesVoice(value, source) {
	if (!source || !value) return false;
	if (source.includes(value)) return true;
	if (value.length < 4 || value.length > source.length * 1.4) return false;
	const tolerance = Math.floor(value.length * 0.26);
	let previous = new Uint16Array(source.length + 1);
	let row = new Uint16Array(source.length + 1);
	for (let i = 1; i <= value.length; i++) {
		row[0] = i;
		for (let j = 1; j <= source.length; j++) {
			row[j] = Math.min(previous[j] + 1, row[j - 1] + 1, previous[j - 1] + Number(value[i - 1] !== source[j - 1]));
		}
		[previous, row] = [row, previous];
	}
	return previous.some(n => n <= tolerance);
}

// Only include audio that actually started playing. Keep the preceding sentence briefly
// because a delayed transcript can arrive after the next sentence has started.
export function createEchoGuard() {
	let history = [];
	function prune() {
		const now = Date.now();
		history = history.filter(entry => entry.until > now).slice(-4);
	}
	function end() {
		const current = history.at(-1);
		if (current && current.until === Infinity) current.until = Date.now() + 2200;
	}
	function playing(text) {
		end();
		prune();
		history.push({ text: normalized(text), until: Infinity });
	}
	// A recognizer can flush its final result several seconds after playback ends.
	// Keep references for the lifetime of that check without extending the global
	// window for the next utterance.
	function forProbe() {
		prune();
		const heard = new Set(history);
		return text => {
			for (const entry of history) heard.add(entry);
			return filter(text, [...heard]);
		};
	}
	function filter(text, reference) {
		const value = text.trim();
		if (/^(?:\[.*\]|\(.*\)|【.*】|<.*>|♪.*|字幕.*制作|thank(s| you) for watching[.!]*)$/i.test(value)) return "";
		const key = normalized(value);
		if (!key) return "";
		prune();
		const source = (reference ?? history).map(item => item.text).join("");
		if (!source) return value;
		if (source.includes(key)) return "";
		// If the ASR combined an echoed prefix with new words, submit just the new words.
		const words = Array.from(value);
		let prefix = "";
		let last = 0;
		for (let i = 0; i < Math.min(words.length, 160); i++) {
			prefix += normalized(words[i]);
			if (!source.includes(prefix)) break;
			if (prefix.length >= 4) last = i + 1;
		}
		const tail = last ? words.slice(last).join("").replace(/^[\p{P}\s]+/u, "") : value;
		// A short command after a long echo can fit inside the edit-distance tolerance.
		if (last && TAKEOVER.test(normalized(tail))) return tail;
		return resemblesVoice(key.slice(0, 256), source) ? "" : tail;
	}
	return { playing, end, filter, forProbe, clear: () => { history = []; } };
}

export function isInterruption(text, final) {
	const key = normalized(text);
	if (/^(?:嗯+|哦+|啊+|呃+|唉+|h+m+|u+h+|u+m+|music|noise|silence|applause)$/i.test(key)) return false;
	if (TAKEOVER.test(key)) return true;
	// Wait for enough context to tolerate a misheard syllable in an interim result.
	return key.length >= (final ? 2 : 4);
}
