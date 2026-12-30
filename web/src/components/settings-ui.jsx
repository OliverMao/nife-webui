import { cn } from "@vetta-org/ui/utils";
import { useTracked } from "../hooks.js";

/** Deep snapshot of a reactive object; reading every key subscribes the component. */
export function snap(obj) {
	if (!obj || typeof obj !== "object") return obj;
	if (Array.isArray(obj)) return [...obj];
	const out = {};
	for (const key of Object.keys(obj)) out[key] = snap(obj[key]);
	return out;
}

/** Proxy that reads from a snapshot but writes to the live reactive object. */
export function liveView(store, snapshot) {
	return new Proxy({}, {
		get(_, key) {
			const value = snapshot[key];
			if (value && typeof value === "object" && !Array.isArray(value)) return liveView(store[key], value);
			return value;
		},
		set(_, key, value) {
			store[key] = value;
			return true;
		},
		has(_, key) {
			return key in snapshot;
		},
	});
}

export function useObjectTracked(obj) {
	return useTracked(() => snap(obj));
}

export const inputClass =
	"h-8 w-full rounded-lg border border-border bg-secondary px-2.5 text-[12.5px] text-foreground outline-none transition-colors placeholder:text-muted-foreground/60 focus-visible:border-primary/60";

export const textareaClass =
	"w-full rounded-lg border border-border bg-secondary px-2.5 py-2 text-[12.5px] text-foreground outline-none transition-colors placeholder:text-muted-foreground/60 focus-visible:border-primary/60";

export const btnPrimary =
	"inline-flex h-8 items-center justify-center gap-1.5 rounded-lg bg-primary px-3 text-[12.5px] font-medium text-primary-foreground transition-opacity disabled:opacity-50";

export const btnGhost =
	"inline-flex h-8 items-center justify-center gap-1.5 rounded-lg border border-border bg-transparent px-3 text-[12.5px] font-medium text-foreground transition-colors hover:bg-accent disabled:opacity-50";

export const btnDanger =
	"inline-flex h-8 items-center justify-center gap-1.5 rounded-lg bg-destructive/10 px-3 text-[12.5px] font-medium text-destructive transition-colors hover:bg-destructive/20 disabled:opacity-50";

export function Panel({ title, description, children, actions }) {
	return (
		<section className="flex flex-col gap-3">
			<header className="flex items-start gap-3">
				<div className="min-w-0 flex-1">
					<h1 className="text-[17px] font-semibold tracking-tight">{title}</h1>
					{description ? <p className="mt-0.5 text-[12px] leading-relaxed text-muted-foreground">{description}</p> : null}
				</div>
				{actions}
			</header>
			{children}
		</section>
	);
}

export function Section({ title, children, label, actions }) {
	return (
		<div className="flex flex-col gap-2" data-settings-label={label ?? title}>
			{title || actions ? (
				<div className="flex items-center justify-between gap-2">
					{title ? <h2 className="text-[12px] font-semibold text-foreground">{title}</h2> : <span />}
					{actions}
				</div>
			) : null}
			<div className="flex flex-col divide-y divide-border/60 rounded-xl border border-border/60 bg-card/40">
				{children}
			</div>
		</div>
	);
}

export function Row({ label, desc, children, labelAttr }) {
	return (
		<div className="flex items-center gap-3 px-3.5 py-3" data-settings-label={labelAttr}>
			<div className="min-w-0 flex-1">
				<span className="block text-[13px] font-medium text-foreground">{label}</span>
				{desc ? <span className="mt-0.5 block text-[11.5px] leading-relaxed text-muted-foreground">{desc}</span> : null}
			</div>
			<div className="flex shrink-0 items-center gap-1.5">{children}</div>
		</div>
	);
}

export function Segmented({ value, options, onChange }) {
	return (
		<div className="inline-flex gap-0.5 rounded-lg bg-black/[0.04] p-0.5 dark:bg-white/[0.05]">
			{options.map((option) => (
				<button
					key={option.value}
					type="button"
					className={cn(
						"rounded-md px-2.5 py-1 text-[11.5px] transition-colors",
						value === option.value ? "bg-background font-medium text-foreground shadow-sm" : "text-muted-foreground hover:text-foreground",
					)}
					onClick={() => onChange(option.value)}
				>
					{option.label}
				</button>
			))}
		</div>
	);
}

export function Toggle({ checked, onChange, disabled = false, label }) {
	return (
		<button
			type="button"
			role="switch"
			aria-checked={checked}
			aria-label={label}
			disabled={disabled}
			className={cn(
				"relative inline-flex h-[18px] w-8 shrink-0 items-center rounded-full border border-transparent transition-colors disabled:opacity-50",
				checked ? "bg-primary" : "bg-input",
			)}
			onClick={() => onChange(!checked)}
		>
			<span
				className={cn(
					"block h-3.5 w-3.5 rounded-full bg-background transition-transform",
					checked ? "translate-x-[15px]" : "translate-x-0.5",
				)}
			/>
		</button>
	);
}

export function Field({ label, hint, children, className }) {
	return (
		<label className={cn("flex flex-col gap-1", className)}>
			<span className="text-[11px] text-muted-foreground">
				{label}
				{hint ? <em className="ml-1 not-italic text-muted-foreground/70">{hint}</em> : null}
			</span>
			{children}
		</label>
	);
}

export function Kbd({ children }) {
	return (
		<kbd className="rounded-md border border-border/70 bg-secondary px-1.5 py-0.5 font-mono text-[10.5px] text-foreground/90">
			{children}
		</kbd>
	);
}
