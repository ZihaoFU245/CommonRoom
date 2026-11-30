import { HtmlSource } from "./HtmlSource.tsx";
import type { ComponentChildren } from "preact";
import { useContext } from "preact/hooks";
import { HtmlGateContext, type HtmlGateMode } from "./HtmlGateContext.ts";

export interface HtmlCoverProps {
  text: string;
  messageKey: string;
  choiceKey?: string;
  consentText?: string;
  children?: ComponentChildren;
}
export function HtmlCover({
  text,
  messageKey,
  children,
  choiceKey = messageKey,
  consentText = text,
}: HtmlCoverProps) {
  const gates = useContext(HtmlGateContext);
  const choice = gates?.choices.get(choiceKey);
  const mode = choice?.text === consentText ? choice.mode : null;
  function select(next: HtmlGateMode) {
    gates?.change(
      choiceKey,
      messageKey,
      consentText,
      mode === next ? null : next,
    );
  }
  return (
    <div class="html-gate">
      <div class="html-gate-controls" role="group" aria-label="HTML content">
        <span class="html-gate-label">HTML content</span>
        <div class="html-gate-actions">
          <button
            type="button"
            aria-expanded={mode === "text"}
            onClick={() => select("text")}
          >
            Show text
          </button>
          <button
            type="button"
            class="primary"
            aria-expanded={mode === "render"}
            onClick={() => select("render")}
          >
            Render HTML
          </button>
        </div>
      </div>
      <div class="html-gate-panel">
        <div class="html-gate-content">
          {mode === "text" && <HtmlSource text={text} />}
          {mode === "render" && (
            <div class="html-gate-preview">
              {children ?? <p role="status">Loading HTML preview…</p>}
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
