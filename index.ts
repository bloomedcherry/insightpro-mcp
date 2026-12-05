interface Env {
  INSIGHTPRO_API_BASE?: string;
}

const DEFAULT_BASE = "https://insightpro-api.einsia.ai";

const CORS_HEADERS: Record<string, string> = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, POST, DELETE, OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type, Accept, Authorization, Mcp-Session-Id, MCP-Protocol-Version",
  "Access-Control-Expose-Headers": "Mcp-Session-Id",
  "Access-Control-Max-Age": "86400",
};

const TOOLS = [
  {
    name: "get_stats",
    description: "Get InsightPro corpus statistics (domains, papers, insights, problems).",
    inputSchema: { type: "object", properties: {} },
  },
  {
    name: "search_domains",
    description: "Search InsightPro research domains by natural-language question or keywords to find domain_id.",
    inputSchema: {
      type: "object",
      properties: {
        query: { type: "string", description: "Research question or keywords", default: "" },
        limit: { type: "integer", minimum: 1, maximum: 100, default: 10 },
        semantic: { type: "boolean", default: true, description: "Try semantic search first, fallback to keyword search" },
      },
    },
  },
  {
    name: "get_domain",
    description: "Get metadata and entry counts for a specific domain_id.",
    inputSchema: {
      type: "object",
      properties: { domain_id: { type: "string" } },
      required: ["domain_id"],
    },
  },
  {
    name: "list_domain_entries",
    description: "Fetch insights or problems in a domain with automatic cursor pagination.",
    inputSchema: {
      type: "object",
      properties: {
        domain_id: { type: "string" },
        kind: { type: "string", enum: ["insight", "problem"], default: "insight" },
        max_items: { type: "integer", minimum: 1, maximum: 1000, default: 100 },
        brief: { type: "boolean", default: true, description: "Return compact fields to save context tokens" },
      },
      required: ["domain_id"],
    },
  },
  {
    name: "search_knowledge",
    description: "BM25 keyword search across all InsightPro domains for insights or problems.",
    inputSchema: {
      type: "object",
      properties: {
        query: { type: "string", description: "English search keywords or mechanism phrase" },
        kind: { type: "string", enum: ["insight", "problem"], default: "insight" },
        mode: { type: "string", enum: ["all", "any"], default: "all" },
        limit: { type: "integer", minimum: 1, maximum: 100, default: 20 },
      },
      required: ["query"],
    },
  },
  {
    name: "get_entry",
    description: "Get full details (mechanism, conditions, member records, paper IDs) for a single entry_id.",
    inputSchema: {
      type: "object",
      properties: { entry_id: { type: "string" } },
      required: ["entry_id"],
    },
  },
  {
    name: "get_papers",
    description: "Fetch source paper metadata, abstracts, and structured paper cards by numeric InsightPro paper_ids.",
    inputSchema: {
      type: "object",
      properties: {
        paper_ids: {
          type: "array",
          items: { type: "integer" },
          minItems: 1,
          maxItems: 50,
        },
      },
      required: ["paper_ids"],
    },
  },
];

async function apiFetch(
  base: string,
  path: string,
  opts?: { method?: string; params?: Record<string, string | number>; body?: unknown }
): Promise<any> {
  const url = new URL(path, base.endsWith("/") ? base : `${base}/`);
  if (opts?.params) {
    for (const [k, v] of Object.entries(opts.params)) {
      url.searchParams.set(k, String(v));
    }
  }
  const resp = await fetch(url.toString(), {
    method: opts?.method ?? "GET",
    headers: {
      Accept: "application/json",
      ...(opts?.body ? { "Content-Type": "application/json" } : {}),
    },
    body: opts?.body ? JSON.stringify(opts.body) : undefined,
  });
  if (!resp.ok) {
    return { ok: false, error: `HTTP ${resp.status} on ${path}`, detail: (await resp.text()).slice(0, 500) };
  }
  return resp.json();
}

async function callTool(baseUrl: string, name: string, args: Record<string, any> = {}): Promise<any> {
  switch (name) {
    case "get_stats":
      return apiFetch(baseUrl, "/api/v1/stats");

    case "search_domains": {
      const q = String(args.query ?? "").trim();
      const limit = Math.max(1, Math.min(Number(args.limit ?? 10), 100));
      const semantic = args.semantic !== false;
      if (semantic && q) {
        const res = await apiFetch(baseUrl, "/api/v1/domains/search", { params: { q, limit } });
        if (res?.ok !== false) return res;
      }
      const params: Record<string, string | number> = { limit };
      if (q) params.q = q;
      return apiFetch(baseUrl, "/api/v1/domains", { params });
    }

    case "get_domain":
      return apiFetch(baseUrl, `/api/v1/domains/${encodeURIComponent(String(args.domain_id))}`);

    case "list_domain_entries": {
      const domainId = String(args.domain_id);
      const kind = args.kind === "problem" ? "problem" : "insight";
      const maxItems = Math.max(1, Math.min(Number(args.max_items ?? 100), 1000));
      const brief = args.brief !== false;
      const path = `/api/v1/domains/${encodeURIComponent(domainId)}/${kind === "insight" ? "insights" : "problems"}`;

      const items: any[] = [];
      const seenIds = new Set<string>();
      const seenCursors = new Set<string>();
      let after: string | undefined;

      for (let pageIdx = 0; pageIdx < 15 && items.length < maxItems; pageIdx++) {
        const params: Record<string, string | number> = { limit: 100 };
        if (after) params.after = after;
        const resp = await apiFetch(baseUrl, path, { params });
        if (resp?.ok === false) return resp;

        for (const row of resp.data ?? []) {
          const rid = String(row.id ?? "");
          if (rid && seenIds.has(rid)) continue;
          if (rid) seenIds.add(rid);
          items.push(
            brief
              ? {
                  id: row.id,
                  tier: row.tier,
                  statement: row.statement,
                  paper_count: row.paper_count,
                  supporting_paper_ids: (row.supporting_paper_ids ?? []).slice(0, 10),
                }
              : row
          );
          if (items.length >= maxItems) break;
        }

        const nextAfter = resp.page?.next_after;
        if (!resp.page?.has_more || !nextAfter || seenCursors.has(nextAfter)) break;
        seenCursors.add(nextAfter);
        after = nextAfter;
      }
      return { ok: true, domain_id: domainId, kind, count: items.length, data: items };
    }

    case "search_knowledge": {
      const q = String(args.query ?? "");
      const kind = args.kind === "problem" ? "problem" : "insight";
      const mode = args.mode === "any" ? "any" : "all";
      const limit = Math.max(1, Math.min(Number(args.limit ?? 20), 100));
      return apiFetch(baseUrl, "/api/v1/search", { params: { q, kind, mode, limit } });
    }

    case "get_entry":
      return apiFetch(baseUrl, `/api/v1/entries/${encodeURIComponent(String(args.entry_id))}`);

    case "get_papers": {
      const ids = [...new Set((args.paper_ids ?? []).map((x: any) => Number(x)).filter(Number.isInteger))];
      if (ids.length === 0) return { ok: true, data: [] };
      if (ids.length === 1) return apiFetch(baseUrl, `/api/v1/papers/${ids[0]}`);
      return apiFetch(baseUrl, "/api/v1/papers/batch", { method: "POST", body: { ids } });
    }

    default:
      throw new Error(`Unknown tool: ${name}`);
  }
}

async function handleJsonRpc(msg: any, baseUrl: string): Promise<any | null> {
  const { id, method, params } = msg ?? {};

  // Notifications have no id -> no JSON-RPC response body
  if (id === undefined || id === null) {
    if (typeof method === "string" && method.startsWith("notifications/")) {
      return null;
    }
  }

  if (method === "initialize") {
    const requestedVersion = typeof params?.protocolVersion === "string" ? params.protocolVersion : "2025-03-26";
    return {
      jsonrpc: "2.0",
      id,
      result: {
        protocolVersion: requestedVersion,
        capabilities: { tools: {} },
        serverInfo: { name: "insightpro", version: "1.0.0" },
        instructions:
          "Read-only access to the InsightPro AI research knowledge base. Always cite real entry_id and numeric paper_id returned by these tools.",
      },
    };
  }

  if (method === "ping") {
    return { jsonrpc: "2.0", id, result: {} };
  }

  if (method === "tools/list") {
    return { jsonrpc: "2.0", id, result: { tools: TOOLS } };
  }

  if (method === "tools/call") {
    try {
      const data = await callTool(baseUrl, params?.name, params?.arguments ?? {});
      return {
        jsonrpc: "2.0",
        id,
        result: {
          content: [{ type: "text", text: JSON.stringify(data, null, 2) }],
          isError: data?.ok === false,
        },
      };
    } catch (err: any) {
      return {
        jsonrpc: "2.0",
        id,
        result: {
          content: [{ type: "text", text: `Tool error: ${err?.message ?? String(err)}` }],
          isError: true,
        },
      };
    }
  }

  return {
    jsonrpc: "2.0",
    id: id ?? null,
    error: { code: -32601, message: `Method not found: ${method}` },
  };
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json", ...CORS_HEADERS },
  });
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);
    const baseUrl = (env.INSIGHTPRO_API_BASE || DEFAULT_BASE).replace(/\/+$/, "");

    if (request.method === "OPTIONS") {
      return new Response(null, { status: 204, headers: CORS_HEADERS });
    }

    if (url.pathname === "/" && request.method === "GET") {
      return jsonResponse({ ok: true, service: "insightpro-mcp", mcp_endpoint: "/mcp" });
    }

    if (url.pathname !== "/mcp" && url.pathname !== "/") {
      return new Response("Not Found", { status: 404, headers: CORS_HEADERS });
    }

    if (request.method === "GET") {
      return new Response("Method Not Allowed", { status: 405, headers: CORS_HEADERS });
    }

    if (request.method === "DELETE") {
      return new Response(null, { status: 204, headers: CORS_HEADERS });
    }

    if (request.method !== "POST") {
      return new Response("Method Not Allowed", { status: 405, headers: CORS_HEADERS });
    }

    let payload: any;
    try {
      payload = await request.json();
    } catch {
      return jsonResponse({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "Parse error" } }, 400);
    }

    if (Array.isArray(payload)) {
      const responses = (await Promise.all(payload.map((m) => handleJsonRpc(m, baseUrl)))).filter(Boolean);
      if (responses.length === 0) return new Response(null, { status: 202, headers: CORS_HEADERS });
      return jsonResponse(responses);
    }

    const result = await handleJsonRpc(payload, baseUrl);
    if (result === null) {
      return new Response(null, { status: 202, headers: CORS_HEADERS });
    }
    return jsonResponse(result);
  },
} satisfies ExportedHandler<Env>;
