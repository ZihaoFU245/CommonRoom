import { useEffect, useState } from "preact/hooks";
import { errorMessage } from "../../api/protocol.ts";
import { deviceBackground } from "../../features/preferences/deviceBackground.ts";
import { ProfileToggleRow } from "./ProfileToggleRow.tsx";

export function BackgroundSyncSettings({
  pushInstalled,
}: {
  pushInstalled?: boolean;
}) {
  const [settings, setSettings] =
    useState<Awaited<ReturnType<typeof deviceBackground>>>();
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");
  useEffect(() => {
    let active = true;
    deviceBackground().then(
      (value) => {
        if (active) setSettings(value);
      },
      (cause: unknown) => {
        if (active) setError(errorMessage(cause));
      },
    );
    return () => {
      active = false;
    };
  }, []);

  function change(patch: NonNullable<Parameters<typeof deviceBackground>[0]>) {
    setSaving(true);
    setError("");
    deviceBackground(patch)
      .then(setSettings, (cause: unknown) => setError(errorMessage(cause)))
      .finally(() => setSaving(false))
      .catch(() => {});
  }

  const disabled = !settings || saving || !navigator.serviceWorker;
  const availabilityNotice =
    settings &&
    !settings.periodic &&
    (settings.preferences.updates || settings.preferences.messages)
      ? settings.installRequired
        ? "Install CommonRoom and open the installed app to enable periodic checks."
        : "Periodic checks are unavailable in this browser session."
      : undefined;
  if (pushInstalled !== undefined)
    return (
      <>
        <ProfileToggleRow
          title="Sync when a notification arrives"
          description="Allow a notification to fetch recent changes before you open CommonRoom."
          checked={settings?.preferences.push ?? false}
          disabled={
            disabled || !pushInstalled || !settings?.preferences.messages
          }
          onChange={(push) => change({ push })}
        />
        {error && (
          <p class="security-settings-feedback account-error" role="alert">
            {error}
          </p>
        )}
      </>
    );
  return (
    <div class="security-settings">
      <div class="security-settings-rows">
        <ProfileToggleRow
          title="Check for app updates in the background"
          checked={settings?.preferences.updates ?? true}
          disabled={disabled}
          onChange={(updates) => change({ updates })}
        />
        <ProfileToggleRow
          title="Sync recent messages in the background"
          checked={settings?.preferences.messages ?? false}
          disabled={disabled}
          onChange={(messages) => change({ messages })}
        />
      </div>
      {error ? (
        <p class="security-settings-feedback account-error" role="alert">
          {error}
        </p>
      ) : (
        availabilityNotice && (
          <p class="security-settings-feedback account-summary" role="status">
            {availabilityNotice}
          </p>
        )
      )}
    </div>
  );
}
