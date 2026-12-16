// Generates WebUI credentials (PBKDF2) + API key and patches qBittorrent.ini.
// Usage: node qbwebui-init.js <qBittorrent.ini> <creds-out.json>
'use strict';
const fs = require('fs');
const crypto = require('crypto');

const iniPath = process.argv[2];
const credsPath = process.argv[3];
if (!iniPath || !credsPath) { console.error('usage: qbwebui-init.js <ini> <creds.json>'); process.exit(1); }

// --- credentials ---
const password = crypto.randomBytes(12).toString('hex');            // 24 hex chars
const salt = crypto.randomBytes(16);                                  // 16-byte salt (4x uint32)
const hash = crypto.pbkdf2Sync(password, salt, 100000, 64, 'sha512'); // HMAC-SHA512, 64 bytes
const passwordHash = salt.toString('base64') + ':' + hash.toString('base64');
const apiKey = 'qbt_' + crypto.randomBytes(14).toString('hex');       // qbt_ + 28 hex = 32 chars (Utils::APIKey::isValid)

// --- patch ini: replace the [WebUI] section ---
const raw = fs.readFileSync(iniPath, 'utf8');
const eol = raw.includes('\r\n') ? '\r\n' : '\n';
const lines = raw.split(/\r?\n/);

// chantier AA.7 : WebUI boucle sur 127.0.0.1 + LocalHostAuth=true.
// L'app (server.js) appelle qBit depuis localhost avec sa clé API
// (Bearer) -> toujours autorisé ; le WebUI n'est plus exposé au LAN.
const webui = [
  '[WebUI]',
  'Enabled=true',
  'Address=127.0.0.1',
  'Port=8081',
  'Username=admin',
  'Password_PBKDF2="@ByteArray(' + passwordHash + ')"',
  'LocalHostAuth=true',
  'APIKey=' + apiKey,
];

const out = [];
let i = 0;
let replaced = false;
while (i < lines.length) {
  const t = lines[i].trim();
  if (t === '[WebUI]') {
    out.push(...webui);
    replaced = true;
    i++;
    while (i < lines.length && !/^\[[^\]]+\]$/.test(lines[i].trim())) i++; // skip old section body
  } else {
    out.push(lines[i]);
    i++;
  }
}
if (!replaced) { out.push('', ...webui); } // [WebUI] absent -> append

fs.writeFileSync(iniPath, out.join(eol), 'utf8');
fs.writeFileSync(credsPath, JSON.stringify({ password, passwordHash, apiKey, iniPath }, null, 2), 'utf8');

console.log('password  = ' + password);
console.log('apiKey    = ' + apiKey);
console.log('hash      = ' + passwordHash.slice(0, 20) + '... (' + passwordHash.length + ' chars)');
console.log('replaced  = ' + replaced);
console.log('ini       = ' + iniPath);
console.log('creds     = ' + credsPath);