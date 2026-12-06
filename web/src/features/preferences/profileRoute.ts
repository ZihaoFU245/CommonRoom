export const settingsSections = {
  account: "Account",
  appearance: "Appearance",
  alias: "Alias",
  preferences: "Preferences",
  notifications: "Notifications",
  storage: "Storage",
  background: "Background Sync",
  security: "Security",
} as const;

export type SettingsSection = keyof typeof settingsSections;
export type ProfilePage = SettingsSection | "stickers";
export type ProfileScreen = "index" | ProfilePage;

export function parseProfileScreen(
  value: string | null,
): ProfileScreen | undefined {
  if (value === "index" || value === "stickers") return value;
  return value && Object.hasOwn(settingsSections, value)
    ? (value as SettingsSection)
    : undefined;
}
