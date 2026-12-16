"use strict";
/* Test DOM XSS — chantier AA.4 : showReport() de player.html
 *
 * Le rapport du test VF arrive de deux sources entablement controlables par
 * l'attaquant :
 *   1. le resultat du probe en fond  (GET /api/probe/result -> d.report)
 *   2. le query param "report"       (JSON.parse(location.search))
 * Les compteurs (tested/deleted/timeouts) finissent dans le toast via
 * innerHTML : sans Math.floor(Number(x) || 0), un rapport malveillant
 * (deleted = '<img src=x onerror=...>') s'execute dans la page.
 *
 * jsdom est une devDep locale (app/test/node_modules, gitignore) :
 *   cd app/test ; npm install
 * Sans jsdom -> skip propre. @napi-rs/canvas est requis par jsdom >= 31 pour
 * le chargement des images : sans lui, un <img> casse ne declenche aucun
 * evenement et le test "controle" (dernier) echoue — les assertions negatives
 * seraient vides de sens.
 *
 * Lancer : node --test app/test/dom-xss.test.js
 */
const { test, before, after } = require("node:test");
const assert = require("node:assert/strict");
const http = require("node:http");
const fs = require("node:fs");
const path = require("node:path");

let JSDOM = null, VirtualConsole = null;
try { ({ JSDOM, VirtualConsole } = require("jsdom")); } catch { /* pas de jsdom -> skip propre */ }

const PUB = path.join(__dirname, "..", "public");
const HASH = "a".repeat(40);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/* Rapport malveillant : deleted porte un payload XSS ; tested/timeouts sont
 * des chaines numeriques (si c'etait tested a porter le payload -> !tested ->
 * pas de toast du tout, d'ou cette matrice). deleted -> NaN -> 0 -> ligne omise. */
const EVIL_REPORT = {
  tested: "5",
  deleted: '<img src=x onerror="window.__xss=1">',
  timeouts: "2",
  keptVerdict: "vf",
};

let srv = null, base = "";
const doms = [];

/* Charge player.html dans jsdom : serveur statique app/public a la racine
 * (/i18n.js est en path absolu), fetch stubbe avant parsing :
 *   /api/probe/result -> probe done, hash gagnant == hash de la page
 *   /api/torrent/*    -> 404 (le poll ne demarre pas le stream) */
async function loadPlayer(query, report) {
  const html = fs.readFileSync(path.join(PUB, "player.html"), "utf8");
  const errors = [];
  const vc = new VirtualConsole();
  vc.on("jsdomError", (e) => errors.push(String(e.message || e).slice(0, 140)));
  const dom = new JSDOM(html, {
    url: base + "/player?" + query,
    runScripts: "dangerously",
    resources: "usable",
    pretendToBeVisual: true,
    virtualConsole: vc,
    beforeParse(window) {
      window.fetch = async (u) => {
        const url = String(u);
        if (url.startsWith("/api/probe/result")) {
          return { status: 200, json: async () => ({ state: "done", hash: HASH, report }) };
        }
        return { status: 404, json: async () => ({}) };
      };
    },
  });
  doms.push(dom);
  for (let i = 0; i < 60 && !dom.window.CL; i++) await sleep(100);
  await sleep(300); // laisse probePoll / IIFE "report" aboutir (fetch stub = microtasks)
  return { dom, w: dom.window, d: dom.window.document, errors: errors.filter((e) => !/Not implemented/i.test(e)) };
}

/* Matrice commune aux deux scenarios : compteurs en nombres, payload inerte. */
function checkReportToast(w, errors) {
  assert.ok(w.CL, "i18n.js charge");
  const t = w.document.getElementById("toast");
  assert.ok(t.classList.contains("show"), "toast visible");
  const txt = t.textContent;
  assert.ok(txt.includes("5 candidats testés"), "tested '5' -> 5 rendu (chaine -> nombre) : " + txt);
  assert.ok(txt.includes("2 sans réponse"), "timeouts '2' -> 2 rendu");
  assert.ok(txt.includes("VF gardé"), "keptVerdict 'vf' -> cle kept_vf");
  assert.ok(!txt.includes("supprimé"), "deleted payload -> NaN -> 0 -> ligne omise");
  assert.ok(!t.innerHTML.includes("<img"), "aucune balise injectee dans le toast");
  assert.equal(w.__xss, undefined, "onerror du payload non declenche");
  assert.deepEqual(errors, [], "pas d'erreur jsdom");
}

if (JSDOM) {
  before(async () => {
    srv = http.createServer((req, res) => {
      const p = new URL(req.url, "http://localhost").pathname;
      const rel = p === "/" ? "index.html" : p === "/player" ? "player.html" : p.replace(/^\/+/, "");
      const abs = path.join(PUB, rel);
      if (!abs.startsWith(PUB) || !fs.existsSync(abs) || !fs.statSync(abs).isFile()) {
        res.writeHead(404, { "Content-Type": "text/plain" }); res.end("nf"); return;
      }
      res.writeHead(200, { "Content-Type": rel.endsWith(".js") ? "text/javascript; charset=utf-8" : "text/html; charset=utf-8" });
      res.end(fs.readFileSync(abs));
    });
    await new Promise((r) => srv.listen(0, "127.0.0.1", r));
    base = "http://127.0.0.1:" + srv.address().port;
  });
  after(async () => {
    for (const dom of doms) dom.window.close();
    await new Promise((r) => srv.close(r));
  });

  test("P4 · probe result : rapport malicieux -> compteurs en nombres, payload inerte", async () => {
    const { w, errors } = await loadPlayer("hash=" + HASH + "&probeId=probe-1", EVIL_REPORT);
    checkReportToast(w, errors);
  });

  test("P4 · query param report : meme matrice via location.search", async () => {
    const { w, errors } = await loadPlayer("hash=" + HASH + "&report=" + encodeURIComponent(JSON.stringify(EVIL_REPORT)), EVIL_REPORT);
    checkReportToast(w, errors);
  });

  test("P4 · controle : jsdom declenche bien onerror (sinon les assertions negatives ci-dessus sont vides de sens)", async () => {
    const { w } = await loadPlayer("hash=" + HASH + "&probeId=probe-1", EVIL_REPORT);
    const t = w.document.getElementById("toast");
    // deux vecteurs : port refuse (ECONNREFUSED) et 404 du serveur statique
    t.innerHTML = '<img src="http://127.0.0.1:1/x" onerror="window.__xss2=1">' +
                  '<img src="/x-inexistant" onerror="window.__xss3=1">';
    await sleep(1500);
    assert.ok(w.__xss2 === 1 || w.__xss3 === 1,
      "onerror declenche sur img en erreur (port refuse=" + w.__xss2 + ", 404=" + w.__xss3 + ")");
  });
} else {
  test.skip("P4 · XSS showReport (jsdom absent : npm install jsdom dans app/test)", () => {});
}