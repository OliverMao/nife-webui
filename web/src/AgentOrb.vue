<script setup>
import { onBeforeUnmount, onMounted, ref, watch } from "vue";

const props = defineProps({
	level: Function,
	active: Boolean,
	reduced: Boolean,
	mode: String,
});

const surface = ref(null);
const motion = window.matchMedia("(prefers-reduced-motion: reduce)");
const { sin, cos, PI } = Math;
const CIRCLE = 2 * PI;
let frame;
let previous = 0;
let clock = 0;
let energy = 0;
let observer;
let visible = true;

function paint(ctx, time, volume) {
	const side = surface.value.width;
	const scale = side / 600;
	ctx.setTransform(scale, 0, 0, scale, side / 2, side / 2);
	ctx.clearRect(-300, -300, 600, 600);
	const breathe = 1 + sin(time * 1.1) * 0.018 + volume * 0.065;
	ctx.scale(breathe, breathe);
	const gradient = (g, stops) => {
		for (const [p, color] of stops) g.addColorStop(p, color);
		return g;
	};
	const radial = (x, y, r, stops) => gradient(ctx.createRadialGradient(x, y, 0, x, y, r), stops);
	const disc = (radius, color) => {
		ctx.beginPath();
		ctx.arc(0, 0, radius, 0, CIRCLE);
		ctx.fillStyle = color;
		ctx.fill();
	};

	// The inner surface rolls independently from the illuminated glass edge.
	ctx.save();
	ctx.beginPath();
	ctx.arc(0, 0, 250, 0, CIRCLE);
	ctx.clip();
	disc(252, radial(-98, -202, 470, [
		[0, "#b7f6ff"], [0.17, "#71cafb"], [0.43, "#437ce6"], [0.65, "#263cba"],
		[0.84, "#322599"], [1, "#9386ff"],
	]));
	ctx.rotate(-0.22 + 0.14 * sin(time * 0.53));
	const phase = time * 0.79;
	const swell = (x, offset) => sin(phase + offset + x * 0.007) * (20 + volume * 45);
	const colors = [
		["#bcf8ff", "#5bdeff", "#72acff", "#5866e4"],
		["#6fe7fc", "#bfeaff", "#c2beff", "#8c69ff"],
		["#0880dc", "#1344b0", "#2336be", "#3426ab"],
		["#4191fe", "#778fff", "#f6e4ff", "#af83ff"],
		["#255bec", "#3b59f5", "#774ff5", "#bca3ff"],
	];
	for (let i = 0; i < colors.length; i++) {
		const base = [-104, -66, -41, 66, 110][i];
		const flip = i % 2 ? -1 : 1;
		const y = (x, depth) => {
			const u = (x + 280) / 560;
			const crest = sin(PI * u) * (55 + volume * 32);
			return base + swell(x, i * 1.3) +
				crest * sin(u * 2.5 * PI + 0.55 * sin(phase + i * 1.7) + i * 0.72 + depth * 0.018) +
				(x * x / 580 - 53) * flip * 0.82 + depth;
		};
		const wave = (depth) => {
			ctx.beginPath();
			for (let x = -280; x <= 280; x += 4) ctx.lineTo(x, y(x, depth));
		};
		const stops = colors[i].map((color, index) => [index / 3, color]);
		const hue = gradient(ctx.createLinearGradient(-230, 0, 230, 0), stops);
		// Several thin translucent veils give the crest a soft edge without a canvas blur.
		for (let j = 0; j < 10; j++) {
			wave((j - 4) * 4.2);
			ctx.lineTo(280, 390);
			ctx.lineTo(-280, 390);
			ctx.closePath();
			ctx.fillStyle = hue;
			ctx.globalAlpha = 0.17;
			ctx.fill();
		}
		ctx.globalCompositeOperation = "screen";
		for (let j = 0; j < 27; j++) {
			const d = j / 26;
			wave(d * d * (68 + sin(phase + i) * 32));
			ctx.strokeStyle = hue;
			ctx.lineWidth = j < 4 ? 2 : 0.7;
			ctx.globalAlpha = (1 - d) * (i === 3 ? 0.38 : 0.18);
			ctx.stroke();
		}
		ctx.globalCompositeOperation = "source-over";
		ctx.globalAlpha = 1;
	}
	ctx.restore();

	disc(250, radial(0, -5, 265, [
		[0, "#0a206400"], [0.58, "#141d860a"], [0.77, "#00155040"], [0.9, "#13218066"],
		[0.945, "#b0dcff40"], [0.962, "#d7faffb5"], [1, "#00083175"],
	]));
	ctx.globalCompositeOperation = "screen";
	disc(250, radial(-125, -180, 256, [[0, "#bcffffbd"], [0.5, "#74eeff48"], [1, "#69fdff00"]]));
	disc(250, radial(146, 150, 196, [[0, "#ffb2f887"], [0.6, "#d95bff2a"], [1, "#ff7fec00"]]));
	disc(250, radial(-85 + 40 * sin(phase), 235, 130, [[0, "#57dfffab"], [1, "#6a9eff00"]]));
	ctx.beginPath();
	ctx.arc(0, 0, 249, 0, CIRCLE);
	ctx.strokeStyle = gradient(ctx.createLinearGradient(-178, -170, 190, 175), [
		[0, "#ffffffdb"], [0.35, "#e1ffff36"], [0.78, "#ffffff04"], [1, "#fae9ffec"],
	]);
	ctx.lineWidth = 2.2;
	ctx.stroke();
	ctx.globalCompositeOperation = "source-over";
}

function animate(now) {
	const still = motion.matches || props.reduced;
	if (!still && visible) frame = requestAnimationFrame(animate);
	const elapsed = Math.min(100, now - previous);
	if (previous && !still && elapsed < (props.active ? 32 : 50)) return;
	previous = now;
	const ctx = surface.value.getContext("2d");
	if (!ctx) return;
	const level = still ? 0 : Math.min(1, props.level() * 8);
	energy += (level - energy) * (level > energy ? 0.52 : 0.18);
	clock += elapsed * (props.mode === "thinking" ? 0.0024 : 0.001) * (1 + 1.7 * energy);
	paint(ctx, still ? 0.5 : clock, still ? 0 : energy);
}
function restart() {
	cancelAnimationFrame(frame);
	previous = 0;
	if (visible) animate(performance.now());
}
onMounted(() => {
	observer = new IntersectionObserver(([entry]) => {
		visible = entry.isIntersecting;
		restart();
	});
	observer.observe(surface.value);
	motion.addEventListener("change", restart);
	restart();
});
watch(() => props.reduced, restart);
onBeforeUnmount(() => {
	cancelAnimationFrame(frame);
	observer?.disconnect();
	motion.removeEventListener("change", restart);
});
</script>

<template>
	<canvas ref="surface" width="720" height="720" aria-hidden="true" :class="mode"></canvas>
</template>

<style scoped>
canvas { width: 100%; height: 100%; display: block; transition: filter 500ms, opacity 500ms; }
.muted { filter: saturate(.22); opacity: .72; }
.thinking { filter: hue-rotate(18deg); }
.listening { filter: hue-rotate(-14deg); }
.approval { filter: hue-rotate(174deg); }
</style>
