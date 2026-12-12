import { memo } from "preact/compat";
import { DisplayName } from "./DisplayName.tsx";
import { OnlineUsers } from "./OnlineUsers.tsx";
import { Avatar } from "./Avatar.tsx";
import type { RefObject } from "preact";
import type { ConnectionStatus } from "../hooks/useConnection.ts";
export const ChatHeader = memo(function ChatHeader({
  heading,
  infoButton,
  onInfo,
  onBack,
  direct,
  peer,
  avatar,
  selected,
  online,
  username,
  status,
}: {
  heading: RefObject<HTMLHeadingElement>;
  infoButton: RefObject<HTMLButtonElement>;
  onInfo: (() => void) | undefined;
  onBack: (() => void) | undefined;
  direct: boolean;
  peer: string | null;
  avatar: string | undefined;
  selected: string;
  online: string[];
  username: string;
  status: ConnectionStatus;
}) {
  return (
    <header class="chat-header">
      {onBack && (
        <ConversationBackButton label="Back to conversations" onBack={onBack} />
      )}
      <div class="room-title">
        {direct && peer ? (
          <span class="private-chat-icon">
            <span class="hash" aria-hidden="true">
              ↗
            </span>
            <Avatar url={avatar} name={peer} />
          </span>
        ) : selected ? (
          <span>{direct ? "↗" : "#"}</span>
        ) : null}
        <h1 ref={heading} tabIndex={-1}>
          {onInfo ? (
            peer ? (
              <DisplayName name={peer} />
            ) : (
              selected
            )
          ) : direct ? (
            peer ? (
              <DisplayName name={peer} interactive />
            ) : (
              "Private messages"
            )
          ) : (
            selected || "No conversation selected"
          )}
        </h1>
        {onInfo && (
          <button
            type="button"
            ref={infoButton}
            class="conversation-info-trigger"
            aria-label="Conversation info"
            onClick={onInfo}
          />
        )}
      </div>
      <div class="header-actions">
        <OnlineUsers
          names={online}
          username={username}
          connected={status === "online"}
        />
        <ConnectionIndicator status={status} />
      </div>
    </header>
  );
});

export function ConversationBackButton({
  label,
  onBack,
  buttonRef,
}: {
  label: string;
  onBack: () => void;
  buttonRef?: RefObject<HTMLButtonElement>;
}) {
  return (
    <button
      type="button"
      class="conversation-back"
      aria-label={label}
      onClick={onBack}
      ref={buttonRef ?? null}
    >
      <svg viewBox="0 0 24 24" aria-hidden="true">
        <path d="m14 6-6 6 6 6" />
      </svg>
    </button>
  );
}

const connectionLabel: Record<ConnectionStatus, string> = {
  online: "Connected",
  connecting: "Connecting",
  reconnecting: "Reconnecting",
  offline: "Offline",
};

export function ConnectionIndicator({ status }: { status: ConnectionStatus }) {
  return (
    <span class={`connection ${status}`} role="status">
      <i aria-hidden="true" />
      <span class="visually-hidden">{connectionLabel[status]}</span>
    </span>
  );
}
