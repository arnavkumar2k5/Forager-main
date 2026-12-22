import FirecrawlApp from "@mendable/firecrawl-js";
import { env } from "@repo/config-env";

const GLOBAL_CRAWLER_KEY = Symbol.for("__forager_crawler_instance__");
let crawlerInstance: FirecrawlApp | null = null;

export function getCrawlerClient(): FirecrawlApp {
  const globalClient = (globalThis as Record<symbol, unknown>)[GLOBAL_CRAWLER_KEY] as FirecrawlApp | null | undefined;
  if (globalClient) {
    return globalClient;
  }
  if (crawlerInstance) {
    return crawlerInstance;
  }

  const apiKey = env.FIRECRAWL_API_KEY;
  if (!apiKey) {
    throw new Error("FIRECRAWL_API_KEY is not set. Cannot initialize Firecrawl client.");
  }

  crawlerInstance = new FirecrawlApp({ apiKey });
  (globalThis as Record<symbol, unknown>)[GLOBAL_CRAWLER_KEY] = crawlerInstance;
  return crawlerInstance;
}

export function setCrawlerClient(client: FirecrawlApp | null): void {
  crawlerInstance = client;
  (globalThis as Record<symbol, unknown>)[GLOBAL_CRAWLER_KEY] = client;
}

export interface ScrapeOptions {
  formats?: (
    | "markdown"
    | "html"
    | "rawHtml"
    | "content"
    | "links"
    | "screenshot"
    | "screenshot@fullPage"
    | "extract"
    | "json"
    | "changeTracking"
  )[];
  timeoutMs?: number;
  parsePDF?: boolean;
  onlyMainContent?: boolean;
  waitFor?: number;
}

export interface SearchResultItem {
  url: string;
  title: string;
  description: string;
  markdown?: string;
  favicon?: string | null;
}

export type SearchSource =
  | "web"
  | "news"
  | "images"
  | { type: "web" | "news" | "images" };

export interface SearchScrapeOptions {
  formats?: Array<
    | "markdown"
    | "html"
    | "rawHtml"
    | "links"
    | "screenshot"
    | { type: string; [key: string]: unknown }
  >;
  onlyMainContent?: boolean;
  timeout?: number;
  waitFor?: number;
}

export type SearchFetcher = (input: string, init: RequestInit) => Promise<Response>;

export interface SearchOptions {
  limit?: number;
  timeoutMs?: number;
  sources?: SearchSource[];
  scrapeOptions?: SearchScrapeOptions;
  maxRetries?: number;
  retryDelayMs?: number;
  apiKey?: string;
  fetcher?: SearchFetcher;
}

export type FirecrawlErrorCode =
  | "BAD_REQUEST"
  | "UNAUTHORIZED"
  | "NOT_FOUND"
  | "ENDPOINT_DEPRECATED"
  | "RATE_LIMITED"
  | "SERVER_ERROR"
  | "API_ERROR"
  | "NETWORK_ERROR";

export class FirecrawlApiError extends Error {
  readonly statusCode: number;
  readonly code: FirecrawlErrorCode;
  readonly retryable: boolean;
  readonly retryAfterMs?: number;

  constructor(
    message: string,
    options: {
      statusCode: number;
      code: FirecrawlErrorCode;
      retryable: boolean;
      retryAfterMs?: number;
    }
  ) {
    super(message);
    this.name = "FirecrawlApiError";
    this.statusCode = options.statusCode;
    this.code = options.code;
    this.retryable = options.retryable;
    this.retryAfterMs = options.retryAfterMs;
  }
}

const FIRECRAWL_V2_SEARCH_URL = "https://api.firecrawl.dev/v2/search";
const DEFAULT_SEARCH_TIMEOUT_MS = 30000;
const DEFAULT_SEARCH_RETRY_DELAY_MS = 1000;
const GLOBAL_SEARCH_FETCHER_KEY = Symbol.for("__forager_search_fetcher__");
let customSearchFetcher: SearchFetcher | null = null;

export function setSearchFetcher(fetcher: SearchFetcher | null): void {
  customSearchFetcher = fetcher;
  (globalThis as Record<symbol, unknown>)[GLOBAL_SEARCH_FETCHER_KEY] = fetcher;
}

function resolveSearchFetcher(explicit?: SearchFetcher): SearchFetcher {
  if (explicit) return explicit;
  const globalFetcher = (globalThis as Record<symbol, unknown>)[GLOBAL_SEARCH_FETCHER_KEY] as
    | SearchFetcher
    | null
    | undefined;
  if (globalFetcher) return globalFetcher;
  if (customSearchFetcher) return customSearchFetcher;
  return fetch;
}

function parseRetryAfterMs(headerValue: string | null): number | undefined {
  if (!headerValue) return undefined;
  const seconds = Number(headerValue);
  if (Number.isFinite(seconds) && seconds >= 0) {
    return Math.min(seconds * 1000, 30000);
  }
  const timestamp = Date.parse(headerValue);
  if (Number.isFinite(timestamp)) {
    return Math.min(Math.max(0, timestamp - Date.now()), 30000);
  }
  return undefined;
}

function classifyFirecrawlHttpError(
  status: number,
  detail: string,
  retryAfterMs?: number
): FirecrawlApiError {
  const suffix = detail ? `: ${detail}` : "";
  if (status === 400) {
    return new FirecrawlApiError(`Firecrawl search bad request (400)${suffix}`, {
      statusCode: 400,
      code: "BAD_REQUEST",
      retryable: false,
    });
  }
  if (status === 401 || status === 403) {
    return new FirecrawlApiError(`Firecrawl authentication failed (${status})${suffix}`, {
      statusCode: status,
      code: "UNAUTHORIZED",
      retryable: false,
    });
  }
  if (status === 404) {
    return new FirecrawlApiError(`Firecrawl search endpoint not found (404)${suffix}`, {
      statusCode: 404,
      code: "NOT_FOUND",
      retryable: false,
    });
  }
  if (status === 410) {
    return new FirecrawlApiError(`Firecrawl search endpoint deprecated (410)${suffix}`, {
      statusCode: 410,
      code: "ENDPOINT_DEPRECATED",
      retryable: false,
    });
  }
  if (status === 429) {
    return new FirecrawlApiError(`Firecrawl search rate limited (429)${suffix}`, {
      statusCode: 429,
      code: "RATE_LIMITED",
      retryable: true,
      retryAfterMs,
    });
  }
  if (status >= 500) {
    return new FirecrawlApiError(`Firecrawl server error (${status})${suffix}`, {
      statusCode: status,
      code: "SERVER_ERROR",
      retryable: true,
    });
  }
  return new FirecrawlApiError(`Firecrawl search error (${status})${suffix}`, {
    statusCode: status,
    code: "API_ERROR",
    retryable: false,
  });
}

function extractRawSearchItems(data: unknown): Record<string, unknown>[] {
  if (Array.isArray(data)) {
    return data.filter(
      (item): item is Record<string, unknown> => Boolean(item && typeof item === "object")
    );
  }
  if (!data || typeof data !== "object") {
    return [];
  }
  const grouped = data as Record<string, unknown>;
  const items: Record<string, unknown>[] = [];
  for (const key of ["web", "news", "images"]) {
    const bucket = grouped[key];
    if (Array.isArray(bucket)) {
      for (const entry of bucket) {
        if (entry && typeof entry === "object") {
          items.push(entry as Record<string, unknown>);
        }
      }
    }
  }
  return items;
}

function firstNonEmptyString(...values: unknown[]): string {
  for (const val of values) {
    if (typeof val === "string" && val.trim().length > 0) {
      return val;
    }
  }
  return "";
}

function extractHighlightsText(rawHighlights: unknown): string {
  if (typeof rawHighlights === "string") {
    return rawHighlights.trim();
  }
  if (Array.isArray(rawHighlights)) {
    return rawHighlights
      .filter((h): h is string => typeof h === "string" && h.trim().length > 0)
      .map((h) => h.trim())
      .join(" ... ");
  }
  return "";
}

export function normalizeFirecrawlSearchResults(data: unknown): SearchResultItem[] {
  const items = extractRawSearchItems(data);
  return items
    .map((rawItem) => {
      const metadata =
        rawItem.metadata && typeof rawItem.metadata === "object"
          ? (rawItem.metadata as Record<string, unknown>)
          : {};
      const url = firstNonEmptyString(rawItem.url, metadata.sourceURL, metadata.ogUrl);
      const title = firstNonEmptyString(rawItem.title, metadata.title, metadata.ogTitle, url);
      const markdown =
        typeof rawItem.markdown === "string" && rawItem.markdown.trim().length > 0
          ? rawItem.markdown
          : undefined;
      const highlightsText = extractHighlightsText(rawItem.highlights);
      let description = firstNonEmptyString(
        rawItem.description,
        metadata.description,
        metadata.ogDescription,
        highlightsText
      );
      if (!description && markdown) {
        description = markdown.slice(0, 200).replace(/\s+/g, " ").trim();
      }
      const favicon = firstNonEmptyString(metadata.favicon, rawItem.favicon) || null;
      return {
        url,
        title,
        description,
        markdown,
        favicon,
      };
    })
    .filter((item) => Boolean(item.url));
}

async function sleepMs(ms: number): Promise<void> {
  if (ms <= 0) return;
  await new Promise((resolve) => setTimeout(resolve, ms));
}

export async function scrapeUrl(url: string, options: ScrapeOptions = {}) {
  const crawler = getCrawlerClient();
  const formats = options.formats || ["markdown", "screenshot@fullPage"];

  try {
    const params: Record<string, unknown> = {
      formats,
      parsePDF: options.parsePDF ?? true,
      onlyMainContent: options.onlyMainContent ?? true,
    };
    if (options.timeoutMs) {
      params.timeout = options.timeoutMs;
    }
    if (options.waitFor) {
      params.waitFor = options.waitFor;
    }
    const response = await crawler.scrapeUrl(url, params as any);
    if (response && "error" in response && response.error && !("markdown" in response)) {
      throw new Error(`Firecrawl scrape error: ${response.error}`);
    }
    return response;
  } catch (error) {
    throw new Error(`Scraping failed for ${url}: ${(error as Error).message}`);
  }
}

export async function searchWeb(
  query: string,
  options: SearchOptions = {}
): Promise<SearchResultItem[]> {
  const normalizedQuery = query.trim();
  if (!normalizedQuery) {
    throw new FirecrawlApiError("Search query must not be empty.", {
      statusCode: 400,
      code: "BAD_REQUEST",
      retryable: false,
    });
  }

  const apiKey = options.apiKey || env.FIRECRAWL_API_KEY;
  if (!apiKey) {
    throw new FirecrawlApiError("FIRECRAWL_API_KEY is not set. Cannot perform Firecrawl search.", {
      statusCode: 401,
      code: "UNAUTHORIZED",
      retryable: false,
    });
  }

  const limit = options.limit ?? 5;
  const timeoutMs = options.timeoutMs ?? DEFAULT_SEARCH_TIMEOUT_MS;
  const maxRetries = Math.max(0, options.maxRetries ?? 2);
  const baseDelayMs = Math.max(0, options.retryDelayMs ?? DEFAULT_SEARCH_RETRY_DELAY_MS);
  const fetcher = resolveSearchFetcher(options.fetcher);

  const requestBody: Record<string, unknown> = {
    query: normalizedQuery,
    limit,
  };
  if (options.sources && options.sources.length > 0) {
    requestBody.sources = options.sources;
  }
  if (options.timeoutMs !== undefined) {
    requestBody.timeout = options.timeoutMs;
  }
  if (options.scrapeOptions) {
    requestBody.scrapeOptions = options.scrapeOptions;
  }

  for (let attempt = 0; attempt <= maxRetries; attempt++) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);

    try {
      const response = await fetcher(FIRECRAWL_V2_SEARCH_URL, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${apiKey}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify(requestBody),
        signal: controller.signal,
      });

      const rawText = await response.text();
      let parsed: Record<string, unknown> | null = null;
      if (rawText) {
        try {
          parsed = JSON.parse(rawText) as Record<string, unknown>;
        } catch {
          parsed = null;
        }
      }

      if (!response.ok) {
        const detail = firstNonEmptyString(parsed?.error, parsed?.message, rawText, response.statusText);
        const retryAfterMs = parseRetryAfterMs(response.headers?.get("retry-after") ?? null);
        const apiError = classifyFirecrawlHttpError(response.status, detail, retryAfterMs);

        if (!apiError.retryable || attempt >= maxRetries) {
          throw apiError;
        }

        const waitMs = apiError.retryAfterMs ?? baseDelayMs * 2 ** attempt;
        await sleepMs(waitMs);
        continue;
      }

      if (!parsed || parsed.success === false) {
        const errDetail = firstNonEmptyString(parsed?.error, parsed?.message, "Search failed");
        throw new FirecrawlApiError(`Firecrawl search error: ${errDetail}`, {
          statusCode: response.status,
          code: "API_ERROR",
          retryable: false,
        });
      }

      return normalizeFirecrawlSearchResults(parsed.data);
    } catch (error) {
      if (error instanceof FirecrawlApiError) {
        throw error;
      }
      const message =
        error instanceof Error && error.name === "AbortError"
          ? `Request timed out after ${timeoutMs}ms`
          : error instanceof Error
            ? error.message
            : "Unknown network error";
      const networkErr = new FirecrawlApiError(`Firecrawl search network error: ${message}`, {
        statusCode: 0,
        code: "NETWORK_ERROR",
        retryable: true,
      });
      if (attempt >= maxRetries) {
        throw networkErr;
      }
      await sleepMs(baseDelayMs * 2 ** attempt);
    } finally {
      clearTimeout(timer);
    }
  }

  return [];
}
