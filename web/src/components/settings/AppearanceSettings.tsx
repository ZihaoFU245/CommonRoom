import { lazy, Suspense } from "preact/compat";
import { useLayoutEffect, useMemo, useRef, useState } from "preact/hooks";
import {
  defaultPaletteLevel,
  defaultSeeds,
  derivePalette,
  parseHex,
} from "../../features/preferences/palette.ts";
import type { Theme } from "../../features/preferences/settings.ts";
import { useSettingsMotion } from "../../hooks/useSettingsMotion.ts";
import type { SettingsProps } from "./types.ts";

const NameColorSettings = lazy(() =>
  import("./NameColorSettings.tsx").then((module) => ({
    default: module.NameColorSettings,
  })),
);

const themes: { value: Theme; label: string }[] = [
  { value: "light", label: "Light" },
  { value: "dark", label: "Dark" },
  { value: "system", label: "System" },
  { value: "custom", label: "Custom" },
];

function SeedField({
  id,
  label,
  value,
  onChange,
  onAuto,
  automatic,
}: {
  id: string;
  label: string;
  value: string;
  onChange: (value: string) => void;
  onAuto?: () => void;
  automatic?: boolean;
}) {
  const [draft, setDraft] = useState(value);
  const submitted = useRef<string | undefined>(undefined);
  useLayoutEffect(() => {
    if (submitted.current !== value) setDraft(value);
    submitted.current = undefined;
  }, [value]);
  const parsed = parseHex(draft);
  function commit(input: string) {
    const color = parseHex(input);
    if (color !== null && color !== value) {
      submitted.current = color;
      onChange(color);
    }
  }
  return (
    <div class="palette-seed">
      <label for={id}>{label}</label>
      <div class="palette-color-controls">
        <input
          class="palette-swatch"
          type="color"
          aria-label={`${label} color picker`}
          value={parsed ?? defaultSeeds.base}
          onInput={(event) => {
            setDraft(event.currentTarget.value);
            commit(event.currentTarget.value);
          }}
        />
        <input
          id={id}
          class="palette-hex"
          type="text"
          spellcheck={false}
          autoComplete="off"
          maxLength={7}
          value={draft}
          aria-invalid={parsed === null}
          onInput={(event) => {
            const input = event.currentTarget.value;
            setDraft(input);
            if (/^#?[a-f\d]{6}$/iu.test(input)) commit(input);
          }}
          onBlur={(event) => {
            const color = parseHex(event.currentTarget.value);
            if (color === null) return;
            setDraft(color);
            commit(color);
          }}
        />
        {onAuto && (
          <button
            type="button"
            class="palette-auto"
            aria-label="Use automatic sidebar color"
            disabled={automatic && draft === value}
            onClick={() => {
              setDraft(value);
              if (!automatic) onAuto();
            }}
          >
            Auto
          </button>
        )}
      </div>
    </div>
  );
}

function PaletteScale({
  id,
  label,
  value = defaultPaletteLevel,
  onChange,
}: {
  id: string;
  label: string;
  value?: number | undefined;
  onChange: (value: number) => void;
}) {
  return (
    <div class="palette-scale">
      <label for={id}>{label}</label>
      <input
        id={id}
        type="range"
        min="0"
        max="100"
        step="1"
        value={value}
        aria-valuetext={value === defaultPaletteLevel ? "Default" : `${value}%`}
        onInput={(event) => onChange(event.currentTarget.valueAsNumber)}
      />
      <output for={id}>{value}%</output>
    </div>
  );
}

export function AppearanceSettings({
  fonts,
  theme,
  seeds,
  onChange,
  onThemeChange,
  onSeedsChange,
  state,
  nameColors,
  onNameColorChange,
  messageBars,
  messageBarOpacity,
  onMessageBarOpacityChange,
}: Pick<
  SettingsProps,
  | "fonts"
  | "theme"
  | "seeds"
  | "onChange"
  | "onThemeChange"
  | "onSeedsChange"
  | "state"
  | "nameColors"
  | "onNameColorChange"
  | "messageBars"
  | "messageBarOpacity"
  | "onMessageBarOpacityChange"
>) {
  const chatSettings = useSettingsMotion<HTMLDivElement>();
  const automaticSidebar = useMemo(
    () =>
      theme === "custom"
        ? derivePalette(seeds.base, seeds.accent).tokens.sidebar
        : seeds.base,
    [theme, seeds.base, seeds.accent],
  );
  return (
    <div class="profile-appearance-settings security-settings">
      <div class="security-settings-rows">
        <div
          class="theme-setting"
          role="group"
          aria-labelledby="appearance-theme-label"
        >
          <span id="appearance-theme-label">Theme</span>
          <div class="theme-choices">
            {themes.map((choice) => (
              <label class="theme-choice" key={choice.value}>
                <input
                  type="radio"
                  name="theme"
                  value={choice.value}
                  checked={theme === choice.value}
                  onChange={() => onThemeChange(choice.value)}
                />
                <span>{choice.label}</span>
              </label>
            ))}
          </div>
          {theme === "custom" && (
            <div class="palette-seeds">
              <SeedField
                id="palette-base"
                label="Surface"
                value={seeds.base}
                onChange={(base) => onSeedsChange({ base })}
              />
              <SeedField
                id="palette-accent"
                label="Accent"
                value={seeds.accent}
                onChange={(accent) => onSeedsChange({ accent })}
              />
              <SeedField
                id="palette-sidebar"
                label="Sidebar color"
                value={seeds.sidebar ?? automaticSidebar}
                onChange={(sidebar) => onSeedsChange({ sidebar })}
                onAuto={() => onSeedsChange({ sidebar: "auto" })}
                automatic={seeds.sidebar === undefined}
              />
              <PaletteScale
                id="palette-text-tone"
                label="Text tone"
                value={seeds.textTone}
                onChange={(textTone) => onSeedsChange({ textTone })}
              />
              <PaletteScale
                id="palette-border-strength"
                label="Border strength"
                value={seeds.borderStrength}
                onChange={(borderStrength) => onSeedsChange({ borderStrength })}
              />
            </div>
          )}
        </div>
        <div class="font-setting">
          <label for="chat-font-size">Chat font size</label>
          <output for="chat-font-size">{fonts.chat}px</output>
          <input
            id="chat-font-size"
            type="range"
            min="14"
            max="24"
            step="1"
            value={fonts.chat}
            onInput={(event) =>
              onChange({
                ...fonts,
                chat: Number(event.currentTarget.value),
              })
            }
          />
        </div>
        <div class="font-setting">
          <label for="ui-font-size">UI font size</label>
          <output for="ui-font-size">{fonts.ui}px</output>
          <input
            id="ui-font-size"
            type="range"
            min="12"
            max="18"
            step="1"
            value={fonts.ui}
            onInput={(event) =>
              onChange({
                ...fonts,
                ui: Number(event.currentTarget.value),
              })
            }
          />
        </div>
      </div>
      <div ref={chatSettings} class="appearance-chat-settings">
        {nameColors && (
          <div class="name-color-controls security-settings-rows">
            <Suspense
              fallback={<p class="account-summary">Loading name colors…</p>}
            >
              <NameColorSettings
                state={state}
                onNameColorChange={onNameColorChange}
              />
            </Suspense>
          </div>
        )}
        {messageBars && (
          <div class="security-settings-rows">
            <div class="font-setting message-bar-opacity-setting">
              <label for="message-bar-opacity">Bar opacity</label>
              <output for="message-bar-opacity">{messageBarOpacity}%</output>
              <input
                id="message-bar-opacity"
                type="range"
                min="0"
                max="100"
                step="1"
                value={messageBarOpacity}
                aria-valuetext={`${messageBarOpacity}%`}
                aria-describedby="message-bar-opacity-description"
                onInput={(event) =>
                  onMessageBarOpacityChange(event.currentTarget.valueAsNumber)
                }
              />
              <p id="message-bar-opacity-description" class="account-summary">
                Fade the message bar without changing names or reply quotes.
                Synced across your devices.
              </p>
            </div>
          </div>
        )}
      </div>
    </div>
  );
}
