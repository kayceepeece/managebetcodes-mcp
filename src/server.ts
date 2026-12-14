import { randomUUID } from "node:crypto";
import {
  MCP_PROMPTS,
  MCP_RESOURCES,
  MCP_TOOLS,
} from "./catalog.js";
import { SERVER_INSTRUCTIONS } from "./instructions.generated.js";

export const VERSION = "2.2.0";
export const BASE_URL = "https://api.managebetcodes.app/v1";
export const SERVER_NAME = "managebetcodes-mcp";
export const SERVER_TITLE = "Manage Bet Codes";
export const SERVER_WEBSITE_URL = "https://managebetcodes.app/mcp";
export const SERVER_ICON_URL = "https://managebetcodes.app/icon.png";
export const SERVER_ICONS = [
  {
    src: SERVER_ICON_URL,
    mimeType: "image/png",
    sizes: ["512x512"],
  },
] as const;

const SUPPORTED_PROTOCOLS = new Set([
  "2025-11-25",
  "2025-06-18",
  "2025-03-26",
  "2024-11-05",
]);
const DEFAULT_PROTOCOL = "2025-06-18";
const RETRY_STATUSES = new Set([429, 502, 503, 504]);
const NON_RETRYABLE_CODES = new Set([
  "api_quota_exhausted",
  "plan_quota_exhausted",
  "search_quota_exhausted",
]);
const MAX_BACKOFF_MS = 30_000;

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function retryAfterSeconds(value: string | null): number | undefined {
  if (!value) return undefined;
  const cap = MAX_BACKOFF_MS / 1000;
  const seconds = Number(value);
  if (Number.isFinite(seconds)) {
    return Math.min(Math.max(0, seconds), cap);
  }
  const when = Date.parse(value);
  if (Number.isNaN(when)) return undefined;
  return Math.min(Math.max(0, (when - Date.now()) / 1000), cap);
}

export interface McpServerOptions {
  apiKey?: string;
  baseUrl?: string;
  timeoutMs?: number;
}

export interface JsonRpcRequest {
  jsonrpc: "2.0";
  id?: string | number | null;
  method: string;
  params?: Record<string, unknown>;
}

export interface JsonRpcResponse {
  jsonrpc: "2.0";
  id: string | number | null;
  result?: unknown;
  error?: {
    code: number;
    message: string;
    data?: unknown;
  };
}

interface HttpError extends Error {
  status?: number;
  code?: string;
  nextAction?: string;
  requestId?: string;
  payload?: Record<string, unknown>;
}

function compact(value: Record<string, unknown>): Record<string, unknown> {
  return Object.fromEntries(
    Object.entries(value).filter(([, item]) => item !== undefined),
  );
}

function okToolResult(
  summary: string,
  structured: Record<string, unknown>,
  imageB64?: string,
): Record<string, unknown> {
  const content: Array<Record<string, unknown>> = [];
  if (imageB64) {
    const raw = imageB64.includes(",") ? imageB64.split(",")[1]! : imageB64;
    content.push({
      type: "image",
      data: raw,
      mimeType: "image/png",
    });
  }
  content.push({
    type: "text",
    text: `${summary}\n\n\`\`\`json\n${JSON.stringify(structured, null, 2)}\n\`\`\``,
  });
  return {
    isError: false,
    content,
    structuredContent: structured,
  };
}

function errorToolResult(
  code: string,
  message: string,
  details: Record<string, unknown> = {},
  nextAction?: string,
  requestId?: string,
): Record<string, unknown> {
  const envelope = {
    error: compact({
      code,
      message,
      next_action: nextAction,
      request_id: requestId,
      docs: "https://managebetcodes.app/docs/errors",
      details,
    }),
  };
  return {
    isError: true,
    content: [
      {
        type: "text",
        text: `Error (${code}): ${message}\n\n\`\`\`json\n${JSON.stringify(envelope, null, 2)}\n\`\`\``,
      },
    ],
    structuredContent: envelope,
  };
}

export class McpServer {
  readonly baseUrl: string;
  private readonly apiKey: string;
  private readonly timeoutMs: number;

  constructor(options: McpServerOptions = {}) {
    this.apiKey = (options.apiKey ?? process.env["MBC_API_KEY"] ?? "").trim();
    this.baseUrl = (options.baseUrl ?? process.env["MBC_BASE_URL"] ?? BASE_URL).replace(
      /\/+$/,
      "",
    );
    this.timeoutMs = options.timeoutMs ?? 65_000;
  }

  private async apiRequest(
    method: "GET" | "POST" | "DELETE",
    path: string,
    options: {
      query?: Record<string, unknown>;
      body?: Record<string, unknown>;
      authRequired?: boolean;
      rawBytes?: boolean;
    } = {},
  ): Promise<any> {
    if (options.authRequired !== false && !this.apiKey) {
      const err: HttpError = new Error(
        "Missing MBC_API_KEY. Create a key at https://managebetcodes.app/dashboard/api and set MBC_API_KEY.",
      );
      err.code = "invalid_key";
      err.status = 401;
      throw err;
    }

    const url = new URL(this.baseUrl + path);
    for (const [k, v] of Object.entries(options.query ?? {})) {
      if (v === undefined || v === null || v === "") continue;
      if (Array.isArray(v)) {
        for (const item of v) url.searchParams.append(k, String(item));
      } else {
        url.searchParams.set(k, String(v));
      }
    }

    const headers: Record<string, string> = {
      Accept: options.rawBytes ? "image/png" : "application/json",
      "User-Agent": `managebetcodes-mcp/${VERSION}`,
    };
    if (this.apiKey) {
      headers["X-API-Key"] = this.apiKey;
    }

    let bodyStr: string | undefined;
    if (options.body !== undefined) {
      bodyStr = JSON.stringify(options.body);
      headers["Content-Type"] = "application/json";
    }
    if (method === "POST") {
      headers["Idempotency-Key"] = `mcp_${randomUUID()}`;
    }

    for (let attempt = 0; ; attempt += 1) {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), this.timeoutMs);
      let response: Response;
      try {
        response = await fetch(url, {
          method,
          headers,
          body: bodyStr,
          signal: controller.signal,
        });
      } finally {
        clearTimeout(timer);
      }

      if (RETRY_STATUSES.has(response.status) && attempt < 3) {
        let peek: any = null;
        if (response.status === 429) {
          try {
            peek = await response.clone().json();
          } catch {
            peek = null;
          }
          const code = peek?.error?.code;
          if (typeof code === "string" && NON_RETRYABLE_CODES.has(code)) {
            break;
          }
        }
        const retryAfter = retryAfterSeconds(response.headers.get("retry-after"));
        const delayMs =
          retryAfter === undefined
            ? Math.min(500 * 2 ** attempt, MAX_BACKOFF_MS)
            : retryAfter * 1000;
        await response.body?.cancel();
        await sleep(delayMs);
        continue;
      }

      if (response.ok) {
        if (options.rawBytes) {
          const buf = new Uint8Array(await response.arrayBuffer());
          return {
            bytes: buf,
            base64: Buffer.from(buf).toString("base64"),
            creditsCharged: Number(
              response.headers.get("x-mbc-credits-charged") ?? 2,
            ),
          };
        }
        const text = await response.text();
        return text ? JSON.parse(text) : {};
      }

      let parsed: Record<string, any> | null = null;
      try {
        parsed = (await response.json()) as Record<string, any>;
      } catch {
        parsed = null;
      }
      const errObj = parsed?.["error"] ?? {};
      const err: HttpError = new Error(
        typeof errObj.message === "string"
          ? errObj.message
          : `HTTP ${response.status}`,
      );
      err.status = response.status;
      err.code =
        typeof errObj.code === "string"
          ? errObj.code
          : `http_${response.status}`;
      err.nextAction =
        typeof errObj.next_action === "string" ? errObj.next_action : undefined;
      err.requestId =
        typeof errObj.request_id === "string" ? errObj.request_id : undefined;
      err.payload =
        typeof errObj.details === "object" && errObj.details
          ? errObj.details
          : {};
      throw err;
    }
    throw new Error("Exhausted retries");
  }

  private async callTool(
    name: string,
    args: Record<string, any>,
  ): Promise<Record<string, unknown>> {
    try {
      if (name === "mbc_list_bookmakers") {
        const data = await this.apiRequest("GET", "/bookmakers", {
          authRequired: false,
        });
        return okToolResult(
          `Loaded ${data.count ?? 0} supported bookmakers.`,
          data,
        );
      }

      if (name === "mbc_list_markets") {
        const data = await this.apiRequest("GET", "/markets", {
          authRequired: false,
        });
        return okToolResult(
          `Loaded ${data.count ?? 0} betting markets.`,
          data,
        );
      }

      if (name === "mbc_get_usage") {
        const data = await this.apiRequest("GET", "/usage", {
          query: {
            charges_limit: args["charges_limit"],
            charges_offset: args["charges_offset"],
          },
        });
        const account = data?.account ?? {};
        const label = account.email_masked
          ? `${account.name ?? account.id} (${account.email_masked})`
          : account.name ?? account.id ?? "Unknown account";
        const current = Array.isArray(data?.keys)
          ? data.keys.find((key: any) => key.current)
          : undefined;
        const regular = data?.regular_credits ?? {};
        let regularText: string;
        if (!regular.period) {
          regularText = `${regular.used ?? 0} of ${regular.limit ?? 0} credits used (${regular.remaining ?? 0} left)`;
        } else {
          const reset =
            regular.period === "lifetime"
              ? "no reset"
              : regular.resets_at
                ? `resets ${regular.resets_at}`
                : "reset time unavailable";
          regularText = `${regular.used ?? 0} of ${regular.limit ?? 0} ${regular.period} credits used (${regular.remaining ?? 0} left; ${reset})`;
        }
        return okToolResult(
          `Account: ${label} · Key: ${current?.name ?? current?.prefix ?? "unknown key"} · Plan: ${data?.plan?.name ?? "Unknown"}. Regular credits: ${regularText}. API credits: ${data?.api_credits?.total_remaining ?? 0}.`,
          data,
        );
      }

      if (name === "mbc_view_slip") {
        const data = await this.apiRequest("GET", "/view", {
          query: { code: args["code"], bookmaker: args["bookmaker"] },
        });
        const gamesCount = Array.isArray(data?.selections)
          ? data.selections.length
          : 0;
        return okToolResult(
          `Slip ${data?.code} on ${data?.bookmaker?.name ?? args["bookmaker"]}: ${gamesCount} games · Total odds: ${data?.total_odds ?? "N/A"}.`,
          data,
        );
      }

      if (name === "mbc_view_slip_image") {
        const res = await this.apiRequest("GET", "/view/image", {
          query: { code: args["code"], bookmaker: args["bookmaker"] },
          rawBytes: true,
        });
        const structured = {
          code: String(args["code"] ?? ""),
          bookmaker: String(args["bookmaker"] ?? ""),
          mime_type: "image/png",
          credits_charged: res.creditsCharged,
        };
        return okToolResult(
          `Rendered PNG slip for ${structured.code} on ${structured.bookmaker} (${res.creditsCharged} credits).`,
          structured,
          res.base64,
        );
      }

      if (name === "mbc_convert_code") {
        const data = await this.apiRequest("POST", "/convert", {
          body: {
            code: args["code"],
            from: args["from_bookmaker"] ?? args["from"],
            to: args["to_bookmakers"] ?? args["to"],
          },
        });
        const summary = data?.target
          ? `Converted ${data?.source?.code} -> ${data?.target?.code} (${data?.target?.name}) · ${data?.counts?.converted}/${data?.counts?.original} games.`
          : `Batch converted ${data?.source?.code}: ${Array.isArray(data?.results) ? data.results.filter((r: any) => r.success).length : 0} target codes created.`;
        return okToolResult(summary, data);
      }

      if (name === "mbc_convert_to_all") {
        const created = await this.apiRequest("POST", "/convert/all", {
          body: compact({
            code: args["code"],
            from: args["from_bookmaker"] ?? args["from"],
            to: args["targets"] ?? args["to"],
          }),
        });
        return okToolResult(
          `Queued ${args["code"]} for conversion as job ${created?.job_id ?? created?.id}. Read partial and final codes with mbc_get_jobs.`,
          created,
        );
      }

      if (name === "mbc_bulk_convert") {
        const rawCodes = Array.isArray(args["codes"]) ? args["codes"] : [];
        const codes = rawCodes.map((c: any) => ({
          code: c?.code,
          from: c?.from_bookmaker ?? c?.from ?? c?.source,
        }));
        const created = await this.apiRequest("POST", "/convert/bulk", {
          body: compact({
            codes,
            to: args["targets"] ?? args["to"],
          }),
        });
        return okToolResult(
          `Queued ${codes.length} slips for conversion as job ${created?.job_id ?? created?.id}. Read partial and final codes with mbc_get_jobs.`,
          created,
        );
      }

      if (name === "mbc_split_code") {
        const pattern = args["method"] ?? args["pattern"] ?? "equal";
        const data = await this.apiRequest("POST", "/split", {
          body: compact({
            code: args["code"],
            bookmaker: args["bookmaker"],
            // A count and an odds target are two asks and the API refuses
            // both. target_odds chooses its own count, so never send one with
            // it; the default 2 is for the patterns that need a count.
            count: pattern === "target_odds" ? undefined : (args["count"] ?? 2),
            pattern,
            order: args["order"],
            target_odds: args["target_odds"],
            counts: args["counts"],
          }),
        });
        return okToolResult(
          `Split ${data?.source_code} into ${data?.created_count}/${data?.count} codes (${data?.mode_label ?? data?.mode}): ${(data?.new_codes ?? []).join(", ")}.`,
          data,
        );
      }

      if (name === "mbc_merge_codes") {
        const data = await this.apiRequest("POST", "/merge", {
          body: compact({
            pairs: args["pairs"],
            target: args["target"],
          }),
        });
        return okToolResult(
          `Merged ${data?.codes_combined} codes into ${data?.target_code} (${data?.selections_count} games).`,
          data,
        );
      }

      if (name === "mbc_search_events") {
        const data = await this.apiRequest("POST", "/events/search", {
          body: compact({
            bookmaker: args["bookmaker"],
            queries: args["queries"],
            sport: args["sport"] ?? "football",
            include_markets: args["include_markets"] ?? false,
            market_filter: args["market_filter"],
            detail: "agent",
          }),
        });
        return okToolResult(
          `Searched ${Array.isArray(args["queries"]) ? args["queries"].length : 0} queries on ${args["bookmaker"]}.`,
          data,
        );
      }

      if (name === "mbc_list_leagues") {
        const bookmaker = String(args["bookmaker"] ?? "sportybet");
        const sport = String(args["sport"] ?? "football");
        const offset = Number(args["offset"] ?? 0);
        // One request returns the whole 500-row window: paging here would
        // rebuild the same league list once per page.
        const data = await this.apiRequest("GET", "/leagues", {
          query: compact({ bookmaker, sport, q: args["q"], limit: 500, offset }),
        });
        const mapped = {
          bookmaker: data?.bookmaker,
          sport: data?.sport,
          source: data?.source,
          coverage: data?.coverage,
          index_age_seconds: data?.index_age_seconds ?? null,
          window_days: data?.window_days,
          total: data?.count ?? 0,
          truncated: Boolean(data?.has_more),
          leagues: data?.leagues ?? [],
        };
        return okToolResult(
          `Loaded ${mapped.leagues.length} of ${mapped.total} leagues for ${mapped.bookmaker}.`,
          mapped,
        );
      }

      if (name === "mbc_get_event_markets") {
        const eventId = encodeURIComponent(String(args["event_id"] ?? ""));
        const data = await this.apiRequest("GET", `/events/${eventId}/markets`, {
          query: compact({
            bookmaker: args["bookmaker"],
            view: args["view"],
            market: args["market"],
            q: args["q"],
            names_only: args["names_only"],
          }),
        });
        const summary =
          data?.keys !== undefined || data?.displays !== undefined
            ? `Found ${data?.count ?? 0} markets for ${args["event_id"]}.`
            : `Loaded ${Array.isArray(data?.markets) ? data.markets.length : 0} markets for ${args["event_id"]}.`;
        return okToolResult(summary, data);
      }

      if (name === "mbc_resolve_picks") {
        const data = await this.apiRequest("POST", "/resolve", {
          body: compact({
            bookmaker: args["bookmaker"],
            picks: args["picks"],
            strict: args["strict"] ?? true,
            accept_odds_change: args["accept_odds_change"] ?? false,
            detail: "agent",
          }),
        });
        return okToolResult(
          `Resolved plan ${data?.plan_id} (${data?.status}).`,
          data,
        );
      }

      if (name === "mbc_book_code") {
        const data = await this.apiRequest("POST", "/book", {
          body: compact({
            bookmaker: args["bookmaker"],
            plan_id: args["plan_id"],
            picks: args["picks"],
            to: args["to"],
            strict: args["strict"],
            accept_odds_change: args["accept_odds_change"],
          }),
        });
        return okToolResult(
          `Booked code ${data?.code ?? "fan-out"} (verified: ${data?.verified ?? true}).`,
          data,
        );
      }

      if (name === "mbc_start_tracking") {
        const data = await this.apiRequest("POST", "/track", {
          body: compact({
            code: args["code"],
            bookmaker: args["bookmaker"] ?? "sportybet",
            bookmaker_name: args["bookmaker_name"],
            games: args["games"],
            mode: args["mode"] ?? "ticket",
            label: args["label"],
            webhook_url: args["webhook_url"],
          }),
        });
        return okToolResult(`Started tracking ${data?.id}.`, data);
      }

      if (name === "mbc_get_tracking") {
        const trackId = String(args["track_id"] ?? "");
        if (trackId) {
          const data = await this.apiRequest("GET", `/track/${encodeURIComponent(trackId)}`);
          return okToolResult(`Track ${data?.id} (${data?.status}).`, data);
        }
        const data = await this.apiRequest("GET", "/tracks", {
          query: { status: args["status"] },
        });
        return okToolResult(`Listed ${data?.count ?? 0} tracks.`, data);
      }

      if (name === "mbc_stop_tracking") {
        const id = encodeURIComponent(String(args["track_id"] ?? ""));
        const data = await this.apiRequest("DELETE", `/track/${id}`);
        return okToolResult(`Stopped track ${id}.`, data);
      }

      if (name === "mbc_list_bankrolls") {
        const data = await this.apiRequest("GET", "/bankrolls", {
          query: { include_archived: args["include_archived"] },
        });
        return okToolResult(`Listed ${data?.items?.length ?? 0} bankrolls.`, data);
      }

      if (name === "mbc_get_bankroll") {
        const bankrollId = encodeURIComponent(String(args["bankroll_id"] ?? ""));
        if (!bankrollId) {
          return errorToolResult("invalid_request", "bankroll_id is required.");
        }
        const betId = String(args["bet_id"] ?? "");
        if (betId) {
          const data = await this.apiRequest(
            "GET",
            `/bankrolls/${bankrollId}/bets/${encodeURIComponent(betId)}`,
          );
          return okToolResult(`Loaded bet ${data?.id}.`, data);
        }
        if (args["bets"]) {
          const data = await this.apiRequest(
            "GET",
            `/bankrolls/${bankrollId}/bets`,
            {
              query: {
                status: args["status"],
                needs_settle: args["needs_settle"],
                limit: args["limit"],
                offset: args["offset"],
              },
            },
          );
          return okToolResult(`Listed ${data?.items?.length ?? 0} bets.`, data);
        }
        if (args["entries"]) {
          const data = await this.apiRequest(
            "GET",
            `/bankrolls/${bankrollId}/entries`,
            { query: { limit: args["limit"], offset: args["offset"] } },
          );
          return okToolResult(`Listed ${data?.items?.length ?? 0} entries.`, data);
        }
        const data = await this.apiRequest("GET", `/bankrolls/${bankrollId}`);
        return okToolResult(`Loaded bankroll ${data?.id}.`, data);
      }

      if (name === "mbc_create_bankroll") {
        const data = await this.apiRequest("POST", "/bankrolls", {
          body: compact({ name: args["name"], currency: args["currency"] }),
        });
        return okToolResult(`Created bankroll ${data?.id}.`, data);
      }

      if (name === "mbc_set_bankroll_archived") {
        const bankrollId = encodeURIComponent(String(args["bankroll_id"] ?? ""));
        if (!bankrollId) {
          return errorToolResult("invalid_request", "bankroll_id is required.");
        }
        const action = args["archived"] === false ? "unarchive" : "archive";
        const data = await this.apiRequest(
          "POST",
          `/bankrolls/${bankrollId}/${action}`,
          { body: {} },
        );
        return okToolResult(`Ran ${action} on ${data?.id}.`, data);
      }

      if (name === "mbc_log_bet") {
        const bankrollId = encodeURIComponent(String(args["bankroll_id"] ?? ""));
        if (!bankrollId) {
          return errorToolResult("invalid_request", "bankroll_id is required.");
        }
        const data = await this.apiRequest("POST", `/bankrolls/${bankrollId}/bets`, {
          body: compact({
            bookmaker: args["bookmaker"],
            bookmaker_name: args["bookmaker_name"],
            code: args["code"],
            games: args["games"],
            stake_minor: args["stake_minor"],
            odds: args["odds"],
            track: args["track"],
            track_id: args["track_id"],
            history_id: args["history_id"],
            label: args["label"],
            auto_settle: args["auto_settle"],
          }),
        });
        return okToolResult(`Logged bet ${data?.id}.`, data);
      }

      if (name === "mbc_settle_bet" || name === "mbc_resettle_bet") {
        const bankrollId = encodeURIComponent(String(args["bankroll_id"] ?? ""));
        const betId = encodeURIComponent(String(args["bet_id"] ?? ""));
        const action = name === "mbc_resettle_bet" ? "resettle" : "settle";
        const data = await this.apiRequest(
          "POST",
          `/bankrolls/${bankrollId}/bets/${betId}/${action}`,
          {
            body: compact({
              result: args["result"],
              odds: args["odds"],
              payout_minor: args["payout_minor"],
              note: args["note"],
            }),
          },
        );
        return okToolResult(`Ran ${action} on bet ${data?.id}.`, data);
      }

      if (name === "mbc_move_bankroll_money") {
        const bankrollId = encodeURIComponent(String(args["bankroll_id"] ?? ""));
        const direction = String(args["direction"] ?? "deposit");
        const path = direction === "withdraw" ? "withdrawals" : "deposits";
        const data = await this.apiRequest("POST", `/bankrolls/${bankrollId}/${path}`, {
          body: compact({ amount_minor: args["amount_minor"], note: args["note"] }),
        });
        return okToolResult(`Recorded ${direction}.`, data);
      }

      if (name === "mbc_search_fixtures") {
        const data = await this.apiRequest("GET", "/fixtures/search", {
          query: {
            q: args["q"],
            date: args["date"],
            sport: args["sport"],
            limit: args["limit"],
          },
        });
        return okToolResult(`Found ${data?.count ?? 0} fixtures.`, data);
      }

      if (name === "mbc_list_scoreable_markets") {
        const data = await this.apiRequest("GET", "/fixtures/markets");
        return okToolResult(`Loaded ${data?.count ?? 0} markets.`, data);
      }

      if (name === "mbc_create_job") {
        const data = await this.apiRequest("POST", "/jobs", {
          body: (args["job_payload"] as Record<string, unknown>) ?? {},
        });
        return okToolResult(`Created job ${data?.id}.`, data);
      }

      if (name === "mbc_get_jobs") {
        const jobId = String(args["job_id"] ?? "");
        if (jobId) {
          const data = await this.apiRequest("GET", `/jobs/${encodeURIComponent(jobId)}`);
          return okToolResult(`Job ${data?.id} (${data?.status}).`, data);
        }
        const data = await this.apiRequest("GET", "/jobs", {
          query: { limit: args["limit"], offset: args["offset"], status: args["status"] },
        });
        return okToolResult(`Listed ${(data?.items ?? []).length} jobs.`, data);
      }

      if (name === "mbc_cancel_job") {
        const id = encodeURIComponent(String(args["job_id"] ?? ""));
        const data = await this.apiRequest("DELETE", `/jobs/${id}`);
        return okToolResult(`Cancelled job ${id}.`, data);
      }

      if (name === "mbc_get_history") {
        const kind = String(args["kind"] ?? "conversions");
        if (kind !== "conversions" && kind !== "books") {
          return errorToolResult("invalid_request", "kind must be 'conversions' or 'books'.");
        }
        const rowId = String(args["row_id"] ?? "");
        const base = kind === "books" ? "/books" : "/history";
        if (rowId) {
          const data = await this.apiRequest("GET", `${base}/${encodeURIComponent(rowId)}`);
          return okToolResult(`Loaded ${kind === "books" ? "book" : "history row"} ${data?.id}.`, data);
        }
        const query =
          kind === "books"
            ? { limit: args["limit"], offset: args["offset"] }
            : {
                limit: args["limit"],
                offset: args["offset"],
                bookmaker: args["bookmaker"],
                target: args["target"],
                status: args["status"],
              };
        const data = await this.apiRequest("GET", base, { query });
        return okToolResult(`Listed ${(data?.items ?? []).length} ${kind === "books" ? "books" : "history rows"}.`, data);
      }

      if (name === "mbc_report_issue") {
        const data = await this.apiRequest("POST", "/feedback", {
          body: compact({
            kind: args["kind"],
            title: args["title"],
            description: args["description"],
            request_id: args["request_id"],
            code: args["code"],
            bookmaker: args["bookmaker"],
            tool: args["tool"],
            expected: args["expected"],
            actual: args["actual"],
          }),
        });
        return okToolResult(
          `Report ${data?.report_id} received. The team replies in the account's support thread.`,
          data,
        );
      }

      return errorToolResult("invalid_request", `Unknown tool: ${name}`);
    } catch (err) {
      const httpErr = err as HttpError;
      return errorToolResult(
        httpErr.code ?? "internal_error",
        httpErr.message ?? String(err),
        httpErr.payload ?? {},
        httpErr.nextAction,
        httpErr.requestId,
      );
    }
  }

  private async readResource(uri: string): Promise<Record<string, unknown>> {
    let payload: unknown;
    if (uri === "mbc://catalog/bookmakers") {
      payload = await this.apiRequest("GET", "/bookmakers", { authRequired: false });
    } else if (uri === "mbc://catalog/markets") {
      payload = await this.apiRequest("GET", "/markets", { authRequired: false });
    } else if (uri === "mbc://catalog/capabilities") {
      payload = await this.apiRequest("GET", "/capabilities", { authRequired: false });
    } else if (uri === "mbc://account/usage") {
      payload = await this.apiRequest("GET", "/usage");
    } else {
      throw new Error(`Unknown resource URI: ${uri}`);
    }
    return {
      contents: [
        {
          uri,
          mimeType: "application/json",
          text: JSON.stringify(payload, null, 2),
        },
      ],
    };
  }

  private getPrompt(
    name: string,
    args: Record<string, string>,
  ): Record<string, unknown> {
    if (name === "convert-to-all-bookmakers") {
      const code = args["code"] ?? "<CODE>";
      const from = args["from_bookmaker"] ?? "sportybet";
      const targets = args["targets"]
        ? ` to targets [${args["targets"]}]`
        : " to all supported bookmakers";
      return {
        description: `Convert ${code} from ${from}${targets}`,
        messages: [
          {
            role: "user",
            content: {
              type: "text",
              text: `Call \`mbc_convert_to_all\` with \`code='${code}'\` and \`from_bookmaker='${from}'\`${targets}. Present a table of Bookmaker, Converted Code, Games Converted, Target Odds, and Status. Use 'games' (never 'legs').`,
            },
          },
        ],
      };
    }
    if (name === "bulk-convert-codes") {
      return {
        description: "Bulk convert multiple booking codes",
        messages: [
          {
            role: "user",
            content: {
              type: "text",
              text: `Parse these source codes: ${args["codes_list"] ?? ""}. Call \`mbc_bulk_convert\` and show the converted codes grouped by each source slip.`,
            },
          },
        ],
      };
    }
    if (name === "split-slip") {
      return {
        description: "Split a booking code into smaller codes",
        messages: [
          {
            role: "user",
            content: {
              type: "text",
              text: `Split booking code \`${args["code"] ?? ""}\` on \`${args["bookmaker"] ?? "sportybet"}\` using \`mbc_split_code\` with method='${args["method"] ?? "equal"}', order='${args["order"] ?? "mixed"}', and value='${args["value"] ?? "2"}'.`,
            },
          },
        ],
      };
    }
    if (name === "build-slip-from-text") {
      return {
        description: "Resolve games and book a verified slip",
        messages: [
          {
            role: "user",
            content: {
              type: "text",
              text: `Build a new booking code on \`${args["bookmaker"] ?? "sportybet"}\` for: ${args["picks_text"] ?? ""}. First call \`mbc_resolve_picks\`, confirm any ambiguous games, and then call \`mbc_book_code\` with the plan_id.`,
            },
          },
        ],
      };
    }
    throw new Error(`Unknown prompt: ${name}`);
  }

  async handleMessage(msg: JsonRpcRequest): Promise<JsonRpcResponse | null> {
    if (!msg || msg.jsonrpc !== "2.0" || typeof msg.method !== "string") {
      return {
        jsonrpc: "2.0",
        id: msg?.id ?? null,
        error: { code: -32600, message: "Invalid JSON-RPC 2.0 request." },
      };
    }

    if (msg.id === undefined || msg.method.startsWith("notifications/")) {
      return null;
    }

    const params = (msg.params ?? {}) as Record<string, any>;

    if (msg.method === "initialize") {
      const requested = String(params["protocolVersion"] ?? DEFAULT_PROTOCOL);
      const negotiated = SUPPORTED_PROTOCOLS.has(requested)
        ? requested
        : DEFAULT_PROTOCOL;
      return {
        jsonrpc: "2.0",
        id: msg.id,
        result: {
          protocolVersion: negotiated,
          capabilities: {
            tools: { listChanged: false },
            resources: { subscribe: false, listChanged: false },
            prompts: { listChanged: false },
          },
          serverInfo: {
            name: SERVER_NAME,
            title: SERVER_TITLE,
            version: VERSION,
            websiteUrl: SERVER_WEBSITE_URL,
            icons: [...SERVER_ICONS],
          },
          // The chaining rule lives here, not in a tool description: it is
          // about the order between tools, so no single tool can state it.
          instructions: SERVER_INSTRUCTIONS,
        },
      };
    }

    if (msg.method === "ping") {
      return { jsonrpc: "2.0", id: msg.id, result: {} };
    }

    if (msg.method === "tools/list") {
      return {
        jsonrpc: "2.0",
        id: msg.id,
        result: { tools: MCP_TOOLS },
      };
    }

    if (msg.method === "resources/list") {
      return {
        jsonrpc: "2.0",
        id: msg.id,
        result: { resources: MCP_RESOURCES },
      };
    }

    if (msg.method === "prompts/list") {
      return {
        jsonrpc: "2.0",
        id: msg.id,
        result: { prompts: MCP_PROMPTS },
      };
    }

    if (msg.method === "tools/call") {
      const name = String(params["name"] ?? "");
      const args =
        typeof params["arguments"] === "object" && params["arguments"]
          ? (params["arguments"] as Record<string, any>)
          : {};
      const result = await this.callTool(name, args);
      return { jsonrpc: "2.0", id: msg.id, result };
    }

    if (msg.method === "resources/read") {
      try {
        const result = await this.readResource(String(params["uri"] ?? ""));
        return { jsonrpc: "2.0", id: msg.id, result };
      } catch (err) {
        return {
          jsonrpc: "2.0",
          id: msg.id,
          error: {
            code: -32001,
            message: err instanceof Error ? err.message : String(err),
          },
        };
      }
    }

    if (msg.method === "prompts/get") {
      try {
        const result = this.getPrompt(
          String(params["name"] ?? ""),
          (params["arguments"] as Record<string, string>) ?? {},
        );
        return { jsonrpc: "2.0", id: msg.id, result };
      } catch (err) {
        return {
          jsonrpc: "2.0",
          id: msg.id,
          error: {
            code: -32602,
            message: err instanceof Error ? err.message : String(err),
          },
        };
      }
    }

    return {
      jsonrpc: "2.0",
      id: msg.id,
      error: { code: -32601, message: `Method not found: '${msg.method}'.` },
    };
  }
}
