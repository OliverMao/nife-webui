import { useEffect, useRef } from "react";
import { createMotion } from "./motion.js";
import timing from "./frames/timing.json";
import poster from "./art/naigai.webp";

const sources = import.meta.glob("./frames/*.webp", { eager: true, query: "?url", import: "default" });
const width = 336, height = 176;

// Speak on contact, including when a queued meal follows a yawn.
const cues = { pat: 1, fish: 8, sleep: 0, wake: 2 };

function mountPlayer(canvas, onCue) {
	let reduceMotion = false;
	const ctx = canvas.getContext("2d");
	const media = window.matchMedia("(prefers-reduced-motion: reduce)");
	const motion = createMotion();
	const sheets = new Map();
	let timer, generation = 0;
	const still = () => reduceMotion || media.matches;

	function load(clip) {
		if (!sheets.has(clip)) {
			const image = new Image();
			image.src = sources["./frames/" + clip + ".webp"];
			sheets.set(clip, image.decode().then(() => image));
		}
		return sheets.get(clip);
	}

	// Keep the last complete drawing on screen until the new sheet is decoded.
	async function play() {
		clearTimeout(timer);
		const token = ++generation;
		if (document.hidden) return;
		const clip = still() ? motion.settle() : motion.clip;
		const { columns, durations } = timing[clip];
		let sheet;
		try {
			sheet = await load(clip);
		} catch {
			if (token !== generation) return;
			sheets.delete(clip);
			canvas.classList.remove("is-ready");
			ctx.clearRect(0, 0, width, height);
			if (!still()) timer = setTimeout(() => { motion.finish(); play(); }, 1000);
			return;
		}
		if (token !== generation) return;
		let index = 0;
		function draw() {
			if (index === durations.length) {
				motion.finish();
				play();
				return;
			}
			ctx.clearRect(0, 0, width, height);
			ctx.drawImage(sheet, index % columns * width, Math.floor(index / columns) * height,
				width, height, 0, 0, width, height);
			canvas.classList.add("is-ready");
			canvas.dataset.clip = clip;
			if (still()) return;
			if (index === cues[clip]) onCue(clip);
			const pause = clip === "idle" && index === 0 ? Math.random() * 1700 : 0;
			timer = setTimeout(draw, durations[index] + pause);
			index++;
		}
		draw();
	}

	function visibilityChanged() {
		if (document.hidden) motion.settle();
		play();
	}
	document.addEventListener("visibilitychange", visibilityChanged);
	media.addEventListener("change", play);
	return {
		setReduced(value) {
			reduceMotion = value;
			play();
		},
		request(action) {
			const last = motion.clip;
			const next = motion.request(action);
			if (still() && Object.hasOwn(cues, action)) onCue(action);
			if (next !== last || still()) play();
		},
		dispose() {
			generation++;
			clearTimeout(timer);
			document.removeEventListener("visibilitychange", visibilityChanged);
			media.removeEventListener("change", play);
		},
	};
}

export default function FramePlayer({ command, dragging, reduceMotion, onCue }) {
	const player = useRef(null);
	const canvas = useRef(null);
	useEffect(() => {
		const current = mountPlayer(canvas.current, onCue);
		player.current = current;
		return () => current.dispose();
	}, [onCue]);

	useEffect(() => player.current.setReduced(reduceMotion), [reduceMotion]);
	useEffect(() => {
		if (command) player.current.request(command.kind);
	}, [command]);
	useEffect(() => {
		player.current.request(dragging ? "pickup" : "release");
	}, [dragging]);

	return <canvas ref={canvas} width={width} height={height} aria-hidden="true"
		style={{ "--naigai-poster": "url(" + poster + ")" }} />;
}
