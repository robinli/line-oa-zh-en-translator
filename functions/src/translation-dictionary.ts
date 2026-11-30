import {createLiteralManifest, type LiteralOccurrence} from "./nmt-literal-policy.js";
import {createNmtTransport} from "./nmt-transport-codec.js";
import type {TranslationContext} from "./services.js";
import {DEFAULT_DICTIONARY} from "./dictionary-defaults.js";
import {dictionaryEntries} from "./dictionary-schema.js";

export const TRANSLATION_DICTIONARY: readonly {en: string; zh: string}[] = dictionaryEntries(DEFAULT_DICTIONARY, "mapping").map(({en, zh}) => ({en, zh}));

// Apply only to unprotected source occurrences; explicit literals and LINE identities win.
export function createDictionaryTransport(text: string, source: string, target: string, names?: readonly string[], context?: TranslationContext) {
  const manifest = createLiteralManifest(text, names, context);
  const english = source === "en" && target === "zh-TW";
  const chinese = source === "zh-TW" && target === "en";
  const replacements = new Map<LiteralOccurrence, string>();
  const mappings = dictionaryEntries(context?.dictionarySnapshot ?? DEFAULT_DICTIONARY, "mapping").sort((a, b) => (english ? b.en.length - a.en.length : b.zh.length - a.zh.length) || a.id.localeCompare(b.id));
  if (english || chinese) for (const entry of mappings) {
    const term = english ? entry.en : entry.zh;
    const escaped = term.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
    const pattern = new RegExp(english ? "(?<![A-Za-z0-9_])" + escaped + "(?![A-Za-z0-9_])" : escaped, english ? "giu" : "gu");
    for (const match of text.matchAll(pattern)) {
      const start = match.index, length = match[0].length;
      if (manifest.occurrences.some(item => start < item.start + item.length && item.start < start + length)) continue;
      const paragraph = manifest.paragraphs.findIndex(item => start >= item.start && start + length <= item.start + item.text.length);
      const occurrence: LiteralOccurrence = {id: "", start, length, value: match[0], paragraph, reasons: ["dictionary"], nativeRanges: []};
      manifest.occurrences.push(occurrence);
      replacements.set(occurrence, english ? entry.zh : entry.en);
    }
  }
  manifest.occurrences.sort((a, b) => a.start - b.start).forEach((item, index) => {item.id = "l" + index;});
  const wire = createNmtTransport(manifest, new Map([...replacements].map(([item, value]) => [item.id, value])));
  return {manifest, wire};
}
