import { escapeRegExp } from "../utils.js";

export const HEARTBEAT_TOKEN = "HEARTBEAT_OK";
export const SILENT_REPLY_TOKEN = "NO_REPLY";

export function isSilentReplyText(
  text: string | undefined,
  token: string = SILENT_REPLY_TOKEN,
): boolean {
  if (!text) {
    return false;
  }
  const escaped = escapeRegExp(token);
  // Use \s (which includes Unicode whitespace like U+3000 ideographic space) so that
  // a bare token surrounded by any whitespace is correctly treated as silent.
  // The ^ and $ anchors prevent false-positives: CJK text containing the token
  // won't match because the non-whitespace CJK characters aren't consumed by \s.
  // The original bug (#24773) was caused by \W/\b anchors matching all non-ASCII
  // characters — \s is safe here because it only matches whitespace, not CJK text.
  return new RegExp(`^\\s*${escaped}\\s*$`).test(text);
}

export function isSilentReplyPrefixText(
  text: string | undefined,
  token: string = SILENT_REPLY_TOKEN,
): boolean {
  if (!text) {
    return false;
  }
  const normalized = text.trimStart().toUpperCase();
  if (!normalized) {
    return false;
  }
  if (!normalized.includes("_")) {
    return false;
  }
  if (/[^A-Z_]/.test(normalized)) {
    return false;
  }
  return token.toUpperCase().startsWith(normalized);
}
