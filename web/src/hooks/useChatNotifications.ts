import { useRef } from "preact/hooks";
import { api } from "../api/client.ts";
import { errorMessage } from "../api/protocol.ts";
import { useAccountPreference } from "./useAccountPreference.ts";
import { receivePreferences } from "../features/preferences/account.ts";
import type { NotificationShortcut } from "../features/preferences/notificationShortcut.ts";
import { useNotificationMute } from "./useNotificationMute.ts";
import { notificationsMuted } from "../features/preferences/notificationMute.ts";
import { useEvent } from "./useEvent.ts";

export function useChatNotifications(
  append: (command: string, result: string, error: boolean) => string,
) {
  const [muted] = useAccountPreference("notifications_muted", "");
  const [legacy] = useAccountPreference("notifications", "true");
  const [until] = useAccountPreference("notifications_muted_until", "");
  const notifications = !useNotificationMute(muted, legacy, until).muted;
  const notificationsRef = useRef(notifications);
  notificationsRef.current = notifications;
  const pending = useRef<Promise<void> | null>(null);

  async function setMuted(
    value: boolean | "1h",
    requestPermission = true,
  ): Promise<void> {
    if (pending.current)
      throw new Error("A notification change is already in progress.");
    const save = api
      .preferences(
        value === "1h"
          ? { notifications_muted_until: value }
          : { notifications_muted: String(value) },
        false,
      )
      .then((result) => {
        receivePreferences(result);
        const values = result.values;
        notificationsRef.current = !notificationsMuted(
          values.notifications_muted,
          values.notifications,
          values.notifications_muted_until,
        );
      });
    pending.current = save;
    try {
      if (
        requestPermission &&
        !value &&
        window.isSecureContext &&
        window.Notification?.permission === "default"
      )
        window.Notification.requestPermission().catch((error: unknown) => {
          append("Notifications", errorMessage(error), true);
        });
      await save;
    } finally {
      pending.current = null;
    }
  }

  async function toggleNotifications() {
    try {
      await setMuted(notificationsRef.current);
    } catch (error) {
      append("Notifications", errorMessage(error), true);
    }
  }

  const applyShortcut = useEvent((shortcut: NotificationShortcut) => {
    setMuted(shortcut === "mute-1h" ? "1h" : shortcut === "mute", false).catch(
      (error: unknown) => append("Notifications", errorMessage(error), true),
    );
  });
  return {
    notifications,
    notificationsRef,
    toggleNotifications,
    setMuted,
    applyShortcut,
  };
}
