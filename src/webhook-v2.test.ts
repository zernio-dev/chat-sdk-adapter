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
    expect(incoming).toMatchObject({
      id: payload.data.object.id, text: "Hello 👋", author: { userId: "peer", fullName: "Sam" },
      raw: { id: payload.data.zernioMessageId, platform, metadata: message.data.metadata,
        sender: { phoneNumber: "+12025550114" }, attachments: message.data.object.attachments },
    });
  });

  it.each([null, "post"])("routes comments with Zernio post ID %s", async (postId) => {
    const { dm, deliver } = botForTest();
    const payload = { ...comment, data: { ...comment.data, post: { ...comment.data.post, id: postId } } };
    expect(await deliver(signed(payload))).toBe(200);
    expect(await deliver(signed(payload))).toBe(200);
    expect(dm).toHaveBeenCalledOnce();
    const [target, incoming] = dm.mock.calls[0];
    expect(target.id).toBe(`zernio:${accountId}:comment:${postId ?? "post:42"}`);
    expect(incoming).toMatchObject({ id: "instagram:comment", text: "Nice!", author: { userName: "sam" } });
    expect(incoming.metadata.dateSent.toISOString()).toBe(comment.data.object.createdTime);
  });

  it("reaches onReaction once per event, including removal on the same resource", async () => {
    const { deliver, react, dm } = botForTest();
    const removed = structuredClone(reaction);
    removed.id = "evt_removed";
    removed.data.object.emoji = "";
    removed.data.object.action = "removed";
    for (const payload of [reaction, reaction, removed, removed]) expect(await deliver(signed(payload))).toBe(200);
    expect(react).toHaveBeenCalledTimes(2);
    expect(react.mock.calls[0][0]).toMatchObject({
      threadId: thread, added: true, rawEmoji: "👍", messageId: "whatsapp:native", user: { userId: "peer" },
    });
    expect(react.mock.calls[1][0]).toMatchObject({ added: false, rawEmoji: "" });
    expect(dm).not.toHaveBeenCalled();
  });

  it.each(["X-Zernio-Signature", "X-Late-Signature"])("deduplicates %s and v2 deliveries of one event", async (header) => {
    const { deliver, react } = botForTest();
    const id = randomUUID();
    const body = JSON.stringify({
      event: "reaction.received", id, account: { id: accountId }, conversation: { id: conversationId },
      reaction: { action: "added", emoji: "👍", platformMessageId: "whatsapp:native", sender: { id: "peer" } },
    });
    const signature = createHmac("sha256", secret).update(body).digest("hex");
    const legacy = () => new Request(url, { method: "POST", body, headers: { [header]: signature } });
    expect(await deliver(legacy())).toBe(200);
    expect(await deliver(legacy())).toBe(200);
    expect(await deliver(signed({ ...reaction, id: "evt_" + id.replaceAll("-", "") }))).toBe(200);
    expect(react).toHaveBeenCalledOnce();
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
