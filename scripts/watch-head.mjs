/* watch-head.mjs - project U : why does the EBML head take ~290 MB to flush ?
 *
 * 5 s tick during the start of a fresh download :
 *   - state of piece 0 via the qbit API (torrents/pieceStates - torrents/pieces
 *     no longer exists in 5.3.1)
 *   - total progress (torrents/info)
 *   - read of the first 4 KB of the file via node fs (shared read, the
 *     qbit lock does not bother Node)
 * Compare the "piece 0 downloaded" vs "head non-null" timestamps :
 *   - piece 0 late  -> H1 (picker priorities)
 *   - piece 0 early but head late -> H2 (qbit write queue)
 *
 * Usage : node watch-head.mjs [hash]
 *   without hash : auto-detection = first netflix-category torrent downloading.
 */
import fs from "node:fs";
import path from "node:path";

const ROOT = "D:\\Netflix local";
const API = "http://localhost:8081/api/v2";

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

const hdrs = { Authorization: "Bearer " + KEY };
const get = async (u) => (await fetch(API + u, { headers: hdrs })).json();

const now = () => new Date().toISOString().slice(11, 19); // HH:MM:SS UTC
const gb = (b) => (b / 1073741824).toFixed(2) + " GB";

/* ---- head : are the first 4 KB all zero ? ---- */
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

async function main() {
  /* hash : argument or auto-detection */
  let hash = process.argv[2];
  if (!hash) {
    const all = await get("/torrents/info?category=netflix");
    const t = all.find((x) => x.progress < 1) || all[0];
    if (!t) { console.error("no torrent in category netflix"); process.exit(1); }
    hash = t.hash;
    console.log("auto-detection :", t.name, hash);
  }

  /* file path (largest) */
  const info0 = (await get("/torrents/info?hashes=" + hash))[0];
  if (!info0) { console.error("unknown hash"); process.exit(1); }
  const files = await get("/torrents/files?hash=" + hash);
  const f = files.reduce((a, b) => (b.size > a.size ? b : a), files[0]);
  const file = path.join(info0.save_path, f.name);
  console.log("file    :", file);
  console.log("size    :", gb(info0.size), "| piece 0 = 32 MB");
  console.log("tick 5 s - Ctrl+C to stop\n");

  let piece0DoneAt = null, piece0DlAt = null, headOkAt = null;
  const t0 = Date.now();

  for (;;) {
    // qbit 5.3.1 : torrents/pieces no longer exists -> torrents/pieceStates?hash=
    // returns an array of states : 0 = missing, 1 = downloading, 2 = downloaded
    const [info, states] = await Promise.all([
      get("/torrents/info?hashes=" + hash),
      get("/torrents/pieceStates?hash=" + hash),
    ]);
    const t = info[0];
    if (!t) { console.log(now(), "torrent gone"); break; }

    const p0 = states[0] || 0;
    const p0dl = p0 === 2;
    const p0ing = p0 === 1;
    if (p0dl && !piece0DoneAt) piece0DoneAt = now();
    if (p0ing && !piece0DlAt) piece0DlAt = now();

    const zero = headZero(file);
    if (zero === false && !headOkAt) headOkAt = now();

    const el = ((Date.now() - t0) / 1000).toFixed(0).padStart(4) + "s";
    const inflight = states.map((s, i) => (s === 1 ? i : -1)).filter((i) => i >= 0);
    console.log(
      `${el}  ${now()}  prog=${(t.progress * 100).toFixed(1).padStart(5)}%  dl=${gb(t.downloaded)}` +
      `  have=${t.pieces_have}  vol=[${inflight.slice(0, 8).join(",")}]` +
      `  piece0=${p0dl ? "OK" : p0ing ? "dl..." : "-"}  head=${zero === null ? "?" : zero ? "ZEROS" : "OK"}`
    );

    if (headOkAt) {
      console.log("\n=== SUMMARY ===");
      console.log("piece 0 seen downloading :", piece0DlAt || "(never seen downloading)");
      console.log("piece 0 done             :", piece0DoneAt || "(never)");
      console.log("head flushed             :", headOkAt);
      console.log(piece0DlAt && headOkAt
        ? (piece0DoneAt && piece0DoneAt < headOkAt
            ? "=> piece 0 done BEFORE the head : H2 (disk write lagging)"
            : "=> piece 0 late : H1 (picker priorities)")
        : "=> piece 0 never observed downloading : H1 likely");
      break;
    }
    if (t.progress >= 1) { console.log("\ndownload finished without the head ever seen ?"); break; }
    await new Promise((r) => setTimeout(r, 5000));
  }
}

main().catch((e) => { console.error(e); process.exit(1); });