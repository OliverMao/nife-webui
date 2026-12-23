<script setup>
import { openViewer } from "./image-viewer.js";
import { dataUrl } from "./message-utils.js";

// The material drawer: a folder that gathers the intermediate pictures a session produced along the
// way (a `read` of a render, a texture, a screenshot...) plus generated audio clips, so they stop
// scattering thumbnails down the transcript. image_gen output and pasted pictures stay inline; other
// pictures and audio land here, pictures still one click from the shared full-size overlay. The
// trigger button lives in the topbar (App.vue); this is the panel, opened below it.
defineProps({
	items: { type: Array, default: () => [] },
	open: { type: Boolean, default: false },
});
const emit = defineEmits(["close"]);
</script>

<template>
	<Teleport to="body">
		<Transition name="material-slide">
			<aside v-if="open && items.length > 0" class="material-drawer" aria-label="素材">
				<header class="material-head">
					<span class="material-title">素材<span class="material-count">{{ items.length }}</span></span>
					<button type="button" class="material-close" aria-label="关闭" @click="emit('close')">×</button>
				</header>
				<div class="material-grid">
					<template v-for="(item, i) in items" :key="i">
						<button
							v-if="item.type === 'image'"
							type="button"
							class="material-item"
							:aria-label="`查看第 ${i + 1} 项`"
							@click="openViewer(item)"
						>
							<img :src="dataUrl(item)" alt="" loading="lazy" />
						</button>
						<div v-else-if="item.type === 'audio'" class="material-item material-audio">
							<span class="material-audio-label">音频 {{ i + 1 }}</span>
							<audio :src="dataUrl(item)" controls preload="metadata" :aria-label="`播放第 ${i + 1} 项音频`"></audio>
						</div>
					</template>
				</div>
			</aside>
		</Transition>
	</Teleport>
</template>