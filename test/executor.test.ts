import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import ssh2, { type Connection } from "ssh2";

const { Server, utils } = ssh2;

import type { GateRequest } from "../shared/model.js";
import type { TerminalServerMessage } from "../shared/model.js";
import { Executor } from "../src/core/executor.js";
import { TerminalManager } from "../src/core/terminals.js";
import { TunnelManager } from "../src/core/tunnels.js";
import { KeyService } from "../src/core/keys.js";
import { ManualReader, plainManual } from "../src/core/manuals.js";
import { AuthRefusedError } from "../src/core/errors.js";
import { connectSsh } from "../src/core/ssh-session.js";
import { DEDICATED_KEY_FILE, installCommand, keyLine } from "../shared/install.js";
import { RequestStore } from "../src/core/request-store.js";
import { ServerStore } from "../src/core/server-store.js";
import { SessionStore } from "../src/core/session-store.js";
import { generateVaultKey, parseVaultKey } from "../src/core/vault.js";
import { AutoApprover } from "../src/core/auto-approval.js";
import { WhitelistStore } from "../src/core/whitelist.js";

interface FakeSsh {
  port: number;
  close: () => void;
  /** Tailles de terminal demandées : à l'ouverture, puis à chaque redimensionnement. */
  windows: { cols: number; rows: number }[];
  /** Avec un ensemble, seules ces clés (type et corps) sont acceptées, quel que soit le contenu des fichiers. */
  frozen: Set<string> | null;
}

/** Clés (type et corps) listées dans un fichier authorized_keys, options ignorées. */
function keysIn(file: string): string[] {
  if (!fs.existsSync(file)) return [];
  return fs
    .readFileSync(file, "utf8")
    .split("\n")
    .map((line) => /(ssh-ed25519 \S+)/.exec(line)?.[1])
    .filter((key): key is string => !!key);
}

/**
 * Faux serveur SSH : exécute chaque `exec` dans un bash local, sert un
 * `shell` par un bash qui lit son entrée standard, et relie chaque canal
 * direct-tcpip au port demandé sur 127.0.0.1. Avec une clé, il accepte
 * cette clé ; avec un dossier personnel, il accepte les clés de
 * `.ssh/authorized_keys.d/ssh-gate` et `.ssh/authorized_keys`, et les commandes
 * s'exécutent avec ce dossier pour HOME.
 */
function startFakeSshServer(access: { key: string } | { home: string }): Promise<FakeSsh> {
  const windows: { cols: number; rows: number }[] = [];
  const hostKey = utils.generateKeyPairSync("ed25519").private;
  const home = "home" in access ? access.home : null;
  const env = home ? { ...process.env, HOME: home, SSH_CLIENT: "127.0.0.1 50000 22" } : process.env;
  const fake: FakeSsh = { port: 0, close: () => {}, windows, frozen: null };

  const accepted = (): string[] => {
    if (fake.frozen) return [...fake.frozen];
    if (!home) return ["key" in access ? access.key.split(" ").slice(0, 2).join(" ") : ""];
    return [...keysIn(path.join(home, ".ssh/authorized_keys.d/ssh-gate")), ...keysIn(path.join(home, ".ssh/authorized_keys"))];
  };

  const sshServer = new Server({ hostKeys: [hostKey] }, (client: Connection) => {
    client.on("authentication", (ctx) => {
      if (ctx.method === "publickey") {
        const offered = `${ctx.key.algo} ${ctx.key.data.toString("base64")}`;
        if (accepted().includes(offered)) return ctx.accept();
      }
      ctx.reject(["publickey"]);
    });
    client.on("ready", () => {
      client.on("tcpip", (accept, reject, info) => {
        const target = net.connect(info.destPort, "127.0.0.1");
        let opened = false;
        target.on("error", () => (opened ? target.destroy() : reject()));
        target.once("connect", () => {
          opened = true;
          const channel = accept();
          channel.pipe(target).pipe(channel);
          channel.on("close", () => target.destroy());
          target.on("close", () => channel.close());
        });
      });
      client.on("session", (accept) => {
        const session = accept();
        session.on("pty", (acceptPty, _reject, info) => {
          windows.push({ cols: info.cols, rows: info.rows });
          acceptPty();
        });
        session.on("window-change", (acceptChange, _reject, info) => {
          windows.push({ cols: info.cols, rows: info.rows });
          acceptChange?.();
        });
        session.on("shell", (acceptShell) => {
          const stream = acceptShell();
          const child = spawn("bash", ["-s"], { stdio: "pipe", env });
          stream.pipe(child.stdin);
          child.stdout.pipe(stream, { end: false });
          child.stderr.pipe(stream.stderr, { end: false });
          child.on("close", (code) => {
            stream.exit(code ?? 0);
            stream.end();
          });
          stream.on("close", () => child.kill());
        });
        session.on("exec", (acceptExec, _reject, info) => {
          const stream = acceptExec();
          const child = spawn("bash", ["-c", info.command], { stdio: "pipe", env });
          stream.pipe(child.stdin);
          child.stdout.pipe(stream, { end: false });
          child.stderr.pipe(stream.stderr, { end: false });
          child.on("close", (code) => {
            stream.exit(code ?? 1);
            stream.end();
          });
          stream.on("close", () => child.kill());
        });
      });
    });
    client.on("error", () => {});
  });

  return new Promise((resolve) => {
    sshServer.listen(0, "127.0.0.1", () => {
      fake.port = (sshServer.address() as any).port;
      fake.close = () => sshServer.close();
      resolve(fake);
    });
  });
}

async function waitFinal(requests: RequestStore, id: string): Promise<GateRequest> {
  for (let i = 0; i < 200; i++) {
    const request = requests.get(id);
    if (!["pending", "running"].includes(request.status)) return request;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  throw new Error(`Request ${id} did not finish`);
}

test("approved commands run in the persistent shell of their session and stop at the first failure", async (t) => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "ssh-gate-exec-"));
  const workDir = fs.mkdtempSync(path.join(os.tmpdir(), "ssh-gate-work-"));
  const servers = new ServerStore(dataDir, parseVaultKey(generateVaultKey()));
  const requests = new RequestStore(dataDir);
  const sessions = new SessionStore(dataDir);
  const executor = new Executor(servers, requests, sessions, () => {}, () => false);

  const placeholder = servers.create({ name: "local", host: "127.0.0.1", port: 22, username: "tester" });
  const fake = await startFakeSshServer({ key: placeholder.publicKey! });
  t.after(() => {
    executor.disconnect("local");
    fake.close();
  });
  servers.update("local", { name: "local", host: "127.0.0.1", port: fake.port, username: "tester" });

  const tested = await executor.testConnection("local");
  assert.match(tested.fingerprint, /^SHA256:/);
  assert.equal(servers.get("local").hostKeyFingerprint, tested.fingerprint);

  const deploy = sessions.open("local", "deploy", sessions.createAgent().id);
  const workPath = workDir.replace(/\\/g, "/");
  const batch = requests.create({
    serverId: "local",
    source: "agent",
    sessionId: deploy.id,
    explanation: "test",
    commands: [`cd '${workPath}'`, "export GREETING=hello", "echo \"$GREETING from $(basename \"$PWD\")\"; echo oops >&2", "read -r line; echo \"read status $?\"", "false", "echo never"],
  });
  executor.editCommand(batch.id, 4, "exit_code_test() { return 7; }; exit_code_test");
  executor.approve(batch.id, "go ahead");

  const done = await waitFinal(requests, batch.id);
  assert.equal(done.status, "failed");
  assert.equal(done.note, "go ahead");
  assert.deepEqual(
    done.commands.map((c) => c.status),
    ["succeeded", "succeeded", "succeeded", "succeeded", "failed", "skipped"]
  );
  assert.equal(done.commands[2].output, `hello from ${path.basename(workDir)}\noops\n`);
  assert.equal(done.commands[3].output, "read status 1\n");
  assert.equal(done.commands[4].exitCode, 7);
  assert.equal(done.commands[4].original, "false");

  const manual = executor.runManual("local", deploy.id, "echo $GREETING again");
  const manualDone = await waitFinal(requests, manual.id);
  assert.equal(manualDone.status, "completed");
  assert.equal(manualDone.sessionId, deploy.id);
  assert.equal(manualDone.commands[0].output, "hello again\n");

  const logs = sessions.open("local", "logs", sessions.createAgent().id);
  const isolated = requests.create({ serverId: "local", source: "agent", sessionId: logs.id, explanation: "env", commands: ['echo "[$GREETING]"; basename "$PWD"'] });
  executor.approve(isolated.id, null);
  const isolatedDone = await waitFinal(requests, isolated.id);
  assert.match(isolatedDone.commands[0].output, /^\[\]\n/);
  assert.ok(!isolatedDone.commands[0].output.includes(path.basename(workDir)));
  const own = await waitFinal(requests, executor.runManual("local", null, 'echo "[$GREETING]"').id);
  assert.equal(own.commands[0].output, "[]\n");
  assert.throws(() => executor.share(own.id), /aucun agent ne la reçoit/);

  const view = executor.view(servers.get("local"));
  assert.deepEqual(view.sessions.map((s) => [s.id, s.name, s.shell]), [
    [null, "Vous", "connected"],
    [deploy.id, "deploy", "connected"],
    [logs.id, "logs", "connected"],
  ]);
  assert.ok(view.sessions[1].cwd?.endsWith(path.basename(workDir)));

  const broken = requests.create({ serverId: "local", source: "agent", sessionId: deploy.id, explanation: "syntax", commands: ["echo 'unclosed", "echo after"] });
  executor.approve(broken.id, null);
  const brokenDone = await waitFinal(requests, broken.id);
  assert.equal(brokenDone.status, "failed");
  assert.match(brokenDone.commands[0].output, /Erreur de syntaxe/);
  assert.equal(brokenDone.commands[1].status, "skipped");

  const refused = requests.create({ serverId: "local", source: "agent", sessionId: deploy.id, explanation: "no", commands: ["rm -rf /tmp/x"] });
  assert.equal(executor.refuse(refused.id, "pas maintenant").status, "refused");
  assert.throws(() => executor.approve(refused.id, null), /plus en attente/);

  const leftOver = requests.create({ serverId: "local", source: "agent", sessionId: deploy.id, explanation: "later", commands: ["uptime"] });
  executor.closeSession(deploy.id);
  assert.equal(requests.get(leftOver.id).status, "cancelled");
  assert.equal(sessions.get(deploy.id).closedBy, "user");
  assert.deepEqual(executor.views()[0].sessions.map((s) => s.id), [null, logs.id]);
  assert.throws(() => executor.runManual("local", deploy.id, "ls"), /was closed by the user/);

  sessions.close(logs.id, "agent", requests);
  assert.deepEqual(executor.views()[0].sessions.map((s) => s.id), [null]);
});

test("the whitelist runs covered requests in order, past aliases and functions of the session", async (t) => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "ssh-gate-auto-"));
  const servers = new ServerStore(dataDir, parseVaultKey(generateVaultKey()));
  const requests = new RequestStore(dataDir);
  const sessions = new SessionStore(dataDir);
  const whitelist = new WhitelistStore(dataDir);
  const executor = new Executor(servers, requests, sessions, () => {}, () => false);
  const approver = new AutoApprover(servers, requests, whitelist, executor, () => {});

  const placeholder = servers.create({ name: "local", host: "127.0.0.1", port: 22, username: "tester" });
  const fake = await startFakeSshServer({ key: placeholder.publicKey! });
  t.after(() => {
    executor.disconnect("local");
    fake.close();
  });
  servers.update("local", { name: "local", host: "127.0.0.1", port: fake.port, username: "tester" });
  await executor.testConnection("local");

  whitelist.addRule(null, { command: "echo", anyUse: true });
  whitelist.addRule("local", { command: "basename", forms: ["*"] });
  const session = sessions.open("local", "auto", sessions.createAgent().id);
  await waitFinal(requests, executor.runManual("local", session.id, "echo() { builtin echo hijacked; }; printf() { :; }; shopt -s expand_aliases; alias basename='builtin echo aliased'; alias printf='builtin echo aliased'").id);

  const trapped = await waitFinal(requests, executor.runManual("local", session.id, "echo ok; basename /srv/fine").id);
  assert.equal(trapped.commands[0].output, "hijacked\naliased /srv/fine\n");

  const covered = requests.create({ serverId: "local", source: "agent", sessionId: session.id, explanation: "covered", commands: ["echo ok && basename /srv/fine"] });
  approver.run();
  assert.equal(requests.get(covered.id).status, "pending", "the whitelist is off until the user turns it on");

  whitelist.setMode("local", "observe");
  approver.run();
  assert.equal(requests.get(covered.id).status, "pending", "observation never approves");

  whitelist.setMode("local", "active");
  approver.run();
  const done = await waitFinal(requests, covered.id);
  assert.equal(done.status, "completed");
  assert.equal(done.commands[0].output, "ok\nfine\n");
  assert.deepEqual(done.autoApproval?.rules, ["commune · echo", "local · basename"]);
  assert.equal(done.commands[0].command, "echo ok && basename /srv/fine");

  const blocked = requests.create({ serverId: "local", source: "agent", sessionId: session.id, explanation: "not covered", commands: ["uptime"] });
  const after = requests.create({ serverId: "local", source: "agent", sessionId: session.id, explanation: "covered, queued", commands: ["echo later"] });
  approver.run();
  assert.equal(requests.get(blocked.id).status, "pending");
  assert.equal(requests.get(after.id).status, "pending", "a later request never jumps ahead of a pending one");
  executor.refuse(blocked.id, null);
  approver.run();
  assert.equal((await waitFinal(requests, after.id)).commands[0].output, "later\n");
});

test("an interactive terminal streams the shell, replays its output and follows resizes", async (t) => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "ssh-gate-term-"));
  const servers = new ServerStore(dataDir, parseVaultKey(generateVaultKey()));
  const terminals = new TerminalManager(servers, () => {});

  const placeholder = servers.create({ name: "local", host: "127.0.0.1", port: 22, username: "tester" });
  const fake = await startFakeSshServer({ key: placeholder.publicKey! });
  t.after(() => fake.close());
  servers.update("local", { name: "local", host: "127.0.0.1", port: fake.port, username: "tester" });

  await assert.rejects(terminals.open("local", 80, 24), /Teste la connexion/);
  const executor = new Executor(servers, new RequestStore(dataDir), new SessionStore(dataDir), () => {}, () => false);
  await executor.testConnection("local");
  executor.disconnect("local");

  const opened = await terminals.open("local", 100, 30);
  t.after(() => terminals.closeForServer("local"));
  assert.equal(opened.number, 1);
  assert.deepEqual(fake.windows[0], { cols: 100, rows: 30 });
  assert.equal((await terminals.open("local", 80, 24)).number, 2);

  const received: TerminalServerMessage[] = [];
  const detach = terminals.attach(opened.id, (message) => received.push(message));
  terminals.write(opened.id, "echo hello-$((1+2))\n");
  const output = () => received.map((m) => (m.type === "output" ? m.data : "")).join("");
  for (let i = 0; i < 100 && !output().includes("hello-3"); i++) await new Promise((resolve) => setTimeout(resolve, 50));
  assert.match(output(), /hello-3/);
  detach();

  const replayed: TerminalServerMessage[] = [];
  terminals.attach(opened.id, (message) => replayed.push(message))();
  assert.match(replayed[0].type === "output" ? replayed[0].data : "", /hello-3/);

  terminals.resize(opened.id, 120, 40);
  for (let i = 0; i < 100 && fake.windows.length < 3; i++) await new Promise((resolve) => setTimeout(resolve, 20));
  assert.deepEqual(fake.windows.at(-1), { cols: 120, rows: 40 });

  const closedEvents: TerminalServerMessage[] = [];
  terminals.attach(opened.id, (message) => closedEvents.push(message));
  terminals.write(opened.id, "exit\n");
  for (let i = 0; i < 100 && !closedEvents.some((m) => m.type === "closed"); i++) await new Promise((resolve) => setTimeout(resolve, 50));
  assert.ok(closedEvents.some((m) => m.type === "closed"));
  assert.equal(terminals.list().find((term) => term.id === opened.id)?.status, "closed");

  terminals.close(opened.id);
  assert.equal(terminals.list().length, 1);
  assert.throws(() => terminals.attach(opened.id, () => {}), /n'existe plus/);
});

test("the key lives in the dedicated file: restricted at test, rotated, then revoked", async (t) => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "ssh-gate-keys-"));
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "ssh-gate-home-")).replace(/\\/g, "/");
  const servers = new ServerStore(dataDir, parseVaultKey(generateVaultKey()));
  const executor = new Executor(servers, new RequestStore(dataDir), new SessionStore(dataDir), () => {}, () => false);
  const terminals = new TerminalManager(servers, () => {});
  const keys = new KeyService(servers, executor, terminals, () => {});

  const placeholder = servers.create({ name: "local", host: "127.0.0.1", port: 22, username: "tester" });
  const fake = await startFakeSshServer({ home });
  t.after(() => {
    executor.disconnect("local");
    fake.close();
  });
  servers.update("local", { name: "local", host: "127.0.0.1", port: fake.port, username: "tester" });

  const dedicated = path.join(home, DEDICATED_KEY_FILE);
  const authorized = path.join(home, ".ssh/authorized_keys");
  fs.mkdirSync(path.dirname(dedicated), { recursive: true });
  fs.writeFileSync(dedicated, `${keyLine(placeholder.publicKey!)}\n`);
  fs.writeFileSync(authorized, "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIOwnUserOwnKeyStaysUntouchedXXXXXXXXXXXXXX me@laptop\n");
  const ownKeys = fs.readFileSync(authorized, "utf8");

  await executor.testConnection("local");
  const status = await keys.restrictToGate("local");
  assert.deepEqual(status, { inDedicatedFile: true, inAuthorizedKeys: false, allowedFrom: "127.0.0.1", restrictError: null });
  assert.equal(fs.readFileSync(dedicated, "utf8"), `${keyLine(placeholder.publicKey!, "127.0.0.1")}\n`);
  assert.equal(servers.get("local").allowedFrom, "127.0.0.1");

  const oldKey = servers.privateKey("local");
  const oldPublic = servers.get("local").publicKey!;
  const rotated = await keys.rotate("local");
  assert.equal(rotated.error, null);
  assert.deepEqual(rotated.steps, ["done", "done", "done", "done"]);
  const newPublic = servers.get("local").publicKey!;
  assert.notEqual(newPublic, oldPublic);
  assert.equal(fs.readFileSync(dedicated, "utf8"), `${keyLine(newPublic, "127.0.0.1")}\n`);
  const target = { host: "127.0.0.1", port: fake.port, username: "tester", expectedFingerprint: servers.get("local").hostKeyFingerprint };
  await assert.rejects(connectSsh({ ...target, privateKey: oldKey }), AuthRefusedError);

  fake.frozen = new Set([newPublic.split(" ").slice(0, 2).join(" ")]);
  const refused = await keys.rotate("local");
  fake.frozen = null;
  assert.deepEqual(refused.steps, ["done", "done", "failed", "skipped"]);
  assert.match(refused.error ?? "", /n'accepte pas la clé/);
  assert.equal(servers.get("local").publicKey, newPublic);
  assert.equal(fs.readFileSync(dedicated, "utf8"), `${keyLine(newPublic, "127.0.0.1")}\n`);

  const revoked = await keys.revoke("local");
  assert.equal(revoked.publicKey, null);
  assert.equal(fs.readFileSync(dedicated, "utf8"), "");
  assert.equal(fs.readFileSync(authorized, "utf8"), ownKeys);
  assert.throws(() => servers.privateKey("local"), /révoquée/);
  assert.equal(executor.view(servers.get("local")).sessions[0].shell, "closed");

  const reinstalled = keys.installNewKey("local");
  assert.match(reinstalled.publicKey ?? "", /^ssh-ed25519 /);
  assert.notEqual(reinstalled.publicKey, newPublic);
  assert.throws(() => keys.installNewKey("local"), /déjà une clé/);

  fs.writeFileSync(dedicated, `${keyLine(reinstalled.publicKey!)}\n`);
  fs.appendFileSync(authorized, `${reinstalled.publicKey}\n`);
  await assert.rejects(keys.revoke("local"), /accepte toujours la clé/);
  assert.equal(fs.readFileSync(dedicated, "utf8"), "");
  assert.equal(servers.get("local").publicKey, reinstalled.publicKey);

  fs.writeFileSync(authorized, ownKeys);
  await assert.rejects(keys.revoke("local"), /n'a pas pu se connecter/);
  assert.equal(keys.forget("local").publicKey, null);
});

test("the install command writes the dedicated file and only reloads sshd after checking it", () => {
  const command = installCommand("ssh-ed25519 AAAAKEY mcp-ssh-gate@prod");
  assert.ok(!command.includes("\n"));
  assert.match(command, /printf '%s\\n' 'restrict,pty,port-forwarding ssh-ed25519 AAAAKEY mcp-ssh-gate@prod' > ~\/\.ssh\/authorized_keys\.d\/ssh-gate/);
  assert.match(command, /AuthorizedKeysFile \.ssh\/authorized_keys \.ssh\/authorized_keys\.d\/ssh-gate/);
  assert.match(command, /if sudo sshd -t && sudo sshd -T .* \| grep -q 'authorized_keys\.d\/ssh-gate'; then unit=sshd; .*ssh\.service\)" = loaded \] && unit=ssh; sudo systemctl try-reload-or-restart "\$unit\.service"/);
  assert.match(command, /else sudo rm -f \/etc\/ssh\/sshd_config\.d\/10-ssh-gate\.conf/);
  assert.equal(keyLine("ssh-ed25519 AAAAKEY c", "203.0.113.7"), 'restrict,pty,port-forwarding,from="203.0.113.7" ssh-ed25519 AAAAKEY c');
});

test("questions: asked on a statement of a command, kept in line when commands are edited or removed", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ssh-gate-questions-"));
  const servers = new ServerStore(dir, parseVaultKey(generateVaultKey()));
  const requests = new RequestStore(dir);
  const sessions = new SessionStore(dir);
  const executor = new Executor(servers, requests, sessions, () => {}, () => false);
  const request = requests.create({ serverId: "web", source: "agent", sessionId: sessions.open("web", "check", sessions.createAgent().id).id, explanation: "", commands: ["hostname; uptime", "df -h", "free -m"] });
  const typed = requests.create({ serverId: "web", source: "user", sessionId: null, explanation: "", commands: ["uptime"] });
  assert.throws(() => executor.askQuestion(typed.id, 0, "uptime"), /aucun agent ne peut l'expliquer/);

  executor.askQuestion(request.id, 0, "uptime");
  executor.askQuestion(request.id, 2, "free -m");
  assert.throws(() => executor.askQuestion(request.id, 0, "uptime"), /déjà été demandée/);
  assert.throws(() => executor.askQuestion(request.id, 1, "whoami"), /ne fait pas partie/);
  assert.throws(() => executor.askQuestion(request.id, 7, "ls"), /introuvable/);

  executor.removeCommand(request.id, 1);
  assert.deepEqual(requests.get(request.id).questions.map((q) => [q.commandIndex, q.statement]), [[0, "uptime"], [1, "free -m"]]);

  executor.editCommand(request.id, 0, "hostname");
  const [left] = requests.get(request.id).questions;
  assert.deepEqual([left.commandIndex, left.statement], [1, "free -m"]);

  executor.cancelQuestion(request.id, left.id);
  assert.deepEqual(requests.get(request.id).questions, []);
});

function freePort(): Promise<number> {
  return new Promise((resolve) => {
    const probe = net.createServer().listen(0, "127.0.0.1", () => {
      const port = (probe.address() as net.AddressInfo).port;
      probe.close(() => resolve(port));
    });
  });
}

function exchange(port: number, message: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const socket = net.connect(port, "127.0.0.1", () => socket.write(message));
    socket.once("data", (data) => {
      resolve(data.toString());
      socket.destroy();
    });
    socket.once("error", reject);
  });
}

test("a tunnel relays a local port to an address seen from the server, and frees it when stopped", async (t) => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "ssh-gate-tunnel-"));
  const servers = new ServerStore(dataDir, parseVaultKey(generateVaultKey()));
  const tunnels = new TunnelManager(dataDir, servers, () => {});

  const placeholder = servers.create({ name: "local", host: "127.0.0.1", port: 22, username: "tester" });
  const fake = await startFakeSshServer({ key: placeholder.publicKey! });
  const echo = net.createServer((socket) => socket.on("data", (data) => socket.write(`echo:${data}`)));
  await new Promise<void>((resolve) => echo.listen(0, "127.0.0.1", resolve));
  const remotePort = (echo.address() as net.AddressInfo).port;
  t.after(() => {
    tunnels.stopForServer("local");
    echo.close();
    fake.close();
  });
  servers.update("local", { name: "local", host: "127.0.0.1", port: fake.port, username: "tester" });

  const localPort = await freePort();
  const input = { serverId: "local", name: "Echo", localPort, remoteHost: "localhost", remotePort };
  const untested = await tunnels.create(input);
  assert.equal(untested.status, "error");
  assert.match(untested.error ?? "", /Teste la connexion/);
  tunnels.delete(untested.id);

  const executor = new Executor(servers, new RequestStore(dataDir), new SessionStore(dataDir), () => {}, () => false);
  await executor.testConnection("local");
  executor.disconnect("local");

  const tunnel = await tunnels.create(input);
  assert.equal(tunnel.status, "active", tunnel.error ?? "");
  assert.equal(await exchange(localPort, "ping"), "echo:ping");
  assert.ok(!(await tunnels.response()).localPorts.some((use) => use.port === localPort));

  await assert.rejects(tunnels.create({ ...input, name: "Other" }), /déjà attribué au tunnel Echo de local/);

  assert.equal(tunnels.stop(tunnel.id).status, "stopped");
  await assert.rejects(exchange(localPort, "ping"));
  assert.equal(new TunnelManager(dataDir, servers, () => {}).list()[0].status, "stopped");

  const closedPort = await freePort();
  const refused = await tunnels.update(tunnel.id, { ...input, remotePort: closedPort });
  assert.equal(refused.status, "stopped");
  const failed = await tunnels.start(tunnel.id);
  assert.equal(failed.status, "error");
  assert.equal(failed.error, `Rien ne répond sur localhost:${closedPort} depuis local.`);

  const busy = net.createServer();
  await new Promise<void>((resolve) => busy.listen(0, "127.0.0.1", resolve));
  t.after(() => busy.close());
  const busyPort = (busy.address() as net.AddressInfo).port;
  await assert.rejects(tunnels.update(tunnel.id, { ...input, localPort: busyPort }), new RegExp(`port local ${busyPort} est déjà pris`));

  const restarted = await tunnels.update(tunnel.id, input);
  assert.equal(restarted.status, "active", restarted.error ?? "");
  assert.equal(await exchange(localPort, "again"), "echo:again");

  tunnels.deleteForServer("local");
  assert.deepEqual(tunnels.list(), []);
  await assert.rejects(exchange(localPort, "ping"));
});

test("a manual is read on the server: man page, bash builtin, or a clear error", async (t) => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "ssh-gate-man-"));
  const binDir = fs.mkdtempSync(path.join(os.tmpdir(), "ssh-gate-bin-"));
  const page = "GREP(1)\\n\\nN\\bNA\\bAM\\bME\\bE\\n       grep – print lines\\n";
  fs.writeFileSync(path.join(binDir, "man"), `#!/bin/sh\n[ "$1" = slow ] && exec sleep 5\n[ "$1" = grep ] || exit 16\nprintf '${page}'\n`, { mode: 0o755 });

  const servers = new ServerStore(dataDir, parseVaultKey(generateVaultKey()));
  const manuals = new ManualReader(servers, () => {});
  const placeholder = servers.create({ name: "local", host: "127.0.0.1", port: 22, username: "tester" });
  const fake = await startFakeSshServer({ key: placeholder.publicKey! });
  const previousPath = process.env.PATH;
  process.env.PATH = `${binDir}${path.delimiter}${previousPath}`;
  t.after(() => {
    process.env.PATH = previousPath;
    fake.close();
  });
  servers.update("local", { name: "local", host: "127.0.0.1", port: fake.port, username: "tester" });

  await assert.rejects(manuals.read("local", "grep"), /Teste la connexion/);
  const executor = new Executor(servers, new RequestStore(dataDir), new SessionStore(dataDir), () => {}, () => false);
  await executor.testConnection("local");
  executor.disconnect("local");

  assert.deepEqual(await manuals.read("local", "grep"), { command: "grep", text: "GREP(1)\n\nNAME\n       grep – print lines" });
  assert.match((await manuals.read("local", "export")).text, /export/);
  await assert.rejects(manuals.read("local", "no-such-command"), /Aucun manuel pour no-such-command/);
  for (const name of ["grep'; touch x", "-k", "$(id)", "", null]) await assert.rejects(manuals.read("local", name), /Nom de commande invalide/);
  await assert.rejects(new ManualReader(servers, () => {}, 1000).read("local", "slow"), /n'a pas renvoyé le manuel de slow dans les 1 s/);
  assert.equal(plainManual("\x1b[1mNAME\x1b[0m _\bl_\bs\r\n"), "NAME ls");
});
