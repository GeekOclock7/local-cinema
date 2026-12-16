// Z.2 real (bonus lot 2) : objective comparison of tone-maps on the REAL HDR10 source.
// Adapted from z2-parse.js : same measurement jobs, z2r-* files, and the "source(PQ)"
// reference is read directly from the mkv (-ss/-t segment passed as arguments).
// Usage : node z2r-parse.js <ss> <t>   e.g. : node z2r-parse.js 01:20:00 30
"use strict";
const { spawnSync } = require("child_process");
const path = require("path");
const fs = require("fs");

const D = path.join(process.env.TEMP || "C:\\Users\\aboir\\AppData\\Local\\Temp", "z2r");
const FFE = "D:\\Netflix local\\engines\\tools\\ffmpeg\\ffmpeg.exe";
const SRC = "D:\\Netflix local\\data\\downloads\\Interstellar.2014.2160p.AV1.HDR10.OPUS.5.1-UH.mkv";
const SS = process.argv[2] || "01:20:00";
const T = process.argv[3] || "30";

const jobs = [
  { name: "source(PQ)",   file: SRC, ss: SS, t: T },
  { name: "hable-npl100", file: path.join(D, "z2r-hable.mp4") },
  { name: "mobius",       file: path.join(D, "z2r-mobius.mp4") },
  { name: "reinhard",     file: path.join(D, "z2r-reinhard.mp4") },
  { name: "lp-bt2390",    file: path.join(D, "z2r-lp-bt2390.mp4") },
];

function measure(j) {
  const args = ["-hide_banner"];
  if (j.ss) args.push("-ss", String(j.ss));
  args.push("-i", j.file);
  if (j.t) args.push("-t", String(j.t));
  if (j.map) args.push("-map", "0:v:0");
  args.push("-vf", "signalstats,metadata=print", "-f", "null", "-");
  const r = spawnSync(FFE, args, { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
  if (r.status !== 0) console.error("[" + j.name + "] ffmpeg exit " + r.status + " " + String(r.stderr || "").slice(0, 300));
  return r.stderr || "";
}

function parse(txt) {
  const frames = [];
  let cur = null;
  for (const line of txt.split(/\r?\n/)) {
    let m = line.match(/frame:(\d+)\s+pts/);
    if (m) { cur = { n: +m[1] }; frames.push(cur); continue; }
    m = line.match(/lavfi\.signalstats\.(YMIN|YLOW|YAVG|YHIGH|YMAX|SATAVG)=([-\d.]+)/);
    if (m && cur) cur[m[1]] = parseFloat(m[2]);
  }
  return frames.filter((x) => x.YAVG !== undefined);
}

const mean = (a) => a.reduce((s, v) => s + v, 0) / a.length;
const agg = (f) => ({
  n: f.length,
  yavg: mean(f.map((x) => x.YAVG)),
  ymin: mean(f.map((x) => x.YMIN)),
  yminMin: Math.min(...f.map((x) => x.YMIN)),
  ylow: mean(f.map((x) => x.YLOW)),
  yhigh: mean(f.map((x) => x.YHIGH)),
  ymax: mean(f.map((x) => x.YMAX)),
  ymaxMax: Math.max(...f.map((x) => x.YMAX)),
  clip: f.filter((x) => x.YMAX >= 234).length,
  sat: mean(f.map((x) => x.SATAVG)),
});

const results = {};
for (const j of jobs) {
  if (!fs.existsSync(j.file)) { console.error("MISSING: " + j.file); continue; }
  const t0 = Date.now();
  const frames = parse(measure(j));
  if (!frames.length) { console.error("0 FRAME (invalid file?) : " + j.name); continue; }
  results[j.name] = { a: agg(frames), f0: frames[0], all: frames };
  console.error("measured " + j.name + " : " + frames.length + " frames in " + ((Date.now() - t0) / 1000).toFixed(1) + "s");
}

// Table
const keys = Object.keys(results);
const cols = [
  ["n", "frames"],
  ["yavg", "YAVG avg"],
  ["ymin", "YMIN avg"],
  ["yminMin", "YMIN min"],
  ["ylow", "YLOW avg"],
  ["yhigh", "YHIGH avg"],
  ["ymax", "YMAX avg"],
  ["ymaxMax", "YMAX max"],
  ["clip", "clip>=234"],
  ["sat", "SAT avg"],
];
const w = Math.max(...keys.map((k) => k.length)) + 1;
console.log("");
console.log("segment " + SS + " +" + T + "s");
console.log("".padEnd(w) + cols.map((c) => c[1].padStart(11)).join(""));
for (const k of keys) {
  const row = results[k];
  console.log(k.padEnd(w) + cols.map((c) => (c[0] === "n" || c[0] === "clip" ? String(row.a[c[0]]) : row.a[c[0]].toFixed(2)).padStart(11)).join(""));
}

// Frame 0 (file identity)
console.log("\n-- frame 0 (YMIN/YAVG/YMAX/SAT) --");
for (const k of keys) {
  const f = results[k].f0;
  console.log(k.padEnd(w) + [f.YMIN, f.YAVG.toFixed(2), f.YMAX, f.SATAVG.toFixed(2)].map((v) => String(v).padStart(10)).join(""));
}