import { describe, expect, it, vi, beforeEach } from "vitest";

// We mock all external dependencies so we can focus on recipient resolution logic.

const mockRecord = vi.fn();
const mockConvertTables = vi.fn((s: string) => s);

vi.mock("../runtime.js", () => {
  return {
    getMattermostRuntime: () => ({
      config: {
        loadConfig: () => ({}),
      },
      logging: {
        getChildLogger: () => ({ debug: vi.fn() }),
        shouldLogVerbose: () => false,
      },
      media: {
        loadWebMedia: vi.fn(),
      },
      channel: {
        text: {
          resolveMarkdownTableMode: () => "off",
          convertMarkdownTables: (s: string) => mockConvertTables(s),
          chunkMarkdownText: (s: string) => [s],
        },
        activity: {
          record: mockRecord,
        },
      },
    }),
  };
});

vi.mock("./accounts.js", () => {
  return {
    resolveMattermostAccount: () => ({
      accountId: "default",
      botToken: "test-token",
      baseUrl: "https://chat.example.com",
    }),
  };
});

const requestMock = vi.fn();
const createDirectMock = vi.fn(async () => ({ id: "dm-channel-id" }));
const createPostMock = vi.fn(async (_client: any, params: any) => ({ id: "post-id", ...params }));
const fetchMeMock = vi.fn(async () => ({ id: "bot-id" }));
const fetchUserMock = vi.fn();

vi.mock("./client.js", () => {
  return {
    normalizeMattermostBaseUrl: (u: string) => u,
    createMattermostClient: () => ({ request: requestMock }),
    fetchMattermostMe: (...args: any[]) => (fetchMeMock as any)(...args),
    fetchMattermostUser: (...args: any[]) => (fetchUserMock as any)(...args),
    fetchMattermostUserByUsername: vi.fn(),
    createMattermostDirectChannel: (...args: any[]) => (createDirectMock as any)(...args),
    createMattermostPost: (...args: any[]) => (createPostMock as any)(...args),
    uploadMattermostFile: vi.fn(),
  };
});

import { sendMessageMattermost } from "./send.js";

beforeEach(() => {
  vi.clearAllMocks();
});

describe("sendMessageMattermost recipient resolution", () => {
  it("resolves unprefixed opaque id as user first (DM)", async () => {
    fetchUserMock.mockResolvedValueOnce({ id: "user-id" });

    const res = await sendMessageMattermost("someOpaqueUserId123", "hello");

    // DM resolution should happen
    expect(createDirectMock).toHaveBeenCalledTimes(1);

    // Post should be created in the DM channel
    expect(createPostMock).toHaveBeenCalledTimes(1);
    const params = createPostMock.mock.calls[0]?.[1];
    expect(params.channelId).toBe("dm-channel-id");

    expect(res.channelId).toBe("dm-channel-id");
    expect(res.messageId).toBe("post-id");
  });

  it("treats unprefixed opaque id as channel when it does not resolve as user", async () => {
    fetchUserMock.mockRejectedValueOnce(new Error("404"));

    const res = await sendMessageMattermost("someOpaqueChannelId123", "hello");

    // No DM resolution
    expect(createDirectMock).toHaveBeenCalledTimes(0);

    const params = createPostMock.mock.calls[0]?.[1];
    expect(params.channelId).toBe("someOpaqueChannelId123");
    expect(res.channelId).toBe("someOpaqueChannelId123");
  });
});
