import { ValidationError } from "@chat-adapter/shared";
import type { ZernioMessageContent, ZernioSendTarget } from "./types.js";

const PLATFORMS_THAT_START_CONVERSATIONS = new Set([
  "whatsapp",
  "sms",
  "rcs",
  "imessage",
  "twitter",
  "bluesky",
  "slack",
  "google",
  "microsoft",
  "imap",
]);

const FIELDS_ONLY_IN_A_CONVERSATION = [
  "attachmentUrl",
  "quickReplies",
  "buttons",
  "template",
  "interactive",
] as const satisfies ReadonlyArray<keyof ZernioMessageContent>;

const X_USER_ID = /^\d+$/;

export function recipientTargetOf({ platform, accountId, recipient }: {
  platform: string;
  accountId: string;
  recipient: string;
}): ZernioSendTarget {
  if (!PLATFORMS_THAT_START_CONVERSATIONS.has(platform)) {
    throw new ValidationError(
      "zernio",
      `Zernio API v2 cannot start a ${platform} conversation from a recipient. Use the thread of an existing conversation id instead of openDM.`,
    );
  }
  if (platform === "bluesky") return { accountId, toUsername: recipient };
  if (platform === "twitter" && !X_USER_ID.test(recipient)) return { accountId, toUsername: recipient };
  return { accountId, to: recipient };
}

export function sendsFilesAsMediaUrls(platform: string): boolean {
  return platform === "sms";
}

const MAX_MEDIA_URLS = 10;

function refusedFieldOf({ platform, content, fileCount }: {
  platform: string;
  content: ZernioMessageContent;
  fileCount: number;
}): string | undefined {
  if (sendsFilesAsMediaUrls(platform) && fileCount > MAX_MEDIA_URLS) return "mediaUrls";
  if (!sendsFilesAsMediaUrls(platform) && fileCount > 0) return "attachmentUrl";
  return FIELDS_ONLY_IN_A_CONVERSATION.find((field) => content[field] !== undefined);
}

export function assertRecipientSendFields({ platform, content, fileCount }: {
  platform: string;
  content: ZernioMessageContent;
  fileCount: number;
}): void {
  if (platform === "whatsapp") return;
  const refused = refusedFieldOf({ platform, content, fileCount });
  if (!refused) return;
  const allowed = sendsFilesAsMediaUrls(platform) ? `text and up to ${MAX_MEDIA_URLS} files (mediaUrls)` : "text only";
  throw new ValidationError(
    "zernio",
    `${refused} cannot be sent on a ${platform} openDM thread: Zernio API v2 starts a ${platform} conversation with ${allowed}. Post it on the thread of the conversation id instead.`,
  );
}
