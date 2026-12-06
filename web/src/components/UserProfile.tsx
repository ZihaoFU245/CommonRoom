import type { RefObject } from "preact";
import { useLayoutEffect, useRef } from "preact/hooks";
import { configuredName } from "../features/preferences/displayNames.ts";
import { focusControl } from "../features/preferences/inputFocus.ts";
import {
  settingsSections,
  type ProfilePage,
  type ProfileScreen,
} from "../features/preferences/profileRoute.ts";
import { useLibraryPage } from "../hooks/useLibraryPage.ts";
import { MediaQuota } from "./MediaQuota.tsx";
import { AvatarSettings } from "./AvatarSettings.tsx";
import { ResetDefaultsDialog } from "./ResetDefaultsDialog.tsx";
import {
  defaultPaletteLevel,
  defaultSeeds,
} from "../features/preferences/palette.ts";
import {
  defaultFonts,
  defaultTheme,
} from "../features/preferences/settings.ts";
import { CopyUsername } from "./CopyUsername.tsx";
import { PickerIcon } from "./PickerIcon.tsx";
import { ProfileStickers, ProfileStickerPreview } from "./ProfileStickers.tsx";
import { SettingsContent } from "./SettingsContent.tsx";
import { AppUpdateRow } from "./settings/AppUpdateRow.tsx";
import { Chevron } from "./settings/ScopePicker.tsx";
import type { SettingsProps } from "./settings/types.ts";

export function UserProfile({
  heading,
  screen,
  appUpdate,
  compatibilityWarning,
  onOpenPage,
  onBack,
  onClose,
  ...props
}: SettingsProps & {
  heading: RefObject<HTMLHeadingElement>;
  screen: ProfileScreen;
  appUpdate?:
    | {
        available: boolean;
        ready: boolean;
        error: string;
        dismiss: () => void;
        refresh: () => void;
      }
    | undefined;
  compatibilityWarning?: string | undefined;
  onOpenPage: (page: ProfilePage) => void;
  onBack: () => void;
  onClose: () => void;
}) {
  const { state } = props;
  const appearanceReset = useRef<HTMLDialogElement>(null);
  const overview = useRef<HTMLDivElement>(null);
  const previousScreen = useRef<typeof screen>();
  const name =
    configuredName(state.display_names, state.username) ?? state.username;
  const isOverview = screen === "index";
  const { page: library } = useLibraryPage("owned", {
    enabled: isOverview || screen === "stickers",
    cacheScope: state.username,
    retainWhileRefreshing: true,
  });

  useLayoutEffect(() => {
    const previous = previousScreen.current;
    previousScreen.current = screen;
    const row =
      isOverview && previous && previous !== "index"
        ? overview.current?.querySelector<HTMLButtonElement>(
            `[data-profile-page="${previous}"]`,
          )
        : undefined;
    focusControl(row ?? heading.current, { preventScroll: true });
  }, [screen, isOverview, heading]);

  return (
    <section
      class="conversation conversation-info"
      id="user-profile"
      aria-labelledby="user-profile-heading"
    >
      <header class="conversation-info-header">
        {!isOverview && (
          <button
            class="conversation-info-panel-close"
            type="button"
            aria-label="Close profile"
            onClick={onClose}
          >
            <PickerIcon name="close" />
          </button>
        )}
        <button
          type="button"
          aria-label={isOverview ? "Close profile" : "Back to profile"}
          onClick={isOverview ? onClose : onBack}
        >
          <svg viewBox="0 0 24 24" aria-hidden="true">
            <path d={isOverview ? "m6 6 12 12M18 6 6 18" : "m14 6-6 6 6 6"} />
          </svg>
        </button>
        <h1 id="user-profile-heading" ref={heading} tabIndex={-1}>
          {screen === "index"
            ? "Profile & Settings"
            : screen === "stickers"
              ? "Stickers"
              : settingsSections[screen]}
        </h1>
        {screen === "appearance" && (
          <button
            class="conversation-settings-reset"
            type="button"
            aria-label="Reset appearance defaults"
            aria-haspopup="dialog"
            onClick={() => appearanceReset.current?.showModal()}
          >
            <PickerIcon name="refresh" />
          </button>
        )}
      </header>
      {screen === "appearance" && (
        <ResetDefaultsDialog
          dialog={appearanceReset}
          title="Reset appearance defaults?"
          description="Restore the default theme, font sizes, and custom palette."
          onConfirm={() => {
            props.onChange({ ...defaultFonts });
            props.onThemeChange(defaultTheme);
            props.onSeedsChange({
              ...defaultSeeds,
              sidebar: "auto",
              textTone: defaultPaletteLevel,
              borderStrength: defaultPaletteLevel,
            });
          }}
        />
      )}
      <div class="conversation-info-scroll" ref={overview} hidden={!isOverview}>
        <div class="conversation-info-content">
          <div class="conversation-info-hero">
            {isOverview && <AvatarSettings state={state} label={name} />}
            <h2>{name}</h2>
            <p>
              <CopyUsername
                name={state.username}
                className="conversation-contact-username"
              />
            </p>
          </div>
          <div class="conversation-info-group profile-stickers-summary">
            <button
              class="conversation-settings-row"
              type="button"
              data-profile-page="stickers"
              onClick={() => onOpenPage("stickers")}
            >
              <PickerIcon name="sticker" />
              <span>Stickers</span>
              <Chevron />
            </button>
            <ProfileStickerPreview items={library?.items ?? []} />
            {library && <MediaQuota page={library} />}
          </div>
          <section class="conversation-info-group">
            <h3>Settings</h3>
            {isOverview && compatibilityWarning && (
              <p class="server-compatibility-warning" role="status">
                {compatibilityWarning}
              </p>
            )}
            <div class="conversation-settings-rows">
              {isOverview && appUpdate?.available && (
                <>
                  <AppUpdateRow
                    ready={appUpdate.ready}
                    onDismiss={appUpdate.dismiss}
                    onRefresh={appUpdate.refresh}
                  />
                  {appUpdate.error && <p role="alert">{appUpdate.error}</p>}
                </>
              )}
              {(
                Object.keys(settingsSections) as Array<
                  keyof typeof settingsSections
                >
              ).map((value) => (
                <button
                  type="button"
                  class="conversation-settings-row profile-settings-row"
                  key={value}
                  data-profile-page={value}
                  onClick={() => onOpenPage(value)}
                >
                  <span>{settingsSections[value]}</span>
                  <Chevron />
                </button>
              ))}
            </div>
          </section>
        </div>
      </div>
      {!isOverview && (
        <div class="conversation-info-scroll" key={screen}>
          <div class="conversation-info-content conversation-settings-page">
            {screen === "stickers" ? (
              <ProfileStickers
                key={state.username}
                account={state.username}
                heading={heading}
              />
            ) : (
              <section
                class="profile-settings-content"
                aria-label={settingsSections[screen]}
              >
                <SettingsContent {...props} section={screen} />
              </section>
            )}
          </div>
        </div>
      )}
    </section>
  );
}
