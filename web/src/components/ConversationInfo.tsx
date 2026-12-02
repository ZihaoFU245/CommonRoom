import {
  useContext,
  useId,
  useLayoutEffect,
  useRef,
  useState,
} from "preact/hooks";
import { lazy, Suspense } from "preact/compat";
import type { RefObject } from "preact";
import appearanceIcon from "../assets/info-appearance.svg";
import exitIcon from "../assets/info-exit.svg";
import notificationsIcon from "../assets/info-notifications.svg";
import messageIcon from "../assets/pen-new-square-svgrepo-com.svg";
import fileSearchIcon from "../assets/file-search-alt-svgrepo-com.svg";
import { api } from "../api/client.ts";
import type { AttachmentShare } from "../api/attachmentShares.ts";
import { serverBaseUrl } from "../api/server.ts";
import type { Room, Snapshot } from "../api/protocol.ts";
import {
  canSetRoomDisplayName,
  configuredName,
} from "../features/preferences/displayNames.ts";
import {
  canSetRoomNameColor,
  type NameColor,
} from "../features/preferences/nameColors.ts";
import { focusControl } from "../features/preferences/inputFocus.ts";
import { saveErrorMessage } from "../features/preferences/saveFeedback.ts";
import { lightDismissDialog } from "../features/preferences/lightDismissDialog.ts";
import { useChatRowMenu } from "../hooks/useChatRowMenu.ts";
import { MemberManagement } from "./MemberManagement.tsx";
import { MessageActionMenu } from "./MessageActionMenu.tsx";
import { ChatActionIcon } from "./ChatSwipeRow.tsx";
import { PickerIcon } from "./PickerIcon.tsx";
import { Avatar } from "./Avatar.tsx";
import { ConversationAvatar } from "./ConversationAvatar.tsx";
import { RoomAvatar } from "./RoomAvatar.tsx";
import {
  ConversationMedia,
  RecentMedia,
  useAttachmentFeed,
} from "./ConversationMedia.tsx";
import { ConversationMediaViewer } from "./ConversationMediaViewer.tsx";
import { CopyUsername } from "./CopyUsername.tsx";
import { RoomTitleEditor } from "./RoomTitleEditor.tsx";
import { EditableName } from "./EditableName.tsx";
import { Chevron } from "./settings/ScopePicker.tsx";
import { DisplayName } from "./DisplayName.tsx";
import { DisplayNamesContext } from "./DisplayNamesContext.ts";
import { NotificationDefaults } from "./settings/NotificationSettings.tsx";
import { ClearChat } from "./ClearChat.tsx";
import { ResetDefaultsDialog } from "./ResetDefaultsDialog.tsx";

const NameColorSettings = lazy(() =>
  import("./settings/NameColorSettings.tsx").then((module) => ({
    default: module.NameColorSettings,
  })),
);

function RoomDisplayName({
  room,
  state,
  onSave,
}: {
  room: Room;
  state: Snapshot;
  onSave: (value: string | null) => Promise<void>;
}) {
  const current = configuredName(room.display_names, state.username);
  const fallback =
    configuredName(state.display_names, state.username) ?? state.username;
  return (
    <EditableName
      value={current ?? fallback}
      onSave={async (draft) => {
        const value = draft.trim() || null;
        if (value === (current ?? null) || (!current && value === fallback))
          return;
        await onSave(value);
      }}
    />
  );
}

function ConversationMembers({
  room,
  state,
  direct,
  onMessage,
  onContact,
}: {
  room: Room;
  state: Snapshot;
  direct: boolean;
  onMessage: (name: string) => void;
  onContact: (name: string) => void;
}) {
  const names = useContext(DisplayNamesContext);
  const actions = useChatRowMenu(false, true);
  const menuId = useId();
  const members = [
    ...room.members.filter((name) => name === state.username),
    ...room.members.filter((name) => name !== state.username),
  ];
  const target = actions.menu;
  const kickDialog = useRef<HTMLDialogElement>(null);
  const kickTitle = useId();
  const [kickTarget, setKickTarget] = useState("");
  const [kicking, setKicking] = useState(false);
  const [kickError, setKickError] = useState("");
  const [kickFeedback, setKickFeedback] = useState("");
  function canKick(name: string) {
    return !direct && name !== room.owner && room.can_kick_members === true;
  }

  async function kick() {
    if (kicking || !canKick(kickTarget) || !members.includes(kickTarget))
      return;
    setKicking(true);
    setKickError("");
    setKickFeedback("");
    try {
      await api.updateRoom(room.id, { action: "kick", username: kickTarget });
      setKickFeedback(`@${kickTarget} was removed.`);
    } finally {
      setKicking(false);
    }
  }

  const menuMember =
    target && members.includes(target.view) ? target.view : undefined;

  return (
    <section class="conversation-info-group">
      <h3>{direct ? "Participants" : "Members"}</h3>
      <ul class="conversation-info-members">
        {members.map((name) => {
          const self = name === state.username;
          const label = configuredName(names, name) ?? name;
          const groups = self ? state.groups : state.user_groups?.[name];
          const open = menuMember === name;
          return (
            <li
              key={name}
              class="conversation-member-row"
              data-menu-open={open ? "" : undefined}
            >
              <button
                type="button"
                class="conversation-member-contact"
                data-contact={name}
                aria-label={
                  self
                    ? "View your contact info"
                    : `View ${label}’s contact info`
                }
                onClick={() => onContact(name)}
              >
                <span class="conversation-member-avatar" aria-hidden="true">
                  <span>{Array.from(label)[0]?.toUpperCase()}</span>
                  <Avatar url={state.avatars?.[name]} name={name} />
                </span>
                <strong>{self ? "You" : label}</strong>
                <span class="conversation-member-details">
                  <span class="conversation-member-tags">
                    <span class="conversation-member-tag">Member</span>
                    {room.owner === name && (
                      <span class="conversation-member-tag owner">Owner</span>
                    )}
                    {groups?.some(
                      (group) => group === "admin" || group === "su",
                    ) && (
                      <span class="conversation-member-tag admin">Admin</span>
                    )}
                  </span>
                  <span class="conversation-member-handle">@{name}</span>
                </span>
              </button>
              <button
                type="button"
                class="chat-row-more"
                aria-label={`Actions for ${self ? "you" : label}`}
                aria-haspopup="menu"
                aria-expanded={open}
                aria-controls={open ? menuId : undefined}
                onClick={(event) =>
                  actions.openFromButton(
                    name,
                    event.currentTarget,
                    !event.detail,
                  )
                }
                onKeyDown={(event) => {
                  if (event.key !== "ArrowDown") return;
                  event.preventDefault();
                  actions.openFromButton(name, event.currentTarget, true);
                }}
              >
                <Chevron />
              </button>
            </li>
          );
        })}
        {!direct && room.can_add_members === true && (
          <MemberManagement room={room} state={state} />
        )}
      </ul>
      {kickError && (
        <p class="account-error" role="alert">
          {kickError}
        </p>
      )}
      {kickFeedback && (
        <p class="account-summary" role="status">
          {kickFeedback}
        </p>
      )}
      <dialog
        ref={kickDialog}
        {...lightDismissDialog()}
        class="delete-confirmation conversation-management-dialog"
        aria-labelledby={kickTitle}
        onClose={(event) => {
          const confirmed = event.currentTarget.returnValue === "kick";
          event.currentTarget.returnValue = "";
          if (confirmed)
            kick().catch((cause: unknown) =>
              setKickError(saveErrorMessage(cause)),
            );
        }}
      >
        <h1 id={kickTitle}>Kick @{kickTarget}?</h1>
        <p>They’ll lose the access granted by their membership.</p>
        <form method="dialog" class="delete-confirmation-actions">
          <button type="submit" value="cancel" autoFocus>
            Cancel
          </button>
          <button type="submit" value="kick" class="confirm-exit">
            Kick
          </button>
        </form>
      </dialog>
      {target && menuMember && (
        <MessageActionMenu
          id={menuId}
          label="Member actions"
          className="chat-action-menu"
          position={target.position}
          trigger={actions.trigger}
          onClose={actions.close}
          actions={[
            {
              label: "Message",
              accessibleLabel: "Message",
              disabled: false,
              run: () => onMessage(menuMember),
            },
            ...(canKick(menuMember)
              ? [
                  {
                    label: "Kick",
                    accessibleLabel: `Kick @${menuMember}`,
                    destructive: true,
                    disabled: kicking,
                    run: () => {
                      setKickTarget(menuMember);
                      setKickError("");
                      kickDialog.current?.showModal();
                    },
                  },
                ]
              : []),
          ]}
        />
      )}
    </section>
  );
}

export type ConversationInfoPage = "notifications" | "appearance" | "media";

function SettingsIcon({ src }: { src: string }) {
  return (
    <span
      class="conversation-settings-icon"
      aria-hidden="true"
      style={{ maskImage: `url("${src}")` }}
    />
  );
}

function ExitGroup({
  room,
  username,
  onExit,
}: {
  room: Room;
  username: string;
  onExit: (roomId: string) => void;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const titleId = useId();
  const descriptionId = useId();
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");
  const blocked =
    room.owner === username
      ? "Transfer ownership before exiting this group."
      : room.can_leave_room !== true
        ? "You don’t have permission to exit this group."
        : "";

  async function exit() {
    if (blocked || saving) return;
    setSaving(true);
    setError("");
    try {
      await api.updateRoom(room.id, { action: "leave" });
      onExit(room.id);
    } catch (cause) {
      setError(saveErrorMessage(cause));
    } finally {
      setSaving(false);
    }
  }

  return (
    <div class="conversation-management-action">
      <button
        class="conversation-settings-row conversation-settings-danger"
        type="button"
        aria-haspopup="dialog"
        disabled={saving}
        onClick={() => {
          setError("");
          dialog.current?.showModal();
        }}
      >
        <SettingsIcon src={exitIcon} />
        <span>Exit group</span>
      </button>
      <dialog
        ref={dialog}
        {...lightDismissDialog()}
        class="delete-confirmation conversation-exit-confirmation"
        aria-labelledby={titleId}
        aria-describedby={descriptionId}
        onClose={(event) => {
          const confirmed = event.currentTarget.returnValue === "exit";
          event.currentTarget.returnValue = "";
          if (confirmed)
            exit().catch((cause: unknown) => setError(saveErrorMessage(cause)));
        }}
      >
        <h2 id={titleId}>Exit group?</h2>
        <p id={descriptionId}>
          {blocked ||
            `You’ll leave #${room.name} and lose the access granted by your membership.`}
        </p>
        {!blocked && (
          <form method="dialog" class="delete-confirmation-actions">
            <button type="submit" value="cancel" autoFocus>
              Cancel
            </button>
            <button type="submit" value="exit" class="confirm-exit">
              Exit group
            </button>
          </form>
        )}
      </dialog>
      {error && (
        <p class="account-error" role="alert">
          {error}
        </p>
      )}
    </div>
  );
}

function DeleteGroup({
  room,
  onExit,
}: {
  room: Room;
  onExit: (id: string) => void;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const title = useId();
  const description = useId();
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");
  async function remove() {
    if (saving || room.can_delete_room !== true) return;
    setSaving(true);
    setError("");
    try {
      await api.updateRoom(room.id, { action: "delete" });
      onExit(room.id);
    } catch (cause) {
      setError(saveErrorMessage(cause));
    } finally {
      setSaving(false);
    }
  }
  return (
    <div class="conversation-management-action">
      <button
        type="button"
        class="conversation-settings-row conversation-settings-danger"
        aria-haspopup="dialog"
        disabled={saving}
        onClick={(event) => {
          focusControl(event.currentTarget);
          setError("");
          dialog.current?.showModal();
        }}
      >
        <PickerIcon name="delete" />
        <span>Delete this Group</span>
      </button>
      <dialog
        ref={dialog}
        {...lightDismissDialog()}
        class="delete-confirmation conversation-management-dialog conversation-delete-confirmation"
        aria-labelledby={title}
        aria-describedby={description}
        onClose={(event) => {
          const confirmed = event.currentTarget.returnValue === "delete";
          event.currentTarget.returnValue = "";
          if (confirmed)
            remove().catch((cause: unknown) =>
              setError(saveErrorMessage(cause)),
            );
        }}
      >
        <h1 id={title}>Delete this Group?</h1>
        <p id={description}>
          Permanently delete #{room.name} and its message history for everyone?
          This cannot be undone.
        </p>
        <form method="dialog" class="delete-confirmation-actions">
          <button type="submit" value="cancel" autoFocus>
            Cancel
          </button>
          <button type="submit" value="delete" class="confirm-exit">
            Delete group
          </button>
        </form>
      </dialog>
      {error && (
        <p class="account-error" role="alert">
          {error}
        </p>
      )}
    </div>
  );
}

export function ConversationInfo({
  heading,
  state,
  selected,
  room,
  peer,
  pinned,
  showNameColors,
  allowHtml,
  onPin,
  page,
  onOpenPage,
  onBack,
  onBackToRoom,
  onExit,
  onClose,
  onMessage,
  onContact,
  onNameColorChange,
  onJumpToMessage,
}: {
  heading: RefObject<HTMLHeadingElement>;
  state: Snapshot;
  selected: string;
  room: Room | undefined;
  peer: string | null;
  pinned: boolean;
  showNameColors: boolean;
  allowHtml: boolean;
  onPin: (() => void | Promise<void>) | undefined;
  page: ConversationInfoPage | undefined;
  onOpenPage: (page: ConversationInfoPage) => void;
  onBack: () => void;
  onBackToRoom: (() => void) | undefined;
  onExit: (roomId: string) => void;
  onClose: () => void;
  onMessage: (name: string) => void;
  onContact: (name: string) => void;
  onNameColorChange: (
    color: NameColor | null,
    room: string | null,
  ) => Promise<void>;
  onJumpToMessage: (sequence: number) => void;
}) {
  const names = useContext(DisplayNamesContext);
  const direct = peer !== null || selected.startsWith("@private:");
  const roomChat = room && !direct;
  const title = peer
    ? Object.hasOwn(names, peer)
      ? (names[peer] ?? peer)
      : peer
    : direct
      ? "Private conversation"
      : `#${selected}`;
  const id = room?.id ?? state.private_access[selected]?.id;
  const canListMembers = room?.permissions.includes("r:member.list");
  const canSetName = roomChat && canSetRoomDisplayName(room);
  const canSetColor = roomChat && showNameColors && canSetRoomNameColor(room);

  const canNotify = Boolean(id && (roomChat || peer));
  const canBrowseMedia = Boolean(id && !onBackToRoom);
  const mediaCacheKey = JSON.stringify([
    serverBaseUrl(),
    state.sync?.instance,
    state.account_access.id,
    state.policy_revision,
    id,
  ]);
  const canAppearance = Boolean(canSetName || canSetColor);
  const canClean = roomChat && room.can_clean_history === true;
  const canDelete = roomChat && room.can_delete_room === true;
  const [pinSaving, setPinSaving] = useState(false);
  const [pinError, setPinError] = useState("");
  async function togglePin() {
    if (!onPin || pinSaving) return;
    setPinSaving(true);
    setPinError("");
    try {
      await onPin();
    } catch (cause) {
      setPinError(saveErrorMessage(cause));
    } finally {
      setPinSaving(false);
    }
  }
  const canExit =
    roomChat && (room.is_member ?? room.members.includes(state.username));
  const activePage =
    (page === "notifications" && canNotify) ||
    (page === "media" && canBrowseMedia) ||
    (page === "appearance" && canAppearance)
      ? page
      : undefined;
  const media = useAttachmentFeed(
    selected,
    mediaCacheKey,
    "media",
    canBrowseMedia && (!activePage || activePage === "media"),
  );
  const [preview, setPreview] = useState<{
    key: string;
    file: AttachmentShare;
  }>();
  const previewFile = preview?.key === mediaCacheKey ? preview.file : undefined;
  const openMedia = (file: AttachmentShare) =>
    setPreview({ key: mediaCacheKey, file });
  const mediaRow = useRef<HTMLButtonElement>(null);
  const notificationsRow = useRef<HTMLButtonElement>(null);
  const notificationReset = useRef<HTMLDialogElement>(null);
  const appearanceReset = useRef<HTMLDialogElement>(null);
  const [appearanceWrites, setAppearanceWrites] = useState(0);
  const [resettingAppearance, setResettingAppearance] = useState(false);
  const [appearanceVersion, setAppearanceVersion] = useState(0);
  const [appearanceFeedback, setAppearanceFeedback] = useState("");
  const [appearanceError, setAppearanceError] = useState("");
  const appearanceBusy = appearanceWrites > 0 || resettingAppearance;
  const appearanceRow = useRef<HTMLButtonElement>(null);
  const overview = useRef<HTMLDivElement>(null);
  const roomScrollTop = useRef(0);
  const contact = onBackToRoom ? peer : null;
  const lastContact = useRef<string | null>(null);
  const lastPage = useRef<ConversationInfoPage | null | undefined>(null);
  useLayoutEffect(() => {
    const previous = lastPage.current;
    lastPage.current = activePage;
    if (previous === null || activePage)
      focusControl(heading.current, { preventScroll: true });
    else if (previous)
      focusControl(
        (previous === "media"
          ? mediaRow
          : previous === "notifications"
            ? notificationsRow
            : appearanceRow
        ).current,
        { preventScroll: true },
      );
  }, [activePage, heading]);
  useLayoutEffect(() => {
    const previous = lastContact.current;
    lastContact.current = contact;
    const scroll = overview.current;
    if (contact) {
      if (scroll) scroll.scrollTop = 0;
      focusControl(heading.current, { preventScroll: true });
    } else if (previous && scroll) {
      const member = scroll.querySelector<HTMLButtonElement>(
        `.conversation-member-contact[data-contact="${CSS.escape(previous)}"]`,
      );
      scroll.scrollTop = roomScrollTop.current;
      focusControl(member ?? heading.current, { preventScroll: true });
    }
  }, [contact, heading]);

  async function saveAppearance(save: () => Promise<unknown>) {
    setAppearanceError("");
    setAppearanceFeedback("");
    setAppearanceWrites((count) => count + 1);
    try {
      await save();
    } finally {
      setAppearanceWrites((count) => count - 1);
    }
  }

  async function resetAppearance() {
    if (!room || !canAppearance || appearanceBusy) return;
    setResettingAppearance(true);
    setAppearanceError("");
    setAppearanceFeedback("");
    const roomId = room.id;
    const changes: [string, () => Promise<unknown>][] = [];
    if (canSetName)
      changes.push(["Display name", () => api.setDisplayName(null, roomId)]);
    if (canSetColor)
      changes.push(["Name color", () => onNameColorChange(null, roomId)]);
    try {
      const results = await Promise.all(
        changes.map(async ([label, reset]) => {
          try {
            await reset();
            return "";
          } catch (cause) {
            return `${label}: ${saveErrorMessage(cause)}`;
          }
        }),
      );
      if (results.some((failure) => !failure))
        setAppearanceVersion((version) => version + 1);
      const failures = results.filter(Boolean);
      if (failures.length) setAppearanceError(failures.join(" "));
      else setAppearanceFeedback("Appearance reset to global defaults.");
    } finally {
      setResettingAppearance(false);
    }
  }

  return (
    <section
      class="conversation conversation-info"
      aria-labelledby="conversation-info-heading"
    >
      <header class="conversation-info-header">
        {(activePage || onBackToRoom) && (
          <button
            class="conversation-info-panel-close"
            type="button"
            aria-label="Close conversation info"
            onClick={onClose}
          >
            <PickerIcon name="close" />
          </button>
        )}
        <button
          type="button"
          aria-label={
            activePage
              ? "Back to info"
              : onBackToRoom
                ? "Back to Group Info"
                : direct
                  ? "Close contact info"
                  : "Close Group Info"
          }
          onClick={activePage ? onBack : (onBackToRoom ?? onClose)}
        >
          <svg viewBox="0 0 24 24" aria-hidden="true">
            <path
              d={
                activePage || onBackToRoom
                  ? "m14 6-6 6 6 6"
                  : "m6 6 12 12M18 6 6 18"
              }
            />
          </svg>
        </button>
        <h1 id="conversation-info-heading" ref={heading} tabIndex={-1}>
          {activePage === "notifications"
            ? "Notifications"
            : activePage === "appearance"
              ? "Appearance"
              : activePage === "media"
                ? "Media and Docs"
                : direct
                  ? "Contact info"
                  : "Group Info"}
        </h1>
        {activePage && activePage !== "media" && (
          <button
            type="button"
            class="conversation-settings-reset"
            aria-label="Reset to global defaults"
            aria-haspopup="dialog"
            aria-disabled={activePage === "appearance" && appearanceBusy}
            onClick={() => {
              if (activePage === "notifications")
                notificationReset.current?.showModal();
              else if (!appearanceBusy) appearanceReset.current?.showModal();
            }}
          >
            <PickerIcon name="refresh" />
          </button>
        )}
      </header>
      <div
        class="conversation-info-scroll"
        ref={overview}
        hidden={Boolean(activePage)}
      >
        <div class="conversation-info-content">
          <div class="conversation-info-hero">
            {peer ? (
              <ConversationAvatar
                name={peer}
                label={title}
                url={state.avatars?.[peer]}
              />
            ) : roomChat && room ? (
              <RoomAvatar room={room} title={title} />
            ) : (
              <div class="conversation-info-avatar" aria-hidden="true">
                <span>{Array.from(title)[0]?.toUpperCase()}</span>
              </div>
            )}
            {roomChat ? (
              <RoomTitleEditor room={room} />
            ) : (
              <h2>{peer ? <DisplayName name={peer} interactive /> : title}</h2>
            )}
            {roomChat && canListMembers && (
              <p>
                Group · {room.members.length}{" "}
                {room.members.length === 1 ? "member" : "members"}
              </p>
            )}
            {peer && (
              <>
                <p>
                  <CopyUsername
                    key={peer}
                    name={peer}
                    className="conversation-contact-username"
                  />
                  {" · "}
                  {state.online.includes(peer) ? "Online" : "Offline"}
                </p>
                <button
                  class="conversation-message"
                  type="button"
                  onClick={() => onMessage(peer)}
                >
                  <span class="conversation-message-pill">
                    <SettingsIcon src={messageIcon} />
                  </span>
                  Message
                </button>
              </>
            )}
          </div>

          {room && canListMembers && (
            <ConversationMembers
              room={room}
              state={state}
              direct={direct}
              onMessage={onMessage}

              onContact={(name) => {
                roomScrollTop.current = overview.current?.scrollTop ?? 0;
                onContact(name);
              }}
            />
          )}

          {canBrowseMedia && (
            <section class="conversation-info-group">
              <h3>Medias</h3>
              <button
                class="conversation-settings-row"
                type="button"
                ref={mediaRow}
                onClick={() => onOpenPage("media")}
              >
                <SettingsIcon src={fileSearchIcon} />
                <span>Media and Docs</span>
                <Chevron />
              </button>
              {!activePage && <RecentMedia feed={media} onOpen={openMedia} />}
            </section>
          )}
          {(onPin ||
            canNotify ||
            canAppearance ||
            canExit ||
            canDelete ||
            canClean) && (
            <section class="conversation-info-group">
              <h3>Settings</h3>
              <div class="conversation-settings-rows">
                {onPin && (
                  <button
                    class="conversation-settings-row"
                    type="button"
                    aria-pressed={pinned}
                    disabled={pinSaving}
                    onClick={() => {
                      togglePin().catch((cause: unknown) =>
                        setPinError(saveErrorMessage(cause)),
                      );
                    }}
                  >
                    <ChatActionIcon kind="pin" />
                    <span>Pin in chats</span>
                    {pinned && <PickerIcon name="check" />}
                  </button>
                )}
                {canNotify && (
                  <button
                    class="conversation-settings-row"
                    type="button"
                    ref={notificationsRow}
                    onClick={() => onOpenPage("notifications")}
                  >
                    <SettingsIcon src={notificationsIcon} />
                    <span>Notifications</span>
                    <Chevron />
                  </button>
                )}
                {canAppearance && (
                  <button
                    class="conversation-settings-row"
                    type="button"
                    ref={appearanceRow}
                    onClick={() => onOpenPage("appearance")}
                  >
                    <SettingsIcon src={appearanceIcon} />
                    <span>Appearance</span>
                    <Chevron />
                  </button>
                )}
              </div>
              {pinError && (
                <p class="account-error" role="alert">
                  {pinError}
                </p>
              )}
              {(canClean || canExit || canDelete) && (
                <div class="conversation-settings-exit">
                  {canClean && <ClearChat room={room} />}
                  {canExit && (
                    <ExitGroup
                      room={room}
                      username={state.username}
                      onExit={onExit}
                    />
                  )}
                  {canDelete && <DeleteGroup room={room} onExit={onExit} />}
                </div>
              )}
            </section>
          )}
        </div>
      </div>
      {activePage && (
        <div class="conversation-info-scroll" key={activePage}>
          <div class="conversation-info-content conversation-settings-page">
            {activePage === "media" && (
              <ConversationMedia
                key={`${mediaCacheKey}:${selected}`}
                view={selected}
                cacheKey={mediaCacheKey}
                media={media}
                onOpen={openMedia}
              />
            )}
            {activePage === "notifications" && id && (
              <NotificationDefaults
                key={id}
                context={state}
                users={state.users}
                resetDialog={notificationReset}
                fixedScope={{
                  id,
                  label: direct ? selected : `#${selected}`,
                  direct,
                }}
              />
            )}
            {activePage === "appearance" && room && (
              <>
                <div key={appearanceVersion} inert={resettingAppearance}>
                  {canSetName && (
                    <RoomDisplayName
                      room={room}
                      state={state}
                      onSave={(value) =>
                        saveAppearance(() => api.setDisplayName(value, room.id))
                      }
                    />
                  )}
                  {canSetColor && (
                    <Suspense
                      fallback={
                        <p class="account-summary">Loading name colors…</p>
                      }
                    >
                      <NameColorSettings
                        state={state}
                        roomId={room.id}
                        onNameColorChange={(color, id) =>
                          saveAppearance(() => onNameColorChange(color, id))
                        }
                      />
                    </Suspense>
                  )}
                </div>
                <ResetDefaultsDialog
                  dialog={appearanceReset}
                  description="This room will use your global appearance settings for the options shown here."
                  onConfirm={() => {
                    resetAppearance().catch((cause: unknown) =>
                      setAppearanceError(saveErrorMessage(cause)),
                    );
                  }}
                />
                <p class="account-feedback" role="status">
                  {appearanceFeedback}
                </p>
                {appearanceError && (
                  <p class="account-error" role="alert">
                    {appearanceError}
                  </p>
                )}
              </>
            )}
          </div>
        </div>
      )}
      {canBrowseMedia && previewFile && (
        <ConversationMediaViewer
          key={`${previewFile.message_sequence}:${previewFile.media_id}`}
          file={previewFile}
          allowHtml={allowHtml}
          avatar={state.avatars?.[previewFile.sender]}
          onClose={() => setPreview(undefined)}
          onJump={(sequence) => {
            setPreview(undefined);
            onJumpToMessage(sequence);
          }}
        />
      )}
    </section>
  );
}
