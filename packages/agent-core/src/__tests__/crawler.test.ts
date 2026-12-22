import { afterEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  FirecrawlApiError,
  normalizeFirecrawlSearchResults,
  searchWeb,
  setSearchFetcher,
  type SearchFetcher,
} from "../crawler";

function jsonResponse(body: unknown, status = 200, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      "Content-Type": "application/json",
      ...headers,
    },
  });
}

describe("Firecrawl v2 searchWeb", () => {
  afterEach(() => {
    setSearchFetcher(null);
  });

  it("sends POST to https://api.firecrawl.dev/v2/search with Authorization header and normalizes web results", async () => {
    let capturedUrl = "";
    let capturedInit: RequestInit | undefined;

    const fetcher: SearchFetcher = async (url, init) => {
      capturedUrl = url;
      capturedInit = init;
      return jsonResponse({
        success: true,
        data: {
          web: [
            {
              url: "https://example.com/cafes-delhi",
              title: "Best New Cafes in Delhi 2026",
              description: "A curated guide to specialty coffee spots across South Delhi.",
              favicon: "https://example.com/favicon.ico",
            },
          ],
        },
      });
    };

    const results = await searchWeb("new cafes Delhi 2026", {
      limit: 5,
      apiKey: "fc-test-key",
      fetcher,
    });

    assert.equal(capturedUrl, "https://api.firecrawl.dev/v2/search");
    assert.equal(capturedInit?.method, "POST");
    assert.deepEqual(capturedInit?.headers, {
      Authorization: "Bearer fc-test-key",
      "Content-Type": "application/json",
    });
    assert.deepEqual(JSON.parse(String(capturedInit?.body)), {
      query: "new cafes Delhi 2026",
      limit: 5,
    });
    assert.deepEqual(results, [
      {
        url: "https://example.com/cafes-delhi",
        title: "Best New Cafes in Delhi 2026",
        description: "A curated guide to specialty coffee spots across South Delhi.",
        markdown: undefined,
        favicon: "https://example.com/favicon.ico",
      },
    ]);
  });

  it("returns an empty array when v2 search returns empty data", async () => {
    const fetcher: SearchFetcher = async () =>
      jsonResponse({
        success: true,
        data: { web: [] },
      });

    const results = await searchWeb("nonexistent query xyz", {
      apiKey: "fc-test-key",
      fetcher,
    });

    assert.deepEqual(results, []);
  });

  it("normalizes multiple search results across web and news buckets and metadata fallbacks", async () => {
    const fetcher: SearchFetcher = async () =>
      jsonResponse({
        success: true,
        data: {
          web: [
            {
              url: "https://cafes.in/spot-1",
              title: "Cafe One",
              description: "Specialty pour-over bar",
            },
            {
              metadata: {
                sourceURL: "https://cafes.in/spot-2",
                ogTitle: "Cafe Two OG Title",
                ogDescription: "Roastery in Khan Market",
                favicon: "https://cafes.in/icon.png",
              },
            },
            {
              title: "Missing URL Item",
              description: "Should be filtered out",
            },
          ],
          news: [
            {
              url: "https://news.example.com/delhi-coffee",
              title: "Delhi Coffee Boom",
              highlights: ["Three new roasteries opened this quarter.", "Focus on single-origin beans."],
            },
          ],
        },
      });

    const results = await searchWeb("best cafes Delhi", {
      limit: 5,
      sources: ["web", "news"],
      apiKey: "fc-test-key",
      fetcher,
    });

    assert.equal(results.length, 3);
    assert.equal(results[0]?.url, "https://cafes.in/spot-1");
    assert.deepEqual(results[1], {
      url: "https://cafes.in/spot-2",
      title: "Cafe Two OG Title",
      description: "Roastery in Khan Market",
      markdown: undefined,
      favicon: "https://cafes.in/icon.png",
    });
    assert.equal(
      results[2]?.description,
      "Three new roasteries opened this quarter. ... Focus on single-origin beans."
    );
  });

  it("passes scrapeOptions and preserves full-page markdown extraction", async () => {
    let capturedBody: Record<string, unknown> | undefined;
    const markdownBody = "# Delhi Specialty Coffee\n\nDetailed review of roasters, menus, and hours.";

    const fetcher: SearchFetcher = async (_url, init) => {
      capturedBody = JSON.parse(String(init.body)) as Record<string, unknown>;
      return jsonResponse({
        success: true,
        data: {
          web: [
            {
              url: "https://coffee.example.org/review",
              title: "Delhi Specialty Coffee",
              markdown: markdownBody,
            },
          ],
        },
      });
    };

    const results = await searchWeb("best cafes Delhi", {
      limit: 3,
      scrapeOptions: {
        formats: ["markdown"],
        onlyMainContent: true,
      },
      apiKey: "fc-test-key",
      fetcher,
    });

    assert.deepEqual(capturedBody?.scrapeOptions, {
      formats: ["markdown"],
      onlyMainContent: true,
    });
    assert.equal(results.length, 1);
    assert.equal(results[0]?.markdown, markdownBody);
    assert.equal(results[0]?.description, markdownBody.replace(/\s+/g, " ").trim());
  });

  it("fails immediately without retrying on HTTP 401/403 invalid API key", async () => {
    for (const status of [401, 403]) {
      let callCount = 0;
      const fetcher: SearchFetcher = async () => {
        callCount++;
        return jsonResponse({ success: false, error: "Invalid API key" }, status);
      };

      await assert.rejects(
        () =>
          searchWeb("new cafes Delhi 2026", {
            apiKey: "fc-invalid",
            maxRetries: 3,
            retryDelayMs: 1,
            fetcher,
          }),
        (err: unknown) => {
          assert.ok(err instanceof FirecrawlApiError);
          assert.equal(err.statusCode, status);
          assert.equal(err.code, "UNAUTHORIZED");
          assert.equal(err.retryable, false);
          return true;
        }
      );
      assert.equal(callCount, 1);
    }
  });

  it("fails immediately without retrying on HTTP 400 and HTTP 404", async () => {
    for (const [status, expectedCode] of [
      [400, "BAD_REQUEST"],
      [404, "NOT_FOUND"],
    ] as const) {
      let callCount = 0;
      const fetcher: SearchFetcher = async () => {
        callCount++;
        return jsonResponse({ success: false, error: `Status ${status}` }, status);
      };

      await assert.rejects(
        () =>
          searchWeb("best cafes Delhi", {
            apiKey: "fc-test-key",
            maxRetries: 2,
            retryDelayMs: 1,
            fetcher,
          }),
        (err: unknown) => {
          assert.ok(err instanceof FirecrawlApiError);
          assert.equal(err.statusCode, status);
          assert.equal(err.code, expectedCode);
          assert.equal(err.retryable, false);
          return true;
        }
      );
      assert.equal(callCount, 1);
    }
  });

  it("never retries HTTP 410 deprecated endpoint errors", async () => {
    let callCount = 0;
    const fetcher: SearchFetcher = async () => {
      callCount++;
      return jsonResponse(
        { success: false, error: "/v1/search is deprecated. Use /v2/search." },
        410
      );
    };

    await assert.rejects(
      () =>
        searchWeb("new cafes Delhi 2026", {
          apiKey: "fc-test-key",
          maxRetries: 3,
          retryDelayMs: 1,
          fetcher,
        }),
      (err: unknown) => {
        assert.ok(err instanceof FirecrawlApiError);
        assert.equal(err.statusCode, 410);
        assert.equal(err.code, "ENDPOINT_DEPRECATED");
        assert.equal(err.retryable, false);
        assert.match(err.message, /410/);
        return true;
      }
    );
    assert.equal(callCount, 1);
  });

  it("retries HTTP 429 rate limits and recovers when a subsequent attempt succeeds", async () => {
    let callCount = 0;
    const fetcher: SearchFetcher = async () => {
      callCount++;
      if (callCount === 1) {
        return jsonResponse(
          { success: false, error: "Rate limit exceeded" },
          429,
          { "retry-after": "0" }
        );
      }
      return jsonResponse({
        success: true,
        data: {
          web: [{ url: "https://example.com/recovered", title: "Recovered", description: "OK" }],
        },
      });
    };

    const results = await searchWeb("best cafes Delhi", {
      apiKey: "fc-test-key",
      maxRetries: 2,
      retryDelayMs: 1,
      fetcher,
    });

    assert.equal(callCount, 2);
    assert.equal(results.length, 1);
    assert.equal(results[0]?.url, "https://example.com/recovered");
  });

  it("throws RATE_LIMITED or SERVER_ERROR when retries on HTTP 429/500 are exhausted", async () => {
    for (const [status, expectedCode] of [
      [429, "RATE_LIMITED"],
      [500, "SERVER_ERROR"],
    ] as const) {
      let callCount = 0;
      const fetcher: SearchFetcher = async () => {
        callCount++;
        return jsonResponse({ success: false, error: "Transient error" }, status);
      };

      await assert.rejects(
        () =>
          searchWeb("best cafes Delhi", {
            apiKey: "fc-test-key",
            maxRetries: 2,
            retryDelayMs: 1,
            fetcher,
          }),
        (err: unknown) => {
          assert.ok(err instanceof FirecrawlApiError);
          assert.equal(err.statusCode, status);
          assert.equal(err.code, expectedCode);
          assert.equal(err.retryable, true);
          return true;
        }
      );
      assert.equal(callCount, 3);
    }
  });

  it("normalizeFirecrawlSearchResults handles flat arrays and missing descriptions", () => {
    const normalized = normalizeFirecrawlSearchResults([
      {
        url: "https://flat.example.com",
        markdown: "Flat response body text with   extra spaces.",
      },
    ]);

    assert.deepEqual(normalized, [
      {
        url: "https://flat.example.com",
        title: "https://flat.example.com",
        description: "Flat response body text with extra spaces.",
        markdown: "Flat response body text with   extra spaces.",
        favicon: null,
      },
    ]);
  });
});
