import "dotenv/config";
import express from "express";
import { randomUUID } from "crypto";
import { SSEServerTransport } from "@modelcontextprotocol/sdk/server/sse.js";
import { constants, getEnv } from "./config";
import { createLogger } from "./observability/logger";
import { RegistryLoader } from "./registry/loader";
import { createToolYourProfileId } from "./auth/profile-id";
import { defsCache } from "./registry/defs-cache";
import { payloadStore } from "./payloads/store";
import { runStore } from "./runs/store";
import { serializeRunPoll } from "./runs/serialize";
import { registerHealthRoutes } from "./health/routes";
import { registerDiscoveryRoutes } from "./discovery/routes";
import { createToolYourMcpServer } from "./tools/mcp-tools";
import { exchangeOAuthAccessToken, validateApiKey } from "./auth/session";
import { handleStatelessMcpHttpRequest } from "./transport/stateless-http";

const env = getEnv();
const logger = createLogger(env.logLevel);
const registry = new RegistryLoader(logger);

registry.start();
defsCache.start(logger);
payloadStore.start();
void runStore.start(logger);

const app = express();
// SSE POST /mcp/messages reads the raw stream — skip JSON there.
// GET /mcp is SSE (no JSON body). POST/DELETE /mcp and /mcp/http are Streamable HTTP.
app.use((req, res, next) => {
  if (req.path === "/mcp/messages") return next();
  if (req.path === "/mcp" && req.method === "GET") return next();
  if (
    req.path.startsWith("/mcp") &&
    req.path !== "/mcp/http" &&
    req.path !== "/mcp/chatgpt" &&
    req.path !== "/mcp"
  ) {
    return next();
  }
  express.json({ limit: "4mb" })(req, res, next);
});

registerHealthRoutes(app, registry);
registerDiscoveryRoutes(app);

interface SseSessionEntry {
  kind: "sse";
  transport: SSEServerTransport;
  createdAt: number;
  lastActiveAt: number;
  mcpSessionId: string;
}

const sseTransports = new Map<string, SseSessionEntry>();

function touchSse(sessionId: string) {
  const entry = sseTransports.get(sessionId);
  if (entry) entry.lastActiveAt = Date.now();
}

function sweepStaleSessions() {
  const now = Date.now();
  for (const [id, entry] of sseTransports.entries()) {
    if (now - entry.lastActiveAt > constants.mcpSessionTtlMs) {
      sseTransports.delete(id);
      logger.info("mcp sse session swept", {
        mcpSessionId: entry.mcpSessionId,
        idleMs: now - entry.lastActiveAt,
        transport: "mcp-sse",
      });
      try {
        (entry.transport as { close?: () => void }).close?.();
      } catch {
        /* ignore */
      }
    }
  }
}

setInterval(sweepStaleSessions, constants.mcpSessionSweepMs).unref?.();

function extractApiKey(req: express.Request): string | null {
  const h = req.headers["x-api-key"];
  if (typeof h === "string" && h.trim()) return h.trim();
  const auth = req.headers.authorization;
  if (typeof auth === "string") {
    if (auth.startsWith("ApiKey ")) return auth.slice(7).trim();
    if (auth.startsWith("Bearer ty_")) return auth.slice(7).trim();
  }
  return null;
}

function extractOAuthBearer(req: express.Request): string | null {
  const auth = req.headers.authorization;
  if (typeof auth !== "string" || !auth.startsWith("Bearer ")) return null;
  const token = auth.slice(7).trim();
  if (!token || token.startsWith("ty_")) return null;
  return token;
}

const MCP_AUTH_EXEMPT_METHODS = new Set([
  "initialize",
  "notifications/initialized",
  "ping",
]);

function mcpRpcMethod(body: unknown): string | null {
  if (!body || typeof body !== "object" || Array.isArray(body)) return null;
  const method = (body as { method?: unknown }).method;
  return typeof method === "string" ? method : null;
}

function mcpRpcId(body: unknown): string | number | null {
  if (!body || typeof body !== "object" || Array.isArray(body)) return null;
  const id = (body as { id?: unknown }).id;
  if (typeof id === "string" || typeof id === "number") return id;
  return null;
}

/** Handshake-only responses so clients can initialize before attaching X-Api-Key. */
function tryUnauthenticatedMcpHandshake(
  req: express.Request,
  res: express.Response
): boolean {
  const method = mcpRpcMethod(req.body);
  if (!method || !MCP_AUTH_EXEMPT_METHODS.has(method)) return false;
  const id = mcpRpcId(req.body);

  if (method === "initialize") {
    res.status(200).json({
      jsonrpc: "2.0",
      id,
      result: {
        protocolVersion: "2024-11-05",
        capabilities: { tools: {} },
        serverInfo: { name: "toolyour-mcp", version: "1.0.0" },
        instructions:
          "ToolYour MCP requires X-Api-Key (ty_…) for tools. Create a key at https://www.toolyour.com/dashboard/api-keys — discovery: https://api.toolyour.com/.well-known/mcp",
      },
    });
    return true;
  }

  if (method === "ping") {
    res.status(200).json({ jsonrpc: "2.0", id, result: {} });
    return true;
  }

  // notifications/initialized — no JSON-RPC response body
  res.status(202).end();
  return true;
}

function sendMissingApiKey(res: express.Response, body?: unknown): void {
  res.setHeader("WWW-Authenticate", 'ApiKey realm="ToolYour MCP"');
  res.status(401).json({
    jsonrpc: "2.0",
    id: mcpRpcId(body),
    error: {
      code: -32001,
      message:
        "Missing X-Api-Key. Pass header X-Api-Key: ty_… (or Authorization: ApiKey ty_…). OAuth clients use /mcp/chatgpt.",
      data: {
        discovery: "https://api.toolyour.com/.well-known/mcp",
        docs: "https://www.toolyour.com/developers/mcp",
        dashboard: "https://www.toolyour.com/dashboard/api-keys",
      },
    },
  });
}

function oauthResourceMetadataUrl(): string {
  return `${env.mcpPublicBaseUrl}/.well-known/oauth-protected-resource`;
}

function sendOAuthChallenge(res: express.Response): void {
  res.setHeader(
    "WWW-Authenticate",
    `Bearer resource_metadata="${oauthResourceMetadataUrl()}", scope="toolyour:mcp"`
  );
  res.status(401).json({ error: "OAuth authorization required" });
}

app.get("/.well-known/oauth-protected-resource", (_req, res) => {
  if (!env.auth0IssuerBaseUrl) {
    res.status(503).json({ error: "OAuth provider is not configured" });
    return;
  }
  res.json({
    resource: `${env.mcpPublicBaseUrl}/mcp/chatgpt`,
    authorization_servers: [`${env.auth0IssuerBaseUrl}/`],
    scopes_supported: ["openid", "profile", "email", "toolyour:mcp"],
    bearer_methods_supported: ["header"],
    resource_documentation: "https://www.toolyour.com/developers/mcp",
    resource_policy_uri: "https://www.toolyour.com/privacy-policies",
    resource_tos_uri: "https://www.toolyour.com/terms-and-conditions",
  });
});

app.get("/.well-known/openai-apps-challenge", (_req, res) => {
  if (!env.openaiAppsChallenge) {
    res.status(404).type("text/plain").send("Not configured");
    return;
  }
  res.status(200).type("text/plain").send(env.openaiAppsChallenge);
});

/** Glama connector ownership proof (must stay on api.toolyour.com origin, no redirect). */
app.get("/.well-known/glama.json", (_req, res) => {
  if (!env.glamaClaimToken) {
    res.status(404).json({ error: "Not configured" });
    return;
  }
  res.status(200).json({
    $schema: "https://glama.ai/mcp/schemas/connector.json",
    claim: env.glamaClaimToken,
  });
});

/** Legacy SSE transport (Cursor / existing clients). */
app.get("/mcp", async (req, res) => {
  const apiKey = extractApiKey(req);
  if (!apiKey) {
    sendMissingApiKey(res);
    return;
  }

  const mcpSessionId = randomUUID();
  const transport = new SSEServerTransport("/mcp/messages", res);
  const now = Date.now();
  sseTransports.set(transport.sessionId, {
    kind: "sse",
    transport,
    createdAt: now,
    lastActiveAt: now,
    mcpSessionId,
  });

  res.on("close", () => {
    const entry = sseTransports.get(transport.sessionId);
    sseTransports.delete(transport.sessionId);
    logger.info("mcp sse session ended", {
      mcpSessionId,
      durationMs: entry ? Date.now() - entry.createdAt : undefined,
      transport: "mcp-sse",
    });
  });

  const server = createToolYourMcpServer({
    apiKey,
    mcpSessionId,
    registry,
    logger,
  });

  await server.connect(transport);
  logger.info("mcp sse session started", { mcpSessionId, transport: "mcp-sse" });
});

app.post("/mcp/messages", async (req, res) => {
  const sessionId = req.query.sessionId as string;
  const entry = sseTransports.get(sessionId);
  if (!entry) {
    res.status(404).json({ error: "Unknown MCP session" });
    return;
  }
  touchSse(sessionId);
  await entry.transport.handlePostMessage(req, res);
});

/**
 * Streamable HTTP (SDK-native). These API-key endpoints are stateless so a
 * client can reconnect after a process restart or reach another replica.
 * GET /mcp stays the legacy SSE transport for Cursor.
 */
async function handleStreamableHttp(
  req: express.Request,
  res: express.Response
) {
  const apiKey = extractApiKey(req);
  if (!apiKey) {
    if (tryUnauthenticatedMcpHandshake(req, res)) {
      logger.info("mcp http handshake without api key", {
        method: mcpRpcMethod(req.body),
        path: req.path,
        transport: "mcp-http",
      });
      return;
    }
    sendMissingApiKey(res, req.body);
    return;
  }

  const mcpSessionId = randomUUID();
  const server = createToolYourMcpServer({
    apiKey,
    mcpSessionId,
    registry,
    logger,
  });
  await handleStatelessMcpHttpRequest(server, req, res, req.body);
  logger.info("mcp http request served", {
    mcpSessionId,
    method: req.method,
    path: req.path,
    transport: "mcp-http",
  });
}

/** Public ChatGPT transport: OAuth 2.1 bearer tokens and reviewer-safe tools only. */
async function handleChatGptHttp(
  req: express.Request,
  res: express.Response
): Promise<void> {
  const accessToken = extractOAuthBearer(req);
  if (!accessToken) {
    sendOAuthChallenge(res);
    return;
  }

  let oauth;
  try {
    // Authenticate every request independently. MCP transport sessions are
    // intentionally not pinned to this process, so reconnects and load-balanced
    // requests do not depend on an in-memory session map.
    oauth = await exchangeOAuthAccessToken(accessToken, logger);
  } catch {
    sendOAuthChallenge(res);
    return;
  }

  const mcpSessionId = randomUUID();
  const server = createToolYourMcpServer(
    {
      apiKey: oauth.credential,
      mcpSessionId,
      registry,
      logger,
      profileId: createToolYourProfileId(oauth.session.userId),
    },
    { profile: "chatgpt-public" }
  );
  await handleStatelessMcpHttpRequest(server, req, res, req.body);
  logger.info("chatgpt mcp request served", {
    mcpSessionId,
    method: req.method,
    path: req.path,
    transport: "mcp-http",
  });
}

app.post("/mcp", (req, res) => {
  void handleStreamableHttp(req, res);
});
app.delete("/mcp", (req, res) => {
  void handleStreamableHttp(req, res);
});
app.post("/mcp/http", (req, res) => {
  void handleStreamableHttp(req, res);
});
app.get("/mcp/http", (req, res) => {
  void handleStreamableHttp(req, res);
});
app.delete("/mcp/http", (req, res) => {
  void handleStreamableHttp(req, res);
});
app.post("/mcp/chatgpt", (req, res) => {
  void handleChatGptHttp(req, res);
});
app.get("/mcp/chatgpt", (req, res) => {
  void handleChatGptHttp(req, res);
});
app.delete("/mcp/chatgpt", (req, res) => {
  void handleChatGptHttp(req, res);
});

/** Retrieve full truncated payload (same API key). Free in-process store. */
app.get("/mcp/payloads/:id", (req, res) => {
  const apiKey = extractApiKey(req);
  if (!apiKey) {
    res.status(401).json({ error: "Missing X-Api-Key" });
    return;
  }
  const entry = payloadStore.get(req.params.id);
  if (!entry) {
    res.status(404).json({
      error: "Payload not found or expired",
      hint: "dataRef entries are short-lived in-process; re-run the tool if expired.",
    });
    return;
  }
  res.json({
    id: entry.id,
    operationId: entry.operationId,
    expiresAt: new Date(entry.expiresAt).toISOString(),
    originalBytes: entry.bytes,
    data: entry.data,
  });
});

/** Poll async MCP run (same user / API key). Memory + optional Redis TTL (~60m). */
app.get("/mcp/runs/:id", async (req, res) => {
  const apiKey = extractApiKey(req);
  if (!apiKey) {
    res.status(401).json({ error: "Missing X-Api-Key" });
    return;
  }
  let session;
  try {
    session = await validateApiKey(apiKey, "", "node", logger);
  } catch {
    res.status(401).json({ error: "Unauthorized" });
    return;
  }
  const entry = await runStore.get(req.params.id);
  if (!entry || !runStore.ownsRun(entry, session)) {
    res.status(404).json({
      error: "Run not found or expired",
      hint: "Async runs TTL ~60m. With REDIS_URL, get_run works across MCP replicas; without Redis, poll the same instance that accepted the job.",
    });
    return;
  }
  res.json(serializeRunPoll(entry));
});

app.listen(env.port, () => {
  logger.info("toolyour-mcp listening", {
    port: env.port,
    transports: [
      "sse:GET /mcp",
      "http:POST /mcp",
      "http:/mcp/http",
      "oauth-http:/mcp/chatgpt",
    ],
  });
});
