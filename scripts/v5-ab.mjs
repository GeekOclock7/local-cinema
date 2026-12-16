/* v5-ab.mjs - V.5 : objective A/B of firstLastPiecePrio.
 *
 * The flag is already wired at the 2 add points of server.js (L1117/L1444) - but
 * sequentialDownload=true is ALSO already there, and the U verdict (project U)
 * showed that piece 0 stayed late despite piece_priority=7 (picker bias).
 * This script measures whether the flag makes a REAL difference :
 *
 *   run A : delete (files) -> re-add WITH firstLastPiecePrio=true -> measure
 *   run B : delete (files) -> re-add WITHOUT the flag              -> measure
 *
 * Measurement = same logic as watch-head.mjs : 5 s tick, piece 0 (pieceStates :
 * 0=missing, 1=dl, 2=OK) + file head (first 4 KB non-zero = headReady
 * server.js L729). Stop : head OK or timeout (--timeout, default 600 s/run).
 *
 * Add parameters identical to the server (L1436-1447) except the flag :
 *   savepath + sequentialDownload=true + autoTMM=false + category=netflix.
 * .torrent source : copy of BT_backup\<hash>.torrent BEFORE the 1st delete
 * (qbit removes .torrent + .fastresume on delete).
 * Before each delete : kill the ffmpeg transcode open on the file (otherwise
 * lock -> qbit cannot delete -> the recheck finds piece 0) and wait for the
 * file to actually disappear before re-adding.
 *
 * Default AB order : B benefits from A's peer cache -> conservative bias
 * (advantage to B ; if A wins anyway, it is solid). --order BA reverses.
 *
 * Usage : node v5-ab.mjs <hash> [--timeout <s>] [--order AB|BA]
 *   without hash : auto-detection = first netflix-category torrent.
 * Run it early (live download, BEFORE streaming) : each run starts from zero
 * (deleteFiles=true -> the movie file is erased then re-downloaded).
 */
import fs from "node:fs";
import path from "node:path";
import { execSync } from "node:child_process";

const ROOT = "D:\\Netflix local";
const API = "http://localhost:8081/api/v2";
const BTB = path.join(ROOT, "data", "config", "qbittorrent", "qBittorrent", "data", "BT_backup");
const TMP = path.join(process.env.TEMP || ".", "v5");

/* ---- args ---- */
const args = process.argv.slice(2);
let hash = null, timeoutS = 600, order = "AB";
for (let i = 0; i < args.length; i++) {
  if (args[i] === "--timeout") timeoutS = parseInt(args[++i], 10) || 600;
  else if (args[i] === "--order") order = (args[++i] || "AB").toUpperCase();
  else if (!hash) hash = args[i].toLowerCase();
}
if (order !== "AB" && order !== "BA") { console.error("--order = AB or BA"); process.exit(1); }

/* ---- creds from .env ---- */
function loadEnv() {
  const env = {};
  for (const line of fs.readFileSync(path.join(ROOT, ".env"), "utf8").split(/\r?\n/)) {
    const m = line.match(/^\s*([A-Z_]+)\s*=\s*(.*)\s*$/);
    if (m) env[m[1]] = m[2];
  }
  return env;
}
const env = loadEnv();
const KEY = env.QBT_API_KEY;
if (!KEY) { console.error("QBT_API_KEY not found in .env"); process.exit(1); }
const SAVEPATH = path.resolve(ROOT, env.DOWNLOAD_DIR || "data\\downloads");

const hdrs = { Authorization: "Bearer " + KEY };
const get = async (u) => (await fetch(API + u, { headers: hdrs })).json();
const postForm = async (u, form) => {
  const fd = new FormData();
  for (const [k, v] of Object.entries(form)) fd.append(k, v);
  return fetch(API + u, { method: "POST", headers: hdrs, body: fd });
};

const now = () => new Date().toISOString().slice(11, 19); // HH:MM:SS UTC
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const gb = (b) => (b / 1073741824).toFixed(2) + " GB";

/* ---- head : are the first 4 KB all zero ? (same as watch-head / headReady) ---- */
function headZero(file) {
  let fd;
  try {
    fd = fs.openSync(file, "r");
    const buf = Buffer.alloc(4096);
    const n = fs.readSync(fd, buf, 0, 4096, 0);
    if (n < 4096) return null; // file not created yet / too small
    return buf.every((b) => b === 0);
  } catch { return null; }
  finally { if (fd !== undefined) try { fs.closeSync(fd); } catch {} }
}

/* ---- delete + wait for disappearance (torrent AND file) ----
 * qbit deletes the files ASYNCHRONOUSLY after the delete. If the file is
 * still present at re-add, the recheck finds it : piece 0 already there -> head OK
 * immediately -> false measurement. Hence the active wait for disappearance.
 * (A ffmpeg transcode open on the file even blocks the delete : kill the TC
 * before launching.) */
async function del(h, file) {
  const r = await postForm("/torrents/delete", { hashes: h, deleteFiles: "true" });
  if (r.status !== 200) throw new Error("delete refused (" + r.status + ")");
  for (let i = 0; i < 20; i++) {
    await sleep(500);
    const info = await get("/torrents/info?hashes=" + h);
    if (!Array.isArray(info) || info.length === 0) break;
  }
  if (file) {
    for (let i = 0; i < 60; i++) {
      if (!fs.existsSync(file)) return;
      await sleep(500);
    }
    console.log("  (file still present after 30 s - slow delete or lock)");
  }
}

/* ---- Kill any transcode open on the file ----
 * The player requests the stream as soon as the head becomes OK again : a
 * ffmpeg TC reopens the file between two runs and qbit can no longer delete it.
 * Filter on the command line (not blind taskkill). */
function killTranscode(file) {
  const ps1 = path.join(TMP, "kill-tc.ps1");
  if (!fs.existsSync(ps1)) {
    fs.writeFileSync(ps1, [
      "param([string]$f)",
      "Get-CimInstance Win32_Process -Filter \"Name='ffmpeg.exe'\" |",
      "  Where-Object { $_.CommandLine -like \"*$f*\" } |",
      "  ForEach-Object { Stop-Process -Id $_.ProcessId -Force; $_.ProcessId }",
      "",
    ].join("\r\n"));
  }
  try {
    const out = execSync(
      `powershell -NoProfile -ExecutionPolicy Bypass -File "${ps1}" "${file}"`,
      { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] },
    ).trim();
    if (out) console.log("  transcode killed (pid " + out.replace(/\s+/g, ",") + ")");
  } catch { /* no ffmpeg on this file */ }
}

/* ---- add : server mirror L1436-1447, flag optional ---- */
async function add(torrentPath, withFlag) {
  const fd = new FormData();
  fd.append("torrents", new Blob([fs.readFileSync(torrentPath)], { type: "application/x-bittorrent" }), path.basename(torrentPath));
  fd.append("savepath", SAVEPATH);
  fd.append("sequentialDownload", "true");
  if (withFlag) fd.append("firstLastPiecePrio", "true");
  fd.append("autoTMM", "false");
  fd.append("category", "netflix");
  const r = await fetch(API + "/torrents/add", { method: "POST", headers: hdrs, body: fd });
  const text = await r.text();
  let added = null; try { added = JSON.parse(text); } catch { /* raw text */ }
  const ok = (r.status === 200 || r.status === 202) &&
    (!added || added.success_count > 0 || (added.added_torrent_ids || []).length > 0 || (added.pending_count || 0) > 0);
  if (!ok) throw new Error("add refused (" + r.status + ") : " + text.slice(0, 200));
}

/* ---- file path (largest) ---- */
async function filePath(h) {
  const info = (await get("/torrents/info?hashes=" + h))[0];
  const files = await get("/torrents/files?hash=" + h);
  const f = files.reduce((a, b) => (b.size > a.size ? b : a), files[0]);
  return { file: path.join(info.save_path, f.name), size: info.size, name: info.name };
}

/* ---- measure : 5 s tick until head OK or timeout ---- */
async function measure(h, file, timeoutS, label) {
  const t0 = Date.now();
  const el = () => Math.round((Date.now() - t0) / 1000);
  let p0dl = null, p0done = null, headOk = null;
  console.log(`\n--- run ${label} : 5 s tick (timeout ${timeoutS} s) ---`);
  for (;;) {
    const [info, states] = await Promise.all([
      get("/torrents/info?hashes=" + h),
      get("/torrents/pieceStates?hash=" + h),
    ]);
    const t = info[0];
    if (!t) { console.log(now(), "torrent gone"); break; }
    const p0 = states[0] || 0;
    if (p0 === 1 && p0dl === null) p0dl = el();
    if (p0 === 2 && p0done === null) p0done = el();
    const zero = headZero(file);
    const line = `${String(el()).padStart(4)}s  ${now()}  prog=${(t.progress * 100).toFixed(1).padStart(5)}%  dl=${gb(t.downloaded)}` +
      `  have=${t.pieces_have}  piece0=${p0 === 2 ? "OK" : p0 === 1 ? "dl..." : "-"}  head=${zero === null ? "?" : zero ? "ZEROS" : "OK"}`;
    if (zero === false && headOk === null) {
      headOk = el();
      console.log(line);
      break;
    }
    console.log(line);
    if (el() >= timeoutS) { console.log(`timeout ${timeoutS} s - head never OK`); break; }
    await sleep(5000);
  }
  return { p0dl, p0done, headOk };
}

/* ---- main ---- */
async function main() {
  fs.mkdirSync(TMP, { recursive: true });

  if (!hash) {
    const all = await get("/torrents/info?category=netflix");
    const t = all[0];
    if (!t) { console.error("no torrent in category netflix"); process.exit(1); }
    hash = String(t.infohash_v1 || t.infohash_v2 || "").toLowerCase();
    console.log("auto-detection :", t.name, hash);
  }

  /* copy the .torrent BEFORE the 1st delete (qbit erases it with the .fastresume) */
  const src = path.join(BTB, hash + ".torrent");
  if (!fs.existsSync(src)) {
    console.error("missing " + src);
    console.error("-> add the torrent first (via the server), then relaunch v5-ab.mjs");
    process.exit(1);
  }
  const copy = path.join(TMP, hash + ".torrent");
  fs.copyFileSync(src, copy);
  console.log(".torrent copied :", copy);

  const results = {};
  const runs = order === "AB" ? [["A", true], ["B", false]] : [["B", false], ["A", true]];
  for (let i = 0; i < runs.length; i++) {
    const [label, withFlag] = runs[i];
    console.log(`\n=== run ${label} (${withFlag ? "WITH" : "WITHOUT"} firstLastPiecePrio) ===`);
    const info = await get("/torrents/info?hashes=" + hash);
    if (Array.isArray(info) && info.length > 0) {
      const before = await filePath(hash);
      console.log("delete (files included)...", before.file);
      killTranscode(before.file);
      await del(hash, before.file);
      await sleep(2000); // let qbit release the handles
    }
    await add(copy, withFlag);
    const { file, size, name } = await filePath(hash);
    console.log("torrent :", name, "|", gb(size));
    console.log("file    :", file);
    results[label] = await measure(hash, file, timeoutS, label);
    if (i === 0) { console.log("\ncooldown 15 s before next run..."); await sleep(15000); }
  }

  /* SUMMARY */
  const A = results.A, B = results.B;
  const fmt = (r) => r.headOk !== null
    ? `head OK @ +${r.headOk}s  (piece0 dl @ +${r.p0dl ?? "?"}s, OK @ +${r.p0done ?? "?"}s)`
    : `head NEVER OK in ${timeoutS}s  (piece0 dl @ +${r.p0dl ?? "?"}s)`;
  console.log("\n=== V.5 SUMMARY ===");
  console.log("run A (flag)    :", fmt(A));
  console.log("run B (without) :", fmt(B));
  if (A.headOk !== null && B.headOk !== null) {
    const d = B.headOk - A.headOk;
    console.log(d > 0 ? `=> the flag gains ${d}s`
      : d < 0 ? `=> the flag LOSES ${-d}s (order bias / peer cache)`
        : "=> tie");
  } else if (A.headOk !== null) console.log("=> the flag wins : B never reached the head");
  else if (B.headOk !== null) console.log("=> the flag loses : A never reached the head");
  else console.log("=> no head reached : 0 seeders likely -> measure on a well-seeded torrent");
}

main().catch((e) => { console.error(e); process.exit(1); });