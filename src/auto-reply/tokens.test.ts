import { describe, it, expect } from "vitest";
import { isSilentReplyPrefixText, isSilentReplyText } from "./tokens.js";

describe("isSilentReplyText", () => {
  it("returns true for exact token", () => {
    expect(isSilentReplyText("NO_REPLY")).toBe(true);
  });

  it("returns true for token with surrounding whitespace", () => {
    expect(isSilentReplyText("  NO_REPLY  ")).toBe(true);
    expect(isSilentReplyText("\nNO_REPLY\n")).toBe(true);
  });

  it("returns false for undefined/empty", () => {
    expect(isSilentReplyText(undefined)).toBe(false);
    expect(isSilentReplyText("")).toBe(false);
  });

  it("returns false for substantive text ending with token (#19537)", () => {
    const text = "Here is a helpful response.\n\nNO_REPLY";
    expect(isSilentReplyText(text)).toBe(false);
  });

  it("returns false for substantive text starting with token", () => {
    const text = "NO_REPLY but here is more content";
    expect(isSilentReplyText(text)).toBe(false);
  });

  it("returns false for token embedded in text", () => {
    expect(isSilentReplyText("Please NO_REPLY to this")).toBe(false);
  });

  it("works with custom token", () => {
    expect(isSilentReplyText("HEARTBEAT_OK", "HEARTBEAT_OK")).toBe(true);
    expect(isSilentReplyText("Checked inbox. HEARTBEAT_OK", "HEARTBEAT_OK")).toBe(false);
  });
});

describe("isSilentReplyPrefixText", () => {
  it("matches uppercase underscore prefixes", () => {
    expect(isSilentReplyPrefixText("NO_")).toBe(true);
    expect(isSilentReplyPrefixText("NO_RE")).toBe(true);
    expect(isSilentReplyPrefixText("NO_REPLY")).toBe(true);
    expect(isSilentReplyPrefixText("  HEARTBEAT_", "HEARTBEAT_OK")).toBe(true);
  });

  it("matches first-word prefix to catch streaming leaks", () => {
    // "NO" is the first word of "NO_REPLY" — must be caught before it
    // leaks into Slack/Telegram streams as a visible message.
    expect(isSilentReplyPrefixText("NO")).toBe(true);
    expect(isSilentReplyPrefixText("HEARTBEAT", "HEARTBEAT_OK")).toBe(true);
  });

  it("matches any-case token prefixes that contain an underscore", () => {
    // Once an underscore is present the text is unambiguously token-like,
    // so any casing should be caught.
    expect(isSilentReplyPrefixText("no_reply")).toBe(true);
    expect(isSilentReplyPrefixText("no_re")).toBe(true);
    expect(isSilentReplyPrefixText("No_Re")).toBe(true);
    expect(isSilentReplyPrefixText("No_Reply")).toBe(true);
    expect(isSilentReplyPrefixText("heartbeat_", "HEARTBEAT_OK")).toBe(true);
    expect(isSilentReplyPrefixText("heartbeat_ok", "HEARTBEAT_OK")).toBe(true);
  });

  it("rejects ambiguous natural-language prefixes without underscore", () => {
    // Without an underscore, only all-uppercase is accepted (to distinguish
    // "NO" the sentinel from "No" the English word).
    expect(isSilentReplyPrefixText("N")).toBe(false);
    expect(isSilentReplyPrefixText("n")).toBe(false);
    expect(isSilentReplyPrefixText("No")).toBe(false);
    expect(isSilentReplyPrefixText("no")).toBe(false);
    expect(isSilentReplyPrefixText("Hello")).toBe(false);
  });

  it("rejects non-prefixes and mixed characters", () => {
    expect(isSilentReplyPrefixText("NO_X")).toBe(false);
    expect(isSilentReplyPrefixText("NO_REPLY more")).toBe(false);
    expect(isSilentReplyPrefixText("NO-")).toBe(false);
  });
});
