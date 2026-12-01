export interface McpToolDefinition {
  name: string;
  title: string;
  description: string;
  inputSchema: Record<string, unknown>;
  outputSchema: Record<string, unknown>;
  annotations: {
    readOnlyHint: boolean;
    destructiveHint: boolean;
    idempotentHint: boolean;
    openWorldHint: boolean;
  };
}

export interface McpResourceDefinition {
  uri: string;
  name: string;
  description: string;
  mimeType: string;
}

export interface McpPromptDefinition {
  name: string;
  description: string;
  arguments: Array<{
    name: string;
    description: string;
    required: boolean;
  }>;
}

// The tool list is generated from the remote server; see scripts/gen_mcp_tools.py.
export { MCP_TOOLS } from "./tools.generated.js";

export const MCP_RESOURCES: readonly McpResourceDefinition[] = [
  {
    uri: "mbc://catalog/bookmakers",
    name: "Supported Bookmakers & Capabilities",
    description: "Every supported bookmaker: canonical keys, aliases, code regex hints, and capability flags.",
    mimeType: "application/json",
  },
  {
    uri: "mbc://catalog/markets",
    name: "Canonical Market & Outcome Catalog",
    description: "Canonical market names and valid outcome identifiers for resolving and booking games.",
    mimeType: "application/json",
  },
  {
    uri: "mbc://catalog/capabilities",
    name: "API Manifest, Prices & Limits",
    description: "Machine-readable manifest of routes, credit prices, limits, and enums.",
    mimeType: "application/json",
  },
  {
    uri: "mbc://account/usage",
    name: "Caller Account, Plan & Charges",
    description: "The authorized account, plan, current key, API credits, regular credits (5 lifetime on Free, daily on paid plans), paginated recent charges, and active limits.",
    mimeType: "application/json",
  },
];

export const MCP_PROMPTS: readonly McpPromptDefinition[] = [
  {
    name: "convert-to-all-bookmakers",
    description:
      "Convert one booking code to all supported bookmakers and summarize every new code and any unmappable games.",
    arguments: [
      { name: "code", description: "Source booking code", required: true },
      { name: "from_bookmaker", description: "Source bookmaker key or alias", required: true },
      {
        name: "targets",
        description: "Optional comma-separated target bookmakers (omit for all)",
        required: false,
      },
    ],
  },
  {
    name: "bulk-convert-codes",
    description: "Bulk convert 2 to 4 booking codes across all or selected bookmakers.",
    arguments: [
      {
        name: "codes_list",
        description: "List of codes with bookmakers, e.g. 'sportybet:7B9A2F, bet9ja:5B9JA12'",
        required: true,
      },
      { name: "targets", description: "Optional target bookmakers (omit for all)", required: false },
    ],
  },
  {
    name: "split-slip",
    description:
      "Split one booking code into 2 to 20 smaller codes using Equal, By batches, Target odds, or Custom counts.",
    arguments: [
      { name: "code", description: "Booking code to split", required: true },
      { name: "bookmaker", description: "Bookmaker key or alias", required: true },
      {
        name: "method",
        description: "Split method: equal, by_batches, target_odds, or custom",
        required: false,
      },
      { name: "order", description: "Game order: mixed or by_start_time", required: false },
      {
        name: "value",
        description: "Number of codes (2-20), target odds (e.g. 5.0), or custom game counts (e.g. 3,3,2)",
        required: false,
      },
    ],
  },
  {
    name: "build-slip-from-text",
    description: "Resolve natural-language games into a 10-minute plan and book a verified code.",
    arguments: [
      { name: "bookmaker", description: "Target bookmaker key or alias", required: true },
      {
        name: "picks_text",
        description: "Games and markets to book (e.g. 'Arsenal vs Chelsea Over 2.5, Real Madrid to win')",
        required: true,
      },
    ],
  },
];
