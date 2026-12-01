import { useId, useRef, useState } from "preact/hooks";
import { errorMessage } from "../../api/protocol.ts";
import { focusControl } from "../../features/preferences/inputFocus.ts";
import { ScopePicker } from "./ScopePicker.tsx";
import { PickerIcon } from "../PickerIcon.tsx";

const matchers = [
  ["user_is", "From a user"],
  ["user_not", "From anyone except a user"],
  ["user_role", "From a role"],
  ["mentions_me", "Direct mentions"],
  ["mentions_all", "@all mentions"],
  ["is_reply_to_me", "Replies to you"],
  ["contains_keyword", "Contains a keyword"],
  ["contains_media", "Contains an attachment"],
  ["all", "All messages"],
  ["none", "No messages"],
] as const;

export function NotificationRules({
  value,
  users,
  onSave,
}: {
  value: string | undefined;
  users: string[];
  onSave: (value: string | null) => Promise<void>;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const addButton = useRef<HTMLButtonElement>(null);
  const title = useId();
  const matchId = useId();
  const actorId = useId();
  const [type, setType] = useState("user_is");
  const [actor, setActor] = useState("");
  const [keyword, setKeyword] = useState("");
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");
  const [formError, setFormError] = useState("");
  const rules = value?.split(";").map((rule) => rule.trim()) ?? [];
  const user = type === "user_is" || type === "user_not";
  const role = type === "user_role";
  const standalone = type === "all" || type === "none";
  const hasStandalone = rules.some((rule) =>
    /^(all|none|off|mentions)$/u.test(rule),
  );
  const needsKeyword = type === "contains_keyword";
  const available = rules.length < 16 && !hasStandalone;

  async function saveRule() {
    if (!available || saving) return;
    setFormError("");
    const phrase = keyword.trim();
    if ((user || role) && !actor) {
      setFormError(`Choose ${role ? "a role" : "a user"}.`);
      return;
    }
    if (
      (needsKeyword && !phrase) ||
      /[;\p{Cc}]/u.test(phrase) ||
      Array.from(phrase).length > 100
    ) {
      setFormError(
        "Enter a keyword of up to 100 characters without semicolons.",
      );
      return;
    }
    if (standalone && rules.length) {
      setFormError("Remove the other rules before adding this one.");
      return;
    }
    const keywordRule = phrase ? `contains_keyword:${phrase}` : "";
    const rule =
      user || role
        ? `${type}:${actor}${keywordRule ? ` ${keywordRule}` : ""}`
        : needsKeyword
          ? keywordRule
          : type;
    if (rules.includes(rule)) {
      setFormError("This rule is already in the list.");
      return;
    }
    const next = [...rules, rule].join("; ");
    if (new TextEncoder().encode(next).length > 1024) {
      setFormError("These rules exceed the 1,024-byte limit.");
      return;
    }
    setSaving(true);
    try {
      await onSave(next);
      dialog.current?.close();
    } catch (cause) {
      setFormError(errorMessage(cause));
    } finally {
      setSaving(false);
    }
  }

  async function removeRule(index: number, trigger: HTMLButtonElement) {
    if (saving) return;
    if (document.activeElement === trigger)
      focusControl(addButton.current, { preventScroll: true });
    setSaving(true);
    setError("");
    try {
      await onSave(rules.filter((_, i) => i !== index).join("; ") || null);
    } catch (cause) {
      setError(errorMessage(cause));
    } finally {
      setSaving(false);
    }
  }

  return (
    <section class="conversation-info-group conversation-notification-rules">
      <h3>Custom filters</h3>
      <p class="account-summary">
        Custom filters replace the default options for this conversation. A
        message alerts if it matches any rule.
      </p>
      <ul class="conversation-info-members">
        {rules.map((rule, index) => (
          <li class="conversation-notification-row" key={`${index}:${rule}`}>
            <code>{rule}</code>
            <button
              class="displayname-record-remove conversation-rule-remove"
              type="button"
              disabled={saving}
              aria-label={`Remove rule ${rule}`}
              onClick={(event) => {
                removeRule(index, event.currentTarget).catch((cause: unknown) =>
                  setError(errorMessage(cause)),
                );
              }}
            >
              Remove
            </button>
          </li>
        ))}
        <li>
          <button
            ref={addButton}
            type="button"
            class="conversation-settings-row"
            aria-haspopup="dialog"
            aria-disabled={!available || saving}
            onClick={() => {
              if (!available || saving) return;
              setType("user_is");
              setActor("");
              setKeyword("");
              setFormError("");
              setError("");
              dialog.current?.showModal();
            }}
          >
            <PickerIcon name="plus" />
            <span>Add filter rule</span>
          </button>
        </li>
      </ul>
      {!available && (
        <p class="account-summary">
          {hasStandalone
            ? "Remove the standalone rule to add another filter."
            : "This conversation has the maximum of 16 rules."}
        </p>
      )}
      {error && (
        <p class="account-error" role="alert">
          {error}
        </p>
      )}
      <dialog
        ref={dialog}
        class="delete-confirmation conversation-management-dialog"
        aria-labelledby={title}
        onCancel={(event) => {
          if (saving) event.preventDefault();
        }}
      >
        <h1 id={title}>Add filter rule</h1>
        <form
          onSubmit={(event) => {
            event.preventDefault();
            saveRule().catch((cause: unknown) =>
              setFormError(errorMessage(cause)),
            );
          }}
        >
          <fieldset class="conversation-rule-fields" disabled={saving}>
            <div class="conversation-rule-field">
              <label id={`${matchId}-label`} for={matchId}>
                Match
              </label>
              <ScopePicker
                id={matchId}
                label="Match"
                labelId={`${matchId}-label`}
                scopes={matchers.map(([id, label]) => ({ id, label }))}
                selected={{
                  id: type,
                  label: matchers.find(([id]) => id === type)?.[1] ?? type,
                }}
                saving={saving}
                onChoose={(value) => {
                  if (!value) return;
                  setType(value);
                  setActor("");
                  setKeyword("");
                }}
              />
            </div>
            {(user || role) && (
              <div class="conversation-rule-field" key={role ? "role" : "user"}>
                <label id={`${actorId}-label`} for={actorId}>
                  {role ? "Actor role" : "Actor"}
                </label>
                <ScopePicker
                  id={actorId}
                  label={role ? "Actor role" : "Actor"}
                  labelId={`${actorId}-label`}
                  scopes={(role ? ["user", "admin", "su"] : users).map(
                    (name) => ({ id: name, label: role ? name : `@${name}` }),
                  )}
                  selected={{
                    id: actor,
                    label: actor
                      ? role
                        ? actor
                        : `@${actor}`
                      : `Choose ${role ? "a role" : "a user"}`,
                  }}
                  saving={saving}
                  onChoose={(value) => setActor(value ?? "")}
                />
              </div>
            )}
            {(user || role || needsKeyword) && (
              <label>
                {needsKeyword ? "Keyword" : "Keyword (optional)"}
                <input
                  type="text"
                  value={keyword}
                  required={needsKeyword}
                  onInput={(event) => setKeyword(event.currentTarget.value)}
                />
              </label>
            )}
          </fieldset>
          {(user || role || needsKeyword) && (
            <p class="account-summary">
              {needsKeyword
                ? "Keywords are case-sensitive."
                : "Both the actor and keyword must match. Keywords are case-sensitive."}
            </p>
          )}
          {formError && (
            <p class="account-error" role="alert">
              {formError}
            </p>
          )}
          <div class="delete-confirmation-actions">
            <button
              type="button"
              disabled={saving}
              onClick={() => dialog.current?.close()}
            >
              Cancel
            </button>
            <button type="submit" class="confirm-delete" disabled={saving}>
              {saving ? "Saving…" : "Add"}
            </button>
          </div>
        </form>
      </dialog>
    </section>
  );
}
