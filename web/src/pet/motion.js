// One pending gesture is enough. Repeated taps never build a long backlog.
// Only loop poses can be left early. Other clips return to a matching pose first.
export function createMotion() {
	let clip = "idle";
	let pending = null;
	let sleeping = false;
	let dragging = false;

	function choose(finished) {
		if (clip === "nap" || clip === "sleep") return sleeping ? "nap" : "wake";
		if (clip === "carry" || clip === "lift") return dragging ? "carry" : "land";
		if (sleeping) return "sleep";
		if (dragging) return "lift";
		if (pending) {
			const action = pending;
			pending = null;
			return action;
		}
		return finished && clip === "idle" ? "blink" : "idle";
	}

	return {
		get clip() { return clip; },
		request(action) {
			if (action === "pickup" || action === "release") {
				dragging = action === "pickup";
			} else {
				sleeping = action === "sleep";
				pending = action === "pat" || action === "fish" ? action : null;
			}
			if (["idle", "nap", "carry"].includes(clip)) clip = choose(false);
			return clip;
		},
		finish() {
			clip = choose(true);
			return clip;
		},
		settle() {
			clip = sleeping ? "nap" : "idle";
			pending = null;
			return clip;
		},
	};
}
