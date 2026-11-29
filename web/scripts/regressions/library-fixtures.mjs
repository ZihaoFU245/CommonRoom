import { h } from "preact";
import { useRef, useState } from "preact/hooks";
import { Composer } from "../../src/components/Composer.tsx";
import { tests, until, check } from "./harness.mjs";

export const id = "d5cd8a44-d8b7-4c63-91fe-3cc63f106178";

export const sticker = {
  media_id: id,
  filename: "wave.gif",
  content_type: "image/gif",
  size: 800,
  available: true,
  owned: true,
  saved: true,
  owner_count: 2,
};

export const page = (items) => ({
  items,
  next_cursor: null,
  usage: 800,
  quota: 10000,
  cleanup_bytes: 0,
  cleanup_objects: 0,
  oldest_cleanup: null,
  uploads_paused: false,
});

export function PickerComposer({ height = 40, mediaUpload }) {
  const input = useRef(null);
  const [draft, edit] = useState("hello world");
  return h(Composer, {
    account: "picker-test",
    minimumComposerHeight: 40,
    actualComposerHeight: height,
    mediaUpload,
    hints: [],
    activeHint: 0,
    replyTarget: null,
    input,
    draft,
    pending: false,
    canWrite: true,
    edit,
    startResize() {},
    moveResize() {},
    endResize() {},
    resizeComposer() {},
    acceptHint() {},
    cancelReply() {},
    send(event) {
      event.preventDefault();
    },
    keydown() {},
    selectCaret() {},
  });
}

export const click = (label) => {
  const button = tests.querySelector(`[aria-label="${label}"]`);
  check(button, `Missing ${label} button`);
  button.click();
};

export async function manage() {
  click("Stickers");
  await until(() => tests.querySelector('[aria-label="Collections"]'));
}
