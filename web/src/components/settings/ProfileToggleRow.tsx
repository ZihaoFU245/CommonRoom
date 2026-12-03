import { useId } from "preact/hooks";

export function ProfileToggleRow({
  title,
  description,
  descriptionId,
  id,
  checked,
  disabled,
  onChange,
}: {
  title: string;
  description?: string;
  descriptionId?: string;
  id?: string;
  checked: boolean;
  disabled?: boolean;
  onChange: (checked: boolean) => void;
}) {
  const titleId = useId();
  const hintId = descriptionId ?? `${titleId}-description`;
  return (
    <label class="conversation-notification-row profile-toggle-row">
      <span class="profile-toggle-copy">
        <strong id={titleId}>{title}</strong>
        {description && <span id={hintId}>{description}</span>}
      </span>
      <input
        id={id}
        type="checkbox"
        checked={checked}
        disabled={disabled}
        aria-labelledby={titleId}
        aria-describedby={description ? hintId : undefined}
        onChange={(event) => onChange(event.currentTarget.checked)}
      />
    </label>
  );
}
