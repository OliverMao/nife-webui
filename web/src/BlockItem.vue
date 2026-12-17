<script setup>
import { computed } from "vue";
import { openViewer } from "./image-viewer.js";
import { dataUrl, imagesOf, mdOf, textOf, toolArg, toolLabel } from "./message-utils.js";

// One content block of an assistant message. Split out so a run of thinking/tool blocks can be
// collapsed as a group without duplicating the markup.
const props = defineProps({
	block: { type: Object, required: true },
	results: { type: Object, required: true },
});

// A tool can hand pictures back inside its result content. Only the pictures that ARE the answer
// (image_gen) show inline here; the intermediate ones a tool picked up along the way (read, and any
// other non-generating tool) are collected by the material drawer instead, so the transcript stays
// clean. The text stays the headline either way.
const result = computed(() => props.results?.[props.block.id]);
const resultText = computed(() => textOf(result.value?.content));
const resultImages = computed(() => (props.block.name === "image_gen" ? imagesOf(result.value?.content) : []));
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
			<div v-if="resultImages.length > 0" class="result-images">
				<button
					v-for="(image, i) in resultImages"
					:key="i"
					type="button"
					class="result-image"
					:aria-label="`Show image ${i + 1}`"
					@click="openViewer(image)"
				>
					<img :src="dataUrl(image)" alt="" />
				</button>
			</div>
		</div>
	</details>
</template>