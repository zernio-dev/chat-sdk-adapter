/**
 * Core Zernio adapter for Chat SDK.
 *
 * Bridges chat-sdk's unified chatbot framework with Zernio's multi-platform
 * inbox API. A single Zernio adapter replaces what would otherwise require
 * separate adapters for Instagram, Facebook, Twitter/X, Telegram, WhatsApp,
 * Bluesky, and Reddit.
 *
 * Thread ID format: "zernio:{accountId}:{conversationId}"
 * Channel ID: accountId (one social account = one channel)
 */

import * as ChatSDK from "chat";
import {
  ConsoleLogger,
  type Message,
  type MessageData,
  defaultEmojiResolver,
  type Adapter,
  type AdapterPostableMessage,
  type ChatInstance,
  type EmojiValue,
  type FetchOptions,
  type FetchResult,
  type FormattedContent,
  type Logger,
  type RawMessage,
  type ThreadInfo,
  type WebhookOptions,
} from "chat";
import {
  AdapterError,
  ValidationError,
  extractCard,
  extractFiles,
  cardToFallbackText,
} from "@chat-adapter/shared";
import { DEFAULT_API_BASE_URL, ZernioApiClient } from "./api-client.js";
import { ZernioFormatConverter } from "./format-converter.js";
import { mapCardToZernioMessage } from "./card-mapper.js";
import { assertRecipientSendFields, recipientTargetOf, sendsFilesAsMediaUrls } from "./recipient-send.js";
import { commentOf, recoverMessage, type ResourceWebhook } from "./resource-webhook.js";
import { hasStandardHeaders, verifyStandardWebhookSignature, verifyWebhookSignature, extractWebhookHeaders } from "./webhook.js";
import type {
  ZernioAttachment,
  ZernioConfig,
  ZernioRawMessage,
  ZernioRestMessage,
  ZernioSendMessageBody,
  ZernioSendTarget,
  ZernioThreadId,
  ZernioWebhookPayload,
  ZernioCommentWebhookPayload,
  ZernioWebhookComment,
  ZernioReactionWebhookPayload,
  WhatsAppTemplate,
} from "./types.js";

/** Prefix used in all Zernio thread IDs. */
const THREAD_PREFIX = "zernio";

const ZERNIO_CONVERSATION_ID = /^[a-f0-9]{24}$/i;

const MAX_MESSAGES_PAGE = 100;
const EVENT_TTL_MS = 72 * 60 * 60 * 1000;

function invalidWebhook(): Response {
  return new Response("Invalid webhook payload", { status: 400 });
}

function whatsAppTemplateOf({ name, language, params }: { name: string; language: string; params?: string[] }): WhatsAppTemplate {
  if (!params?.length) return { name, language };
  return { name, language, components: [{ type: "body", parameters: params.map((text) => ({ type: "text", text })) }] };
}

export class ZernioAdapter implements Adapter<ZernioThreadId, ZernioRawMessage> {
  readonly name = "zernio";
  readonly userName: string;
  readonly persistMessageHistory = false;

  /** Reference to the chat-sdk instance, set during initialize(). */
  private chat: ChatInstance | null = null;

  /** Logger instance, upgraded to chat-sdk scoped logger during initialize(). */
  private logger: Logger;

  /** HTTP client for Zernio REST API calls. */
  private api: ZernioApiClient;

  private readonly platformsByAccount = new Map<string, string>();

  /** Resolved configuration with defaults applied. */
  private config: {
    apiKey: string;
    webhookSecret: string;
    baseUrl: string;
    botName: string;
  };

  /** Format converter for markdown passthrough. */
  private converter: ZernioFormatConverter;

  constructor(config: ZernioConfig & { logger?: Logger }) {
    this.config = {
      apiKey: config.apiKey,
      webhookSecret: config.webhookSecret ?? "",
      baseUrl: config.baseUrl ?? DEFAULT_API_BASE_URL,
      botName: config.botName ?? "Zernio Bot",
    };
    this.userName = this.config.botName;
    this.logger = config.logger ?? new ConsoleLogger();
    this.api = new ZernioApiClient(this.config.apiKey, this.config.baseUrl);
    this.converter = new ZernioFormatConverter();
  }

  // ─── Lifecycle ──────────────────────────────────────────────────────────────

  /**
   * Called once when the Chat instance initializes.
   * Stores the chat-sdk instance reference and configures the scoped logger.
   * No async setup needed since Zernio uses stateless REST API calls.
   */
  async initialize(chat: ChatInstance): Promise<void> {
    this.chat = chat;
    this.logger = chat.getLogger("zernio");
  }

  // ─── Webhook Handling ───────────────────────────────────────────────────────

  async handleWebhook(request: Request, options?: WebhookOptions): Promise<Response> {
    const body = new Uint8Array(await request.arrayBuffer());
    const standard = hasStandardHeaders(request.headers);
    const secret = this.config.webhookSecret;
    if (!secret) {
      this.logger.warn("No webhookSecret configured. Webhook payloads are not being verified.");
    } else {
      const valid = standard
        ? verifyStandardWebhookSignature(body, request.headers, secret)
        : verifyWebhookSignature(body, extractWebhookHeaders(request).signature ?? "", secret);
      if (!valid) return new Response("Invalid signature", { status: 401 });
    }

    let payload: ResourceWebhook | ZernioWebhookPayload | ZernioCommentWebhookPayload | ZernioReactionWebhookPayload;
    try {
      payload = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(body));
    } catch {
      return new Response("Invalid JSON", { status: 400 });
    }
    if (!payload || typeof payload !== "object" || Array.isArray(payload)) return invalidWebhook();
    if (payload.id != null && typeof payload.id !== "string") return invalidWebhook();
    if (!this.chat) return new Response("Adapter not initialized", { status: 500 });

    if ("apiVersion" in payload) {
      if (payload.apiVersion !== 2 || !standard || !payload.type || !payload.id) return invalidWebhook();
      if (payload.id !== request.headers.get("webhook-id")) return invalidWebhook();
      return this.handleResourceWebhook(payload, options);
    }
    if (standard) return invalidWebhook();

    switch (payload.event) {
      case "message.received":
        return this.dispatchMessage(payload, options);
      case "comment.received":
        return this.dispatchComment(payload, options);
      case "reaction.received":
        return this.dispatchReaction({ ...payload, raw: payload }, options);
      default:
        return new Response("OK");
    }
  }

  private async handleResourceWebhook(payload: ResourceWebhook, options?: WebhookOptions): Promise<Response> {
    if (payload.test) return new Response("OK");
    const { id, dataTruncated } = payload;
    switch (payload.type) {
      case "message.received": {
        const { object, metadata, zernioMessageId, conversation } = payload.data ?? {};
        if (!object?.accountId || !object.conversationId ||
            (conversation?.id && conversation.id !== object.conversationId)) return invalidWebhook();
        let resource: ZernioRestMessage | undefined = object;
        if (dataTruncated) {
          if (!this.config.webhookSecret || !object.id) return invalidWebhook();
          if (await this.chat!.getState?.()?.get?.(this.eventKey(id))) return new Response("OK");
          try {
            resource = await recoverMessage(this.api, object);
          } catch {
            return new Response("Could not retrieve message", { status: 503 });
          }
          if (!resource) return new Response("Message unavailable", { status: 503 });
        }
        if (resource.direction === "outgoing") return new Response("OK");
        if (resource.direction !== "incoming") return invalidWebhook();
        const message = this.restToRawMessage({
          ...resource,
          sentAt: resource.sentAt || resource.createdAt || payload.createdAt,
        });
        message.id = zernioMessageId || object.id;
        return this.dispatchMessage({ id, account: { id: object.accountId }, message, metadata }, options);
      }
      case "comment.received": {
        if (dataTruncated || typeof payload.data?.object?.id !== "string") return invalidWebhook();
        const result = commentOf(payload.data);
        if (!result) return invalidWebhook();
        return this.dispatchComment({ id, timestamp: payload.createdAt, account: { id: result.accountId }, comment: result.comment }, options);
      }
      case "reaction.received": {
        const obj = payload.data?.object;
        if (dataTruncated || !obj?.accountId || !obj.conversationId ||
            typeof obj.emoji !== "string" || !["added", "removed"].includes(obj.action)) return invalidWebhook();
        return this.dispatchReaction({
          id, account: { id: obj.accountId }, conversation: { id: obj.conversationId },
          reaction: {
            action: obj.action, emoji: obj.emoji, platformMessageId: obj.messageId,
            sender: { id: obj.senderId ?? "", name: obj.senderName ?? undefined },
          },
          raw: payload,
        }, options);
      }
      default:
        return new Response("OK");
    }
  }

  // Retries are re-signed. The v2 builder prefixes the legacy event UUID and
  // removes hyphens, so both subscriptions can share one atomic claim.
  private eventKey(id: string): string {
    const key = id.startsWith("evt_") ? id : `evt_${id.replaceAll("-", "")}`;
    return `zernio:webhook:${key}`;
  }

  private async claimEvent(id: string): Promise<boolean> {
    const state = this.chat!.getState?.();
    const key = this.eventKey(id);
    if (state?.setIfNotExists) return state.setIfNotExists(key, true, EVENT_TTL_MS);

    // Chat 4.0 through 4.16 expose locks and get/set, but no atomic cache insert.
    // Custom Chat implementations without state still receive legacy deliveries.
    if (!state?.acquireLock || !state.releaseLock || !state.get || !state.set) return true;
    const lock = await state.acquireLock(`${key}:claim`, 10_000);
    if (!lock) return false;
    try {
      if (await state.get(key)) return false;
      await state.set(key, true, EVENT_TTL_MS);
      return true;
    } finally {
      await state.releaseLock(lock);
    }
  }

  private async dispatchMessage(
    { id, account, message, metadata, timestamp }: Pick<ZernioWebhookPayload, "id" | "message" | "metadata"> & {
      account: { id: string };
      timestamp?: string;
    },
    options?: WebhookOptions,
  ): Promise<Response> {
    if (!message || !account?.id || !message.conversationId) return invalidWebhook();
    if (message.direction !== "incoming") return new Response("OK");
    if (id && !(await this.claimEvent(id))) return new Response("OK");

    const threadId = this.encodeThreadId({ accountId: account.id, conversationId: message.conversationId });
    const raw: ZernioRawMessage = {
      ...message,
      id: message.id || message.platformMessageId || id,
      sender: { ...message.sender, id: message.sender?.id ?? "" },
      attachments: Array.isArray(message.attachments) ? message.attachments : [],
      sentAt: message.sentAt || timestamp || new Date().toISOString(),
      ...(metadata && { metadata }),
    };
    this.chat!.processMessage(this, threadId, async () => this.parseMessage(raw), options);
    return new Response("OK");
  }

  private async dispatchComment(
    { id, account, comment, post, timestamp }: {
      id: string;
      timestamp: string;
      account: { id: string };
      post?: ZernioCommentWebhookPayload["post"];
      comment: Pick<ZernioWebhookComment, "id" | "postId" | "platformPostId" | "platform" | "text" | "author" | "createdAt">;
    },
    options?: WebhookOptions,
  ): Promise<Response> {
    if (!comment) return invalidWebhook();
    // Native posts can have postId "" or null. With neither ID available,
    // preserve the exact suffix 1.0.1 produced by interpolating postId.
    const platformPostId = comment.platformPostId || post?.platformPostId;
    const postId = !comment.postId && platformPostId ? platformPostId : comment.postId;
    return this.dispatchMessage({
      id, account, timestamp,
      message: {
        id: comment.id,
        conversationId: `comment:${postId}`,
        platform: comment.platform,
        platformMessageId: comment.id,
        direction: "incoming",
        text: comment.text,
        attachments: [],
        sender: comment.author,
        sentAt: comment.createdAt,
        isRead: false,
      },
    }, options);
  }

  private async dispatchReaction(
    { id, account, conversation, reaction, raw }: {
      id: string;
      account: { id: string };
      conversation: { id: string };
      reaction: Omit<ZernioReactionWebhookPayload["reaction"], "reactedAt">;
      raw: ZernioReactionWebhookPayload | ResourceWebhook;
    },
    options?: WebhookOptions,
  ): Promise<Response> {
    if (!account?.id || !conversation?.id || !reaction?.sender) return invalidWebhook();
    if (id && !(await this.claimEvent(id))) return new Response("OK");
    const threadId = this.encodeThreadId({ accountId: account.id, conversationId: conversation.id });
    this.chat!.processReaction(
      {
        adapter: this,
        added: reaction.action === "added",
        emoji: defaultEmojiResolver.fromGChat(reaction.emoji),
        rawEmoji: reaction.emoji,
        messageId: reaction.platformMessageId || reaction.messageId || "",
        threadId,
        user: {
          userId: reaction.sender.id,
          userName: reaction.sender.username ?? reaction.sender.id,
          fullName: reaction.sender.name ?? "",
          isBot: false,
          isMe: false,
        },
        raw,
      },
      options,
    );
    return new Response("OK");
  }

  // ─── Thread ID Encoding ───────────────────────────────────────────────────

  /**
   * Encode platform data into a thread ID string.
   * Format: "zernio:{accountId}:{conversationId}"
   */
  encodeThreadId(data: ZernioThreadId): string {
    return `${THREAD_PREFIX}:${data.accountId}:${data.conversationId}`;
  }

  /**
   * Decode a thread ID string back to platform data.
   * Validates the prefix and format.
   */
  decodeThreadId(threadId: string): ZernioThreadId {
    const parts = threadId.split(":");
    if (parts.length < 3 || parts[0] !== THREAD_PREFIX) {
      throw new ValidationError(
        "zernio",
        `Invalid Zernio thread ID format: "${threadId}". Expected "zernio:{accountId}:{conversationId}".`,
      );
    }
    return {
      accountId: parts[1],
      // Join remaining parts in case conversationId contains colons (unlikely but safe)
      conversationId: parts.slice(2).join(":"),
    };
  }

  /**
   * Derive the channel ID from a thread ID.
   * In Zernio's model, one social account = one channel.
   */
  channelIdFromThreadId(threadId: string): string {
    return this.decodeThreadId(threadId).accountId;
  }

  // ─── Message Parsing ──────────────────────────────────────────────────────

  /**
   * Convert a Zernio raw message into a normalized chat-sdk Message.
   * Maps sender info to Author, attachments to Attachment[], and text to formatted AST.
   */
  parseMessage(raw: ZernioRawMessage): Message<ZernioRawMessage> {
    const text = raw.text ?? "";

    const data: MessageData<ZernioRawMessage> = {
      // The platform-native id, not the Zernio internal id: message ops
      // (reactions, edit, delete) send this id to the Zernio API, which
      // forwards it verbatim to the platform. The internal id made every such
      // op on a webhook-received message fail (issue #9), and REST fetches +
      // postMessage already return platform ids. The Zernio id stays on raw.id.
      id: raw.platformMessageId || raw.id,
      threadId: "",  // Set by chat-sdk's processMessage
      text,
      formatted: this.converter.toAst(text),
      raw,
      author: {
        userId: raw.sender.id,
        userName: raw.sender.username ?? raw.sender.id,
        fullName: raw.sender.name ?? "",
        isBot: false,
        isMe: false,
      },
      metadata: {
        dateSent: new Date(raw.sentAt),
        edited: false,
      },
      // chat-sdk Attachment.type is fixed to image/file/video/audio. Media types
      // pass through; everything else (location, contact, sticker, share) maps to
      // "file" — the true Zernio type + payload stay on `raw.attachments`.
      attachments: raw.attachments.map((att) => ({
        type:
          att.type === "image" || att.type === "video" || att.type === "audio"
            ? att.type
            : ("file" as const),
        url: att.url,
      })),
    };
    // Early Chat 4.x exports Message only as an interface. A named runtime
    // import would prevent the entire adapter from loading on those releases.
    if (typeof ChatSDK.Message === "function") return new ChatSDK.Message(data);
    return data as Message<ZernioRawMessage>;
  }

  // ─── Messaging ────────────────────────────────────────────────────────────

  /**
   * Send a message to a Zernio conversation.
   *
   * Handles all AdapterPostableMessage types:
   * - Cards: mapped to Zernio buttons/templates via card-mapper (renders natively
   *   on Facebook, Instagram, Telegram, WhatsApp; falls back to text on others)
   * - Markdown/AST/string: rendered via format converter
   * - Files: uploaded via media upload endpoint if available, otherwise warns
   */
  async postMessage(
    threadId: string,
    message: AdapterPostableMessage,
  ): Promise<RawMessage<ZernioRawMessage>> {
    const thread = this.decodeThreadId(threadId);
    const { conversationId } = thread;
    const { target, recipientPlatform } = await this.sendTargetOf(thread);

    // Extract card and file content from the message
    const card = extractCard(message);
    const files = extractFiles(message);

    // Build the send body based on message type
    const body: ZernioSendMessageBody = { ...target };

    if (card) {
      // Map card to native Zernio rich message format (buttons, templates, or a
      // WhatsApp interactive list when the card carries a Select/RadioSelect).
      const mapped = mapCardToZernioMessage(card as any);
      body.message = mapped.message || undefined;
      if (mapped.buttons) body.buttons = mapped.buttons;
      if (mapped.template) body.template = mapped.template;
      if (mapped.interactive) body.interactive = mapped.interactive;
    } else {
      // Plain text / markdown / AST
      body.message = this.converter.renderPostable(message) || undefined;
    }

    if (recipientPlatform) {
      assertRecipientSendFields({ platform: recipientPlatform, content: body, fileCount: files.length });
    }

    if (recipientPlatform && sendsFilesAsMediaUrls(recipientPlatform)) {
      return this.postWithMediaUrls({ threadId, body, files });
    }

    if (files.length > 0) {
      try {
        const uploaded = await this.api.uploadMedia(files[0].data, files[0].mimeType, files[0].filename);
        body.attachmentUrl = uploaded.url;
        body.attachmentType = uploaded.attachmentType;
      } catch {
        this.logger.warn(
          "File upload failed. Use the ZernioApiClient directly with attachmentUrl for file sending.",
        );
      }
    }

    const result = await this.api.sendMessage(body);
    const messageId = result.messageId ?? "";
    const sentConversationId = result.conversationId ?? conversationId;

    // Send additional file attachments as separate messages (one per request)
    for (let i = 1; i < files.length; i++) {
      try {
        const uploaded = await this.api.uploadMedia(files[i].data, files[i].mimeType, files[i].filename);
        await this.api.sendMessage({
          ...target,
          attachmentUrl: uploaded.url,
          attachmentType: uploaded.attachmentType,
        });
      } catch {
        // Skip failed uploads for additional attachments
      }
    }

    // Return a synthetic RawMessage since the Zernio API doesn't return the full message object
    const sentText = (body.message as string) ?? "";
    return {
      id: messageId,
      threadId,
      raw: {
        id: messageId,
        conversationId: sentConversationId,
        platform: "",
        platformMessageId: "",
        direction: "outgoing",
        text: sentText,
        attachments: [],
        sender: { id: "bot" },
        sentAt: new Date().toISOString(),
        isRead: true,
      },
    };
  }

  private async sendTargetOf(thread: ZernioThreadId): Promise<{ target: ZernioSendTarget; recipientPlatform?: string }> {
    const { accountId, conversationId } = thread;
    if (conversationId.startsWith("comment:")) {
      throw new ValidationError("zernio", "Cannot reply to a comment with thread.post(). Use the Zernio comments API with the post and comment IDs.");
    }
    if (ZERNIO_CONVERSATION_ID.test(conversationId)) return { target: { conversationId } };
    const platform = await this.accountPlatformOf(accountId);
    return { target: recipientTargetOf({ platform, accountId, recipient: conversationId }), recipientPlatform: platform };
  }

  private async accountPlatformOf(accountId: string): Promise<string> {
    const known = this.platformsByAccount.get(accountId);
    if (known) return known;
    const { platform } = await this.api.getAccount(accountId);
    this.platformsByAccount.set(accountId, platform);
    return platform;
  }

  private async uploadedUrlsOf(files: ReturnType<typeof extractFiles>): Promise<string[]> {
    const urls: string[] = [];
    for (const file of files) {
      try {
        urls.push((await this.api.uploadMedia(file.data, file.mimeType, file.filename)).url);
      } catch {
        this.logger.warn("File upload failed. Use the ZernioApiClient directly with mediaUrls for file sending.");
      }
    }
    return urls;
  }

  private async postWithMediaUrls({ threadId, body, files }: {
    threadId: string;
    body: ZernioSendMessageBody;
    files: ReturnType<typeof extractFiles>;
  }): Promise<RawMessage<ZernioRawMessage>> {
    const mediaUrls = await this.uploadedUrlsOf(files);
    const result = await this.api.sendMessage({ ...body, ...(mediaUrls.length ? { mediaUrls } : {}) });
    return this.buildOutgoingRaw({ messageId: result.messageId ?? "", threadId, conversationId: result.conversationId, text: body.message ?? "" });
  }

  /**
   * Edit an existing message in a conversation.
   * Uses renderPostable() for consistent message text resolution.
   *
   * Note: Only Telegram supports editing. The Zernio API enforces this constraint
   * and returns an error for non-Telegram accounts.
   */
  async editMessage(
    threadId: string,
    messageId: string,
    message: AdapterPostableMessage,
  ): Promise<RawMessage<ZernioRawMessage>> {
    const { conversationId } = this.decodeThreadId(threadId);
    const text = this.converter.renderPostable(message);

    await this.api.editMessage({ conversationId, messageId, text: text || undefined });

    return {
      id: messageId,
      threadId,
      raw: {
        id: messageId,
        conversationId,
        platform: "",
        platformMessageId: "",
        direction: "outgoing",
        text,
        attachments: [],
        sender: { id: "bot" },
        sentAt: new Date().toISOString(),
        isRead: true,
      },
    };
  }

  /**
   * Delete a message from a conversation.
   * Supported on: Telegram (full delete), X/Twitter (full delete),
   * Bluesky and Reddit (delete for self only).
   * Unsupported on: Facebook, Instagram, WhatsApp (API returns 400).
   */
  async deleteMessage(threadId: string, messageId: string): Promise<void> {
    const { conversationId } = this.decodeThreadId(threadId);
    await this.api.deleteMessage(conversationId, messageId);
  }

  // ─── Opening conversations ────────────────────────────────────────────────

  /**
   * Open a direct-message thread with a recipient (Chat SDK `chat.openDM`).
   */
  async openDM(userId: string): Promise<string> {
    const sep = userId.indexOf(":");
    if (sep <= 0 || sep === userId.length - 1) {
      throw new ValidationError(
        "zernio",
        `openDM expects "{accountId}:{recipient}" (one account = one channel). Got "${userId}".`,
      );
    }
    const accountId = userId.slice(0, sep);
    const recipient = userId.slice(sep + 1);
    return this.encodeThreadId({ accountId, conversationId: recipient });
  }

  /**
   * Cold-start a conversation by sending its opening message, and return the
   * thread id. Unlike `openDM`, this actually creates the conversation via the
   * Zernio API, so it works for WhatsApp: pass a `template` (the only way to
   * open outside the 24h window). Other platforms can open with `message`.
   */
  async openConversation(params: {
    accountId: string;
    to: string;
    /** Opening text (non-WhatsApp, or WhatsApp within the 24h window). */
    message?: string;
    /** WhatsApp approved template — required to open a WhatsApp conversation cold. */
    template?: { name: string; language: string; params?: string[] };
  }): Promise<string> {
    const data = await this.api.sendMessage({
      accountId: params.accountId,
      to: params.to,
      ...(params.message ? { message: params.message } : {}),
      ...(params.template ? { template: { elements: [whatsAppTemplateOf(params.template)] } } : {}),
    });
    return this.encodeThreadId({ accountId: params.accountId, conversationId: data.conversationId });
  }

  // ─── Reactions ────────────────────────────────────────────────────────────

  /**
   * Add a reaction to a message.
   * Supported on: Telegram, WhatsApp, Slack, Instagram, Facebook Messenger.
   * Unsupported on other platforms (API returns 400).
   */
  async addReaction(
    threadId: string,
    messageId: string,
    emoji: EmojiValue | string,
  ): Promise<void> {
    const { conversationId } = this.decodeThreadId(threadId);
    // Zernio's wire format is the unicode character. toGChat maps an EmojiValue
    // or normalized name ("thumbs_up") to unicode and passes through anything it
    // doesn't know (an already-unicode "👍"). Sending emoji.name made every
    // platform reject the reaction (issue #9).
    const emojiStr = defaultEmojiResolver.toGChat(emoji);
    await this.api.addReaction({ conversationId, messageId, emoji: emojiStr });
  }

  /**
   * Remove a reaction from a message.
   * Supported on: Telegram, WhatsApp, Slack, Instagram, Facebook Messenger.
   * Unsupported on other platforms (API returns 400).
   *
   * Note: The `emoji` parameter is required by the chat-sdk Adapter interface but
   * is not used. The Zernio API removes all reactions from the authenticated sender
   * regardless of which emoji is specified (both Telegram and WhatsApp work this way).
   */
  async removeReaction(
    threadId: string,
    messageId: string,
    _emoji: EmojiValue | string,
  ): Promise<void> {
    const { conversationId } = this.decodeThreadId(threadId);
    await this.api.removeReaction(conversationId, messageId);
  }

  // ─── Fetching ─────────────────────────────────────────────────────────────

  /** REST and v2 webhooks share a flat resource. Message.raw keeps the legacy nested shape. */
  private restToRawMessage(m: ZernioRestMessage): ZernioRawMessage {
    // A REST message may already carry webhook-shaped fields; read them defensively.
    const webhookShape = m as Partial<ZernioRawMessage>;
    return {
      id: m.id,
      conversationId: m.conversationId ?? "",
      platform: m.platform ?? "",
      platformMessageId: m.id,
      direction: m.direction,
      text: webhookShape.text ?? m.message ?? null,
      attachments: Array.isArray(m.attachments)
        ? m.attachments.map((a) => ({
            type: a.type as ZernioAttachment["type"],
            url: a.url ?? "",
            ...(a.payload ? { payload: a.payload } : {}),
          }))
        : [],
      sender: webhookShape.sender ?? {
        id: m.senderId ?? "",
        name: m.senderName ?? undefined,
        ...(m.senderPhoneNumber ? { phoneNumber: m.senderPhoneNumber } : {}),
      },
      sentAt: webhookShape.sentAt ?? m.sentAt ?? m.createdAt ?? new Date().toISOString(),
      isRead: webhookShape.isRead ?? m.isRead ?? false,
    };
  }

  async fetchMessages(
    threadId: string,
    options?: FetchOptions,
  ): Promise<FetchResult<ZernioRawMessage>> {
    const { conversationId } = this.decodeThreadId(threadId);

    const direction = options?.direction ?? "backward";
    const sort = direction === "forward" ? "sent-asc" : "sent-desc";

    const response = await this.api.fetchMessages(conversationId, {
      limit: options?.limit === undefined ? undefined : Math.max(1, Math.min(options.limit, MAX_MESSAGES_PAGE)),
      cursor: options?.cursor,
      sort,
    });

    const rawList = response.data ?? [];
    const ordered = (response.sortApplied ?? sort) === "sent-desc" ? [...rawList].reverse() : rawList;
    const messages = ordered.map((raw) => this.parseMessage(this.restToRawMessage(raw)));

    return {
      messages,
      nextCursor: response.pagination?.nextCursor ?? undefined,
    };
  }

  /**
   * Fetch thread (conversation) metadata.
   * Returns conversation info including platform, participant details, and DM flag.
   */
  async fetchThread(threadId: string): Promise<ThreadInfo> {
    const { accountId, conversationId } = this.decodeThreadId(threadId);
    const conversation = await this.api.fetchConversation(conversationId);

    return {
      id: threadId,
      channelId: accountId,
      channelName: conversation.participantName ?? conversation.participantUsername,
      isDM: true,  // All Zernio inbox conversations are direct messages
      metadata: {
        platform: conversation.platform,
        status: conversation.status,
        participantId: conversation.participantId,
        participantName: conversation.participantName,
        participantUsername: conversation.participantUsername,
        participantPicture: conversation.participantPicture,
      },
    };
  }

  // ─── Typing ───────────────────────────────────────────────────────────────

  /**
   * Show a typing indicator.
   * Supported on: Facebook Messenger and Instagram (sender_action), Telegram
   * (sendChatAction), WhatsApp (requires a recent inbound message in the
   * conversation). No-op on platforms without typing indicator support.
   */
  async startTyping(threadId: string, _status?: string): Promise<void> {
    const { conversationId } = this.decodeThreadId(threadId);
    try {
      const sent = await this.api.sendTyping(conversationId);
      if (!sent) {
        this.logger.debug(
          `Typing indicator not sent for conversation ${conversationId} (unsupported platform or platform call failed)`,
        );
      }
    } catch (error) {
      // Typing indicators are best-effort: log for diagnosability, never throw
      this.logger.debug(
        `Failed to send typing indicator for conversation ${conversationId}: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }

  // ─── Streaming ──────────────────────────────────────────────────────────

  /**
   * Stream an AI response to a conversation.
   *
   * Only platforms that support message editing (Telegram today) can render a
   * response token-by-token. On every other platform (WhatsApp, Instagram,
   * Facebook, X, Bluesky, Reddit) `editMessage` returns an error, so the old
   * post-then-edit approach delivered ONLY the first chunk and silently dropped
   * the rest. We therefore detect the platform up front:
   *  - Telegram: post an initial message and edit it as chunks arrive (throttled).
   *  - Everyone else (or if detection fails): buffer the whole stream and post
   *    once, so the recipient always receives the complete reply.
   */
  async stream(
    threadId: string,
    textStream: AsyncIterable<string | import("chat").StreamChunk>,
    _options?: import("chat").StreamOptions,
  ): Promise<RawMessage<ZernioRawMessage>> {
    const thread = this.decodeThreadId(threadId);
    const { conversationId } = thread;
    const { target } = await this.sendTargetOf(thread);

    // Helper to extract text from a chunk (string or StreamChunk)
    const chunkToText = (chunk: string | import("chat").StreamChunk): string => {
      if (typeof chunk === "string") return chunk;
      if (chunk.type === "markdown_text") return chunk.text;
      return "";
    };

    // Determine whether the platform supports live message editing. Default to
    // "no" (post-once) when the lookup fails, since a complete message is always
    // better than a truncated one.
    let supportsEditing = false;
    try {
      const info = await this.fetchThread(threadId);
      supportsEditing = info.metadata?.platform === "telegram";
    } catch {
      supportsEditing = false;
    }

    // Non-editable platforms: collect the full response, then post it once.
    if (!supportsEditing) {
      let full = "";
      for await (const chunk of textStream) full += chunkToText(chunk);
      const result = await this.api.sendMessage({ ...target, message: full || "..." });
      const messageId = result.messageId ?? "";
      return this.buildOutgoingRaw({ messageId, threadId, conversationId: result.conversationId ?? conversationId, text: full });
    }

    // Editable platform (Telegram): post-then-edit as chunks arrive (throttled).
    let buffer = "";
    const iterator = textStream[Symbol.asyncIterator]();
    const first = await iterator.next();
    if (!first.done) buffer = chunkToText(first.value);

    const result = await this.api.sendMessage({ ...target, message: buffer || "..." });
    const messageId = result.messageId ?? "";

    // Stream remaining chunks via edit (throttled to avoid rate limits)
    let lastEditTime = 0;
    const EDIT_INTERVAL_MS = 500;

    for (let next = await iterator.next(); !next.done; next = await iterator.next()) {
      buffer += chunkToText(next.value);
      const now = Date.now();
      if (now - lastEditTime >= EDIT_INTERVAL_MS) {
        try {
          await this.api.editMessage({ conversationId, messageId, text: buffer });
          lastEditTime = now;
        } catch {
          // Edit failed mid-stream; keep collecting and try the final edit.
        }
      }
    }

    // Final edit with the complete text.
    try {
      await this.api.editMessage({ conversationId, messageId, text: buffer });
    } catch {
      // The last successful edit / initial post remains the final state.
    }

    return this.buildOutgoingRaw({ messageId, threadId, conversationId: result.conversationId ?? conversationId, text: buffer });
  }

  /**
   * Build the synthetic outgoing RawMessage returned by the streaming paths.
   * The Zernio send API doesn't echo the full message object back, so we
   * reconstruct the minimal shape chat-sdk needs.
   */
  private buildOutgoingRaw({ messageId, threadId, conversationId, text }: {
    messageId: string;
    threadId: string;
    conversationId: string;
    text: string;
  }): RawMessage<ZernioRawMessage> {
    return {
      id: messageId,
      threadId,
      raw: {
        id: messageId,
        conversationId,
        platform: "",
        platformMessageId: "",
        direction: "outgoing",
        text,
        attachments: [],
        sender: { id: "bot" },
        sentAt: new Date().toISOString(),
        isRead: true,
      },
    };
  }

  // ─── Formatting ───────────────────────────────────────────────────────────

  /**
   * Render a formatted AST to platform text.
   * Delegates to the format converter (markdown passthrough).
   */
  renderFormatted(content: FormattedContent): string {
    return this.converter.fromAst(content);
  }

  // ─── Optional Methods ─────────────────────────────────────────────────────

  /**
   * Check if a thread is a direct message.
   * All Zernio inbox conversations are DMs.
   */
  isDM(_threadId: string): boolean {
    return true;
  }
}
