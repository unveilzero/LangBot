/**
 * The guard is the last check before an approved action runs. It is a fixed
 * set of rules with no model in it, so the same request gets the same answer.
 */
import type { JsonObject } from '../runtime/connection.js';

export const MAX_PARAMETER_BYTES = 16 * 1024;
const MAX_DEPTH = 16;

/**
 * Characters a person cannot see in a chat message: control characters other
 * than tab and line breaks, zero-width characters, and text direction marks.
 * With them, the text a person approved can differ from the text that runs.
 */
const HIDDEN_RANGES: ReadonlyArray<readonly [number, number]> = [
  [0x0000, 0x0008],
  [0x000b, 0x000c],
  [0x000e, 0x001f],
  [0x007f, 0x009f],
  [0x00ad, 0x00ad],
  [0x061c, 0x061c],
  [0x180e, 0x180e],
  [0x200b, 0x200f],
  [0x2028, 0x202e],
  [0x2060, 0x2069],
  [0xfeff, 0xfeff],
];

function hasHiddenCharacter(text: string): boolean {
  for (let index = 0; index < text.length; index += 1) {
    const code = text.charCodeAt(index);
    if (HIDDEN_RANGES.some(([first, last]) => code >= first && code <= last)) return true;
  }
  return false;
}

/** JSON text with sorted keys, so one value always gives one text. */
export function canonicalJson(value: unknown, indent?: number): string {
  const sort = (item: unknown): unknown => {
    if (Array.isArray(item)) return item.map(sort);
    if (typeof item === 'object' && item !== null) {
      return Object.fromEntries(
        Object.entries(item)
          .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
          .map(([key, child]) => [key, sort(child)]),
      );
    }
    return item;
  };
  return JSON.stringify(sort(value), null, indent);
}

/** Every key and every leaf value as text, plus the largest nesting depth. */
function collectTexts(value: unknown, depth: number, texts: string[]): number {
  if (typeof value !== 'object' || value === null) {
    texts.push(String(value));
    return depth;
  }
  let deepest = depth + 1;
  for (const [key, child] of Object.entries(value)) {
    if (!Array.isArray(value)) texts.push(key);
    deepest = Math.max(deepest, collectTexts(child, depth + 1, texts));
  }
  return deepest;
}

/** Returns null when the action may run, or the reason why the guard stops it. */
export function checkGuard(toolName: string, parameters: JsonObject, blockedPatterns: readonly RegExp[]): string | null {
  const json = canonicalJson(parameters);
  if (Buffer.byteLength(json, 'utf8') > MAX_PARAMETER_BYTES) {
    return `the parameters are larger than ${MAX_PARAMETER_BYTES} bytes`;
  }
  const texts = [toolName];
  if (collectTexts(parameters, 0, texts) > MAX_DEPTH) {
    return `the parameters are nested deeper than ${MAX_DEPTH} levels`;
  }
  if (texts.some(hasHiddenCharacter)) {
    return 'the request holds characters that a person cannot see';
  }
  texts.push(json);
  for (const pattern of blockedPatterns) {
    if (texts.some((text) => pattern.test(text))) return `guard pattern ${pattern.source}`;
  }
  return null;
}
