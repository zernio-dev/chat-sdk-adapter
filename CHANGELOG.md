# Changelog

## 1.0.0 (2026-12-07)

The adapter now uses the [Zernio API v2](https://zernio.com/openapi-v2.json) (`https://api.zernio.com/v2`). The Chat SDK adapter methods (`postMessage`, `editMessage`, `deleteMessage`, `fetchMessages`, `fetchThread`, `startTyping`, `addReaction`, `removeReaction`, `stream`, `openDM`, `openConversation`) keep their signatures. The exported `ZernioApiClient` changes, so this is a major release.

### Breaking changes

- `baseUrl` and `ZERNIO_API_BASE_URL` are now the v2 base URL, default `https://api.zernio.com/v2`. Drop an old `https://zernio.com/api` override.
- `ZernioApiClient` calls take no `accountId` (v2 resolves the account from the conversation):
  - `sendMessage(body)` takes `{ conversationId, ...content }` or `{ accountId, to, ...content }` and returns the v2 `SentMessage` (`conversationId`, `messageId`, ...).
  - `editMessage({ conversationId, messageId, text, replyMarkup })`, `addReaction({ conversationId, messageId, emoji })`, `sendInteractive({ conversationId, interactive, replyTo })`, `reply({ conversationId, replyTo, message })`.
  - `sendLocation`, `sendContacts`, `sendTemplate`, `fetchConversation`, `sendTyping`, `deleteMessage` and `removeReaction` drop their `accountId` argument.
  - `fetchMessages(conversationId, { limit, cursor, sort })` takes `sort: "sent-asc" | "sent-desc"` (was `sortOrder: "asc" | "desc"`) and returns `{ data, pagination, sortApplied }` (was `{ messages, ... }`).
  - `fetchConversation` returns the conversation itself (v2 has no `data` wrapper).
  - `createConversation` is removed: call `sendMessage({ accountId, to, ... })`. The types `ZernioCreateConversationBody` and `ZernioCreateConversationData` are removed.
- `ZernioSendMessageBody.isVoiceNote` is now `voiceNote`, the v2 field name, and `attachmentType` no longer takes `"sticker"` (v2 refuses it there).
- A thread opened with `openDM("{accountId}:{recipient}")` now sends every post with v2 `accountId` and `to`, so the recipient must be what v2 accepts in `to`: a phone number in international format, an email address, a Slack member id or an X user id. Telegram, Instagram, Facebook and Bluesky recipients are refused (v2 does not start conversations there), and outside WhatsApp such a post carries text only (SMS also media). Stored `openDM` threads on those platforms stop working; use the conversation id instead.
- Message ids from `fetchMessages` are the platform message ids that v2 returns in `id`; edits, deletes and reactions take the same id.

### Added

- `User-Agent: chat-sdk-adapter/<version>` on every request.
- A fresh `Idempotency-Key` on every send, as v2 requires on `POST /messages`.
- v2 errors (`{ error: { code, message } }`) surface as `code: message` in the thrown error.
- Exports `DEFAULT_API_BASE_URL` and the types `ZernioSendTarget`, `ZernioSentMessage`, `ZernioMessageContent`.

### Still on v1

- `uploadMedia` posts multipart to `https://zernio.com/api/v1/media/upload-direct`: v2 has no multipart upload operation yet.
