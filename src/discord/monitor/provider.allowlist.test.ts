import { describe, expect, it, vi } from "vitest";
import type { RuntimeEnv } from "../../runtime.js";

type ChannelResolution = { input: string; resolved: boolean; guildId?: string; channelId?: string };

const { resolveDiscordChannelAllowlistMock, resolveDiscordUserAllowlistMock } = vi.hoisted(() => ({
  resolveDiscordChannelAllowlistMock: vi.fn(async (): Promise<ChannelResolution[]> => []),
  resolveDiscordUserAllowlistMock: vi.fn(async (params: { entries: string[] }) =>
    params.entries.map((entry) => {
      switch (entry) {
        case "Alice":
          return { input: entry, resolved: true, id: "111" };
        case "Bob":
          return { input: entry, resolved: true, id: "222" };
        case "Carol":
          return { input: entry, resolved: false };
        default:
          return { input: entry, resolved: true, id: entry };
      }
    }),
  ),
}));

vi.mock("../resolve-channels.js", () => ({
  resolveDiscordChannelAllowlist: resolveDiscordChannelAllowlistMock,
}));

vi.mock("../resolve-users.js", () => ({
  resolveDiscordUserAllowlist: resolveDiscordUserAllowlistMock,
}));

import { resolveDiscordAllowlistConfig } from "./provider.allowlist.js";

describe("resolveDiscordAllowlistConfig", () => {
  it("canonicalizes resolved user names to ids in runtime config", async () => {
    const runtime = { log: vi.fn(), error: vi.fn(), exit: vi.fn() } as unknown as RuntimeEnv;
    const result = await resolveDiscordAllowlistConfig({
      token: "token",
      allowFrom: ["Alice", "111", "*"],
      guildEntries: {
        "*": {
          users: ["Bob", "999"],
          channels: {
            "*": {
              users: ["Carol", "888"],
            },
          },
        },
      },
      fetcher: vi.fn() as unknown as typeof fetch,
      runtime,
    });

    expect(result.allowFrom).toEqual(["111", "*"]);
    expect(result.guildEntries?.["*"]?.users).toEqual(["222", "999"]);
    expect(result.guildEntries?.["*"]?.channels?.["*"]?.users).toEqual(["Carol", "888"]);
    expect(resolveDiscordUserAllowlistMock).toHaveBeenCalledTimes(2);
  });

  it("logs resolved channel/guild summary after channel allowlist resolution", async () => {
    resolveDiscordChannelAllowlistMock.mockResolvedValueOnce([
      { input: "My Guild/general", resolved: true, guildId: "g1", channelId: "c1" },
      { input: "guild:g2", resolved: true, guildId: "g2" },
      { input: "unknown", resolved: false },
    ]);
    const runtime = { log: vi.fn(), error: vi.fn(), exit: vi.fn() } as unknown as RuntimeEnv;
    await resolveDiscordAllowlistConfig({
      token: "token",
      allowFrom: undefined,
      guildEntries: {
        "My Guild": { channels: { general: {} } },
        g2: {},
        unknown: {},
      },
      fetcher: vi.fn() as unknown as typeof fetch,
      runtime,
    });

    const logCalls = (runtime.log as ReturnType<typeof vi.fn>).mock.calls.map(
      (call) => call[0] as string,
    );
    // The resolution summary should include resolved channels and guilds
    const summaryCall = logCalls.find(
      (msg) => typeof msg === "string" && msg.includes("resolved channels"),
    );
    expect(summaryCall).toBeDefined();
    expect(summaryCall).toContain("c1");
    const guildCall = logCalls.find(
      (msg) => typeof msg === "string" && msg.includes("resolved guilds"),
    );
    expect(guildCall).toBeDefined();
    expect(guildCall).toContain("g2");
  });
});
