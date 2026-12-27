# Changelog

## 1.1.0 (2026-12-27)

### Added

- Receive v2 message, comment and reaction webhooks with Standard Webhooks verification and a five-minute timestamp tolerance. Legacy Zernio and Late signatures still work.
- Suppress duplicate deliveries through Chat SDK state and retrieve signed, truncated messages from conversation history.

### Fixed

- Native posts now use `zernio:{accountId}:comment:{platformPostId}` in both webhook formats. An empty or null Zernio post ID falls back to the platform ID. If neither ID is available, the comment still reaches its original legacy thread. State from a shared thread cannot be split automatically. Threads with a Zernio post ID keep their existing key.
- Accept empty comment author IDs and reject `thread.post()` on comment threads before sending anything. Use the comments API to reply.
- Support Chat 4.x releases that lack a runtime `Message` class or atomic state inserts.
- Pass the adapter to Chat SDK so `onReaction` handlers receive both additions and removals.

## 1.0.1 (2026-12-11)

### Fixed

- `uploadMedia` now uses the Zernio API v2, like every other call: `POST /media/uploads`, a `PUT` of the bytes to the presigned `uploadUrl`, then `POST /media/uploads/{uploadId}/complete`. It follows `baseUrl` and no longer calls `https://zernio.com/api/v1/media/upload-direct`. It returns the upload id as `mediaId`.
- `uploadMedia(data, mimeType, filename)` takes the file name as an optional third argument, and the adapter passes each file's `filename`. The upload keeps that name, and a file without `mimeType` gets its type from the extension (`report.pdf` is `application/pdf`).
- The content type is sent without parameters and in lower case (`audio/ogg; codecs=opus` is sent as `audio/ogg`), as v1 did. It must be one that v2 accepts (images, video, audio, PDF and subtitles); another type answers 400 before any bytes are sent.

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
- `ZernioSendMessageBody.isVoiceNote` is now `voiceNote`, the v2 field name.
- A thread opened with `openDM("{accountId}:{recipient}")` now reads the account's platform once (`GET /accounts/{accountId}`) and sends every post as a v2 conversation start: `accountId` with `to` (a phone number in international format, an email address, a Slack member id or an X user id) or with `toUsername` (a Bluesky handle, or an X username). On those threads:
  - WhatsApp takes every field.
  - SMS takes text and up to 10 files, sent as `mediaUrls`.
  - Every other platform takes text only: a file, buttons, quick replies, a template or an interactive message throws a `ValidationError` naming the field, before anything is uploaded or sent.
  - Telegram, Instagram, Facebook, Reddit and other platforms where v2 cannot start a conversation throw a `ValidationError`. Stored `openDM` threads on them stop working; use the thread of the conversation id instead.
- `baseUrl` that does not end in `/v2` (such as a leftover `ZERNIO_API_BASE_URL=https://zernio.com/api`) throws a `ValidationError` when the adapter or client is created.
- `fetchMessages` on the adapter sends `limit` within 1 to 100, the v2 page range (v2 answers 400 outside it).
- Message ids from `fetchMessages` are the platform message ids that v2 returns in `id`; edits, deletes and reactions take the same id.

### Added

- `User-Agent: chat-sdk-adapter/<version>` on every request.
- A fresh `Idempotency-Key` on every send, as v2 requires on `POST /messages`.
- v2 errors (`{ error: { code, message } }`) surface as `code: message` in the thrown error.
- Exports `DEFAULT_API_BASE_URL` and the types `ZernioSendTarget`, `ZernioSentMessage`, `ZernioMessageContent`.

### Still on v1

- `uploadMedia` posts multipart to `https://zernio.com/api/v1/media/upload-direct`: v2 has no multipart upload operation yet. That URL is fixed and ignores `baseUrl` (0.x used `${baseUrl}/v1/media/upload-direct`), so with a staging or proxy `baseUrl` uploads still go to production.
