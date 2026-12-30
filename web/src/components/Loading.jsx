import { InlineLoader } from "generative-loaders";
import { useTracked } from "../hooks.js";
import { appSettings } from "../store.js";

export function useLoadingPaused() {
	return useTracked(() => appSettings.reduceMotion);
}

// Omit label when the surrounding control already describes the operation.
export function Activity({ size = 14, variant = "orbit", className, label }) {
	const paused = useLoadingPaused();
	return <InlineLoader variant={variant} size={size} className={className} label={label} paused={paused} />;
}

export function BusyLabel({ children }) {
	return (
		<span className="inline-flex items-center gap-1.5 align-middle" role="status">
			<Activity />
			{children}
		</span>
	);
}

export function AttachmentLoading() {
	return (
		<span className="pointer-events-none absolute inset-0 grid place-items-center text-foreground">
			<Activity size={20} label="正在准备图片" />
		</span>
	);
}
