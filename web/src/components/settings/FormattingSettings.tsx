import { useEffect, useRef, useState } from "preact/hooks";
import { focusControl } from "../../features/preferences/inputFocus.ts";
import {
  defaultPageTitle,
  loadPageTitle,
  savePageTitle,
} from "../../features/preferences/settings.ts";
import { useMessagePreviewHeight } from "../../hooks/useMessagePreviewHeight.ts";
import {
  messagePreviewMin,
  messagePreviewMax,
  messagePreviewStep,
} from "../../features/preferences/messagePreview.ts";
import { ProfileToggleRow } from "./ProfileToggleRow.tsx";
import type { SettingsProps } from "./types.ts";

export function FormattingSettings({
  alwaysSendWithEnter,
  onAlwaysSendWithEnterChange,
  nameColors,
  onNameColorsChange,
  markdown,
  onMarkdownChange,
  latex,
  onLatexChange,
  messageBars,
  onMessageBarsChange,
  nameBorders,
  onNameBordersChange,
  showBotStatus,
  onShowBotStatusChange,
}: Pick<
  SettingsProps,
  | "alwaysSendWithEnter"
  | "onAlwaysSendWithEnterChange"
  | "nameColors"
  | "onNameColorsChange"
  | "markdown"
  | "onMarkdownChange"
  | "latex"
  | "onLatexChange"
  | "messageBars"
  | "onMessageBarsChange"
  | "nameBorders"
  | "onNameBordersChange"
  | "showBotStatus"
  | "onShowBotStatusChange"
>) {
  const [previewHeight, setPreviewHeight] = useMessagePreviewHeight();
  const [pageTitle, setPageTitle] = useState(loadPageTitle);
  const [titleDraft, setTitleDraft] = useState<string | null>(null);
  const [titleFeedback, setTitleFeedback] = useState("");
  const titleInput = useRef<HTMLInputElement>(null);
  const titleButton = useRef<HTMLButtonElement>(null);
  const editingTitle = titleDraft !== null;
  useEffect(() => {
    if (editingTitle) focusControl(titleInput.current);
  }, [editingTitle]);
  function closeTitleEditor() {
    setTitleDraft(null);
    focusControl(titleButton.current);
  }
  const previewLabel =
    previewHeight === messagePreviewMax
      ? "Show full messages"
      : `${previewHeight}px`;
  return (
    <div class="security-settings">
      <div class="security-settings-rows">
        <div class="account-setting-row profile-title-row">
          <div class="account-setting-detail">
            <strong>Page title</strong>
            <p>{pageTitle || defaultPageTitle}</p>
          </div>
          <button
            type="button"
            class="conversation-appearance-action conversation-pen"
            ref={titleButton}
            aria-label="Edit page title"
            aria-expanded={editingTitle}
            aria-controls={editingTitle ? "page-title-editor" : undefined}
            onClick={() => {
              setTitleFeedback("");
              if (editingTitle) closeTitleEditor();
              else setTitleDraft(pageTitle);
            }}
          />
        </div>
        {editingTitle && (
          <form
            class="account-form account-editor profile-title-editor"
            id="page-title-editor"
            onSubmit={(event) => {
              event.preventDefault();
              const value = new FormData(event.currentTarget).get("page-title");
              const title = typeof value === "string" ? value.trim() : "";
              if (!savePageTitle(title)) {
                setTitleFeedback(
                  "Could not save the page title in this browser.",
                );
                return;
              }
              document.title = title || defaultPageTitle;
              setPageTitle(title);
              setTitleFeedback("Page title saved.");
              closeTitleEditor();
            }}
          >
            <label for="page-title">Page title</label>
            <input
              id="page-title"
              name="page-title"
              type="text"
              ref={titleInput}
              placeholder={defaultPageTitle}
              aria-describedby="page-title-description"
              value={titleDraft}
              onInput={(event) => {
                setTitleDraft(event.currentTarget.value);
                setTitleFeedback("");
              }}
            />
            <p id="page-title-description" class="account-summary">
              Applies in this browser. Leave blank to use CommonRoom.
            </p>
            <div class="account-editor-actions">
              <button type="submit">Save title</button>
              <button
                type="button"
                class="account-cancel"
                onClick={() => {
                  setTitleFeedback("");
                  closeTitleEditor();
                }}
              >
                Cancel
              </button>
            </div>
          </form>
        )}
        <span class="profile-title-feedback" role="status">
          {titleFeedback}
        </span>
      </div>
      <section>
        <h3 class="security-settings-heading">Composing</h3>
        <div class="security-settings-rows">
          <ProfileToggleRow
            title="Always send with Enter"
            description="Applies only in this browser. Press Shift+Enter for a new line."
            descriptionId="enter-send-description"
            id="enter-send"
            checked={alwaysSendWithEnter}
            onChange={onAlwaysSendWithEnterChange}
          />
          <ProfileToggleRow
            title="Enable Markdown"
            description="Format new messages with Markdown."
            descriptionId="markdown-preference-description"
            checked={markdown}
            onChange={onMarkdownChange}
          />
          <ProfileToggleRow
            title="Enable LaTeX math"
            description="Render equations in Markdown messages."
            descriptionId="latex-preference-description"
            checked={latex}
            onChange={onLatexChange}
          />
        </div>
      </section>
      <section>
        <h3 class="security-settings-heading">Message display</h3>
        <div class="security-settings-rows">
          <ProfileToggleRow
            title="Show name colors"
            description="Show each person's chosen name color. Choose your color in Appearance."
            descriptionId="name-colors-preference-description"
            checked={nameColors}
            onChange={onNameColorsChange}
          />
          <ProfileToggleRow
            title="Show message color bars"
            description="Mark messages with their author’s name color. Adjust bar opacity in Appearance."
            descriptionId="message-bars-preference-description"
            checked={messageBars}
            onChange={onMessageBarsChange}
          />
          <ProfileToggleRow
            title="Show name borders"
            description="Frame author names in a rounded badge. Synced across your devices."
            descriptionId="name-borders-preference-description"
            checked={nameBorders}
            onChange={onNameBordersChange}
          />
          <ProfileToggleRow
            title="Show bot status"
            description="Show when bots are working and preview their drafts above the composer."
            descriptionId="bot-status-preference-description"
            checked={showBotStatus}
            onChange={onShowBotStatusChange}
          />
          <div class="font-setting profile-preview-height">
            <label for="message-preview-height">Message preview height</label>
            <output for="message-preview-height">{previewLabel}</output>
            <input
              id="message-preview-height"
              type="range"
              min={messagePreviewMin}
              max={messagePreviewMax}
              step={messagePreviewStep}
              value={previewHeight}
              aria-valuetext={previewLabel}
              onInput={(event) =>
                setPreviewHeight(event.currentTarget.valueAsNumber)
              }
            />
          </div>
        </div>
      </section>
    </div>
  );
}
