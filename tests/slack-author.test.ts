import { describe, expect, it, vi } from "vitest";
import {
  lookupSlackAuthor,
  SLACK_AUTHOR_CACHE_TTL_MS,
  SlackAuthorLookupError,
} from "../src/slack-author.js";

describe("Slack author lookup", () => {
  it.each([true, false])("validates and returns is_bot=%s", async (isBot) => {
    const fetcher = vi.fn<typeof fetch>().mockResolvedValue(
      Response.json({ ok: true, user: { id: "U1", is_bot: isBot } }),
    );
    expect(await lookupSlackAuthor("U1", "test", fetcher)).toEqual({ id: "U1", isBot });
    expect(fetcher.mock.calls[0]?.[1]?.headers).toMatchObject({ authorization: "Bearer test" });
    expect(fetcher.mock.calls[0]?.[1]?.signal).toBeInstanceOf(AbortSignal);
  });
  it.each([
    { ok: false, error: "missing_scope" },
    { ok: true },
    { ok: true, user: { id: "U1" } },
    { ok: true, user: { id: "U1", is_bot: "false" } },
    { ok: true, user: { id: "UOTHER", is_bot: false } },
  ])("rejects an unconfirmed author %j", async (body) => {
    await expect(lookupSlackAuthor("U1", "test", vi.fn<typeof fetch>().mockResolvedValue(Response.json(body))))
      .rejects.toMatchObject({ code: "invalid_response" });
  });
  it.each([
    new Response("rate limited", { status: 429 }),
    new Response("not json"),
  ])("rejects HTTP and decoding failures", async (response) => {
    await expect(lookupSlackAuthor("U1", "test", vi.fn<typeof fetch>().mockResolvedValue(response)))
      .rejects.toBeInstanceOf(SlackAuthorLookupError);
  });
  it("rejects a timed out lookup", async () => {
    const fetcher: typeof fetch = async (_input, init) => new Promise((_resolve, reject) => {
      const signal = init!.signal!;
      signal.addEventListener("abort", () => reject(signal.reason), { once: true });
    });
    await expect(lookupSlackAuthor("U1", "test", fetcher)).rejects.toMatchObject({ code: "request_failed" });
  });
  it("caps timeout by caller remaining budget", async () => {
    const timeout = vi.spyOn(AbortSignal, "timeout");
    const fetcher = vi.fn<typeof fetch>().mockResolvedValue(
      Response.json({ ok: true, user: { id: "U1", is_bot: false } }),
    );
    await lookupSlackAuthor("U1", "test", fetcher, 120);
    expect(timeout).toHaveBeenCalledWith(120);
    timeout.mockRestore();
  });
  it("caches successful lookups per fetch instance within TTL and isolates tokens/errors", async () => {
    let now = 1_000_000;
    const nowSpy = vi.spyOn(Date, "now").mockImplementation(() => now);
    try {
      const fetcher = vi.fn<typeof fetch>(async () =>
        Response.json({ ok: true, user: { id: "U1", is_bot: false } }),
      );
      expect(await lookupSlackAuthor("U1", "token-a", fetcher)).toEqual({ id: "U1", isBot: false });
      expect(await lookupSlackAuthor("U1", "token-a", fetcher)).toEqual({ id: "U1", isBot: false });
      expect(fetcher).toHaveBeenCalledTimes(1);

      // 不同 token 独立缓存，避免跨环境复用错误权限视图。
      expect(await lookupSlackAuthor("U1", "token-b", fetcher)).toEqual({ id: "U1", isBot: false });
      expect(fetcher).toHaveBeenCalledTimes(2);

      // 超过 TTL 后重新查询。
      now += SLACK_AUTHOR_CACHE_TTL_MS + 1;
      expect(await lookupSlackAuthor("U1", "token-a", fetcher)).toEqual({ id: "U1", isBot: false });
      expect(fetcher).toHaveBeenCalledTimes(3);

      // 查询失败不写入缓存。
      const failOnce = vi.fn<typeof fetch>()
        .mockResolvedValueOnce(new Response("err", { status: 500 }))
        .mockResolvedValueOnce(Response.json({ ok: true, user: { id: "U2", is_bot: true } }));
      await expect(lookupSlackAuthor("U2", "token-a", failOnce)).rejects.toMatchObject({ code: "http_error" });
      expect(await lookupSlackAuthor("U2", "token-a", failOnce)).toEqual({ id: "U2", isBot: true });
      expect(failOnce).toHaveBeenCalledTimes(2);
    } finally {
      nowSpy.mockRestore();
    }
  });
});
