import type { ZernioApiClient } from "./api-client.js";
import type {
  ZernioCommentAuthor, ZernioRestMessage, ZernioWebhookMetadata,
} from "./types.js";

interface MessageData {
  object: ZernioRestMessage & { accountId: string; conversationId: string };
  conversation?: { id: string };
  zernioMessageId?: string;
  metadata?: ZernioWebhookMetadata;
}

interface CommentData {
  object: {
    id: string;
    platformCommentId: string;
    platform: string;
    message: string;
    createdTime: string;
    from: ZernioCommentAuthor;
  };
  post: { id: string | null; platformPostId: string };
}

interface ReactionData {
  object: {
    id: string;
    accountId: string;
    conversationId: string;
    messageId: string;
    emoji: string;
    action: "added" | "removed";
    senderId: string;
    senderName: string | null;
  };
}

export type ResourceWebhook = {
  id: string;
  apiVersion: 2;
  dataTruncated?: boolean;
  test?: boolean;
} & (
  | { type: "message.received"; data: MessageData }
  | { type: "comment.received"; data: CommentData }
  | { type: "reaction.received"; data: ReactionData }
);

export function commentOf({ object, post }: CommentData) {
  // The comment resource address is account:platformPost:platformComment.
  // Each component is URI-encoded independently, including embedded colons.
  const parts = object.id.split(":");
  if (parts.length !== 3) return;
  let accountId: string;
  try {
    accountId = decodeURIComponent(parts[0]);
  } catch {
    return;
  }
  if (!accountId || !post || !object.platformCommentId || typeof object.from?.id !== "string") return;
  return {
    accountId,
    comment: {
      id: object.platformCommentId,
      postId: post.id,
      platformPostId: post.platformPostId,
      platform: object.platform,
      author: object.from,
      text: object.message,
      createdAt: object.createdTime,
    },
  };
}

// Bound recovery work on the webhook request. A missing message can be retried
// without claiming the event or passing an ID-only object to a bot.
export async function recoverMessage(api: ZernioApiClient, ref: MessageData["object"]) {
  let cursor: string | undefined;
  for (let page = 0; page < 3; page++) {
    const { data, pagination } = await api.fetchMessages(ref.conversationId, {
      sort: "sent-desc", limit: 100, cursor,
    });
    const match = data.find((message) => message.id === ref.id &&
      (!message.accountId || message.accountId === ref.accountId) &&
      (!message.conversationId || message.conversationId === ref.conversationId));
    if (match) return { ...match, conversationId: ref.conversationId };
    if (!pagination?.hasMore || !pagination.nextCursor || cursor === pagination.nextCursor) break;
    cursor = pagination.nextCursor;
  }
}
