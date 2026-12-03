import { useExternalAvatars } from "../../hooks/useExternalAvatars.ts";
import { useEffect, useState } from "preact/hooks";
import { api } from "../../api/client.ts";
import { errorMessage } from "../../api/protocol.ts";
import { saveDeviceSignInChoice } from "../../features/preferences/deviceSignIn.ts";
import { ProfileToggleRow } from "./ProfileToggleRow.tsx";
import { SignedInDevices } from "./SignedInDevices.tsx";
import type { SettingsProps } from "./types.ts";

export function SecuritySettings({
  state,
  allowHtml,
  onAllowHtmlChange,
}: Pick<SettingsProps, "state" | "allowHtml" | "onAllowHtmlChange">) {
  const [externalAvatars, setExternalAvatars] = useExternalAvatars();
  const account = state.account_access.id;
  const [keep, setKeep] = useState<boolean>();
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");
  useEffect(() => {
    const controller = new AbortController();
    api.sessionDuration(controller.signal).then(
      (session) => {
        if (session.account_id === account && !controller.signal.aborted)
          setKeep(session.keep_logged_in);
      },
      (cause: unknown) => {
        if (!controller.signal.aborted) setError(errorMessage(cause));
      },
    );
    return () => controller.abort();
  }, [account]);

  function changeDuration(value: boolean) {
    if (keep === undefined || saving) return;
    setKeep(value);
    setSaving(true);
    setError("");
    saveDeviceSignInChoice(account, value)
      .catch((cause: unknown) => {
        setKeep(keep);
        setError(errorMessage(cause));
      })
      .finally(() => setSaving(false));
  }

  return (
    <div class="security-settings">
      <div>
        <div class="security-settings-rows">
          <ProfileToggleRow
            id="device-sign-in"
            title="Keep logged in on this device"
            checked={keep ?? false}
            disabled={keep === undefined || saving}
            onChange={changeDuration}
          />
        </div>
        {error && (
          <p class="security-settings-feedback account-error" role="alert">
            {error}
          </p>
        )}
      </div>
      <SignedInDevices account={account} key={account} />
      <section aria-labelledby="security-content-title">
        <h3 class="security-settings-heading" id="security-content-title">
          Content &amp; privacy
        </h3>
        <div class="security-settings-rows">
          <ProfileToggleRow
            title="Allow HTML"
            description="Previews can run scripts."
            descriptionId="markdown-html-description"
            checked={allowHtml}
            onChange={onAllowHtmlChange}
          />
          <ProfileToggleRow
            title="Load external avatars"
            description="External hosts can see your IP address."
            descriptionId="external-avatars-description"
            checked={externalAvatars}
            onChange={setExternalAvatars}
          />
        </div>
      </section>
    </div>
  );
}
