import { describe, it, expect, vi, beforeEach, afterEach, type Mock } from "vitest";
import { createHmac } from "node:crypto";
import { Message, defaultEmojiResolver } from "chat";
import { ValidationError, AdapterError } from "@chat-adapter/shared";
import { ZernioAdapter } from "./adapter.js";
import type { ZernioRawMessage, ZernioWebhookPayload } from "./types.js";

// ─── Test Fixtures ──────────────────────────────────────────────────────────

const TEST_CONFIG = {
  apiKey: "test-api-key",
  webhookSecret: "test-secret",
  baseUrl: "https://api.zernio.com/v2",
  botName: "Test Bot",
};

const CONV = "6b16a074bfe62509a657da9f";
const THREAD = `zernio:acc-1:${CONV}`;

function sentBodyOf(call: unknown[]): Record<string, unknown> {
  return JSON.parse(String((call[1] as RequestInit).body));
}

/** Creates a minimal valid ZernioRawMessage. */
function makeRawMessage(overrides?: Partial<ZernioRawMessage>): ZernioRawMessage {
  return {
    id: "msg-123",
    conversationId: "conv-456",
    platform: "instagram",
    platformMessageId: "ig-msg-789",
    direction: "incoming",
    text: "Hello from Instagram",
    attachments: [],
    sender: {
      id: "user-001",
      name: "Jane Doe",
      username: "janedoe",
      picture: "https://example.com/pic.jpg",
    },
    sentAt: "2026-03-29T10:00:00.000Z",
    isRead: false,
    ...overrides,
  };
}

/**
 * Creates a message in the shape the REST GET /messages endpoint actually
 * returns (flat senderId/senderName/message/createdAt), which is DIFFERENT from
 * the nested webhook payload shape that `makeRawMessage` produces. See
 * libs/inbox/message-fetching.ts in the Zernio API repo. Regression fixture for
 * GitHub issue #3 (fetchMessages threw on this shape).
 */
function makeRestMessage(overrides?: Record<string, unknown>): Record<string, unknown> {
  return {
    id: "wamid.ABC",
    conversationId: "conv-456",
    accountId: "acc-1",
    platform: "whatsapp",
    message: "hi there",
    senderId: "13866666863",
    senderName: "13866666863",
    senderPhoneNumber: "+13866666863",
    direction: "incoming",
    createdAt: "2026-03-29T10:00:00.000Z",
    attachments: [],
    sentAt: "2026-03-29T10:00:00.000Z",
    ...overrides,
  };
}

/** Builds an async iterable of string chunks for stream() tests. */
async function* asyncChunks(...chunks: string[]): AsyncIterable<string> {
  for (const c of chunks) yield c;
}

/** Creates a minimal valid webhook payload. */
function makeWebhookPayload(overrides?: Partial<ZernioWebhookPayload>): ZernioWebhookPayload {
  return {
    id: "evt-001",
    event: "message.received",
    timestamp: "2026-03-29T10:00:00.000Z",
    message: makeRawMessage(),
    conversation: {
      id: "conv-456",
      platformConversationId: "ig-conv-456",
      participantName: "Jane Doe",
      participantUsername: "janedoe",
      status: "active",
    },
    account: {
      id: "acc-789",
      platform: "instagram",
      username: "mybrand",
      displayName: "My Brand",
    },
    ...overrides,
  };
}

/** Sign a payload with the test secret. */
function signPayload(body: string): string {
  return createHmac("sha256", TEST_CONFIG.webhookSecret).update(body).digest("hex");
}

// ─── Thread ID Tests ────────────────────────────────────────────────────────

describe("Thread ID encode/decode", () => {
  const adapter = new ZernioAdapter(TEST_CONFIG);

  it("encodes a thread ID correctly", () => {
    const threadId = adapter.encodeThreadId({
      accountId: "acc-123",
      conversationId: "conv-456",
    });
    expect(threadId).toBe("zernio:acc-123:conv-456");
  });

  it("decodes a thread ID correctly", () => {
    const decoded = adapter.decodeThreadId("zernio:acc-123:conv-456");
    expect(decoded).toEqual({
      accountId: "acc-123",
      conversationId: "conv-456",
    });
  });

  it("roundtrips encode/decode", () => {
    const original = { accountId: "acc-abc", conversationId: "conv-xyz" };
    const encoded = adapter.encodeThreadId(original);
    const decoded = adapter.decodeThreadId(encoded);
    expect(decoded).toEqual(original);
  });

  it("handles conversationId with colons", () => {
    const original = { accountId: "acc-1", conversationId: "some:complex:id" };
    const encoded = adapter.encodeThreadId(original);
    expect(encoded).toBe("zernio:acc-1:some:complex:id");
    const decoded = adapter.decodeThreadId(encoded);
    expect(decoded).toEqual(original);
  });

  it("throws ValidationError for invalid thread ID format", () => {
    expect(() => adapter.decodeThreadId("bad-format")).toThrow(ValidationError);
    expect(() => adapter.decodeThreadId("slack:abc:def")).toThrow(ValidationError);
    expect(() => adapter.decodeThreadId("zernio:only-one")).toThrow(ValidationError);
  });

  it("extracts channelId (accountId) from thread ID", () => {
    const channelId = adapter.channelIdFromThreadId("zernio:acc-123:conv-456");
    expect(channelId).toBe("acc-123");
  });
});

// ─── openDM / openConversation ──────────────────────────────────────────────

describe("openDM", () => {
  const adapter = new ZernioAdapter(TEST_CONFIG);

  it("resolves an account-namespaced recipient to a thread id (no network)", async () => {
    const fetchSpy = vi.spyOn(globalThis, "fetch");
    const threadId = await adapter.openDM("acc-123:16505551234");
    expect(threadId).toBe("zernio:acc-123:16505551234");
    expect(fetchSpy).not.toHaveBeenCalled();
    fetchSpy.mockRestore();
  });

  it("throws when the recipient is not account-namespaced", async () => {
    await expect(adapter.openDM("16505551234")).rejects.toThrow(ValidationError);
    await expect(adapter.openDM("acc-123:")).rejects.toThrow(ValidationError);
  });
});

describe("openConversation", () => {
  const adapter = new ZernioAdapter(TEST_CONFIG);
  afterEach(() => vi.restoreAllMocks());

  it("cold-starts a WhatsApp conversation with a template and returns the thread id", async () => {
    vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(
      new Response(
        JSON.stringify({ conversationId: CONV, messageId: "wamid.1" }),
        { status: 200 },
      ),
    );
    const threadId = await adapter.openConversation({
      accountId: "acc-9",
      to: "16505551234",
      template: { name: "welcome", language: "en_US", params: ["Ana"] },
    });
    expect(threadId).toBe(`zernio:acc-9:${CONV}`);
    expect(String(vi.mocked(fetch).mock.calls[0][0])).toBe("https://api.zernio.com/v2/messages");
    expect(sentBodyOf(vi.mocked(fetch).mock.calls[0])).toEqual({
      accountId: "acc-9",
      to: "16505551234",
      template: {
        elements: [{
          name: "welcome",
          language: "en_US",
          components: [{ type: "body", parameters: [{ type: "text", text: "Ana" }] }],
        }],
      },
    });
  });
});

// ─── parseMessage Tests ─────────────────────────────────────────────────────

describe("parseMessage", () => {
  const adapter = new ZernioAdapter(TEST_CONFIG);

  it("maps raw message to chat-sdk Message", () => {
    const raw = makeRawMessage();
    const msg = adapter.parseMessage(raw);

    expect(msg).toBeInstanceOf(Message);
    // The platform-native id, NOT the Zernio internal id: every outbound
    // message op (reactions, edit, delete) passes this id to the Zernio API,
    // which forwards it verbatim to the platform. Using the internal id made
    // every reaction on a webhook-received message fail (issue #9). It also
    // matches the ids returned by REST fetches and postMessage.
    expect(msg.id).toBe("ig-msg-789");
    expect(msg.text).toBe("Hello from Instagram");
    expect(msg.raw).toBe(raw);
  });

  it("falls back to the Zernio id when platformMessageId is missing", () => {
    const raw = makeRawMessage({ platformMessageId: "" });
    const msg = adapter.parseMessage(raw);
    expect(msg.id).toBe("msg-123");
  });

  it("maps author fields correctly", () => {
    const raw = makeRawMessage();
    const msg = adapter.parseMessage(raw);

    expect(msg.author.userId).toBe("user-001");
    expect(msg.author.userName).toBe("janedoe");
    expect(msg.author.fullName).toBe("Jane Doe");
    expect(msg.author.isBot).toBe(false);
    expect(msg.author.isMe).toBe(false);
  });

  it("maps metadata correctly", () => {
    const raw = makeRawMessage();
    const msg = adapter.parseMessage(raw);

    expect(msg.metadata.dateSent).toEqual(new Date("2026-03-29T10:00:00.000Z"));
    expect(msg.metadata.edited).toBe(false);
  });

  it("handles null text", () => {
    const raw = makeRawMessage({ text: null });
    const msg = adapter.parseMessage(raw);
    expect(msg.text).toBe("");
  });

  it("falls back username to sender ID when username is missing", () => {
    const raw = makeRawMessage({
      sender: { id: "user-999" },
    });
    const msg = adapter.parseMessage(raw);
    expect(msg.author.userName).toBe("user-999");
    expect(msg.author.fullName).toBe("");
  });

  it("maps attachments", () => {
    const raw = makeRawMessage({
      attachments: [
        { type: "image", url: "https://example.com/photo.jpg" },
        { type: "video", url: "https://example.com/video.mp4" },
      ],
    });
    const msg = adapter.parseMessage(raw);
    expect(msg.attachments).toHaveLength(2);
    expect(msg.attachments[0]).toEqual({ type: "image", url: "https://example.com/photo.jpg" });
    expect(msg.attachments[1]).toEqual({ type: "video", url: "https://example.com/video.mp4" });
  });
});

// ─── handleWebhook Tests ────────────────────────────────────────────────────

describe("handleWebhook", () => {
  let adapter: ZernioAdapter;
  let mockChat: any;

  beforeEach(() => {
    adapter = new ZernioAdapter(TEST_CONFIG);
    mockChat = {
      getState: () => ({ setIfNotExists: async () => true }),
      getLogger: () => ({
        info: vi.fn(),
        warn: vi.fn(),
        error: vi.fn(),
        debug: vi.fn(),
      }),
      processMessage: vi.fn(),
      processReaction: vi.fn(),
    };
    adapter.initialize(mockChat);
  });

  it("returns 401 for invalid signature", async () => {
    const payload = makeWebhookPayload();
    const body = JSON.stringify(payload);

    const request = new Request("https://example.com/webhook", {
      method: "POST",
      headers: {
        "X-Zernio-Signature": "invalid-hex-signature",
        "X-Zernio-Event": "message.received",
        "Content-Type": "application/json",
      },
      body,
    });

    const response = await adapter.handleWebhook(request);
    expect(response.status).toBe(401);
  });

  it("returns 400 for invalid JSON", async () => {
    const body = "not valid json{{{";
    const signature = signPayload(body);

    const request = new Request("https://example.com/webhook", {
      method: "POST",
      headers: {
        "X-Zernio-Signature": signature,
        "X-Zernio-Event": "message.received",
        "Content-Type": "application/json",
      },
      body,
    });

    const response = await adapter.handleWebhook(request);
    expect(response.status).toBe(400);
  });

  it("returns 200 and calls processMessage for valid incoming message", async () => {
    const payload = makeWebhookPayload();
    const body = JSON.stringify(payload);
    const signature = signPayload(body);

    const request = new Request("https://example.com/webhook", {
      method: "POST",
      headers: {
        "X-Zernio-Signature": signature,
        "X-Zernio-Event": "message.received",
        "Content-Type": "application/json",
      },
      body,
    });

    const response = await adapter.handleWebhook(request);
    expect(response.status).toBe(200);
    expect(mockChat.processMessage).toHaveBeenCalledOnce();

    // Verify processMessage was called with correct adapter, threadId, factory, options
    const [adapterArg, threadIdArg, factoryArg] = mockChat.processMessage.mock.calls[0];
    expect(adapterArg).toBe(adapter);
    expect(threadIdArg).toBe("zernio:acc-789:conv-456");
    expect(typeof factoryArg).toBe("function");
  });

  it("surfaces WhatsApp interactive-reply metadata on message.raw.metadata", async () => {
    const payload = makeWebhookPayload({
      metadata: { interactiveType: "list_reply", interactiveId: "row-pro" },
    } as any);
    const body = JSON.stringify(payload);
    const request = new Request("https://example.com/webhook", {
      method: "POST",
      headers: {
        "X-Zernio-Signature": signPayload(body),
        "X-Zernio-Event": "message.received",
        "Content-Type": "application/json",
      },
      body,
    });

    await adapter.handleWebhook(request);
    const [, , factoryArg] = mockChat.processMessage.mock.calls[0];
    const message = await factoryArg();
    expect(message.raw.metadata).toEqual({ interactiveType: "list_reply", interactiveId: "row-pro" });
  });

  it("skips call.* and message-status events (not Chat SDK concepts)", async () => {
    for (const event of ["call.received", "call.ended", "message.delivered", "message.read"]) {
      const body = JSON.stringify({ id: "e", event, timestamp: "t" });
      const request = new Request("https://example.com/webhook", {
        method: "POST",
        headers: {
          "X-Zernio-Signature": signPayload(body),
          "X-Zernio-Event": event,
          "Content-Type": "application/json",
        },
        body,
      });
      const response = await adapter.handleWebhook(request);
      expect(response.status).toBe(200);
    }
    expect(mockChat.processMessage).not.toHaveBeenCalled();
    expect(mockChat.processReaction).not.toHaveBeenCalled();
  });

  it("skips outgoing messages (prevents echo loop)", async () => {
    const payload = makeWebhookPayload({
      message: makeRawMessage({ direction: "outgoing" }),
    });
    const body = JSON.stringify(payload);
    const signature = signPayload(body);

    const request = new Request("https://example.com/webhook", {
      method: "POST",
      headers: {
        "X-Zernio-Signature": signature,
        "X-Zernio-Event": "message.received",
        "Content-Type": "application/json",
      },
      body,
    });

    const response = await adapter.handleWebhook(request);
    expect(response.status).toBe(200);
    expect(mockChat.processMessage).not.toHaveBeenCalled();
  });

  it("skips unhandled event types", async () => {
    const payload = {
      ...makeWebhookPayload(),
      event: "post.published",
    };
    const body = JSON.stringify(payload);
    const signature = signPayload(body);

    const request = new Request("https://example.com/webhook", {
      method: "POST",
      headers: {
        "X-Zernio-Signature": signature,
        "X-Zernio-Event": "post.published",
        "Content-Type": "application/json",
      },
      body,
    });

    const response = await adapter.handleWebhook(request);
    expect(response.status).toBe(200);
    expect(mockChat.processMessage).not.toHaveBeenCalled();
  });

  it("processes comment.received events", async () => {
    const payload = {
      id: "evt-002",
      event: "comment.received",
      timestamp: "2026-03-29T10:00:00.000Z",
      comment: {
        id: "cmt-001",
        postId: "post-123",
        platformPostId: "ig-post-123",
        platform: "instagram",
        text: "Great post!",
        author: { id: "user-002", username: "commenter", name: "Commenter" },
        createdAt: "2026-03-29T10:00:00.000Z",
        isReply: false,
        parentCommentId: null,
      },
      post: { id: "post-123", platformPostId: "ig-post-123" },
      account: { id: "acc-789", platform: "instagram", username: "mybrand" },
    };
    const body = JSON.stringify(payload);
    const signature = signPayload(body);

    const request = new Request("https://example.com/webhook", {
      method: "POST",
      headers: {
        "X-Zernio-Signature": signature,
        "X-Zernio-Event": "comment.received",
        "Content-Type": "application/json",
      },
      body,
    });

    const response = await adapter.handleWebhook(request);
    expect(response.status).toBe(200);
    expect(mockChat.processMessage).toHaveBeenCalledOnce();

    const [, threadIdArg] = mockChat.processMessage.mock.calls[0];
    expect(threadIdArg).toBe("zernio:acc-789:comment:post-123");
  });

  it("routes reaction.received to processReaction (not processMessage)", async () => {
    const payload = {
      id: "evt-003",
      event: "reaction.received",
      timestamp: "2026-03-29T10:00:00.000Z",
      reaction: {
        emoji: "👍",
        action: "added",
        messageId: "msg-zernio-1",
        platformMessageId: "wamid.REACTED",
        sender: { id: "13866666863", name: "Yair", phoneNumber: "+13866666863" },
        reactedAt: "2026-03-29T10:00:00.000Z",
      },
      conversation: { id: "conv-456", platformConversationId: "wa-conv", status: "active" },
      account: { id: "acc-789", platform: "whatsapp", username: "mybrand" },
    };
    const body = JSON.stringify(payload);
    const signature = signPayload(body);

    const request = new Request("https://example.com/webhook", {
      method: "POST",
      headers: {
        "X-Zernio-Signature": signature,
        "X-Zernio-Event": "reaction.received",
        "Content-Type": "application/json",
      },
      body,
    });

    const response = await adapter.handleWebhook(request);
    expect(response.status).toBe(200);
    expect(mockChat.processReaction).toHaveBeenCalledOnce();
    expect(mockChat.processMessage).not.toHaveBeenCalled();

    const [event] = mockChat.processReaction.mock.calls[0];
    expect(event.threadId).toBe("zernio:acc-789:conv-456");
    expect(event.added).toBe(true);
    expect(event.rawEmoji).toBe("👍");
    // Platform-native id, consistent with Message.id everywhere else in the
    // adapter, so handlers can react/edit/delete using event.messageId.
    expect(event.messageId).toBe("wamid.REACTED");
    expect(event.user.userId).toBe("13866666863");
    // Normalized to a known name via the unicode resolver.
    expect(event.emoji.name).toBe("thumbs_up");
  });

  it("falls back to platformMessageId when reaction has no resolved messageId", async () => {
    const payload = {
      id: "evt-004",
      event: "reaction.received",
      timestamp: "2026-03-29T10:00:00.000Z",
      reaction: {
        emoji: "",
        action: "removed",
        platformMessageId: "wamid.REACTED",
        sender: { id: "13866666863" },
        reactedAt: "2026-03-29T10:00:00.000Z",
      },
      conversation: { id: "conv-456", platformConversationId: "wa-conv", status: "active" },
      account: { id: "acc-789", platform: "whatsapp", username: "mybrand" },
    };
    const body = JSON.stringify(payload);
    const signature = signPayload(body);

    const request = new Request("https://example.com/webhook", {
      method: "POST",
      headers: {
        "X-Zernio-Signature": signature,
        "X-Zernio-Event": "reaction.received",
        "Content-Type": "application/json",
      },
      body,
    });

    await adapter.handleWebhook(request);
    const [event] = mockChat.processReaction.mock.calls[0];
    expect(event.added).toBe(false);
    expect(event.messageId).toBe("wamid.REACTED");
  });

  it("skips signature verification when no webhookSecret is configured", async () => {
    const adapterNoSecret = new ZernioAdapter({
      ...TEST_CONFIG,
      webhookSecret: undefined,
    });
    adapterNoSecret.initialize(mockChat);

    const payload = makeWebhookPayload();
    const body = JSON.stringify(payload);

    // No signature header at all
    const request = new Request("https://example.com/webhook", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body,
    });

    const response = await adapterNoSecret.handleWebhook(request);
    expect(response.status).toBe(200);
    expect(mockChat.processMessage).toHaveBeenCalledOnce();
  });
});

// ─── API-Backed Method Tests ────────────────────────────────────────────────

describe("API-backed methods", () => {
  let adapter: ZernioAdapter;
  let mockLogger: { info: Mock; warn: Mock; error: Mock; debug: Mock };

  beforeEach(() => {
    adapter = new ZernioAdapter(TEST_CONFIG);
    mockLogger = { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() };
    adapter.initialize({
      getLogger: () => mockLogger,
      processMessage: vi.fn(),
    } as any);
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("deleteMessage calls the API DELETE endpoint", async () => {
    vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(
      new Response(JSON.stringify({ success: true }), { status: 200 }),
    );
    await adapter.deleteMessage(THREAD, "msg-3");
    expect(fetch).toHaveBeenCalledWith(
      `https://api.zernio.com/v2/conversations/${CONV}/messages/msg-3`,
      expect.objectContaining({ method: "DELETE" }),
    );
  });

  it("addReaction calls the API POST endpoint with emoji", async () => {
    vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(
      new Response(JSON.stringify({ success: true }), { status: 200 }),
    );
    await adapter.addReaction(THREAD, "msg-3", "👍");
    expect(sentBodyOf(vi.mocked(fetch).mock.calls[0])).toEqual({ emoji: "👍" });
  });

  it("addReaction converts an EmojiValue to the unicode emoji, not its name (issue #9)", async () => {
    // Regression: chat-sdk hands the adapter EmojiValue objects; sending
    // emoji.name ("thumbs_up") made every platform reject the reaction.
    vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(
      new Response(JSON.stringify({ success: true }), { status: 200 }),
    );
    const emojiValue = defaultEmojiResolver.fromGChat("👍");
    expect(emojiValue.name).toBe("thumbs_up");
    await adapter.addReaction(THREAD, "msg-3", emojiValue);
    const body = JSON.parse((fetch as any).mock.calls[0][1].body);
    expect(body.emoji).toBe("👍");
  });

  it("removeReaction calls the API DELETE endpoint", async () => {
    vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(
      new Response(JSON.stringify({ success: true }), { status: 200 }),
    );
    await adapter.removeReaction(THREAD, "msg-3", "👍");
    expect(fetch).toHaveBeenCalledWith(
      `https://api.zernio.com/v2/conversations/${CONV}/messages/msg-3/reactions`,
      expect.objectContaining({ method: "DELETE" }),
    );
  });

  it("startTyping calls the API and does not throw", async () => {
    vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(
      new Response(JSON.stringify({ conversationId: CONV, sent: true }), { status: 200 }),
    );
    await expect(adapter.startTyping(THREAD)).resolves.toBeUndefined();
    expect(mockLogger.debug).not.toHaveBeenCalled();
  });

  it("startTyping logs at debug level when the server reports the indicator was not sent", async () => {
    vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(
      new Response(JSON.stringify({ conversationId: CONV, sent: false }), { status: 200 }),
    );
    await expect(adapter.startTyping(THREAD)).resolves.toBeUndefined();
    expect(mockLogger.debug).toHaveBeenCalledWith(
      expect.stringContaining(`Typing indicator not sent for conversation ${CONV}`),
    );
  });

  it("startTyping does not throw on errors and logs them at debug level", async () => {
    vi.spyOn(globalThis, "fetch").mockRejectedValueOnce(new Error("network down"));
    await expect(adapter.startTyping(THREAD)).resolves.toBeUndefined();
    expect(mockLogger.debug).toHaveBeenCalledWith(
      expect.stringContaining(`Failed to send typing indicator for conversation ${CONV}`),
    );
  });

  it("postMessage sends text via API", async () => {
    vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(
      new Response(JSON.stringify({ conversationId: CONV, messageId: "m1" }), { status: 200 }),
    );
    const result = await adapter.postMessage(THREAD, "Hello!");
    expect(result.id).toBe("m1");
    expect(result.threadId).toBe(THREAD);
    expect(sentBodyOf(vi.mocked(fetch).mock.calls[0])).toEqual({ conversationId: CONV, message: "Hello!" });
  });

  describe("openDM thread sends", () => {
    function jsonResponse(body: unknown): Response {
      return new Response(JSON.stringify(body), { status: 200 });
    }

    function mockAccountThenSend(platform: string) {
      return vi.spyOn(globalThis, "fetch")
        .mockResolvedValueOnce(jsonResponse({ id: "acc-1", platform }))
        .mockResolvedValueOnce(jsonResponse({ conversationId: CONV, messageId: "m1" }));
    }

    const buttonCard = {
      type: "card",
      title: "Choose",
      children: [{ type: "actions", children: [{ type: "button", id: "yes", label: "Yes", value: "yes" }] }],
    };

    it("starts a WhatsApp conversation with accountId and to, after reading the account platform", async () => {
      const spy = mockAccountThenSend("whatsapp");
      const threadId = await adapter.openDM("acc-1:+16505551234");
      const result = await adapter.postMessage(threadId, "Hi");
      expect(String(spy.mock.calls[0][0])).toBe("https://api.zernio.com/v2/accounts/acc-1");
      expect(result.raw.conversationId).toBe(CONV);
      expect(sentBodyOf(spy.mock.calls[1])).toEqual({ accountId: "acc-1", to: "+16505551234", message: "Hi" });
    });

    it("reads the account platform once per account", async () => {
      const spy = mockAccountThenSend("whatsapp")
        .mockResolvedValueOnce(jsonResponse({ conversationId: CONV, messageId: "m2" }));
      const threadId = await adapter.openDM("acc-1:+16505551234");
      await adapter.postMessage(threadId, "Hi");
      await adapter.postMessage(threadId, "Again");
      expect(spy).toHaveBeenCalledTimes(3);
    });

    it("keeps card buttons on WhatsApp", async () => {
      const spy = mockAccountThenSend("whatsapp");
      await adapter.postMessage("zernio:acc-1:+16505551234", { card: buttonCard } as never);
      expect(sentBodyOf(spy.mock.calls[1]).buttons).toBeDefined();
    });

    it("starts a Bluesky conversation with toUsername", async () => {
      const spy = mockAccountThenSend("bluesky");
      await adapter.postMessage("zernio:acc-1:ana.bsky.social", "Hi");
      expect(sentBodyOf(spy.mock.calls[1])).toEqual({ accountId: "acc-1", toUsername: "ana.bsky.social", message: "Hi" });
    });

    it("sends an X user id in to and an X username in toUsername", async () => {
      const spy = mockAccountThenSend("twitter")
        .mockResolvedValueOnce(jsonResponse({ conversationId: CONV, messageId: "m2" }));
      await adapter.postMessage("zernio:acc-1:1234567890", "Hi");
      await adapter.postMessage("zernio:acc-1:@ana", "Hi");
      expect(sentBodyOf(spy.mock.calls[1])).toMatchObject({ to: "1234567890" });
      expect(sentBodyOf(spy.mock.calls[2])).toMatchObject({ toUsername: "@ana" });
    });

    function uploadResponses(name: string): Response[] {
      return [
        jsonResponse({ id: `up-${name}`, uploadUrl: `https://uploads.example/${name}?sig=1`, url: `https://cdn.example/${name}`, expiresIn: 3600 }),
        new Response(null, { status: 200 }),
        jsonResponse({ id: `up-${name}`, url: `https://cdn.example/${name}`, status: "completed" }),
      ];
    }

    it("sends SMS files as mediaUrls from the v2 upload, without attachmentUrl", async () => {
      const spy = vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(jsonResponse({ id: "acc-1", platform: "sms" }));
      for (const response of [...uploadResponses("a.png"), ...uploadResponses("b.png")]) spy.mockResolvedValueOnce(response);
      spy.mockResolvedValueOnce(jsonResponse({ conversationId: CONV, messageId: "m1" }));
      const files = [
        { data: Buffer.from("a"), mimeType: "image/png", filename: "a.png" },
        { data: Buffer.from("b"), mimeType: "image/png", filename: "b.png" },
      ];
      const result = await adapter.postMessage("zernio:acc-1:+16505551234", { markdown: "Look", files } as never);
      expect(spy).toHaveBeenCalledTimes(8);
      expect(String(spy.mock.calls[1][0])).toBe("https://api.zernio.com/v2/media/uploads");
      expect(sentBodyOf(spy.mock.calls[1])).toMatchObject({ filename: "a.png", contentType: "image/png" });
      const body = sentBodyOf(spy.mock.calls[7]);
      expect(body).toMatchObject({
        accountId: "acc-1",
        to: "+16505551234",
        mediaUrls: ["https://cdn.example/a.png", "https://cdn.example/b.png"],
      });
      expect(String(body.message)).toContain("Look");
      expect(body.attachmentUrl).toBeUndefined();
      expect(result.raw.conversationId).toBe(CONV);
    });

    it("refuses card buttons on SMS before sending, naming the field", async () => {
      const spy = mockAccountThenSend("sms");
      await expect(
        adapter.postMessage("zernio:acc-1:+16505551234", { card: buttonCard } as never),
      ).rejects.toThrow(/buttons cannot be sent on a sms openDM thread/);
      expect(spy).toHaveBeenCalledTimes(1);
    });

    it("refuses a file on an X openDM thread before uploading, naming attachmentUrl", async () => {
      const spy = mockAccountThenSend("twitter");
      const files = [{ data: Buffer.from("a"), mimeType: "image/png", filename: "a.png" }];
      const error = await adapter.postMessage("zernio:acc-1:1234567890", { markdown: "Look", files } as never)
        .catch((err: unknown) => err);
      expect(error).toBeInstanceOf(ValidationError);
      expect((error as Error).message).toContain("attachmentUrl cannot be sent on a twitter openDM thread");
      expect(spy).toHaveBeenCalledTimes(1);
    });

    it("refuses a platform where v2 cannot start a conversation", async () => {
      const spy = mockAccountThenSend("instagram");
      await expect(adapter.postMessage("zernio:acc-1:178414", "Hi")).rejects.toThrow(ValidationError);
      expect(spy).toHaveBeenCalledTimes(1);
    });
  });

  it("editMessage sends text field (not message) to API", async () => {
    vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(
      new Response(JSON.stringify({ id: "42", conversationId: CONV }), { status: 200 }),
    );
    await adapter.editMessage(THREAD, "42", "Updated text");
    expect(sentBodyOf(vi.mocked(fetch).mock.calls[0])).toEqual({ text: "Updated text" });
  });

  it("fetchMessages parses the real REST flat shape (issue #3)", async () => {
    // Regression: parseMessage used to read raw.sender.id, but the REST endpoint
    // returns a flat senderId. This must not throw.
    vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(
      new Response(JSON.stringify({
        data: [makeRestMessage({ message: "hi there" })],
        pagination: { hasMore: false, nextCursor: null },
        sortApplied: "sent-desc",
      }), { status: 200 }),
    );
    const result = await adapter.fetchMessages(THREAD, { limit: 10 });
    expect(result.messages).toHaveLength(1);
    expect(result.messages[0].text).toBe("hi there");
    expect(result.messages[0].author.userId).toBe("13866666863");
    expect(result.messages[0].author.fullName).toBe("13866666863");
  });

  it("fetchMessages still tolerates the nested webhook shape", async () => {
    vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(
      new Response(JSON.stringify({
        data: [makeRawMessage()],
        pagination: { hasMore: false, nextCursor: null },
      }), { status: 200 }),
    );
    const result = await adapter.fetchMessages(THREAD);
    expect(result.messages).toHaveLength(1);
    expect(result.messages[0].text).toBe("Hello from Instagram");
    expect(result.messages[0].author.userId).toBe("user-001");
  });

  it("fetchMessages forwards limit/cursor and maps default direction to sent-desc", async () => {
    const spy = vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(
      new Response(JSON.stringify({
        data: [],
        pagination: { hasMore: false, nextCursor: null },
      }), { status: 200 }),
    );
    await adapter.fetchMessages(THREAD, { limit: 10, cursor: "db:abc_1" });
    const url = String(spy.mock.calls[0][0]);
    expect(url).toContain("limit=10");
    expect(url).toContain("sort=sent-desc");
    expect(url).not.toContain("accountId");
    expect(url).toContain("cursor=db%3Aabc_1");
  });

  it("fetchMessages caps limit at the v2 maximum of 100", async () => {
    const spy = vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(
      new Response(JSON.stringify({ data: [], pagination: { hasMore: false, nextCursor: null } }), { status: 200 }),
    );
    await adapter.fetchMessages(THREAD, { limit: 500 });
    expect(String(spy.mock.calls[0][0])).toContain("limit=100");
  });

  it("fetchMessages sends a limit below 1 as 1", async () => {
    const spy = vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(
      new Response(JSON.stringify({ data: [], pagination: { hasMore: false, nextCursor: null } }), { status: 200 }),
    );
    await adapter.fetchMessages(THREAD, { limit: 0 });
    expect(String(spy.mock.calls[0][0])).toContain("limit=1");
  });

  it("fetchMessages direction:forward maps to sort=sent-asc", async () => {
    const spy = vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(
      new Response(JSON.stringify({ data: [], pagination: { hasMore: false, nextCursor: null } }), { status: 200 }),
    );
    await adapter.fetchMessages(THREAD, { direction: "forward" });
    expect(String(spy.mock.calls[0][0])).toContain("sort=sent-asc");
  });

  it("fetchMessages returns most-recent page oldest-first (reverses desc) and wires nextCursor", async () => {
    // REST desc gives newest-first; FetchResult requires oldest-first within the page.
    vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(
      new Response(JSON.stringify({
        data: [
          makeRestMessage({ id: "m3", message: "third", createdAt: "2026-03-29T10:03:00.000Z" }),
          makeRestMessage({ id: "m2", message: "second", createdAt: "2026-03-29T10:02:00.000Z" }),
          makeRestMessage({ id: "m1", message: "first", createdAt: "2026-03-29T10:01:00.000Z" }),
        ],
        pagination: { hasMore: true, nextCursor: "db:older_1" },
        sortApplied: "sent-desc",
      }), { status: 200 }),
    );
    const result = await adapter.fetchMessages(THREAD, { limit: 3 });
    expect(result.messages.map((m) => m.text)).toEqual(["first", "second", "third"]);
    expect(result.nextCursor).toBe("db:older_1");
  });

  it("fetchThread returns thread info with metadata", async () => {
    vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(
      new Response(JSON.stringify({
        id: CONV,
        accountId: "acc-1",
        platform: "telegram",
        status: "active",
        participantName: "Jane",
        participantUsername: "janedoe",
      }), { status: 200 }),
    );
    const result = await adapter.fetchThread(THREAD);
    expect(result.id).toBe(THREAD);
    expect(result.channelId).toBe("acc-1");
    expect(result.isDM).toBe(true);
    expect(result.metadata.platform).toBe("telegram");
  });
});

// ─── Streaming Tests ────────────────────────────────────────────────────────

describe("stream", () => {
  let adapter: ZernioAdapter;

  beforeEach(() => {
    adapter = new ZernioAdapter(TEST_CONFIG);
  });

  // Restore the fetch spy between tests so a persistent mockResolvedValue
  // from one stream test cannot leak into the next.
  afterEach(() => {
    vi.restoreAllMocks();
  });

  /** Mock for the GET fetchThread call that stream() uses to learn the platform. */
  function mockFetchThread(platform: string): Response {
    return new Response(JSON.stringify({ id: CONV, accountId: "acc-1", platform, status: "active" }), { status: 200 });
  }

  it("non-editable platform: buffers full stream and posts ONCE with complete text", async () => {
    const spy = vi.spyOn(globalThis, "fetch")
      .mockResolvedValueOnce(mockFetchThread("whatsapp"))      // fetchThread
      .mockResolvedValueOnce(new Response(JSON.stringify({ conversationId: CONV, messageId: "wamid.X" }), { status: 200 })); // sendMessage

    const result = await adapter.stream(THREAD, asyncChunks("Hello", " ", "world"));

    // Exactly one POST send (after the GET fetchThread); no PATCH edits.
    const calls = spy.mock.calls;
    const sendCalls = calls.filter((c) => c[1]?.method === "POST");
    const editCalls = calls.filter((c) => c[1]?.method === "PATCH");
    expect(sendCalls).toHaveLength(1);
    expect(editCalls).toHaveLength(0);
    expect(JSON.parse(sendCalls[0][1].body as string).message).toBe("Hello world");
    expect(result.raw.text).toBe("Hello world");
  });

  it("telegram: posts then edits (live streaming)", async () => {
    const spy = vi.spyOn(globalThis, "fetch")
      .mockResolvedValue(new Response(JSON.stringify({ conversationId: CONV, messageId: "tg-1" }), { status: 200 }));
    // First call is fetchThread (GET) returning telegram
    spy.mockResolvedValueOnce(mockFetchThread("telegram"));

    const result = await adapter.stream(THREAD, asyncChunks("Hel", "lo"));
    const editCalls = spy.mock.calls.filter((c) => c[1]?.method === "PATCH");
    expect(editCalls.length).toBeGreaterThanOrEqual(1); // at least the final edit
    expect(result.raw.text).toBe("Hello");
  });

  it("falls back to post-once if platform detection fails", async () => {
    const spy = vi.spyOn(globalThis, "fetch")
      .mockResolvedValueOnce(new Response("boom", { status: 500 }))  // fetchThread fails
      .mockResolvedValueOnce(new Response(JSON.stringify({ conversationId: CONV, messageId: "x" }), { status: 200 }));

    const result = await adapter.stream(THREAD, asyncChunks("a", "b", "c"));
    const editCalls = spy.mock.calls.filter((c) => c[1]?.method === "PATCH");
    expect(editCalls).toHaveLength(0);
    expect(result.raw.text).toBe("abc");
  });
});

// ─── Optional Method Tests ──────────────────────────────────────────────────

describe("optional methods", () => {
  const adapter = new ZernioAdapter(TEST_CONFIG);

  it("isDM always returns true", () => {
    expect(adapter.isDM("zernio:a:b")).toBe(true);
    expect(adapter.isDM("zernio:x:y")).toBe(true);
  });
});

// ─── Adapter Properties Tests ───────────────────────────────────────────────

describe("adapter properties", () => {
  it("has correct name", () => {
    const adapter = new ZernioAdapter(TEST_CONFIG);
    expect(adapter.name).toBe("zernio");
  });

  it("uses botName as userName", () => {
    const adapter = new ZernioAdapter(TEST_CONFIG);
    expect(adapter.userName).toBe("Test Bot");
  });

  it("defaults userName to 'Zernio Bot'", () => {
    const adapter = new ZernioAdapter({ apiKey: "key" });
    expect(adapter.userName).toBe("Zernio Bot");
  });

  it("persistMessageHistory is false", () => {
    const adapter = new ZernioAdapter(TEST_CONFIG);
    expect(adapter.persistMessageHistory).toBe(false);
  });
});
