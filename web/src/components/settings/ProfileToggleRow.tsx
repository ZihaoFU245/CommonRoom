import { useId } from "preact/hooks";

export function ProfileToggleRow({
  title,
  description,
  descriptionId,
  id,
  checked,
  onChange,
}: {
  title: string;
  description: string;
  descriptionId: string;
  id?: string;
  checked: boolean;
  onChange: (checked: boolean) => void;
}) {
  const titleId = useId();
  return (
    <label class="conversation-notification-row profile-toggle-row">
      <span class="profile-toggle-copy">
        <strong id={titleId}>{title}</strong>
        <span id={descriptionId}>{description}</span>
      </span>
      <input
        id={id}
        type="checkbox"
        checked={checked}
        aria-labelledby={titleId}
        aria-describedby={descriptionId}
        onChange={(event) => onChange(event.currentTarget.checked)}
      />
    </label>
  );
}
