import {createHmac} from "node:crypto";
import {expect, it, vi} from "vitest";
import {PausedDatabaseOperationStore, readOnlyConversationSettings, DatabaseWritesPausedError} from "./database-write-pause.js";
import {newSolReviewRecord} from "./sol-review-types.js";
import {processLineWebhook, type WebhookDependencies} from "./webhook.js";
import {ArchiveRedactedError, captureArchiveEvent} from "./conversation-archive.js";
import type {TranslationContext} from "./services.js";

const group = "C" + "a".repeat(32);
const event = (id: string, text = "請確認交期。") => ({type: "message", webhookEventId: id, timestamp: Date.now(), replyToken: "test-token", source: {type: "group", groupId: group, userId: "owner"}, message: {type: "text", id, text}});
it("uses only live memory for provider, Sol, delivery and completion while suppressing repeat events", async () => {
  const store = new PausedDatabaseOperationStore();
  const [session, duplicate] = await Promise.all([store.claim(event("one")), store.claim(event("one"))]);
  expect(duplicate).toBeNull(); expect(session).not.toBeNull();
  await session!.reserveProvider("manual", 7); await expect(session!.reserveProvider("manual", 7)).rejects.toThrow("already_started");
  await session!.providerFinished(20);
  const sol = newSolReviewRecord(); sol.review.status = "started";
  await session!.beginSolStage("review", sol); await expect(session!.beginSolStage("review", sol)).rejects.toThrow("already_started");
  sol.review.status = "succeeded"; sol.verdict = "OK"; sol.finalSource = "nmt"; await session!.finishSolStage("review", sol);
  const line = vi.fn(async () => {}); await session!.deliver(line, "validated");
  await expect(session!.deliver(line, "validated")).rejects.toThrow("already_started");
  await session!.complete(); expect(line).toHaveBeenCalledOnce(); expect(await store.claim(event("one"))).toBeNull();
});
it("retains uncertain sends without an automatic second attempt", async () => {
  const store = new PausedDatabaseOperationStore(), session = (await store.claim(event("unknown")))!;
  const line = vi.fn(async () => {throw Error("timeout");});
  await expect(session.deliver(line, "service_error")).rejects.toThrow(); await session.complete();
  expect(session.deliveryStatus).toBe("delivery_unknown"); expect(await store.claim(event("unknown"))).toBeNull(); expect(line).toHaveBeenCalledOnce();
});
it("does not evict prior or active operation fences when capacity is reached", async () => {
  const store = new PausedDatabaseOperationStore(1); await store.claim(event("one"));
  await expect(store.claim(event("two"))).rejects.toThrow("capacity"); expect(await store.claim(event("one"))).toBeNull();
});
it("bounds unsend memory after operation saturation and blocks in-flight replies if another tombstone cannot be retained", async () => {
  const store = new PausedDatabaseOperationStore(2), active = event("active");
  await store.claim(active); await store.claim(event("other"));
  const unsend = (id: string) => ({type: "unsend", webhookEventId: "unsend-" + id, timestamp: Date.now(), source: {type: "group", groupId: group}, unsend: {messageId: id}});
  await expect(store.claim(unsend("earlier-one"))).rejects.toThrow("capacity");
  await expect(store.claim(unsend("earlier-two"))).rejects.toThrow("capacity");
  expect(() => store.assertReplyAllowed(captureArchiveEvent(active)!)).not.toThrow();
  await expect(store.claim(unsend(active.message.id))).rejects.toMatchObject({reason: "archive_memory_capacity_reached"});
  for (let i = 0; i < 100; i++) await expect(store.claim(unsend("overflow-" + i))).rejects.toMatchObject({reason: "archive_memory_capacity_reached"});
  expect((store as unknown as {redactedMessages: Set<string>}).redactedMessages.size).toBe(2);
  expect(() => store.assertReplyAllowed(captureArchiveEvent(active)!)).toThrow();
  await expect(store.claim(event("new"))).rejects.toMatchObject({reason: "archive_memory_capacity_reached"});
});
it("keeps setting reads and blocks all setting mutation ports", async () => {
  const base = {getSettings: vi.fn(async () => ({textTranslationEnabled: true, audioTranscriptionEnabled: false, translationMode: "zh-to-en" as const})), setModeAndEnabled: vi.fn(), setTextTranslationEnabled: vi.fn(), setAudioTranscriptionEnabled: vi.fn()};
  const store = readOnlyConversationSettings(base); expect((await store.getSettings(group)).textTranslationEnabled).toBe(true);
  await expect(store.setModeAndEnabled(group, "zh-en", "owner")).rejects.toBeInstanceOf(DatabaseWritesPausedError);
  await expect(store.setTextTranslationEnabled(group, false, "owner")).rejects.toBeInstanceOf(DatabaseWritesPausedError);
  await expect(store.setAudioTranscriptionEnabled(group, true, "owner")).rejects.toBeInstanceOf(DatabaseWritesPausedError);
  expect(base.setModeAndEnabled).not.toHaveBeenCalled(); expect(base.setTextTranslationEnabled).not.toHaveBeenCalled(); expect(base.setAudioTranscriptionEnabled).not.toHaveBeenCalled();
});
function fixture() {
  const store = new PausedDatabaseOperationStore(), translate = vi.fn(async (_text: string, _source: string, _target: string, _context?: TranslationContext) => "Please confirm the delivery date.");
  const replier = {replyText: vi.fn(async () => {})}, settings = {getSettings: vi.fn(async () => ({textTranslationEnabled: true, audioTranscriptionEnabled: false, translationMode: "zh-to-en" as const})), setModeAndEnabled: vi.fn(), setTextTranslationEnabled: vi.fn(), setAudioTranscriptionEnabled: vi.fn()};
  const dependencies: WebhookDependencies = {databaseWritesPaused: true, channelSecret: "sign", ownerUserId: "owner", eventOperationStore: store,
    translator: {translate}, replier, settingsStore: readOnlyConversationSettings(settings), failureStore: {save: async () => {}},
    readOnlyArchive: {assertReplyAllowed: vi.fn(async () => {})}, readQuotedOriginal: vi.fn(async () => ({status: "known" as const, text: "既有引用"})),
    transcriber: {transcribe: vi.fn()}, audioContentLoader: {getMessageContent: vi.fn()}, logger: {info: vi.fn(), warn: vi.fn(), error: vi.fn()}};
  const call = (input: unknown) => {const rawBody = Buffer.from(JSON.stringify({events: [input]}));return processLineWebhook({method: "POST", rawBody, signature: createHmac("sha256", "sign").update(rawBody).digest("base64")}, dependencies);};
  return {dependencies, translate, replier, settings, call};
}
it("translates and replies with memory-only control and repeats no side effects", async () => {
  const t = fixture(); await t.call(event("plain")); await t.call(event("plain")); expect(t.translate).toHaveBeenCalledOnce(); expect(t.replier.replyText).toHaveBeenCalledOnce(); expect(t.dependencies.readOnlyArchive!.assertReplyAllowed).toHaveBeenCalledTimes(2);
});
it("reports translation failure as a visible symbol while writes are paused", async () => {
  const t = fixture(); t.translate.mockRejectedValue(Error("provider unavailable")); await t.call(event("fail"));
  expect(t.replier.replyText).toHaveBeenCalledExactlyOnceWith("test-token", "🚧");
});
it("still blocks replies to unsent messages using read-only state", async () => {
  const t = fixture(); vi.mocked(t.dependencies.readOnlyArchive!.assertReplyAllowed!).mockRejectedValue(new ArchiveRedactedError());
  await t.call(event("unsent")); expect(t.replier.replyText).not.toHaveBeenCalled(); expect(t.translate).not.toHaveBeenCalled();
});
it.each(["/中翻英", "/啟用文字翻譯", "/開啟記錄"])("does not pretend to save setting command %s", async text => {
  const t = fixture(); await t.call(event("command", text));
  expect(t.replier.replyText).toHaveBeenCalledExactlyOnceWith("test-token", "🚧 測試期間已暫停資料庫寫入，設定未變更。");
  expect(t.settings.setModeAndEnabled).not.toHaveBeenCalled(); expect(t.translate).not.toHaveBeenCalled();
});
it("reads existing quoted originals without quality-record persistence", async () => {
  const t = fixture(); t.dependencies.solReviewEnabled = true;
  await t.call({...event("quote"), message: {...event("quote").message, quotedMessageId: "prior"}});
  expect(t.dependencies.readQuotedOriginal).toHaveBeenCalledExactlyOnceWith(group, "prior");
  expect(t.translate.mock.calls[0]![3]).toMatchObject({quoteContext: {status: "known", text: "既有引用"}});
});
