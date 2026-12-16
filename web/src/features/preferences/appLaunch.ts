import {
  consumeNotificationShortcut,
  readNotificationShortcut,
  type NotificationShortcut,
} from "./notificationShortcut.ts";

type LaunchWindow = Window & {
  launchQueue?: {
    setConsumer(callback: (params: { targetURL?: string }) => void): void;
  };
};

export function handleAppLaunches(
  app: LaunchWindow,
  applyShortcut: (shortcut: NotificationShortcut) => void,
  openSettings: () => void,
) {
  const { location, history, launchQueue } = app;
  const launch = {
    standalone: app.matchMedia("(display-mode: standalone)").matches,
    topLevel: app.top === app,
    referrer: app.document.referrer,
  };
  if (!launch.standalone || !launch.topLevel) return;
  const initial = location.href;
  const shortcut = consumeNotificationShortcut(location, history, launch);
  if (shortcut) applyShortcut(shortcut);
  if (!launchQueue) return;

  // The initial URL was already handled by navigation and shortcut consumption.
  // Subsequent focus-existing launches do not change window.location.
  const base = new URL("./", initial).href;
  let first = true;
  launchQueue.setConsumer(({ targetURL }) => {
    const duplicate = first && targetURL === initial;
    first = false;
    if (duplicate || !targetURL?.startsWith(base)) return;
    const route = targetURL.slice(base.length);
    if (route === "#profile=index") {
      openSettings();
    } else if (route.startsWith("#")) {
      location.hash = route;
    } else if (!launch.referrer && route.startsWith("?action=")) {
      const action = readNotificationShortcut(route);
      if (action && route === `?action=${action}`) applyShortcut(action);
    }
  });
  return () => launchQueue.setConsumer(() => {});
}
