import type {RestoredTextRange, TextRange} from "./message-text.js";
import {assertLiteralIntegrity, findLiteralMatches, type LiteralPlacement} from "./nmt-integrity.js";
import {literalParagraphs, type LiteralManifest} from "./nmt-literal-policy.js";
import {TranslationQualityError} from "./trade-policy.js";
import {matchesPreservedTermWhitespace, hasSamePreservedTermCounts} from "./preserved-terms.js";
import {readNmtHtmlAttributes} from "./nmt-html-attributes.js";

export function escapeNmtHtml(text: string): string {
  return text.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;").replaceAll('"', "&quot;").replaceAll("'", "&#39;");
}
export function decodeNmtHtml(text: string): string {
  return text.replace(/&(?:amp|lt|gt|quot|apos|nbsp|#\d+|#x[0-9a-f]+);/giu, entity => {
    const known: Record<string, string> = {"&amp;": "&", "&lt;": "<", "&gt;": ">", "&quot;": '"', "&apos;": "'", "&nbsp;": "\u00a0"};
    if (known[entity.toLowerCase()] !== undefined) return known[entity.toLowerCase()]!;
    const hex = entity[2]?.toLowerCase() === "x", point = parseInt(entity.slice(hex ? 3 : 2, -1), hex ? 16 : 10);
    if (!Number.isSafeInteger(point) || point < 0 || point > 0x10ffff || point >= 0xd800 && point <= 0xdfff) throw new TranslationQualityError("invalid_response_format");
    return String.fromCodePoint(point);
  });
}
function attributes(text: string, allowed: readonly string[]): Record<string, string> {
  try {return readNmtHtmlAttributes(text, allowed, decodeNmtHtml);}
  catch {throw new TranslationQualityError("invalid_response_format");}
}
const separators = /[\r\n\u2028\u2029]/u;
const overlaps = (a: {start: number; length: number}, b: {start: number; length: number}) => a.start < b.start + b.length && b.start < a.start + a.length;

type LiteralEdit = TextRange & {value: string};
function renderLiteralEdits(text: string, ranges: RestoredTextRange[], edits: LiteralEdit[]) {
  for (const edit of edits.sort((a, b) => b.start - a.start)) {
    // Providers may omit spaces around a protected Chinese name in English output.
    // Join the rendered name to words using English boundaries, leaving literal contents intact.
    if (/^[A-Za-z]/u.test(edit.value) && /[A-Za-z0-9]/u.test(text[edit.start - 1] ?? "")) edit.value = " " + edit.value;
    if (/[A-Za-z]$/u.test(edit.value) && /[A-Za-z0-9]/u.test(text[edit.start + edit.length] ?? "")) edit.value += " ";
    text = text.slice(0, edit.start) + edit.value + text.slice(edit.start + edit.length);
  }
  const adjusted = ranges.map(range => ({...range, start: range.start + edits.filter(edit => edit.start + edit.length <= range.start)
    .reduce((sum, edit) => sum + edit.value.length - edit.length, 0)}));
  if (!text.trim() || text.length > 4500) throw new TranslationQualityError("output_too_long");
  return {text, ranges: adjusted.sort((a, b) => a.start - b.start)};
}

// Content evidence can recover ordinary literals, but never infer a LINE identity.
function recoverPlacements(manifest: LiteralManifest, paragraph: number, body: string, anchored: LiteralPlacement[]): LiteralPlacement[] {
  const result = [...anchored];
  const missing = manifest.occurrences.filter(item => item.paragraph === paragraph && !anchored.some(place => place.id === item.id));
  if (missing.some(item => item.nativeRanges.length)) throw new TranslationQualityError("exact_occurrence_changed");
  for (const item of missing.sort((a, b) => b.length - a.length || a.start - b.start)) {
    const candidates = findLiteralMatches(body, item, result).filter(match => !result.some(place => overlaps(match, place)));
    const candidate = candidates[0];
    if (!candidate) throw new TranslationQualityError("exact_occurrence_changed");
    result.push({...candidate, id: item.id, paragraph});
  }
  return result.sort((a, b) => a.start - b.start);
}

// Only an identified, exact configured-name span can be a redundant provider copy.
// Keep the ordinary occurrence; native identities and other literal scopes stay strict.
function repairRedundantNameCopies(manifest: LiteralManifest, bodies: readonly string[], placements: readonly LiteralPlacement[], spans: readonly TextRange[][], identified: ReadonlySet<string>) {
  const sourceRanges = manifest.occurrences.map(item => ({start: item.start, length: item.length}));
  const removals: Array<{tagged: LiteralPlacement; ordinary: TextRange}> = [];
  for (const item of manifest.occurrences) {
    if (!identified.has(item.id) || item.nativeRanges.length || item.reasons.length !== 1 || item.reasons[0] !== "configured-name" ||
        findLiteralMatches(manifest.original, item, sourceRanges).length !== 1) continue;
    const tagged = placements.find(place => place.id === item.id);
    if (!tagged || !(spans[item.paragraph] ?? []).some(span => span.start === tagged.start && span.length === tagged.length)) continue;
    const local = placements.filter(place => place.paragraph === item.paragraph);
    const matches = findLiteralMatches(bodies[item.paragraph]!, item, local);
    const ordinary = matches.filter(match => !(spans[item.paragraph] ?? []).some(span => overlaps(match, span)) &&
      !local.some(place => overlaps(match, place)));
    if (matches.length === 2 && ordinary.length === 1) removals.push({tagged, ordinary: ordinary[0]!});
  }
  if (!removals.length) return null;
  const adjustedBodies = bodies.map((body, paragraph) => {
    for (const {tagged} of removals.filter(item => item.tagged.paragraph === paragraph).sort((a, b) => b.tagged.start - a.tagged.start)) {
      body = body.slice(0, tagged.start) + body.slice(tagged.start + tagged.length);
    }
    return body;
  });
  const adjustedPlacements = placements.map(place => {
    const repair = removals.find(item => item.tagged.id === place.id);
    const start = repair?.ordinary.start ?? place.start;
    const removedBefore = removals.filter(item => item.tagged.paragraph === place.paragraph && item.tagged.start + item.tagged.length <= start)
      .reduce((sum, item) => sum + item.tagged.length, 0);
    return {...place, start: start - removedBefore};
  }).sort((a, b) => a.paragraph - b.paragraph || a.start - b.start);
  return {bodies: adjustedBodies, placements: adjustedPlacements};
}

// Plain text has no protected occurrences. Align nonblank lines in order
// and restore the original source layout; blank lines are presentation.
function alignPlainParagraphs(manifest: LiteralManifest, translated: readonly string[]): string[] {
  const blank = (text: string) => /^[\t\p{Zs}]*$/u.test(text);
  const content = translated.filter(text => !blank(text));
  const sourceCount = manifest.paragraphs.filter(paragraph => !blank(paragraph.text)).length;
  if (content.length !== sourceCount) throw new TranslationQualityError("paragraph_structure_changed");
  let cursor = 0;
  return manifest.paragraphs.map(paragraph => blank(paragraph.text) ? paragraph.text : content[cursor++]!);
}
export function createNmtTransport(manifest: LiteralManifest, replacements: ReadonlyMap<string, string> = new Map()) {
  for (const [id] of replacements) {
    const occurrence = manifest.occurrences.find(item => item.id === id);
    if (!occurrence || occurrence.nativeRanges.length || occurrence.reasons.length !== 1 || occurrence.reasons[0] !== "dictionary") throw new TranslationQualityError("exact_occurrence_changed");
  }
  const mimeType = manifest.occurrences.length ? "text/html" as const : "text/plain" as const;
  const localBlank = manifest.paragraphs.map((paragraph, index) => /^[\t\p{Zs}]*$/u.test(paragraph.text) &&
    !manifest.occurrences.some(item => item.paragraph === index));
  const transmitted = manifest.paragraphs.flatMap((_, index) => localBlank[index] ? [] : [index]);
  const html = transmitted.map(index => {
    const paragraph = manifest.paragraphs[index]!;
    let body = "", cursor = paragraph.start;
    for (const item of manifest.occurrences.filter(value => value.paragraph === index)) {
      body += escapeNmtHtml(manifest.original.slice(cursor, item.start)) + '<span translate="no" id="' + item.id + '">' + escapeNmtHtml(item.value) + "</span>";
      cursor = item.start + item.length;
    }
    return '<div id="p' + index + '">' + body + escapeNmtHtml(manifest.original.slice(cursor, paragraph.start + paragraph.text.length)) + "</div>";
  }).join("\n");
  return {
    mimeType, contents: [mimeType === "text/plain" ? manifest.original : html],
    localResult() {
      const ranges = manifest.occurrences.flatMap(item => item.nativeRanges.map(range => ({...range, sourceStart: range.start})));
      const edits = manifest.occurrences.flatMap(item => {
        const value = replacements.get(item.id);
        return value === undefined ? [] : [{start: item.start, length: item.length, value}];
      });
      return renderLiteralEdits(manifest.original, ranges, edits);
    },
    hasTranslatableBody: manifest.paragraphs.some((paragraph, index) => {
      let body = paragraph.text;
      for (const item of manifest.occurrences.filter(value => value.paragraph === index).reverse()) {
        const local = item.start - paragraph.start; body = body.slice(0, local) + body.slice(local + item.length);
      }
      return /\p{L}/u.test(body);
    }),
    decode(response: string, present: (body: string) => string = value => value): {text: string; ranges: RestoredTextRange[]} {
      if (typeof response !== "string" || !response.trim() || response.length > 30000) throw new TranslationQualityError("invalid_response_format");
      if (mimeType === "text/plain") {
        const displayed = literalParagraphs(response).map(paragraph => {
          const text = present(paragraph.text);
          if (separators.test(text)) throw new TranslationQualityError("paragraph_structure_changed");
          return text;
        });
        const paragraphs = alignPlainParagraphs(manifest, displayed);
        assertLiteralIntegrity(manifest, paragraphs);
        const text = paragraphs.map((part, index) => part + manifest.paragraphs[index]!.separator).join("");
        if (text.length > 4500) throw new TranslationQualityError("output_too_long");
        return {text, ranges: []};
      }
      const bodies = manifest.paragraphs.map((paragraph, index) => localBlank[index] ? paragraph.text : "");
      const rawPlacements: LiteralPlacement[] = [], spanRanges: TextRange[][] = [], seen = new Set<string>();
      const parseBody = (htmlBody: string, index: number) => {
        let part = "", position = 0; const anchored: LiteralPlacement[] = [];
        const append = (raw: string) => {
          if (/[<>]/u.test(raw) || separators.test(raw)) throw new TranslationQualityError("paragraph_structure_changed");
          const decoded = decodeNmtHtml(raw);
          if (separators.test(decoded)) throw new TranslationQualityError("paragraph_structure_changed");
          part += decoded;
        };
        for (const span of htmlBody.matchAll(/<span\b([^>]*)>([^<>]*)<\/span\s*>/giu)) {
          append(htmlBody.slice(position, span.index));
          const data = attributes(span[1]!, ["id", "class", "translate"]);
          if (separators.test(span[2]!)) throw new TranslationQualityError("paragraph_structure_changed");
          let decoded = decodeNmtHtml(span[2]!);
          if (separators.test(decoded)) throw new TranslationQualityError("paragraph_structure_changed");
          if (data.id !== undefined) {
            const occurrence = manifest.occurrences.find(item => item.id === data.id);
            if (!occurrence || occurrence.paragraph !== index || seen.has(occurrence.id)) throw new TranslationQualityError("exact_occurrence_changed");
            if (!occurrence.nativeRanges.length && occurrence.reasons.length === 1 && occurrence.reasons[0] === "preserved-phrase" && matchesPreservedTermWhitespace(occurrence.value, decoded, manifest.preservedTerms)) decoded = occurrence.value;
            // Provider whitespace at a span edge is presentation, not a changed literal.
            const start = decoded.indexOf(occurrence.value);
            if (start < 0 || /[^\t\p{Zs}]/u.test(decoded.slice(0, start) + decoded.slice(start + occurrence.length))) throw new TranslationQualityError("exact_occurrence_changed");
            seen.add(occurrence.id);
            anchored.push({id: occurrence.id, paragraph: index, start: part.length + start, length: occurrence.length});
          }
          (spanRanges[index] ??= []).push({start: part.length, length: decoded.length});
          part += decoded; position = span.index + span[0].length;
        }
        append(htmlBody.slice(position));
        if (localBlank[index] && !/^[\t\p{Zs}]*$/u.test(part)) throw new TranslationQualityError("paragraph_structure_changed");
        bodies[index] = localBlank[index] ? manifest.paragraphs[index]!.text : part;
        rawPlacements.push(...recoverPlacements(manifest, index, part, anchored));
      };
      let cursor = 0;
      const divs = [...response.matchAll(/<div\b([^>]*)>([\s\S]*?)<\/div\s*>/giu)];
      if (!divs.length) {
        // Only one transmitted paragraph has unambiguous ownership without its wrapper.
        if (transmitted.length !== 1) throw new TranslationQualityError("paragraph_structure_changed");
        parseBody(response, transmitted[0]!);
      } else {
        // Accept compact or complete source sequences; never guess partial blank-row edits.
        const sequence = divs.length === transmitted.length ? transmitted :
          divs.length === manifest.paragraphs.length ? manifest.paragraphs.map((_, index) => index) : null;
        if (!sequence) throw new TranslationQualityError("paragraph_structure_changed");
        for (const [position, div] of divs.entries()) {
          if (response.slice(cursor, div.index).trim()) throw new TranslationQualityError("paragraph_structure_changed");
          const index = sequence[position]!, attrs = attributes(div[1]!, ["id"]);
          if (!manifest.paragraphs[index] || attrs.id !== undefined && attrs.id !== "p" + index) throw new TranslationQualityError("paragraph_structure_changed");
          parseBody(div[2]!, index); cursor = div.index + div[0].length;
        }
        if (response.slice(cursor).trim()) throw new TranslationQualityError("paragraph_structure_changed");
      }
      try {assertLiteralIntegrity(manifest, bodies, rawPlacements);}
      catch (error) {
        if (!(error instanceof TranslationQualityError) || error.reason !== "exact_occurrence_changed") throw error;
        const repaired = repairRedundantNameCopies(manifest, bodies, rawPlacements, spanRanges, seen);
        if (!repaired) throw error;
        // Repair is only a candidate: every original literal/paragraph invariant must pass again.
        assertLiteralIntegrity(manifest, repaired.bodies, repaired.placements);
        bodies.splice(0, bodies.length, ...repaired.bodies);
        rawPlacements.splice(0, rawPlacements.length, ...repaired.placements);
      }
      const paragraphs: string[] = [], placements: LiteralPlacement[] = [], ranges: RestoredTextRange[] = []; let text = "";
      for (const [index, body] of bodies.entries()) {
        if (localBlank[index]) {
          paragraphs.push(body); text += body + manifest.paragraphs[index]!.separator; continue;
        }
        let part = "", position = 0;
        const append = (value: string) => {
          const displayed = present(value);
          if (separators.test(displayed)) throw new TranslationQualityError("paragraph_structure_changed");
          part += displayed;
        };
        for (const place of rawPlacements.filter(item => item.paragraph === index)) {
          append(body.slice(position, place.start));
          const occurrence = manifest.occurrences.find(item => item.id === place.id)!;
          placements.push({...place, start: part.length});
          for (const native of occurrence.nativeRanges) ranges.push({sourceStart: native.start, start: text.length + part.length + native.start - occurrence.start, length: native.length});
          part += occurrence.value; position = place.start + place.length;
        }
        append(body.slice(position)); paragraphs.push(part);
        text += part + manifest.paragraphs[index]!.separator;
      }
      assertLiteralIntegrity(manifest, paragraphs, placements);
      if (!hasSamePreservedTermCounts(manifest.original, text, manifest.preservedTerms)) throw new TranslationQualityError("exact_occurrence_changed");
      // Render dictionary values only after all original literals have passed integrity checks.
      let paragraphStart = 0;
      const edits: LiteralEdit[] = [];
      for (const [index, paragraph] of paragraphs.entries()) {
        for (const place of placements.filter(item => item.paragraph === index)) {
          const value = replacements.get(place.id);
          if (value === undefined) continue;
          edits.push({start: paragraphStart + place.start, length: place.length, value});
        }
        paragraphStart += paragraph.length + manifest.paragraphs[index]!.separator.length;
      }
      return renderLiteralEdits(text, ranges, edits);
    },
  };
}
