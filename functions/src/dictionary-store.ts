import {performance} from "node:perf_hooks";
import type {Firestore} from "firebase-admin/firestore";
import {compileDictionary, DICTIONARY_COLLECTION, DICTIONARY_MAX_ENTRIES, type DictionaryDocument, type DictionarySnapshot} from "./dictionary-schema.js";
import {assertDeadlineActive, deadlineFirestore, remainingTimeout, withinTime} from "./translation-deadline.js";
import type {Translator, TranslationContext} from "./services.js";
export const DICTIONARY_CACHE_TTL_MS = 60 * 60 * 1000;
export class DictionaryServiceError extends Error {
  constructor() {super("Translation dictionary is unavailable."); this.name = "DictionaryServiceError";}
}
export interface DictionaryProvider {get(deadlineAtMs?: number): Promise<DictionarySnapshot>}
export class CachedDictionaryStore implements DictionaryProvider {
  private cached?: {snapshot: DictionarySnapshot; expiresAt: number};
  constructor(private readonly read: () => Promise<readonly DictionaryDocument[]>, private readonly clock = () => performance.now()) {}
  async get(deadlineAtMs?: number): Promise<DictionarySnapshot> {
    assertDeadlineActive(); const start = this.clock();
    try {
      const timeout = remainingTimeout(deadlineAtMs, 4000);
      if (this.cached && start < this.cached.expiresAt) return this.cached.snapshot;
      // No shared promise: each caller retains its own DeadlineScope and cancellation.
      const snapshot = await withinTime(async () => compileDictionary(await this.read()), timeout);
      assertDeadlineActive();
      if (this.cached && snapshot.revision <= this.cached.snapshot.revision) {
        if (snapshot.revision < this.cached.snapshot.revision) {
          if (this.clock() < this.cached.expiresAt) return this.cached.snapshot;
          throw new DictionaryServiceError();
        }
        if (snapshot.fingerprint !== this.cached.snapshot.fingerprint) throw new DictionaryServiceError();
      }
      this.cached = {snapshot, expiresAt: start + DICTIONARY_CACHE_TTL_MS};
      return snapshot;
    } catch {throw new DictionaryServiceError();}
  }
}
export function firestoreDictionaryStore(db: Firestore): CachedDictionaryStore {
  const firestore = deadlineFirestore(db);
  return new CachedDictionaryStore(async () => {
    const snapshot = await firestore.collection(DICTIONARY_COLLECTION).limit(DICTIONARY_MAX_ENTRIES + 2).get();
    return snapshot.docs.map(doc => ({id: doc.id, data: doc.data()}));
  });
}
export function withDictionary(translator: Translator, provider: DictionaryProvider): Translator {
  const invoke = async (text: string, source: string, target: string, context?: TranslationContext) => {
    const dictionarySnapshot = await provider.get(context?.deadlineAtMs);
    const frozenContext = {...context, dictionarySnapshot};
    return translator.translateWithRanges ? translator.translateWithRanges(text, source, target, frozenContext) :
      {text: await translator.translate(text, source, target, frozenContext), ranges: []};
  };
  return {translate: async (...args) => (await invoke(...args)).text, translateWithRanges: invoke};
}
