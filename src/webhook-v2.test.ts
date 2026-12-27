import { createHmac, randomBytes, randomUUID } from "node:crypto";
import { createMemoryState } from "@chat-adapter/state-memory";
import { Chat } from "chat";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ZernioAdapter } from "./adapter.js";
import { verifyStandardWebhookSignature } from "./webhook.js";
// Produced by messageResourceOf, commentResourceOf, reactionResourceOf and
// buildResourceEnvelope in Schedule-Posts-API with synthetic inputs.
import fixtures from "../test/webhooks-v2.json";

const key = randomBytes(32);
const secret = "whsec_" + key.toString("base64");
const url = "https://example.test/events";
const { message, comment, reaction } = fixtures;
const { accountId, conversationId } = message.data.object;
const thread = `zernio:${accountId}:${conversationId}`;

function signed<T extends { id: string }>(payload: T, offset = 0) {
  const body = JSON.stringify(payload, null, 2);
  const timestamp = String(Math.floor(Date.now() / 1000) + offset);
  const signature = createHmac("sha256", key).update(`${payload.id}.${timestamp}.${body}`).digest("base64");
  const headers = new Headers({
    "webhook-id": payload.id,
    "webhook-timestamp": timestamp,
    "webhook-signature": `v1,${signature}`,
  });
  return new Request(url, { method: "POST", headers, body });
}

function signedLegacy(payload: object, header = "X-Zernio-Signature") {
  const body = JSON.stringify(payload);
  const signature = createHmac("sha256", secret).update(body).digest("hex");
  return new Request(url, { method: "POST", body, headers: { [header]: signature } });
}

function botForTest(webhookSecret = secret) {
  const adapter = new ZernioAdapter({ apiKey: "unused", webhookSecret });
  const state = createMemoryState();
  const bot = new Chat({ adapters: { zernio: adapter }, state, userName: "bot", logger: "silent" });
  const dm = vi.fn();
  const react = vi.fn();
  bot.onDirectMessage(dm);
  bot.onReaction(react);
  const deliver = async (request: Request) => {
    const tasks: Promise<unknown>[] = [];
    const response = await bot.webhooks.zernio(request, { waitUntil: (task) => tasks.push(task) });
    await Promise.all(tasks);
    return response.status;
  };
  return { dm, react, deliver, state, bot };
}

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe("v2 deliveries through Chat SDK", () => {
  it.each([
    "instagram", "facebook", "twitter", "telegram", "whatsapp", "bluesky", "reddit",
    "imessage", "sms", "rcs", "slack", "google", "microsoft", "imap", "line",
    "tiktok", "wechat", "googlechat", "teams",
  ])("preserves %s thread, native and internal IDs, attachments and metadata", async (platform) => {
    const { dm, deliver, bot } = botForTest();
    const process = vi.spyOn(bot, "processMessage");
    const payload = structuredClone(message);
    payload.data.object.platform = platform;
    payload.data.object.id = `${platform}:native`;
    payload.data.zernioMessageId = `internal-${platform}`;
    expect(await Promise.all([deliver(signed(payload)), deliver(signed(payload, -1))])).toEqual([200, 200]);
    expect(process).toHaveBeenCalledOnce();
    expect(dm).toHaveBeenCalledOnce();
    const [target, incoming] = dm.mock.calls[0];
    expect(target.id).toBe(thread);
    const legacy = botForTest();
    const { object, zernioMessageId, metadata } = payload.data;
    const event = {
      id: randomUUID(), event: payload.type, account: { id: accountId, platform }, metadata,
      message: {
        id: zernioMessageId, platformMessageId: object.id, conversationId, platform,
        text: object.message, direction: object.direction, sentAt: object.sentAt,
        sender: { id: object.senderId, name: object.senderName, phoneNumber: object.senderPhoneNumber },
        attachments: object.attachments, isRead: false,
      },
    };
    expect(await legacy.deliver(signedLegacy(event))).toBe(200);
    const [legacyThread, legacyMessage] = legacy.dm.mock.calls[0];
    expect(legacyThread.id).toBe(target.id);
    expect(legacyMessage.raw).toEqual(incoming.raw);
    expect(incoming).toMatchObject({
      id: payload.data.object.id, text: "Hello 👋", author: { userId: "peer", fullName: "Sam" },
      raw: { id: payload.data.zernioMessageId, platform, metadata: message.data.metadata,
        sender: { phoneNumber: "+12025550114" }, attachments: message.data.object.attachments },
    });
  });

  it.each([
    "instagram", "facebook", "youtube", "twitter", "reddit", "threads", "bluesky", "linkedin", "tiktok",
  ])("keeps legacy and v2 %s comments on the same per-post threads", async (platform) => {
    const legacy = botForTest();
    const v2 = botForTest();
    const fetch = vi.fn();
    vi.stubGlobal("fetch", fetch);

    for (const [index, postId] of [null, null, "published"].entries()) {
      const platformPostId = `post:${index}`;
      const id = `${platform}:comment:${index}`;
      const author = { id: index === 0 ? "" : "peer", username: "sam" };
      const post = { id: postId, platformPostId };
      const eventId = randomUUID();
      const object = {
        ...comment.data.object, platform, from: author, platformCommentId: id,
        id: [accountId, platformPostId, id].map(encodeURIComponent).join(":"),
      };
      const first = {
        id: eventId, event: "comment.received", account: { id: accountId, platform }, post,
        comment: { id, platform, author, postId, platformPostId, text: object.message, createdAt: object.createdTime },
      };
      const second = { ...comment, id: `evt_${eventId.replaceAll("-", "")}`, data: { post, object } };
      expect(await legacy.deliver(signedLegacy(first))).toBe(200);
      expect(await v2.deliver(signed(second))).toBe(200);
      expect(await legacy.deliver(signed(second))).toBe(200);
      for (const client of [legacy, v2]) {
        expect(client.dm).toHaveBeenCalledTimes(index + 1);
        const [target, incoming] = client.dm.mock.calls[index];
        expect(target.id).toBe(`zernio:${accountId}:comment:${postId ?? platformPostId}`);
        expect(incoming).toMatchObject({ id, text: "Nice!", author: { userName: "sam", userId: author.id } });
        expect(incoming.metadata.dateSent.toISOString()).toBe(object.createdTime);
        await expect(target.post("Reply")).rejects.toThrow(/comments API/);
      }
    }
    expect(fetch).not.toHaveBeenCalled();
  });

  it.each([
    "whatsapp", "telegram", "facebook", "instagram", "slack", "imessage", "tiktok",
  ])("dispatches %s reactions and removals on the same legacy and v2 thread", async (platform) => {
    const { deliver, react, dm } = botForTest();
    const legacy = botForTest();
    const added = structuredClone(reaction);
    added.data.object.platform = platform;
    added.data.object.messageId = `${platform}:native`;
    const removed = structuredClone(added);
    removed.id = "evt_removed";
    removed.data.object.emoji = "";
    removed.data.object.action = "removed";
    for (const payload of [added, removed]) {
      const { action, messageId, emoji, senderId } = payload.data.object;
      expect(await legacy.deliver(signedLegacy({
        id: randomUUID(), event: payload.type, account: { id: accountId, platform }, conversation: { id: conversationId },
        reaction: { action, platformMessageId: messageId, emoji, sender: { id: senderId } },
      }))).toBe(200);
      expect(await deliver(signed(payload))).toBe(200);
      expect(await deliver(signed(payload))).toBe(200);
      for (const handler of [react, legacy.react]) {
        expect(handler.mock.calls.at(-1)?.[0]).toMatchObject({
          threadId: thread, added: action === "added", rawEmoji: emoji, messageId, user: { userId: senderId },
        });
      }
    }
    expect(react).toHaveBeenCalledTimes(2);
    expect(legacy.react).toHaveBeenCalledTimes(2);
    expect(dm).not.toHaveBeenCalled();
  });

  it.each(["X-Zernio-Signature", "X-Late-Signature"])("deduplicates %s and v2 deliveries of one event", async (header) => {
    const { deliver, react } = botForTest();
    const id = randomUUID();
    const legacy = () => signedLegacy({
      event: "reaction.received", id, account: { id: accountId }, conversation: { id: conversationId },
      reaction: { action: "added", emoji: "👍", platformMessageId: "whatsapp:native", sender: { id: "peer" } },
    }, header);
    expect(await deliver(legacy())).toBe(200);
    expect(await deliver(legacy())).toBe(200);
    expect(await deliver(signed({ ...reaction, id: "evt_" + id.replaceAll("-", "") }))).toBe(200);
    expect(react).toHaveBeenCalledOnce();
  });

  it("uses a lock and cache on state adapters without setIfNotExists", async () => {
    const { state, react, deliver } = botForTest();
    Object.defineProperty(state, "setIfNotExists", { value: undefined });
    const release = vi.spyOn(state, "releaseLock");
    const id = randomUUID();
    const payload = {
      event: "reaction.received", id, account: { id: accountId }, conversation: { id: conversationId },
      reaction: { action: "added", emoji: "👍", platformMessageId: "whatsapp:native", sender: { id: "peer" } },
    };
    const legacy = () => deliver(signedLegacy(payload));
    expect(await Promise.all([legacy(), legacy()])).toEqual([200, 200]);
    expect(await deliver(signed({ ...reaction, id: "evt_" + id.replaceAll("-", "") }))).toBe(200);
    expect(react).toHaveBeenCalledOnce();
    expect(release).toHaveBeenCalled();
  });

  // Pair the fields emitted by the legacy builders with their v2 resource equivalents.
  const legacyBase = { id: randomUUID(), account: { id: accountId }, timestamp: message.createdAt };
  const author = { id: "peer" };
  function commentCase(
    name: string,
    postId: string | null | undefined,
    platformPostId: string | null | undefined,
    suffix: string,
    fields: {
      id?: string | null;
      author?: { id: string | null } | null;
      text?: string | null;
      createdAt?: string | null;
    } = {},
  ) {
    const post = { id: postId, platformPostId };
    const item = { id: "native", author, text: "Hi", createdAt: comment.createdAt, postId, platformPostId, ...fields };
    const object = {
      ...comment.data.object, id: [accountId, platformPostId, item.id].map(String).map(encodeURIComponent).join(":"),
      platformCommentId: item.id, from: item.author, message: item.text, createdTime: item.createdAt,
    };
    return {
      name, legacy: { ...legacyBase, event: comment.type, comment: item, post },
      v2: { ...comment, data: { post, object } }, expected: `zernio:${accountId}:comment:${suffix}`,
    };
  }

  function messageCase(name: string, fields: Record<string, unknown>) {
    const object = { ...message.data.object, ...fields };
    const item = {
      id: message.data.zernioMessageId, platformMessageId: object.id, conversationId, direction: "incoming",
      text: object.message, sender: { id: object.senderId, name: object.senderName },
      attachments: object.attachments, sentAt: object.sentAt,
    };
    return {
      name, legacy: { ...legacyBase, event: message.type, message: item },
      v2: { ...message, data: { ...message.data, object } }, expected: thread,
    };
  }

  function reactionCase(name: string, senderId: string, messageId: string) {
    const object = { ...reaction.data.object, senderId, messageId, senderName: null, emoji: "", action: "removed" };
    const item = { action: object.action, emoji: object.emoji, platformMessageId: messageId, sender: { id: senderId } };
    return {
      name, legacy: { ...legacyBase, event: reaction.type, reaction: item, conversation: { id: conversationId } },
      v2: { ...reaction, data: { object } }, expected: thread,
    };
  }

  it.each([
    commentCase("Facebook and polling empty post ID", "", "fb:42", "fb:42"),
    commentCase("null post ID", null, "ig:42", "ig:42"),
    commentCase("Zernio post without platform ID", "published", "", "published"),
    commentCase("empty post IDs", "", "", ""),
    commentCase("null post IDs", null, null, "null"),
    commentCase("omitted post IDs", undefined, undefined, "undefined"),
    commentCase("missing platform comment ID", "", "fb:42", "fb:42", { id: null }),
    commentCase("empty comment ID and null author ID", "", "fb:42", "fb:42", { id: "", author: { id: null } }),
    commentCase("empty author, text and timestamp", null, "ig:42", "ig:42", { author: { id: "" }, text: "", createdAt: "" }),
    commentCase("null author, text and timestamp", null, "ig:42", "ig:42", { author: null, text: null, createdAt: null }),
    messageCase("null sender ID with no text or files", { senderId: null, message: "", attachments: [] }),
    messageCase("Bluesky empty sender ID", { senderId: "", senderName: null }),
    messageCase("Teams hosted content", { senderId: "", message: null, attachments: [{ type: "image", url: null }] }),
    messageCase("empty native message ID", { id: "" }),
    messageCase("null native message ID and attachments", { id: null, attachments: null, sentAt: null }),
    messageCase("omitted attachments and timestamp", { attachments: undefined, sentAt: undefined }),
    reactionCase("Telegram anonymous reaction", "", "123"),
    reactionCase("WhatsApp removal without target or emoji", "peer", ""),
  ])("delivers $name through both signed formats", async ({ legacy, v2, expected }) => {
    for (const request of [signedLegacy(legacy), signed(v2)]) {
      const { deliver, dm, react } = botForTest();
      expect(await deliver(request)).toBe(200);
      if (v2.type === "reaction.received") {
        expect(react).toHaveBeenCalledOnce();
        expect(react.mock.calls[0][0]).toMatchObject({ threadId: expected, added: false, rawEmoji: "" });
      } else {
        expect(dm).toHaveBeenCalledOnce();
        const [target, incoming] = dm.mock.calls[0];
        expect(target.id).toBe(expected);
        expect(incoming.id).toBeTruthy();
        expect(typeof incoming.author.userId).toBe("string");
        expect(Array.isArray(incoming.attachments)).toBe(true);
        expect(typeof incoming.text).toBe("string");
        expect(Number.isFinite(incoming.metadata.dateSent.getTime())).toBe(true);
      }
    }
  });

  it("acknowledges test, unrelated and outgoing events without dispatch", async () => {
    const { deliver, dm } = botForTest();
    const outgoing = structuredClone(message);
    outgoing.data.object.direction = "outgoing";
    for (const payload of [outgoing, { ...message, type: "message.read" }, { ...message, test: true }]) {
      expect(await deliver(signed(payload))).toBe(200);
    }
    expect(dm).not.toHaveBeenCalled();
    expect(await deliver(signed({ ...message, data: {} }))).toBe(400);
  });

  it("preserves opt-out but never uses API credentials for unverified recovery", async () => {
    const { dm, deliver } = botForTest("");
    const fetch = vi.fn();
    vi.stubGlobal("fetch", fetch);
    expect(await deliver(signed({ ...message, dataTruncated: true }))).toBe(400);
    expect(fetch).not.toHaveBeenCalled();
    expect(await deliver(signed(message))).toBe(200);
    expect(dm).toHaveBeenCalledOnce();
  });

  it("does not dispatch incomplete comments or reactions", async () => {
    const { deliver, dm, react } = botForTest();
    const malformed = structuredClone(comment);
    malformed.data.object.id = "%zz:post:comment";
    expect(await deliver(signed(malformed))).toBe(400);
    for (const payload of [comment, reaction]) {
      expect(await deliver(signed({ ...payload, dataTruncated: true }))).toBe(400);
    }
    expect(dm).not.toHaveBeenCalled();
    expect(react).not.toHaveBeenCalled();
  });

  it("retrieves a truncated message by native ID, leaving failed reads retryable", async () => {
    const { deliver, dm } = botForTest();
    const object = { id: message.data.object.id, type: "message", accountId, conversationId };
    const payload = { ...message, dataTruncated: true, data: { ...message.data, object } };
    const fetch = vi.fn()
      .mockRejectedValueOnce(new Error("offline"))
      .mockResolvedValueOnce(Response.json({ data: [], pagination: { hasMore: false } }))
      .mockResolvedValueOnce(Response.json({ data: [{ id: "other" }], pagination: { hasMore: true, nextCursor: "older" } }))
      .mockResolvedValueOnce(Response.json({ data: [message.data.object] }));
    vi.stubGlobal("fetch", fetch);
    expect(await deliver(signed(payload))).toBe(503);
    expect(await deliver(signed(payload))).toBe(503);
    expect(dm).not.toHaveBeenCalled();
    expect(await deliver(signed(payload))).toBe(200);
    expect(await deliver(signed(payload))).toBe(200);
    expect(fetch).toHaveBeenCalledTimes(4);
    expect(fetch.mock.calls[3][0]).toContain("cursor=older");
    expect(dm.mock.calls[0][1].raw).toMatchObject({ id: message.data.zernioMessageId, metadata: message.data.metadata });
  });
});

describe("Standard Webhooks verification", () => {
  it.each([-301, -300, 300, 301])("checks timestamp offset %i in seconds", async (offset) => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const request = signed(message, offset);
    expect(verifyStandardWebhookSignature(await request.text(), request.headers, secret)).toBe(Math.abs(offset) <= 300);
  });

  it.each(["", "whsec_"])("accepts rotation with a UTF-8 custom key prefixed by '%s'", async (prefix) => {
    const custom = prefix + randomUUID() + "é";
    const { deliver, dm } = botForTest(custom);
    const request = signed(message);
    const timestamp = request.headers.get("webhook-timestamp");
    const digest = createHmac("sha256", custom).update(`${message.id}.${timestamp}.${await request.clone().text()}`).digest("base64");
    request.headers.set("webhook-signature", `v2,unknown v1,bad v1,${digest}`);
    expect(await deliver(request)).toBe(200);
    expect(dm).toHaveBeenCalledOnce();
  });

  it("rejects malformed, stale, tampered and incomplete signatures before dispatch or deduplication", async () => {
    const { deliver, dm, state } = botForTest();
    const claim = vi.spyOn(state, "setIfNotExists");
    const body = await signed(message).text();
    const legacy = createHmac("sha256", secret).update(body).digest("hex");
    for (const header of ["webhook-id", "webhook-signature", "webhook-timestamp"]) {
      const request = signed(message);
      request.headers.delete(header);
      request.headers.set("X-Zernio-Signature", legacy);
      expect(await deliver(request)).toBe(401);
    }
    for (const [header, value] of [
      ["webhook-id", "different"], ["webhook-signature", "v1,invalid"], ["webhook-timestamp", "NaN"],
    ]) {
      const request = signed(message);
      request.headers.set(header, value);
      expect(await deliver(request)).toBe(401);
    }
    const tampered = new Request(url, { method: "POST", body: body + " ", headers: signed(message).headers });
    expect(await deliver(tampered)).toBe(401);
    expect(await deliver(signed(message, -301))).toBe(401);
    expect(await deliver(signed(message, 301))).toBe(401);
    expect(await deliver(new Request(url, { method: "POST", body, headers: { "X-Late-Signature": legacy } }))).toBe(400);
    expect(dm).not.toHaveBeenCalled();
    expect(claim).not.toHaveBeenCalled();
    expect(await deliver(signed(message))).toBe(200);
  });
});
