import { focusControl } from "../features/preferences/inputFocus.ts";
import { useRef, useState } from "preact/hooks";
import { errorMessage } from "../api/protocol.ts";
import type { Aliases } from "../features/conversation/aliases.ts";
import { PickerIcon } from "./PickerIcon.tsx";
import { redactCommand } from "../features/conversation/console.ts";

export function AliasSettings({
  aliases,
  onSave,
  onRemove,
}: {
  aliases: Aliases;
  onSave: (name: string, target: string) => void;
  onRemove: (name: string) => void;
}) {
  const [name, setName] = useState("");
  const [target, setTarget] = useState("");
  const [feedback, setFeedback] = useState("");
  const [failed, setFailed] = useState(false);
  const nameInput = useRef<HTMLInputElement>(null);
  const mappings = Object.entries(aliases).sort(([a], [b]) =>
    a.localeCompare(b),
  );
  return (
    <div class="security-settings">
      <section>
        <form
          class="account-form alias-form security-settings-rows"
          onSubmit={(event) => {
            event.preventDefault();
            try {
              onSave(name, target);
              setFailed(false);
              setFeedback("Alias saved.");
              setName("");
              setTarget("");
            } catch (error: unknown) {
              setFailed(true);
              setFeedback(errorMessage(error));
            }
          }}
        >
          <label class="storage-settings-row" for="alias-name">
            <strong>Alias</strong>
            <input
              id="alias-name"
              ref={nameInput}
              value={name}
              placeholder="/rooms"
              autoComplete="off"
              spellcheck={false}
              required
              onInput={(event) => setName(event.currentTarget.value)}
            />
          </label>
          <label class="storage-settings-row" for="alias-target">
            <strong>Expands to</strong>
            <input
              id="alias-target"
              value={target}
              placeholder="/room ls"
              autoComplete="off"
              spellcheck={false}
              required
              onInput={(event) => setTarget(event.currentTarget.value)}
            />
          </label>
          <div class="storage-settings-row">
            <small>Shared across accounts in this browser.</small>
            <button type="submit">
              {Object.hasOwn(aliases, name.trim().replace(/^\/?/, "/"))
                ? "Update alias"
                : "Save alias"}
            </button>
          </div>
        </form>
        {feedback && (
          <p
            class={`security-settings-feedback ${failed ? "account-error" : "account-feedback"}`}
            role="status"
          >
            {feedback}
          </p>
        )}
      </section>
      {mappings.length > 0 && (
        <section>
          <h3 class="security-settings-heading">Saved aliases</h3>

          <ul
            class="alias-list security-settings-rows"
            aria-label="Saved aliases"
          >
            {mappings.map(([alias, expansion]) => (
              <li key={alias}>
                <div class="alias-mapping">
                  <code>{alias}</code>
                  <span>→</span>
                  <code>{redactCommand(expansion)}</code>
                </div>
                <div class="alias-actions">
                  <button
                    type="button"
                    class="conversation-appearance-action conversation-pen"
                    aria-label={`Edit ${alias}`}
                    onClick={() => {
                      setName(alias);
                      setTarget(expansion);
                      setFeedback("");
                      focusControl(nameInput.current);
                    }}
                  />
                  <button
                    type="button"
                    class="conversation-appearance-action"
                    aria-label={`Remove ${alias}`}
                    onClick={() => {
                      try {
                        onRemove(alias);
                        if (name.trim() === alias) {
                          setName("");
                          setTarget("");
                        }
                        setFailed(false);
                        setFeedback(`Removed ${alias}.`);
                      } catch (error: unknown) {
                        setFailed(true);
                        setFeedback(errorMessage(error));
                      }
                    }}
                  >
                    <PickerIcon name="delete" />
                  </button>
                </div>
              </li>
            ))}
          </ul>
        </section>
      )}
    </div>
  );
}
