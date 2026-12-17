<script setup>
import { openViewer } from "./image-viewer.js";
import { dataUrl } from "./message-utils.js";

// The material drawer: a folder that gathers the intermediate pictures a session produced along the
// way (a `read` of a render, a texture, a screenshot...) so they stop scattering thumbnails down the
// transcript. image_gen output and pasted pictures stay inline; everything else lands here, still one
// click from the shared full-size overlay. The trigger button lives in the topbar (App.vue); this is
// just the panel, opened below the topbar so it never covers the trigger, settings or status dot.
defineProps({
	images: { type: Array, default: () => [] },
	open: { type: Boolean, default: false },
});
const emit = defineEmits(["close"]);
</script>

<template>
	<Teleport to="body">
		<Transition name="material-slide">
			<aside v-if="open && images.length > 0" class="material-drawer" aria-label="素材">
				<header class="material-head">
					<span class="material-title">素材<span class="material-count">{{ images.length }}</span></span>
					<button type="button" class="material-close" aria-label="关闭" @click="emit('close')">×</button>
				</header>
				<div class="material-grid">
					<button
						v-for="(image, i) in images"
						:key="i"
						type="button"
						class="material-item"
						:aria-label="`查看第 ${i + 1} 张图`"
						@click="openViewer(image)"
					>
						<img :src="dataUrl(image)" alt="" loading="lazy" />
					</button>
				</div>
			</aside>
		</Transition>
	</Teleport>
</template>