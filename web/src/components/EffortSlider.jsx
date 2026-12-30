import { useMemo, useRef, useState } from "react";

const KNOB = 12;
const BLUE = [77, 147, 248];
const VIOLET = [147, 51, 234];
const DEEP = [76, 29, 149];
const TEXT_VIOLET = [139, 92, 246];
const ENERGY_START = 1 / 3;
const ENERGY_END = 2 / 3;
const STAR_COUNT = 22;
const GOLDEN = 0.6180339887498949;

const clamp01 = (value) => (value > 0 ? (value > 1 ? 1 : value) : 0);
const mix = (from, to, t) => {
	const k = clamp01(t);
	return [0, 1, 2].map((i) => Math.round(from[i] + (to[i] - from[i]) * k));
};
const rgb = (color) => `rgb(${color[0]},${color[1]},${color[2]})`;
const hash = (index, salt) => ((Math.abs(Math.sin((index + 1) * salt) * 43758.5453) % 1) + 1) % 1;

const STARS = Array.from({ length: STAR_COUNT }, (_, i) => {
	const phase = ((i + 1) * GOLDEN) % 1;
	const spread = 1 - 0.08 + 2 * 0.08 * hash(i, 29);
	return {
		top: `${8 + hash(i, 71) * 84}%`,
		brightness: Math.round((0.5 + 0.5 * hash(i, 61)) * 100) / 100,
		duration: `${(1.5 * spread).toFixed(2)}s`,
		delay: `${(-phase * 1.5).toFixed(2)}s`,
	};
});

export default function EffortSlider({ levels, index, onChange }) {
	const track = useRef(null);
	const pointer = useRef(null);
	const [dragPct, setDragPct] = useState(null);

	const count = levels.length;
	const pct = useMemo(() => {
		if (count <= 0) return 0;
		if (count === 1) return 1;
		return Math.max(0, Math.min(count - 1, index)) / (count - 1);
	}, [count, index]);
	const shownPct = dragPct ?? pct;
	const energy = clamp01((shownPct - ENERGY_START) / (1 - ENERGY_START));

	const fillTip = useMemo(() => {
		if (shownPct <= ENERGY_START) return BLUE;
		if (shownPct <= ENERGY_END) return mix(BLUE, VIOLET, (shownPct - ENERGY_START) / (ENERGY_END - ENERGY_START));
		return mix(VIOLET, DEEP, (shownPct - ENERGY_END) / (1 - ENERGY_END));
	}, [shownPct]);
	const fillBackground = `linear-gradient(90deg, ${rgb(BLUE)}, ${rgb(fillTip)})`;

	const levelName = String(levels[index] ?? "");
	const isOff = ["off", "none", "关闭", "无"].includes(levelName.replace(/\s+/g, "").toLowerCase());
	const valueColor = isOff ? "" : rgb(mix(BLUE, TEXT_VIOLET, energy));

	const knobPos = `calc(${KNOB}px + ${shownPct} * (100% - ${KNOB * 2}px))`;
	const tickPos = (i) => `calc(${KNOB}px + ${count <= 1 ? 1 : i / (count - 1)} * (100% - ${KNOB * 2}px))`;
	const visibleStars = STARS.slice(0, Math.round(energy * STAR_COUNT));

	const pctFromEvent = (event) => {
		const node = track.current;
		if (!node) return 0;
		const rect = node.getBoundingClientRect();
		return clamp01((event.clientX - rect.left - KNOB) / Math.max(rect.width - KNOB * 2, 1));
	};
	const nearest = (pointer) => {
		if (count <= 1) return 0;
		return Math.max(0, Math.min(count - 1, Math.round(clamp01(pointer) * (count - 1))));
	};
	const commit = (next) => {
		if (next !== index) onChange?.(next);
	};

	return (
		<div className="effort">
			<div className="effort-head">
				<span className="effort-label">思考强度</span>
				<span className="effort-value" style={valueColor ? { color: valueColor } : undefined}>
					{levelName}
				</span>
			</div>
			<div
				ref={track}
				className={dragPct === null ? "effort-track" : "effort-track dragging"}
				style={energy > 0 ? { boxShadow: `0 0 ${Math.round(energy * 16)}px rgba(168, 85, 247, 0.5)` } : undefined}
				role="slider"
				tabIndex={0}
				aria-label="思考强度"
				aria-valuemin={0}
				aria-valuemax={count - 1}
				aria-valuenow={index}
				aria-valuetext={levelName}
				onPointerDown={(event) => {
					if (count <= 1 || !event.isPrimary || event.button !== 0) return;
					pointer.current = { id: event.pointerId, x: event.clientX };
					event.currentTarget.setPointerCapture(event.pointerId);
					event.currentTarget.focus({ preventScroll: true });
					// A click glides to its tick. Only a drag should bypass the transition.
					commit(nearest(pctFromEvent(event)));
				}}
				onPointerMove={(event) => {
					const start = pointer.current;
					if (start?.id !== event.pointerId) return;
					if (dragPct === null && Math.abs(event.clientX - start.x) < 2) return;
					const value = pctFromEvent(event);
					setDragPct(value);
					commit(nearest(value));
				}}
				onLostPointerCapture={(event) => {
					// Both pointerup and pointercancel implicitly release capture.
					if (pointer.current?.id !== event.pointerId) return;
					pointer.current = null;
					setDragPct(null);
				}}
				onKeyDown={(event) => {
					if (count <= 1) return;
					const last = count - 1;
					const keys = {
						ArrowRight: () => Math.min(last, index + 1),
						ArrowUp: () => Math.min(last, index + 1),
						ArrowLeft: () => Math.max(0, index - 1),
						ArrowDown: () => Math.max(0, index - 1),
						Home: () => 0,
						End: () => last,
					};
					const nextFn = keys[event.key];
					if (!nextFn) return;
					event.preventDefault();
					commit(nextFn());
				}}
			>
				<div className="effort-fill" style={{ width: knobPos, background: fillBackground }} />
				<div className="effort-energy" style={{ width: knobPos, opacity: energy }}>
					{energy > 0 && <div className="effort-sweep" />}
					{visibleStars.map((star, i) => (
						<span
							key={i}
							className="effort-star"
							style={{ top: star.top, "--b": star.brightness, animationDuration: star.duration, animationDelay: star.delay }}
						/>
					))}
				</div>
				{levels.map((level, i) => (
					<span key={`${level}-${i}`} className={`effort-tick${i <= index ? " on" : ""}`} style={{ left: tickPos(i) }} />
				))}
				<span className="effort-knob" style={{ left: knobPos }} />
			</div>
		</div>
	);
}
