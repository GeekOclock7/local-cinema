// ============================================================
//  Cine Local - SETUP.bat (first launch)
//  Zero npm dependency (node builtins only).
//  Steps :
//    (first) fresh clone : .env / qBittorrent.ini / ServerConfig.json
//           recreated from their *.example templates ; APP_PASS
//           (HTTP Basic password of the app) generated once
//    [1/4] qBittorrent : WebUI credentials (PBKDF2) + API key
//          via qbwebui-init.js -> patches the ini + .env
//    [2/4] Jackett     : 32-hex API key -> ServerConfig.json + .env
//    [3/4] TMDB (optional) : poster/synopsis key - paste or skip
//    [4/4] VPN (optional)  : Proton egress IP - paste or skip
//          (empty = VPN guard disabled, the app works without VPN)
//  Then creates data\downloads and prints the recap.
// ============================================================
'use strict';
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const readline = require('readline');
const { execFileSync } = require('child_process');

const ROOT = path.resolve(__dirname, '..', '..');
const ENV_FILE = path.join(ROOT, '.env');
const QBT_INI = path.join(ROOT, 'data', 'config', 'qbittorrent', 'qBittorrent', 'config', 'qBittorrent.ini');
const QBT_INIT = path.join(ROOT, 'data', 'scripts', 'qbwebui-init.js');
const JK_CFG = path.join(ROOT, 'data', 'config', 'jackett', 'ServerConfig.json');
const DOWNLOADS = path.join(ROOT, 'data', 'downloads');
const CREDS_TMP = path.join(ROOT, 'data', 'scripts', '.qbwebui-creds.tmp.json');

function fail(msg) {
  console.error('\nERROR : ' + msg + '\n');
  process.exit(1);
}

// --- .env : replace KEY=value (or append at end of file) ---
function setEnv(updates) {
  let lines = fs.readFileSync(ENV_FILE, 'utf8').split(/\r?\n/);
  for (const [k, v] of Object.entries(updates)) {
    let done = false;
    for (let i = 0; i < lines.length; i++) {
      if (lines[i].indexOf(k + '=') === 0) { lines[i] = k + '=' + v; done = true; break; }
    }
    if (!done) lines.push(k + '=' + v);
  }
  fs.writeFileSync(ENV_FILE, lines.join('\r\n'), 'utf8');
}

// --- fresh clone : recreate the gitignored files from *.example ---
// (the secrets ship as templates ; must run before the checks below,
//  setEnv() reads .env and throws when it is missing)
function ensureFromExample() {
  const pairs = [
    [path.join(ROOT, '.env.example'), ENV_FILE],
    [QBT_INI + '.example', QBT_INI],
    [JK_CFG + '.example', JK_CFG],
  ];
  for (const [example, real] of pairs) {
    if (!fs.existsSync(real) && fs.existsSync(example)) {
      fs.copyFileSync(example, real);
      console.log('      created ' + path.relative(ROOT, real) + ' (from .example)');
    }
  }
}

// --- APP_PASS : HTTP Basic password of app\server.js ---
// Generated once (idempotent : an existing password is never rotated).
function ensureAppPass() {
  const m = fs.readFileSync(ENV_FILE, 'utf8').match(/^APP_PASS=(.*)$/m);
  if (m && m[1].trim() !== '') return;
  setEnv({ APP_PASS: crypto.randomBytes(16).toString('hex') });
  console.log('      -> APP_PASS generated (HTTP Basic password, any username)');
}

async function main() {
  console.log('');
  console.log('  ================================================');
  console.log('    CINE LOCAL - FIRST LAUNCH (SETUP)');
  console.log('  ================================================');
  console.log('');

  // --- fresh clone : materialise gitignored files from *.example ---
  ensureFromExample();

  // --- preliminary checks ---
  if (!fs.existsSync(ENV_FILE)) fail('.env not found : ' + ENV_FILE);
  if (!fs.existsSync(QBT_INI)) fail('qBittorrent.ini not found : ' + QBT_INI);
  if (!fs.existsSync(QBT_INIT)) fail('qbwebui-init.js not found : ' + QBT_INIT);
  if (!fs.existsSync(JK_CFG)) fail('ServerConfig.json not found : ' + JK_CFG);

  // --- app password : HTTP Basic for server.js (once, idempotent) ---
  ensureAppPass();

  // --- [1/4] qBittorrent : WebUI credentials + API key ---
  console.log('[1/4] qBittorrent - generating WebUI credentials');
  let creds;
  try {
    execFileSync(process.execPath, [QBT_INIT, QBT_INI, CREDS_TMP], { stdio: ['ignore', 'inherit', 'inherit'] });
    creds = JSON.parse(fs.readFileSync(CREDS_TMP, 'utf8'));
    fs.unlinkSync(CREDS_TMP);
  } catch (e) {
    fail('qbwebui-init.js failed : ' + (e.message || e));
  }
  setEnv({ QBT_USER: 'admin', QBT_PASS: creds.password, QBT_API_KEY: creds.apiKey });
  console.log('      -> credentials written to .env (user admin)');

  // --- [2/4] Jackett : 32-hex API key ---
  console.log('[2/4] Jackett - generating API key');
  const jkKey = crypto.randomBytes(16).toString('hex'); // 32 hex = Jackett format
  const jkInstanceId = crypto.randomBytes(32).toString('hex'); // 64 hex
  const cfg = JSON.parse(fs.readFileSync(JK_CFG, 'utf8'));
  cfg.APIKey = jkKey;
  cfg.InstanceId = jkInstanceId; // pre-generated : Jackett does not rewrite the file on first launch
  fs.writeFileSync(JK_CFG, JSON.stringify(cfg, null, 2) + '\n', 'utf8');
  setEnv({ JACKETT_API_KEY: jkKey });
  console.log('      -> key written to ServerConfig.json + .env');

  // --- [3/4] TMDB (optional) ---
  // robust readline : received lines are queued and ask()
  // picks from the queue - avoids losing an answer if several lines
  // arrive in the same chunk (stdin pipe) or before the ask().
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  const lineQueue = [];
  let lineWaiter = null;
  rl.on('line', (l) => {
    if (lineWaiter) { const w = lineWaiter; lineWaiter = null; w(l); }
    else lineQueue.push(l);
  });
  rl.on('close', () => { if (lineWaiter) { const w = lineWaiter; lineWaiter = null; w(''); } });
  const ask = (q) => new Promise((res) => {
    if (lineQueue.length) return res(lineQueue.shift());
    process.stdout.write(q);
    lineWaiter = res;
  });
  console.log('[3/4] TMDB - posters + synopsis (optional)');
  console.log('      Free API key : themoviedb.org -> account -> Settings -> API');
  console.log('      (Developer API Key or Read Access Token - both work)');
  const tmdb = (await ask('      TMDB key (empty = skip) : ')).trim();
  if (tmdb) { setEnv({ TMDB_API_KEY: tmdb }); console.log('      -> TMDB configured'); }
  else console.log('      -> skip (the app works without it, search without posters)');

  // --- [4/4] Proton VPN (optional) ---
  console.log('[4/4] Proton VPN (optional)');
  console.log('      Egress IP of the Proton P2P server (IP guard before');
  console.log('      each torrent add). Empty = guard disabled.');
  const vpn = (await ask('      VPN_IP (empty = skip) : ')).trim();
  if (vpn) { setEnv({ VPN_IP: vpn }); console.log('      -> VPN_IP configured'); }
  else console.log('      -> skip (VPN guard disabled)');
  rl.close();

  // --- downloads + recap ---
  fs.mkdirSync(DOWNLOADS, { recursive: true });

  console.log('');
  console.log('  ================================================');
  console.log('   SETUP DONE');
  console.log('');
  console.log('    Next step : DEMARRER.bat');
  console.log('');
  console.log('    Search works out of the box : 4 public indexers');
  console.log('    are already configured (The Pirate Bay,');
  console.log("    World-Torrent, YTS). To add more :");
  console.log('      http://localhost:9117  (Jackett UI)');
  console.log('      API key : .env -> JACKETT_API_KEY');
  console.log('');
  console.log('    App : http://localhost:8090');
  console.log('  ================================================');
  console.log('');
}

main().catch((e) => fail(e.stack || e.message || String(e)));