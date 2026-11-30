export const NMT_LOCAL_PHRASES_VERSION = "nmt-local-phrases-b1";
export interface LocalPhraseContext {protectedRanges?: readonly {start: number; length: number}[]; dictionarySnapshot?: DictionarySnapshot}
export interface LocalPhraseTranslation {text: string; apiCalled: false; version: typeof NMT_LOCAL_PHRASES_VERSION}
// A candidate only: callers must opt in after the separate B integration review.
export function resolveNmtLocalPhrase(text: string, source: string, target: string, context?: LocalPhraseContext): LocalPhraseTranslation | null {
  if (context?.protectedRanges?.length) return null;
  for (const entry of dictionaryEntries(context?.dictionarySnapshot ?? DEFAULT_DICTIONARY, "local")) {
    if (entry.sourceLanguage !== source || entry.targetLanguage !== target) continue;
    const pattern = new RegExp("^" + entry.source.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&") + "[.!。！]?$", "iu");
    if (pattern.test(text.trim())) return {text: entry.target, apiCalled: false, version: NMT_LOCAL_PHRASES_VERSION};
  }
  return null;
}
import {DEFAULT_DICTIONARY} from "./dictionary-defaults.js";
import {dictionaryEntries, type DictionarySnapshot} from "./dictionary-schema.js";
