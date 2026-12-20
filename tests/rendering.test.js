import test from "node:test";
import assert from "node:assert/strict";
import katex from "katex";
import { renderMarkdown, mathRenderer } from "../web/src/markdown.js";
import { mdOf } from "../web/src/message-utils.js";

test("plain text does not need a math module, cached math updates when the parser arrives", () => {
	assert.equal(renderMarkdown("**hello**"), "<p><strong>hello</strong></p>");
	assert.equal(mathRenderer.value, null);
	const block = { text: "inline $x^2$" };
	assert.match(mdOf(block), /x\^2/);
	mathRenderer.value = katex;
	assert.match(mdOf(block), /class="katex"/);
	assert.match(renderMarkdown("$$x$$ and the rest"), /and the rest/);
});

test("links keep formatted labels and do not interpolate inline markup into the URL", () => {
	assert.match(renderMarkdown("[**site**](https://example.org/a?x=1&y=2)"), /href="https:\/\/example.org\/a\?x=1&amp;y=2".*<strong>site<\/strong>/);
	assert.doesNotMatch(renderMarkdown("[site](https://example.org/`code`)"), /href=/);
	assert.doesNotThrow(() => renderMarkdown("\u00010\u0001 \u000015\u0000"));
	assert.match(renderMarkdown("<script>"), /&lt;script&gt;/);
});

test("fences with language metadata only close on a matching fence", () => {
	const source = ["````js filename=test", "```", "~~~", "<div>", "````", "after"].join("\n");
	const html = renderMarkdown(source);
	assert.match(html, /code-lang">js</);
	assert.match(html, /<code>```\n~~~\n&lt;div&gt;<\/code>/);
	assert.match(html, /<p>after<\/p>/);
});
