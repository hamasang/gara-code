import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { htmlToText, resolveToolName } from "./index.js";

describe("htmlToText", () => {
  it("strips tags and keeps text", () => {
    assert.equal(htmlToText("<p>Hello <b>world</b></p>"), "Hello world");
  });

  it("drops script, style, and comments", () => {
    const html = "<script>alert(1)</script><style>p{}</style><!-- note --><p>kept</p>";
    assert.equal(htmlToText(html), "kept");
  });

  it("turns block endings into line breaks", () => {
    assert.equal(htmlToText("<h1>Title</h1><p>one</p><p>two</p>"), "Title\none\ntwo");
  });

  it("renders list items as bullets", () => {
    assert.equal(htmlToText("<ul><li>a</li><li>b</li></ul>"), "- a\n- b");
  });

  it("decodes common entities, ampersand last", () => {
    assert.equal(htmlToText("a &lt;b&gt; &quot;c&quot; &#39;d&#39; &nbsp;e &amp;lt;"), 'a <b> "c" \'d\' e &lt;');
  });

  it("decodes numeric entities and keeps invalid ones literal", () => {
    assert.equal(htmlToText("&#65;&#66;"), "AB");
    assert.equal(htmlToText("&#99999999;"), "&#99999999;");
  });

  it("collapses repeated blank lines to one and squeezes inline whitespace", () => {
    const html = "<div>a</div>\n\n\n\n<div>   b    c </div>";
    assert.equal(htmlToText(html), "a\n\nb c");
  });
});

describe("fetch_url aliases", () => {
  it("maps common fetch alias names", () => {
    for (const alias of ["fetch", "web_fetch", "curl", "wget", "browse", "http_get"]) {
      assert.equal(resolveToolName(alias), "fetch_url");
    }
  });
});
