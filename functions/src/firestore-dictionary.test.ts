import {expect, it, vi} from "vitest";
import {createTranslator, createVietnameseTranslator} from "./translator-factory.js";
import {compileDictionary, DICTIONARY_META_ID, type DictionaryDocument} from "./dictionary-schema.js";
import {DEFAULT_DICTIONARY_DOCUMENTS} from "./dictionary-defaults.js";
import {CachedDictionaryStore, DICTIONARY_CACHE_TTL_MS, DictionaryServiceError} from "./dictionary-store.js";
import {planDictionaryChange} from "./dictionary-admin.js";
import {createDictionaryTransport} from "./translation-dictionary.js";
import {createLiteralManifest} from "./nmt-literal-policy.js";
import {createNmtTransport} from "./nmt-transport-codec.js";
import {createVietnameseLiteralManifest} from "./vietnamese-literal-policy.js";
import {SolResponsesClient, SOL_MODEL} from "./sol-responses-client.js";
import {NMT_TEST_PROJECT} from "./nmt-isolation.js";
import type {ControlledNmtRequest} from "./nmt-isolation.js";
import type {NmtResponse} from "./nmt-controlled-client.js";
const seed = () => structuredClone(DEFAULT_DICTIONARY_DOCUMENTS);
const context = (docs = seed()) => ({dictionarySnapshot: compileDictionary(docs)});
const stopped = (id: string) => planDictionaryChange(seed(), {kind: "disable", id}, 1);
const make = (documents: readonly DictionaryDocument[], output = "普通翻譯") => {
  let docs = documents, now = 0;
  const send = vi.fn(async (_request: ControlledNmtRequest) => [{translations: [{translatedText: output}]}] as [NmtResponse]);
  const store = new CachedDictionaryStore(async () => docs, () => now);
  const translator = createTranslator({projectId: NMT_TEST_PROJECT, engine: "nmt-direct", protectedNames: "StaticName", location: "global", model: "unused", dictionary: store,
    nmtDirect: {profile: "nmt-direct-v1", client: {translateText: send}}});
  return {translator, send, replace: (next: readonly DictionaryDocument[]) => {docs = next; now += DICTIONARY_CACHE_TTL_MS;}};
};

it("activates added mappings and applies disable at TTL without rebuilding a translator", async () => {
  const s = make(seed());
  expect(await s.translator.translate("Fuconn", "en", "zh-TW")).toBe("阜康"); expect(s.send).not.toHaveBeenCalled();
  const newDocs = planDictionaryChange(seed(), {kind: "put", id: "mapping-newco", data: {kind: "mapping", enabled: true, modes: ["zh-en"], en: "Newco", zh: "新科"}}, 1);
  s.replace(newDocs); expect(await s.translator.translate("新科", "zh-TW", "en")).toBe("Newco");
  s.replace(planDictionaryChange(newDocs, {kind: "disable", id: "mapping-fuconn"}, 2));
  expect(await s.translator.translate("Fuconn", "en", "zh-TW")).toBe("普通翻譯");
  expect(s.send).toHaveBeenCalledOnce(); expect(s.send.mock.calls[0]![0]).toMatchObject({contents: ["Fuconn"], mimeType: "text/plain"});
});
it("uses Firestore names and trade terms, ignoring legacy configured names and disabled words", () => {
  const docs = planDictionaryChange(stopped("name-wei"), {kind: "disable", id: "trade-fob"}, 2);
  const manifest = createLiteralManifest("Wei StaticName Alex FOB CIF", ["StaticName"], context(docs));
  expect(manifest.occurrences.map(item => item.value)).toEqual(["Alex", "CIF"]);
});
it("matches the longest mapping in the current source language regardless of target length", () => {
  let docs = planDictionaryChange(seed(), {kind: "put", id: "mapping-acme", data: {kind: "mapping", enabled: true, modes: ["zh-en"], en: "Acme", zh: "非常長的公司中文名稱"}}, 1);
  docs = planDictionaryChange(docs, {kind: "put", id: "mapping-acme-co", data: {kind: "mapping", enabled: true, modes: ["zh-en"], en: "Acme Co", zh: "甲"}}, 2);
  const wire = createDictionaryTransport("Acme Co", "en", "zh-TW", [], context(docs)).wire;
  expect(wire.localResult().text).toBe("甲");
});
it("all-disabled and valid empty dictionaries do not fall back to built-in words", async () => {
  const allDisabled = seed().map(doc => doc.id === DICTIONARY_META_ID ? doc : {...doc, data: {...doc.data as object, enabled: false}});
  const empty = [{id: DICTIONARY_META_ID, data: {schemaVersion: 1, state: "ready", revision: 1, entryCount: 0}}];
  for (const docs of [allDisabled, empty]) {
    const s = make(docs);
    expect(await s.translator.translate("Fuconn", "en", "zh-TW")).toBe("普通翻譯");
    expect(await s.translator.translate("Fine", "en", "zh-TW")).toBe("普通翻譯");
    expect(createLiteralManifest("Wei FOB mít color", ["Wei"], context(docs)).occurrences).toEqual([]);
  }
});
it("missing or corrupt dictionaries stop before any NMT call", async () => {
  for (const docs of [[], seed().slice(1)]) {
    const s = make(docs); await expect(s.translator.translate("Fuconn", "en", "zh-TW")).rejects.toBeInstanceOf(DictionaryServiceError);
    expect(s.send).not.toHaveBeenCalled();
  }
});
it("updates the exact local phrase as data and leaves question variants on NMT", async () => {
  const docs = planDictionaryChange(seed(), {kind: "put", id: "local-fine", data: {kind: "local", enabled: true, modes: ["zh-en"], source: "Fine", target: "沒問題。", sourceLanguage: "en", targetLanguage: "zh-TW"}}, 1);
  const s = make(docs);
  expect(await s.translator.translate(" FINE! ", "en", "zh-TW")).toBe("沒問題。"); expect(s.send).not.toHaveBeenCalled();
  expect(await s.translator.translate("Fine?", "en", "zh-TW")).toBe("普通翻譯"); expect(s.send).toHaveBeenCalledOnce();
});
it("phrase collection, whitespace restore and count validation share the captured snapshot", () => {
  const docs = planDictionaryChange(seed(), {kind: "put", id: "phrase-mit-color", data: {kind: "phrase", enabled: true, modes: ["zh-en", "zh-vi"], text: "special blend"}}, 1);
  const wire = createNmtTransport(createLiteralManifest("Use special  blend and special blends.", [], context(docs)));
  expect(wire.decode(wire.contents[0]!.replace(">special  blend</span>", ">special blend</span>").replace("and special blends.", "和其他混合物。")).text).toBe("Use special  blend 和其他混合物。");
  expect(() => wire.decode(wire.contents[0]!.replace("and special blends.", "and special blend."))).toThrow();
  expect(createLiteralManifest("mít color", [], context(docs)).occurrences).toEqual([]);
  expect(createLiteralManifest("special blend", [], context(stopped("phrase-mit-color"))).occurrences).toEqual([]);
});
it("does not relax whitespace inside a merged explicit literal containing a phrase", () => {
  const text = "special  blend whole";
  const docs = planDictionaryChange(seed(), {kind: "put", id: "phrase-special", data: {kind: "phrase", enabled: true, modes: ["zh-en"], text: "special blend"}}, 1);
  const wire = createNmtTransport(createLiteralManifest(text, [], {...context(docs), copyExactRanges: [{start: 0, length: text.length}]}));
  expect(() => wire.decode(wire.contents[0]!.replace("special  blend", "special blend"))).toThrow();
});
it("does not relax phrase whitespace when merged with an exact trade term", () => {
  let docs = planDictionaryChange(seed(), {kind: "put", id: "trade-foo", data: {kind: "trade", enabled: true, modes: ["zh-en"], text: "foo  bar"}}, 1);
  docs = planDictionaryChange(docs, {kind: "put", id: "phrase-foo", data: {kind: "phrase", enabled: true, modes: ["zh-en"], text: "foo bar baz"}}, 2);
  const wire = createNmtTransport(createLiteralManifest("foo  bar baz", [], context(docs)));
  expect(wire.decode(wire.contents[0]!).text).toBe("foo  bar baz");
  expect(() => wire.decode(wire.contents[0]!.replace("foo  bar baz", "foo bar baz"))).toThrow();
});
it("Vietnamese loads only applicable phrases and supports data-only phrase disable", async () => {
  const manifest = createVietnameseLiteralManifest("Alex FOB Fuconn mít color", context());
  expect(manifest.occurrences.map(item => item.value)).toEqual(["mít color"]);
  expect(createVietnameseLiteralManifest("mít color", context(stopped("phrase-mit-color"))).occurrences).toEqual([]);
  const send = vi.fn(async (request: ControlledNmtRequest) => [{translations: request.contents.map(html => ({translatedText: html.replace("xin chào", "你好").replace("mít  color", "mít color")}))}] as [NmtResponse]);
  const translator = createVietnameseTranslator({projectId: NMT_TEST_PROJECT, client: {translateText: send}, dictionary: {get: async () => compileDictionary(seed())}});
  expect(await translator.translate("mít  color xin chào", "vi", "zh-TW")).toBe("mít  color 你好");
});
it("pins the same snapshot through NMT, review and a rewrite after the provider data changes", async () => {
  const first = compileDictionary(seed());
  let current = first;
  const original = "阜康會確認。", carrier = createDictionaryTransport(original, "zh-TW", "en", [], {dictionarySnapshot: first}).wire.contents[0]!.replace("會確認。", "will confirm.");
  const review = vi.fn(async (...args: unknown[]) => {expect(args[6]).toBe(first); current = compileDictionary(stopped("mapping-fuconn")); return {verdict: "NOT_GOOD" as const, reason: "controlled", usage: {inputTokens: 0, outputTokens: 0, cachedInputTokens: 0, reasoningTokens: 0}};});
  const rewrite = vi.fn(async (_original: string, wire: string) => {expect(wire).toContain(">阜康</span>"); return {translation: carrier, usage: {inputTokens: 0, outputTokens: 0, cachedInputTokens: 0, reasoningTokens: 0}};});
  const translator = createTranslator({projectId: NMT_TEST_PROJECT, engine: "nmt-direct", protectedNames: "", location: "global", model: "unused", dictionary: {get: async () => current},
    nmtDirect: {profile: "nmt-direct-v1", client: {translateText: async () => [{translations: [{translatedText: carrier}]}]}},
    solReview: {client: {review, rewrite}, stages: {begin: async () => {}, finish: async () => {}}}});
  expect(await translator.translate(original, "zh-TW", "en")).toBe("Fuconn will confirm.");
  expect(review).toHaveBeenCalledOnce(); expect(rewrite).toHaveBeenCalledOnce();
});
it("Sol review uses the supplied snapshot instead of the bootstrap mappings", async () => {
  const send = vi.fn<typeof fetch>().mockResolvedValue(Response.json({model: SOL_MODEL, status: "completed", output: [{type: "message", role: "assistant", status: "completed", content: [{type: "output_text", text: '{"verdict":"OK","reason":"正確"}'}]}], usage: {input_tokens: 1, output_tokens: 1}}));
  await new SolResponsesClient("synthetic", send).review("source", "translation", "en", "zh-TW", {status: "not_quoted"}, 1000, compileDictionary(stopped("mapping-fuconn")));
  expect(JSON.parse(send.mock.calls[0]![1]!.body as string).instructions).not.toContain("Fuconn");
});
