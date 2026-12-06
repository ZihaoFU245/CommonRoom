import assert from "node:assert/strict";
import test from "node:test";
import {
  applyAppearance,
  bootAppearance,
  saveStartupAppearance,
} from "../src/features/preferences/appearance.ts";
import { derivePalette } from "../src/features/preferences/palette.ts";

test("appearance bootstrap applies saved fonts and custom palette before render", (t) => {
  const properties = new Map();
  let browserColor;
  const root = {
    dataset: {},
    style: {
      setProperty: (key, value) => properties.set(key, value),
      removeProperty: (key) => properties.delete(key),
    },
  };
  const entries = new Map([
    ["commonroom-page-title", "My chat tab"],
    ["commonroom-fonts", '{"chat":22,"ui":18}'],
    ["commonroom-theme", "custom"],
    ["commonroom-palette", '{"base":"#123456","accent":"#abcdef"}'],
  ]);
  for (const [key, value] of Object.entries({
    document: {
      baseURI: "https://chat.example/chat/",
      documentElement: root,
      querySelector(selector) {
        assert.equal(selector, 'meta[name="theme-color"]');
        return {
          setAttribute(name, value) {
            assert.equal(name, "content");
            browserColor = value;
          },
        };
      },
    },
    window: { matchMedia: () => ({ matches: true }) },
    localStorage: {
      getItem: (key) => entries.get(key) ?? null,
      setItem: (key, value) => entries.set(key, value),
    },
  })) {
    const original = Object.getOwnPropertyDescriptor(globalThis, key);
    Object.defineProperty(globalThis, key, { configurable: true, value });
    t.after(() => {
      if (original) Object.defineProperty(globalThis, key, original);
      else delete globalThis[key];
    });
  }
  bootAppearance();
  assert.equal(document.title, "My chat tab");
  assert.equal(properties.get("--chat-font-size"), "22px");
  assert.equal(properties.get("--ui-font-size"), "18px");
  const palette = derivePalette("#123456", "#abcdef");
  assert.equal(root.dataset.theme, palette.polarity);
  assert.equal(browserColor, palette.tokens.sidebar);
  for (const [key, value] of Object.entries(palette.tokens))
    assert.equal(properties.get(`--${key}`), value);
  saveStartupAppearance("light", { base: "#123456", accent: "#abcdef" });
  bootAppearance();
  assert.equal(root.dataset.theme, "light");
  assert.equal(browserColor, "#f4f4f5");

  globalThis.localStorage.getItem = (key) => {
    if (key === "commonroom-fonts") throw new Error("Font read failed");
    return entries.get(key) ?? null;
  };
  bootAppearance();
  assert.equal(document.title, "My chat tab");
  assert.equal(properties.get("--chat-font-size"), "16px");
  globalThis.localStorage.getItem = () => {
    throw new Error("Unexpected storage failure");
  };
  assert.doesNotThrow(bootAppearance);
  assert.equal(document.title, "CommonRoom");
  assert.equal(root.dataset.theme, "dark");
  assert.equal(properties.get("--chat-font-size"), "16px");
  assert.equal(properties.get("--ui-font-size"), "14px");
  assert.equal(properties.has("--sidebar"), false);
  assert.equal(browserColor, "#000000");

  applyAppearance("light", true, { base: "#123456", accent: "#abcdef" });
  assert.equal(root.dataset.theme, "light");
  assert.equal(browserColor, "#f4f4f5");

  applyAppearance("custom", false, {
    base: "#ffffff",
    accent: "#123456",
    sidebar: "#dce6ef",
  });
  assert.equal(browserColor, "#dce6ef");
  assert.equal(properties.get("--sidebar"), browserColor);
});
