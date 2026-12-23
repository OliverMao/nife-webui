<script setup>
import { computed } from "vue";
import { openViewer } from "./image-viewer.js";
import { dataUrl, mdOf, textOf, toolArg, toolLabel } from "./message-utils.js";

// One content block of an assistant message. Split out so a run of thinking/tool blocks can be
// collapsed as a group without duplicating the markup.
const props = defineProps({
	block: { type: Object, required: true },
	results: { type: Object, required: true },
});

// A tool's result text is the headline inside this collapsible row. The media a generating tool
// produced (image_gen pictures, tts clips) IS the answer, not working-out detail, so it is surfaced
// in the answer flow — right under the run that made it (MessageItem) or in the promoted strip below
// a folded row (App.vue) — never buried inside here where a click hides it again.
const result = computed(() => props.results?.[props.block.id]);
const resultText = computed(() => textOf(result.value?.content));
</script>

<template>
	<div v-if="block.type === 'text'" class="md" v-html="mdOf(block)"></div>
	<button v-else-if="block.type === 'image'" type="button" class="answer-image" aria-label="Show image" @click="openViewer(block)">
		<img :src="dataUrl(block)" alt="" />
	</button>
	<!-- One click opens the row; the reasoning must not need a second one, so it is plain text here. -->
	<div v-else-if="block.type === 'thinking'" class="think-body">{{ block.thinking }}</div>
	<details v-else-if="block.type === 'toolCall'" class="tool" :class="{ failed: result?.isError }">
		<summary>
			<span class="chev"></span>
			<span class="tool-verb">{{ toolLabel(block) }}</span>
			<span class="tool-arg ellipsis">{{ toolArg(block) }}</span>
			<span v-if="!result" class="tool-state running">running</span>
		</summary>
		<div class="tool-body">
			<pre class="code">{{ JSON.stringify(block.arguments ?? {}, null, 2) }}</pre>
			<div v-if="resultText" class="text">{{ resultText }}</div>
		</div>
	</details>
</template>