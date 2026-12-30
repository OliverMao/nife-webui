import { Activity } from "./Loading.jsx";
import { useEffect, useRef, useState } from "react";
import { mathRenderer, renderMarkdown } from "../markdown.js";
import { stepLabel } from "../transcript.js";
import { useTracked } from "../hooks.js";
import * as S from "../store.js";

function LiveThinking({ open }) {
	const el = useRef(null);
	const frame = useRef(0);
	const following = useRef(true);
	const thinking = useTracked(() => S.live.value?.thinking ?? "");

	useEffect(() => {
		if (!open || !el.current) return;
		const node = el.current;
		if (frame.current) cancelAnimationFrame(frame.current);
		const tick = () => {
			frame.current = 0;
			if (!node || !following.current) return;
			const target = node.scrollHeight - node.clientHeight;
			if (target <= 0) return;
			const delta = target - node.scrollTop;
			if (Math.abs(delta) < 1) {
				node.scrollTop = target;
				return;
			}
			node.scrollTop += delta * 0.3;
			frame.current = requestAnimationFrame(tick);
		};
		frame.current = requestAnimationFrame(tick);
		return () => {
			if (frame.current) cancelAnimationFrame(frame.current);
		};
	}, [thinking, open]);

	useEffect(() => {
		if (open && el.current) {
			following.current = true;
			el.current.scrollTop = el.current.scrollHeight;
		}
	}, [open]);

	if (!open) return null;
	return (
		<div
			ref={el}
			className="think-body streaming"
			onScroll={(event) => {
				const node = event.currentTarget;
				following.current = node.scrollHeight - node.scrollTop - node.clientHeight < 32;
			}}
		>
			{thinking}
		</div>
	);
}

export default function LiveMessage() {
	const live = useTracked(() => S.live.value);
	const text = useTracked(() => S.live.value?.text ?? "");
	const thinking = useTracked(() => S.live.value?.thinking ?? "");
	const hosted = useTracked(() => S.liveHosted.value);
	const elapsed = useTracked(() => S.elapsedLabel.value);
	useTracked(() => mathRenderer.value);

	const [html, setHtml] = useState(() => renderMarkdown(text));
	const lastRender = useRef(0);
	const timer = useRef(0);
	const [opened, setOpened] = useState(false);

	useEffect(() => {
		const now = performance.now();
		const wait = 120 - (now - lastRender.current);
		if (wait <= 0) {
			if (timer.current) clearTimeout(timer.current);
			timer.current = 0;
			lastRender.current = performance.now();
			setHtml(renderMarkdown(text));
		} else if (!timer.current) {
			timer.current = setTimeout(() => {
				timer.current = 0;
				lastRender.current = performance.now();
				setHtml(renderMarkdown(text));
			}, wait);
		}
		return () => {
			if (timer.current) {
				clearTimeout(timer.current);
				timer.current = 0;
			}
		};
	}, [text]);

	if (!live) return null;

	return (
		<div className="msg assistant live flex flex-col gap-1.5">
			{!hosted && thinking ? (
				<details className="process working group/proc" open={opened} onToggle={(event) => setOpened(event.currentTarget.open)}>
					<summary className="flex cursor-pointer list-none items-center gap-1.5 rounded-lg px-1 py-1 text-[12px] text-muted-foreground transition-colors hover:bg-accent/40 hover:text-foreground [&::-webkit-details-marker]:hidden">
						<span className="icon-[solar--alt-arrow-right-linear] h-3 w-3 shrink-0 transition-transform group-open/proc:rotate-90" aria-hidden="true" />
						<Activity variant="signal" size={16} className="text-primary" />
						<span className="shrink-0 font-medium text-foreground/85">处理中</span>
						{elapsed ? <span className="shrink-0 tabular-nums">{elapsed}</span> : null}
						<span className="min-w-0 truncate">{stepLabel({ tools: 0, thoughts: 1 })}</span>
					</summary>
					<div className="ml-3 mt-1 flex flex-col gap-2 border-l border-border pl-3">
						<LiveThinking open={opened} />
					</div>
				</details>
			) : null}
			{html ? (
				<div className="md" dangerouslySetInnerHTML={{ __html: html }} />
			) : text ? (
				<div className="whitespace-pre-wrap text-[14px]">{text}</div>
			) : null}
		</div>
	);
}
