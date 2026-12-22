/**
 * Rewrites goals.json with every pool player's Premier League goal count.
 * Runs only in GitHub Actions — never in a visitor's browser, so the numbers
 * on the site can't be tampered with.
 *
 * Reads a FULL published scorer list (every scorer down to one goal) and tallies
 * the pool's 31 players against it. It does not use an API whose free tier
 * returns only the leading scorers: that silently reports everyone below the
 * cut-off as zero, which is the bug this replaced.
 *
 * No API key needed.
 */
import { readFile, writeFile } from "node:fs/promises";

const FREEZE = new Date("2027-01-01T06:00:00Z"); // counting stops at 31 Dec; the 1 Jan run captures it
const UA = "race-to-15 goal tracker (+https://github.com/Its-Ackarax/race-to-15)";

const strip = s => s.normalize("NFD").replace(/\p{Diacritic}/gu, "")
  .toLowerCase().replace(/[^a-z ]/g, " ").replace(/\s+/g, " ").trim();

const fail = msg => { console.error("✗ " + msg); process.exit(1); };

/* ---------- turn HTML into plain lines, one element per line ---------- */
function lines(html){
  return html
    .replace(/<(script|style)[\s\S]*?<\/\1>/gi, " ")
    .replace(/<\/(li|h1|h2|h3|h4|p|tr|div|option)>/gi, "\n")
    .replace(/<\/t[dh]>/gi, "\t")
    .replace(/<br\s*\/?>/gi, "\n")
    .replace(/<[^>]+>/g, "")
    .replace(/&nbsp;/g, " ").replace(/&amp;/g, "&")
    .replace(/&#(\d+);/g, (_, d) => String.fromCharCode(+d))
    .split("\n")
    // Collapse runs of spaces but keep the tabs: they are the cell boundaries.
    .map(l => l.replace(/[^\S\t]+/g, " ").replace(/ *\t */g, "\t").replace(/^\t+|\t+$/g, "").trim())
    .filter(Boolean);
}

/* ---------- source 1: scorers grouped under "N goals" headings ---------- */
function parseGrouped(html){
  const out = [];
  let current = null;
  for (const line of lines(html)) {
    const heading = line.match(/^(\d{1,3})\s+goals?$/i);
    if (heading) { current = +heading[1]; continue; }
    if (current === null) continue;
    // "Erling Haaland (Manchester City)" — a name, then the club in brackets
    const m = line.match(/^([^()]{3,60}?)\s*\(([^()]{2,40})\)$/);
    if (m) out.push({ name: m[1].trim(), club: m[2].trim(), goals: current });
  }
  return out;
}

/* ---------- source 2: a scorer table, goals in the "Scores" column ---------- */
function parseTable(html){
  const out = [];
  for (const row of lines(html)) {
    const c = row.split("\t").map(x => x.trim());
    if (c.length < 8) continue;
    const goals = +c[c.length - 3];              // …| Matches | Scores | 11m | Ratio
    const matches = +c[c.length - 4];
    const name = c[3], club = c[5];
    if (!Number.isInteger(goals) || goals < 1 || goals > 80) continue;
    if (!Number.isInteger(matches)) continue;
    if (!name || !/[a-z]/i.test(name)) continue;
    out.push({ name, club: club || "", goals });
  }
  return out;
}

const SOURCES = [
  { url: "https://www.11v11.com/competitions/premier-league/2027/goal-scorers/", parse: parseGrouped, label: "11v11" },
  { url: "https://www.worldfootball.net/competition/co91/england-premier-league/statistics-goals/", parse: parseTable, label: "worldfootball.net" }
];

// Set R15_SOURCE_URL to try another page first — handy for testing a replacement
// source without editing this file. R15_SOURCE_KIND picks the parser.
if (process.env.R15_SOURCE_URL) {
  SOURCES.unshift({
    url: process.env.R15_SOURCE_URL,
    parse: process.env.R15_SOURCE_KIND === "table" ? parseTable : parseGrouped,
    label: "R15_SOURCE_URL"
  });
}

/* A list is only trusted if it clearly runs all the way down to one goal.
   A truncated leaderboard is exactly what broke this before. */
function complete(list){
  if (list.length < 40) return "only " + list.length + " scorers found";
  if (!list.some(p => p.goals === 1)) return "no one-goal scorers in the list, so it looks truncated";
  if (!list.some(p => p.goals >= 5)) return "no leading scorers, so the list looks wrong";
  return null;
}

/* ---------- go ---------- */
if (new Date() > FREEZE) {
  console.log("Past the 31 December deadline — goals.json is final, leaving it untouched.");
  process.exit(0);
}

const here = p => new URL(p, import.meta.url);
const { players } = JSON.parse(await readFile(here("../players.json")));
const { overrides } = JSON.parse(await readFile(here("../overrides.json")));
const previous = JSON.parse(await readFile(here("../goals.json")));

let list = null, used = null;
for (const s of SOURCES) {
  try {
    const res = await fetch(s.url, { headers: { "User-Agent": UA, "Accept": "text/html" } });
    if (!res.ok) { console.log(`· ${s.label} returned ${res.status}, trying the next source`); continue; }
    const parsed = s.parse(await res.text());
    const bad = complete(parsed);
    if (bad) { console.log(`· ${s.label}: ${bad}, trying the next source`); continue; }
    list = parsed; used = s.label;
    console.log(`· ${s.label}: ${parsed.length} scorers read`);
    break;
  } catch (err) {
    console.log(`· ${s.label} could not be read (${err.message}), trying the next source`);
  }
}
if (!list) fail("no source gave a complete scorer list. Nothing was written — the table is unchanged.");

// Highest tally wins where a name appears more than once (a mid-season transfer
// can list a player twice; the published total is the larger figure).
const byName = new Map();
for (const p of list) {
  const k = strip(p.name);
  if (!byName.has(k) || byName.get(k) < p.goals) byName.set(k, p.goals);
}

const goals = {}, changes = [], warnings = [], scorers = [];
for (const p of players) {
  let found = null;
  for (const alias of [p.full, p.name, ...(p.aliases || [])]) {
    const hit = byName.get(strip(alias));
    if (hit !== undefined) { found = hit; break; }
  }
  const was = previous.goals?.[p.id] ?? 0;
  let now = found ?? 0;   // absent from a complete list genuinely means no goals

  // A player who had goals and now reads zero is the signature of a bad parse or
  // a changed name spelling. Keep the old figure and say so rather than wiping it.
  if (found === null && was >= 2) {
    warnings.push(`${p.name} is not on the published list but had ${was} — kept, check the spelling in players.json`);
    now = was;
  }
  goals[p.id] = now;
  if (now !== was) changes.push(`${p.name}: ${was} → ${now}`);
  if (now > 0) scorers.push(`${p.name} ${now}`);
}

// Your manual corrections always win.
for (const [id, v] of Object.entries(overrides || {})) {
  if (id in goals && Number.isInteger(v)) {
    console.log(`· override — ${id} set to ${v}`);
    goals[id] = v;
  }
}

// Totals climb during a season. A fall means something went wrong upstream.
const before = Object.values(previous.goals || {}).reduce((a, b) => a + b, 0);
const after = Object.values(goals).reduce((a, b) => a + b, 0);
if (after < before && !Object.keys(overrides || {}).length) {
  fail(`total goals fell from ${before} to ${after}. Nothing was written — check the source by hand.`);
}

await writeFile(here("../goals.json"), JSON.stringify({
  updated: new Date().toISOString(),
  source: `${used} — full Premier League scorer list, 2026/27`,
  frozen: false,
  warnings,
  goals
}, null, 2) + "\n");

console.log(`\n✓ ${after} goals across the pool (was ${before}). ${changes.length} change${changes.length === 1 ? "" : "s"}.`);
changes.forEach(c => console.log("  " + c));
warnings.forEach(w => console.log("  ! " + w));
console.log("\n  on the board: " + (scorers.join(", ") || "nobody yet"));
