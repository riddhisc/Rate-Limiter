import { readFileSync } from "node:fs";

/**
 * The most common passwords that are long enough to be allowed (data/common-passwords.txt), read
 * once when the server starts. There is no network lookup. If the file is missing the import
 * throws, so the server does not start with the check silently switched off.
 */
function load(): ReadonlySet<string> {
  const text = readFileSync(new URL("../data/common-passwords.txt", import.meta.url), "utf8");
  const words = new Set<string>();
  for (const line of text.split("\n")) {
    const word = line.trim();
    if (word !== "" && !word.startsWith("#")) words.add(word);
  }
  if (words.size < 5_000) throw new Error("data/common-passwords.txt is empty or truncated");
  return words;
}

const COMMON = load();

/** True when the password, ignoring case and unicode spelling, is on the list. */
export function isCommonPassword(password: string): boolean {
  return COMMON.has(password.normalize("NFKC").toLowerCase());
}

export const COMMON_PASSWORD_COUNT = COMMON.size;
