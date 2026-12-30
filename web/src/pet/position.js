// Positions are fractions of the available travel, so the pet stays reachable
// across sidebar resizes, browser zoom, and mobile keyboard changes.
export const clamp = (value, min, max) => Math.max(min, Math.min(value, max));

export function relativePosition({ x, y }, { left, top, right, bottom }) {
	return {
		x: clamp((x - left) / Math.max(1, right - left), 0, 1),
		y: clamp((y - top) / Math.max(1, bottom - top), 0, 1),
	};
}

export function placePet(position, { bounds, dock, blocked }) {
	const { left, top, right, bottom } = bounds;
	const clampPoint = ({ x, y }) => ({ x: clamp(x, left, right), y: clamp(y, top, bottom) });
	if (!Number.isFinite(position?.x) || !Number.isFinite(position?.y)) return clampPoint(dock);
	const point = clampPoint({
		x: left + position.x * (right - left),
		y: top + position.y * (bottom - top),
	});
	const { x, y } = point;
	// The blocked rectangle already includes the pet's footprint. Snap to
	// the nearest available side instead of landing on top of the controls.
	if (!blocked || x <= blocked.left || x >= blocked.right || y <= blocked.top || y >= blocked.bottom) return point;
	const choices = [
		{ x, y: blocked.top }, { x, y: blocked.bottom },
		{ x: blocked.left, y }, { x: blocked.right, y },
	].filter((p) => p.x >= left && p.x <= right && p.y >= top && p.y <= bottom);
	const distance = (p) => Math.abs(p.x - x) + Math.abs(p.y - y);
	return choices.sort((a, b) => distance(a) - distance(b))[0] ?? clampPoint(dock);
}
