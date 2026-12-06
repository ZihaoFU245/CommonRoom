import { readStorage } from "../../api/browserStorage.ts";
const latexKey = "commonroom-markdown-latex";
const nameColorsKey = "commonroom-name-colors";
const messageBarsKey = "commonroom-message-bars";
const messageBarOpacityKey = "commonroom-message-bar-opacity";
const nameBordersKey = "commonroom-name-borders";

export function loadLatex(): boolean {
  return readStorage(latexKey) === "on";
}

export function loadMessageBars(): boolean {
  return readStorage(messageBarsKey) !== "off";
}

export function loadNameBorders(): boolean {
  return readStorage(nameBordersKey) === "on";
}

export function loadNameColors(): boolean {
  return readStorage(nameColorsKey) !== "off";
}

const defaultMessageBarOpacity = 50;
function normalizeMessageBarOpacity(value: number): number {
  return Number.isFinite(value)
    ? Math.min(100, Math.max(0, Math.round(value)))
    : defaultMessageBarOpacity;
}
export function loadMessageBarOpacity(): number {
  const value = readStorage(messageBarOpacityKey);
  return value?.trim()
    ? normalizeMessageBarOpacity(Number(value))
    : defaultMessageBarOpacity;
}
