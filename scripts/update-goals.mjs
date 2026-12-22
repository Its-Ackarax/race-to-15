/**
 * Rewrites goals.json with every pool player's Premier League goal count.
 * Runs only in GitHub Actions — never in a visitor's browser, so the numbers
 * on the site can't be tampered with.
 *
 * Primary source is the Premier League's own Fantasy PL feed: it lists every
 * player in the division with a league-goals total, needs no key, and counts
 * league goals only. Two scraped scorer tables stand behind it as fallbacks.
 *
 * Whatever happens to the sources, overrides.json is always applied, so there
 * is always a way to correct the table by hand.
 *
 * No API key needed.
 */
import { readFile, writeFile } from "node:fs/promises";

const FREEZE = new Date("2027-01-01T06:00:00Z"); // counting stops at 31 Dec; the 1 Jan run captures it

// Some sites refuse requests that don't look like a browser. This is the single
// most common reason an update suddenly starts failing with 403.
const HEADERS = {
  "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36",
  "Accept-Language": "en-GB,en;q=0.9"
};

// Letters that aren't just an accented a-z and so survive NFD: Ødegaard would
// otherwise strip down to "degaard" and never match.
const LETTERS = { "ø":"o", "đ":"d", "ð":"d", "ł":"l", "ß":"ss", "æ":"ae", "œ":"oe", "þ":"th", "ı":"i" };

const strip = s => String(s).toLowerCase()
  .replace(/[øđðłßæœþı]/g, c => LETTERS[c])
  .normalize("NFD").replace(/\p{Diacritic}/gu, "")
  .replace(/[^a-z ]/g, " ").replace(/\s+/g, " ").trim();

const fail = msg => { console.error("✗ " + msg); process.exitCode = 1; };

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

/* ---------- source 1: the Premier League's own Fantasy PL feed (JSON) ---------- */
function parseFpl(text){
  const data = JSON.parse(text);
  if (!Array.isArray(data.elements)) throw new Error("no elements array");
  return data.elements.map(e => ({
    // several spellings per player, so a roster entry can match any of them
    names: [`${e.first_name || ""} ${e.second_name || ""}`, e.web_name, e.second_name].filter(Boolean),
    goals: Number(e.goals_scored) || 0,
    assists: Number(e.assists) || 0,
    minutes: Number(e.minutes) || 0
  }));
}

/* ---------- source 2: scorers grouped under "N goals" headings ---------- */
function parseGrouped(html){
  const out = [];
  let current = null;
  for (const line of lines(html)) {
    const heading = line.match(/^(\d{1,3})\s+goals?$/i);
    if (heading) { current = +heading[1]; continue; }
    if (current === null) continue;
    const m = line.match(/^([^()]{3,60}?)\s*\(([^()]{2,40})\)$/);   // "Name (Club)"
    if (m) out.push({ names: [m[1].trim()], goals: current });
  }
  return out;
}

/* ---------- source 3: a scorer table, goals in the "Scores" column ---------- */
function parseTable(html){
  const out = [];
  for (const row of lines(html)) {
    const c = row.split("\t").map(x => x.trim());
    if (c.length < 8) continue;
    const goals = +c[c.length - 3];            // …| Matches | Scores | 11m | Ratio
    const matches = +c[c.length - 4];
    if (!Number.isInteger(goals) || goals < 1 || goals > 80) continue;
    if (!Number.isInteger(matches)) continue;
    if (!c[3] || !/[a-z]/i.test(c[3])) continue;
    out.push({ names: [c[3]], goals });
  }
  return out;
}

// `stats` says which figures a source can supply. The scraped scorer tables
// carry goals only, so they leave the tiebreak figures untouched rather than
// zeroing them.
const SOURCES = [
  { url: "https://fantasy.premierleague.com/api/bootstrap-static/", parse: parseFpl, label: "Fantasy Premier League", stats: ["goals", "assists", "minutes"] },
  { url: "https://www.11v11.com/competitions/premier-league/2027/goal-scorers/", parse: parseGrouped, label: "11v11", stats: ["goals"] },
  { url: "https://www.worldfootball.net/competition/co91/england-premier-league/statistics-goals/", parse: parseTable, label: "worldfootball.net", stats: ["goals"] }
];

// Try another page first without editing this file:
//   R15_SOURCE_URL=… [R15_SOURCE_KIND=fpl|grouped|table] node scripts/update-goals.mjs
if (process.env.R15_SOURCE_URL) {
  const kind = process.env.R15_SOURCE_KIND || "fpl";
  SOURCES.unshift({
    url: process.env.R15_SOURCE_URL,
    parse: kind === "table" ? parseTable : kind === "grouped" ? parseGrouped : parseFpl,
    label: "R15_SOURCE_URL",
    stats: kind === "fpl" || !process.env.R15_SOURCE_KIND ? ["goals", "assists", "minutes"] : ["goals"]
  });
}

/* A list is only trusted if it clearly covers the whole division, not just the
   leaders. A truncated leaderboard is what broke this once already. */
function complete(list){
  const scorers = list.filter(p => p.goals >= 1);
  if (scorers.length < 40) return `only ${scorers.length} players with goals — looks truncated`;
  if (!scorers.some(p => p.goals === 1)) return "nobody on exactly one goal — looks truncated";
  if (!scorers.some(p => p.goals >= 5)) return "no leading scorers — looks wrong";
  return null;
}

/* ---------- go ---------- */
if (new Date() > FREEZE) {
  console.log("Past the 31 December deadline — goals.json is final, leaving it untouched.");
  process.exit(0);
}

const here = p => new URL(p, import.meta.url);
const { players } = JSON.parse(await readFile(here("../players.json")));
const { overrides = {} } = JSON.parse(await readFile(here("../overrides.json")));
const previous = JSON.parse(await readFile(here("../goals.json")));

let list = null, used = null, supplies = ["goals"];
const tried = [];
for (const s of SOURCES) {
  try {
    const res = await fetch(s.url, { headers: HEADERS, redirect: "follow" });
    if (!res.ok) { console.log(`· ${s.label} returned ${res.status}`); tried.push(`${s.label} ${res.status}`); continue; }
    const parsed = s.parse(await res.text());
    const bad = complete(parsed);
    if (bad) { console.log(`· ${s.label}: ${bad}`); tried.push(`${s.label} incomplete`); continue; }
    list = parsed; used = s.label; supplies = s.stats;
    console.log(`· ${s.label}: ${parsed.filter(p => p.goals >= 1).length} scorers read ✓`);
    break;
  } catch (err) {
    console.log(`· ${s.label} could not be read (${err.message})`);
    tried.push(`${s.label} unreachable`);
  }
}

const goals = { ...previous.goals };
const assists = { ...(previous.assists || {}) };
const minutes = { ...(previous.minutes || {}) };
const changes = [], warnings = [];

if (list) {
  // One lookup per spelling, keeping the best record found for each.
  const byName = new Map();
  for (const p of list) for (const n of p.names) {
    const k = strip(n);
    if (k.length < 3) continue;
    const seen = byName.get(k);
    if (!seen || seen.goals < p.goals) byName.set(k, p);
  }

  // surname -> the players who have it, for the last-resort match below
  const bySurname = new Map();
  for (const p of list) for (const n of p.names) {
    const parts = strip(n).split(" ");
    if (parts.length < 2) continue;
    const last = parts[parts.length - 1];
    if (last.length < 3) continue;
    if (!bySurname.has(last)) bySurname.set(last, new Set());
    bySurname.get(last).add(p);
  }

  for (const p of players) {
    let found = null, how = "name";
    for (const alias of [p.full, p.name, ...(p.aliases || [])]) {
      const hit = byName.get(strip(alias));
      if (hit !== undefined) { found = hit; break; }
    }
    // Sources spell long names differently (FPL files Bruno Fernandes under
    // "Borges Fernandes"). Match on surname alone, but only when it is unique
    // in the division, so it can never attach to the wrong player.
    if (!found) {
      const parts = strip(p.full).split(" ");
      const candidates = bySurname.get(parts[parts.length - 1]);
      if (candidates && candidates.size === 1) {
        found = [...candidates][0];
        how = "surname";
        console.log(`· ${p.name} matched on surname alone — add "${strip([...candidates][0].names[0])}" to his aliases`);
      }
    }
    const was = previous.goals?.[p.id] ?? 0;
    let now = found ? found.goals : 0;   // absent from a complete list genuinely means no goals

    // Had goals, now unfindable: a parse problem or a changed spelling, not a
    // real drop to zero. Keep the old figure and say so rather than wiping it.
    if (!found && was >= 1) {
      warnings.push(`${p.name} wasn't found in the ${used} list but had ${was} — kept. Check his aliases in players.json.`);
      now = was;
    }
    goals[p.id] = now;
    if (now !== was) changes.push(`${p.name}: ${was} → ${now}`);

    // Tiebreak figures only move when the source actually carries them.
    if (found && supplies.includes("assists")) assists[p.id] = found.assists ?? 0;
    if (found && supplies.includes("minutes")) minutes[p.id] = found.minutes ?? 0;
    if (!found && supplies.includes("assists") && !(p.id in assists)) assists[p.id] = 0;
    if (!found && supplies.includes("minutes") && !(p.id in minutes)) minutes[p.id] = 0;
  }

  if (!supplies.includes("assists"))
    warnings.push(`${used} carries goals only, so the assist and minute tiebreakers are from the last Fantasy Premier League update.`);
} else {
  warnings.push("Automatic updates are failing — these goals were last set by hand. " + tried.join("; "));
}

// Your manual corrections always win, and are applied even when every source
// failed, so overrides.json is always a working way to fix the table.
for (const [id, v] of Object.entries(overrides)) {
  if (!(id in goals) || !Number.isInteger(v)) continue;
  if (goals[id] !== v) changes.push(`${id}: ${goals[id]} → ${v} (override)`);
  goals[id] = v;
  console.log(`· override — ${id} set to ${v}`);
}

// Totals climb during a season. A fall means something went wrong upstream.
const before = Object.values(previous.goals || {}).reduce((a, b) => a + b, 0);
const after = Object.values(goals).reduce((a, b) => a + b, 0);
if (after < before && !Object.keys(overrides).length) {
  console.error(`✗ total goals would fall from ${before} to ${after}. Nothing written.`);
  process.exit(1);
}

await writeFile(here("../goals.json"), JSON.stringify({
  updated: list ? new Date().toISOString() : previous.updated,
  source: list ? `${used} — complete Premier League goal list, 2026/27` : previous.source,
  frozen: false,
  sourceFailed: !list,
  warnings,
  goals,
  assists,   // first tiebreaker: most combined assists
  minutes    // second tiebreaker: most combined minutes played
}, null, 2) + "\n");

const board = players.filter(p => goals[p.id] > 0).map(p => `${p.name} ${goals[p.id]}`);
console.log(`\n${list ? "✓" : "!"} ${after} goals across the pool (was ${before}). ${changes.length} change${changes.length === 1 ? "" : "s"}.`);
changes.forEach(c => console.log("  " + c));
warnings.forEach(w => console.log("  ! " + w));
console.log("\n  on the board: " + (board.join(", ") || "nobody yet"));

if (!list) fail("no source gave a complete list. Any overrides were still applied; the fetched numbers are unchanged.");
