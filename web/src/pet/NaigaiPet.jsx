import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { clamp, placePet, relativePosition } from "./position.js";
import FramePlayer from "./FramePlayer.jsx";
import "./pet.css";

const directions = { ArrowLeft: [-1, 0], ArrowRight: [1, 0], ArrowUp: [0, -1], ArrowDown: [0, 1] };
const replies = {
	pat: ["呼噜噜……", "再挠挠下巴嘛", "喵～就这里！"],
	fish: ["咔嚓！小鱼干真香", "舔舔嘴，吃饱啦"],
	sleep: ["让我眯一会儿……"],
	wake: ["喵？我醒啦！"],
	home: ["还是这里最舒服"],
};

function measure(node, anchor, form, welcome) {
	const root = node.parentElement.getBoundingClientRect();
	const input = anchor?.getBoundingClientRect();
	const area = form?.getBoundingClientRect() ?? input;
	const hero = welcome?.getBoundingClientRect();
	const { width, height } = node.getBoundingClientRect();
	const view = window.visualViewport;
	const top = Math.max(0, (view?.offsetTop ?? 0) - root.top) + 5;
	const bottom = Math.min(root.height, (view ? view.offsetTop + view.height : window.innerHeight) - root.top);
	const bounds = {
		left: 5, top,
		right: Math.max(5, root.width - width - 5),
		bottom: Math.max(top, bottom - height - 5),
	};
	const dock = input ? {
		x: input.right - root.left - width - 6,
		y: Math.min(input.top, area.top + 4) - root.top - height * .82,
	} : { x: bounds.right, y: bounds.bottom };
	return {
		bounds, dock, width, height, bottom,
		heroTop: hero ? hero.top - root.top : null,
		blocked: input && {
			left: input.left - root.left - width - 8,
			right: input.right - root.left + 8,
			top: (hero?.top ?? area.top) - root.top - height - 4,
			bottom: area.bottom - root.top + 4,
		},
	};
}

const icons = {
	close: "M6 6l12 12M6 18L18 6",
	pat: "M6 13V6a1.5 1.5 0 0 1 3 0v5-7a1.5 1.5 0 0 1 3 0v7-6a1.5 1.5 0 0 1 3 0v6-4a1.5 1.5 0 0 1 3 0v8a6.5 6.5 0 0 1-11.5 4l-4-6a1.5 1.5 0 0 1 2-2Z",
	fish: "M6 12C11 4 18 7 22 12c-4 5-11 8-16 0l-4 4V8zM16 11h.2",
	sleep: "M19 15A8 8 0 0 1 9 5a8 8 0 1 0 10 10ZM17 3v5m-2.5-2.5h5",
	wake: "M17 12a5 5 0 1 1-10 0 5 5 0 0 1 10 0ZM12 2v2m0 16v2M2 12h2m16 0h2M5 5l1.5 1.5M19 5l-1.5 1.5M5 19l1.5-1.5M19 19l-1.5-1.5",
	home: "M2 11l10-9 10 9M5 9v12h5v-7h4v7h5V9",
};

function Icon({ name }) {
	return <svg aria-hidden="true" width="1em" height="1em" viewBox="0 0 24 24" stroke="currentColor"
		strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" fill="none"><path d={icons[name]} /></svg>;
}

function Action({ label, icon, onClick }) {
	return <button type="button" onClick={onClick}><Icon name={icon} />{label}</button>;
}

export default function NaigaiPet({
	position: savedPosition, onPositionChange, blocked = false, reduceMotion = false,
	anchorSelector, heroSelector,
}) {
	const [localPosition, setLocalPosition] = useState(null);
	const position = savedPosition === undefined ? localPosition : savedPosition;
	function moveTo(next) {
		if (savedPosition === undefined) setLocalPosition(next);
		onPositionChange?.(next);
	}
	const [command, setCommand] = useState(null);
	const pet = useRef(null);
	const button = useRef(null);
	const panel = useRef(null);
	const gesture = useRef(null);
	const geometry = useRef(null);
	const skipClick = useRef(false);
	const counts = useRef({});
	const [dragging, setDragging] = useState(false);
	const sleeping = command?.kind === "sleep";
	const [reply, setReply] = useState(null);
	const [open, setOpen] = useState(false);
	const visible = open && !blocked;

	useLayoutEffect(() => {
		const node = pet.current;
		const root = node.parentElement;
		const anchor = anchorSelector && root.querySelector(anchorSelector);
		const form = anchor?.closest("form");
		const welcome = heroSelector && root.querySelector(heroSelector);
		const layout = () => {
			const box = measure(node, anchor, form, welcome);
			const { bounds, width, height, bottom } = box;
			const point = gesture.current?.point ?? placePet(position, box);
			geometry.current = { ...box, point };
			node.style.left = point.x + "px";
			node.style.top = point.y + "px";
			if (!panel.current) return;
			const menu = panel.current;
			const center = point.x + width / 2;
			const x = clamp(center - menu.offsetWidth / 2, 6, root.clientWidth - menu.offsetWidth - 6);
			const near = point.y - menu.offsetHeight - 10;
			const clear = box.heroTop - menu.offsetHeight - 12;
			const lifted = box.heroTop !== null && !position && root.clientWidth < 590 && clear >= bounds.top;
			const above = lifted ? clear : near;
			const below = point.y + height + 10;
			const y = above >= bounds.top ? above : Math.max(bounds.top, Math.min(below, bottom - menu.offsetHeight - 5));
			menu.style.left = x - point.x + "px";
			menu.style.top = y - point.y + "px";
			menu.style.setProperty("--tip", center - x + "px");
			menu.dataset.above = String(y < point.y);
			menu.dataset.lifted = String(lifted);
		};
		layout();
		const observer = new ResizeObserver(layout);
		for (const el of [root, form, anchor, node, welcome, panel.current]) if (el) observer.observe(el);
		const viewport = window.visualViewport;
		viewport?.addEventListener("resize", layout);
		viewport?.addEventListener("scroll", layout);
		if (welcome) root.addEventListener("scroll", layout, true);
		return () => {
			observer.disconnect();
			viewport?.removeEventListener("resize", layout);
			viewport?.removeEventListener("scroll", layout);
			root.removeEventListener("scroll", layout, true);
		};
	}, [position, anchorSelector, heroSelector, visible, dragging]);

	useEffect(() => {
		if (!reply) return;
		const timer = setTimeout(() => setReply(null), 1450);
		return () => clearTimeout(timer);
	}, [reply]);

	useEffect(() => {
		if (blocked) setOpen(false);
		if (!visible) return;
		const dismiss = (event) => {
			if (!pet.current?.contains(event.target)) setOpen(false);
		};
		const escape = (event) => {
			if (event.key !== "Escape") return;
			event.preventDefault();
			event.stopPropagation();
			setOpen(false);
			if (pet.current?.contains(document.activeElement)) button.current.focus({ preventScroll: true });
		};
		document.addEventListener("pointerdown", dismiss, true);
		document.addEventListener("input", dismiss);
		document.addEventListener("focusin", dismiss);
		document.addEventListener("keydown", escape, true);
		return () => {
			document.removeEventListener("pointerdown", dismiss, true);
			document.removeEventListener("input", dismiss);
			document.removeEventListener("focusin", dismiss);
			document.removeEventListener("keydown", escape, true);
		};
	}, [blocked, visible]);

	const respond = useCallback((kind) => {
		const count = counts.current[kind] ?? 0;
		counts.current[kind] = count + 1;
		const lines = replies[kind];
		setReply({ text: lines[count % lines.length] });
	}, []);

	function act(kind) {
		setOpen(true);
		if (kind === "home") {
			moveTo(null);
			respond("home");
		} else {
			setCommand({ kind });
		}
	}

	function start(event) {
		if (!event.isPrimary || event.button !== 0) return;
		skipClick.current = false;
		gesture.current = { id: event.pointerId, x: event.clientX, y: event.clientY, origin: geometry.current.point };
		event.currentTarget.setPointerCapture(event.pointerId);
	}

	function move(event) {
		const g = gesture.current;
		if (!g || g.id !== event.pointerId) return;
		const dx = event.clientX - g.x;
		const dy = event.clientY - g.y;
		if (!g.point && Math.hypot(dx, dy) < 5) return;
		const { left, top, right, bottom } = geometry.current.bounds;
		g.point = { x: clamp(g.origin.x + dx, left, right), y: clamp(g.origin.y + dy, top, bottom) };
		skipClick.current = true;
		setOpen(false);
		// Pointer movement should not recreate observers or write storage on each frame.
		setDragging(true);
		pet.current.style.left = g.point.x + "px";
		pet.current.style.top = g.point.y + "px";
	}

	function finish(event) {
		const g = gesture.current;
		if (!g || g.id !== event.pointerId) return;
		gesture.current = null;
		if (g.point && event.type === "pointerup") {
			const { bounds, dock } = geometry.current;
			moveTo(Math.hypot(g.point.x - dock.x, g.point.y - dock.y) < 18
				? null : relativePosition(g.point, bounds));
		}
		setDragging(false);
	}

	function keyDown(event) {
		if (event.altKey || event.ctrlKey || event.metaKey) return;
		if (event.key === "Home") {
			event.preventDefault();
			act("home");
			return;
		}
		const direction = directions[event.key];
		if (!direction) return;
		event.preventDefault();
		const { point, bounds } = geometry.current;
		const step = event.shiftKey ? 48 : 16;
		moveTo(relativePosition({
			x: point.x + direction[0] * step,
			y: point.y + direction[1] * step,
		}, bounds));
		setOpen(false);
	}

	return (
		<div ref={pet} className="naigai-pet" data-docked={!position} data-dragging={dragging}
			data-reduce-motion={reduceMotion} inert={blocked}>
			<button type="button" ref={button} className="naigai-cat" aria-expanded={visible}
				aria-label={sleeping ? "叫醒奶盖" : "摸摸奶盖"} aria-keyshortcuts="ArrowLeft ArrowRight ArrowUp ArrowDown Home"
				title="奶盖 · 点击互动，拖动换位置"
				onPointerDown={start} onPointerMove={move} onPointerUp={finish}
				onPointerCancel={finish} onLostPointerCapture={finish}
				onMouseDown={(event) => event.preventDefault()}
				onClick={(event) => {
					if (skipClick.current && event.detail !== 0) return;
					act(sleeping ? "wake" : "pat");
				}}
				onContextMenu={(event) => { event.preventDefault(); if (!skipClick.current) setOpen(true); }}
				onKeyDown={keyDown}>
				<FramePlayer onCue={respond} command={command} dragging={dragging} reduceMotion={reduceMotion} />
			</button>
			{visible && <div className="naigai-panel" role="group" aria-label="和奶盖互动" ref={panel}>
				<div className="naigai-line">
					<strong>奶盖</strong>
					<span role="status">{reply?.text ?? (sleeping ? "正在打盹" : "拖动我换个位置")}</span>
					<button type="button" aria-label="关闭互动" onClick={() => { setOpen(false); button.current.focus({ preventScroll: true }); }}>
						<Icon name="close" />
					</button>
				</div>
				<div className="naigai-actions">
					<Action label="摸摸" icon="pat" onClick={() => act("pat")} />
					<Action label="喂鱼" icon="fish" onClick={() => act("fish")} />
					<Action label={sleeping ? "叫醒" : "打盹"} icon={sleeping ? "wake" : "sleep"}
						onClick={() => act(sleeping ? "wake" : "sleep")} />
					<Action label="归位" icon="home" onClick={() => act("home")} />
				</div>
			</div>}
		</div>
	);
}
