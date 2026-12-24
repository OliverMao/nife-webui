import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm, readFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import {
	addTtsVoice,
	loadTtsVoices,
	mergeTtsVoices,
	parseTtsVoices,
	removeTtsVoice,
	resolveActiveVoice,
	resolveVoiceReference,
	setActiveVoice,
	setDefaultVoice,
	setRandomVoice,
} from "../extensions/voice/voices.ts";

async function scratch(t) {
	const dir = await mkdtemp(join(tmpdir(), "nife-tts-voices-"));
	t.after(() => rm(dir, { recursive: true, force: true }));
	return dir;
}

function useAgentDir(t, dir) {
	const previous = process.env.NIFE_CODING_AGENT_DIR;
	t.after(() => {
		if (previous === undefined) delete process.env.NIFE_CODING_AGENT_DIR;
		else process.env.NIFE_CODING_AGENT_DIR = previous;
	});
	process.env.NIFE_CODING_AGENT_DIR = join(dir, "agent");
}

test("parseTtsVoices is lenient: drops unusable entries, dedupes ids, keeps one default", () => {
	const parsed = parseTtsVoices({
		active: "b",
		voices: [
			{ id: "a", name: "A", refAudio: "https://x/a.wav", refText: "aa", isDefault: true },
			{ id: "a", name: "dup id", refAudio: "https://x/dup.wav" },
			{ name: "no id", refAudio: "https://x/noid.wav", isDefault: true },
			{ id: "c", name: "no audio" },
			"junk",
			null,
		],
	});
	// the duplicate id is regenerated, the entry without audio is dropped, junk/null ignored
	assert.equal(parsed.voices.length, 3);
	assert.equal(parsed.voices[0].id, "a");
	assert.notEqual(parsed.voices[1].id, "a");
	assert.equal(parsed.voices[2].name, "no id");
	// only the first default mark survives
	assert.equal(parsed.voices.filter((voice) => voice.isDefault).length, 1);
	assert.equal(parsed.voices[0].isDefault, true);
	// active must reference a real voice; random clears any active pick
	assert.equal(parseTtsVoices({ active: "ghost", voices: [{ id: "a", refAudio: "x" }] }).active, "");
	assert.equal(parseTtsVoices({ random: true, active: "a", voices: [{ id: "a", refAudio: "x" }] }).active, "");
	assert.equal(parseTtsVoices({ random: true, voices: [{ id: "a", refAudio: "x" }] }).random, true);
	assert.equal(parseTtsVoices(undefined).voices.length, 0);
	assert.equal(parseTtsVoices(undefined).random, false);
});

test("voice library CRUD, default promotion and persistence", async (t) => {
	const dir = await scratch(t);
	useAgentDir(t, dir);

	// empty library resolves to nothing
	assert.equal(resolveActiveVoice(await loadTtsVoices()), null);
	assert.equal(resolveVoiceReference(await loadTtsVoices(), ""), null);

	// first voice becomes active; mark it default
	let voices = await addTtsVoice({ name: "默认音色", refAudio: "https://x/default.wav", refText: "hello", isDefault: true });
	assert.equal(voices.voices.length, 1);
	assert.equal(voices.active, voices.voices[0].id);
	assert.equal(resolveActiveVoice(voices)?.name, "默认音色");

	// a second voice does not steal the active slot
	const second = await addTtsVoice({ name: "第二音色", refAudio: "https://x/second.wav", refText: "world" });
	assert.equal(second.voices.length, 2);
	assert.equal(second.active, voices.voices[0].id, "active stays on the first voice");
	const secondId = second.voices.find((voice) => voice.name === "第二音色").id;

	// selecting the second voice moves active
	voices = await setActiveVoice(secondId);
	assert.equal(voices.active, secondId);
	assert.equal(resolveActiveVoice(voices)?.name, "第二音色");

	// clearing active follows the default again
	voices = await setActiveVoice("");
	assert.equal(voices.active, "");
	assert.equal(resolveActiveVoice(voices)?.name, "默认音色");

	// changing the default
	voices = await setDefaultVoice(secondId);
	assert.equal(voices.voices.filter((voice) => voice.isDefault).length, 1);
	assert.equal(voices.voices.find((voice) => voice.isDefault).id, secondId);
	voices = await setActiveVoice("");
	assert.equal(resolveActiveVoice(voices)?.name, "第二音色");

	// removing the active voice clears the selection; removing the default promotes a survivor
	voices = await removeTtsVoice(secondId);
	assert.equal(voices.active, "");
	assert.equal(voices.voices.length, 1);
	assert.equal(voices.voices[0].isDefault, true, "the remaining voice is promoted to default");

	// the list persists in models.json under ttsVoices and survives a reload
	const models = JSON.parse(await readFile(join(dir, "agent", "models.json"), "utf8"));
	assert.equal(models.ttsVoices.voices.length, 1);
	assert.equal((await loadTtsVoices()).voices[0].name, "默认音色");

	// unknown ids are rejected
	await assert.rejects(setActiveVoice("nope"), /unknown voice/);
	await assert.rejects(setDefaultVoice("nope"), /unknown voice/);
	await assert.rejects(removeTtsVoice("nope"), /unknown voice/);
	await assert.rejects(addTtsVoice({ refAudio: "   " }), /参考音频不能为空/);
});

test("mergeTtsVoices merges hub voices into the local library without losing local ones", () => {
	const local = parseTtsVoices({
		active: "v1",
		random: false,
		voices: [
			{ id: "v1", name: "甲", refAudio: "https://s3/1.wav", refText: "one", isDefault: true },
			{ id: "v2", name: "乙", refAudio: "https://s3/2.wav", refText: "two-old" },
			{ id: "local-only", name: "本机", refAudio: "https://s3/local.wav", refText: "local" },
		],
	});
	const remote = parseTtsVoices({
		active: "r3",
		random: true,
		voices: [
			// same id: hub metadata wins, id stays
			{ id: "v1", name: "甲（新）", refAudio: "https://s3/1-new.wav", refText: "one-new" },
			// same name but another id: updates the local voice in place and keeps its id
			{ id: "remote-b", name: "乙", refAudio: "https://s3/2-new.wav", refText: "two-new", isDefault: true },
			// hub-only voice is appended
			{ id: "r3", name: "丙", refAudio: "https://s3/3.wav", refText: "three" },
		],
	});
	const merged = mergeTtsVoices(local, remote);
	assert.deepEqual(merged.voices.map((voice) => voice.id), ["v1", "v2", "local-only", "r3"]);
	assert.equal(merged.voices.find((voice) => voice.id === "v1").name, "甲（新）");
	assert.equal(merged.voices.find((voice) => voice.id === "v1").refAudio, "https://s3/1-new.wav");
	// matched by name: the local id stays, the hub content wins
	assert.equal(merged.voices.find((voice) => voice.id === "v2").refText, "two-new");
	assert.equal(merged.voices.find((voice) => voice.id === "v2").refAudio, "https://s3/2-new.wav");
	// local-only voice survives untouched
	assert.equal(merged.voices.find((voice) => voice.id === "local-only").refText, "local");
	// the hub's default replaces the local default
	assert.equal(merged.voices.find((voice) => voice.isDefault)?.id, "v2");
	// the local active/random selection is preserved while the library was non-empty
	assert.equal(merged.active, "v1");
	assert.equal(merged.random, false);
	// an empty local library adopts the hub selection
	const fresh = mergeTtsVoices(parseTtsVoices(undefined), remote);
	assert.deepEqual(fresh.voices.map((voice) => voice.id), ["v1", "remote-b", "r3"]);
	assert.equal(fresh.active, "");
	assert.equal(fresh.random, true, "the hub's random mode is adopted by an empty library");
	assert.equal(fresh.voices.find((voice) => voice.isDefault)?.id, "remote-b");
	// with no hub default, the local default stays
	const noDefault = mergeTtsVoices(local, parseTtsVoices({
		voices: [{ id: "v1", name: "甲", refAudio: "https://s3/1-new.wav", refText: "one-new" }],
	}));
	assert.equal(noDefault.voices.find((voice) => voice.isDefault)?.id, "v1");
	assert.equal(noDefault.active, "v1");
});

test("resolveVoiceReference: a custom reference wins, otherwise the active/default voice", async (t) => {
	const dir = await scratch(t);
	useAgentDir(t, dir);
	await addTtsVoice({ name: "音色", refAudio: "https://x/voice.wav", refText: "vt", isDefault: true });
	const voices = await loadTtsVoices();
	// no custom reference → the voice supplies it
	assert.deepEqual(resolveVoiceReference(voices, ""), { refAudio: "https://x/voice.wav", refText: "vt" });
	// a custom referenceAudio short-circuits so the caller keeps its own configured reference
	assert.equal(resolveVoiceReference(voices, "/custom/ref.wav"), null);
	// an empty library yields nothing
	assert.equal(resolveVoiceReference({ active: "", random: false, voices: [] }, ""), null);
});

test("random voice mode resolves no library voice until a voice is picked again", async (t) => {
	const dir = await scratch(t);
	useAgentDir(t, dir);
	const added = await addTtsVoice({ name: "音色", refAudio: "https://x/voice.wav", refText: "vt", isDefault: true });
	const id = added.voices[0].id;
	let voices = await setRandomVoice(true);
	assert.equal(voices.random, true);
	assert.equal(voices.active, "");
	assert.equal(resolveActiveVoice(voices), null);
	assert.equal(resolveVoiceReference(voices, ""), null);
	// adding another voice while random stays selected does not silently switch back to a voice
	voices = await addTtsVoice({ name: "第二", refAudio: "https://x/2.wav" });
	assert.equal(voices.random, true);
	assert.equal(resolveActiveVoice(voices), null);
	// explicitly picking a voice clears random mode
	voices = await setActiveVoice(id);
	assert.equal(voices.random, false);
	assert.equal(voices.active, id);
	assert.equal(resolveActiveVoice(voices)?.name, "音色");
});