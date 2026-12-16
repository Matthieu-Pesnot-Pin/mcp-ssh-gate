import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { serve } from "@hono/node-server";
import { serveStatic } from "@hono/node-server/serve-static";
import { Hono, type Context } from "hono";
import type { IncomingMessage, Server as HttpServer } from "node:http";
import type { Duplex } from "node:stream";
import { WebSocketServer, type WebSocket } from "ws";
import {
  GUI_LISTEN_HOST,
  ProxyClient,
  checkGuiRequest,
  createLogger,
  honoGuiGuard,
  setupLogging,
  trustedOriginHostnames,
} from "@imenam/mcp-gui-interface";

import {
  CLOSED_SESSION_RETENTION_MS,
  type RequestEvaluation,
  type RequestsResponse,
  type StateResponse,
  type TerminalClientMessage,
  type TerminalsResponse,
  type TestConnectionResponse,
  type TunnelInput,
  type TunnelsResponse,
  type WhitelistResponse,
  type WhitelistTestResponse,
} from "../shared/model.js";
import { APP_VERSION } from "./version.js";
import { findProjectRoot, loadConfig } from "./core/config.js";
import { GateError } from "./core/errors.js";
import { AutoApprover } from "./core/auto-approval.js";
import { Executor } from "./core/executor.js";
import { HEARTBEAT_INTERVAL_MS, writeHeartbeat } from "./core/heartbeat.js";
import { KeyService } from "./core/keys.js";
import { ManualReader } from "./core/manuals.js";
import { RequestStore } from "./core/request-store.js";
import { ServerStore, type ServerInput } from "./core/server-store.js";
import { SessionStore } from "./core/session-store.js";
import { SettingsStore } from "./core/settings-store.js";
import { TerminalTickets } from "./core/terminal-tickets.js";
import { TerminalManager } from "./core/terminals.js";
import { TunnelManager } from "./core/tunnels.js";
import { WhitelistStore, evaluateCommand, evaluateRequest, type AppliedRules } from "./core/whitelist.js";
import { liveWatcherSince } from "./core/watch.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = findProjectRoot(__dirname);
const staticRoot = path.resolve(rootDir, "gui/dist");
const configuredAppPath = process.env.APP_PATH || "/ssh-gate";
let effectiveAppPath = configuredAppPath;

const config = loadConfig();
setupLogging({ processLabel: "mcp-ssh-gate:GUI", logDir: config.logDir });
const logger = createLogger("mcp-ssh-gate:GUI");

process.on("uncaughtException", (err) => {
  logger.error(`Uncaught exception: ${err.message}`);
  logger.error(err.stack || "No stack trace");
  process.exit(1);
});
process.on("unhandledRejection", (reason) => {
  logger.error(`Unhandled rejection: ${reason}`);
  process.exit(1);
});

const servers = new ServerStore(config.dataDir, config.vaultKey);
const requests = new RequestStore(config.dataDir);
const settings = new SettingsStore(config.dataDir);
const sessions = new SessionStore(config.dataDir);
const executor = new Executor(
  servers,
  requests,
  sessions,
  (message) => logger.info(message),
  (agentId) => liveWatcherSince(config.dataDir, agentId) !== null
);
const terminals = new TerminalManager(servers, (message) => logger.info(message));
const tunnels = new TunnelManager(config.dataDir, servers, (message) => logger.info(message));
const keys = new KeyService(servers, executor, terminals, (message) => logger.info(message));
const manuals = new ManualReader(servers, (message) => logger.info(message));
const whitelist = new WhitelistStore(config.dataDir);
const autoApprover = new AutoApprover(servers, requests, whitelist, executor, (message) => logger.info(message));

const AUTO_APPROVAL_INTERVAL_MS = 1000;
const PURGE_INTERVAL_MS = 10 * 60 * 1000;

/** Efface les sessions fermées depuis plus de CLOSED_SESSION_RETENTION_MS, avec leur journal. */
function purgeClosedSessions(): void {
  try {
    for (const session of sessions.purgeClosed(Date.now() - CLOSED_SESSION_RETENTION_MS, requests)) {
      logger.info(`Closed session ${session.id} purged`);
    }
  } catch (err: any) {
    logger.error(`Purge of closed sessions failed: ${err?.stack ?? err}`);
  }
}

// Le worker s'arrête avec le processus MCP qui l'a lancé : canal IPC fermé, ou PID parent disparu.
const parentPid = process.ppid;
const parentCheck = setInterval(() => {
  let parentAlive = process.connected;
  if (parentAlive) {
    try {
      process.kill(parentPid, 0);
    } catch {
      parentAlive = false;
    }
  }
  if (!parentAlive) {
    logger.info("MCP master is gone. Exiting.");
    clearInterval(parentCheck);
    process.exit(0);
  }
}, 2000);

function safeSend(message: Record<string, unknown>): void {
  if (!process.send || !process.connected) return;
  try {
    process.send({ ...message, timestamp: new Date().toISOString() });
  } catch (err: any) {
    logger.error(`[IPC] Failed to send message: ${err.message}`);
  }
}

process.on("message", (msg: any) => {
  if (msg?.type === "GET_HEALTH") {
    safeSend({ type: "HEALTH_RESPONSE", correlationId: msg.correlationId, data: { status: "ok", uptime: process.uptime() } });
  }
});
process.on("disconnect", () => {
  logger.warn("IPC disconnected from MCP master. Exiting.");
  process.exit(0);
});

// --- API -----------------------------------------------------------------------

const app = new Hono();
app.use("*", honoGuiGuard());

async function readBody(c: Context): Promise<any> {
  try {
    return await c.req.json();
  } catch {
    throw new GateError("Corps de requête JSON invalide.");
  }
}

function handle(fn: (c: Context) => unknown | Promise<unknown>) {
  return async (c: Context) => {
    try {
      return c.json((await fn(c)) as object);
    } catch (err: any) {
      if (err instanceof GateError) return c.json({ error: err.message }, 400);
      logger.error(`${c.req.method} ${c.req.path}: ${err?.stack ?? err}`);
      return c.json({ error: err?.message ?? String(err) }, 500);
    }
  };
}

function serverInput(body: any): ServerInput {
  return { name: body?.name, host: body?.host, port: Number(body?.port), username: body?.username };
}

/** Session désignée par le paramètre ou le champ `session` : son identifiant, ou null pour la session « Vous ». */
function sessionParam(value: unknown): string | null {
  return typeof value === "string" && value ? value : null;
}

function commandIndex(c: Context): number {
  const index = Number(c.req.param("index"));
  if (!Number.isInteger(index) || index < 0) throw new GateError("Index de commande invalide.");
  return index;
}

app.get(
  "/api/state",
  handle((): StateResponse => ({ version: APP_VERSION, servers: executor.views(), settings: settings.get() }))
);

app.put("/api/settings/palette", handle(async (c) => settings.set("palette", (await readBody(c))?.palette)));
app.put("/api/settings/line-breaks", handle(async (c) => settings.set("lineBreaks", (await readBody(c))?.lineBreaks)));

app.get(
  "/api/servers/:id/requests",
  handle((c): RequestsResponse => {
    const server = servers.get(c.req.param("id")!);
    const limit = Math.min(Math.max(Number(c.req.query("limit") ?? 50) || 50, 1), 200);
    const session = sessionParam(c.req.query("session"));
    const list = requests.listForServer(server.id).filter((request) => request.sessionId === session).slice(-limit);
    const file = whitelist.read();
    const mode = whitelist.modeOf(server.id, file);
    const evaluations: Record<string, RequestEvaluation> = {};
    if (mode !== "off") {
      const rules = whitelist.applied(server, file);
      for (const request of list) if (request.status === "pending") evaluations[request.id] = evaluateRequest(request, rules, mode);
    }
    return { requests: list, evaluations };
  })
);

app.post("/api/servers", handle(async (c) => executor.addServer(serverInput(await readBody(c)))));
app.put("/api/servers/:id", handle(async (c) => executor.updateServer(c.req.param("id")!, serverInput(await readBody(c)))));
app.delete(
  "/api/servers/:id",
  handle((c) => {
    const server = servers.get(c.req.param("id")!);
    terminals.closeForServer(server.id);
    tunnels.deleteForServer(server.id);
    executor.deleteServer(server.id);
    whitelist.deleteServer(server.id);
    return { deleted: true };
  })
);
app.post(
  "/api/servers/:id/test",
  handle(async (c): Promise<TestConnectionResponse> => {
    const tested = await executor.testConnection(c.req.param("id")!);
    const keyFile = await keys.restrictToGate(tested.server.id);
    return { ...tested, server: executor.view(servers.get(tested.server.id)), keyFile };
  })
);
app.post("/api/servers/:id/key", handle((c) => keys.installNewKey(c.req.param("id")!)));
app.post("/api/servers/:id/key/rotate", handle((c) => keys.rotate(c.req.param("id")!)));
app.post(
  "/api/servers/:id/key/revoke",
  handle(async (c) => {
    const revoked = await keys.revoke(c.req.param("id")!);
    tunnels.stopForServer(revoked.id);
    return revoked;
  })
);
app.post(
  "/api/servers/:id/key/forget",
  handle((c) => {
    const forgotten = keys.forget(c.req.param("id")!);
    tunnels.stopForServer(forgotten.id);
    return forgotten;
  })
);
app.post(
  "/api/servers/:id/disconnect",
  handle((c) => {
    const server = servers.get(c.req.param("id")!);
    executor.disconnect(server.id);
    return executor.view(servers.get(server.id));
  })
);
app.put(
  "/api/servers/:id/notes",
  handle(async (c) => {
    const body = await readBody(c);
    const server = servers.get(c.req.param("id")!);
    const expected = body?.expectedUpdatedAt === undefined ? null : body.expectedUpdatedAt;
    return executor.view(servers.setNotes(server.id, body?.notes, "user", expected));
  })
);
app.post(
  "/api/servers/:id/manual",
  handle(async (c) => {
    const body = await readBody(c);
    return executor.runManual(c.req.param("id")!, sessionParam(body?.session), body?.command);
  })
);
app.post("/api/servers/:id/man", handle(async (c) => manuals.read(c.req.param("id")!, (await readBody(c))?.command)));
app.post(
  "/api/sessions/:id/close",
  handle((c) => {
    executor.closeSession(c.req.param("id")!);
    return { closed: true };
  })
);

app.put("/api/requests/:id/commands/:index", handle(async (c) => executor.editCommand(c.req.param("id")!, commandIndex(c), (await readBody(c))?.command)));
app.delete("/api/requests/:id/commands/:index", handle((c) => executor.removeCommand(c.req.param("id")!, commandIndex(c))));
app.post("/api/requests/:id/approve", handle(async (c) => executor.approve(c.req.param("id")!, (await readBody(c))?.note)));
app.post("/api/requests/:id/share", handle((c) => executor.share(c.req.param("id")!)));
app.post(
  "/api/requests/:id/questions",
  handle(async (c) => {
    const body = await readBody(c);
    return executor.askQuestion(c.req.param("id")!, body?.commandIndex, body?.statement);
  })
);
app.delete("/api/requests/:id/questions/:questionId", handle((c) => executor.cancelQuestion(c.req.param("id")!, c.req.param("questionId")!)));
app.post("/api/requests/:id/refuse", handle(async (c) => executor.refuse(c.req.param("id")!, (await readBody(c))?.note)));
app.post(
  "/api/requests/:id/interrupt",
  handle(async (c) => {
    await executor.interrupt(c.req.param("id")!);
    return { interrupted: true };
  })
);

/** Liste désignée par le champ `scope` : l'identifiant d'un serveur, ou null pour la liste commune. */
function scopeParam(value: unknown): string | null {
  if (value === null || value === undefined || value === "") return null;
  return servers.get(String(value)).id;
}

app.get("/api/whitelist", handle((): WhitelistResponse => whitelist.view(servers.list())));
app.put(
  "/api/whitelist/servers/:id/mode",
  handle(async (c): Promise<WhitelistResponse> => {
    const server = servers.get(c.req.param("id")!);
    whitelist.setMode(server.id, (await readBody(c))?.mode);
    return whitelist.view(servers.list());
  })
);
app.post(
  "/api/whitelist/rules",
  handle(async (c) => {
    const body = await readBody(c);
    return whitelist.addRule(scopeParam(body?.scope), body?.rule);
  })
);
app.put(
  "/api/whitelist/rules/:id",
  handle(async (c) => {
    const body = await readBody(c);
    return whitelist.updateRule(c.req.param("id")!, scopeParam(body?.scope), body?.rule);
  })
);
app.delete(
  "/api/whitelist/rules/:id",
  handle((c) => {
    whitelist.deleteRule(c.req.param("id")!);
    return { deleted: true };
  })
);
app.post(
  "/api/whitelist/test",
  handle(async (c): Promise<WhitelistTestResponse> => {
    const body = await readBody(c);
    const command = String(body?.command ?? "").trim();
    if (!command) throw new GateError("Tape une commande à tester.");
    const scope = scopeParam(body?.scope);
    const file = whitelist.read();
    const rules: AppliedRules = scope === null ? { common: file.common, server: [], serverName: "" } : whitelist.applied(servers.get(scope), file);
    return { evaluation: evaluateCommand(command, rules) };
  })
);

app.get("/api/terminals", handle((): TerminalsResponse => ({ terminals: terminals.list() })));
app.post(
  "/api/terminals",
  handle(async (c) => {
    const body = await readBody(c);
    return terminals.open(String(body?.serverId ?? ""), body?.cols, body?.rows);
  })
);
app.post(
  "/api/terminals/:id/ticket",
  handle((c) => {
    const id = c.req.param("id")!;
    if (!terminals.list().some((terminal) => terminal.id === id)) throw new GateError("Ce terminal n'existe plus.");
    return { ticket: terminalTickets.issue(id) };
  })
);
app.delete(
  "/api/terminals/:id",
  handle((c) => {
    terminals.close(c.req.param("id")!);
    return { closed: true };
  })
);

function tunnelInput(body: any): TunnelInput {
  return { serverId: body?.serverId, name: body?.name, localPort: body?.localPort, remoteHost: body?.remoteHost, remotePort: body?.remotePort };
}

app.get("/api/tunnels", handle((): Promise<TunnelsResponse> => tunnels.response()));
app.post("/api/tunnels", handle(async (c) => tunnels.create(tunnelInput(await readBody(c)))));
app.put("/api/tunnels/:id", handle(async (c) => tunnels.update(c.req.param("id")!, tunnelInput(await readBody(c)))));
app.delete(
  "/api/tunnels/:id",
  handle((c) => {
    tunnels.delete(c.req.param("id")!);
    return { deleted: true };
  })
);
app.post("/api/tunnels/:id/start", handle((c) => tunnels.start(c.req.param("id")!)));
app.post("/api/tunnels/:id/stop", handle((c) => tunnels.stop(c.req.param("id")!)));

app.use("/assets/*", serveStatic({ root: path.relative(process.cwd(), staticRoot) }));

function baseHref(appPath: string): string {
  const normalized = appPath.startsWith("/") ? appPath : `/${appPath}`;
  return normalized.endsWith("/") ? normalized : `${normalized}/`;
}

let standalone = false;

app.get("/*", (c, next) => {
  if (c.req.path.startsWith("/api") || c.req.path.startsWith("/assets")) return next();
  const indexPath = path.join(staticRoot, "index.html");
  if (!fs.existsSync(indexPath)) return c.text(`GUI build not found at ${staticRoot}`, 404);
  const href = standalone || c.req.query("__direct") === "1" ? "/" : baseHref(effectiveAppPath);
  return c.html(fs.readFileSync(indexPath, "utf8").replace("<head>", `<head>\n    <base href="${href}" />`));
});

// --- Flux des terminaux (WebSocket) ----------------------------------------------

const TERMINAL_STREAM = /^\/api\/terminals\/([\w-]+)\/stream$/;
const terminalSockets = new WebSocketServer({ noServer: true, maxPayload: 1 << 20 });
const terminalTickets = new TerminalTickets();
const trustedOrigins = trustedOriginHostnames();

function singleHeader(value: string | string[] | undefined): string | undefined {
  return Array.isArray(value) ? value[0] : value;
}

function refuseUpgrade(socket: Duplex, status: number, reason: string): void {
  socket.end(`HTTP/1.1 ${status} ${reason}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`);
}

/**
 * Seule la WebSocket d'un terminal est acceptée : `Host` de boucle locale, et
 * ticket délivré par `POST /api/terminals/:id/ticket`, qu'une page d'un autre
 * site ne peut pas obtenir.
 */
function handleUpgrade(req: IncomingMessage, socket: Duplex, head: Buffer): void {
  const url = new URL(req.url ?? "/", "http://localhost");
  const match = TERMINAL_STREAM.exec(url.pathname);
  if (!match) return refuseUpgrade(socket, 404, "Not Found");
  const rejection = checkGuiRequest(
    { method: "GET", host: singleHeader(req.headers.host), origin: singleHeader(req.headers.origin), secFetchSite: undefined },
    trustedOrigins
  );
  if (rejection) {
    logger.warn(`Terminal stream refused: ${rejection.error}`);
    return refuseUpgrade(socket, 403, "Forbidden");
  }
  if (!terminalTickets.redeem(url.searchParams.get("ticket"), match[1])) {
    logger.warn(`Terminal stream refused: missing, expired or reused ticket for ${match[1]}`);
    return refuseUpgrade(socket, 403, "Forbidden");
  }
  terminalSockets.handleUpgrade(req, socket, head, (ws) => bindTerminal(ws, match[1]));
}

function bindTerminal(ws: WebSocket, id: string): void {
  let detach: () => void;
  try {
    detach = terminals.attach(id, (message) => {
      if (ws.readyState === ws.OPEN) ws.send(JSON.stringify(message));
    });
  } catch (err: any) {
    ws.close(4404, err.message);
    return;
  }
  ws.on("message", (raw) => {
    let message: TerminalClientMessage;
    try {
      message = JSON.parse(raw.toString());
    } catch {
      return;
    }
    try {
      if (message.type === "input") terminals.write(id, message.data);
      else if (message.type === "resize") terminals.resize(id, message.cols, message.rows);
    } catch (err: any) {
      ws.close(4404, err.message);
    }
  });
  ws.on("close", () => detach());
}

// --- Démarrage -----------------------------------------------------------------

function listen(port: number, publicUrl: string) {
  const instance = serve({ fetch: app.fetch, port, hostname: GUI_LISTEN_HOST }, (info) => {
    logger.info(`GUI listening on port ${info.port}`);
    executor.recoverAbandoned();
    purgeClosedSessions();
    setInterval(purgeClosedSessions, PURGE_INTERVAL_MS);
    setInterval(() => autoApprover.run(), AUTO_APPROVAL_INTERVAL_MS);
    writeHeartbeat(config.dataDir, publicUrl);
    setInterval(() => writeHeartbeat(config.dataDir, publicUrl), HEARTBEAT_INTERVAL_MS);
    safeSend({ type: "READY", data: { port: info.port, url: publicUrl } });
  });

  (instance as HttpServer).on("upgrade", handleUpgrade);

  instance.on("error", (err: any) => {
    if (err.code === "EADDRINUSE") {
      logger.info(`Port ${port} already in use — another GUI worker is running.`);
      safeSend({ type: "ALREADY_RUNNING", data: { url: publicUrl } });
      process.exit(0);
    }
    logger.error(`Server error: ${err.message}`);
    process.exit(1);
  });
}

async function start() {
  const proxyUrl = process.env.PROXY_URL?.trim();

  if (!proxyUrl) {
    const port = Number(process.env.APP_PORT?.trim());
    if (!Number.isInteger(port) || port < 1 || port > 65535) {
      logger.error(`APP_PORT is invalid (${process.env.APP_PORT}): expected an integer between 1 and 65535.`);
      process.exit(1);
    }
    standalone = true;
    listen(port, `http://localhost:${port}`);
    return;
  }

  const proxyClient = new ProxyClient(proxyUrl);
  const result = await proxyClient.register({
    path: configuredAppPath,
    name: process.env.APP_NAME || "SSH Gate",
    group: process.env.APP_GROUP,
  });

  if (result.error === "HTTP 409") {
    logger.info("Another GUI worker is already registered with the proxy.");
    safeSend({ type: "ALREADY_RUNNING", data: { url: `${proxyUrl}${configuredAppPath}` } });
    process.exit(0);
  }
  if (!result.success) {
    logger.error(`Proxy registration failed: ${result.error}`);
    process.exit(1);
  }

  effectiveAppPath = result.path ?? configuredAppPath;
  const publicUrl = result.url || `${proxyUrl}${effectiveAppPath}`;
  const cleanup = async () => {
    await proxyClient.unregister();
    process.exit(0);
  };
  process.on("SIGTERM", cleanup);
  process.on("SIGINT", cleanup);

  listen(result.port!, publicUrl);
}

start().catch((err: any) => {
  logger.error(`Failed to start the GUI worker: ${err.message}`);
  process.exit(1);
});
