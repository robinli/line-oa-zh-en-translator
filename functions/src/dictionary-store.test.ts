import {expect, it} from "vitest";
import {CachedDictionaryStore, DICTIONARY_CACHE_TTL_MS, DictionaryServiceError, withDictionary} from "./dictionary-store.js";
import {compileDictionary, DictionaryConfigurationError, DICTIONARY_META_ID, type DictionaryDocument} from "./dictionary-schema.js";
import {DEFAULT_DICTIONARY_DOCUMENTS} from "./dictionary-defaults.js";
import {planDictionaryChange} from "./dictionary-admin.js";
import {DeadlineScope} from "./translation-deadline.js";
const seed = () => structuredClone(DEFAULT_DICTIONARY_DOCUMENTS);
const version = (revision: number) => seed().map(doc => doc.id === DICTIONARY_META_ID ? {...doc, data: {...doc.data as object, revision}} : doc);

it("initializes exactly 28 entries plus metadata and preserves existing data", () => {
  const docs = planDictionaryChange([], {kind: "init"}), snapshot = compileDictionary(docs);
  expect(snapshot.entries).toHaveLength(28);
  expect(snapshot.entries.filter(entry => entry.kind === "name")).toHaveLength(10);
  expect(snapshot.entries.filter(entry => entry.kind === "trade")).toHaveLength(15);
  expect(() => planDictionaryChange(docs, {kind: "init"})).toThrow("refuses to overwrite");
  expect(Object.isFrozen(snapshot.entries[0])).toBe(true);
});
it("rejects incomplete, conflicting or executable configuration as a whole", () => {
  const invalid: DictionaryDocument[][] = [[], seed().slice(1), [...seed(), {id: "unknown", data: {kind: "regex", enabled: true, modes: ["zh-en"], regex: ".*"}}],
    seed().map(doc => doc.id === "name-wei" ? {...doc, data: {kind: "name", text: "Wei", enabled: true, modes: ["zh-vi"]}} : doc),
    seed().map(doc => doc.id === "name-wei" ? {...doc, data: {kind: "name", text: "Fuconn", enabled: true, modes: ["zh-en"]}} : doc),
    seed().map(doc => doc.id === "name-wei" ? {...doc, data: {kind: "name", text: "bad\nterm", enabled: true, modes: ["zh-en"]}} : doc)];
  for (const docs of invalid) expect(() => compileDictionary(docs)).toThrow(DictionaryConfigurationError);
});
it("distinguishes missing configuration from deliberate empty or entirely disabled data", () => {
  const empty = compileDictionary([{id: DICTIONARY_META_ID, data: {schemaVersion: 1, state: "ready", revision: 2, entryCount: 0}}]);
  expect(empty.entries).toEqual([]);
  const disabled = seed().map(doc => doc.id === DICTIONARY_META_ID ? doc : {...doc, data: {...doc.data as object, enabled: false}});
  expect(compileDictionary(disabled).entries.every(entry => !entry.enabled)).toBe(true);
  expect(() => compileDictionary([])).toThrow();
});
it("plans checked updates and disable without changing other words, rejecting stale revisions", () => {
  const docs = seed(), original = JSON.stringify(docs);
  const changed = planDictionaryChange(docs, {kind: "put", id: "mapping-newco", data: {kind: "mapping", modes: ["zh-en"], enabled: true, en: "Newco", zh: "新科"}}, 1);
  expect(compileDictionary(changed)).toMatchObject({revision: 2, entries: expect.any(Array)});
  expect(compileDictionary(changed).entries).toHaveLength(29);
  const stopped = planDictionaryChange(changed, {kind: "disable", id: "mapping-fuconn"}, 2);
  expect(compileDictionary(stopped).entries.find(entry => entry.id === "mapping-fuconn")?.enabled).toBe(false);
  expect(() => planDictionaryChange(stopped, {kind: "disable", id: "mapping-newco"}, 2)).toThrow("revision changed");
  expect(JSON.stringify(docs)).toBe(original);
});
it("rejects overlapping optional punctuation local rules instead of depending on document order", () => {
  expect(() => planDictionaryChange(seed(), {kind: "put", id: "local-fine-exclamation", data: {kind: "local", modes: ["zh-en"], enabled: true, source: "Fine!", target: "另一個結果", sourceLanguage: "en", targetLanguage: "zh-TW"}}, 1)).toThrow();
});
it("uses a one-hour on-demand cache, refreshes at the exact boundary and never serves expired data on failure", async () => {
  let now = 0, reads = 0, documents = seed(), failing = false;
  const store = new CachedDictionaryStore(async () => {reads++; if (failing) throw Error("offline"); return documents;}, () => now);
  const initial = await store.get();
  now = DICTIONARY_CACHE_TTL_MS - 1; documents = version(2);
  expect(await store.get()).toBe(initial); expect(reads).toBe(1);
  now++; expect((await store.get()).revision).toBe(2); expect(reads).toBe(2);
  now += DICTIONARY_CACHE_TTL_MS; failing = true;
  await expect(store.get()).rejects.toBeInstanceOf(DictionaryServiceError);
  await expect(store.get()).rejects.toBeInstanceOf(DictionaryServiceError);
  failing = false; documents = version(3); expect((await store.get()).revision).toBe(3);
  expect(reads).toBe(5);
});
it("does not let an older concurrent refresh replace a newer snapshot", async () => {
  const pending: Array<(docs: readonly DictionaryDocument[]) => void> = [];
  const store = new CachedDictionaryStore(() => new Promise(resolve => pending.push(resolve)), () => 0);
  const first = store.get(), second = store.get();
  pending[1]!(version(3)); const newer = await second;
  pending[0]!(version(2)); expect(await first).toBe(newer);
  expect(await store.get()).toBe(newer);
});
it("rejects data changes without a revision update and recovers with a valid revision", async () => {
  let now = 0, docs = seed();
  const store = new CachedDictionaryStore(async () => docs, () => now);
  await store.get(); now = DICTIONARY_CACHE_TTL_MS;
  docs = docs.map(doc => doc.id === "name-wei" ? {...doc, data: {...doc.data as object, enabled: false}} : doc);
  await expect(store.get()).rejects.toThrow(DictionaryServiceError);
  docs = docs.map(doc => doc.id === DICTIONARY_META_ID ? {...doc, data: {...doc.data as object, revision: 2}} : doc);
  expect((await store.get()).revision).toBe(2);
});
it("a timed-out load never publishes late data to the shared cache", async () => {
  let release: ((docs: readonly DictionaryDocument[]) => void) | undefined, reads = 0;
  const store = new CachedDictionaryStore(async () => {reads++; if (reads === 1) return new Promise(resolve => {release = resolve;}); return version(2);});
  await expect(new DeadlineScope(Date.now() + 15).run(() => store.get())).rejects.toThrow();
  release!(version(1)); await new Promise(resolve => setTimeout(resolve, 5));
  expect((await store.get()).revision).toBe(2); expect(reads).toBe(2);
});
it("an explicit expired deadline stops both cold and warm calls before the downstream translator", async () => {
  let reads = 0, downstream = 0;
  const store = new CachedDictionaryStore(async () => {reads++; return seed();});
  await expect(store.get(Date.now() - 1)).rejects.toThrow(DictionaryServiceError); expect(reads).toBe(0);
  await store.get(); expect(reads).toBe(1);
  const translator = withDictionary({translate: async () => {downstream++; return "too late";}}, store);
  await expect(translator.translate("Fine", "en", "zh-TW", {deadlineAtMs: Date.now() - 1})).rejects.toThrow(DictionaryServiceError);
  expect(reads).toBe(1); expect(downstream).toBe(0);
});
it("pins a single trusted snapshot for the whole call and replaces untrusted supplied context", async () => {
  const first = compileDictionary(seed()), second = compileDictionary(version(2));
  let current = first, calls = 0;
  const translator = withDictionary({translate: async (_text, _source, _target, context) => {
    expect(context?.dictionarySnapshot).toBe(first); current = second;
    await Promise.resolve(); expect(context?.dictionarySnapshot).toBe(first); return "done";
  }}, {get: async () => {calls++; return current;}});
  expect(await translator.translate("source", "en", "zh-TW", {dictionarySnapshot: second})).toBe("done"); expect(calls).toBe(1);
});
