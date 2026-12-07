/**
 * Local content policy built from the configured forbidden words.
 *
 * Each entry has one of two explicit semantics:
 *
 * - Literal word (default): any plain text such as `C++` or `[test]` is matched verbatim, never
 *   interpreted as a regular expression.
 * - Explicit expression: an entry wrapped in slashes, like `/b(a|@)d/i`, is compiled as a regular
 *   expression with optional flags.
 *
 * An entry that claims to be an expression but fails to compile is reported in `errors` and
 * skipped, so a broken policy never blocks legitimate comments.
 */

export interface ContentPolicyHit {
  /** The policy entry that matched, as configured. */
  pattern: string;
  /** The exact text the entry matched inside the comment. */
  match: string;
  /** Version of the policy that produced this hit. */
  policyVersion: string;
}

export interface ContentPolicyError {
  /** The policy entry that could not be compiled. */
  entry: string;
  /** Why the entry is invalid. */
  message: string;
}

export interface ContentPolicy {
  /** Stable fingerprint of the configured entries, for explainability. */
  version: string;
  /** Entries that were ignored because they are invalid expressions. */
  errors: ContentPolicyError[];
  /** Return the first hit for `text`, or `undefined` when the text is clean. */
  check(text: string): ContentPolicyHit | undefined;
}

const EXPRESSION_ENTRY = /^\/(?<pattern>.+)\/(?<flags>[a-z]*)$/isu;

const escapeLiteral = (value: string): string =>
  value.replaceAll(/[.*+?^${}()|[\]\\]/gu, String.raw`\$&`);

const hashEntries = (entries: readonly string[]): string => {
  const text = entries.join('\n');
  let hash = 0;

  for (const char of text) {
    hash = (hash * 31 + (char.codePointAt(0) ?? 0)) % 4294967291;
  }

  return hash.toString(16).padStart(8, '0');
};

export const createContentPolicy = (words: readonly string[] = []): ContentPolicy => {
  const entries = words.map((word) => word.trim()).filter(Boolean);
  const version = hashEntries(entries);
  const errors: ContentPolicyError[] = [];
  const testers: { pattern: string; regex: RegExp }[] = [];

  for (const entry of entries) {
    const expression = EXPRESSION_ENTRY.exec(entry);

    if (!expression?.groups) {
      testers.push({ pattern: entry, regex: new RegExp(escapeLiteral(entry), 'iu') });
      continue;
    }

    try {
      const { pattern, flags: rawFlags } = expression.groups;
      const flags = rawFlags.includes('i') ? rawFlags : `${rawFlags}i`;

      testers.push({ pattern: entry, regex: new RegExp(pattern, flags) });
    } catch (err) {
      errors.push({ entry, message: err instanceof Error ? err.message : String(err) });
    }
  }

  return {
    version,
    errors,
    check(text) {
      for (const { pattern, regex } of testers) {
        const matched = regex.exec(text);

        if (matched) return { pattern, match: matched[0], policyVersion: version };
      }
    },
  };
};
