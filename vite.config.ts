import { readFileSync } from "node:fs";
import tailwindcss from "@tailwindcss/vite";
import react from "@vitejs/plugin-react";
import { InlineLoader } from "generative-loaders";
import postcss from "postcss";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { defineConfig, type Plugin } from "vite";

// The password gate cannot fetch the app bundle. Prerender just its loader
// and the matching rules so the extension still works without React installed.
const loginLoader = (): Plugin => ({
	name: "login-loader",
	apply: "build",
	generateBundle() {
		const html = renderToStaticMarkup(createElement(InlineLoader, { variant: "orbit", size: 16 }));
		const sheet = postcss.parse(readFileSync(new URL(import.meta.resolve("generative-loaders/styles.css")), "utf8"));
		const css = sheet.nodes.filter(node =>
			(node.type === "rule" && /\.il-(loader|orbit)\b/.test(node.selector)) ||
			(node.type === "atrule" && node.name === "keyframes" && node.params === "il-turn")
		).join("\n");
		this.emitFile({ type: "asset", fileName: "login-loader.json", source: JSON.stringify({ html, css }) });
	},
});

/**
 * KaTeX ships every glyph in ttf, woff and woff2 and its stylesheet lists all three, which would put
 * 1.2 MB of fonts in the bundle for browsers that would only ever fetch the woff2. Everything this
 * page supports reads woff2, so the other two formats are dropped from the @font-face rules.
 */
const woff2Only = (): Plugin => ({
	name: "katex-woff2-only",
	enforce: "pre",
	transform(code, id) {
		if (!/katex[/\\].*\.css$/.test(id)) return null;
		return code.replace(/@font-face\s*{[^}]*}/g, (rule) => {
			const woff2 = rule.match(/url\(\s*["']?([^"')]+\.woff2)\s*["']?\s*\)/);
			if (!woff2) return rule;
			return rule.replace(/src\s*:[^;}]*/, `src: url(${woff2[1]}) format("woff2")`);
		});
	},
});

// WEBUI_TARGET=http://127.0.0.1:PORT npm run dev
// then open http://127.0.0.1:5173/?t=TOKEN with the token printed by /webui.
const target = process.env.WEBUI_TARGET;

export default defineConfig({
	root: "web",
	plugins: [woff2Only(), loginLoader(), react(), tailwindcss()],
	// Relative asset URLs: the bundle works at / and under a tunnel prefix (/t/<id>/) without
	// relying on the edge rewriting index.html.
	base: "./",
	build: { outDir: "dist", emptyOutDir: true },
	server: target ? { proxy: { "/api": { target, changeOrigin: true } } } : undefined,
});
