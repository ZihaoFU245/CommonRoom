export type NotificationShortcut = "mute" | "mute-1h" | "unmute";

export function readNotificationShortcut(
  search: string,
): NotificationShortcut | undefined {
  const actions = new URLSearchParams(search).getAll("action");
  if (actions.length !== 1) return undefined;
  const [action] = actions;
  return action === "mute" || action === "mute-1h" || action === "unmute"
    ? action
    : undefined;
}

type ShortcutLocation = Pick<Location, "pathname" | "search" | "hash">;
type ShortcutHistory = Pick<History, "state" | "replaceState">;

/** Read a notification action from the PWA shortcut URL and remove it. */
export function consumeNotificationShortcut(
  location: ShortcutLocation,
  history: ShortcutHistory,
  launch: { standalone: boolean; topLevel: boolean; referrer: string },
): NotificationShortcut | undefined {
  // An empty referrer filters known link navigations but cannot prove launch origin.
  if (!launch.standalone || !launch.topLevel || launch.referrer)
    return undefined;
  const shortcut = readNotificationShortcut(location.search);
  if (!shortcut) return undefined;
  const params = new URLSearchParams(location.search);
  params.delete("action");
  const search = params.size ? `?${params}` : "";
  history.replaceState(
    history.state,
    "",
    `${location.pathname}${search}${location.hash}`,
  );
  return shortcut;
}
