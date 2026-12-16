"use strict";
/* ============================================================
   Ciné Local - app\server.js  (Phase D)
   Zero dependance npm : builtins Node uniquement.

   Routes :
     GET  /                          -> public/index.html
     GET  /player                    -> public/player.html
     GET  /api/health                -> statut engines
     GET  /api/vpn                   -> IP sortante vs attendue
     GET  /api/search?q=<film>       -> Jackett (normalise + trie)
     POST /api/torrent/add           -> garde VPN + qBittorrent add
     GET  /api/probe/result          -> issue d'un batch probe (chantier R)
      GET  /api/torrents              -> liste (category=netflix)
     GET  /api/torrent/<hash>        -> infos 1 torrent
     GET  /stream/<hash>             -> stream Range/206
     POST /api/torrent/<hash>/delete -> supprime torrent + fichiers

    Watchdog VPN (mid-session) : le kill switch Proton (Advanced) est OFF
    (PC multi-usages : internet libre hors app). Tant que des torrents actifs
    existent, l'egress est re-verifie toutes les 3 min et qBittorrent est
    pause si l'IP sortante n'est plus Proton (reprise auto au retour du tunnel).
    Durcissement 12/12 : check egress multi-URL (replis si un service down),
    auto-reparation (relance du client Proton sans admin, max 3 essais par
    episode de pause) et exposition ip/repair sur /api/health + /api/vpn.
   ============================================================ */
const http = require("node:http");
const fs = require("node:fs");
const fsp = fs.promises;
const os = require("node:os");
const path = require("node:path");
const { spawn, execSync } = require("node:child_process");
const { timingSafeEqual, createHash } = require("node:crypto");

const ROOT = path.resolve(__dirname, "..");

/* ---------------- .env (parseur maison) ---------------- */
function loadEnv(file) {
  const out = {};
  try {
    for (const line of fs.readFileSync(file, "utf8").split(/\r?\n/)) {
      const t = line.trim();
      if (!t || t.startsWith("#")) continue;
      const i = t.indexOf("=");
      if (i < 1) continue;
      out[t.slice(0, i).trim()] = t.slice(i + 1).trim();
    }
  } catch { /* pas de .env -> defauts */ }
  return out;
}
const env = loadEnv(path.join(ROOT, ".env"));

const cfg = {
  appPort: Number(env.APP_PORT) || 8090,
  // chantier AA.1 : mot de passe Basic (genere par setup.js). Absent -> le
  // serveur n'écoute que 127.0.0.1 et aucune auth n'est exigee.
  appPass: (env.APP_PASS || "").trim(),
  qbtUrl: env.QBT_URL || `http://127.0.0.1:${env.QBT_WEBUI_PORT || 8081}`,
  qbtKey: env.QBT_API_KEY || "",
  jackettUrl: env.JACKETT_URL || `http://127.0.0.1:${env.JACKETT_PORT || 9117}`,
  jackettKey: env.JACKETT_API_KEY || "",
  tmdbKey: (env.TMDB_API_KEY || "").trim(),
  tmdbUrl: env.TMDB_URL || "https://api.themoviedb.org/3",
  downloads: env.DOWNLOAD_DIR ? path.resolve(ROOT, env.DOWNLOAD_DIR) : path.join(ROOT, "data", "downloads"),
  vpnIp: (env.VPN_IP || "").trim(),
  vpnCheckUrl: env.VPN_CHECK_URL || "https://api.ipify.org?format=json",
  vpnStrict: (env.VPN_STRICT || "true").toLowerCase() !== "false",
  publicDir: path.join(__dirname, "public"),
  ffmpeg: env.FFMPEG || path.join(ROOT, "engines", "tools", "ffmpeg", "ffmpeg.exe"),
  ffprobe: env.FFPROBE || path.join(ROOT, "engines", "tools", "ffmpeg", "ffprobe.exe"),
  // Z.4 : build full (libplacebo/Vulkan) pour le fallback HDR ; mode de tone-map choisi.
  ffmpegFull: env.FFMPEG_FULL ? path.resolve(ROOT, env.FFMPEG_FULL) : path.join(ROOT, "engines", "ffmpeg-full", "bin", "ffmpeg.exe"),
  hdrTonemap: (env.HDR_TONEMAP || "hable").toLowerCase(),
};

/* ---------------- chantier AA.2 : allowlist Host ----------------
   Host autorise = localhost, 127.0.0.1, [::1] + les IPv4 non internes du PC
   (reseau local). Bati une fois au demarrage ; le port est retire a la
   comparaison (cf. garde en tete de route()). */
const HOST_ALLOW = new Set(["localhost", "127.0.0.1", "[::1]"]);
for (const nets of Object.values(os.networkInterfaces())) {
  for (const n of nets || []) if (n.family === "IPv4" && !n.internal) HOST_ALLOW.add(n.address);
}

/* ---------------- helpers ---------------- */
const log = (...a) => console.log(new Date().toISOString().slice(11, 19), ...a);

async function jfetch(url, init = {}, timeoutMs = 15000) {
  return fetch(url, { redirect: "manual", signal: AbortSignal.timeout(timeoutMs), ...init });
}

function parseSize(s) {
  s = String(s || "").trim();
  if (/^\d+$/.test(s)) return Number(s); // octets bruts (apibay/TPB)
  const m = /^([\d.,]+)\s*(B|KB|KiB|MB|MiB|GB|GiB|TB|TiB)$/i.exec(s);
  if (!m) return 0;
  const v = parseFloat(m[1].replace(",", "."));
  const mul = { B: 1, KB: 1024, KIB: 1024, MB: 1024 ** 2, MIB: 1024 ** 2, GB: 1024 ** 3, GIB: 1024 ** 3, TB: 1024 ** 4, TIB: 1024 ** 4 };
  return Math.round(v * (mul[m[2].toUpperCase()] || 1));
}

function hashFromMagnet(magnet) {
  let m = /xt=urn:btih:([a-fA-F0-9]{40})/i.exec(magnet || "");
  if (m) return m[1].toLowerCase();
  m = /xt=urn:btmh:1220([a-fA-F0-9]{64})/i.exec(magnet || "");
  if (m) return m[1].toLowerCase();
  return null;
}

/* ---- chantier AA.3 : validation magnet / link (anti-SSRF / anti-injection) ----
   magnet : "magnet:..." tenant sur une seule ligne (pas de \r\n -> pas
   d'en-tete injecte quand qBittorrent resout le magnet). link : URL dont
   l'origine est strictement celle du Jackett configure (seuls les liens
   proxy dl Jackett sont acceptes ; un lien arbitraire ne doit pas etre
   fetché par le serveur). */
const MAGNET_RE = /^magnet:[^\r\n]*$/;
function validMagnet(s) {
  return MAGNET_RE.test(String(s || "").trim());
}
const JACKETT_ORIGIN = (() => {
  try { return new URL(cfg.jackettUrl).origin; } catch { return ""; }
})();
function validLink(s) {
  const str = String(s || "").trim();
  if (!str || !JACKETT_ORIGIN) return false;
  try { return new URL(str).origin === JACKETT_ORIGIN; } catch { return false; }
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function sendJson(res, code, obj, extra) {
  const b = Buffer.from(JSON.stringify(obj));
  // garde-fou : un code non entier (ex: "ENOENT") ferait planter writeHead (ERR_HTTP_INVALID_STATUS_CODE)
  const c = Number.isInteger(code) && code >= 100 && code <= 599 ? code : 500;
  // no-store : un 404 /api/* (ex: /stream/<hash> avant que le fichier soit resolvable)
  // ne doit pas rester coincé dans le cache navigateur (chantier S)
  // extra : en-tetes additionnels (ex: WWW-Authenticate du 401 Basic, chantier AA.1)
  res.writeHead(c, { "Content-Type": "application/json; charset=utf-8", "Content-Length": b.length, "Cache-Control": "no-store", ...(extra || {}) });
  res.end(b);
}

function readBody(req, limit = 2 * 1024 * 1024) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on("data", (c) => {
      size += c.length;
      if (size > limit) { reject(new Error("body trop gros")); req.destroy(); return; }
      chunks.push(c);
    });
    req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    req.on("error", reject);
  });
}

/* ---------------- clients ---------------- */

// qBittorrent : Bearer API key, form ou query
async function qbt(method, pathname, { form, query } = {}) {
  const url = new URL(pathname, cfg.qbtUrl);
  if (query) for (const [k, v] of Object.entries(query)) url.searchParams.set(k, v);
  const init = { method, headers: { Authorization: `Bearer ${cfg.qbtKey}` } };
  if (form) {
    init.headers["Content-Type"] = "application/x-www-form-urlencoded";
    init.body = new URLSearchParams(form).toString();
  }
  const r = await jfetch(url, init);
  const text = await r.text();
  let json = null;
  try { json = JSON.parse(text); } catch { /* texte brut */ }
  return { status: r.status, text, json };
}

// Jackett : search via ?apikey= (cookie-free)
async function jackettSearch(query) {
  // Chantier L.3 : les indexers FR (world-torrent) matchent en STRICTE ->
  // "interstellar vf" renvoie 0 alors que le VF est la norme. On strippe les
  // tokens langue de la requete ; le filtrage VF se fait cote client via les
  // chips (parseMeta). Fallback : requete originale si le strip vide tout.
  const stripped = String(query || "")
    .replace(/\b(vostfr|vfq|vff|vf|multi|french|francais|fr)\b/gi, " ")
    .replace(/\s+/g, " ")
    .trim();
  // Fix casse : TPB/apibay matchent en sensible a la casse -> "Nobody" = 7
  // res, "nobody" = 149 (les VF de world-torrent etaient noyes). On envoie
  // toujours en minuscules ; aucun indexer ne matche mieux en majuscules.
  const q = (stripped || String(query || "").trim()).toLowerCase();
  const url = new URL(`${cfg.jackettUrl}/API/v2.0/indexers/all/results`);
  url.searchParams.set("apikey", cfg.jackettKey);
  url.searchParams.set("Query", q);
  // NB : pas de Category=2000 -> apibay ne parse mal la liste de cats
  // encodeses (%2C) sur mot-cle court (sentinel "No results returned").
  // Le filtre films est fait cote client dans normalizeResults().
  const r = await jfetch(url, {}, 40000);
  if (!r.ok) throw Object.assign(new Error(`Jackett HTTP ${r.status}`), { code: 502 });
  return r.json();
}

/* ------- Meta release (chantier K : filtres qualite / langue) -----------
   Qualite, langue, HDR et audio n'existent que dans la chaine du titre
   (aucun champ structure cote Jackett) -> parsing ici, champs additifs
   sur chaque resultat de /api/search. Le client filtre en local (chips)
   et affiche des badges. quality/audio = null quand non annonces (badge
   masque si vide). Chantier O : lang distingue "unk" (aucun token =
   langue inconnue, candidat au batch probe VF) de "vo" (token VO/ANG
   explicite) ; avant le split, lang null melangeait les deux. */
function parseMeta(raw) {
  const s = String(raw || "").toLowerCase();

  // qualite
  let quality = null;
  if (/\b2160p\b|\buhd\b|\b4k\b/.test(s)) quality = "4k";
  else if (/\b1080p\b/.test(s)) quality = "1080p";
  else if (/\b720p\b/.test(s)) quality = "720p";
  else if (/\b(576p|480p)\b/.test(s)) quality = "sd";

  // langue (ordre anti-collision : VOSTFR avant VF ; "multi subs" = sous-titres)
  // chantier O : "unk" (aucun token = langue inconnue -> candidat au batch
  // probe VF) vs "vo" (token VO/VOST/ANG explicite) — avant le split,
  // lang null melangeait les deux cotes client.
  let lang = "unk";
  if (/\bvostfr\b/.test(s)) lang = "vostfr";
  else if (/\bvfq\b/.test(s)) lang = "vfq";
  else if (/\bvf\b/.test(s)) lang = "vf";
  else if (/\bmulti\b/.test(s) && !/\bmulti[\s.]+subs?\b/.test(s)) lang = "multi";
  // chantier Q (dump 4 films) : "fre" = FR dans les listes multi-langues
  // scene (Eng.Fre.Ger.Ita.Spa...) -> multi ; "dual" = audio dual (souvent
  // VF+VO, ambigu) -> multi ; probe = filet si faux positif. "all" volontairement
  // exclu (faux positifs titre : "To End All War").
  else if (/\bfre\b|\bdual\b/.test(s)) lang = "multi";
  // "truefrench" = un seul mot (scene) -> (true)? pour le capturer aussi
  else if (/\b(true)?french\b|\bfrancais\b|\bfr\b/.test(s)) lang = "vf";
  else if (/\bvo\b|\bvost\b|\bang\b|\banglais\b/.test(s)) lang = "vo";

  // HDR (hdr10+ couvert par hdr10 ; "dv" sans collision dvdr thanks aux \b)
  const hdr = /\bdolby[\s.]+vision\b|\bdv\b|\bhdr10\b|\bhdr\b/.test(s);

  // audio : canaux (5.1 / 7.1 / 2.0, variantes espace ; lookbehind evite
  // "720p" -> 2.0) + codec prioritaire (Atmos > TrueHD > DTS-HD > DTS > DDP > DD > AC3 > Opus > AAC > FLAC)
  let ch = null;
  if (/(?<!\d)7[\s.]1(?!\d)/.test(s)) ch = "7.1";
  else if (/(?<!\d)5[\s.]1(?!\d)/.test(s)) ch = "5.1";
  else if (/(?<!\d)2[\s.]0(?!\d)/.test(s)) ch = "2.0";
  const codec = /\batmos(?![a-z])/.test(s) ? "Atmos"
    : /\btruehd(?![a-z])/.test(s) ? "TrueHD"
    : /\bdts[\s.-]?hd(?![a-z])/.test(s) ? "DTS-HD"
    : /\bdts(?![a-z])/.test(s) ? "DTS"
    : /\bddp(?![a-z])/.test(s) ? "DDP"
    : /\bdd(?![a-z])/.test(s) ? "DD"
    : /\bac3(?![a-z])/.test(s) ? "AC3"
    : /\bopus(?![a-z])/.test(s) ? "Opus"
    : /\baac(?![a-z])/.test(s) ? "AAC"
    : /\bflac(?![a-z])/.test(s) ? "FLAC"
    : null;
  let audio = null;
  if (codec && ch) audio = codec + " " + ch;
  else if (codec) audio = codec;
  else if (ch) audio = ch;

  return { quality, lang, hdr, audio };
}

function normalizeResults(raw) {
  const results = [];
  for (const t of raw.Results || []) {
    const cd = (t.CategoryDesc || "").trim();
    // Filtre films cote client : apibay (TPB) ne parse pas la liste de cats
    // encodese en %2C sur mot-cle court (sentinel "No results returned"), donc
    // jackettSearch ne demande plus de categorie et on filtre ici.
    // CategoryDesc vide = inconnu -> on garde (mieux qu'un vrai film perdu).
    if (cd && !cd.startsWith("Movies")) continue;
    const title = t.Title || "";
    // NB : t.Files est un NOMBRE (compteur de fichiers), pas un tableau
    const mkv = /\bmkv\b/i.test(title);
    results.push({
      title,
      magnet: t.MagnetUri || "",
      infoHash: (t.InfoHash || "").toLowerCase(),
      // world-torrent : ni MagnetUri ni InfoHash -> seulement Link (proxy dl
      // Jackett) ; qBittorrent telecharge le .torrent lui-meme depuis cette URL
      link: t.Link || "",
      details: t.Details || "",
      size: t.Size || "",
      sizeBytes: parseSize(t.Size),
      seeders: Number(t.Seeders) || 0,
      peers: Number(t.Peers) || 0,
      indexer: t.TrackerId || t.Indexer || "",
      category: cd,
      publishDate: t.PublishDate || "",
      fileCount: Number(t.Files) || 0,
      mkv,
      ...parseMeta(title), // chantier K : quality/lang/hdr/audio additifs
    });
  }
  // tri chantier Q : langue d'abord (VF = norme) — tagues FR/MULTI en haut,
  // unk au milieu, VO annoncee en bas. Chantier V : dans un meme rang langue,
  // seeders AVANT mkv — c'est le nombre de seeders qui fait depasser le
  // bitrate de lecture (~1,8 MiB/s en 2160p) ; mkv = simple tiebreaker.
  // Avant : seeders seuls entererraient les VF (peu seedes) sous les unk
  // TPB/YTS a 900+ seeds — la langue reste 1re.
  const FR_RANK = { vf: 0, vfq: 0, vostfr: 0, multi: 0, unk: 1, vo: 2 };
  const langRank = (x) => (FR_RANK[x.lang] !== undefined ? FR_RANK[x.lang] : 1);
  results.sort((a, b) => (langRank(a) - langRank(b)) || (b.seeders - a.seeders) || (Number(b.mkv) - Number(a.mkv)) || (b.sizeBytes - a.sizeBytes));
  return results;
}

/* ---------------- TMDB (I.5 : affiches + synopsis) ----------------
   Best-effort : cle absente / TMDB KO / titre non reconnu -> carte sans
   affiche, la recherche Jackett n'est jamais bloquee. Cache local
   data\tmdb.json (cle = titre normalise|annee ; TTL 90 j sur un hit,
   14 j sur un miss : un film peut arriver sur les indexers plus tard). */
const TMDB_FILE = path.join(ROOT, "data", "tmdb.json");
const TMDB_TTL_HIT = 90 * 86400000;
const TMDB_TTL_MISS = 14 * 86400000;
let tmdbCache = {};
let tmdbDirty = false;
let tmdbFlush = null;
const tmdbInflight = new Map(); // title|year -> promesse (doublons dans une meme recherche)

function tmdbNorm(s) {
  return String(s || "").toLowerCase().normalize("NFD").replace(/[\u0300-\u036f]/g, "")
    .replace(/[^a-z0-9 ]+/g, " ").replace(/\s+/g, " ").trim();
}

// "Interstellar.2014.1080p.BluRay.x264-VOSTFR" -> { title: "Interstellar", year: 2014 }
function parseTitleYear(raw) {
  let year = null;
  const ym = /\b(19\d{2}|20\d{2})\b/.exec(raw || "");
  if (ym) year = Number(ym[1]);
  const t = String(raw || "")
    .replace(/\b(19|20)\d{2}\b/g, " ")
    .replace(/[[({][^\])}]*[\])}]/g, " ")
    .replace(/\b(1080p|720p|2160p|480p|4320p|blu[\s.-]?ray|bdrip|dvdrip|hdrip|web[\s.-]?dl|webrip|hdtv|remux|uhd|hdr|dv|x264|x265|h[\s.-]?264|h[\s.-]?265|hevc|avc|av1|aac|ddp?|atmos|truehd|dts|multi|vostfr|vfq|vf|vsi|french|english|italian|spanish|german|proper|repack|extended|imax|3d|unrated)\b/gi, " ")
    .replace(/[._]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  return { title: t, year };
}

function tmdbTitleMatch(a, b) {
  a = tmdbNorm(a); b = tmdbNorm(b);
  if (!a || !b) return false;
  if (a === b || a.startsWith(b) || b.startsWith(a)) return true;
  const wa = a.split(" "), wb = b.split(" ");
  if (wa[0].length > 3 && wa[0] === wb[0]) return true;
  // inclusion : tous les mots du titre le plus court sont dans le long
  // ("hail mary" dans "project hail mary") ; >= 2 mots pour eviter
  // "life" (=) "life of pi"
  const [short, long] = wa.length <= wb.length ? [wa, wb] : [wb, wa];
  return short.length >= 2 && short.every((w) => long.includes(w));
}

function tmdbKeyOf(title, year) { return tmdbNorm(title) + "|" + (year || ""); }

async function tmdbLoadCache() {
  try { tmdbCache = JSON.parse(await fsp.readFile(TMDB_FILE, "utf8")); } catch { tmdbCache = {}; }
}

function tmdbMarkDirty() {
  tmdbDirty = true;
  if (tmdbFlush) return;
  tmdbFlush = setTimeout(() => { tmdbFlush = null; tmdbSaveCache(); }, 3000);
  tmdbFlush.unref?.();
}

async function tmdbSaveCache() {
  if (!tmdbDirty) return;
  tmdbDirty = false;
  try { await fsp.writeFile(TMDB_FILE, JSON.stringify(tmdbCache)); }
  catch (e) { log("tmdb cache : " + e.message); tmdbDirty = true; }
}

process.on("exit", () => {
  if (tmdbDirty) { try { fs.writeFileSync(TMDB_FILE, JSON.stringify(tmdbCache)); } catch { /* pas grave */ } }
});

// 1 requete TMDB /search/movie (fr-FR) -> meilleur candidat | null (scoring + garde-fou)
async function tmdbSearchMovie(query, year) {
  const url = new URL(`${cfg.tmdbUrl}/search/movie`);
  url.searchParams.set("query", query);
  url.searchParams.set("language", "fr-FR");
  url.searchParams.set("include_adult", "false");
  const headers = {};
  // cle v3 (32 hex) -> ?api_key= ; read access token (JWT) -> Bearer
  if (/^[a-f0-9]{32}$/i.test(cfg.tmdbKey)) url.searchParams.set("api_key", cfg.tmdbKey);
  else headers.Authorization = "Bearer " + cfg.tmdbKey;
  const r = await jfetch(url, { headers }, 8000);
  if (!r.ok) throw new Error("TMDB HTTP " + r.status);
  const d = await r.json();
  const list = (d.results || []).filter((m) => m && (m.title || m.name));
  if (!list.length) return null;
  let best = null, bestScore = -1;
  for (const m of list) {
    const my = m.release_date ? Number(m.release_date.slice(0, 4)) : null;
    const orig = tmdbNorm(m.original_title || m.title || m.name || "");
    const titleHit = tmdbTitleMatch(query, orig);
    const yearHit = year && my && Math.abs(my - year) <= 1;
    const score = (titleHit ? 2 : 0) + (yearHit ? 2 : 0) + (my === year ? 1 : 0);
    if (score > bestScore) { bestScore = score; best = m; }
  }
  // garde-fou : exigence une correspondance de titre (evite une carte au mauvais film)
  if (best && !tmdbTitleMatch(query, tmdbNorm(best.original_title || best.title || best.name || ""))) return null;
  const m = best;
  return {
    id: m.id,
    title: m.title || m.name || title,
    year: m.release_date ? Number(m.release_date.slice(0, 4)) : null,
    rating: m.vote_average ? Math.round(m.vote_average * 10) / 10 : null,
    poster: m.poster_path ? "https://image.tmdb.org/t/p/w342" + m.poster_path : null,
    overview: (m.overview || "").slice(0, 300),
  };
}

// Bruit de release qui survit a parseTitleYear (groupes, "brrip", ...)
const TMDB_NOISE = new Set(["brrip", "brrrip", "yify", "yts", "tbs", "ctg"]);

// Nettoie le titre (tokens a chiffres : 5.1, 10bit, hdr10, 97fps...), puis
// requete TMDB avec le titre complet ; si pas de resultat, on retire des mots
// en fin (groupe de release, layout audio...) jusqu'au 1er mot. Le vrai TMDB
// renvoie 0 resultat sur une requete bruitee ("Interstellar BrRip -YIFY").
async function tmdbFetchMovie(title, year) {
  let words = tmdbNorm(title).split(" ").filter((w) => w && !/\d/.test(w) && !TMDB_NOISE.has(w));
  if (!words.length) words = tmdbNorm(title).split(" ").filter(Boolean);
  for (let n = Math.min(words.length, 5); n >= 1; n--) {
    const data = await tmdbSearchMovie(words.slice(0, n).join(" "), year);
    if (data) return data;
  }
  return null;
}

// Attache x.tmdb a chaque resultat (pool de 6, cache, best-effort)
async function enrichTmdb(results) {
  const jobs = [];
  for (const x of results) {
    x.tmdb = null;
    const { title, year } = parseTitleYear(x.title);
    if (!title || title.length < 2) continue;
    const key = tmdbKeyOf(title, year);
    const hit = tmdbCache[key];
    if (hit && Date.now() - hit.at < (hit.miss ? TMDB_TTL_MISS : TMDB_TTL_HIT)) {
      if (!hit.miss) x.tmdb = { ...hit.data };
      continue;
    }
    jobs.push({ x, title, year, key });
  }
  if (!jobs.length) return;
  let i = 0;
  const worker = async () => {
    while (i < jobs.length) {
      const j = jobs[i++];
      try {
        let p = tmdbInflight.get(j.key);
        if (!p) {
          p = tmdbFetchMovie(j.title, j.year).finally(() => tmdbInflight.delete(j.key));
          tmdbInflight.set(j.key, p);
        }
        const data = await p;
        tmdbCache[j.key] = data ? { data, at: Date.now() } : { miss: true, at: Date.now() };
        if (data) j.x.tmdb = { ...data };
        tmdbMarkDirty();
      } catch { /* best-effort : pas de cache, carte sans affiche */ }
    }
  };
  await Promise.all(Array.from({ length: Math.min(6, jobs.length) }, worker));
}

/* ---------------- garde VPN ---------------- */
let vpnCache = { ip: null, at: 0 };
let asnCache = { ip: null, proton: false, at: 0 };

// Replis : un seul service "what is my IP" en panne (ou bloque) ne doit pas
// declencher de fausse pause fail-closed. Reponse validee = IPv4 pointee
// (JSON ou texte brut, gere plus bas). checkip en tete : le plus rapide
// observe via tunnel (~7 s contre 10-17 s pour les autres).
const IP_CHECK_FALLBACKS = ["https://checkip.amazonaws.com", "https://api.ip.sb/ip", "https://ifconfig.me/ip"];

async function externalIp() {
  if (vpnCache.ip && Date.now() - vpnCache.at < 60000) return vpnCache.ip;
  let lastErr = null;
  for (const u of [cfg.vpnCheckUrl, ...IP_CHECK_FALLBACKS]) {
    try {
      // M.7 : 15 s au lieu de 8 s — tunnel degrade (latence/perte) fait
      // time-out les services IP a 8 s => fausse pause fail-closed (flapping).
      const r = await jfetch(u, {}, 15000);
      const text = (await r.text()).trim();
      let ip = text;
      try { ip = JSON.parse(text).ip || text; } catch { /* texte brut = IP */ }
      if (/^(\d{1,3}\.){3}\d{1,3}$/.test(ip)) { vpnCache = { ip, at: Date.now() }; return ip; }
      lastErr = new Error(`${u} : reponse invalide`);
    } catch (e) { lastErr = e; }
  }
  throw lastErr || new Error("check IP impossible");
}

/* ---------------- Liste des IPs de sortie Proton ---------------- */
// Les IPs de sortie Proton tournent dans un pool (ProtonAG AS208172, M247
// AS9009, ...) et ne sont pas toutes listees par l'API Proton. Source :
// scriptzteam/ProtonVPN-VPN-IPs (rafraichi quotidiennement depuis l'API).
// Cache local data\proton-exits.txt, re-fetch si > 24h, repli cache si fetch KO.
const EXIT_LIST_URL = "https://raw.githubusercontent.com/scriptzteam/ProtonVPN-VPN-IPs/main/exit_ips.txt";
const EXIT_LIST_FILE = path.join(ROOT, "data", "proton-exits.txt");
// Complements locaux : IPs de sortie confirmees absentes de la liste GitHub
// (ex. exits Proton heberges chez NovoServe AS215224, bloc 46.29.25.x NL).
// Merges a chaque chargement -> survivent au re-fetch qui ecrase le cache.
const EXIT_LIST_LOCAL_FILE = path.join(ROOT, "data", "proton-exits-local.txt");
const EXIT_LIST_MAX_AGE = 24 * 3600 * 1000;
const protonExits = new Set();

function loadLocalExits() {
  let n = 0;
  try {
    for (const line of fs.readFileSync(EXIT_LIST_LOCAL_FILE, "utf8").split(/\r?\n/)) {
      const t = line.trim();
      if (t && !t.startsWith("#")) { protonExits.add(t); n++; }
    }
  } catch { /* pas de fichier -> rien */ }
  return n;
}

function loadExitList(text) {
  let n = 0;
  for (const line of String(text).split(/\r?\n/)) {
    const t = line.trim();
    if (t && !t.startsWith("#")) { protonExits.add(t); n++; }
  }
  return n;
}

async function refreshExitList() {
  loadLocalExits(); // complements locaux toujours merges (Set additif)
  try {
    const st = fs.statSync(EXIT_LIST_FILE);
    if (Date.now() - st.mtimeMs < EXIT_LIST_MAX_AGE) {
      log(`exits Proton : ${loadExitList(fs.readFileSync(EXIT_LIST_FILE, "utf8"))} IPs (cache)`);
      return;
    }
  } catch { /* pas de cache -> fetch */ }
  try {
    const r = await jfetch(EXIT_LIST_URL, {}, 10000);
    if (!r.ok) throw new Error("HTTP " + r.status);
    const text = await r.text();
    fs.writeFileSync(EXIT_LIST_FILE, text);
    log(`exits Proton : ${loadExitList(text)} IPs (fetch)`);
  } catch (e) {
    try {
      log(`exits Proton : ${loadExitList(fs.readFileSync(EXIT_LIST_FILE, "utf8"))} IPs (cache perime ; fetch KO : ${e.message})`);
    } catch {
      log(`exits Proton : liste indisponible (${e.message}) -> repli ASN`);
    }
  }
}

// L'IP sortante appartient-elle a Proton ? (ASN/org/isp via ip-api.com, cache 1h)
// Tolere la rotation de serveur : seul un VPN vraiment coupe (IP ISP) bloque.
// NB : M247 (AS9009) compte aussi -> infra utilisee par Proton VPN (ex. 146.70.x).
// NovoServe (AS215224) aussi : datacenter loue par Proton pour une partie de
// ses exits (bloc 46.29.25.x Amsterdam) -> absents de la liste GitHub.
async function isProtonIp(ip) {
  if (asnCache.ip === ip && Date.now() - asnCache.at < 3600000) return asnCache.proton;
  const u = `http://ip-api.com/json/${encodeURIComponent(ip)}?fields=status,country,isp,org,as,query`;
  // M.7 : meme budget 15 s que externalIp — un time-out ASN ici ferait
  // tomber le verdict sur "pas Proton" => fausse pause (meme cause racine).
  const r = await jfetch(u, {}, 15000);
  let j = null;
  try { j = await r.json(); } catch { /* ignore */ }
  const blob = `${(j && j.as) || ""} ${(j && j.org) || ""} ${(j && j.isp) || ""}`;
  const proton = /proton|as9009|m247|novoserve|as215224/i.test(blob);
  asnCache = { ip, proton, at: Date.now() };
  return proton;
}

// Verdict Proton pour une IP donnee (partage par vpnGuard et /api/vpn) :
// 1. IP exacte attendue  2. liste des IPs de sortie  3. ASN (repli)
async function protonVerdict(ip) {
  if (ip === cfg.vpnIp) return { proton: true, note: "IP Proton attendue" };
  if (protonExits.has(ip)) return { proton: true, note: "IP de sortie Proton (liste)" };
  let asn = false;
  try { asn = await isProtonIp(ip); } catch { /* ignore */ }
  if (asn) return { proton: true, note: "IP Proton (rotation toleree, ASN)" };
  return { proton: false, note: "IP sortante pas Proton (VPN coupe ?)" };
}

async function vpnGuard() {
  if (!cfg.vpnIp) return { ok: true, ip: null, note: "VPN_IP non configure (garde desactivee)" };
  let ip;
  try { ip = await externalIp(); }
  catch (e) { return { ok: !cfg.vpnStrict, ip: null, note: "check IP impossible : " + e.message }; }
  const v = await protonVerdict(ip);
  return { ok: v.proton || !cfg.vpnStrict, ip, expected: cfg.vpnIp, proton: v.proton, note: v.note };
}

/* ---------------- garde mid-session (watchdog VPN) ---------------- */
// Le kill switch Proton (Advanced) bloque TOUT le PC hors tunnel -> desactive
// (PC multi-usages : internet libre quand l'app est arretee). Backstop decalle
// cote app : tant que des torrents "netflix" existent, l'egress est re-verifie
// toutes les 3 min via vpnGuard(). Si KO (ou check impossible -> fail-closed) :
// pause des torrents actifs via l'API qBittorrent ; reprise auto au retour du
// tunnel. L'app n'a pas de pause manuelle -> tout torrent netflix en pause est
// adopte pour la reprise (survit aux restarts de l'app). Etat expose sur
// /api/health (watch) et /api/vpn (watch).
// NB API : qBittorrent 5.3 = routes /stop et /start (les routes v2 pause/resume
// renvoient 404 "Endpoint does not exist" ; verifie le 12/12).
const VPN_WATCH_MS = 3 * 60 * 1000;
const vpnWatch = { state: "idle", note: "", paused: 0, ip: null, at: 0 };

// Auto-reparation (durcissement 12/12) : fuite d'egress CONFIRMEE (IP
// sortante visible = pas Proton) -> relance du client Proton SANS admin
// (taskkill + spawn : meme user que l'app). Les cas qui exigent admin
// (reliquats WFP/NRPT, scenario N) restent a FIX-NETWORK.bat -> max 3
// essais par episode de pause, cooldown 10 min, compteur reset au retour
// du tunnel. Check impossible (reseau completement mort) -> pas de
// tentative : ce n'est pas une fuite mais un blocage local.
const VPN_REPAIR_COOLDOWN_MS = 10 * 60 * 1000;
const VPN_REPAIR_MAX = 3;
const vpnRepair = { attempts: 0, lastAt: 0, note: "" };

// Dernier dossier v* de C:\Program Files\Proton\VPN (tri version numerique)
// -> ProtonVPN.Client.exe. Meme logique que data\scripts\proton-client-path.ps1.
function resolveProtonClient() {
  try {
    const base = "C:\\Program Files\\Proton\\VPN";
    const dirs = fs.readdirSync(base)
      .filter((d) => /^v\d/i.test(d))
      .sort((a, b) => {
        const pa = a.replace(/^v/i, "").split(".").map(Number);
        const pb = b.replace(/^v/i, "").split(".").map(Number);
        for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
          if ((pa[i] || 0) !== (pb[i] || 0)) return (pa[i] || 0) - (pb[i] || 0);
        }
        return 0;
      });
    for (let i = dirs.length - 1; i >= 0; i--) {
      const exe = path.join(base, dirs[i], "ProtonVPN.Client.exe");
      if (fs.existsSync(exe)) return exe;
    }
  } catch { /* dossier absent */ }
  return null;
}

function restartProtonClient() {
  const exe = resolveProtonClient();
  if (!exe) { vpnRepair.note = "client Proton introuvable"; return false; }
  try { execSync("taskkill /F /IM ProtonVPN.Client.exe >nul 2>&1 & taskkill /F /IM ProtonVPN.NrptWatchdog.exe >nul 2>&1", { stdio: "ignore" }); }
  catch { /* deja arrete -> OK */ }
  spawn(exe, [], { detached: true, stdio: "ignore" }).unref();
  return true;
}

// qBittorrent 5.x : etats pause = stoppedUP/stoppedDL (plus pausedUP/pausedDL)
const isPausedState = (s) => /^(paused|stopped)/i.test(s || "");
const torrentHash = (t) => t.infohash_v1 || t.infohash_v2 || t.infoHashv1 || t.infoHash;

async function vpnWatchTick() {
  let all;
  try {
    const r = await qbt("GET", "/api/v2/torrents/info", { query: { category: "netflix" } });
    all = Array.isArray(r.json) ? r.json : [];
  } catch { return; } // qBittorrent KO -> rien a proteger

  const active = all.filter((t) => !isPausedState(t.state));
  const paused = all.filter((t) => isPausedState(t.state)).map(torrentHash);

  if (!active.length && !paused.length) {
    vpnWatch.state = "idle"; vpnWatch.note = "aucun torrent actif"; vpnWatch.paused = 0; vpnWatch.at = Date.now();
    return;
  }

  let guard;
  try { guard = await vpnGuard(); }
  catch (e) { guard = { ok: false, note: "watchdog : check impossible : " + e.message }; }

  if (guard.ok) {
    if (paused.length) {
      const r = await qbt("POST", "/api/v2/torrents/start", { form: { hashes: paused.join("|") } });
      log(`WATCHDOG resume : ${paused.length} torrent(s) (qbt ${r.status})`);
    }
    vpnWatch.paused = 0;
    vpnWatch.ip = guard.ip || null;
    vpnWatch.state = "ok"; vpnWatch.note = guard.note;
    if (vpnRepair.attempts) { vpnRepair.attempts = 0; vpnRepair.note = ""; log("WATCHDOG repair : tunnel revenu, compteur reset"); }
  } else {
    const toPause = active.map(torrentHash);
    if (toPause.length) {
      const r = await qbt("POST", "/api/v2/torrents/stop", { form: { hashes: toPause.join("|") } });
      log(`WATCHDOG pause : ${toPause.length} torrent(s) (qbt ${r.status}) : ${guard.note}`);
    }
    vpnWatch.paused = paused.length + toPause.length;
    vpnWatch.ip = guard.ip || null;
    vpnWatch.state = "pause"; vpnWatch.note = guard.note;
    // Fuite d'egress confirmee (IP visible) -> relance du client sans admin.
    if (guard.ip && vpnRepair.attempts < VPN_REPAIR_MAX && Date.now() - vpnRepair.lastAt >= VPN_REPAIR_COOLDOWN_MS) {
      vpnRepair.attempts++;
      vpnRepair.lastAt = Date.now();
      const done = restartProtonClient();
      vpnRepair.note = done ? `client relancé (essai ${vpnRepair.attempts}/${VPN_REPAIR_MAX})` : "client Proton introuvable";
      log(`WATCHDOG repair : ${vpnRepair.note} : ${guard.note}`);
    } else if (vpnRepair.attempts >= VPN_REPAIR_MAX) {
      vpnRepair.note = `reparauto épuisée (${VPN_REPAIR_MAX} essais) - FIX-NETWORK.bat si besoin`;
    }
  }
  vpnWatch.at = Date.now();
}

/* ---------------- stream ---------------- */

// torrent -> fichier disque.
// 1) liste qBittorrent (chemins relatifs, sous-dossiers REMUX inclus) : extension video,
//    hors SAMPLE/GALLERY/extras, plus gros .mkv > .mp4 > autres.
// 2) fallback : marche recursive dans le dossier du torrent (API perimee, chemin deplace).
// 3) sinon 404 JSON propre (pas d'ENOENT brut) -> le player retente au prochain tick.
const VIDEO_EXT = /\.(mkv|mp4|avi|ts|m2ts|mov)(\!qB)?$/i;
const SKIP_NAME = /(^|[\\/._-])(sample|gallery|trailers?|featurettes?|extras?|scans?)([\\/._-]|$)/i;

async function walkLargestVideo(dir, depth = 0) {
  if (depth > 4) return null;
  let entries;
  try { entries = await fsp.readdir(dir, { withFileTypes: true }); } catch { return null; }
  let best = null;
  for (const e of entries) {
    const full = path.join(dir, e.name);
    if (e.isDirectory()) {
      const sub = await walkLargestVideo(full, depth + 1);
      if (sub && (!best || sub.size > best.size)) best = sub;
    } else if (VIDEO_EXT.test(e.name) && !SKIP_NAME.test(e.name)) {
      try {
        const st = await fsp.stat(full);
        if (!best || st.size > best.size) best = { disk: full, name: e.name.replace(/\.!qB$/i, ""), size: st.size };
      } catch { /* disparu entre readdir et stat */ }
    }
  }
  return best;
}

async function resolveStreamFile(hash) {
  const filesR = await qbt("GET", "/api/v2/torrents/files", { query: { hash } });
  const infoR = await qbt("GET", "/api/v2/torrents/info", { query: { hashes: hash } });
  const t = Array.isArray(infoR.json) ? infoR.json[0] : null;
  const savePath = (t && t.save_path) || cfg.downloads;
  const files = Array.isArray(filesR.json) ? filesR.json : [];
  const cands = files.filter((f) => VIDEO_EXT.test(f.name) && !SKIP_NAME.test(f.name));
  const pick = (re) => cands.filter((f) => re.test(f.name)).sort((a, b) => b.size - a.size)[0];
  const f = pick(/\.mkv$/i) || pick(/\.mp4$/i) || cands.slice().sort((a, b) => b.size - a.size)[0];
  if (f) {
    let disk = path.join(savePath, f.name);
    if (!fs.existsSync(disk) && fs.existsSync(disk + ".!qB")) disk += ".!qB";
    if (fs.existsSync(disk)) return { file: f, disk, savePath };
  }
  // fallback : dossier du torrent uniquement (pas la racine downloads, sinon on prendrait un autre film)
  const folder = t && t.name ? path.join(savePath, t.name) : savePath;
  const found = await walkLargestVideo(folder);
  if (found) return { file: found, disk: found.disk, savePath };
  throw Object.assign(new Error("aucun fichier video trouvable pour " + hash), { code: 404 });
}

/* ---- chantier S bis : la tete du fichier est-elle ecrite ? ----
   qbit cree le fichier a sa taille finale (sparse) des l'add, mais la piece 0
   (tete EBML/ftyp) n'est flushee que des dizaines de s plus tard. Un /stream
   attaque sur une tete en zeros -> 206 + zeros -> MediaError Chrome -> la
   chaine de retries s'epuise (cf. incident Oppenheimer). Test : les 4 premiers
   Ko sont-ils 100% nuls ? Cache par hash:taille — une tete ecrite ne redevient
   jamais non ecrite. */
const headReadyCache = new Map();
async function headReady(hash, disk) {
  const st = await fsp.stat(disk);
  const key = hash + ":" + st.size;
  if (headReadyCache.has(key)) return true;
  const buf = Buffer.alloc(4096);
  const fd = await fsp.open(disk, "r");
  try {
    const { bytesRead } = await fd.read(buf, 0, buf.length, 0);
    for (let i = 0; i < bytesRead; i++) if (buf[i] !== 0) { headReadyCache.set(key, true); return true; }
  } finally { await fd.close(); }
  return false;
}

function parseRange(header, size) {
  const m = /^bytes=(\d*)-(\d*)$/.exec((header || "").trim());
  if (!m) return null;
  let start = m[1] === "" ? null : parseInt(m[1], 10);
  let end = m[2] === "" ? null : parseInt(m[2], 10);
  if (start === null) { start = size - (end || 0) - 1; end = size - 1; } // suffix range
  else if (end === null || end >= size) end = size - 1;
  if (start < 0) start = 0;
  if (start >= size) return { invalid: true };
  if (end < start) return { invalid: true }; // end < start : insatisfiable (sinon Content-Length negatif -> 206 nu)
  return { start, end: Math.min(end, size - 1) };
}

async function handleStream(req, res, hash, sp) {
  let disk;
  try {
    ({ disk } = await resolveStreamFile(hash));
  } catch (e) {
    return sendJson(res, e.code === 404 ? 404 : 500, { error: e.message || "resolution fichier impossible", hash });
  }
  if (sp && sp.get("tc") === "1") return handleTranscode(req, res, hash, disk, sp);
  if (sp && sp.get("rmx") === "1") return handleRemux(req, res, hash, disk, sp);
  // Filet sans flag (acces manuel, ancien onglet) : decision cote serveur.
  // codecInfo est cache (data/codecs.json) -> cout negligeable ; probe KO -> direct play.
  try {
    const info = await codecInfo(hash, disk);
    const dm = decideMode(info, req.headers["user-agent"] || "", sp.get("atrk")); // X.6 : atrk transmis au filet
    if (dm === "remux") return handleRemux(req, res, hash, disk, sp);
    if (dm === "transcode") return handleTranscode(req, res, hash, disk, sp);
  } catch { /* probe KO -> filet direct play */ }
  const st = await fsp.stat(disk);
  const size = st.size;
  // chantier S bis : requete demarrant a l'octet 0 + tete en zeros -> 503 au lieu
  // d'un 206 + zeros (MediaError Chrome + retries epuises). Le handler erreur du
  // player retente ; le gate /api/torrent ne laisse passer startStream que si la
  // tete est deja verifiee — ici c'est le filet de securite.
  const fromStart = !req.headers.range || /^bytes=0-/i.test(req.headers.range);
  if (fromStart && !(await headReady(hash, disk))) {
    res.writeHead(503, { "Content-Length": 0, "Retry-After": "5", "Cache-Control": "no-store" });
    res.end();
    return;
  }
  const mime = /\.mkv$/i.test(disk) ? "video/x-matroska"
    : /\.mp4$/i.test(disk) ? "video/mp4"
    : "application/octet-stream";
  const range = parseRange(req.headers.range, size);
  if (!range) {
    res.writeHead(200, { "Content-Length": size, "Content-Type": mime, "Accept-Ranges": "bytes", "Cache-Control": "no-store" });
    if (size > 0) fs.createReadStream(disk, { start: 0, end: size - 1 }).pipe(res);
    else res.end();
    return;
  }
  if (range.invalid) {
    res.writeHead(416, { "Content-Range": `bytes */${size}`, "Cache-Control": "no-store" });
    res.end();
    return;
  }
  const { start, end } = range;
  res.writeHead(206, {
    "Content-Length": end - start + 1,
    "Content-Type": mime,
    "Content-Range": `bytes ${start}-${end}/${size}`,
    "Accept-Ranges": "bytes",
    "Cache-Control": "no-store",
  });
  fs.createReadStream(disk, { start, end }).pipe(res);
}

/* ---------------- transcode (Phase H) ---------------- */
// ffprobe -> codecs + duree; cache par hash (invalide si la taille du fichier change).
// Direct play si video h264/av1 ET audio aac/mp3/opus, sinon transcode NVENC -> fMP4.
const CODECS_FILE = path.join(ROOT, "data", "codecs.json");
const DIRECT_V = /^(h264|av1)$/i;
const DIRECT_A = /^(aac|mp3|opus)$/i;
// --- chantier X.6 : piste audio choisie dans le player (query atrk=N) ------
// pickAidx(info, atrkRaw) -> { aidx, fr } : index de piste audio valide dans
// tracks[] (index dans les flux audio = index -map 0:a:N) ; sinon FR (tag
// fre/fra) sinon piste 0. atrkRaw : string|null (sp.get) -> null/"" = auto.
function pickAidx(info, atrkRaw) {
  const tracks = info.tracks || [];
  const n = Number(atrkRaw);
  if (atrkRaw !== null && atrkRaw !== undefined && atrkRaw !== "" && Number.isInteger(n) && n >= 0 && n < tracks.length) {
    return { aidx: n, fr: /^(fre|fra)$/i.test(String(tracks[n].lang || "")) };
  }
  const frTrk = tracks.find((t) => /^(fre|fra)$/i.test(t.lang || ""));
  return { aidx: frTrk ? frTrk.i : 0, fr: !!frTrk };
}

// --- chantier X.4 bis / Z.5b / X.6 : decision du mode de lecture -----------
// decideMode(info, ua, atrkRaw) -> "direct" | "remux" | "transcode" (ordre :
//  1. HDR (PQ) + Firefox -> transcode : FF ne tone-map pas PQ->SDR (image
//     delavee vs VLC/Chrome) ; Chrome/VLC tone-mapent, direct play OK.
//  2. codec pas direct-play -> transcode.
//  3. atrk valide (X.6) : piste 0 -> direct (le navigateur lit la piste 0),
//     piste != 0 -> remux (sortie mono-piste -map 0:a:<atrk>).
//  4. direct-play + multi-audio avec FR hors piste 0 -> remux : le player ne
//     choisit pas la piste (audioTracks non expose sur <video src> fichier),
//     -map 0:v:0 -map 0:a:<fr> -c copy -> fMP4, piste FR unique garantie.
//     Valide 14/12 : opus->fMP4 en copy OK, tags HDR preserves.
//  5. sinon -> direct (fichier servi tel quel).
function decideMode(info, ua, atrkRaw) {
  const hdr = /^(pq|smpte2084)$/i.test(info.trc || "");
  if (hdr && /firefox/i.test(ua || "")) return "transcode";
  if (!DIRECT_V.test(info.v || "") || !DIRECT_A.test(info.a || "")) return "transcode";
  const tracks = info.tracks || [];
  const n = Number(atrkRaw);
  if (atrkRaw !== null && atrkRaw !== undefined && atrkRaw !== "" && Number.isInteger(n) && n >= 0 && n < tracks.length) {
    return n === 0 ? "direct" : "remux";
  }
  if (tracks.length >= 2) {
    const fr = tracks.find((t) => /^(fre|fra)$/i.test(t.lang || ""));
    if (fr && fr.i !== 0) return "remux";
  }
  return "direct";
}
let codecsCache = null;
const activeTC = new Map(); // hash -> processus ffmpeg (tue avant deleteFiles : il verrouille le fichier)

function loadCodecs() {
  if (!codecsCache) {
    try { codecsCache = JSON.parse(fs.readFileSync(CODECS_FILE, "utf8")); } catch { codecsCache = {}; }
  }
  return codecsCache;
}

function probeFile(disk) {
  return new Promise((resolve, reject) => {
    const p = spawn(cfg.ffprobe, ["-v", "error", "-print_format", "json", "-show_format", "-show_streams", disk]);
    let out = "";
    p.stdout.on("data", (c) => { out += c; });
    p.stderr.on("data", () => {});
    p.on("error", reject);
    p.on("close", (code) => {
      if (code !== 0) return reject(new Error("ffprobe code " + code));
      try {
        const j = JSON.parse(out);
        const vs = (j.streams || []).find((s) => s.codec_type === "video");
        const asAll = (j.streams || []).filter((s) => s.codec_type === "audio");
        const as = asAll[0];
        resolve({
          v: (vs && vs.codec_name) || "",
          a: (as && as.codec_name) || "",
          ch: (as && as.channels) || 0,
          lang: (as && as.tags && as.tags.language) || "", // langue de la 1re piste audio (tag MKV, best effort)
          tracks: asAll.map((s, i) => ({ i, codec: s.codec_name || "", ch: s.channels || 0, lang: (s.tags && s.tags.language) || "" })), // X.1 : toutes les pistes audio (index dans les flux audio)
          w: (vs && vs.width) || 0,
          h: (vs && vs.height) || 0,
          trc: (vs && vs.color_transfer) || "",
          duration: Number((j.format && j.format.duration) || 0),
        });
      } catch (e) { reject(e); }
    });
  });
}

async function codecInfo(hash, disk) {
  const st = await fsp.stat(disk);
  const cache = loadCodecs();
  const key = hash + ":" + st.size;
  // Entrees sans "ch", "trc", "lang" ou "tracks" = cache anterieur aux fixes -> re-sonder.
  if (cache[hash] && cache[hash].key === key && typeof cache[hash].ch === "number" && typeof cache[hash].trc === "string" && typeof cache[hash].lang === "string" && Array.isArray(cache[hash].tracks)) return cache[hash];
  const info = await probeFile(disk);
  cache[hash] = Object.assign({ key }, info);
  fsp.writeFile(CODECS_FILE, JSON.stringify(cache, null, 1)).catch(() => {});
  return cache[hash];
}

// Transcode NVENC -> fMP4 chunked sur stdout; kill ffmpeg a la deconnexion client.
// -pix_fmt nv12 (input 10-bit -> NVENC) + -g 48 (GOP 2s -> flush fMP4 incrementnel) = les 2 fixes obligatoires.
// HDR10 (PQ/bt2020) -> SDR : tone-map CPU avant NVENC (zscale+tonemap ; pas de libplacebo dans le build
// essentials). Conditionnel : SDR (Hail Mary, Oppenheimer) -> aucun filtre, zero cout.
// Chantier D (mesures signalstats, Interstellar 30s) : hable/npl=100 gagne — SAT 6.89 (vs 3.45 libplacebo
// spline/bt2390), YMAX max 208 sans clip, YMIN 12 = noirs propres. npl=1000 trop sombre (YAVG 35).
// bt2390 n'existe pas dans le filtre tonemap des essentials (0-6 = none..mobius) -> exit -22 ;
// Z.4 : fallback cable = HDR_TONEMAP=libplacebo -> build full (engines\ffmpeg-full + Vulkan) +
// VF_HDR_LP (chaine identique au test chantier D). Defaut : hable (essentials).
// Z.2 (source HDR synthetique + variantes) : re-validation du classement sur contenu controle.
// Scale 1440p (down) quand la source depasse 1440p : Firefox decodait la 4K H.264 en LOGICIEL
// (~180% CPU, NVDEC 0%) + paging RAM (llama-server 17 Go, 6900 pages/s) -> sacades video, audio intact.
// scale=-2:1440 = /2,25 de pixels a decoder, ecran de lecture 2K max. Fallback : 1440 -> 1080.
// Sources <=1440p (Hail Mary, Oppenheimer) : aucun scale, bitrate 8M inchange.
const VF_HDR = (down) => "zscale=transfer=linear:npl=100,format=gbrpf32le,tonemap=tonemap=hable:desat=0,zscale=t=bt709:m=bt709:p=bt709:r=tv" + (down ? ",scale=-2:1440" : "") + ",format=yuv420p";
// Z.4 : chaine du fallback libplacebo — pure (pas de zscale : libplacebo ingere le PQ/bt2020 seul,
// comme au chantier D), scale 1440p + yuv420p en sortie comme la chaine hable.
const VF_HDR_LP = (down) => "libplacebo=tonemapping=bt.2390" + (down ? ",scale=-2:1440" : "") + ",format=yuv420p";
async function handleTranscode(req, res, hash, disk, sp) {
  const ss = Math.max(0, Math.floor(Number(sp.get("ss")) || 0));
  let info;
  try { info = await codecInfo(hash, disk); }
  catch (e) { info = { v: "", a: "", ch: 0, w: 0, h: 0, trc: "", duration: 0, tracks: [] }; log("TC probe KO", hash.slice(0, 8), e.message); }
  const down = info.h > 1440; // 4K -> 1440p : decharge le decodage logiciel du navigateur
  const br = down ? 16 : 8;   // Mbit/s (1440p scalee vs <=1440p)
  const hdr = /^(pq|smpte2084)$/i.test(info.trc || "");
  // Z.4 : fallback libplacebo si HDR_TONEMAP=libplacebo ET build full present ; sinon hable.
  const lp = hdr && cfg.hdrTonemap === "libplacebo" && fs.existsSync(cfg.ffmpegFull);
  if (hdr && cfg.hdrTonemap === "libplacebo" && !lp) log("TC HDR : libplacebo demande mais build full absent -> repli hable");
  // X.2/X.6 : piste choisie par le player (?atrk=N) sinon FR auto (tag fre/fra) sinon piste 1.
  const pick = pickAidx(info, sp.get("atrk"));
  const aidx = pick.aidx;
  const ach = (info.tracks && info.tracks[aidx] && info.tracks[aidx].ch) || info.ch;
  const args = ["-hide_banner", "-loglevel", "error"];
  if (ss > 0) args.push("-ss", String(ss));
  args.push(
    "-i", disk, "-map", "0:v:0", "-map", "0:a:" + aidx,
    "-c:v", "h264_nvenc", "-preset", "p5", "-tune", "ll", "-rc", "vbr",
    "-b:v", br + "M", "-maxrate", Math.round(br * 1.5) + "M", "-bufsize", br * 2 + "M",
    "-pix_fmt", "nv12", "-g", "48"
  );
  if (hdr) {
    args.push("-vf", lp ? VF_HDR_LP(down) : VF_HDR(down), "-color_primaries", "bt709", "-color_trc", "bt709", "-colorspace", "bt709", "-color_range", "tv"); // Z.5a : range limited explicite (sans ca, le client lit du limited en full = noirs releves)
    log("TC HDR tonemap", lp ? "libplacebo bt.2390" : "hable npl=100", info.trc, "-> bt709", down ? "+ scale 1440p" : "");
  } else if (down) {
    args.push("-vf", "scale=-2:1440", "-color_primaries", "bt709", "-color_trc", "bt709", "-colorspace", "bt709", "-color_range", "tv"); // Z.5a : SDR scalee -> tags bt709 + range tv
    log("TC scale 1440p", info.w + "x" + info.h, "-> 2560x1440");
  }
  args.push(
    "-c:a", "aac", "-b:a", "320k"
  );
  // Bug Chromium : AAC 8 canaux (7.1) en fMP4 -> "audio decoder initialization failed" (MediaError 4).
  // Downmix 7.1 -> 5.1 seulement si la source depasse 6 canaux (Hail Mary 5.1 reste intact).
  if (ach > 6) { args.push("-ac", "6"); log("TC downmix audio", ach + "ch -> 5.1"); }
  args.push("-f", "mp4", "-movflags", "+frag_keyframe+separate_moof+empty_moov", "pipe:1");
  log("TC", hash.slice(0, 8), "ss=" + ss, br + "M", (info.v || "?") + "/" + (info.a || "?"), info.w + "x" + info.h, down ? "-> 1440p" : "", "audio=a" + aidx + (pick.fr ? "(fr)" : ""));
  res.writeHead(200, { "Content-Type": "video/mp4", "Cache-Control": "no-store" });
  const ff = spawn(lp ? cfg.ffmpegFull : cfg.ffmpeg, args, { stdio: ["ignore", "pipe", "pipe"] }); // Z.4 : build full si fallback libplacebo
  activeTC.set(hash, ff);
  ff.stdout.pipe(res);
  // Chantier A : bufferiser stderr (plutot que resume()) pour le logger si ffmpeg echoue.
  let errBuf = "";
  ff.stderr.on("data", (c) => { if (errBuf.length < 8192) errBuf += c; });
  let killed = false;
  const kill = () => { if (!killed) { killed = true; try { ff.kill("SIGKILL"); } catch { /* deja mort */ } } };
  // Chantier C : deconnexion client -> detruire stdout (coupe la backpressure) puis tuer ffmpeg.
  ff.stdout.on("error", () => kill());
  res.on("close", () => { try { ff.stdout.destroy(); } catch { /* deja clos */ } kill(); });
  ff.on("close", (code) => {
    activeTC.delete(hash);
    if (code !== 0) log("TC end", hash.slice(0, 8), "code=" + code, errBuf.trim() || "(stderr vide)");
    else log("TC end", hash.slice(0, 8), "code=0");
    if (!res.writableEnded) res.end();
  });
  ff.on("error", (e) => { activeTC.delete(hash); log("TC err", hash.slice(0, 8), e.message); kill(); if (!res.writableEnded) res.end(); });
}

/* ---------------- remux FR (chantier X.4 bis) ----------------
   Direct play OK mais multi-audio avec FR hors piste 0 : ni Firefox ni Chrome
   ne choisissent la piste (audioTracks non expose sur <video src> fichier,
   que via MSE). -> -map 0:v:0 -map 0:a:<fr> -c:v copy -c:a copy dans fMP4
   fragmente : piste FR unique garantie, video bit a bit (tags HDR preserves,
   valide 14/12), CPU negligeable. Seek = restart ffmpeg avec -ss (comme TC).
   activeTC partage avec le transcode : deleteFiles tue aussi le remux. */
async function handleRemux(req, res, hash, disk, sp) {
  const ss = Math.max(0, Math.floor(Number(sp.get("ss")) || 0));
  let info;
  try { info = await codecInfo(hash, disk); }
  catch (e) { info = { tracks: [] }; log("RMX probe KO", hash.slice(0, 8), e.message); }
  // X.6 : piste choisie par le player (?atrk=N) sinon FR auto sinon piste 1.
  const pick = pickAidx(info, sp.get("atrk"));
  const aidx = pick.aidx;
  const args = ["-hide_banner", "-loglevel", "error"];
  if (ss > 0) args.push("-ss", String(ss));
  args.push(
    "-i", disk, "-map", "0:v:0", "-map", "0:a:" + aidx,
    "-c:v", "copy", "-c:a", "copy",
    "-f", "mp4", "-movflags", "+frag_keyframe+separate_moof+empty_moov", "pipe:1"
  );
  log("RMX", hash.slice(0, 8), "ss=" + ss, "video=copy", "audio=a" + aidx + (pick.fr ? "(fr)" : ""));
  res.writeHead(200, { "Content-Type": "video/mp4", "Cache-Control": "no-store" });
  const ff = spawn(cfg.ffmpeg, args, { stdio: ["ignore", "pipe", "pipe"] });
  activeTC.set(hash, ff);
  ff.stdout.pipe(res);
  let errBuf = "";
  ff.stderr.on("data", (c) => { if (errBuf.length < 8192) errBuf += c; });
  let killed = false;
  const kill = () => { if (!killed) { killed = true; try { ff.kill("SIGKILL"); } catch { /* deja mort */ } } };
  ff.stdout.on("error", () => kill());
  res.on("close", () => { try { ff.stdout.destroy(); } catch { /* deja clos */ } kill(); });
  ff.on("close", (code) => {
    activeTC.delete(hash);
    if (code !== 0) log("RMX end", hash.slice(0, 8), "code=" + code, errBuf.trim() || "(stderr vide)");
    else log("RMX end", hash.slice(0, 8), "code=0");
    if (!res.writableEnded) res.end();
  });
  ff.on("error", (e) => { activeTC.delete(hash); log("RMX err", hash.slice(0, 8), e.message); kill(); if (!res.writableEnded) res.end(); });
}

/* ---------------- batch probe VF (chantier O, demarrage optimiste R) ----------------
   Le client clique "Regarder" sur un release nonague (lang "unk") : il
   envoie le release clique + les 2 autres non tagues (par seeds desc)
   dans body.probe. La route POST /api/torrent/add resout le hash du clique,
   repond TOUT DE SUITE {hash, probeId} et laisse runBatchProbe tourner en
   fond (le player navigue sans attendre — chantier R). runBatchProbe :
   1. garde VPN (une fois) ;
   2. chaque candidat : hash (magnet direct ou lien proxy 302) puis ajout
      qbit en parallele (memes params que l'ajout simple) ;
   3. polling : des que le fichier d'un candidat existe -> probeFile ->
      langue de la 1re piste audio (fre/fra/fr/mul = VF ; eng/en = VO ;
      vide = inconnu) ; budget 90 s par candidat (tick 1,5 s) ;
   4. verdict : gagne = le VF le mieux seme (egalite = ordre du probe, le
      clique passe en premier) ; sinon le mieux seme quelconque (cul-de-
      sac : "haut du panier VO" -> monter en gamme) ;
   5. les perdants sont supprimes (deleteFiles=true, ffmpeg tue d'abord) ;
   6. resultat stocke (probeStore) : {state, hash, title, report} -> le
      player suit via GET /api/probe/result?probeId= et bascule sur le
      gagnant si le clique est un perdant. */
const PROBE_BUDGET_MS = 90000;
const PROBE_TICK_MS = 1500;
// chantier R : resultats des probes en fond (cle = probeId). Les 20 plus
// recents sont conserves (les plus anciens sont evicts).
const probeResults = new Map();
function probeStore(probeId, obj) {
  probeResults.set(probeId, Object.assign({ state: "running" }, obj, { at: Date.now() }));
  if (probeResults.size > 20) probeResults.delete(probeResults.keys().next().value);
}

function probeReport(cands, win) {
  return {
    tested: cands.filter((c) => c.verdict === "vf" || c.verdict === "vo" || c.verdict === "unk").length,
    kept: win ? 1 : 0,
    keptVerdict: win ? win.verdict : "",
    deleted: cands.filter((c) => c.added && c.hash && c.verdict !== "dup" && c !== win).length,
    timeouts: cands.filter((c) => c.verdict === "timeout").length,
  };
}

async function runBatchProbe(body, probeId) {
  const t0 = Date.now();
  const cands = (Array.isArray(body.probe) ? body.probe : []).slice(0, 3).map((c, i) => ({
    i,
    magnet: String((c && c.magnet) || "").trim(),
    link: String((c && c.link) || "").trim(),
    title: String((c && c.title) || "").trim(),
    seeders: Number(c && c.seeders) || 0,
    hash: "", added: false, verdict: null, // verdict : null = en attente, puis vf|vo|unk|timeout
  }));
  // 1. garde VPN (une seule fois pour tout le batch)
  const guard = await vpnGuard();
  if (!guard.ok) {
    log("PROBE-KO", "(garde VPN)", "IP sortante " + (guard.ip || "?"));
    probeStore(probeId, { state: "error", error: "garde VPN : IP sortante != VPN (" + (guard.ip || "?") + ")" });
    return;
  }
  await fsp.mkdir(cfg.downloads, { recursive: true });
  // hashes deja dans qbit avant l'ajout (resolution des ajouts par lien)
  const before = new Set();
  try {
    const arr = (await qbt("GET", "/api/v2/torrents/info?category=netflix")).json;
    if (Array.isArray(arr)) for (const t of arr) before.add(String(t.infohash_v1 || t.infohash_v2 || "").toLowerCase());
  } catch { /* ignore */ }
  // 2. hash + ajout en parallele (idempotent : 409 = deja present)
  await Promise.allSettled(cands.map(async (c) => {
    try {
      // chantier AA.3 : magnet/link invalide -> unk (ni fetch ni ajout arbitraire)
      if (c.magnet && !validMagnet(c.magnet)) { c.verdict = "unk"; return; }
      if (!c.magnet && c.link && !validLink(c.link)) { c.verdict = "unk"; return; }
      let useMagnet = c.magnet;
      if (c.magnet) {
        c.hash = hashFromMagnet(c.magnet); // vide si magnet sans hash : qbit resout, polling nom
      } else if (c.link) {
        try {
          const rr = await fetch(c.link, { redirect: "manual" });
          const loc = rr.headers.get("location") || "";
          if (/^magnet:/i.test(loc)) { c.hash = hashFromMagnet(loc); useMagnet = loc; }
        } catch { /* lien pas un magnet : ajout par lien + polling nom */ }
      }
      if (!c.hash && !c.link && !c.magnet) return; // rien a ajouter
      if (c.hash) {
        const info = await qbt("GET", `/api/v2/torrents/info?hashes=${c.hash}`);
        try {
          const arr = JSON.parse(info.text);
          if (Array.isArray(arr) && arr.length > 0) { c.added = true; log("PROBE", c.hash, c.title, "(deja present)"); return; }
        } catch { /* ignore */ }
      }
      const r = await qbt("POST", "/api/v2/torrents/add", {
        form: {
          urls: useMagnet || c.link,
          savepath: cfg.downloads,
          sequentialDownload: "true",
          // V.5 (2026-12-16) : firstLastPiecePrio retire ici aussi (chemin PROBE,
          // meme add que le chemin download). La sonde lit la tete du fichier (la
          // langue vit dans l'entete mkv, au debut) ; avec le flag le picker
          // complete d'autres pieces avant de demander la piece 0 -> tete plus
          // lente a ecrire. sequentialDownload seul la demande a +5s.
          autoTMM: "false",
          category: "netflix",
        },
      });
      let added = null;
      try { added = JSON.parse(r.text); } catch { /* texte brut */ }
      const ok = (r.status === 200 || r.status === 202) && (!added || added.success_count > 0 || (added.added_torrent_ids || []).length > 0 || (added.pending_count || 0) > 0);
      if (ok) { c.added = true; log("PROBE", c.hash || "(lien)", c.title); }
      else if (r.status === 409) {
        // doublon : deja dans qbit -> marque ajoute (le polling nom resout le hash si besoin)
        c.added = true;
        if (c.hash) {
          const info = await qbt("GET", `/api/v2/torrents/info?hashes=${c.hash}`);
          try {
            const arr = JSON.parse(info.text);
            if (Array.isArray(arr) && arr.length > 0) log("PROBE", c.hash, c.title, "(deja present)");
          } catch { /* ignore */ }
        } else log("PROBE", "(lien)", c.title, "(deja present, hash inconnu)");
      } else log("PROBE-KO", c.hash || "(lien)", c.title, "add refuse " + r.status);
    } catch (e) { log("PROBE-ERR", c.title, e.message); }
  }));
  // 2bis. dedup par hash : deux releases peuvent pointer le meme torrent
  // (ex. une ligne avec infoHash, une autre magnet-only -> cles client
  // differentes). On garde le premier (ordre du probe = le clique d'abord) ;
  // les doublons sont marques "dup" et ignores ensuite — sinon le perdant
  // supprimerait le torrent du gagne (memes hash !).
  const seenH = new Set();
  for (const c of cands) {
    if (!c.hash) continue;
    if (seenH.has(c.hash)) c.verdict = "dup";
    else seenH.add(c.hash);
  }
  // 3. polling : resolution des hashes restants (ajouts par lien) + probe des fichiers
  const deadline = Date.now() + PROBE_BUDGET_MS;
  while (Date.now() < deadline) {
    // a. hashes manquants (ajout par lien) : match par nom dans category netflix
    const missing = cands.filter((c) => c.added && !c.hash);
    if (missing.length) {
      try {
        const arr = (await qbt("GET", "/api/v2/torrents/info?category=netflix")).json;
        if (Array.isArray(arr)) {
          for (const c of missing) {
            const nw = arr.find((t) => {
              const h = String(t.infohash_v1 || t.infohash_v2 || "").toLowerCase();
              return h && !before.has(h) && t.name === c.title;
            });
            if (nw) c.hash = String(nw.infohash_v1 || nw.infohash_v2 || "").toLowerCase();
          }
        }
      } catch { /* retry au prochain tick */ }
    }
    // b. probe des candidats dont le hash est connu et pas encore verdictes.
    //    Garde : le torrent doit etre connu de qbit (metadonnees resolues) —
    //    sinon resolveStreamFile retomberait sur walkLargestVideo(downloads)
    //    et pourrait sonder le fichier d'un AUTRE candidat du batch.
    for (const c of cands) {
      if (!c.added || !c.hash || c.verdict !== null) continue;
      try {
        const infoR = await qbt("GET", `/api/v2/torrents/info?hashes=${c.hash}`);
        const known = JSON.parse(infoR.text);
        if (!Array.isArray(known) || !known.length) continue; // metadonnees pas encore resolues
        const { disk } = await resolveStreamFile(c.hash);
        const info = await probeFile(disk);
        const l = String(info.lang || "").toLowerCase();
        c.verdict = /^(fre|fra|fr|mul|multi)/.test(l) ? "vf" : /^(eng|en|anglais)/.test(l) ? "vo" : "unk";
        log("PROBE", c.hash, c.title, "-> " + c.verdict + " (lang=" + (info.lang || "?") + ")");
      } catch { /* fichier pas encore ecrit -> retry au prochain tick */ }
    }
    if (cands.every((c) => !c.added || c.verdict !== null)) break; // tout decide
    await sleep(PROBE_TICK_MS);
  }
  for (const c of cands) if (c.verdict === null) c.verdict = "timeout";
  // 4. verdict : gagne = VF le mieux seme (egalite = ordre du probe), sinon le mieux seme
  const added = cands.filter((c) => c.added);
  let win = null;
  if (added.length) {
    const vfm = added.filter((c) => c.verdict === "vf");
    const pool = vfm.length ? vfm : added.filter((c) => c.verdict !== "dup");
    win = pool.slice().sort((a, b) => (b.seeders - a.seeders) || (a.i - b.i))[0];
  }
  if (!win) {
    log("PROBE", "(aucun gagnant)", cands.map((c) => c.verdict).join(","));
    probeStore(probeId, { state: "done", hash: "", title: String(body.title || ""), report: probeReport(cands, null) });
    return;
  }
  // 5. suppression des perdants (deleteFiles=true ; ffmpeg tue d'abord s'il tient le fichier)
  //    En parallele : les perdants sont distincts (hashes/fichiers differents).
  //    En serie, 2 gros deleteFiles sur un disque encore charge par le 3e
  //    torrent ajoutaient ~1 min au total — d'ou les perdants qui « mettaient
  //    longtemps » a disparaitre (la sonde de 90 s + la suppression sequentielle).
  await Promise.allSettled(
    added
      .filter((c) => c !== win && c.hash && c.verdict !== "dup")
      .map(async (c) => {
        const ff = activeTC.get(c.hash);
        if (ff) {
          try { ff.kill("SIGKILL"); } catch { /* deja mort */ }
          activeTC.delete(c.hash);
          await sleep(400); // laisse l'OS liberer la poignee
        }
        try {
          const r = await qbt("POST", "/api/v2/torrents/delete", { form: { hashes: c.hash, deleteFiles: "true" } });
          if (r.status === 200) log("PROBE-DEL", c.hash, c.title);
          else log("PROBE-DEL-KO", c.hash, c.title, r.status);
        } catch (e) { log("PROBE-DEL-ERR", c.hash, e.message); }
      })
  );
  // 6. resultat stocke : le player suit via /api/probe/result et bascule
  //    sur le gagnant si le clique est un perdant (sinon rapport en toast)
  const report = probeReport(cands, win);
  log("PROBE", win.hash, win.title, "gagnant (" + win.verdict + ") — " + report.tested + " testes, " + report.deleted + " supprimes — " + Math.round((Date.now() - t0) / 1000) + " s");
  probeStore(probeId, { state: "done", hash: win.hash, title: win.title || body.title || "", report });
}

/* ---------------- static ---------------- */
const MIME = {
  ".html": "text/html; charset=utf-8", ".css": "text/css; charset=utf-8",
  ".js": "text/javascript; charset=utf-8", ".json": "application/json",
  ".svg": "image/svg+xml", ".png": "image/png", ".jpg": "image/jpeg",
  ".ico": "image/x-icon", ".woff2": "font/woff2",
};

async function serveStatic(res, rel) {
  const file = path.join(cfg.publicDir, rel);
  if (!file.startsWith(cfg.publicDir)) return false;
  let st;
  try { st = await fsp.stat(file); } catch { return false; }
  if (!st.isFile()) return false;
  const b = await fsp.readFile(file);
  res.writeHead(200, { "Content-Type": MIME[path.extname(file).toLowerCase()] || "application/octet-stream", "Content-Length": b.length, "Cache-Control": "no-store" });
  res.end(b);
  return true;
}

const PLACEHOLDER = `<!doctype html><meta charset="utf-8"><title>Ciné Local</title>
<body style="background:#141414;color:#eee;font-family:sans-serif;padding:40px">
<h1>Ciné Local</h1><p>API operationnelle (Phase D). Pages : Phase E.</p>
<p><a style="color:#e50914" href="/api/health">/api/health</a></p></body>`;

/* ---------------- routes ---------------- */
const HASH_RE = "([a-fA-F0-9]{40}|[a-fA-F0-9]{64})";

async function route(req, res, u) {
  const p = u.pathname;
  let m;

  /* ---- chantier AA.2 : garde Host (avant tout) ----
     Host hors allowlist (localhost, 127.0.0.1, [::1] + IPv4 non internes du
     PC, port retire) -> 403. Host absent -> 403. */
  const hostHdr = String(req.headers.host || "").trim().toLowerCase().replace(/:\d+$/, "");
  if (!hostHdr || !HOST_ALLOW.has(hostHdr)) return sendJson(res, 403, { error: "host non autorise" });

  /* ---- chantier AA.1 : HTTP Basic sur toutes les routes sauf /api/health
     (appelee sans identifiant par DEMARRER.bat). N'importe quel username,
     mot de passe compare en temps constant (digests SHA-256). ---- */
  if (cfg.appPass && p !== "/api/health") {
    const mm = /^Basic\s+(.+)$/i.exec(String(req.headers.authorization || ""));
    let pass = "";
    if (mm) {
      try {
        const decoded = Buffer.from(mm[1], "base64").toString("utf8");
        const ix = decoded.indexOf(":");
        pass = ix >= 0 ? decoded.slice(ix + 1) : decoded;
      } catch { pass = ""; }
    }
    const a = createHash("sha256").update(pass).digest();
    const b = createHash("sha256").update(cfg.appPass).digest();
    if (!mm || !timingSafeEqual(a, b)) {
      return sendJson(res, 401, { error: "auth requise" }, { "WWW-Authenticate": 'Basic realm="Ciné Local"' });
    }
  }

  /* ---- chantier AA.2 : garde Origin sur POST (CSRF / cross-origin).
     Origin present et different du Host -> 403 ; Origin absent (curl) -> autorise. ---- */
  if (req.method === "POST") {
    const origin = String(req.headers.origin || "").trim().toLowerCase();
    if (origin) {
      const o = origin.replace(/^https?:\/\//, "").replace(/\/+$/, "").replace(/:\d+$/, "");
      if (o !== hostHdr) return sendJson(res, 403, { error: "origin non autorise" });
    }
  }

  if (req.method === "GET") {
    if (p === "/" || p === "/index.html") {
      if (await serveStatic(res, "index.html")) return;
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
      return res.end(PLACEHOLDER);
    }
    if (p === "/player" || p === "/player.html") {
      if (await serveStatic(res, "player.html")) return;
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
      return res.end(PLACEHOLDER);
    }
    if (p === "/api/health") {
      const [q, j] = await Promise.allSettled([
        qbt("GET", "/api/v2/torrents/info"),
        jfetch(`${cfg.jackettUrl}/`, {}, 8000),
      ]);
      return sendJson(res, 200, {
        ok: q.status === "fulfilled" && q.value.status === 200 && j.status === "fulfilled",
        qbt: q.status === "fulfilled" ? q.value.status : "KO",
        jackett: j.status === "fulfilled" ? j.value.status : "KO",
        downloads: cfg.downloads,
        vpn: { configured: !!cfg.vpnIp, strict: cfg.vpnStrict },
        watch: { state: vpnWatch.state, note: vpnWatch.note, paused: vpnWatch.paused, ip: vpnWatch.ip, repair: { attempts: vpnRepair.attempts, note: vpnRepair.note } },
      });
    }
    if (p === "/api/vpn") {
      let ip = null, err = null, verdict = null;
      try {
        ip = await externalIp();
        verdict = await protonVerdict(ip);
      } catch (e) { err = e.message; }
      const match = !!ip && verdict !== null && verdict.proton;
      return sendJson(res, 200, {
        ip, err, expected: cfg.vpnIp || null, strict: cfg.vpnStrict,
        match, proton: verdict ? verdict.proton : null, note: verdict ? verdict.note : null,
        exits: protonExits.size,
        watch: { state: vpnWatch.state, note: vpnWatch.note, paused: vpnWatch.paused, ip: vpnWatch.ip, at: vpnWatch.at, repair: { attempts: vpnRepair.attempts, note: vpnRepair.note } },
      });
    }
    if (p === "/api/probe/result") {
      // chantier R : issue d'un batch probe lance en fond (state :
      // running | done | error ; hash/title/report quand done)
      const id = u.searchParams.get("probeId") || "";
      const r = probeResults.get(id);
      if (!r) return sendJson(res, 404, { error: "probe inconnu" });
      return sendJson(res, 200, r);
    }
    if (p === "/api/search") {
      const q = (u.searchParams.get("q") || "").trim();
      if (!q) return sendJson(res, 400, { error: "parametre q requis" });
      const raw = await jackettSearch(q);
      const results = normalizeResults(raw);
      if (cfg.tmdbKey) await enrichTmdb(results); // best-effort : n'eteint jamais la recherche
      const indexers = (raw.Indexers || []).map((i) => ({ id: i.ID || i.id, name: i.Name, status: i.Status, error: i.Error || "", count: Number(i.Results) || 0 }));
      return sendJson(res, 200, { query: q, count: results.length, results, indexers, tmdb: cfg.tmdbKey ? "on" : "off" });
    }
    if (p === "/api/torrents") {
      const r = await qbt("GET", "/api/v2/torrents/info", { query: { category: "netflix" } });
      const list = (r.json || []).map((t) => ({
        hash: t.infohash_v1 || t.infohash_v2 || t.infoHashv1 || t.infoHash, name: t.name, size: t.size,
        downloaded: t.downloaded, progress: t.progress, state: t.state,
        savePath: t.save_path, seeders: t.num_seeds, ratio: t.ratio, addedOn: t.added_on,
      }));
      return sendJson(res, 200, { count: list.length, torrents: list });
    }
    if ((m = new RegExp(`^/api/torrent/${HASH_RE}$`).exec(p))) {
      const r = await qbt("GET", "/api/v2/torrents/info", { query: { hashes: m[1] } });
      if (!Array.isArray(r.json) || !r.json.length) return sendJson(res, 404, { error: "torrent inconnu" });
      const t = r.json[0];
      const h = t.infohash_v1 || t.infohash_v2 || t.infoHashv1 || t.infoHash;
      // enrichissement Phase H : transcode ? + duree + codecs (best effort)
      let transcode = null, mode = null, duration = 0, codecs = null, ready = false;
      try {
        const { disk } = await resolveStreamFile(h);
        // chantier S bis : ready = fichier resolvable ET tete deja flushee.
        // Avant : ready=true des la resolvabilite -> le player attaquait /stream
        // sur une tete en zeros (MediaError) pendant que qbit ecrivait la piece 0.
        if (await headReady(h, disk)) {
          ready = true;
          const info = await codecInfo(h, disk);
          codecs = { v: info.v, a: info.a, w: info.w, h: info.h, lang: info.lang, tracks: info.tracks || [] };
          duration = info.duration;
          transcode = !(DIRECT_V.test(info.v) && DIRECT_A.test(info.a));
          mode = decideMode(info, req.headers["user-agent"] || ""); // X.4 bis/Z.5b : direct | remux | transcode (le player envoie rmx=1/tc=1 selon)
        }
      } catch { /* fichier pas encore ecrit -> le player retente au prochain tick */ }
      return sendJson(res, 200, {
        hash: h, name: t.name, size: t.size,
        downloaded: t.downloaded, progress: t.progress, state: t.state,
        savePath: t.save_path, seeders: t.num_seeds, streamUrl: `/stream/${h}`,
        transcode, mode, duration, codecs, ready,
      });
    }
    if ((m = new RegExp(`^/stream/${HASH_RE}$`).exec(p))) {
      return handleStream(req, res, m[1].toLowerCase(), u.searchParams);
    }
    const served = await serveStatic(res, p.slice(1));
    if (served) return;
    return sendJson(res, 404, { error: "not found" });
  }

  if (req.method === "POST") {
    if (p === "/api/torrent/add") {
      // chantier AA.2 : le client envoie toujours du JSON ; le reste -> 415
      // (verifie avant readBody : on ne consomme pas un corps qu'on ne parse pas)
      if (!/^application\/json\s*(;.*)?$/i.test(String(req.headers["content-type"] || ""))) {
        return sendJson(res, 415, { error: "content-type json requis" });
      }
      const body = JSON.parse((await readBody(req)) || "{}");
      // chantier O+R : batch probe VF — le client envoie le release clique +
      // les 2 autres non tagues dans body.probe. Demarrage optimiste : le
      // hash du clique est resolu ici (magnet direct ou 302 proxy), la
      // reponse part immediatement et le player navigue sans attendre ;
      // runBatchProbe continue en fond, son resultat est suivi via
      // GET /api/probe/result?probeId= (le player bascule sur le gagnant
      // si le clique est un perdant).
      if (Array.isArray(body.probe) && body.probe.length) {
        const probeId = crypto.randomUUID();
        let clickedHash = "";
        const c0 = body.probe[0] || {};
        try {
          if (c0.magnet) clickedHash = hashFromMagnet(String(c0.magnet));
          else if (c0.link && validLink(String(c0.link))) { // AA.3 : pas de fetch arbitraire
            const rr = await fetch(String(c0.link), { redirect: "manual" });
            const loc = rr.headers.get("location") || "";
            if (/^magnet:/i.test(loc)) clickedHash = hashFromMagnet(loc);
          }
        } catch { /* hash resolu plus tard par le probe (polling nom) */ }
        probeStore(probeId, { state: "running", clickedHash });
        runBatchProbe(body, probeId).catch((e) => {
          log("PROBE-ERR", "(batch)", (e && e.message) || String(e));
          probeStore(probeId, { state: "error", error: (e && e.message) || "erreur probe" });
        });
        return sendJson(res, 200, { hash: clickedHash, title: String(body.title || c0.title || ""), probe: true, probeId, savePath: cfg.downloads });
      }
      // magnet direct OU lien proxy : world-torrent (Jackett) ne fournit ni
      // MagnetUri ni InfoHash, seulement Link. Ce lien est un 302 -> magnet
      // (pas un .torrent) : on le suit cote serveur pour recuperer le hash.
      const magnet = String(body.magnet || "").trim();
      const link = String(body.link || "").trim();
      if (!magnet && !link) return sendJson(res, 400, { error: "champ magnet ou link requis" });
      // chantier AA.3 : magnet sur une seule ligne (pas de \r\n -> pas
      // d'en-tete injecte), link = origine Jackett uniquement (anti-SSRF)
      if (magnet && !validMagnet(magnet)) return sendJson(res, 400, { error: "magnet ou link invalide" });
      if (link && !validLink(link)) return sendJson(res, 400, { error: "magnet ou link invalide" });
      // 1. garde VPN
      const guard = await vpnGuard();
      if (!guard.ok) return sendJson(res, 403, { error: "garde VPN : IP sortante != VPN", vpn: guard });
      // 2. hash : depuis le magnet direct, OU en suivant la redirection du lien proxy
      let hash = magnet ? hashFromMagnet(magnet) : "";
      if (magnet && !hash) return sendJson(res, 400, { error: "magnet sans hash (xt=urn:btih/btmh)" });
      let useMagnet = magnet; // ce qu'on passe a qbit (magnet resolu ou lien brut)
      if (!hash && link) {
        try {
          const rr = await fetch(link, { redirect: "manual" });
          const loc = rr.headers.get("location") || "";
          if (/^magnet:/i.test(loc)) { hash = hashFromMagnet(loc); useMagnet = loc; }
        } catch { /* lien pas un magnet : ajout par lien + polling */ }
      }
      // 3. idempotence : hash deja dans qbit ? (re-add / doublon) -> retour direct
      if (hash) {
        const info = await qbt("GET", `/api/v2/torrents/info?hashes=${hash}`);
        try {
          const arr = JSON.parse(info.text);
          if (Array.isArray(arr) && arr.length > 0) {
            log("ADD", hash, body.title || "", "(deja present)");
            return sendJson(res, 200, { hash, savePath: cfg.downloads, title: body.title || "", vpn: guard, dup: true });
          }
        } catch { /* ignore */ }
      }
      // 4. ajout qBittorrent
      await fsp.mkdir(cfg.downloads, { recursive: true });
      // hashes deja presents avant un ajout par lien : qbit repond 202 pending
      // (telechargement du .torrent asynchrone) -> le hash est resolu a l'etape 4
      const before = new Set();
      if (!hash) {
        try {
          const arr = (await qbt("GET", "/api/v2/torrents/info?category=netflix")).json;
          if (Array.isArray(arr)) for (const t of arr) before.add(String(t.infohash_v1 || t.infohash_v2 || "").toLowerCase());
        } catch { /* ignore */ }
      }
      const r = await qbt("POST", "/api/v2/torrents/add", {
        form: {
          // qBittorrent 5.x : le param s'appelle "urls" (magnets fusionne dedans, cf. torrentscontroller.cpp)
          urls: useMagnet || link,
          savepath: cfg.downloads,
          sequentialDownload: "true",
          // V.5 A/B du 2026-12-16 : firstLastPiecePrio RETIRE. Mesure sur torrent 39 Go en
          // download vivant : tete dispo a +280s avec le flag vs +135s sans. Avec le flag le
          // picker complete 6 pieces avant meme de demander la piece 0 (demandee a +260s) ;
          // sequentialDownload seul la demande a +5s. Le flag faisait perdre 145s a la tete.
          autoTMM: "false",
          category: "netflix",
        },
      });
      // qBittorrent 5.x repond {"added_torrent_ids":[...],"failure_count":N,"pending_count":N,"success_count":N}
      // (attention: /fail/i matcherait "failure_count" -> on parse le JSON)
      let added = null;
      try { added = JSON.parse(r.text); } catch { /* texte brut */ }
      // 202 + pending_count : ajout par lien .torrent en cours de traitement
      let addedOk = (r.status === 200 || r.status === 202) && (!added || added.success_count > 0 || (added.added_torrent_ids || []).length > 0 || (added.pending_count || 0) > 0);
      if (!addedOk && r.status === 409) {
        // doublon : le torrent existe deja -> add idempotent, on verifie sa presence
        if (hash) {
          const info = await qbt("GET", `/api/v2/torrents/info?hashes=${hash}`);
          try {
            const arr = JSON.parse(info.text);
            if (Array.isArray(arr) && arr.length > 0) addedOk = true;
          } catch { /* ignore */ }
        } else {
          addedOk = true; // lien sans hash : verification a l'etape 4 (match par nom)
        }
      }
      if (!addedOk) {
        return sendJson(res, 502, { error: "qBittorrent add refuse", status: r.status, body: r.text });
      }
      // 5. sans hash (lien .torrent reel, pas un magnet) : resolution par polling
      //    (le player en a besoin pour streamer)
      if (!hash) {
        const deadline = Date.now() + 15000;
        while (Date.now() < deadline) {
          await sleep(800);
          try {
            const arr = (await qbt("GET", "/api/v2/torrents/info?category=netflix")).json;
            if (Array.isArray(arr)) {
              const nw = arr.find((t) => {
                const h = String(t.infohash_v1 || t.infohash_v2 || "").toLowerCase();
                return (h && !before.has(h)) || (body.title && t.name === body.title);
              });
              if (nw) { hash = String(nw.infohash_v1 || nw.infohash_v2 || "").toLowerCase(); break; }
            }
          } catch { /* retry au prochain tick */ }
        }
        if (!hash) return sendJson(res, 502, { error: "qBittorrent n'a pas confirme le .torrent (lien)", qbt: r.text });
      }
      log("ADD", hash, body.title || "");
      return sendJson(res, 200, { hash, savePath: cfg.downloads, title: body.title || "", vpn: guard, qbt: r.text });
    }
    if ((m = new RegExp(`^/api/torrent/${HASH_RE}/delete$`).exec(p))) {
      const hash = m[1].toLowerCase();
      const ff = activeTC.get(hash); // ffmpeg tient le fichier en lecture -> on le tue avant deleteFiles
      if (ff) {
        try { ff.kill("SIGKILL"); } catch { /* deja mort */ }
        activeTC.delete(hash);
        await new Promise((r) => setTimeout(r, 400)); // laisse l'OS liberer la poignee
      }
      const r = await qbt("POST", "/api/v2/torrents/delete", { form: { hashes: hash, deleteFiles: "true" } });
      if (r.status !== 200) return sendJson(res, 502, { error: "qBittorrent delete refuse", status: r.status, body: r.text });
      log("DEL", hash);
      return sendJson(res, 200, { ok: true, hash, deleteFiles: true });
    }
    return sendJson(res, 404, { error: "not found" });
  }

  return sendJson(res, 405, { error: "method not allowed" });
}

/* ---------------- serveur ---------------- */
const server = http.createServer(async (req, res) => {
  // chantier AA.5 : new URL peut lever (cible absolute-form avec port
  // invalide, Host malforme) — hors du try ci-dessous ca tuerait le
  // serveur. Attrape ici -> 400, le serveur survit.
  let u;
  try {
    u = new URL(req.url, `http://${req.headers.host || "localhost"}`);
  } catch {
    log("ERR", req.method, req.url, "url invalide");
    return sendJson(res, 400, { error: "url invalide" });
  }
  try {
    await route(req, res, u);
  } catch (e) {
    log("ERR", req.method, req.url, e.message);
    if (!res.headersSent) {
      // e.code est une chaine ("ENOENT") pour les erreurs fs -> mapper vers un statut HTTP valide
      const code = e.code === "ENOENT" ? 404 : (Number.isInteger(e.status) ? e.status : 500);
      sendJson(res, code, { error: e.message });
    } else res.end();
  }
  res.on("finish", () => log(req.method, u.pathname, res.statusCode));
});

// Rafraichit la liste des exits Proton au demarrage (cache 24h) puis toutes les 6h
setInterval(() => { refreshExitList().catch(() => {}); }, 6 * 3600 * 1000).unref();

// Watchdog mid-session : toutes les 3 min (le tick decide lui-meme s'il y a
// des torrents a proteger ; 1er tick 20 s apres le listen, cf. plus bas)
setInterval(() => { vpnWatchTick().catch(() => {}); }, VPN_WATCH_MS).unref();

Promise.all([
  fsp.mkdir(cfg.downloads, { recursive: true }),
  refreshExitList().catch(() => {}),
  tmdbLoadCache(),
]).then(() => {
  // chantier AA.1 : sans APP_PASS -> loopback uniquement (exposer le LAN
  // exige un mot de passe)
  const bindHost = cfg.appPass ? "0.0.0.0" : "127.0.0.1";
  server.listen(cfg.appPort, bindHost, () => {
    log(`Ciné Local app sur http://${bindHost}:${cfg.appPort}`);
    log(`  auth        : ${cfg.appPass ? "Basic (APP_PASS requis)" : "off (loopback only)"}`);
    log(`  qBittorrent : ${cfg.qbtUrl}`);
    log(`  Jackett     : ${cfg.jackettUrl}`);
    log(`  downloads   : ${cfg.downloads}`);
    log(`  VPN guard   : ${cfg.vpnIp || "(desactivee)"} strict=${cfg.vpnStrict}`);
    log(`  TMDB        : ${cfg.tmdbKey ? "on (affiches)" : "off (cle absente)"} cache=${Object.keys(tmdbCache).length} entree(s)`);
    log(`  watchdog    : mid-session toutes les ${VPN_WATCH_MS / 60000} min (kill switch Proton OFF)`);
    setTimeout(() => { vpnWatchTick().catch(() => {}); }, 20000).unref(); // 1er tick
  });
});