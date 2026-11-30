declare module "hyphen/en-us" {
  /** The text with a soft hyphen (U+00AD) wherever a word may break. */
  export function hyphenateSync(text: string, options?: { hyphenChar?: string; minWordLength?: number }): string;
}
