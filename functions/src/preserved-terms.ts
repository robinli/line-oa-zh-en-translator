import type {TextRange} from "./message-text.js";
import {DEFAULT_DICTIONARY} from "./dictionary-defaults.js";
import {dictionaryPhrases} from "./dictionary-schema.js";
export const DEFAULT_PRESERVED_TERMS = dictionaryPhrases(DEFAULT_DICTIONARY);

// Explicit user-approved copy-exact phrase. Horizontal source whitespace and case
// are retained; ordinary Vietnamese "mít" and longer Latin words are unaffected.
export function findPreservedTermRanges(text: string, terms: readonly string[] = DEFAULT_PRESERVED_TERMS): TextRange[] {
  return terms.flatMap(term => {
    const escaped = term.split(/[\t\p{Zs}]+/u).map(part => part.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&")).join("[\\t\\p{Zs}]+");
    const phrase = new RegExp("(?<![\\p{Script=Latin}\\p{M}\\p{N}_])" + escaped + "(?![\\p{Script=Latin}\\p{M}\\p{N}_])", "giu");
    return [...text.matchAll(phrase)].map(match => ({start: match.index, length: match[0].length}));
  }).sort((a, b) => a.start - b.start || b.length - a.length);
}

// A uniquely identified ordinary span may normalize horizontal whitespace.
// Restore its original surface only when every non-whitespace character agrees.
export function matchesPreservedTermWhitespace(original: string, candidate: string, terms: readonly string[] = DEFAULT_PRESERVED_TERMS): boolean {
  const ranges = findPreservedTermRanges(original, terms);
  return ranges.length === 1 && ranges[0]!.start === 0 && ranges[0]!.length === original.length &&
    original.replace(/[\t\p{Zs}]+/gu, " ") === candidate.replace(/[\t\p{Zs}]+/gu, " ");
}

export function hasSamePreservedTermCounts(original: string, candidate: string, terms: readonly string[] = DEFAULT_PRESERVED_TERMS): boolean {
  if (!findPreservedTermRanges(original, terms).length) return true;
  const sourceParagraphs = original.split(/\r\n|\r|\n|\u2028|\u2029/u);
  const targetParagraphs = candidate.split(/\r\n|\r|\n|\u2028|\u2029/u);
  if (sourceParagraphs.length !== targetParagraphs.length) return false;
  const counts = (text: string) => {
    const result = new Map<string, number>();
    for (const range of findPreservedTermRanges(text, terms)) {
      const key = text.slice(range.start, range.start + range.length).replace(/[\t\p{Zs}]+/gu, " ").toLowerCase();
      result.set(key, (result.get(key) ?? 0) + 1);
    }
    return result;
  };
  return sourceParagraphs.every((paragraph, index) => {
    const expected = counts(paragraph), actual = counts(targetParagraphs[index]!);
    return expected.size === actual.size && [...expected].every(([term, count]) => actual.get(term) === count);
  });
}
