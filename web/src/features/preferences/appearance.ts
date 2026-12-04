import { controlMotion } from "./motion.ts";
import { defaultSeeds, derivePalette, paletteTokens } from "./palette.ts";
import { presetPalettes } from "./presetPalettes.ts";
import {
  defaultTheme,
  defaultFonts,
  defaultPageTitle,
  loadFonts,
  loadPageTitle,
  loadSeeds,
  loadTheme,
  resolvesToDark,
  type Seeds,
  type Theme,
} from "./settings.ts";

/** Writes a resolved appearance onto the document. */
export function applyAppearance(
  theme: Theme,
  systemDark: boolean,
  seeds: Seeds,
) {
  const root = document.documentElement;
  root.style.setProperty(
    "--control-motion-duration",
    `${controlMotion.duration}ms`,
  );
  root.style.setProperty("--control-motion-easing", controlMotion.easing);
  const custom =
    theme === "custom" ? derivePalette(seeds.base, seeds.accent, seeds) : null;
  const polarity =
    custom?.polarity ?? (resolvesToDark(theme, systemDark) ? "dark" : "light");
  for (const token of paletteTokens) {
    if (custom) root.style.setProperty(`--${token}`, custom.tokens[token]);
    else root.style.removeProperty(`--${token}`);
  }
  root.dataset["theme"] = polarity;
  document
    .querySelector('meta[name="theme-color"]')
    ?.setAttribute(
      "content",
      custom?.tokens.sidebar ?? presetPalettes[polarity].sidebar,
    );
}

/**
 * Applied once at startup, before the first render, so a saved choice is
 * already on the document when the app paints. Blocked storage still follows
 * the system preference rather than leaving the document unstyled.
 */
export function bootAppearance() {
  const systemDark = window.matchMedia("(prefers-color-scheme: dark)").matches;
  try {
    document.title = loadPageTitle() || defaultPageTitle;
  } catch {
    document.title = defaultPageTitle;
  }
  try {
    const fonts = loadFonts();
    document.documentElement.style.setProperty(
      "--chat-font-size",
      `${fonts.chat}px`,
    );
    document.documentElement.style.setProperty(
      "--ui-font-size",
      `${fonts.ui}px`,
    );
    applyAppearance(loadTheme(), systemDark, loadSeeds());
  } catch {
    document.documentElement.style.setProperty(
      "--chat-font-size",
      `${defaultFonts.chat}px`,
    );
    document.documentElement.style.setProperty(
      "--ui-font-size",
      `${defaultFonts.ui}px`,
    );
    applyAppearance(defaultTheme, systemDark, { ...defaultSeeds });
  }
}
