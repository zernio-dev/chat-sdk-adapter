import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import {
  AuthenticationError,
  PermissionError,
  ResourceNotFoundError,
  AdapterRateLimitError,
  NetworkError,
  ValidationError,
} from "@chat-adapter/shared";
import { DEFAULT_API_BASE_URL, ZernioApiClient } from "./api-client.js";
import { PACKAGE_VERSION } from "./version.js";
import packageJson from "../package.json" with { type: "json" };

type FetchCall = [string, RequestInit & { headers: Record<string, string> }];

function fetchCall(index = 0): FetchCall {
  return vi.mocked(fetch).mock.calls[index] as unknown as FetchCall;
}

function sentBody(index = 0): Record<string, unknown> {
  return JSON.parse(String(fetchCall(index)[1].body));
}

function mockJson(body: unknown, status = 200) {
  vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(
    new Response(JSON.stringify(body), { status }),
  );
}

describe("ZernioApiClient", () => {
  let client: ZernioApiClient;
  const baseUrl = "https://api.zernio.com/v2";
  const apiKey = "test-api-key";

  beforeEach(() => {
    client = new ZernioApiClient(apiKey, baseUrl);
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("defaults to the v2 base URL", async () => {
    mockJson({ data: [], pagination: { hasMore: false, nextCursor: null } });
    await new ZernioApiClient(apiKey).listConversations();
    expect(DEFAULT_API_BASE_URL).toBe("https://api.zernio.com/v2");
    expect(fetchCall()[0]).toBe("https://api.zernio.com/v2/conversations");
  });

  it("refuses a base URL that is not the v2 base", () => {
    expect(() => new ZernioApiClient(apiKey, "https://zernio.com/api")).toThrow(ValidationError);
    expect(() => new ZernioApiClient(apiKey, "https://zernio.com/api")).toThrow(/ending in \/v2/);
  });

  it("reads an account", async () => {
    mockJson({ id: "acc-1", platform: "sms" });
    await expect(client.getAccount("acc-1")).resolves.toEqual({ id: "acc-1", platform: "sms" });
    expect(fetchCall()[0]).toBe(`${baseUrl}/accounts/acc-1`);
  });

  it("keeps PACKAGE_VERSION equal to the package.json version", () => {
    expect(PACKAGE_VERSION).toBe(packageJson.version);
  });

  it("sends its own User-Agent on every request", async () => {
    mockJson({ conversationId: "c1", sent: true });
    await client.sendTyping("c1");
    expect(fetchCall()[1].headers["User-Agent"]).toBe(`chat-sdk-adapter/${PACKAGE_VERSION}`);
  });

  describe("sendMessage", () => {
    it("posts to /messages with the conversationId in the body and a fresh idempotency key", async () => {
      mockJson({ conversationId: "conv-123", messageId: "msg-1" });
      mockJson({ conversationId: "conv-123", messageId: "msg-2" });

      const result = await client.sendMessage({ conversationId: "conv-123", message: "Hello!" });
      await client.sendMessage({ conversationId: "conv-123", message: "Again" });

      const [url, init] = fetchCall();
      expect(url).toBe(`${baseUrl}/messages`);
      expect(init.method).toBe("POST");
      expect(init.headers.Authorization).toBe(`Bearer ${apiKey}`);
      expect(init.headers["Content-Type"]).toBe("application/json");
      expect(sentBody()).toEqual({ conversationId: "conv-123", message: "Hello!" });
      expect(result).toEqual({ conversationId: "conv-123", messageId: "msg-1" });

      const firstKey = init.headers["Idempotency-Key"];
      const secondKey = fetchCall(1)[1].headers["Idempotency-Key"];
      expect(firstKey).toMatch(/^[0-9a-f-]{36}$/);
      expect(secondKey).not.toBe(firstKey);
    });

    it("sends accountId and to when starting a conversation", async () => {
      mockJson({ conversationId: "conv-9" });
      await client.sendMessage({ accountId: "acc-1", to: "+16505551234", message: "Hi" });
      expect(sentBody()).toEqual({ accountId: "acc-1", to: "+16505551234", message: "Hi" });
    });
  });

  describe("sendTyping", () => {
    it("posts to the typing-indicators collection and returns the sent flag", async () => {
      mockJson({ conversationId: "conv-123", sent: true });

      const sent = await client.sendTyping("conv-123");

      expect(sent).toBe(true);
      const [url, init] = fetchCall();
      expect(url).toBe(`${baseUrl}/conversations/conv-123/typing-indicators`);
      expect(init.method).toBe("POST");
      expect(init.body).toBeUndefined();
      expect(init.headers["Idempotency-Key"]).toBeUndefined();
    });

    it("returns false when the platform refused the indicator", async () => {
      mockJson({ conversationId: "conv-123", sent: false });
      await expect(client.sendTyping("conv-123")).resolves.toBe(false);
    });

    it("propagates typed errors so callers can diagnose failures", async () => {
      mockJson({ error: { code: "invalid_credentials", message: "unauthorized" } }, 401);
      await expect(client.sendTyping("conv-123")).rejects.toBeInstanceOf(AuthenticationError);
    });
  });

  describe("editMessage", () => {
    it("sends a PATCH with only the given fields", async () => {
      mockJson({ id: "msg-1", conversationId: "conv-123" });

      const result = await client.editMessage({ conversationId: "conv-123", messageId: "msg-1", text: "Edited!" });

      const [url, init] = fetchCall();
      expect(url).toBe(`${baseUrl}/conversations/conv-123/messages/msg-1`);
      expect(init.method).toBe("PATCH");
      expect(sentBody()).toEqual({ text: "Edited!" });
      expect(result).toEqual({ id: "msg-1", conversationId: "conv-123" });
    });
  });

  describe("deleteMessage and reactions", () => {
    it("deletes a message by platform message id", async () => {
      mockJson({ id: "wamid.1", deleted: true });
      await client.deleteMessage("conv-1", "wamid.1");
      expect(fetchCall()[0]).toBe(`${baseUrl}/conversations/conv-1/messages/wamid.1`);
      expect(fetchCall()[1].method).toBe("DELETE");
    });

    it("adds a reaction with only the emoji in the body", async () => {
      mockJson({ messageId: "wamid.1", emoji: "👍" });
      await client.addReaction({ conversationId: "conv-1", messageId: "wamid.1", emoji: "👍" });
      expect(fetchCall()[0]).toBe(`${baseUrl}/conversations/conv-1/messages/wamid.1/reactions`);
      expect(sentBody()).toEqual({ emoji: "👍" });
    });

    it("removes a reaction", async () => {
      mockJson({ messageId: "wamid.1", deleted: true });
      await client.removeReaction("conv-1", "wamid.1");
      expect(fetchCall()[0]).toBe(`${baseUrl}/conversations/conv-1/messages/wamid.1/reactions`);
      expect(fetchCall()[1].method).toBe("DELETE");
    });
  });

  describe("fetchMessages", () => {
    it("sends a GET with no query by default", async () => {
      const mockResponse = { data: [], pagination: { hasMore: false, nextCursor: null }, sortApplied: "sent-asc" };
      mockJson(mockResponse);

      const result = await client.fetchMessages("conv-123");

      expect(fetchCall()[0]).toBe(`${baseUrl}/conversations/conv-123/messages`);
      expect(fetchCall()[1].method).toBe("GET");
      expect(result).toEqual(mockResponse);
    });

    it("forwards limit, cursor and sort", async () => {
      mockJson({ data: [], pagination: { hasMore: false, nextCursor: null }, sortApplied: "sent-desc" });
      await client.fetchMessages("conv-123", { limit: 20, cursor: "abc", sort: "sent-desc" });
      expect(fetchCall()[0]).toBe(`${baseUrl}/conversations/conv-123/messages?limit=20&cursor=abc&sort=sent-desc`);
    });
  });

  describe("fetchConversation", () => {
    it("returns the conversation resource itself", async () => {
      const conversation = {
        id: "conv-123",
        accountId: "acc-456",
        platform: "instagram",
        status: "active",
        participantName: "Jane",
      };
      mockJson(conversation);

      const result = await client.fetchConversation("conv-123");

      expect(fetchCall()[0]).toBe(`${baseUrl}/conversations/conv-123`);
      expect(result).toEqual(conversation);
    });
  });

  describe("listConversations", () => {
    it("builds query params correctly", async () => {
      mockJson({ data: [], pagination: { hasMore: false, nextCursor: null } });

      await client.listConversations({ platform: "telegram", status: "active", limit: 10 });

      const calledUrl = fetchCall()[0];
      expect(calledUrl).toContain(`${baseUrl}/conversations?`);
      expect(calledUrl).toContain("platform=telegram");
      expect(calledUrl).toContain("status=active");
      expect(calledUrl).toContain("limit=10");
    });

    it("works with no params", async () => {
      const mockResponse = { data: [], pagination: { hasMore: false, nextCursor: null } };
      mockJson(mockResponse);

      const result = await client.listConversations();

      expect(fetchCall()[0]).toBe(`${baseUrl}/conversations`);
      expect(result).toEqual(mockResponse);
    });
  });

  describe("error mapping", () => {
    it("throws AuthenticationError on 401", async () => {
      mockJson({ error: { code: "invalid_credentials", message: "Invalid API key" } }, 401);
      await expect(client.fetchMessages("c")).rejects.toThrow(AuthenticationError);
    });

    it("throws PermissionError on 403", async () => {
      mockJson({ error: { code: "forbidden", message: "Read-only key" } }, 403);
      await expect(client.sendMessage({ conversationId: "c", message: "hi" })).rejects.toThrow(PermissionError);
    });

    it("throws ResourceNotFoundError on 404", async () => {
      mockJson({ error: { code: "conversation_not_found", message: "Not found" } }, 404);
      await expect(client.fetchConversation("c")).rejects.toThrow(ResourceNotFoundError);
    });

    it("throws AdapterRateLimitError on 429 with retryAfter", async () => {
      vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(
        new Response(JSON.stringify({ error: { code: "rate_limited", message: "Rate limited" } }), {
          status: 429,
          headers: { "Retry-After": "30" },
        }),
      );

      const error = await client.fetchMessages("c").catch((err: unknown) => err);
      expect(error).toBeInstanceOf(AdapterRateLimitError);
      expect((error as AdapterRateLimitError).retryAfter).toBe(30);
    });

    it("puts the v2 error code and message in a NetworkError on other statuses", async () => {
      mockJson({ error: { code: "platform_not_supported", type: "invalid_request_error", message: "Not on this platform" } }, 400);
      await expect(client.deleteMessage("c", "m")).rejects.toThrow("platform_not_supported: Not on this platform");
    });

    it("throws NetworkError on 500", async () => {
      vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(
        new Response("Internal Server Error", { status: 500 }),
      );
      await expect(client.fetchMessages("c")).rejects.toThrow(NetworkError);
    });

    it("throws NetworkError on fetch failure", async () => {
      vi.spyOn(globalThis, "fetch").mockRejectedValueOnce(new Error("DNS resolution failed"));
      await expect(client.fetchMessages("c")).rejects.toThrow(NetworkError);
    });
  });

  describe("URL handling", () => {
    it("strips trailing slash from baseUrl", async () => {
      const clientWithSlash = new ZernioApiClient(apiKey, "https://api.zernio.com/v2/");
      mockJson({ data: [], pagination: { hasMore: false, nextCursor: null } });

      await clientWithSlash.fetchMessages("c");

      expect(fetchCall()[0]).toBe("https://api.zernio.com/v2/conversations/c/messages");
    });
  });

  describe("uploadMedia", () => {
    function mockUpload(putStatus = 200) {
      return vi.spyOn(globalThis, "fetch")
        .mockResolvedValueOnce(new Response(JSON.stringify({
          id: "up-1",
          uploadUrl: "https://uploads.example/f.png?sig=1",
          url: "https://media.zernio.com/temp/f.png",
          expiresIn: 3600,
        }), { status: 201 }))
        .mockResolvedValueOnce(new Response(putStatus === 200 ? null : "denied", { status: putStatus }))
        .mockResolvedValueOnce(new Response(JSON.stringify({
          id: "up-1",
          url: "https://media.zernio.com/temp/f.png",
          status: "completed",
        }), { status: 200 }));
    }

    it("starts a v2 upload, puts the bytes to the presigned URL and completes it", async () => {
      mockUpload();

      const uploaded = await client.uploadMedia(Buffer.from("xyz"), "image/png");

      const [startUrl, startInit] = fetchCall(0);
      expect(startUrl).toBe(`${baseUrl}/media/uploads`);
      expect(startInit.method).toBe("POST");
      expect(startInit.headers["Idempotency-Key"]).toBeTruthy();
      expect(startInit.headers["User-Agent"]).toBe(`chat-sdk-adapter/${PACKAGE_VERSION}`);
      expect(sentBody(0)).toEqual({ filename: "upload.png", contentType: "image/png", size: 3 });

      const [putUrl, putInit] = fetchCall(1);
      expect(putUrl).toBe("https://uploads.example/f.png?sig=1");
      expect(putInit.method).toBe("PUT");
      expect(putInit.headers).toEqual({ "Content-Type": "image/png" });
      expect(putInit.body).toBeInstanceOf(Blob);

      const [completeUrl, completeInit] = fetchCall(2);
      expect(completeUrl).toBe(`${baseUrl}/media/uploads/up-1/complete`);
      expect(completeInit.method).toBe("POST");
      expect(completeInit.body).toBeUndefined();

      expect(uploaded).toEqual({ url: "https://media.zernio.com/temp/f.png", mediaId: "up-1", attachmentType: "image" });
    });

    it("takes the content type of a Blob when no mime type is given", async () => {
      mockUpload();

      const uploaded = await client.uploadMedia(new Blob(["%PDF"], { type: "application/pdf" }));

      expect(sentBody(0)).toEqual({ filename: "upload.pdf", contentType: "application/pdf", size: 4 });
      expect(uploaded.attachmentType).toBe("file");
    });

    it("strips content type parameters and case, as v1 did", async () => {
      mockUpload();

      const uploaded = await client.uploadMedia(Buffer.from("og"), "Audio/OGG; codecs=opus");

      expect(sentBody(0)).toEqual({ filename: "upload.ogg", contentType: "audio/ogg", size: 2 });
      expect(fetchCall(1)[1].headers).toEqual({ "Content-Type": "audio/ogg" });
      expect(uploaded.attachmentType).toBe("audio");
    });

    it("infers the content type from the filename and keeps the filename", async () => {
      mockUpload();

      const uploaded = await client.uploadMedia(Buffer.from("%PDF"), undefined, "Invoice-2026.PDF");

      expect(sentBody(0)).toEqual({ filename: "Invoice-2026.PDF", contentType: "application/pdf", size: 4 });
      expect(uploaded.attachmentType).toBe("file");
    });

    it("fails without completing when the presigned PUT is refused", async () => {
      const spy = mockUpload(403);

      await expect(client.uploadMedia(Buffer.from("x"), "image/png")).rejects.toThrow(NetworkError);
      expect(spy).toHaveBeenCalledTimes(2);
    });

    it("never calls the v1 upload", async () => {
      const spy = mockUpload();

      await client.uploadMedia(Buffer.from("x"), "video/mp4");

      expect(spy.mock.calls.map(([url]) => String(url)).some((url) => url.includes("/v1/"))).toBe(false);
    });
  });

  describe("WhatsApp helpers", () => {
    beforeEach(() => {
      mockJson({ conversationId: "conv-1", messageId: "m1" });
    });

    it("sendInteractive posts the interactive payload (and replyTo)", async () => {
      await client.sendInteractive({
        conversationId: "conv-1",
        interactive: { type: "button", body: { text: "Pick" }, action: { buttons: [{ type: "reply", reply: { id: "y", title: "Yes" } }] } },
        replyTo: "wamid.X",
      });
      const body = sentBody();
      expect(body.interactive).toMatchObject({ type: "button" });
      expect(body.replyTo).toBe("wamid.X");
      expect(body.conversationId).toBe("conv-1");
      expect(body.accountId).toBeUndefined();
    });

    it("sendLocation posts a location pin", async () => {
      await client.sendLocation("conv-1", { latitude: 41.3, longitude: 2.1, name: "HQ" });
      expect(sentBody().location).toMatchObject({ latitude: 41.3 });
    });

    it("sendContacts posts contact cards", async () => {
      await client.sendContacts("conv-1", [{ name: { formatted_name: "Ana" } }]);
      expect(sentBody().contacts).toEqual([{ name: { formatted_name: "Ana" } }]);
    });

    it("sendTemplate wraps the template element", async () => {
      await client.sendTemplate("conv-1", { name: "hello", language: "en_US" });
      expect(sentBody().template).toEqual({ elements: [{ name: "hello", language: "en_US" }] });
    });

    it("reply quotes a message with replyTo", async () => {
      await client.reply({ conversationId: "conv-1", replyTo: "wamid.Q", message: "thanks" });
      expect(sentBody()).toEqual({ conversationId: "conv-1", message: "thanks", replyTo: "wamid.Q" });
    });
  });
});
