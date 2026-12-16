"use strict";
/* ============================================================
   Chantier AA.8 — tests securite (points 1, 2, 3, 5)
   node:test, zero dependance npm.

   Harness : copie de app\ dans test\.harness\ + .env temp
   (stubs qBit/Jackett in-process, pas de VPN_IP -> garde VPN
   desactivee, downloads temp) + serveur enfant `node server.js`.

   Deux phases serveur :
     A : APP_PASS pose   -> auth Basic exigee, bind 0.0.0.0
     B : APP_PASS absent -> loopback 127.0.0.1, aucune auth

   Host / Origin / absolute-form : raw sockets (undici interdit
   le header Host cote client).

   Lancer :  node --test app\test\security.test.js
   ============================================================ */
const { test, before, after } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const net = require("node:net");
const http = require("node:http");
const { spawn, execSync } = require("node:child_process");

const TESTDIR = __dirname;
const APP_SRC = path.resolve(TESTDIR, ".."); // app\
const HARNESS = path.join(TESTDIR, ".harness");
const HARNESS_APP = path.join(HARNESS, "app");
const HARNESS_DATA = path.join(HARNESS, "data");
const CHILD_LOG = path.join(HARNESS, "child.log");

const PASS_A = "s3cret-test-AA1";
const HASH40 = "a".repeat(40); // hash du magnet direct
const HASH40B = "b".repeat(40); // hash renvoye par le 302 du stub Jackett
const MAGNET_OK = `magnet:?xt=urn:btih:${HASH40}&dn=test`;
const JUNK = "zzz"; // hash invalide (pas du hex 40)

let qbtPort = 0, jktPort = 0, portA = 0, portB = 0;
let qbtStub = null, jktStub = null;
const stubState = { adds: [] };
let child = null;

/* ---------------- helpers generiques ---------------- */

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function freePort() {
  return new Promise((resolve, reject) => {
    const s = net.createServer();
    s.listen(0, "127.0.0.1", () => { const p = s.address().port; s.close(() => resolve(p)); });
    s.on("error", reject);
  });
}

function startStub(handler) {
  return new Promise((resolve, reject) => {
    const srv = http.createServer(handler);
    srv.listen(0, "127.0.0.1", () => resolve({ srv, port: srv.address().port }));
    srv.on("error", reject);
  });
}

// Adresse IP du socket LISTENING sur le port donne (netstat, colonnes stables
// FR/EN : proto / local / foreign / etat / pid). La ligne LISTENING fait foi ;
// les lignes TIME_WAIT cote serveur (adresse locale specifique) ne servent
// que de repli.
function listenAddr(port) {
  let out = "";
  try { out = execSync("netstat -ano -p TCP", { encoding: "utf8", windowsHide: true }); } catch { return null; }
  let fallback = null;
  for (const line of out.split(/\r?\n/)) {
    const parts = line.trim().split(/\s+/);
    if (parts.length >= 5 && parts[0] === "TCP") {
      const m = /^(.+):(\d+)$/.exec(parts[1]);
      if (m && m[2] === String(port)) {
        if (/LISTENING|ÉCOUTE/i.test(parts[3])) return m[1];
        if (!fallback) fallback = m[1];
      }
    }
  }
  return fallback;
}

function tail(file, n = 2500) {
  try {
    const s = fs.readFileSync(file, "utf8");
    return s.length > n ? "…" + s.slice(-n) : s;
  } catch { return "(pas de log)"; }
}

/* ---------------- harness ---------------- */

function buildHarness() {
  fs.rmSync(HARNESS, { recursive: true, force: true });
  fs.mkdirSync(HARNESS, { recursive: true });
  fs.mkdirSync(HARNESS_APP, { recursive: true });
  // cpSync refuse une destination situee SOUS la source (ERR_FS_CP_EINVAL,
  // cpSyncCheckPaths) et .harness\ est sous app\ -> copie entree par entree
  // (app\public -> .harness\app\public, app\server.js -> .harness\app\server.js),
  // en sautant test\, node_modules\ et les *.log.
  for (const e of fs.readdirSync(APP_SRC, { withFileTypes: true })) {
    if (e.name === "test" || e.name === "node_modules" || e.name.endsWith(".log")) continue;
    fs.cpSync(path.join(APP_SRC, e.name), path.join(HARNESS_APP, e.name), { recursive: true });
  }
  // cache exits Proton frais (< 24h) : refreshExitList ne fetchera pas GitHub.
  // Contenu irrelevant (pas de VPN_IP dans le .env harness) : IP documentation
  // RFC 5737 TEST-NET-3 pour ne pas trainer l'IP egress reelle du live.
  fs.mkdirSync(HARNESS_DATA, { recursive: true });
  fs.writeFileSync(path.join(HARNESS_DATA, "proton-exits.txt"), "203.0.113.1\n");
}

function writeEnv(port, appPass) {
  const lines = [
    `APP_PORT=${port}`,
    ...(appPass ? [`APP_PASS=${appPass}`] : []),
    `QBT_URL=http://127.0.0.1:${qbtPort}`,
    `QBT_API_KEY=stub-qbt-key`,
    `JACKETT_URL=http://127.0.0.1:${jktPort}`,
    `JACKETT_API_KEY=stub-jkt-key`,
    `DOWNLOAD_DIR=${path.join(HARNESS_DATA, "downloads")}`,
  ];
  fs.writeFileSync(path.join(HARNESS, ".env"), lines.join("\r\n") + "\r\n");
}

function startApp(port, appPass) {
  writeEnv(port, appPass);
  const fd = fs.openSync(CHILD_LOG, "a");
  const c = spawn(process.execPath, [path.join(HARNESS_APP, "server.js")], {
    cwd: HARNESS, stdio: ["ignore", fd, fd], windowsHide: true,
  });
  c.__fd = fd;
  return c;
}

async function killChild() {
  if (!child) return;
  const c = child;
  child = null;
  c.kill();
  await new Promise((resolve) => { c.on("exit", resolve); setTimeout(resolve, 5000); });
  try { fs.closeSync(c.__fd); } catch { /* deja ferme */ }
}

async function waitHealth(port, timeoutMs = 20000) {
  const t0 = Date.now();
  while (Date.now() - t0 < timeoutMs) {
    try {
      const r = await fetch(`http://127.0.0.1:${port}/api/health`);
      if (r.status === 200) return;
    } catch { /* pas encore leve */ }
    await sleep(250);
  }
  throw new Error(`serveur non leve sur :${port}\n--- child.log ---\n${tail(CHILD_LOG)}`);
}

/* ---------------- raw sockets (Host / Origin / absolute-form) ---------------- */

function buildReq({ method = "GET", path: p = "/", version = "HTTP/1.1", host, origin, auth, contentType, body }) {
  const h = [];
  if (host !== null && host !== undefined) h.push(`Host: ${host}`);
  if (origin) h.push(`Origin: ${origin}`);
  if (auth) h.push(`Authorization: Basic ${Buffer.from(auth).toString("base64")}`);
  if (contentType) h.push(`Content-Type: ${contentType}`);
  const b = body === undefined ? "" : (typeof body === "string" ? body : JSON.stringify(body));
  if (b) h.push(`Content-Length: ${Buffer.byteLength(b)}`);
  h.push("Connection: close");
  return `${method} ${p} ${version}\r\n${h.join("\r\n")}\r\n\r\n${b}`;
}

function raw(port, reqText) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let settled = false;
    const sock = net.connect(port, "127.0.0.1", () => sock.write(reqText));
    const done = () => {
      if (settled) return;
      settled = true;
      sock.destroy();
      resolve(Buffer.concat(chunks).toString("latin1"));
    };
    sock.on("data", (d) => chunks.push(d));
    sock.on("end", done);
    sock.on("close", done);
    sock.on("error", (e) => { if (chunks.length) done(); else reject(e); });
    const t = setTimeout(done, 4000);
    if (t.unref) t.unref();
  });
}

function parseRaw(buf) {
  const ix = buf.indexOf("\r\n\r\n");
  const head = ix >= 0 ? buf.slice(0, ix) : buf;
  const body = ix >= 0 ? buf.slice(ix + 4) : "";
  const [statusLine, ...hdrLines] = head.split("\r\n");
  const status = Number(String(statusLine).split(" ")[1]);
  const headers = {};
  for (const h of hdrLines) {
    const i = h.indexOf(":");
    if (i > 0) headers[h.slice(0, i).trim().toLowerCase()] = h.slice(i + 1).trim();
  }
  return { status, headers, body };
}

/* ---------------- helpers phase A (auth posee) ---------------- */

const authA = () => ({ Authorization: "Basic " + Buffer.from(`nimportequoi:${PASS_A}`).toString("base64") });

async function getA(p) {
  return fetch(`http://127.0.0.1:${portA}${p}`, { headers: authA() });
}

async function postA(obj, extraHeaders) {
  return fetch(`http://127.0.0.1:${portA}/api/torrent/add`, {
    method: "POST",
    headers: { ...authA(), "Content-Type": "application/json", ...(extraHeaders || {}) },
    body: JSON.stringify(obj),
  });
}

/* ---------------- stubs qBit / Jackett ---------------- */

function qbitHandler(req, res) {
  let body = "";
  req.on("data", (c) => (body += c));
  req.on("end", () => {
    const u = new URL(req.url, "http://127.0.0.1");
    if (req.method === "POST" && u.pathname === "/api/v2/torrents/add") {
      stubState.adds.push({
        auth: req.headers.authorization || "",
        form: Object.fromEntries(new URLSearchParams(body)),
      });
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ added_torrent_ids: ["stub"], failure_count: 0, pending_count: 0, success_count: 1 }));
      return;
    }
    if (u.pathname === "/api/v2/torrents/info") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end("[]"); // idempotence : jamais vu
      return;
    }
    res.writeHead(200, { "Content-Type": "text/plain" });
    res.end("ok");
  });
}

function jackettHandler(req, res) {
  const u = new URL(req.url, "http://127.0.0.1");
  if (u.pathname.startsWith("/dl/")) {
    // lien proxy Jackett : 302 -> magnet (hash resolu cote serveur, pas de polling 15s)
    res.writeHead(302, { Location: `magnet:?xt=urn:btih:${HASH40B}&dn=from-link` });
    res.end();
    return;
  }
  res.writeHead(200, { "Content-Type": "application/json" });
  res.end(JSON.stringify({ Results: [], Indexers: [] }));
}

/* ---------------- cycle de vie ---------------- */

before(async () => {
  buildHarness();
  const q = await startStub(qbitHandler);
  qbtStub = q.srv; qbtPort = q.port;
  const j = await startStub(jackettHandler);
  jktStub = j.srv; jktPort = j.port;
  portA = await freePort();
  portB = await freePort();
  child = startApp(portA, PASS_A);
  await waitHealth(portA);
});

after(async () => {
  await killChild();
  if (qbtStub) qbtStub.close();
  if (jktStub) jktStub.close();
});

/* ============================================================
   PHASE A — APP_PASS pose
   ============================================================ */

/* ---- point 1 : auth Basic ---- */

test("P1 · GET / sans identifiants -> 401 + WWW-Authenticate", async () => {
  const r = parseRaw(await raw(portA, buildReq({ host: `127.0.0.1:${portA}` })));
  assert.equal(r.status, 401);
  assert.match(r.headers["www-authenticate"], /^Basic realm="/);
  assert.equal(JSON.parse(r.body).error, "auth requise");
});

test("P1 · mauvais mot de passe -> 401", async () => {
  const r = parseRaw(await raw(portA, buildReq({ host: `127.0.0.1:${portA}`, auth: `user:motdepasseneur` })));
  assert.equal(r.status, 401);
});

test("P1 · bon mot de passe, username quelconque -> 200", async () => {
  const r = parseRaw(await raw(portA, buildReq({ host: `127.0.0.1:${portA}`, auth: `nimportequoi:${PASS_A}` })));
  assert.equal(r.status, 200);
});

test("P1 · /api/health sans auth -> 200 (appelee par DEMARRER.bat)", async () => {
  const r = await fetch(`http://127.0.0.1:${portA}/api/health`);
  assert.equal(r.status, 200);
});

test("P1 · APP_PASS pose -> bind 0.0.0.0", () => {
  assert.equal(listenAddr(portA), "0.0.0.0");
});

/* ---- point 2 : Host / Origin / Content-Type ---- */

test("P2 · Host evil.example -> 403 (garde avant auth)", async () => {
  const r = parseRaw(await raw(portA, buildReq({ host: "evil.example" })));
  assert.equal(r.status, 403);
  assert.equal(JSON.parse(r.body).error, "host non autorise");
});

test("P2 · Host avec port (strip) -> 200", async () => {
  const r = parseRaw(await raw(portA, buildReq({ host: `127.0.0.1:54321`, auth: `user:${PASS_A}` })));
  assert.equal(r.status, 200);
});

test("P2 · Host absent (HTTP/1.0, Host optionnel) -> 403", async () => {
  // HTTP/1.1 sans Host : rejete en amont par le parser Node (400 vide, le
  // handler n'est pas atteint). HTTP/1.0 rend Host optionnel -> la garde app
  // est bien la derniere.
  const r = parseRaw(await raw(portA, buildReq({ version: "HTTP/1.0", host: null })));
  assert.equal(r.status, 403);
  assert.equal(JSON.parse(r.body).error, "host non autorise");
});

test("P2 · POST Origin cross-origin -> 403", async () => {
  const r = parseRaw(await raw(portA, buildReq({
    method: "POST", path: "/api/torrent/add",
    host: `127.0.0.1:${portA}`,
    origin: "http://evil.example",
    auth: `user:${PASS_A}`,
    contentType: "application/json",
    body: { magnet: MAGNET_OK },
  })));
  assert.equal(r.status, 403);
  assert.equal(JSON.parse(r.body).error, "origin non autorise");
});

test("P2 · POST Origin identique au Host -> passe", async () => {
  const r = parseRaw(await raw(portA, buildReq({
    method: "POST", path: "/api/torrent/add",
    host: `127.0.0.1:${portA}`,
    origin: `http://127.0.0.1:${portA}`,
    auth: `user:${PASS_A}`,
    contentType: "application/json",
    body: { magnet: MAGNET_OK },
  })));
  assert.equal(r.status, 200);
});

test("P2 · POST sans Content-Type json -> 415", async () => {
  const r = await postA({ magnet: MAGNET_OK }, { "Content-Type": "text/plain" });
  assert.equal(r.status, 415);
  assert.equal((await r.json()).error, "content-type json requis");
});

test("P2 · Content-Type application/json; charset=utf-8 -> accepte", async () => {
  const r = await postA({ magnet: MAGNET_OK }, { "Content-Type": "application/json; charset=utf-8" });
  assert.equal(r.status, 200);
});

/* ---- point 3 : validation magnet / link ---- */

test("P3 · magnet sans hash -> 400", async () => {
  const r = await postA({ magnet: `magnet:?xt=urn:btih:${JUNK}&dn=test` });
  assert.equal(r.status, 400);
  assert.equal((await r.json()).error, "magnet sans hash (xt=urn:btih/btmh)");
});

test("P3 · magnet avec CRLF (injection) -> 400 magnet ou link invalide", async () => {
  const r = await postA({ magnet: `magnet:?xt=urn:btih:${HASH40}\r\nX-Injected: 1` });
  assert.equal(r.status, 400);
  assert.equal((await r.json()).error, "magnet ou link invalide");
});

test("P3 · magnet valide -> 200 + add qbit enregistre (Bearer AA.7)", async () => {
  const r = await postA({ magnet: MAGNET_OK, title: "Test Magnet" });
  assert.equal(r.status, 200);
  const d = await r.json();
  assert.equal(d.hash, HASH40);
  const add = stubState.adds[stubState.adds.length - 1];
  assert.ok(add, "le stub qBit a recu un add");
  assert.equal(add.form.urls, MAGNET_OK);
  assert.equal(add.form.category, "netflix");
  assert.equal(add.auth, "Bearer stub-qbt-key"); // qbt() envoie bien la cle API
});

test("P3 · link Jackett (302 -> magnet) -> 200 + urls resolu", async () => {
  const r = await postA({ link: `http://127.0.0.1:${jktPort}/dl/movie`, title: "Test Link" });
  assert.equal(r.status, 200);
  const d = await r.json();
  assert.equal(d.hash, HASH40B);
  const add = stubState.adds[stubState.adds.length - 1];
  assert.match(add.form.urls, /^magnet:\?xt=urn:btih:b{40}/);
});

test("P3 · link d'origine etrangere -> 400 (anti-SSRF, pas de fetch)", async () => {
  const before = stubState.adds.length;
  const r = await postA({ link: "http://evil.example/dl/x" });
  assert.equal(r.status, 400);
  assert.equal((await r.json()).error, "magnet ou link invalide");
  assert.equal(stubState.adds.length, before); // aucun add declenche
});

test("P3 · ni magnet ni link -> 400 champ requis", async () => {
  const r = await postA({ title: "Rien" });
  assert.equal(r.status, 400);
  assert.equal((await r.json()).error, "champ magnet ou link requis");
});

/* ---- point 5 : crash new URL ---- */

test("P5 · absolute-form port invalide -> 400 url invalide", async () => {
  const r = parseRaw(await raw(portA, buildReq({ path: "http://localhost:99999/", host: `127.0.0.1:${portA}` })));
  assert.equal(r.status, 400);
  assert.equal(JSON.parse(r.body).error, "url invalide");
});

test("P5 · Host malforme (port hors 65535) -> 400 url invalide", async () => {
  // le parser Node laisse passer le Host tel quel ; c'est new URL qui leve
  const r = parseRaw(await raw(portA, buildReq({ path: "/", host: "localhost:99999" })));
  assert.equal(r.status, 400);
  assert.equal(JSON.parse(r.body).error, "url invalide");
});

test("P5 · survie : requete normale suivante -> 200", async () => {
  const r = parseRaw(await raw(portA, buildReq({ host: `127.0.0.1:${portA}`, auth: `user:${PASS_A}` })));
  assert.equal(r.status, 200);
});

/* ============================================================
   PHASE B — APP_PASS absent : loopback uniquement
   ============================================================ */

test("P1 · phase B : sans APP_PASS -> bind 127.0.0.1 + GET / sans auth -> 200", async () => {
  await killChild();
  child = startApp(portB, "");
  await waitHealth(portB);
  assert.equal(listenAddr(portB), "127.0.0.1");
  const r = parseRaw(await raw(portB, buildReq({ host: `127.0.0.1:${portB}` })));
  assert.equal(r.status, 200);
  assert.match(r.body, /<html/i);
});