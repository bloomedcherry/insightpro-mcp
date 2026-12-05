import { McpServer } from "@modelcontextprotocol/server";
import { createMcpHandler } from "agents/mcp/server";
import { z } from "zod";

interface Env {
  INSIGHTPRO_API_BASE?: string;
}

const DEFAULT_BASE = "https://insightpro-api.einsia.ai";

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

function asText(data: unknown) {
  return { content: [{ type: "text" as const, text: JSON.stringify(data, null, 2) }] };
}

function makeServer(baseUrl: string) {
  const server = new McpServer({ name: "insightpro", version: "1.0.0" });

  server.registerTool(
    "get_stats",
    { description: "Get InsightPro corpus statistics (domains, papers, insights, problems)." },
    async () => asText(await apiFetch(baseUrl, "/api/v1/stats"))
  );

  server.registerTool(
    "search_domains",
    {
      description: "Search InsightPro research domains by natural-language question or keywords to find domain_id.",
      inputSchema: {
        query: z.string().default("").describe("Research question or keywords"),
        limit: z.number().int().min(1).max(100).default(10),
        semantic: z.boolean().default(true).describe("Try semantic domain search first, fallback to keyword search"),
      },
    },
    async ({ query, limit, semantic }) => {
      const q = query.trim();
      if (semantic && q) {
        const res = await apiFetch(baseUrl, "/api/v1/domains/search", { params: { q, limit } });
        if (res?.ok !== false) return asText(res);
      }
      const params: Record<string, string | number> = { limit };
      if (q) params.q = q;
      return asText(await apiFetch(baseUrl, "/api/v1/domains", { params }));
    }
  );

  server.registerTool(
    "get_domain",
    {
      description: "Get metadata and entry counts for a specific domain_id.",
      inputSchema: { domain_id: z.string() },
    },
    async ({ domain_id }) => asText(await apiFetch(baseUrl, `/api/v1/domains/${encodeURIComponent(domain_id)}`))
  );

  server.registerTool(
    "list_domain_entries",
    {
      description: "Fetch insights or problems in a domain with automatic cursor pagination.",
      inputSchema: {
        domain_id: z.string(),
        kind: z.enum(["insight", "problem"]).default("insight"),
        max_items: z.number().int().min(1).max(1000).default(100),
        brief: z.boolean().default(true).describe("Return compact fields to save context tokens"),
      },
    },
    async ({ domain_id, kind, max_items, brief }) => {
      const path = `/api/v1/domains/${encodeURIComponent(domain_id)}/${kind === "insight" ? "insights" : "problems"}`;
      const items: any[] = [];
      const seenIds = new Set<string>();
      const seenCursors = new Set<string>();
      let after: string | undefined;

      // 上限 15 页，确保不触发 Cloudflare Workers 免费版的单次子请求上限（50 次）
      for (let pageIdx = 0; pageIdx < 15 && items.length < max_items; pageIdx++) {
        const params: Record<string, string | number> = { limit: 100 };
        if (after) params.after = after;
        const resp = await apiFetch(baseUrl, path, { params });
        if (resp?.ok === false) return asText(resp);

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
          if (items.length >= max_items) break;
        }

        const nextAfter = resp.page?.next_after;
        if (!resp.page?.has_more || !nextAfter || seenCursors.has(nextAfter)) break;
        seenCursors.add(nextAfter);
        after = nextAfter;
      }

      return asText({ ok: true, domain_id, kind, count: items.length, data: items });
    }
  );

  server.registerTool(
    "search_knowledge",
    {
      description: "BM25 keyword search across all InsightPro domains for insights or problems.",
      inputSchema: {
        query: z.string().describe("English search keywords or mechanism phrase"),
        kind: z.enum(["insight", "problem"]).default("insight"),
        mode: z.enum(["all", "any"]).default("all"),
        limit: z.number().int().min(1).max(100).default(20),
      },
    },
    async ({ query, kind, mode, limit }) =>
      asText(await apiFetch(baseUrl, "/api/v1/search", { params: { q: query, kind, mode, limit } }))
  );

  server.registerTool(
    "get_entry",
    {
      description: "Get full details (mechanism, conditions, member records, paper IDs) for a single entry_id.",
      inputSchema: { entry_id: z.string() },
    },
    async ({ entry_id }) => asText(await apiFetch(baseUrl, `/api/v1/entries/${encodeURIComponent(entry_id)}`))
  );

  server.registerTool(
    "get_papers",
    {
      description: "Fetch source paper metadata, abstracts, and structured paper cards by numeric InsightPro paper_ids.",
      inputSchema: { paper_ids: z.array(z.number().int()).min(1).max(50) },
    },
    async ({ paper_ids }) => {
      const unique = [...new Set(paper_ids)];
      if (unique.length === 1) {
        return asText(await apiFetch(baseUrl, `/api/v1/papers/${unique[0]}`));
      }
      return asText(await apiFetch(baseUrl, "/api/v1/papers/batch", { method: "POST", body: { ids: unique } }));
    }
  );

  return server;
}

export default {
  fetch(request: Request, env: Env, ctx: ExecutionContext) {
    const baseUrl = (env.INSIGHTPRO_API_BASE || DEFAULT_BASE).replace(/\/+$/, "");
    const handler = createMcpHandler(() => makeServer(baseUrl));
    return handler(request, env, ctx);
  },
} satisfies ExportedHandler<Env>;