import type { ReplyTarget } from "../features/conversation/submission.ts";
import type { RefObject } from "preact";
import type {
  Acknowledgement,
  ClientPayload,
  Message,
} from "../api/protocol.ts";
import type {
  createRequestLifecycle,
  PendingCommand,
} from "../features/conversation/requestLifecycle.ts";
import { hasMessageContent } from "../features/conversation/messageContent.ts";

interface Context {
  permissions: string[];
  username: string;
  lifecycle: ReturnType<typeof createRequestLifecycle>;
  socket: RefObject<WebSocket | null>;
  selected: string;
  replyTarget: ReplyTarget | null;
  setReplyTarget: (reply: ReplyTarget | null) => void;
  requestDelete: (action: () => void) => void;
  handleAcknowledgement: (
    data: Acknowledgement,
    current: PendingCommand,
  ) => void;
}
export function useMessageActions({
  permissions,
  username,
  lifecycle,
  socket,
  selected,
  replyTarget,
  setReplyTarget,
  requestDelete,
  handleAcknowledgement,
}: Context) {
  function retract(message: Message, confirmed = false) {
    if (
      (!permissions.includes("w:message.retract.any") &&
        (message.from !== username ||
          !permissions.includes("w:message.retract.own"))) ||
      lifecycle.pending ||
      socket.current?.readyState !== WebSocket.OPEN
    )
      return;
    if (!confirmed) return requestDelete(() => retract(message, true));
    sendAction("Delete message", {
      room: selected,
      operation: { kind: "retract", id: message.id },
    });
    if (replyTarget?.id === message.id) setReplyTarget(null);
  }
  function editMessage(message: Message, value: string): Promise<boolean> {
    if (
      (!permissions.includes("w:message.edit.any") &&
        (message.from !== username ||
          !permissions.includes("w:message.edit.own"))) ||
      !hasMessageContent(value) ||
      Array.from(value.trim()).length > 4000 ||
      lifecycle.pending ||
      socket.current?.readyState !== WebSocket.OPEN
    )
      return Promise.resolve(false);
    return new Promise((resolve) => {
      lifecycle.submit({
        command: {
          text: "Edit message",
          room: selected,
          key: null,
          action: true,
        },
        frame: {
          room: selected,
          operation: { kind: "edit", id: message.id, text: value.trim() },
        },
        complete: (result, current) => {
          handleAcknowledgement(result, current);
          resolve(result.kind !== "error");
        },
      });
    });
  }
  function reactTo(message: Message, value: string) {
    if (
      !permissions.includes("w:message.react") ||
      !value.trim() ||
      lifecycle.pending ||
      socket.current?.readyState !== WebSocket.OPEN
    )
      return;
    sendAction("React to message", {
      room: selected,
      operation: { kind: "react", id: message.id, reaction: value.trim() },
    });
  }
  function sendAction(text: string, frame: ClientPayload) {
    lifecycle.submit({
      command: { text, room: selected, key: null, action: true },
      frame,
      complete: handleAcknowledgement,
    });
  }
  return { retract, editMessage, reactTo };
}
