import { useExternalAvatars } from "../../hooks/useExternalAvatars.ts";
import { ProfileToggleRow } from "./ProfileToggleRow.tsx";
import type { SettingsProps } from "./types.ts";

export function SecuritySettings({
  allowHtml,
  onAllowHtmlChange,
}: Pick<SettingsProps, "allowHtml" | "onAllowHtmlChange">) {
  const [externalAvatars, setExternalAvatars] = useExternalAvatars();
  return (
    <>
      <ProfileToggleRow
        title="Allow HTML"
        description="Offer isolated HTML, CSS and JavaScript previews. Click Render HTML to run a preview. Render content you trust, since previews can run scripts and show misleading content."
        descriptionId="markdown-html-description"
        checked={allowHtml}
        onChange={onAllowHtmlChange}
      />
      <ProfileToggleRow
        title="Load external avatars"
        description="External image hosts receive your IP address and may serve large images. Managed uploads load without this option."
        descriptionId="external-avatars-description"
        checked={externalAvatars}
        onChange={setExternalAvatars}
      />
      <p class="account-summary profile-settings-note">
        External message images load only after you click Load image. Their
        hosts receive your IP address when you choose to load them.
      </p>
    </>
  );
}
