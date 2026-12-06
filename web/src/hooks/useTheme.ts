import { useLayoutEffect, useMemo, useState } from "preact/hooks";
import { useAccountPreference } from "./useAccountPreference.ts";
import {
  applyAppearance,
  loadStartupAppearance,
  saveStartupAppearance,
} from "../features/preferences/appearance.ts";
import { defaultPaletteLevel } from "../features/preferences/palette.ts";
import {
  seedSettings,
  themeSetting,
  type Seeds,
  type Theme,
} from "../features/preferences/settings.ts";

export function useTheme() {
  const [local] = useState(loadStartupAppearance);
  const [choice, setChoice] = useAccountPreference("theme", local.theme);
  const [base, setBase] = useAccountPreference(
    "palette.base",
    local.seeds.base,
  );
  const [accent, setAccent] = useAccountPreference(
    "palette.accent",
    local.seeds.accent,
  );
  const [sidebar, setSidebar] = useAccountPreference(
    "palette.sidebar",
    local.seeds.sidebar ?? "auto",
  );
  const [textTone, setTextTone] = useAccountPreference(
    "palette.text_tone",
    String(local.seeds.textTone ?? defaultPaletteLevel),
  );
  const [borderStrength, setBorderStrength] = useAccountPreference(
    "palette.border_strength",
    String(local.seeds.borderStrength ?? defaultPaletteLevel),
  );
  const theme = themeSetting(choice);
  const seeds = useMemo(
    () =>
      seedSettings({
        base,
        accent,
        sidebar,
        textTone: Number(textTone),
        borderStrength: Number(borderStrength),
      }),
    [base, accent, sidebar, textTone, borderStrength],
  );
  useLayoutEffect(() => {
    const system = window.matchMedia("(prefers-color-scheme: dark)");
    const sync = () => applyAppearance(theme, system.matches, seeds);
    sync();
    saveStartupAppearance(theme, seeds);
    if (theme !== "system") return;
    system.addEventListener("change", sync);
    return () => system.removeEventListener("change", sync);
  }, [theme, seeds]);
  return {
    theme,
    setTheme: (value: Theme) => setChoice(value),
    seeds,
    setSeeds: ({
      base,
      accent,
      sidebar,
      textTone,
      borderStrength,
    }: Partial<Seeds>) => {
      if (base !== undefined) setBase(base);
      if (accent !== undefined) setAccent(accent);
      if (sidebar !== undefined) setSidebar(sidebar);
      if (textTone !== undefined) setTextTone(String(textTone));
      if (borderStrength !== undefined)
        setBorderStrength(String(borderStrength));
    },
  };
}
