import type { ClientPayload, Message } from "../../api/protocol.ts";
import type { SelectionReply } from "./selectionReply.ts";
import { commandText } from "./console.ts";

export type ReplyTarget = Message & { view: string };

export interface ComposerSubmission {
  markdown?: boolean;
  text: string;
  draft: string;
  selected: string;
  peer: string | null;
  replyId: string | null;
  selectionReplies?: readonly SelectionReply[];
}

/** Capture before confirmation so subsequent edits or navigation cannot retarget it. */
export function captureSubmission(
  value: ComposerSubmission,
): Readonly<ComposerSubmission> {
  return Object.freeze({ ...value });
}
export function deletionKind(text: string): "message" | "resource" | null {
  const [command, operation] = commandText(text).split(/\s+/u);
  return command === "/rm" ||
    (["/user", "/room"].includes(command || "") && operation === "delete")
    ? "resource"
    : command === "/retract"
      ? "message"
      : null;
}
export function submissionFrame(
  submission: Readonly<ComposerSubmission>,
): ClientPayload {
  const { text, peer, replyId, selected, markdown } = submission;
  const context = {
    ...(markdown === undefined ? {} : { markdown }),
    room: selected || null,
  };
  if (text.startsWith("/")) return { ...context, text };
  return {
    ...context,
    operation: replyId
      ? { kind: "reply", id: replyId, text }
      : { kind: "send", text, ...(peer ? { recipient: peer } : {}) },
  };
}
