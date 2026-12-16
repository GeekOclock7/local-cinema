"use strict";
/* ============================================================
   Cine Local - i18n FR/EN (partage : index.html + player.html)
   - Dictionnaire { fr, en } + t(cle, vars) : placeholders {x}
   - tr(msg) : messages serveur FR -> EN (inconnu = tel quel)
   - Bouton #langBtn (FR|EN) cable ici si present dans la page
   - Persistance localStorage "cl-lang" (defaut FR)
   - Event "cl:lang" sur window au changement (re-render pages)
   ============================================================ */
(function () {
  const D = {
    fr: {
      /* --- index --- */
      search_ph: "Titre du film…",
      search_btn: "Rechercher",
      idx_detail: "Détail des indexers",
      active_sec: "En cours / à reprendre",
      health_down: "santé : injoignable",
      vpn_configured: "configuré",
      vpn_not_configured: "non configuré",
      health_garde: "garde mid-session",
      health_paused: "⏸ pause",
      health_idle: "✓ (aucun torrent)",
      searching: "Recherche en cours…",
      err_prefix: "erreur",
      results_count: "{n} résultat(s) pour « {q} »",
      dups_hidden: " ({n} doublon(s) masqué(s))",
      shown: "affiché(s)",
      quality: "Qualité",
      lang: "Langue",
      lbl_unk: "INCONNU",
      chip_unk: "Aucune langue annoncée — candidats du test VF automatique",
      chip_vo: "Version originale annoncée (VO/VOST/ANG)",
      watch: "▶ Regarder",
      adding: "Ajout…",
      vf_test: "Test VF…",
      vpn_guard: "Garde VPN : {note} (IP sortante {ip})",
      add_refused: "ajout refusé",
      files: "fichier(s)",
      results: "résultat(s)",
      resume: "Reprendre ▶",
      unit_gb: "Go",
      unit_mb: "Mo",
      unit_kb: "Ko",
      /* --- player --- */
      player_suffix: "Ciné Local",
      top_search: "← Recherche",
      stop_btn: "■ Arrêter & supprimer",
      prep_dl_title: "Préparation du fichier…",
      prep_dl_msg: "qBittorrent écrit les premières pièces du film — la lecture démarrera automatiquement.",
      prep_add_title: "Ajout du torrent…",
      prep_add_msg: "Le torrent est en cours d'ajout à qBittorrent — la préparation du fichier s'affichera ensuite.",
      prep_hint: "💡 Plus le release a de seeders (▲), plus le download est rapide — lance la lecture 2–3 min après l'ajout.",
      bar_pp: "Lecture / Pause",
      bar_fs: "Plein écran",
      hud_dl: "Téléchargement :",
      hud_state: "État :",
      hud_seed: "Seeders :",
      hud_disk: "Disque :",
      hud_mode: "Mode :",
      hud_audio: "Audio :",
      hud_track: "Piste :",
      st_prep: "préparation du fichier…",
      st_metaDL: "métadonnées…",
      st_downloading: "téléchargement",
      st_stalledDL: "pair lent…",
      st_forcingDL: "téléchargement forcé",
      st_pausedDL: "en pause",
      st_queuedDL: "en file",
      st_uploading: "partage",
      st_stalledUP: "partage en pause",
      st_queuedUP: "en file",
      st_forcedUP: "partage forcé",
      report_title: "Test VF automatique",
      report_tested: "{n} candidat{pl} testé{pl} · 1 {kept}",
      report_deleted: " · {n} supprimé{pl}",
      report_timeouts: " · {n} sans réponse",
      kept_vf: "VF gardé",
      kept_vo: "VO gardé (haut du panier)",
      kept_unk: "langue inconnue gardée",
      probe404: "Test VF introuvable",
      probe404_msg: "Le probe n'est plus suivi (serveur redémarré ?).",
      probeerr: "Test VF impossible",
      probeerr_msg: "Le probe n'a pas pu démarrer.",
      probefin: "Test VF terminé",
      probefin_msg: "Aucun candidat n'a pu être ajouté.",
      torrentunk: "Torrent inconnu",
      torrentunk_msg: "Ce hash n'existe pas dans qBittorrent (déjà supprimé ?).",
      removed: "Torrent supprimé",
      removed_msg: "Le film a été retiré de qBittorrent.",
      mode_direct: "lecture directe",
      mode_transcode: "transcode NVENC",
      playfail: "Lecture impossible",
      playfail_msg: "Erreur média code {code}{msg} (mode {mode})",
      dlincomplete: "Téléchargement incomplet",
      dlincomplete_msg: "Le film n'est pas encore entièrement téléchargé. Réessayez dans quelques minutes.",
      done: "Film terminé 🎬",
      done_msg: "Torrent et fichiers supprimés du disque.",
      retry: "Réessayer",
      search_short: "Recherche",
      back_search: "← Retour à la recherche",
      stop_confirm: "Supprimer le torrent et les fichiers du disque ?",
      track_unk: "inconnue",
      toast_vf: "<b>Test VF</b> — lecture immédiate, vérification VF en arrière-plan.",
      toast_close: "Fermer",
    },
    en: {
      /* --- index --- */
      search_ph: "Movie title…",
      search_btn: "Search",
      idx_detail: "Indexer details",
      active_sec: "Active / resume",
      health_down: "health: unreachable",
      vpn_configured: "configured",
      vpn_not_configured: "not configured",
      health_garde: "mid-session guard",
      health_paused: "⏸ paused",
      health_idle: "✓ (no torrent)",
      searching: "Searching…",
      err_prefix: "error",
      results_count: "{n} result(s) for « {q} »",
      dups_hidden: " ({n} duplicate(s) hidden)",
      shown: "shown",
      quality: "Quality",
      lang: "Language",
      lbl_unk: "UNKNOWN",
      chip_unk: "No language announced — candidates for the automatic VF test",
      chip_vo: "Original version announced (VO/VOST/ENG)",
      watch: "▶ Watch",
      adding: "Adding…",
      vf_test: "VF test…",
      vpn_guard: "VPN guard: {note} (egress IP {ip})",
      add_refused: "add refused",
      files: "file(s)",
      results: "result(s)",
      resume: "Resume ▶",
      unit_gb: "GB",
      unit_mb: "MB",
      unit_kb: "KB",
      /* --- player --- */
      player_suffix: "Ciné Local",
      top_search: "← Search",
      stop_btn: "■ Stop & delete",
      prep_dl_title: "Preparing file…",
      prep_dl_msg: "qBittorrent is writing the first pieces of the movie — playback will start automatically.",
      prep_add_title: "Adding torrent…",
      prep_add_msg: "The torrent is being added to qBittorrent — file preparation will show next.",
      prep_hint: "💡 The more seeders (▲) a release has, the faster the download — start playback 2–3 min after adding.",
      bar_pp: "Play / Pause",
      bar_fs: "Fullscreen",
      hud_dl: "Download:",
      hud_state: "State:",
      hud_seed: "Seeders:",
      hud_disk: "Disk:",
      hud_mode: "Mode:",
      hud_audio: "Audio:",
      hud_track: "Track:",
      st_prep: "preparing file…",
      st_metaDL: "metadata…",
      st_downloading: "downloading",
      st_stalledDL: "slow peer…",
      st_forcingDL: "forced download",
      st_pausedDL: "paused",
      st_queuedDL: "queued",
      st_uploading: "seeding",
      st_stalledUP: "seeding paused",
      st_queuedUP: "queued",
      st_forcedUP: "forced seeding",
      report_title: "Automatic VF test",
      report_tested: "{n} candidate{pl} tested · 1 {kept}",
      report_deleted: " · {n} deleted{pl}",
      report_timeouts: " · {n} no response",
      kept_vf: "VF kept",
      kept_vo: "VO kept (top pick)",
      kept_unk: "unknown language kept",
      probe404: "VF test not found",
      probe404_msg: "The probe is no longer tracked (server restarted?).",
      probeerr: "VF test failed",
      probeerr_msg: "The probe could not start.",
      probefin: "VF test finished",
      probefin_msg: "No candidate could be added.",
      torrentunk: "Torrent unknown",
      torrentunk_msg: "This hash does not exist in qBittorrent (already deleted?).",
      removed: "Torrent deleted",
      removed_msg: "The movie was removed from qBittorrent.",
      mode_direct: "direct playback",
      mode_transcode: "NVENC transcode",
      playfail: "Playback failed",
      playfail_msg: "Media error code {code}{msg} (mode {mode})",
      dlincomplete: "Download incomplete",
      dlincomplete_msg: "The movie is not fully downloaded yet. Try again in a few minutes.",
      done: "Movie finished 🎬",
      done_msg: "Torrent and files deleted from disk.",
      retry: "Retry",
      search_short: "Search",
      back_search: "← Back to search",
      stop_confirm: "Delete the torrent and the files from disk?",
      track_unk: "unknown",
      toast_vf: "<b>VF test</b> — instant playback, VF check in the background.",
      toast_close: "Close",
    },
  };

  /* messages serveur (server.js) : correspondance exacte FR -> EN */
  const SRV = {
    "IP Proton attendue": "Expected Proton IP",
    "IP de sortie Proton (liste)": "Proton exit IP (list)",
    "IP Proton (rotation toleree, ASN)": "Proton IP (rotation tolerated, ASN)",
    "IP sortante pas Proton (VPN coupe ?)": "Egress IP not Proton (VPN off?)",
    "VPN_IP non configure (garde desactivee)": "VPN_IP not configured (guard disabled)",
    "resolution fichier impossible": "file resolution failed",
    "probe inconnu": "unknown probe",
    "parametre q requis": "missing q parameter",
    "torrent inconnu": "unknown torrent",
    "erreur probe": "probe error",
    "champ magnet ou link requis": "magnet or link required",
    "magnet ou link invalide": "invalid magnet or link",
    "url invalide": "invalid url",
    "auth requise": "auth required",
    "host non autorise": "host not allowed",
    "origin non autorise": "origin not allowed",
    "content-type json requis": "content-type json required",
    "garde VPN : IP sortante != VPN": "VPN guard: egress IP != VPN",
    "magnet sans hash (xt=urn:btih/btmh)": "magnet without hash (xt=urn:btih/btmh)",
    "qBittorrent add refuse": "qBittorrent add refused",
    "qBittorrent n'a pas confirme le .torrent (lien)": "qBittorrent did not confirm the .torrent (link)",
    "qBittorrent delete refuse": "qBittorrent delete refused",
    "aucun torrent actif": "no active torrent",
    "client Proton introuvable": "Proton client not found",
  };
  /* messages serveur avec partie dynamique : prefixe FR -> EN */
  const SRV_PREFIX = [
    ["watchdog : check impossible : ", "watchdog: check failed: "],
    ["check IP impossible : ", "IP check failed: "],
    ["garde VPN : IP sortante != VPN (", "VPN guard: egress IP != VPN ("],
    ["client relancé (essai ", "client restarted (attempt "],
    ["reparauto épuisée (", "auto-repair exhausted ("],
  ];

  let lang = "fr";
  try { lang = localStorage.getItem("cl-lang") === "en" ? "en" : "fr"; } catch { /* defaut FR */ }

  const CL = {
    get lang() { return lang; },
    t(key, vars) {
      const s = (D[lang] && D[lang][key]) || D.fr[key] || key;
      if (!vars) return s;
      return String(s).replace(/\{(\w+)\}/g, (m, k) => (k in vars ? vars[k] : m));
    },
    tr(msg) {
      if (lang !== "en" || !msg) return msg;
      if (SRV[msg]) return SRV[msg];
      for (const pair of SRV_PREFIX) if (msg.startsWith(pair[0])) return pair[1] + msg.slice(pair[0].length);
      return msg;
    },
    setLang(l) {
      lang = l === "en" ? "en" : "fr";
      try { localStorage.setItem("cl-lang", lang); } catch { /* non persistant */ }
      CL.apply();
      window.dispatchEvent(new CustomEvent("cl:lang"));
    },
    apply() {
      document.documentElement.lang = lang;
      document.querySelectorAll("[data-i18n]").forEach((el) => { el.textContent = CL.t(el.getAttribute("data-i18n")); });
      document.querySelectorAll("[data-i18n-ph]").forEach((el) => { el.placeholder = CL.t(el.getAttribute("data-i18n-ph")); });
      document.querySelectorAll("[data-i18n-title]").forEach((el) => { el.title = CL.t(el.getAttribute("data-i18n-title")); });
      const b = document.getElementById("langBtn");
      if (b) {
        const fr = b.querySelector(".lg-fr"), en = b.querySelector(".lg-en");
        if (fr) fr.classList.toggle("on", lang === "fr");
        if (en) en.classList.toggle("on", lang === "en");
      }
    },
  };
  window.CL = CL;

  /* bouton FR|EN (present dans les 2 pages, avant ce script) */
  const btn = document.getElementById("langBtn");
  if (btn) btn.addEventListener("click", () => CL.setLang(lang === "fr" ? "en" : "fr"));
  CL.apply();
})();