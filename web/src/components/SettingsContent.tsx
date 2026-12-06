import type { SettingsSection } from "../features/preferences/profileRoute.ts";
import { AliasSettings } from "./AliasSettings.tsx";
import { AccountEditor } from "./settings/AccountEditor.tsx";
import { AppearanceSettings } from "./settings/AppearanceSettings.tsx";
import { FormattingSettings } from "./settings/FormattingSettings.tsx";
import { NotificationSettings } from "./settings/NotificationSettings.tsx";
import { SecuritySettings } from "./settings/SecuritySettings.tsx";
import { StorageSettings } from "./settings/StorageSettings.tsx";
import { BackgroundSyncSettings } from "./settings/BackgroundSyncSettings.tsx";
import type { SettingsProps } from "./settings/types.ts";

export function SettingsContent({
  section,
  ...props
}: SettingsProps & { section: SettingsSection }) {
  const { state } = props;
  switch (section) {
    case "account":
      return <AccountEditor state={state} />;
    case "appearance":
      return <AppearanceSettings {...props} />;
    case "alias":
      return (
        <AliasSettings
          aliases={props.aliases}
          onSave={props.onSaveAlias}
          onRemove={props.onRemoveAlias}
        />
      );
    case "preferences":
      return <FormattingSettings {...props} />;
    case "notifications":
      return <NotificationSettings context={state} />;
    case "security":
      return <SecuritySettings {...props} />;
    case "storage":
      return <StorageSettings />;
    case "background":
      return <BackgroundSyncSettings />;
  }
}
