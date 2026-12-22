import FirecrawlApp from "@mendable/firecrawl-js";
import { env } from "@repo/config-env";
import { canonicalizeUrl } from "./normalization/url";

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
    | { type: string; [key: string]: unknown }
  )[];
  timeoutMs?: number;
  parsePDF?: boolean;
  onlyMainContent?: boolean;
  waitFor?: number;
  maxRetries?: number;
  retryDelayMs?: number;
  apiKey?: string;
  fetcher?: FirecrawlFetcher;
}

export interface ScrapeResult {
  success: boolean;
  url?: string;
  markdown?: string;
  html?: string;
  rawHtml?: string;
  links?: string[];
  screenshot?: string;
  metadata?: Record<string, unknown>;
  warning?: string;
  error?: string;
  data?: Record<string, unknown>;
  [key: string]: unknown;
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

export type FirecrawlFetcher = (input: string, init: RequestInit) => Promise<Response>;
export type SearchFetcher = FirecrawlFetcher;

export interface SearchOptions {
  limit?: number;
  timeoutMs?: number;
  sources?: SearchSource[];
  scrapeOptions?: SearchScrapeOptions;
  maxRetries?: number;
  retryDelayMs?: number;
  apiKey?: string;
  fetcher?: FirecrawlFetcher;
}

export type FirecrawlErrorCode =
  | "BAD_REQUEST"
  | "UNAUTHORIZED"
  | "ACCESS_DENIED"
  | "NOT_FOUND"
  | "ENDPOINT_DEPRECATED"
  | "RESOURCE_GONE"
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
const FIRECRAWL_V2_SCRAPE_URL = "https://api.firecrawl.dev/v2/scrape";
const DEFAULT_FIRECRAWL_TIMEOUT_MS = 30000;
const DEFAULT_FIRECRAWL_RETRY_DELAY_MS = 1000;
const GLOBAL_SEARCH_FETCHER_KEY = Symbol.for("__forager_search_fetcher__");
const GLOBAL_SCRAPE_FETCHER_KEY = Symbol.for("__forager_scrape_fetcher__");
let customSearchFetcher: FirecrawlFetcher | null = null;
let customScrapeFetcher: FirecrawlFetcher | null = null;

export function setSearchFetcher(fetcher: FirecrawlFetcher | null): void {
  customSearchFetcher = fetcher;
  (globalThis as Record<symbol, unknown>)[GLOBAL_SEARCH_FETCHER_KEY] = fetcher;
}

export function setScrapeFetcher(fetcher: FirecrawlFetcher | null): void {
  customScrapeFetcher = fetcher;
  (globalThis as Record<symbol, unknown>)[GLOBAL_SCRAPE_FETCHER_KEY] = fetcher;
}

function resolveFetcher(
  explicit: FirecrawlFetcher | undefined,
  globalKey: symbol,
  localOverride: FirecrawlFetcher | null
): FirecrawlFetcher {
  if (explicit) return explicit;
  const globalFetcher = (globalThis as Record<symbol, unknown>)[globalKey] as
    | FirecrawlFetcher
    | null
    | undefined;
  if (globalFetcher) return globalFetcher;
  if (localOverride) return localOverride;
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
  operation: "search" | "scrape",
  status: number,
  detail: string,
  retryAfterMs?: number
): FirecrawlApiError {
  const suffix = detail ? `: ${detail}` : "";
  const opLabel = operation === "scrape" ? "Firecrawl scrape" : "Firecrawl search";

  if (status === 400) {
    return new FirecrawlApiError(`${opLabel} bad request (400)${suffix}`, {
      statusCode: 400,
      code: "BAD_REQUEST",
      retryable: false,
    });
  }
  if (status === 401) {
    return new FirecrawlApiError(`Firecrawl authentication failed (401)${suffix}`, {
      statusCode: 401,
      code: "UNAUTHORIZED",
      retryable: false,
    });
  }
  if (status === 403) {
    if (
      operation === "scrape" &&
      /target|cloudflare|captcha|anti-?bot|blocked|proxy|access denied by/i.test(detail)
    ) {
      return new FirecrawlApiError(`${opLabel} blocked by target (403)${suffix}`, {
        statusCode: 403,
        code: "ACCESS_DENIED",
        retryable: false,
      });
    }
    return new FirecrawlApiError(`Firecrawl authentication failed (403)${suffix}`, {
      statusCode: 403,
      code: "UNAUTHORIZED",
      retryable: false,
    });
  }
  if (status === 404) {
    return new FirecrawlApiError(`${opLabel} not found (404)${suffix}`, {
      statusCode: 404,
      code: "NOT_FOUND",
      retryable: false,
    });
  }
  if (status === 410) {
    const isTargetResourceGone =
      operation === "scrape" &&
      Boolean(detail) &&
      !/\/v\d+\/|deprecated|endpoint|use \/v2/i.test(detail) &&
      /target|page|resource|website/i.test(detail);
    return new FirecrawlApiError(
      isTargetResourceGone
        ? `${opLabel} target gone (410)${suffix}`
        : `${opLabel} endpoint deprecated or unavailable (410)${suffix}`,
      {
        statusCode: 410,
        code: isTargetResourceGone ? "RESOURCE_GONE" : "ENDPOINT_DEPRECATED",
        retryable: false,
      }
    );
  }
  if (status === 429) {
    return new FirecrawlApiError(`${opLabel} rate limited (429)${suffix}`, {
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
  return new FirecrawlApiError(`${opLabel} error (${status})${suffix}`, {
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

async function postFirecrawlV2Json(params: {
  operation: "search" | "scrape";
  endpoint: string;
  body: Record<string, unknown>;
  apiKey?: string;
  timeoutMs?: number;
  maxRetries?: number;
  retryDelayMs?: number;
  fetcher: FirecrawlFetcher;
}): Promise<Record<string, unknown>> {
  const apiKey = params.apiKey || env.FIRECRAWL_API_KEY;
  if (!apiKey) {
    throw new FirecrawlApiError(
      `FIRECRAWL_API_KEY is not set. Cannot perform Firecrawl ${params.operation}.`,
      {
        statusCode: 401,
        code: "UNAUTHORIZED",
        retryable: false,
      }
    );
  }

  const timeoutMs = params.timeoutMs ?? DEFAULT_FIRECRAWL_TIMEOUT_MS;
  const maxRetries = Math.max(0, params.maxRetries ?? 2);
  const baseDelayMs = Math.max(0, params.retryDelayMs ?? DEFAULT_FIRECRAWL_RETRY_DELAY_MS);

  for (let attempt = 0; attempt <= maxRetries; attempt++) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);

    try {
      const response = await params.fetcher(params.endpoint, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${apiKey}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify(params.body),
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
        const apiError = classifyFirecrawlHttpError(params.operation, response.status, detail, retryAfterMs);

        if (!apiError.retryable || attempt >= maxRetries) {
          throw apiError;
        }

        const waitMs = apiError.retryAfterMs ?? baseDelayMs * 2 ** attempt;
        await sleepMs(waitMs);
        continue;
      }

      if (!parsed || parsed.success === false) {
        const errDetail = firstNonEmptyString(
          parsed?.error,
          parsed?.message,
          `${params.operation} failed`
        );
        throw new FirecrawlApiError(`Firecrawl ${params.operation} error: ${errDetail}`, {
          statusCode: response.status,
          code: "API_ERROR",
          retryable: false,
        });
      }

      return parsed;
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
      const networkErr = new FirecrawlApiError(`Firecrawl ${params.operation} network error: ${message}`, {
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

  throw new FirecrawlApiError(`Firecrawl ${params.operation} exhausted retry budget`, {
    statusCode: 0,
    code: "NETWORK_ERROR",
    retryable: false,
  });
}

function normalizeV2ScrapeFormats(
  formats?: ScrapeOptions["formats"]
): Array<string | Record<string, unknown>> {
  const input = formats && formats.length > 0 ? formats : ["markdown", "screenshot@fullPage"];
  return input.map((fmt) => {
    if (typeof fmt !== "string") {
      return fmt;
    }
    if (fmt === "screenshot@fullPage") {
      return { type: "screenshot", fullPage: true };
    }
    if (fmt === "content") {
      return "markdown";
    }
    if (fmt === "extract") {
      return "json";
    }
    return fmt;
  });
}

export async function scrapeUrl(
  url: string,
  options: ScrapeOptions = {}
): Promise<ScrapeResult> {
  const normalizedUrl = canonicalizeUrl(url);
  if (!normalizedUrl) {
    throw new FirecrawlApiError(`Invalid target URL for scrape: "${url}"`, {
      statusCode: 400,
      code: "BAD_REQUEST",
      retryable: false,
    });
  }

  const requestBody: Record<string, unknown> = {
    url: normalizedUrl,
    formats: normalizeV2ScrapeFormats(options.formats),
    onlyMainContent: options.onlyMainContent ?? true,
    parsers: options.parsePDF === false ? [] : ["pdf"],
  };
  if (options.timeoutMs !== undefined) {
    requestBody.timeout = options.timeoutMs;
  }
  if (options.waitFor !== undefined) {
    requestBody.waitFor = options.waitFor;
  }

  const fetcher = resolveFetcher(
    options.fetcher,
    GLOBAL_SCRAPE_FETCHER_KEY,
    customScrapeFetcher
  );

  const parsed = await postFirecrawlV2Json({
    operation: "scrape",
    endpoint: FIRECRAWL_V2_SCRAPE_URL,
    body: requestBody,
    apiKey: options.apiKey,
    timeoutMs: options.timeoutMs,
    maxRetries: options.maxRetries,
    retryDelayMs: options.retryDelayMs,
    fetcher,
  });

  const doc =
    parsed.data && typeof parsed.data === "object"
      ? (parsed.data as Record<string, unknown>)
      : {};
  const metadata =
    doc.metadata && typeof doc.metadata === "object"
      ? (doc.metadata as Record<string, unknown>)
      : {};

  const targetStatus = typeof metadata.statusCode === "number" ? metadata.statusCode : undefined;
  const metaError = typeof metadata.error === "string" ? metadata.error : undefined;
  const markdown = typeof doc.markdown === "string" ? doc.markdown : undefined;
  const html = typeof doc.html === "string" ? doc.html : undefined;
  const rawHtml = typeof doc.rawHtml === "string" ? doc.rawHtml : undefined;

  if (targetStatus === 404 || targetStatus === 410) {
    throw new FirecrawlApiError(
      `Target page unavailable (HTTP ${targetStatus}) for ${normalizedUrl}${metaError ? `: ${metaError}` : ""}`,
      {
        statusCode: targetStatus,
        code: targetStatus === 410 ? "RESOURCE_GONE" : "NOT_FOUND",
        retryable: false,
      }
    );
  }

  if ((targetStatus === 401 || targetStatus === 403) && !markdown?.trim() && !html?.trim()) {
    throw new FirecrawlApiError(
      `Target page denied access (HTTP ${targetStatus}) for ${normalizedUrl}${metaError ? `: ${metaError}` : ""}`,
      {
        statusCode: targetStatus,
        code: "ACCESS_DENIED",
        retryable: false,
      }
    );
  }

  const normalizedMetadata: Record<string, unknown> = {
    ...metadata,
    sourceURL: firstNonEmptyString(metadata.sourceURL, doc.url, normalizedUrl),
  };

  return {
    success: true,
    warning: typeof parsed.warning === "string" ? parsed.warning : undefined,
    error: metaError,
    ...doc,
    url: firstNonEmptyString(doc.url, normalizedMetadata.sourceURL, normalizedUrl),
    markdown,
    html,
    rawHtml,
    links: Array.isArray(doc.links) ? (doc.links as string[]) : undefined,
    screenshot: typeof doc.screenshot === "string" ? doc.screenshot : undefined,
    metadata: normalizedMetadata,
    data: doc,
  };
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

  const requestBody: Record<string, unknown> = {
    query: normalizedQuery,
    limit: options.limit ?? 5,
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

  const fetcher = resolveFetcher(
    options.fetcher,
    GLOBAL_SEARCH_FETCHER_KEY,
    customSearchFetcher
  );

  const parsed = await postFirecrawlV2Json({
    operation: "search",
    endpoint: FIRECRAWL_V2_SEARCH_URL,
    body: requestBody,
    apiKey: options.apiKey,
    timeoutMs: options.timeoutMs,
    maxRetries: options.maxRetries,
    retryDelayMs: options.retryDelayMs,
    fetcher,
  });

  return normalizeFirecrawlSearchResults(parsed.data);
}
