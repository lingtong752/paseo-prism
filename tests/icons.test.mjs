import assert from "node:assert/strict";
import test from "node:test";
import { findSvgIconProblem } from "@getpaseo/plugin";
import { companionIcons, inlineSvgMarkup } from "../shared/icons.ts";

test("all companionIcons pass Paseo SVG validation with unified 16x16 / 1.35px style", () => {
  const entries = Object.entries(companionIcons);
  assert.ok(entries.length >= 15, "expected full icon catalog");

  for (const [key, icon] of entries) {
    assert.equal(findSvgIconProblem(icon.svg), null, `icon "${key}" should pass findSvgIconProblem`);
    assert.match(icon.svg, /viewBox="0 0 16 16"/, `icon "${key}" should use 16x16 viewBox`);
    assert.match(icon.svg, /stroke="currentColor"/, `icon "${key}" should tint via currentColor`);
    assert.match(icon.svg, /stroke-width="1\.35"/, `icon "${key}" should use unified 1.35px stroke`);
  }
});

test("inlineSvgMarkup adds explicit size without breaking SVG validity", () => {
  const markup = inlineSvgMarkup(companionIcons.sideChat, 13);
  assert.match(markup, /width="13" height="13"/);
  assert.match(markup, /aria-hidden="true"/);
});
