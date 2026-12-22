import { afterEach, beforeEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  setScrapeFetcher,
  setSearchFetcher,
  type FirecrawlFetcher,
  type SearchFetcher,
} from "../agent-core";
import { executeStepObservation } from "../services/step-executor";

describe("executeStepObservation search integration", () => {
  const originalKey = process.env.FIRECRAWL_API_KEY;

  beforeEach(() => {
    process.env.FIRECRAWL_API_KEY = "fc-worker-test-key";
  });

  afterEach(() => {
    setSearchFetcher(null);
    setScrapeFetcher(null);
    if (originalKey === undefined) {
      delete process.env.FIRECRAWL_API_KEY;
    } else {
      process.env.FIRECRAWL_API_KEY = originalKey;
    }
  });

  it("returns formatted observation and normalized searchResults for Explore-Critic", async () => {
    const fetcher: SearchFetcher = async () =>
      new Response(
        JSON.stringify({
          success: true,
          data: {
            web: [
              {
                url: "https://cafeguide.in/delhi-2026",
                title: "Delhi Cafe Guide 2026",
                description: "Top specialty coffee shops in Delhi",
              },
            ],
          },
        }),
        { status: 200, headers: { "Content-Type": "application/json" } }
      );
    setSearchFetcher(fetcher);

    const outcome = await executeStepObservation(
      {
        type: "search",
        query: "new cafes Delhi 2026",
        reasoning: "Find recent cafe openings in Delhi",
      },
      "Find new cafes in Delhi in 2026"
    );

    assert.match(outcome.observation, /\[Result 1\] Delhi Cafe Guide 2026/);
    assert.equal(outcome.searchResults?.length, 1);
    assert.equal(outcome.searchResults?.[0]?.url, "https://cafeguide.in/delhi-2026");
  });

  it("propagates HTTP 410 deprecation errors so Explorer does not retry another query", async () => {
    const fetcher: SearchFetcher = async () =>
      new Response(
        JSON.stringify({
          success: false,
          error: "/v1/search is deprecated. Use /v2/search.",
        }),
        { status: 410, headers: { "Content-Type": "application/json" } }
      );
    setSearchFetcher(fetcher);

    await assert.rejects(
      () =>
        executeStepObservation(
          {
            type: "search",
            query: "new cafes Delhi 2026",
            reasoning: "Search for new cafes",
          },
          "Find new cafes in Delhi"
        ),
      (err: unknown) => {
        assert.ok(err instanceof Error);
        assert.match(err.message, /410/);
        return true;
      }
    );
  });

  it("returns a non-fatal observation when transient HTTP 400 occurs", async () => {
    const fetcher: SearchFetcher = async () =>
      new Response(
        JSON.stringify({
          success: false,
          error: "Invalid parameter",
        }),
        { status: 400, headers: { "Content-Type": "application/json" } }
      );
    setSearchFetcher(fetcher);

    const outcome = await executeStepObservation(
      {
        type: "search",
        query: "best cafes Delhi",
        reasoning: "Fallback query",
      },
      "Find new cafes in Delhi"
    );

    assert.match(outcome.observation, /Search failed:.*400/);
    assert.deepEqual(outcome.searchResults, []);
  });
});

describe("executeStepObservation scrape integration", () => {
  const originalKey = process.env.FIRECRAWL_API_KEY;

  beforeEach(() => {
    process.env.FIRECRAWL_API_KEY = "fc-worker-test-key";
  });

  afterEach(() => {
    setScrapeFetcher(null);
    if (originalKey === undefined) {
      delete process.env.FIRECRAWL_API_KEY;
    } else {
      process.env.FIRECRAWL_API_KEY = originalKey;
    }
  });

  it("extracts markdown evidence from /v2/scrape during navigate actions", async () => {
    const fetcher: FirecrawlFetcher = async () =>
      new Response(
        JSON.stringify({
          success: true,
          data: {
            markdown: "# New Cafes in Delhi\n\nSubko and Quick Brown Fox opened new roasteries in 2026.",
            metadata: {
              title: "New Cafes in Delhi 2026",
              sourceURL: "https://cafeguide.in/delhi-2026",
              statusCode: 200,
            },
          },
        }),
        { status: 200, headers: { "Content-Type": "application/json" } }
      );
    setScrapeFetcher(fetcher);

    const outcome = await executeStepObservation(
      {
        type: "navigate",
        url: "https://cafeguide.in/delhi-2026",
        reasoning: "Inspect cafe directory details",
      },
      "Find new cafes in Delhi in 2026"
    );

    assert.equal(outcome.scrapedUrl, "https://cafeguide.in/delhi-2026");
    assert.equal(outcome.scrapedTitle, "New Cafes in Delhi 2026");
    assert.match(outcome.observation, /Subko and Quick Brown Fox/);
    assert.equal(outcome.scrapedPages?.length, 1);
  });

  it("propagates fatal 410 deprecation and 401 auth errors from scrapeUrl so LLM exploration halts", async () => {
    for (const [status, errorMsg] of [
      [410, "/v1/scrape is deprecated. Use /v2/scrape."],
      [401, "Unauthorized API key"],
    ] as const) {
      setScrapeFetcher(async () =>
        new Response(JSON.stringify({ success: false, error: errorMsg }), {
          status,
          headers: { "Content-Type": "application/json" },
        })
      );

      await assert.rejects(
        () =>
          executeStepObservation(
            {
              type: "navigate",
              url: "https://cafeguide.in/delhi-2026",
              reasoning: "Scrape search result",
            },
            "Find new cafes in Delhi"
          ),
        (err: unknown) => {
          assert.ok(err instanceof Error);
          assert.match(err.message, new RegExp(String(status)));
          return true;
        }
      );
    }
  });

  it("preserves valid pages in a batch navigate when one target URL returns 404", async () => {
    setScrapeFetcher(async (_url, init) => {
      const body = JSON.parse(String(init.body)) as { url: string };
      if (body.url.includes("missing")) {
        return new Response(JSON.stringify({ success: false, error: "Page not found" }), {
          status: 404,
          headers: { "Content-Type": "application/json" },
        });
      }
      return new Response(
        JSON.stringify({
          success: true,
          data: {
            markdown: "# Valid Delhi Cafe List\n\nBlue Tokai Reserve opened in Khan Market.",
            metadata: { title: "Valid Delhi Cafe List", statusCode: 200 },
          },
        }),
        { status: 200, headers: { "Content-Type": "application/json" } }
      );
    });

    const outcome = await executeStepObservation(
      {
        type: "navigate",
        urls: ["https://example.com/missing", "https://example.com/valid"],
        reasoning: "Batch inspect candidate URLs",
      },
      "Find cafes in Delhi"
    );

    assert.equal(outcome.scrapedPages?.length, 2);
    assert.match(outcome.scrapedPages?.[0]?.error || "", /404/);
    assert.equal(outcome.scrapedUrl, "https://example.com/valid");
    assert.match(outcome.observation, /Blue Tokai Reserve/);
  });
});
