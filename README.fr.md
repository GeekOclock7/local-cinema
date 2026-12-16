# Ciné Local

[🇬🇧 English](README.md) · 🇫🇷 Français

Application **100 % portable** pour chercher un film en torrent, le **streamer
pendant le téléchargement**, puis le **supprimer en fin de film** — le tout
depuis le navigateur, sur le réseau local. Zéro installation : tout vit dans
ce dossier (moteurs, configs, téléchargements).

## Ce que ça fait

- **Recherche** de films via des indexers torrents publics (interface en
  français ou anglais — bouton FR/EN dans l'en-tête).
- **Streaming pendant le download** : lecture directe (MKV/MP4) ou transcodage
  H.264 via ffmpeg, avec seek borné à la portion déjà téléchargée.
- **Nettoyage automatique** : en fin de film, le torrent + les fichiers sont
  supprimés de qBittorrent.
- **Garde anti-IP (optionnel)** : si tu utilises un VPN (Proton), l'ajout de
  torrent est refusé tant que l'IP sortante n'est pas Proton — protection
  contre les déconnexions du tunnel. **Sans VPN, tout fonctionne quand même.**
- Affiches + synopsis via TMDB (optionnel, clé gratuite).

## Prérequis

- Windows 10/11 64 bits
- ~2 Go d'espace disque libre
- C'est tout — Node, qBittorrent, Jackett, 7-Zip et ffmpeg sont **embarqués**
  dans `engines\`

## Démarrage

Clone le repo (ou **Code → Download ZIP**) dans un dossier, puis :

1. **`SETUP.bat`** (une seule fois) — génère les identifiants qBittorrent, la
   clé API Jackett et le mot de passe de l'app (`APP_PASS`), remplit `.env`,
   puis propose (optionnel) :
   - la clé TMDB (affiches + synopsis) — gratuite sur themoviedb.org →
     compte → Settings → API (Developer API Key ou Read Access Token)
   - l'IP VPN Proton (garde anti-IP) — vide = garde désactivée
2. **`M1-FIREWALL.bat`** (recommandé, une seule fois) — durcit le pare-feu :
   bloque l'accès réseau local au port **8191** (API interne de FlareSolverr,
   utilisée par le PC local uniquement) et purge les règles mortes. Demande
   admin (UAC).
3. **`DEMARRER.bat`** — lance tout dans l'ordre : VPN (si présent) →
   qBittorrent → Jackett → app.
4. Ouvre **http://localhost:8090** (ou `http://<IP-du-PC>:8090` depuis un
   autre PC du réseau).

**Arrêt total** : `ARRETER.bat`.

> `SETUP.bat` est ré-exécutable à tout moment (régénère les clés). Si
> qBittorrent/Jackett tournent déjà, faire `ARRETER.bat` puis `DEMARRER.bat`.

## URLs

| Service | URL | Rôle |
|---|---|---|
| App | http://localhost:8090 | interface de recherche/lecture |
| qBittorrent | http://localhost:8081 | gestion des torrents (admin / mot de passe généré par SETUP, voir `.env` → `QBT_PASS`) |
| Jackett | http://localhost:9117 | indexers (clé : `.env` → `JACKETT_API_KEY`) |

## Indexers

3 indexers publics sont **déjà configurés** : The Pirate Bay, World-Torrent,
YTS. Pour en ajouter/supprimer : ouvre http://localhost:9117 (UI Jackett),
colle la clé `JACKETT_API_KEY` du `.env`, puis gère les indexers.

## Firewall

Au premier lancement, Windows peut demander autorisation pour **Node.js** et
**qBittorrent** : accepte sur **réseau privé** (ou coche les deux réseaux).
Sinon les autres PC du réseau ne verront pas l'app.

`M1-FIREWALL.bat` complète ça : il bloque en **entrant** le port 8191
(FlareSolverr — seul le PC local s'en sert) et supprime les règles mortes
laissées par d'anciens réglages.

## VPN (optionnel)

Avec un client **Proton VPN** installé : `DEMARRER.bat` le lance, attend le
tunnel (max 90 s) puis continue. La garde anti-IP de l'app vérifie l'IP
sortante avant chaque ajout de torrent (liste des IPs Proton + ASN). Sans
Proton installé ni `VPN_IP` dans `.env` : garde désactivée, tout fonctionne.

## Sécurité

Pensée pour le réseau local, durcie par défaut :

- **Mot de passe (HTTP Basic)** — SETUP génère un `APP_PASS` aléatoire dans
  `.env`. Toutes les routes le réclament ensuite (n'importe quel username, le
  mot de passe fait foi), `/stream` compris ; `/api/health` reste ouvert pour
  les lanceurs. **Sans `APP_PASS`**, l'app n'écoute que sur `127.0.0.1` —
  aucun accès réseau.
- **Gardes Host / Origin** — un `Host` hors allowlist (localhost, 127.0.0.1,
  les IP du PC) est refusé (403) ; un `POST` cross-origin est refusé ;
  `/api/torrent/add` exige `Content-Type: application/json` (415).
- **Validation des entrées torrent** — un `magnet:` doit tenir sur une ligne
  et porter un hash ; un `link` doit viser l'origine Jackett configurée
  (anti-SSRF).
- **qBittorrent** — sa WebUI n'écoute que sur `127.0.0.1`, avec `LocalHostAuth`
  activé ; l'app s'authentifie avec sa clé API.
- **Secrets hors git** — `.env` et les configs Jackett/qBittorrent sont
  gitignorés ; des copies `.example` sans secret sont versionnées, et SETUP
  recrée les vrais fichiers depuis celles-ci sur un clone frais.

### Tests

`app\test\` — tests de non-régression sécurité (`node:test` intégré à Node ;
jsdom est une dépendance de dev, utilisée par le test DOM/XSS) :

```
cd app\test
npm install
npm test
```

25 tests couvrant : auth Basic + bind loopback, gardes Host/Origin/Content-Type,
validation magnet/link, XSS de l'écran de rapport, crash par URL malformée.

## En cas de panne réseau (Proton)

Si Internet est mort **hors LAN** après un arrêt du VPN (reliquat du
kill-switch Proton) : **`FIX-NETWORK.bat`** (demande admin) — purge les
routes NRPT, redémarre DNS/pare-feu et les services Proton. Ensuite, clic
« Connect » dans la GUI Proton.

## Arborescence

```
DEMARRER.bat / ARRETER.bat / SETUP.bat / M1-FIREWALL.bat / FIX-NETWORK.bat
.env                  configuration (rempli par SETUP.bat)
.env.example          modèle sans secret (recréé par SETUP)
app\server.js         serveur app (recherche, stream, cleanup)
app\public\           interface web (index.html, player.html, i18n.js)
app\test\             tests sécurité (node:test + jsdom)
engines\              node, jackett, qbittorrent, 7-zip, ffmpeg
scripts\              m1-fw.ps1 (pare-feu, appelé par M1-FIREWALL.bat)
data\scripts\         setup.js, qbwebui-init.js, stop-all.ps1,
                      vpn-check.ps1, proton-client-path.ps1, fix-network.ps1
data\config\          configs Jackett + qBittorrent (indexers inclus)
data\downloads\       films téléchargés (créé au démarrage)
data\proton-exits.txt IPs de sortie Proton (garde VPN)
```

## Logs

- App : `app\server.log` (et `server.err.log`)
- Jackett : `data\config\jackett\log.txt`
- qBittorrent : `data\config\qbittorrent\qBittorrent\logs\`

## Note technique : Git LFS

4 gros binaires (>100 Mo) sont stockés via **Git LFS** (limite GitHub :
100 Mo/fichier) : `chrome.dll` (FlareSolverr), `ffmpeg.exe` + `ffprobe.exe`
(transcodage principal) et le `ffmpeg.exe` du build full (fallback HDR).
Git for Windows inclut Git LFS — le clone les récupère automatiquement.
Si après un clone l'un de ces fichiers ne fait que quelques octets (un
*pointer*), lance `git lfs install` puis `git lfs pull`.

## Outils & crédits

100 % d'outils **open source** : Node.js, qBittorrent, Jackett, FlareSolverr,
ffmpeg, 7-Zip. Aucune affiliation avec une marque de streaming — les films et
torrents proviennent des indexers publics configurés dans Jackett.