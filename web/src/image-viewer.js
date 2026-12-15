import { ref } from "vue";

/**
 * One overlay for every picture the transcript can show: a prompt attachment, an answer block, or
 * a tool result from an MCP image generator. The viewer itself lives in App.vue; components only
 * hand it the ImageContent block ({ mimeType, data }) to draw at full size.
 */
export const viewerImage = ref(null);

export const openViewer = (image) => {
	viewerImage.value = image;
};

export const closeViewer = () => {
	viewerImage.value = null;
};