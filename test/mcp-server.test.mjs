import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";

import { McpServer, MCP_TOOLS, MCP_RESOURCES, MCP_PROMPTS } from "../dist/index.js";

function createMockApi(handler) {
  const requests = [];
  const server = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const bodyText = Buffer.concat(chunks).toString("utf8");
    const parsed = bodyText ? JSON.parse(bodyText) : null;
    requests.push({
      method: req.method,
      path: req.url,
      headers: req.headers,
      body: parsed,
    });
    const out = handler(req, parsed) ?? { status: 200, json: { ok: true } };
    res.writeHead(out.status ?? 200, {
      "Content-Type": out.contentType ?? "application/json",
      ...(out.headers ?? {}),
    });
    if (out.raw) {
      res.end(out.raw);
    } else {
      res.end(JSON.stringify(out.json ?? { ok: true }));
    }
  });

  return new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => {
      const addr = server.address();
      resolve({
        baseUrl: `http://127.0.0.1:${addr.port}/v1`,
        requests,
        close: () => new Promise((r) => server.close(r)),
      });
    });
  });
}

test("initialize, tools/list, resources/list, and prompts/list work and enforce vocabulary rules", async () => {
  const mcp = new McpServer({ apiKey: "mbc_live_test" });

  const init = await mcp.handleMessage({
    jsonrpc: "2.0",
    id: 1,
    method: "initialize",
    params: { protocolVersion: "2025-06-18" },
  });
  assert.equal(init.result.protocolVersion, "2025-06-18");
  assert.equal(init.result.serverInfo.name, "managebetcodes-mcp");
  // The stdio client used to receive no guidance at all. The chaining rule is
  // the one thing no per-tool description can carry, so it must be here.
  assert.equal(typeof init.result.instructions, "string");
  assert.ok(init.result.instructions.includes("several asks"));
  assert.ok(init.result.instructions.includes("own tool call"));

  const notif = await mcp.handleMessage({
    jsonrpc: "2.0",
    method: "notifications/initialized",
  });
  assert.equal(notif, null);

  const tools = await mcp.handleMessage({
    jsonrpc: "2.0",
    id: 2,
    method: "tools/list",
  });
  assert.equal(tools.result.tools.length, 33);
  for (const t of MCP_TOOLS) {
    assert.equal(t.description.toLowerCase().includes("legs"), false, t.name);
  }
  assert.equal(MCP_RESOURCES.length, 4);
  assert.equal(MCP_PROMPTS.length, 4);
});

test("missing API key on paid tool returns actionable isError result", async () => {
  const mcp = new McpServer({ apiKey: "" });
  const res = await mcp.handleMessage({
    jsonrpc: "2.0",
    id: 5,
    method: "tools/call",
    params: {
      name: "mbc_convert_code",
      arguments: {
        code: "7B9A2F",
        from_bookmaker: "sportybet",
        to_bookmakers: "1xng",
      },
    },
  });
  assert.equal(res.result.isError, true);
  assert.equal(res.result.structuredContent.error.code, "invalid_key");
});

test("tools/call maps split, convert_to_all, bulk_convert, and image view to /v1 routes", async (t) => {
  const api = await createMockApi((req) => {
    if (req.url?.startsWith("/v1/jobs/")) {
      return {
        status: 200,
        json: {
          id: "job_test",
          status: "done",
          credits_used: 4,
          results: [
            {
              source: { key: "sportybet", code: "7B9A2F" },
              results: [
                { target: { key: "1xng" }, success: true, code: "A1B2C" },
              ],
            },
          ],
        },
      };
    }
    if (
      req.url === "/v1/convert/all" ||
      req.url === "/v1/convert/bulk"
    ) {
      return {
        status: 202,
        json: { success: true, job_id: "job_test", status: "queued" },
      };
    }
    if (req.url?.startsWith("/v1/view/image")) {      return {
        status: 200,
        contentType: "image/png",
        headers: { "X-MBC-Credits-Charged": "2" },
        raw: Buffer.from([137, 80, 78, 71]),
      };
    }
    return {
      status: 200,
      json: {
        success: true,
        source_code: "7B9A2F",
        created_count: 2,
        count: 2,
        new_codes: ["SP1", "SP2"],
        successful_pairs: 2,
        pairs: 2,
        credits_charged: 4,
      },
    };
  });
  t.after(() => api.close());

  const mcp = new McpServer({ apiKey: "mbc_live_test", baseUrl: api.baseUrl });

  const splitRes = await mcp.handleMessage({
    jsonrpc: "2.0",
    id: 10,
    method: "tools/call",
    params: {
      name: "mbc_split_code",
      arguments: {
        code: "7B9A2F",
        bookmaker: "sportybet",
        method: "target_odds",
        order: "by_start_time",
        target_odds: 5.0,
      },
    },
  });
  assert.equal(splitRes.result.isError, false);
  assert.deepEqual(splitRes.result.structuredContent.new_codes, ["SP1", "SP2"]);

  const allRes = await mcp.handleMessage({
    jsonrpc: "2.0",
    id: 11,
    method: "tools/call",
    params: {
      name: "mbc_convert_to_all",
      arguments: {
        code: "7B9A2F",
        from_bookmaker: "sportybet",
        targets: ["1xng", "bet9ja"],
      },
    },
  });
  assert.equal(allRes.result.isError, false);

  const bulkRes = await mcp.handleMessage({
    jsonrpc: "2.0",
    id: 12,
    method: "tools/call",
    params: {
      name: "mbc_bulk_convert",
      arguments: {
        codes: [
          { code: "7B9A2F", from_bookmaker: "sportybet" },
          { code: "5B9JA12", from_bookmaker: "bet9ja" },
        ],
        targets: ["1xng"],
      },
    },
  });
  assert.equal(bulkRes.result.isError, false);

  const imgRes = await mcp.handleMessage({
    jsonrpc: "2.0",
    id: 13,
    method: "tools/call",
    params: {
      name: "mbc_view_slip_image",
      arguments: { code: "7B9A2F", bookmaker: "sportybet" },
    },
  });
  assert.equal(imgRes.result.isError, false);
  assert.equal(imgRes.result.content[0].type, "image");
  assert.equal(imgRes.result.content[0].mimeType, "image/png");

  assert.deepEqual(
    api.requests.map((r) => [r.method, r.path.split("?")[0]]),
    [
      ["POST", "/v1/split"],
      ["POST", "/v1/convert/all"],
      ["POST", "/v1/convert/bulk"],
      ["GET", "/v1/view/image"],
    ],
  );
  assert.equal(api.requests[0].body.pattern, "target_odds");
  assert.equal(api.requests[0].body.order, "by_start_time");
  assert.equal(api.requests[0].body.target_odds, 5.0);
  // target_odds chooses its own count, and the API refuses a call carrying
  // both. The package used to send its default count on every split, which
  // would have made every target-odds split over stdio a refused two-ask call.
  assert.equal(
    "count" in api.requests[0].body,
    false,
    "a target_odds split must not send count",
  );
});

test("tools/call posts feedback and reports zero credits", async (t) => {
  const api = await createMockApi((req) => {
    if (req.url === "/v1/feedback") {
      return {
        status: 201,
        json: { report_id: 77, created: true, credits_charged: 0 },
      };
    }
    return { status: 200, json: {} };
  });
  t.after(() => api.close());

  const mcp = new McpServer({ apiKey: "mbc_live_test", baseUrl: api.baseUrl });
  const res = await mcp.handleMessage({
    jsonrpc: "2.0",
    id: 30,
    method: "tools/call",
    params: {
      name: "mbc_report_issue",
      arguments: {
        kind: "bug",
        title: "Merge dropped games",
        description: "Two games were missing.",
        request_id: "req_1",
        code: "ABC123",
        bookmaker: "sportybet",
        tool: "mbc_merge_codes",
      },
    },
  });

  assert.equal(res.result.isError, false);
  assert.deepEqual(res.result.structuredContent, {
    report_id: 77,
    created: true,
    credits_charged: 0,
  });
  const [request] = api.requests;
  assert.equal(request.method, "POST");
  assert.equal(request.path, "/v1/feedback");
  assert.deepEqual(request.body, {
    kind: "bug",
    title: "Merge dropped games",
    description: "Two games were missing.",
    request_id: "req_1",
    code: "ABC123",
    bookmaker: "sportybet",
    tool: "mbc_merge_codes",
  });
});

test("mbc_get_usage summarises free lifetime credits without a reset", async (t) => {
  const api = await createMockApi((req) => {
    if (req.url?.startsWith("/v1/usage")) {
      return {
        json: {
          account: {
            id: "ba_1",
            name: "Test User",
            email_masked: "t***@example.com",
          },
          plan: { name: "Free" },
          regular_credits: {
            period: "lifetime",
            used: 0,
            limit: 5,
            remaining: 5,
            resets_at: null,
          },
          api_credits: { total_remaining: 0 },
          keys: [{ id: "key_1", name: "MCP (OAuth)", current: true }],
        },
      };
    }
    return { status: 200, json: {} };
  });
  t.after(() => api.close());

  const mcp = new McpServer({ apiKey: "mbc_live_test", baseUrl: api.baseUrl });
  const res = await mcp.handleMessage({
    jsonrpc: "2.0",
    id: 31,
    method: "tools/call",
    params: { name: "mbc_get_usage", arguments: {} },
  });

  assert.equal(res.result.isError, false);
  const text = res.result.content[0].text;
  const summary = text.split("\n\n```json")[0];
  assert.match(summary, /0 of 5 lifetime credits used \(5 left; no reset\)/);
  assert.equal(summary.includes("daily"), false);
});

test("mbc_get_usage omits the period and reset when period is absent", async (t) => {
  const api = await createMockApi((req) => {
    if (req.url?.startsWith("/v1/usage")) {
      return {
        json: {
          account: { id: "ba_1", name: "Test User", email_masked: null },
          plan: { name: "Free" },
          regular_credits: { used: 2, limit: 10, remaining: 8 },
          api_credits: { total_remaining: 0 },
          keys: [{ id: "key_1", name: "MCP (OAuth)", current: true }],
        },
      };
    }
    return { status: 200, json: {} };
  });
  t.after(() => api.close());

  const mcp = new McpServer({ apiKey: "mbc_live_test", baseUrl: api.baseUrl });
  const res = await mcp.handleMessage({
    jsonrpc: "2.0",
    id: 32,
    method: "tools/call",
    params: { name: "mbc_get_usage", arguments: {} },
  });

  const summary = res.result.content[0].text.split("\n\n```json")[0];
  assert.match(summary, /2 of 10 credits used \(8 left\)/);
  assert.equal(summary.includes("daily"), false);
  assert.equal(summary.includes("lifetime"), false);
  assert.equal(summary.includes("reset"), false);
});

test("mbc_get_usage says reset time unavailable for a daily payload without a reset", async (t) => {
  const api = await createMockApi((req) => {
    if (req.url?.startsWith("/v1/usage")) {
      return {
        json: {
          account: { id: "ba_1", name: "Test User", email_masked: null },
          plan: { name: "Starter" },
          regular_credits: {
            period: "daily",
            used: 3,
            limit: 28,
            remaining: 25,
          },
          api_credits: { total_remaining: 0 },
          keys: [{ id: "key_1", name: "MCP (OAuth)", current: true }],
        },
      };
    }
    return { status: 200, json: {} };
  });
  t.after(() => api.close());

  const mcp = new McpServer({ apiKey: "mbc_live_test", baseUrl: api.baseUrl });
  const res = await mcp.handleMessage({
    jsonrpc: "2.0",
    id: 33,
    method: "tools/call",
    params: { name: "mbc_get_usage", arguments: {} },
  });

  const summary = res.result.content[0].text.split("\n\n```json")[0];
  assert.match(
    summary,
    /3 of 28 daily credits used \(25 left; reset time unavailable\)/,
  );
});

test("mbc_search_events omits markets by default and forwards include_markets when set", async (t) => {
  const api = await createMockApi((req) => {
    if (req.url === "/v1/events/search") {
      return {
        status: 200,
        json: {
          results: [
            {
              query: { q: "Arsenal vs Chelsea" },
              events: [
                {
                  event_id: "sr:match:100",
                  home: "Arsenal",
                  away: "Chelsea",
                },
              ],
            },
          ],
        },
      };
    }
    return { status: 200, json: {} };
  });
  t.after(() => api.close());

  const mcp = new McpServer({ apiKey: "mbc_live_test", baseUrl: api.baseUrl });
  const defaultRes = await mcp.handleMessage({
    jsonrpc: "2.0",
    id: 34,
    method: "tools/call",
    params: {
      name: "mbc_search_events",
      arguments: {
        bookmaker: "sportybet",
        queries: [{ q: "Arsenal vs Chelsea" }],
      },
    },
  });
  assert.equal(defaultRes.result.isError, false);

  const explicitRes = await mcp.handleMessage({
    jsonrpc: "2.0",
    id: 35,
    method: "tools/call",
    params: {
      name: "mbc_search_events",
      arguments: {
        bookmaker: "sportybet",
        queries: [{ q: "Arsenal vs Chelsea" }],
        include_markets: true,
      },
    },
  });
  assert.equal(explicitRes.result.isError, false);

  assert.equal(api.requests.length, 2);
  assert.equal(api.requests[0].method, "POST");
  assert.equal(api.requests[0].path, "/v1/events/search");
  assert.equal(api.requests[0].body.include_markets, false);
  assert.equal(api.requests[1].body.include_markets, true);
});

test("mbc_get_event_markets forwards view, market, q, and names_only", async (t) => {
  const api = await createMockApi((req) => {
    if (req.url.startsWith("/v1/events/sr%3Amatch%3A100/markets")) {
      return {
        status: 200,
        json: {
          event_id: "sr:match:100",
          count: 1,
          truncated: false,
          keys: ["football:full:goals:result_3way:any"],
          displays: ["1X2"],
        },
      };
    }
    return { status: 200, json: {} };
  });
  t.after(() => api.close());

  const mcp = new McpServer({ apiKey: "mbc_live_test", baseUrl: api.baseUrl });
  const res = await mcp.handleMessage({
    jsonrpc: "2.0",
    id: 36,
    method: "tools/call",
    params: {
      name: "mbc_get_event_markets",
      arguments: {
        bookmaker: "sportybet",
        event_id: "sr:match:100",
        view: "all",
        market: ["football:full:goals:result_3way:any", "Over/Under"],
        q: "shot",
        names_only: true,
      },
    },
  });
  assert.equal(res.result.isError, false);
  assert.match(res.result.content[0].text, /Found 1 markets/);

  assert.equal(api.requests.length, 1);
  const url = new URL(api.requests[0].path, "http://example.test");
  assert.equal(url.searchParams.get("bookmaker"), "sportybet");
  assert.equal(url.searchParams.get("view"), "all");
  assert.deepEqual(url.searchParams.getAll("market"), [
    "football:full:goals:result_3way:any",
    "Over/Under",
  ]);
  assert.equal(url.searchParams.get("q"), "shot");
  assert.equal(url.searchParams.get("names_only"), "true");
});
