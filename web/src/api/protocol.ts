/** JSON contract shared by HTTP responses and WebSocket frames. */
import { notificationPreviewMaxLength } from "../features/preferences/pushPayload.ts";

export interface Reply {
  id: string;
  from: string;
  text: string;
  /** Zero or absent for quotes stored before sequence tracking. */
  sequence?: number;
  /** First managed image attachment in the quoted message. */
  media_id?: string;
  media_svg?: boolean;
}
export interface Message {
  edited?: boolean;
  markdown?: boolean;
  id: string;
  from: string;
  private_id?: string;
  to: string | null;
  text: string;
  time: number;
  sequence: number;
  reactions: Record<string, string[]>;
  reply: Reply | null;
  mentions: string[];
  mention_all?: boolean;
  from_bot?: boolean;
  mentions_bot?: boolean;
}
export interface MessageColors {
  version: string;
  values: Record<string, string | null>;
}
export interface Room {
  avatar?: string;
  display_names?: Record<string, string>;
  message_display_names?: MessageDisplayNames | undefined;
  /** Client-only supplemental history colors; snapshots do not send this field. */
  name_colors?: MessageColors | undefined;
  id: string;
  owner: string;
  permissions: string[];
  commands: Command[];
  name: string;
  members: string[];
  is_member?: boolean;
  can_mention_all?: boolean;
  can_add_members?: boolean;
  can_kick_members?: boolean;
  can_rename_room?: boolean;
  can_leave_room?: boolean;
  can_delete_room?: boolean;
  can_clean_history?: boolean;
  messages: Message[];
  /** Room-scoped overrides of the snapshot's global `colors`. */
  colors?: Record<string, string>;
}
export interface Command {
  name: string;
  usage: string;
  description: string;
  requirements?: string;
  section: string;
  admin: boolean;
  /** Commands available inside /sudo, which can differ from direct grants. */
  subcommands?: Command[];
}
export interface BotCommand {
  name: string;
  usage: string;
  description: string;
  subcommands?: BotCommand[];
  operator_only?: boolean;
}
export interface BotCommands {
  account_id: string;
  username: string;
  commands: BotCommand[];
}
export interface BotCredentialHint {
  id: string;
  bot: string;
  label: string;
  kind: "issuer" | "worker";
}
export interface BotCommandConversation {
  conversation_id: string;
  bots: BotCommands[];
}
export interface BotCommandDirectory {
  conversations: BotCommandConversation[];
  next?: string | null;
}
export interface Unread {
  count: number;
  first: number | null;
  through: number;
  oldest: number;
  revision: number;
}
export interface Access {
  id: string;
  permissions: string[];
  commands: Command[];
}
export interface Snapshot {
  display_name_version?: string;
  message_display_names?: MessageDisplayNames | undefined;
  display_names?: Record<string, string>;
  preferences?: Record<string, string>;
  bot_status_preference?: boolean;
  color_version?: string;
  /** Client-only supplemental history colors; snapshots do not send this field. */
  name_colors?: MessageColors | undefined;
  sync?: { instance: string; revision: number };
  resume?: string | undefined;
  kind: "snapshot";
  username: string;
  groups: string[];
  user_groups?: Record<string, string[]>;
  permissions: string[];
  account_access: Access;
  private_access: Record<string, Access>;
  private_permissions: string[];
  private_commands: Command[];
  policy_revision: number;
  admin: boolean;
  users: string[];
  bots?: string[];
  bot_commands?: boolean;
  bot_credentials?: BotCredentialHint[];
  invite_hints?: Record<string, number>;
  avatars?: Record<string, string>;
  online: string[];
  colors?: Record<string, string>;
  rooms: Room[];
  direct: Message[];
  private_peers: string[];
  commands: Command[];
  available_rooms: string[];
  unread: Record<string, Unread>;
}
export interface MessageDisplayNames {
  version: string;
  values: Record<string, string | null>;
}
export interface History {
  message_display_names?: MessageDisplayNames | undefined;
  name_colors?: MessageColors | undefined;
  view: string;
  messages: Message[];
  revision: number;
  has_before: boolean;
  has_after: boolean;
}
export interface HistoryRange {
  around?: number;
  start?: number;
  end?: number;
  before?: number;
  after?: number;
  limit?: number;
}
export interface ConversationUpdate {
  message_display_names?: MessageDisplayNames | undefined;
  name_colors?: MessageColors | undefined;
  kind: "conversation";
  view: string;
  id: string;
  messages: Message[];
  unread: Unread;
}
export interface ConversationDelta extends Omit<
  ConversationUpdate,
  "kind" | "messages"
> {
  kind: "conversation_delta";
  base_revision: number;
  removed: number[];
  upsert: Message[];
}
export interface AvatarUpdate {
  kind: "avatar";
  username: string;
  url: string | null;
}
export interface Acknowledgement {
  kind: "notice" | "error";
  id: number;
  text: string;
}
export interface BotActivity {
  kind: "activity";
  conversation_id: string;
  account_id: string;
  /** Older servers omit this; the UI then falls back to a generic label. */
  username?: string;
  state: "working" | "idle";
  expires: number;
  draft?: string;
  run_id?: string;
}
export interface ChatNotification {
  kind: "notification";
  id: string;
  view: string;
  title: string;
  body: string;
}
export type ServerFrame =
  | ChatNotification
  | { kind: "media"; ids?: string[] }
  | BotActivity
  | AvatarUpdate
  | { kind: "bot_commands"; conversation_id: string; empty?: boolean }
  | Snapshot
  | ConversationUpdate
  | ConversationDelta
  | Acknowledgement
  | { kind: "resumed"; bot_commands?: boolean }
  | { kind: "presence"; online: string[] }
  | { kind: "read"; unread: Record<string, Unread> };
type MessageOperation =
  | { kind: "send"; text: string; recipient?: string }
  | { kind: "reply" | "edit"; id: string; text: string }
  | { kind: "react"; id: string; reaction: string; active?: boolean }
  | { kind: "retract"; id: string };

export type ClientPayload = {
  markdown?: boolean;
  room: string | null;
} & ({ text: string } | { operation: MessageOperation });

export type ClientFrame = ClientPayload & { id: number };
// Generous wire budgets independent of the smaller display/cache windows.
// Check raw bytes before JSON.parse too; guards cannot undo JSON allocation.
export const MAX_JSON_BYTES = 32 * 1024 * 1024;
const boundedString = (v: unknown): v is string =>
  typeof v === "string" && v.length <= 65536;
function snapshotBudget(v: Record<string, unknown>): boolean {
  if (
    !Array.isArray(v.rooms) ||
    v.rooms.length > 1024 ||
    !Array.isArray(v.direct) ||
    v.direct.length > 20000
  )
    return false;
  let count = v.direct.length;
  for (const room of v.rooms) {
    if (
      !record(room) ||
      !Array.isArray(room.messages) ||
      room.messages.length > 1000
    )
      return false;
    count += room.messages.length;
    if (count > 20000) return false;
  }
  // Also bound metadata, nested command arrays, keys and strings before walking
  // their individual validators. Iteration avoids trusting recursive JSON depth.
  const pending: { value: unknown; depth: number }[] = [{ value: v, depth: 0 }];
  let nodes = 0;
  while (pending.length) {
    const item = pending.pop();
    if (!item || ++nodes > 500000 || item.depth > 16) return false;
    if (typeof item.value === "string" && !boundedString(item.value))
      return false;
    if (item.value && typeof item.value === "object") {
      const entries = Object.entries(item.value);
      if (entries.length > 65536) return false;
      for (const [key, value] of entries) {
        if (!boundedString(key)) return false;
        pending.push({ value, depth: item.depth + 1 });
      }
    }
  }
  return true;
}
const record = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);
const strings = (v: unknown): v is string[] =>
  Array.isArray(v) && v.every((x) => typeof x === "string");
const integer = (v: unknown): v is number =>
  typeof v === "number" && Number.isSafeInteger(v) && v >= 0;
const reply = (v: unknown): v is Reply =>
  record(v) &&
  typeof v.id === "string" &&
  typeof v.from === "string" &&
  boundedString(v.text) &&
  (v.sequence === undefined || integer(v.sequence)) &&
  (v.media_svg === undefined || typeof v.media_svg === "boolean") &&
  (v.media_id === undefined ||
    (typeof v.media_id === "string" &&
      v.media_id.length > 0 &&
      v.media_id.length <= 64));
export const isMessage = (v: unknown): v is Message =>
  record(v) &&
  (v.markdown === undefined || typeof v.markdown === "boolean") &&
  (v.edited === undefined || typeof v.edited === "boolean") &&
  (v.mention_all === undefined || typeof v.mention_all === "boolean") &&
  (v.from_bot === undefined || typeof v.from_bot === "boolean") &&
  (v.mentions_bot === undefined || typeof v.mentions_bot === "boolean") &&
  (v.private_id === undefined || typeof v.private_id === "string") &&
  typeof v.id === "string" &&
  typeof v.from === "string" &&
  (v.to === null || typeof v.to === "string") &&
  boundedString(v.text) &&
  integer(v.time) &&
  v.time <= 8_640_000_000_000 &&
  integer(v.sequence) &&
  record(v.reactions) &&
  Object.keys(v.reactions).length <= 1024 &&
  Object.entries(v.reactions).every(
    ([key, users]) =>
      boundedString(key) && strings(users) && users.length <= 256,
  ) &&
  (v.reply === null || reply(v.reply)) &&
  strings(v.mentions);
const messages = (v: unknown): v is Message[] =>
  Array.isArray(v) && v.every(isMessage);
const unread = (v: unknown): v is Unread =>
  record(v) &&
  integer(v.count) &&
  (v.first === null || integer(v.first)) &&
  integer(v.through) &&
  integer(v.oldest) &&
  integer(v.revision);
const unreads = (v: unknown): v is Record<string, Unread> =>
  record(v) && Object.values(v).every(unread);
const commands = (v: unknown, depth = 0): v is Command[] =>
  Array.isArray(v) &&
  v.every(
    (c) =>
      record(c) &&
      typeof c.name === "string" &&
      typeof c.usage === "string" &&
      typeof c.description === "string" &&
      (c.requirements === undefined || typeof c.requirements === "string") &&
      typeof c.section === "string" &&
      typeof c.admin === "boolean" &&
      (c.subcommands === undefined ||
        (depth === 0 && commands(c.subcommands, depth + 1))),
  );
const colorMap = (v: unknown): v is Record<string, string> =>
  record(v) && Object.values(v).every((color) => typeof color === "string");
const messageColors = (v: unknown): v is MessageColors =>
  record(v) &&
  typeof v.version === "string" &&
  record(v.values) &&
  Object.values(v.values).every(
    (color) => color === null || typeof color === "string",
  );
const displayNameMap = (value: unknown): value is Record<string, string> =>
  record(value) &&
  Object.values(value).every((name) => typeof name === "string");
const messageDisplayNames = (value: unknown): value is MessageDisplayNames =>
  record(value) &&
  typeof value.version === "string" &&
  record(value.values) &&
  Object.values(value.values).every(
    (name) => name === null || typeof name === "string",
  );
function resumeToken(value: unknown): value is string {
  return (
    typeof value === "string" &&
    /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/u.test(value)
  );
}
export const isSnapshot = (v: unknown): v is Snapshot =>
  record(v) &&
  v.kind === "snapshot" &&
  (v.resume === undefined || resumeToken(v.resume)) &&
  (v.preferences === undefined || colorMap(v.preferences)) &&
  (v.bot_status_preference === undefined ||
    typeof v.bot_status_preference === "boolean") &&
  snapshotBudget(v) &&
  (v.color_version === undefined || typeof v.color_version === "string") &&
  (v.name_colors === undefined || messageColors(v.name_colors)) &&
  (v.sync === undefined ||
    (record(v.sync) &&
      typeof v.sync.instance === "string" &&
      integer(v.sync.revision))) &&
  typeof v.username === "string" &&
  typeof v.admin === "boolean" &&
  strings(v.groups) &&
  (v.user_groups === undefined ||
    (record(v.user_groups) &&
      Object.keys(v.user_groups).length <= 256 &&
      Object.values(v.user_groups).every(strings))) &&
  strings(v.permissions) &&
  record(v.account_access) &&
  typeof v.account_access.id === "string" &&
  strings(v.account_access.permissions) &&
  commands(v.account_access.commands) &&
  strings(v.private_permissions) &&
  record(v.private_access) &&
  Object.values(v.private_access).every(
    (a) =>
      record(a) &&
      typeof a.id === "string" &&
      strings(a.permissions) &&
      commands(a.commands),
  ) &&
  commands(v.private_commands) &&
  integer(v.policy_revision) &&
  strings(v.users) &&
  (v.bots === undefined || strings(v.bots)) &&
  (v.bot_commands === undefined || typeof v.bot_commands === "boolean") &&
  (v.invite_hints === undefined ||
    (record(v.invite_hints) && Object.values(v.invite_hints).every(integer))) &&
  (v.bot_credentials === undefined ||
    (Array.isArray(v.bot_credentials) &&
      v.bot_credentials.every(
        (item: unknown) =>
          record(item) &&
          typeof item.id === "string" &&
          typeof item.bot === "string" &&
          typeof item.label === "string" &&
          (item.kind === "issuer" || item.kind === "worker"),
      ))) &&
  (v.display_names === undefined || displayNameMap(v.display_names)) &&
  (v.display_name_version === undefined ||
    typeof v.display_name_version === "string") &&
  (v.avatars === undefined ||
    (record(v.avatars) &&
      Object.values(v.avatars).every((url) => typeof url === "string"))) &&
  strings(v.online) &&
  (v.colors === undefined || colorMap(v.colors)) &&
  Array.isArray(v.rooms) &&
  v.rooms.every(
    (r) =>
      record(r) &&
      typeof r.name === "string" &&
      typeof r.id === "string" &&
      typeof r.owner === "string" &&
      (r.avatar === undefined ||
        (typeof r.avatar === "string" &&
          /^\/api\/avatars\/[a-f0-9-]{36}\/file$/u.test(r.avatar))) &&
      strings(r.permissions) &&
      commands(r.commands) &&
      strings(r.members) &&
      (r.is_member === undefined || typeof r.is_member === "boolean") &&
      (r.can_mention_all === undefined ||
        typeof r.can_mention_all === "boolean") &&
      (r.can_add_members === undefined ||
        typeof r.can_add_members === "boolean") &&
      (r.can_kick_members === undefined ||
        typeof r.can_kick_members === "boolean") &&
      (r.can_rename_room === undefined ||
        typeof r.can_rename_room === "boolean") &&
      (r.can_clean_history === undefined ||
        typeof r.can_clean_history === "boolean") &&
      (r.can_delete_room === undefined ||
        typeof r.can_delete_room === "boolean") &&
      (r.can_leave_room === undefined ||
        typeof r.can_leave_room === "boolean") &&
      messages(r.messages) &&
      (r.display_names === undefined || displayNameMap(r.display_names)) &&
      (r.colors === undefined || colorMap(r.colors)) &&
      (r.name_colors === undefined || messageColors(r.name_colors)),
  ) &&
  messages(v.direct) &&
  strings(v.private_peers) &&
  strings(v.available_rooms) &&
  unreads(v.unread) &&
  commands(v.commands);
export const isHistory = (v: unknown): v is History =>
  record(v) &&
  typeof v.view === "string" &&
  integer(v.revision) &&
  typeof v.has_before === "boolean" &&
  typeof v.has_after === "boolean" &&
  messages(v.messages) &&
  v.messages.length <= 100 &&
  (v.message_display_names === undefined ||
    messageDisplayNames(v.message_display_names)) &&
  (v.name_colors === undefined || messageColors(v.name_colors));
export const isOk = (v: unknown): v is { ok: true } =>
  record(v) && v.ok === true;
const frameEncoder = new TextEncoder();
export function parseFrame(raw: string): ServerFrame | null {
  if (
    raw.length > MAX_JSON_BYTES ||
    frameEncoder.encode(raw).byteLength > MAX_JSON_BYTES
  )
    return null;
  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch (error) {
    if (!(error instanceof SyntaxError)) throw error;
    return null;
  }
  if (isSnapshot(value)) return value;
  if (!record(value)) return null;
  if (value.kind === "notification")
    return typeof value.id === "string" &&
      typeof value.view === "string" &&
      typeof value.title === "string" &&
      typeof value.body === "string" &&
      value.id.length <= 128 &&
      value.view.length <= 256 &&
      value.title.length <= 256 &&
      value.body.length <= notificationPreviewMaxLength
      ? {
          kind: "notification",
          id: value.id,
          view: value.view,
          title: value.title,
          body: value.body,
        }
      : null;
  if (value.kind === "resumed") {
    if (
      value.bot_commands !== undefined &&
      typeof value.bot_commands !== "boolean"
    )
      return null;
    return value.bot_commands === undefined
      ? { kind: "resumed" }
      : { kind: "resumed", bot_commands: value.bot_commands };
  }
  if (value.kind === "media") {
    if (value.ids === undefined) return { kind: "media" };
    if (
      Array.isArray(value.ids) &&
      value.ids.length > 0 &&
      value.ids.length <= 1024 &&
      value.ids.every(
        (id: unknown) =>
          typeof id === "string" &&
          /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/u.test(id),
      )
    )
      return {
        kind: "media",
        ids: value.ids.filter(
          (id: unknown): id is string => typeof id === "string",
        ),
      };
    return null;
  }
  if (
    value.kind === "activity" &&
    typeof value.conversation_id === "string" &&
    typeof value.account_id === "string" &&
    (value.username === undefined || typeof value.username === "string") &&
    (value.state === "working" || value.state === "idle") &&
    integer(value.expires) &&
    (value.run_id === undefined ||
      (typeof value.run_id === "string" &&
        /^[A-Za-z0-9._:-]{1,128}$/.test(value.run_id))) &&
    (value.draft === undefined ||
      (typeof value.draft === "string" &&
        Array.from(value.draft).length <= 4000))
  ) {
    return {
      kind: "activity",
      conversation_id: value.conversation_id,
      account_id: value.account_id,
      state: value.state,
      expires: value.expires,
      ...(value.username === undefined ? {} : { username: value.username }),
      ...(value.draft === undefined ? {} : { draft: value.draft }),
      ...(value.run_id === undefined ? {} : { run_id: value.run_id }),
    };
  }
  if (
    value.kind === "bot_commands" &&
    typeof value.conversation_id === "string" &&
    (value.empty === undefined || typeof value.empty === "boolean")
  )
    return value.empty === undefined
      ? { kind: "bot_commands", conversation_id: value.conversation_id }
      : {
          kind: "bot_commands",
          conversation_id: value.conversation_id,
          empty: value.empty,
        };
  if (value.kind === "conversation_delta") {
    if (
      typeof value.view !== "string" ||
      typeof value.id !== "string" ||
      !integer(value.base_revision) ||
      !unread(value.unread) ||
      value.base_revision >= value.unread.revision ||
      !Array.isArray(value.removed) ||
      value.removed.length > 50 ||
      !value.removed.every(integer) ||
      !value.removed.every(
        (sequence, index, all) =>
          index === 0 || sequence > (all[index - 1] ?? -1),
      ) ||
      !Array.isArray(value.upsert) ||
      value.upsert.length > 50 ||
      !messages(value.upsert) ||
      value.upsert.some((message) =>
        (value.removed as number[]).includes(message.sequence),
      ) ||
      new Set(value.upsert.map((message) => message.sequence)).size !==
        value.upsert.length ||
      (value.message_display_names !== undefined &&
        !messageDisplayNames(value.message_display_names)) ||
      (value.name_colors !== undefined && !messageColors(value.name_colors))
    )
      return null;
    return {
      kind: "conversation_delta",
      view: value.view,
      id: value.id,
      base_revision: value.base_revision,
      removed: value.removed,
      upsert: value.upsert,
      unread: value.unread,
      name_colors: value.name_colors,
      message_display_names: value.message_display_names,
    };
  }
  if (
    value.kind === "conversation" &&
    typeof value.view === "string" &&
    typeof value.id === "string" &&
    messages(value.messages) &&
    value.messages.length <= 50 &&
    (value.message_display_names === undefined ||
      messageDisplayNames(value.message_display_names)) &&
    unread(value.unread) &&
    (value.name_colors === undefined || messageColors(value.name_colors))
  )
    return {
      kind: "conversation",
      ...(value.message_display_names === undefined
        ? {}
        : { message_display_names: value.message_display_names }),
      view: value.view,
      id: value.id,
      messages: value.messages,
      unread: value.unread,
      ...(value.name_colors === undefined
        ? {}
        : { name_colors: value.name_colors }),
    };
  if (
    value.kind === "avatar" &&
    typeof value.username === "string" &&
    value.username.length > 0 &&
    (value.url === null || typeof value.url === "string")
  )
    return { kind: "avatar", username: value.username, url: value.url };
  if (value.kind === "presence" && strings(value.online))
    return { kind: "presence", online: value.online };
  if (value.kind === "read" && unreads(value.unread))
    return { kind: "read", unread: value.unread };
  if (
    (value.kind === "notice" || value.kind === "error") &&
    integer(value.id) &&
    typeof value.text === "string"
  )
    return { kind: value.kind, id: value.id, text: value.text };
  return null;
}
export function errorMessage(error: unknown): string {
  return error instanceof Error
    ? error.message
    : "Something went wrong. Please try again.";
}
export function responseError(value: unknown): string {
  return record(value) && typeof value.error === "string"
    ? value.error
    : "Something went wrong. Please try again.";
}

function botCommandCatalogue(value: unknown): value is BotCommand[] {
  let count = 0;
  const encoder = new TextEncoder();
  function level(items: unknown, parent: string, depth: number): boolean {
    if (!Array.isArray(items) || items.length > 64) return false;
    const names = new Set<string>();
    return items.every((command: unknown) => {
      if (!record(command) || typeof command.name !== "string") return false;
      const path = parent ? `${parent} ${command.name}` : command.name;
      if (
        depth >= 3 ||
        ++count > 64 ||
        names.has(command.name) ||
        !(depth === 0 ? /^\/[a-z0-9_-]{1,32}$/ : /^[a-z0-9_-]{1,32}$/).test(
          command.name,
        ) ||
        (command.operator_only !== undefined &&
          typeof command.operator_only !== "boolean") ||
        typeof command.usage !== "string" ||
        encoder.encode(command.usage).length > 256 ||
        !(command.usage === path || command.usage.startsWith(`${path} `)) ||
        typeof command.description !== "string" ||
        !command.description.length ||
        encoder.encode(command.description).length > 512 ||
        /[\u0000-\u001f\u007f-\u009f]/u.test(
          command.usage + command.description,
        )
      )
        return false;
      names.add(command.name);
      return (
        command.subcommands === undefined ||
        level(command.subcommands, path, depth + 1)
      );
    });
  }
  return (
    level(value, "", 0) && encoder.encode(JSON.stringify(value)).length <= 32768
  );
}
export const isBotCommandDirectory = (
  value: unknown,
): value is BotCommandDirectory =>
  record(value) &&
  (value.next === undefined ||
    value.next === null ||
    typeof value.next === "string") &&
  Array.isArray(value.conversations) &&
  value.conversations.every(
    (value: unknown) =>
      record(value) &&
      typeof value.conversation_id === "string" &&
      Array.isArray(value.bots) &&
      value.bots.length <= 128 &&
      value.bots.every(
        (bot: unknown) =>
          record(bot) &&
          typeof bot.account_id === "string" &&
          typeof bot.username === "string" &&
          botCommandCatalogue(bot.commands),
      ),
  );
