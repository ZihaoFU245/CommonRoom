export interface AttachmentShare {
  media_id: string;
  filename: string;
  content_type: string;
  sender: string;
  size: number;
  message_sequence: number;
  sent_at: number;
  expires_at: number | null;
}

export type AttachmentListKind = "media" | "docs";

export interface AttachmentPage {
  items: AttachmentShare[];
  next_cursor: string | null;
}

function unsigned(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

function isAttachmentShare(value: unknown): value is AttachmentShare {
  if (!value || typeof value !== "object") return false;
  const item = value as Record<string, unknown>;
  return (
    typeof item.media_id === "string" &&
    /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/u.test(item.media_id) &&
    typeof item.filename === "string" &&
    typeof item.content_type === "string" &&
    typeof item.sender === "string" &&
    unsigned(item.size) &&
    unsigned(item.message_sequence) &&
    unsigned(item.sent_at) &&
    item.sent_at <= 8_640_000_000_000 &&
    (item.expires_at === null || unsigned(item.expires_at))
  );
}

export function isAttachmentPage(value: unknown): value is AttachmentPage {
  if (!value || typeof value !== "object") return false;
  const page = value as Record<string, unknown>;
  return (
    Array.isArray(page.items) &&
    page.items.length <= 100 &&
    page.items.every(isAttachmentShare) &&
    (page.next_cursor === null ||
      (typeof page.next_cursor === "string" &&
        /^[A-Za-z0-9_-]{1,75}$/u.test(page.next_cursor)))
  );
}

/** In-memory first pages, scoped to a server instance, account, and chat. */
export const attachmentPages = new Map<string, AttachmentPage>();

export function rememberAttachmentPage(key: string, page: AttachmentPage) {
  attachmentPages.delete(key);
  attachmentPages.set(key, page);
  if (attachmentPages.size > 32) {
    const oldest = attachmentPages.keys().next().value;
    if (oldest !== undefined) attachmentPages.delete(oldest);
  }
}
