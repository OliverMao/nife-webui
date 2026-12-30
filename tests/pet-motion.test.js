import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createMotion } from "../web/src/pet/motion.js";
import { poses } from "../web/src/pet/art/poses.mjs";

const frames = new URL("../web/src/pet/frames/", import.meta.url);
const timing = JSON.parse(readFileSync(new URL("timing.json", frames)));

test("all pose sequences ship as full transparent WebP sheets with matching exposure times", () => {
	assert.deepEqual(Object.keys(timing), Object.keys(poses));
	for (const [key, { columns, durations }] of Object.entries(timing)) {
		const sheet = readFileSync(new URL(key + ".webp", frames));
		assert.equal(sheet.toString("ascii", 8, 16), "WEBPVP8X", key);
		assert.ok(sheet[20] & 16, key);
		assert.equal(sheet.readUIntLE(24, 3) + 1, columns * 336, key);
		assert.equal(sheet.readUIntLE(27, 3) + 1, Math.ceil(durations.length / columns) * 176, key);
		assert.deepEqual(durations, poses[key].map(frame => frame[0]));
		assert.ok(durations.every(ms => ms > 0));
	}
});

test("clips join at the same pose, with a separate expression for sleeping", () => {
	for (const [from, to] of [
		["idle", "blink"], ["blink", "idle"], ["idle", "pat"], ["pat", "idle"],
		["idle", "fish"], ["fish", "idle"], ["idle", "sleep"], ["sleep", "nap"],
		["nap", "nap"], ["nap", "wake"], ["wake", "idle"], ["idle", "lift"],
		["lift", "carry"], ["carry", "carry"], ["carry", "land"], ["land", "idle"],
	]) assert.deepEqual(poses[from].at(-1).slice(1), poses[to][0].slice(1), from + " -> " + to);
	assert.deepEqual(poses.blink.map(frame => frame[1]), [0,1,2,3,4,3,2,1,0]);
	assert.ok(poses.nap.every(frame => frame[1] === 5));
});

test("idle blinks finish before a gesture, rapid taps only queue the latest request", () => {
	const pet = createMotion();
	assert.equal(pet.finish(), "blink");
	assert.equal(pet.request("pat"), "blink");
	assert.equal(pet.finish(), "pat");
	for (let i = 0; i < 10; i++) pet.request("pat");
	pet.request("fish");
	assert.equal(pet.finish(), "fish");
	assert.equal(pet.finish(), "idle");
});

test("food while falling asleep plays the complete wake sequence first", () => {
	const pet = createMotion();
	assert.equal(pet.request("sleep"), "sleep");
	assert.equal(pet.request("fish"), "sleep");
	assert.equal(pet.finish(), "wake");
	assert.equal(pet.finish(), "fish");
	assert.equal(pet.finish(), "idle");
});

test("carrying a sleeping pet does not wake it, tapping wakes it", () => {
	const pet = createMotion();
	pet.request("sleep");
	assert.equal(pet.finish(), "nap");
	assert.equal(pet.request("pickup"), "nap");
	assert.equal(pet.finish(), "nap");
	assert.equal(pet.request("release"), "nap");
	assert.equal(pet.request("wake"), "wake");
	assert.equal(pet.finish(), "idle");
});

test("long and short drags land cleanly", () => {
	for (const long of [true, false]) {
		const pet = createMotion();
		assert.equal(pet.request("pickup"), "lift");
		if (long) {
			assert.equal(pet.finish(), "carry");
			assert.equal(pet.finish(), "carry");
		}
		pet.request("release");
		if (!long) pet.finish();
		assert.equal(pet.clip, "land");
		assert.equal(pet.finish(), "idle");
	}
});

test("pausing settles into the intended still pose and discards queued gestures", () => {
	const pet = createMotion();
	pet.request("pat");
	pet.request("sleep");
	assert.equal(pet.settle(), "nap");
	pet.request("fish");
	assert.equal(pet.settle(), "idle");
	assert.equal(pet.finish(), "blink");
});
