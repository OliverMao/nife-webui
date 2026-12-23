// A pasted or dropped image becomes a Blob. When an upstream S3 is configured it is uploaded as
// bytes and the prompt only carries its key/url; otherwise (or when that upload fails) it falls
// back to inline base64 exactly like the old path. Anything over 2000px or 4.5MB of base64 is
// redrawn on a canvas first: that is the same cap nife applies to terminal clipboard images, and it
// keeps requests under the providers' 5MB per-image limit without pushing the work onto the agent.
// bmp is always redrawn to png, because nife attaches it but no provider accepts image/bmp.
import { IMAGE_MAX_FILE_BYTES, IMAGE_MAX_DIMENSION, imageMimeType } from "./paste.js";

const RESIZE_ATTEMPTS = 4;
const IMAGE_EXTENSIONS = { "image/png": "png", "image/jpeg": "jpg", "image/webp": "webp", "image/gif": "gif" };

/** The upload name: the display name is kept, but the extension must match the bytes we send. */
export function imageFileName(name, mimeType) {
	const extension = IMAGE_EXTENSIONS[mimeType] ?? "png";
	const base = (name || "image").replace(/\.[^./\\]+$/, "") || "image";
	return `${base.slice(0, 80)}.${extension}`;
}

/** Blob -> base64 payload, the fallback when no usable S3 is configured. */
export function blobToBase64(blob) {
	return new Promise((resolve, reject) => {
		const reader = new FileReader();
		reader.onload = () => {
			const value = String(reader.result);
			resolve(value.slice(value.indexOf(",") + 1));
		};
		reader.onerror = () => reject(new Error("could not read the pasted image"));
		reader.readAsDataURL(blob);
	});
}

/** Encoding goes through `toBlob`; the blob is uploaded as bytes, never base64 through the prompt. */
function encode(canvas, type, quality) {
	return new Promise((resolve, reject) => {
		canvas.toBlob(
			(blob) => {
				if (!blob) {
					reject(new Error("canvas is unavailable"));
					return;
				}
				resolve(blob);
			},
			type,
			quality,
		);
	});
}

async function draw(bitmap, scale, type, quality) {
	const canvas = document.createElement("canvas");
	canvas.width = Math.max(1, Math.round(bitmap.width * scale));
	canvas.height = Math.max(1, Math.round(bitmap.height * scale));
	const context = canvas.getContext("2d");
	if (!context) throw new Error("canvas is unavailable");
	context.drawImage(bitmap, 0, 0, canvas.width, canvas.height);
	return await encode(canvas, type, quality);
}

export async function prepareImage(file) {
	const mimeType = imageMimeType(file);
	if (!mimeType) throw new Error(`${file.type || file.name || "that file"} is not a supported image`);

	// Animated GIFs cannot be scaled without losing the animation, so only their size is checked.
	if (mimeType === "image/gif") {
		if (file.size > IMAGE_MAX_FILE_BYTES) throw new Error("GIF is too large (limit 4.5MB)");
		return { mimeType, blob: file };
	}

	const bitmap = await createImageBitmap(file);
	try {
		const fits =
			mimeType !== "image/bmp" &&
			bitmap.width <= IMAGE_MAX_DIMENSION &&
			bitmap.height <= IMAGE_MAX_DIMENSION &&
			file.size <= IMAGE_MAX_FILE_BYTES;
		if (fits) return { mimeType, blob: file };

		// PNG stays lossless (screenshots, UI mockups) and bmp needs a provider media type; photos
		// and oversized webp go to JPEG.
		const type = mimeType === "image/png" || mimeType === "image/bmp" ? "image/png" : "image/jpeg";
		let scale = Math.min(1, IMAGE_MAX_DIMENSION / bitmap.width, IMAGE_MAX_DIMENSION / bitmap.height);
		let quality = type === "image/png" ? undefined : 0.85;
		for (let attempt = 0; attempt < RESIZE_ATTEMPTS; attempt += 1) {
			const blob = await draw(bitmap, scale, type, quality);
			if (blob.size <= IMAGE_MAX_FILE_BYTES) return { mimeType: type, blob };
			// Ask the overshoot how much smaller the picture has to be instead of creeping down 25% a
			// time: a full-resolution photo dragged from disk used to be encoded up to six times, and a
			// PNG encode of a 2000px screenshot is the expensive step here. Area scales with the square
			// of the edge, so the new edge is `1/sqrt(over)`; the extra 5% covers the slack.
			const over = blob.size / IMAGE_MAX_FILE_BYTES;
			scale = Math.max(0.2, scale * Math.min(0.9, Math.sqrt(1 / over) * 0.95));
			if (type !== "image/png") quality = Math.max(0.6, quality - 0.05);
		}
		throw new Error("could not shrink the image below 4.5MB");
	} finally {
		bitmap.close();
	}
}

/**
 * A preview that exists before the work does. A dropped photo can take seconds to decode and
 * re-encode on the main thread, and until this existed the attachment appeared only afterwards:
 * nothing on screen, no way to tell the drop had landed. The blob URL is instant and costs no
 * decode; `ready()` resolves with the resized Blob (and a local preview URL) once `prepareImage`
 * is done, so the caller can upload it and swap the placeholder in place.
 */
// `?debug=1` on the page: how long each attachment took to decode and re-encode. The interesting
// number when a drop "hangs" is whether that time is spent here or before the drop is delivered.
const DEBUG = new URLSearchParams(location.search).has("debug");

export function previewImage(file) {
	const url = URL.createObjectURL(file);
	return {
		url,
		async ready() {
			const started = performance.now();
			try {
				const { mimeType, blob } = await prepareImage(file);
				return { mimeType, blob, previewUrl: URL.createObjectURL(blob) };
			} finally {
				if (DEBUG) {
					const ms = Math.round(performance.now() - started);
					console.log(`[webui] ${file.name || "image"} ${file.size}B prepared in ${ms}ms`);
				}
				// the picture is on screen again (or the chip is gone): the old blob URL is no longer needed
				URL.revokeObjectURL(url);
			}
		},
	};
}
