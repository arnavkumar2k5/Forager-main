import { afterEach, beforeEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import { setSearchFetcher, type SearchFetcher } from "../agent-core";
import { executeStepObservation } from "../services/step-executor";

describe("executeStepObservation search integration", () => {
  const originalKey = process.env.FIRECRAWL_API_KEY;

  beforeEach(() => {
    process.env.FIRECRAWL_API_KEY = "fc-worker-test-key";
  });

  afterEach(() => {
    setSearchFetcher(null);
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
