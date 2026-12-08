import { randomUUID } from "node:crypto";
import { readFile, rename, writeFile } from "node:fs/promises";
import { setTimeout as delay } from "node:timers/promises";
import WebSocket from "ws";
import { validate } from "./contract.mjs";

// Logical client operations map onto the shared browser paths; only
// provisioning, native commands and the schema stay under
// /api/bot/.
function route(path) {
  if (path === "me") return "api/me";
  if (path === "history") return "api/history";
  if (path === "messages") return "api/messages";
  if (path === "read") return "api/read";
  if (path === "reactions") return "api/reactions";
  if (path === "schema") return "api/bot/schema";
  if (path === "credentials") return "api/bot/credentials";
  if (path === "conversations") return "api/bot/conversations";
  if (path === "commands" || path.startsWith("commands/"))
    return `api/bot/${path}`;
  if (path === "bot-commands") return "api/bot-commands";
  if (path === "library" || path.startsWith("library/")) return `api/${path}`;
  if (path === "media/config" || path === "media/resolve") return `api/${path}`;
  if (path.startsWith("media/uploads/")) return `api/${path}`;
  if (path === "media/uploads") return "api/media/uploads";
  if (/^media\/[^/]+\/(file|info|link)$/.test(path)) return `api/${path}`;
  if (path.startsWith("avatars/uploads")) return `api/${path}`;
  if (path === "avatars") return "api/avatars";
  if (/^avatars\/[^/]+\/(file|info|link)$/.test(path)) return `api/${path}`;
  if (path === "color" || path === "displayname") return `api/${path}`;
  throw new Error(`Unknown bot operation: ${path}`);
}

class SocketBaselineError extends Error {}

export class BotApiError extends Error {
  constructor(status, detail, retryAfter = 0) {
    super(detail.message);
    Object.assign(this, detail, { status, retryAfter });
  }
}
export class BotApi {
  constructor({ url, token, fetchImpl = fetch, sleep = delay }) {
    this.base = new URL(url);
    if (
      !["http:", "https:"].includes(this.base.protocol) ||
      this.base.search ||
      this.base.hash ||
      this.base.username ||
      this.base.password
    )
      throw new Error("Use an HTTP(S) server URL including its base path.");
    this.base.pathname = `${this.base.pathname.replace(/\/$/, "")}/`;
    Object.assign(this, { token, fetch: fetchImpl, sleep });
  }
  async request(
    path,
    {
      body,
      key,
      method = body === undefined
        ? "GET"
        : path === "reactions"
          ? "PUT"
          : "POST",
      signal,
    } = {},
  ) {
    const [logical, query] = path.split("?");
    const target = new URL(
      `${route(logical)}${query === undefined ? "" : `?${query}`}`,
      this.base,
    );
    if (target.origin !== this.base.origin)
      throw new Error("Bot requests must stay on the configured server.");
    const endpoint = logical
      .replace(
        /^(media|avatars)\/uploads\/[^/]+\/(complete|abandon)$/,
        "$1/uploads/:id/$2",
      )
      .replace(/^(media|avatars)\/[^/]+\/(info|file|link)$/, "$1/:id/$2")
      .replace(/^library\/[^/]+$/, "library/:id");
    const requests = {
      messages: "MessageRequest",
      read: "ReadRequest",
      reactions: "ReactionRequest",
      credentials: "CredentialRequest",
      conversations: "ConversationRequest",
      "media/uploads": "MediaUploadRequest",
      "media/resolve": "MediaResolveRequest",
      "library/:id": "LibraryChangeRequest",
      "avatars/uploads": "AvatarUploadRequest",
      avatars: "AvatarRequest",
      color: "ColorRequest",
      displayname: "DisplayNameRequest",
    };
    const responses = {
      me: "Snapshot",
      history: "HistoryResponse",
      messages: "SendResponse",
      read: "Ok",
      reactions: "Ok",
      credentials: "CredentialResponse",
      conversations: "ConversationResponse",
      "media/config": "MediaConfig",
      "media/resolve": "MediaResolveResponse",
      "media/:id/link": "SignedLink",
      "avatars/:id/link": "SignedLink",
      library: "LibraryListResponse",
      "library/:id": "Ok",
      "bot-commands": "BotCommandDirectoryResponse",
      "media/uploads": "UploadResponse",
      "media/uploads/:id/complete": "MediaResponse",
      "media/uploads/:id/abandon": "Ok",
      "media/:id/info": "MediaInfo",
      "avatars/uploads": "UploadResponse",
      "avatars/uploads/:id/complete": "AvatarCompleteResponse",
      "avatars/:id/info": "AvatarInfo",
      avatars: "Ok",
      color: "Ok",
      displayname: "DisplayNameResponse",
    };
    if (body !== undefined) validate(requests[endpoint], body);
    if (endpoint === "messages") validate("IdempotencyKey", key);
    const encoded = body === undefined ? undefined : JSON.stringify(body);
    const safe =
      method === "GET" ||
      endpoint === "messages" ||
      endpoint === "read" ||
      endpoint === "reactions";
    for (let attempt = 0; ; attempt++) {
      try {
        const response = await this.fetch(target, {
          method,
          redirect: "manual",
          headers: {
            Authorization: `Bearer ${this.token}`,
            "Bot-Api-Version": "2",
            ...(body ? { "Content-Type": "application/json" } : {}),
            ...(key ? { "Idempotency-Key": key } : {}),
          },
          ...(encoded === undefined ? {} : { body: encoded }),
          signal: signal
            ? AbortSignal.any([signal, AbortSignal.timeout(15000)])
            : AbortSignal.timeout(15000),
        });
        if (
          response.status === 307 &&
          /^(media|avatars)\/:id\/file$/.test(endpoint)
        ) {
          const location = response.headers.get("location");
          if (!location) throw new Error("Missing media redirect URL.");
          const url = new URL(location);
          if (
            !["http:", "https:"].includes(url.protocol) ||
            url.username ||
            url.password
          )
            throw new Error("Invalid media redirect URL.");
          // Return the signed URL; callers fetch storage without this.token.
          return url.href;
        }
        let value;
        try {
          value = await response.json();
        } catch {
          if (response.status >= 500)
            throw new BotApiError(response.status, {
              code: "unavailable",
              message: "Upstream unavailable.",
              retryable: true,
            });
          throw new Error("Invalid API response.");
        }
        if (!response.ok)
          throw new BotApiError(
            response.status,
            validate("ErrorResponse", value).error,
            Number(response.headers.get("retry-after")) || 0,
          );
        return responses[endpoint]
          ? validate(responses[endpoint], value)
          : value;
      } catch (error) {
        if (
          signal?.aborted ||
          !safe ||
          attempt >= 4 ||
          (error instanceof BotApiError
            ? !error.retryable || error.code === "idempotency_capacity"
            : !(error instanceof TypeError) && error.name !== "TimeoutError")
        )
          throw error;
        await this.sleep(
          Math.max(error.retryAfter || 0, Math.min(2 ** attempt, 16)) * 1000,
          undefined,
          { signal },
        );
      }
    }
  }
  socket({ resume } = {}) {
    const url = new URL("ws?delta=1", this.base);
    if (resume) url.searchParams.set("resume", resume);
    url.protocol = url.protocol === "https:" ? "wss:" : "ws:";
    return new WebSocket(url, {
      headers: {
        Authorization: `Bearer ${this.token}`,
        "Bot-Api-Version": "2",
      },
      handshakeTimeout: 15000,
      maxPayload: 8 * 1024 * 1024,
    });
  }
}

// One process owns this file. Outbox completion and cursor advancement commit
// together; an interrupted handler reuses the saved payload and key.
export class AgentClient {
  constructor({
    api,
    statePath,
    onMessage,
    onGap = () => {},
    onRevision = () => {},
    replayHistory = false,
  }) {
    Object.assign(this, {
      api,
      statePath,
      onMessage,
      onGap,
      onRevision,
      replayHistory,
    });
    this.state = {
      version: 2,
      account: null,
      cursors: Object.create(null),
      outbox: Object.create(null),
      revisions: Object.create(null),
    };
    this.snapshot = null;
    this.active = null;
  }
  async load() {
    try {
      const state = JSON.parse(await readFile(this.statePath, "utf8"));
      const record = (v) => v && typeof v === "object" && !Array.isArray(v);
      if (
        state.version !== 2 ||
        (state.account !== null && typeof state.account !== "string") ||
        !record(state.cursors) ||
        !record(state.outbox) ||
        !record(state.revisions) ||
        !Object.values(state.revisions).every(
          (n) => Number.isSafeInteger(n) && n >= 0,
        ) ||
        !Object.values(state.cursors).every(
          (n) => Number.isSafeInteger(n) && n >= 0,
        )
      )
        throw new Error("Invalid agent checkpoint.");
      for (const entry of Object.values(state.outbox)) {
        if (
          !record(entry) ||
          !Number.isFinite(entry.created) ||
          typeof entry.source !== "string" ||
          !Number.isSafeInteger(entry.sequence) ||
          entry.sequence < 1
        )
          throw new Error("Invalid agent outbox.");
        validate("MessageRequest", entry.input);
        validate("IdempotencyKey", entry.key);
        if (entry.response !== undefined)
          validate("SendResponse", entry.response);
      }
      state.cursors = Object.assign(Object.create(null), state.cursors);
      state.revisions = Object.assign(Object.create(null), state.revisions);
      state.outbox = Object.assign(Object.create(null), state.outbox);
      this.state = state;
    } catch (error) {
      if (error.code !== "ENOENT") throw error;
    }
  }
  async save() {
    const temporary = `${this.statePath}.${randomUUID()}.tmp`;
    await writeFile(temporary, `${JSON.stringify(this.state)}\n`, {
      mode: 0o600,
    });
    await rename(temporary, this.statePath);
  }
  queue(text, { replyTo, markdown = true, slot = "answer" } = {}) {
    if (!this.active) throw new Error("Send inside onMessage.");
    const source = `${this.active.conversation}:${this.active.message.id}`;
    const operation = `${source}:${slot}`;
    let entry = this.state.outbox[operation];
    if (!entry) {
      if (Object.keys(this.state.outbox).length >= 4096)
        throw new Error("Agent outbox is full.");
      const input = validate("MessageRequest", {
        conversation_id: this.active.conversation,
        text,
        markdown,
        ...(replyTo ? { reply_to: replyTo } : {}),
      });
      entry = this.state.outbox[operation] = {
        key: randomUUID(),
        input,
        created: Date.now(),
        sequence: this.active.message.sequence,
        source,
      };
    }
    return entry;
  }
  async send(text, options = {}) {
    const entry = this.queue(text, options);
    if (entry.response) return entry.response;
    if (Date.now() - entry.created >= 23 * 60 * 60 * 1000)
      throw new Error(
        "Pending send is near receipt expiry; inspect history before resolving it.",
      );
    await this.save();
    entry.response = await this.api.request("messages", {
      body: entry.input,
      key: entry.key,
      signal: this.signal,
    });
    await this.save();
    return entry.response;
  }
  taskId(slot = "tool") {
    if (!this.active) throw new Error("Use taskId inside onMessage.");
    return `${this.active.conversation}:${this.active.message.id}:${slot}`;
  }
  async sendLong(text, options = {}) {
    const slot = options.slot || "answer";
    const prefix = `${this.taskId(slot)}:`;
    const pending = Object.keys(this.state.outbox)
      .filter(
        (key) =>
          key.startsWith(prefix) &&
          /^[1-9][0-9]*$/.test(key.slice(prefix.length)),
      )
      .sort(
        (a, b) =>
          Number(a.slice(prefix.length)) - Number(b.slice(prefix.length)),
      );
    if (pending.length === 0) {
      const characters = Array.from(text);
      if (characters.length <= 4000 || this.state.outbox[this.taskId(slot)])
        return [await this.send(text, options)];
      const count = Math.ceil(characters.length / 3900);
      if (Object.keys(this.state.outbox).length + count > 4096)
        throw new Error("Agent outbox is full.");
      for (let part = 1; part <= count; part++) {
        this.queue(
          `[${part}/${count}] ${characters.slice((part - 1) * 3900, part * 3900).join("")}`,
          { ...options, slot: `${slot}:${part}` },
        );
        pending.push(`${prefix}${part}`);
      }
      await this.save();
    }
    const sent = [];
    for (const key of pending) {
      sent.push(
        await this.send(this.state.outbox[key].input.text, {
          ...options,
          slot: `${slot}:${key.slice(prefix.length)}`,
        }),
      );
    }
    return sent;
  }
  async applySocketFrame(frame) {
    if (frame.kind === "snapshot") {
      await this.sync(frame);
      return;
    }
    const current = this.snapshot?.conversations.find(
      ({ id }) => id === frame.id,
    );
    if (!current)
      throw new SocketBaselineError(
        "Conversation frame has no snapshot baseline.",
      );
    if (
      frame.unread.revision <= current.content_revision &&
      current.unread !== null
    )
      return;

    let messages = frame.messages;
    if (frame.kind === "conversation_delta") {
      const previous = this.tails.get(frame.id);
      if (!previous || frame.base_revision !== current.content_revision)
        throw new SocketBaselineError(
          "Conversation delta has no matching revision.",
        );
      const bySequence = new Map(
        previous.map((message) => [message.sequence, message]),
      );
      for (const sequence of frame.removed) bySequence.delete(sequence);
      for (const message of frame.upsert)
        bySequence.set(message.sequence, message);
      messages = [...bySequence.values()].sort(
        (a, b) => a.sequence - b.sequence,
      );
    }
    this.resume = undefined;
    this.tails.set(frame.id, messages);
    const updated = {
      ...current,
      view: frame.view,
      unread: frame.unread,
      content_revision: frame.unread.revision,
    };
    this.snapshot.conversations = this.snapshot.conversations.map(
      (conversation) => (conversation.id === frame.id ? updated : conversation),
    );
    await this.syncConversation(updated, messages);
  }
  async sync(snapshot) {
    this.snapshot = validate("Snapshot", snapshot);
    this.resume = snapshot.resume;
    this.tails = new Map();
    for (const room of snapshot.rooms ?? [])
      this.tails.set(room.id, room.messages);
    const direct = new Map(
      Object.values(snapshot.private_access ?? {}).map(({ id }) => [id, []]),
    );
    for (const message of snapshot.direct ?? [])
      direct.get(message.private_id)?.push(message);
    for (const [id, messages] of direct) this.tails.set(id, messages);
    const account = snapshot.account.id;
    if (this.state.account && this.state.account !== account)
      throw new Error("Checkpoint belongs to another account.");
    this.state.account = account;
    const live = new Set(snapshot.conversations.map((c) => c.id));
    for (const entry of Object.values(this.state.outbox))
      if (!live.has(entry.input.conversation_id))
        throw new Error(
          "Pending send target is inaccessible; inspect the outbox.",
        );
    for (const conversation of snapshot.conversations)
      await this.syncConversation(
        conversation,
        this.tails.get(conversation.id),
      );
    for (const id of Object.keys(this.state.cursors))
      if (!live.has(id)) {
        delete this.state.cursors[id];
        delete this.state.revisions[id];
      }
    await this.save();
  }
  async syncConversation(
    { id, view, unread, content_revision: revision },
    tail,
  ) {
    const { account } = this.snapshot;
    if (unread === null) return;
    const previousRevision = this.state.revisions[id];
    if (previousRevision !== undefined && previousRevision !== revision) {
      await this.onRevision({
        conversation: id,
        view,
        previous: previousRevision,
        revision,
        client: this,
      });
    }
    if (this.state.cursors[id] === undefined) {
      this.state.cursors[id] = this.replayHistory ? 0 : unread.through;
      await this.save();
    }
    if (this.state.cursors[id] > 0 && this.state.cursors[id] < unread.oldest)
      await this.onGap({
        view,
        conversation: id,
        after: this.state.cursors[id],
        oldest: unread.oldest,
      });
    const cursor = this.state.cursors[id];
    // The visible tail covers the checkpoint only if we can locate it or
    // the tail starts at the oldest retained message.
    const tailAvailable =
      tail !== undefined &&
      (cursor >= unread.through ||
        tail.some((message) => message.sequence === cursor) ||
        tail[0]?.sequence === unread.oldest);
    for (;;) {
      const after = this.state.cursors[id];
      const page = tailAvailable
        ? { conversation_id: id, messages: tail, has_after: false }
        : validate(
            "HistoryResponse",
            await this.api.request(
              `history?${new URLSearchParams({ conversation_id: id, after: String(after), limit: "100" })}`,
              { signal: this.signal },
            ),
          );
      if (page.conversation_id !== id)
        throw new Error("History identity mismatch.");
      for (const message of page.messages) {
        for (const entry of Object.values(this.state.outbox))
          if (
            entry.input.conversation_id === id &&
            entry.sequence < message.sequence
          )
            throw new Error("Pending input was removed; inspect the outbox.");
        if (message.sequence <= this.state.cursors[id]) continue;
        this.active = { conversation: id, message };
        try {
          if (message.author_id !== account.id)
            await this.onMessage(message, {
              view,
              conversation: id,
              username: account.username,
              client: this,
            });
        } finally {
          this.active = null;
        }
        this.state.cursors[id] = message.sequence;
        for (const [operation, entry] of Object.entries(this.state.outbox))
          if (entry.source === `${id}:${message.id}`)
            delete this.state.outbox[operation];
        await this.save();
      }
      if (!page.has_after) {
        if (
          Object.values(this.state.outbox).some(
            (entry) => entry.input.conversation_id === id,
          )
        )
          throw new Error("Pending input was removed; inspect the outbox.");
        break;
      }
      if (after === this.state.cursors[id])
        throw new Error("History pagination made no progress.");
    }
    this.state.revisions[id] = revision;
    await this.save();
  }
  async run({ signal } = {}) {
    this.signal = signal;
    await this.load();
    let backoff = 1000;
    while (!signal?.aborted) {
      let failure, socket;
      const pending = [];
      let work;
      const schedule = (frame) => {
        if (pending.length >= 32) {
          this.resume = undefined;
          socket.close();
          return;
        }
        pending.push(frame);
        if (work) return;
        work = (async () => {
          while (pending.length && !signal?.aborted) {
            await this.applySocketFrame(pending.shift());
          }
        })()
          .catch((error) => {
            this.resume = undefined;
            failure = error;
            socket.close();
          })
          .finally(() => {
            work = undefined;
          });
      };
      try {
        await this.sync(await this.api.request("me", { signal }));
        if (signal?.aborted) return;
        socket = this.api.socket({ resume: this.resume });
        const abort = () => socket.close();
        signal?.addEventListener("abort", abort, { once: true });
        try {
          await new Promise((resolve) => {
            socket.on("message", (raw) => {
              try {
                const frame = validate(
                  "ServerFrame",
                  JSON.parse(raw.toString()),
                );
                if (
                  ["snapshot", "conversation", "conversation_delta"].includes(
                    frame.kind,
                  )
                )
                  schedule(frame);
                if (frame.kind === "commands_request")
                  socket.send(
                    JSON.stringify(
                      validate("ClientFrame", {
                        kind: "commands_response",
                        expires_in: 300,
                        id: frame.id,
                        commands: [],
                      }),
                    ),
                  );
              } catch (error) {
                failure = error;
                socket.close();
              }
            });
            socket.on("open", () => {
              backoff = 1000;
              socket.send(
                JSON.stringify(
                  validate("ClientFrame", { kind: "commands_ready" }),
                ),
              );
              if (signal?.aborted) abort();
            });
            socket.on("error", () => socket.close());
            socket.on("close", resolve);
          });
          await work;
        } finally {
          signal?.removeEventListener("abort", abort);
          socket.terminate();
        }
        if (failure) throw failure;
      } catch (error) {
        if (signal?.aborted) return;
        if (
          error instanceof BotApiError
            ? !error.retryable &&
              error.code !== "not_found" &&
              error.code !== "forbidden"
            : !(
                error instanceof TypeError ||
                error instanceof SocketBaselineError
              ) && error.name !== "TimeoutError"
        )
          throw error;
        // Reconcile after concurrent permission removal/deletion; writes with
        // lost permission preserve their pending outbox for operator inspection.
        if (
          error instanceof BotApiError &&
          ["not_found", "forbidden"].includes(error.code) &&
          Object.keys(this.state.outbox).length
        )
          throw error;
      }
      if (signal?.aborted) return;
      try {
        await this.api.sleep(backoff, undefined, { signal });
      } catch (error) {
        if (signal?.aborted) return;
        throw error;
      }
      backoff = Math.min(backoff * 2, 30000);
    }
  }
}
