import { randomUUID } from "node:crypto";
import {
  AdapterRateLimitError,
  AuthenticationError,
  NetworkError,
  PermissionError,
  ResourceNotFoundError,
} from "@chat-adapter/shared";
import type {
  ZernioConversation,
  ZernioConversationListResponse,
  ZernioMessageListResponse,
  ZernioSendMessageBody,
  ZernioSentMessage,
  WhatsAppInteractive,
  WhatsAppLocation,
  WhatsAppContact,
  WhatsAppTemplate,
} from "./types.js";
import { ValidationError } from "@chat-adapter/shared";
import { PACKAGE_VERSION } from "./version.js";

const ADAPTER_NAME = "zernio";

const USER_AGENT = `chat-sdk-adapter/${PACKAGE_VERSION}`;

export const DEFAULT_API_BASE_URL = "https://api.zernio.com/v2";

type HttpMethod = "GET" | "POST" | "PATCH" | "DELETE";

interface ApiRequest {
  method: HttpMethod;
  path: string;
  body?: unknown;
  idempotent?: boolean;
}

function messagePath(conversationId: string, messageId: string): string {
  return `/conversations/${encodeURIComponent(conversationId)}/messages/${encodeURIComponent(messageId)}`;
}

function attachmentTypeOf(mimeType?: string): "image" | "video" | "audio" | "file" {
  if (mimeType?.startsWith("image/")) return "image";
  if (mimeType?.startsWith("video/")) return "video";
  if (mimeType?.startsWith("audio/")) return "audio";
  return "file";
}

const CONTENT_TYPES_BY_EXTENSION: Record<string, string> = {
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  png: "image/png",
  webp: "image/webp",
  gif: "image/gif",
  mp4: "video/mp4",
  mpeg: "video/mpeg",
  mpg: "video/mpeg",
  mov: "video/quicktime",
  avi: "video/x-msvideo",
  webm: "video/webm",
  m4v: "video/x-m4v",
  pdf: "application/pdf",
  mp3: "audio/mpeg",
  aac: "audio/aac",
  ogg: "audio/ogg",
  oga: "audio/ogg",
  opus: "audio/ogg",
  wav: "audio/wav",
  m4a: "audio/x-m4a",
  srt: "application/x-subrip",
  vtt: "text/vtt",
};

function extensionOf(filename?: string): string {
  const dot = filename?.lastIndexOf(".") ?? -1;
  return dot >= 0 ? filename!.slice(dot + 1).toLowerCase() : "";
}

function uploadContentTypeOf({ data, mimeType, filename }: {
  data: Buffer | ArrayBuffer | Blob;
  mimeType?: string;
  filename?: string;
}): string {
  const declared = mimeType || (data instanceof Blob ? data.type : "");
  const normalized = declared.split(";")[0].trim().toLowerCase();
  return normalized || CONTENT_TYPES_BY_EXTENSION[extensionOf(filename)] || "application/octet-stream";
}

function errorMessageOf(errorBody: string, status: number): string {
  try {
    const parsed = JSON.parse(errorBody);
    if (typeof parsed.error === "string") return parsed.error;
    if (parsed.error?.message) {
      return parsed.error.code ? `${parsed.error.code}: ${parsed.error.message}` : parsed.error.message;
    }
    return parsed.message ?? errorBody;
  } catch {
    return errorBody || `HTTP ${status}`;
  }
}

export class ZernioApiClient {
  private readonly baseUrl: string;
  private readonly apiKey: string;

  constructor(apiKey: string, baseUrl: string = DEFAULT_API_BASE_URL) {
    this.apiKey = apiKey;
    this.baseUrl = baseUrl.replace(/\/$/, "");
    if (!this.baseUrl.endsWith("/v2")) {
      throw new ValidationError(
        ADAPTER_NAME,
        `baseUrl must be the Zernio API v2 base URL, ending in /v2 (default ${DEFAULT_API_BASE_URL}). Got "${baseUrl}": drop a 0.x override such as ZERNIO_API_BASE_URL=https://zernio.com/api.`,
      );
    }
  }

  async getAccount(accountId: string): Promise<{ id: string; platform: string }> {
    return this.request<{ id: string; platform: string }>({
      method: "GET",
      path: `/accounts/${encodeURIComponent(accountId)}`,
    });
  }

  async sendMessage(body: ZernioSendMessageBody): Promise<ZernioSentMessage> {
    return this.request<ZernioSentMessage>({ method: "POST", path: "/messages", body, idempotent: true });
  }

  async sendInteractive({ conversationId, interactive, replyTo }: {
    conversationId: string;
    interactive: WhatsAppInteractive;
    replyTo?: string;
  }): Promise<ZernioSentMessage> {
    return this.sendMessage({ conversationId, interactive, ...(replyTo ? { replyTo } : {}) });
  }

  async sendLocation(conversationId: string, location: WhatsAppLocation): Promise<ZernioSentMessage> {
    return this.sendMessage({ conversationId, location });
  }

  async sendContacts(conversationId: string, contacts: WhatsAppContact[]): Promise<ZernioSentMessage> {
    return this.sendMessage({ conversationId, contacts });
  }

  async sendTemplate(conversationId: string, template: WhatsAppTemplate): Promise<ZernioSentMessage> {
    return this.sendMessage({ conversationId, template: { elements: [template] } });
  }

  async reply({ conversationId, replyTo, message }: {
    conversationId: string;
    replyTo: string;
    message: string;
  }): Promise<ZernioSentMessage> {
    return this.sendMessage({ conversationId, message, replyTo });
  }

  async editMessage({ conversationId, messageId, text, replyMarkup }: {
    conversationId: string;
    messageId: string;
    text?: string;
    replyMarkup?: unknown;
  }): Promise<{ id: string; conversationId: string }> {
    return this.request({
      method: "PATCH",
      path: messagePath(conversationId, messageId),
      body: { ...(text !== undefined ? { text } : {}), ...(replyMarkup !== undefined ? { replyMarkup } : {}) },
    });
  }

  async fetchMessages(
    conversationId: string,
    options?: { limit?: number; cursor?: string; sort?: "sent-asc" | "sent-desc" },
  ): Promise<ZernioMessageListResponse> {
    const params = new URLSearchParams();
    if (options?.limit != null) params.set("limit", String(options.limit));
    if (options?.cursor) params.set("cursor", options.cursor);
    if (options?.sort) params.set("sort", options.sort);
    const query = params.toString();
    return this.request<ZernioMessageListResponse>({
      method: "GET",
      path: `/conversations/${encodeURIComponent(conversationId)}/messages${query ? `?${query}` : ""}`,
    });
  }

  async fetchConversation(conversationId: string): Promise<ZernioConversation> {
    return this.request<ZernioConversation>({
      method: "GET",
      path: `/conversations/${encodeURIComponent(conversationId)}`,
    });
  }

  async listConversations(params?: {
    limit?: number;
    cursor?: string;
    status?: string;
    platform?: string;
    accountId?: string;
    profileId?: string;
  }): Promise<ZernioConversationListResponse> {
    const searchParams = new URLSearchParams();
    if (params?.limit) searchParams.set("limit", String(params.limit));
    if (params?.cursor) searchParams.set("cursor", params.cursor);
    if (params?.status) searchParams.set("status", params.status);
    if (params?.platform) searchParams.set("platform", params.platform);
    if (params?.accountId) searchParams.set("accountId", params.accountId);
    if (params?.profileId) searchParams.set("profileId", params.profileId);

    const query = searchParams.toString();
    return this.request<ZernioConversationListResponse>({
      method: "GET",
      path: `/conversations${query ? `?${query}` : ""}`,
    });
  }

  async sendTyping(conversationId: string): Promise<boolean> {
    const res = await this.request<{ sent: boolean }>({
      method: "POST",
      path: `/conversations/${encodeURIComponent(conversationId)}/typing-indicators`,
    });
    return res.sent;
  }

  async deleteMessage(conversationId: string, messageId: string): Promise<void> {
    await this.request({ method: "DELETE", path: messagePath(conversationId, messageId) });
  }

  async addReaction({ conversationId, messageId, emoji }: {
    conversationId: string;
    messageId: string;
    emoji: string;
  }): Promise<void> {
    await this.request({
      method: "POST",
      path: `${messagePath(conversationId, messageId)}/reactions`,
      body: { emoji },
    });
  }

  async removeReaction(conversationId: string, messageId: string): Promise<void> {
    await this.request({ method: "DELETE", path: `${messagePath(conversationId, messageId)}/reactions` });
  }

  async uploadMedia(
    data: Buffer | ArrayBuffer | Blob,
    mimeType?: string,
    filename?: string,
  ): Promise<{ url: string; mediaId: string; attachmentType: "image" | "video" | "audio" | "file" }> {
    const contentType = uploadContentTypeOf({ data, mimeType, filename });
    const file = data instanceof Blob ? data : new Blob([data], { type: contentType });
    const upload = await this.request<{ id: string; uploadUrl: string }>({
      method: "POST",
      path: "/media/uploads",
      body: { filename: filename || `upload.${contentType.split("/")[1] || "bin"}`, contentType, size: file.size },
      idempotent: true,
    });
    await this.putFile({ uploadUrl: upload.uploadUrl, file, contentType });
    const completed = await this.request<{ id: string; url: string }>({
      method: "POST",
      path: `/media/uploads/${encodeURIComponent(upload.id)}/complete`,
    });
    return { url: completed.url, mediaId: completed.id, attachmentType: attachmentTypeOf(contentType) };
  }

  private async putFile({ uploadUrl, file, contentType }: { uploadUrl: string; file: Blob; contentType: string }): Promise<void> {
    let response: Response;
    try {
      response = await fetch(uploadUrl, { method: "PUT", headers: { "Content-Type": contentType }, body: file });
    } catch (error) {
      throw new NetworkError(ADAPTER_NAME, "Media upload request failed", error instanceof Error ? error : undefined);
    }
    if (!response.ok) {
      const errorBody = await response.text().catch(() => "");
      throw new NetworkError(ADAPTER_NAME, `Media upload failed: HTTP ${response.status} ${errorBody}`.trim());
    }
  }

  private async request<T>({ method, path, body, idempotent }: ApiRequest): Promise<T> {
    const headers: Record<string, string> = {
      Authorization: `Bearer ${this.apiKey}`,
      "User-Agent": USER_AGENT,
    };
    if (body !== undefined) headers["Content-Type"] = "application/json";
    if (idempotent) headers["Idempotency-Key"] = randomUUID();

    let response: Response;
    try {
      response = await fetch(`${this.baseUrl}${path}`, {
        method,
        headers,
        body: body !== undefined ? JSON.stringify(body) : undefined,
      });
    } catch (error) {
      throw new NetworkError(
        ADAPTER_NAME,
        `Request to ${method} ${path} failed`,
        error instanceof Error ? error : undefined,
      );
    }

    if (!response.ok) {
      const errorMessage = errorMessageOf(await response.text().catch(() => ""), response.status);

      switch (response.status) {
        case 401:
          throw new AuthenticationError(ADAPTER_NAME, errorMessage);
        case 403:
          throw new PermissionError(ADAPTER_NAME, errorMessage);
        case 404:
          throw new ResourceNotFoundError(ADAPTER_NAME, "resource", path);
        case 429: {
          const retryAfter = response.headers.get("retry-after");
          throw new AdapterRateLimitError(
            ADAPTER_NAME,
            retryAfter ? parseInt(retryAfter, 10) : undefined,
          );
        }
        default:
          throw new NetworkError(ADAPTER_NAME, `${method} ${path}: ${errorMessage}`);
      }
    }

    return response.json() as Promise<T>;
  }
}
