import test from "node:test";
import assert from "node:assert/strict";
import { placePet, relativePosition } from "../web/src/pet/position.js";

const box = {
	bounds: { left: 5, top: 5, right: 905, bottom: 605 },
	dock: { x: 700, y: 499 },
	blocked: { left: 100, top: 480, right: 810, bottom: 640 },
};

test("a new pet docks at the input, including after invalid saved coordinates", () => {
	for (const position of [null, undefined, {}, { x: "1", y: 0 }, { x: NaN, y: 3 }]) {
		assert.deepEqual(placePet(position, box), box.dock);
	}
});

test("drag positions survive a reload and scale with the available space", () => {
	const point = { x: 455, y: 155 };
	const saved = relativePosition(point, box.bounds);
	assert.deepEqual(placePet(saved, box), point);
	const bounds = { left: 5, top: 5, right: 305, bottom: 405 };
	assert.deepEqual(placePet(saved, { ...box, bounds }), { x: 155, y: 105 });
});

test("a drop over the input stays on the closest free side and within bounds", () => {
	for (const [input, expected] of [
		[{ x: 455, y: 530 }, { x: 455, y: 480 }],
		[{ x: 115, y: 595 }, { x: 100, y: 595 }],
		[{ x: 800, y: 575 }, { x: 810, y: 575 }],
		[{ x: -200, y: 1000 }, { x: 5, y: 605 }],
	]) assert.deepEqual(placePet(relativePosition(input, box.bounds), box), expected);
});

test("the keyboard cannot strand a pet offscreen when the safe area collapses", () => {
	const bounds = { left: 5, top: 15, right: 5, bottom: 15 };
	const blocked = { left: 0, top: 0, right: 900, bottom: 700 };
	assert.deepEqual(placePet({ x: 1, y: 1 }, { ...box, bounds, blocked }), { x: 5, y: 15 });
	assert.deepEqual(relativePosition({ x: 5, y: 15 }, bounds), { x: 0, y: 0 });
});
