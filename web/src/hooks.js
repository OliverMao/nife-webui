import { useEffect, useReducer, useRef } from "react";
import { createTrackerForReact, runTraced } from "./reactivity.js";

/**
 * Run `selector` during render with a reactivity tracker attached; when any ref/computed/reactive
 * key read by the selector changes, the component re-renders. The selector itself should return
 * plain values or stable references (it is re-run on every render and on every notified change).
 */
export function useTracked(selector) {
	const [, force] = useReducer((n) => n + 1, 0);
	const trackerRef = useRef(null);
	if (!trackerRef.current) {
		trackerRef.current = createTrackerForReact(() => force());
	}
	const tracker = trackerRef.current;
	tracker.disposed = false;
	// Re-register dependencies for this render pass.
	for (const dep of tracker.deps) dep.delete(tracker);
	tracker.deps.clear();

	useEffect(() => {
		tracker.disposed = false;
		return () => {
			tracker.disposed = true;
			for (const dep of tracker.deps) dep.delete(tracker);
			tracker.deps.clear();
		};
	}, [tracker]);

	return runTraced(tracker, selector);
}

/** Use a reactive ref's value directly (re-renders when `.value` changes). */
export function useRefValue(r) {
	return useTracked(() => r.value);
}
