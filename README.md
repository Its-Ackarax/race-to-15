# Race to 15

A read-only league table for the goals sweepstake. Nineteen teams, three Premier
League players each, closest to 15 goals by 31 December wins.

The site is a static page. Goal counts live in `goals.json`, which is rewritten
every night by a GitHub Action. Nothing on the page can write to it, so a visitor
can't change a number no matter what they open in devtools — the only write path
is a commit to this repo.

## How the goals are counted

`scripts/update-goals.mjs` reads a **complete published scorer list** — every
scorer in the division, down to the players on one goal — and tallies the pool's
31 players against it. It needs no API key.

Sources are tried in order until one returns a list that passes the completeness
check: 11v11 first, then worldfootball.net. If neither does, the job fails and
`goals.json` is left exactly as it was.

> **Why not a stats API?** The free tier of football-data.org returns only the
> leading ten scorers. Everyone below that cut-off comes back as zero, so as the
> season went on and the cut-off rose, players quietly dropped off the board. That
> is the bug this replaced — see *What went wrong in 2026* below.

## Tiebreakers

Teams level on goals are separated by, in order:

1. most combined **assists**
2. most combined **minutes played**
3. level on all three — **split pot**, shown as such on the page

Both figures come from the same Fantasy Premier League request as the goals, so
there's no extra source to go wrong. `goals.json` carries an `assists` and a
`minutes` block alongside `goals`.

The scraped fallbacks carry goals only. If one of those is ever used, the
tiebreak figures are left at whatever the last Fantasy Premier League run wrote
and a note says so, rather than being zeroed.

## Fixing a wrong number

Edit `overrides.json` in GitHub and commit:

```json
{ "overrides": { "thiago": 4 } }
```

Anything in there beats the fetched value on the next run. Delete the entry to
hand the player back to the automatic count. This is your admin panel — it needs
your GitHub login, so nobody else in the group can touch it.

## Running it by hand

Actions tab → *Update goals* → *Run workflow*. The log prints every change and
ends with the full list of who is on the board, so it doubles as an audit trail.

To test a replacement source without editing the script:

```bash
R15_SOURCE_URL="https://example.com/scorers" node scripts/update-goals.mjs
# add R15_SOURCE_KIND=table if the page is a table rather than "N goals" headings
```

## The safety rails

These exist because the tracker failed silently once already.

- **Completeness check.** A list is rejected unless it has at least 40 scorers,
  includes players on one goal, and includes players on five or more. A truncated
  leaderboard can't get through.
- **No silent wipes.** A player who had two or more goals and then can't be found
  keeps his old figure, and a warning is written into `goals.json` and shown as a
  banner on the site.
- **Totals can't fall.** If the pool's combined total would drop without an
  override in place, the job aborts and writes nothing.
- **Stale banner.** If `goals.json` hasn't been updated in three days, the page
  says so at the top instead of presenting old numbers as current.
- **It freezes itself.** The 03:15 run on 1 January captures everything through
  31 December; every run after that exits without writing.

## Things worth knowing

- **Surname-only players are the remaining risk.** Igor Thiago, Gabriel and Šeško
  are listed under short names on some sites. Each has extra spellings in
  `players.json` under `aliases`. If a player sits on 0 while you know he's
  scored, add the spelling the source uses to his `aliases`.
- **Nine players in the pool are on zero.** Some have genuinely not scored in the
  league; others may have left the Premier League. The tracker can't tell the
  difference and counts both as zero, which is the right answer either way.
- **`FOOTBALL_DATA_TOKEN` is no longer used.** You can delete that repository
  secret whenever you like.

## What went wrong in 2026

The original script read `football-data.org/v4/competitions/PL/scorers`. Its free
tier caps that response at the top ten scorers, so any player below the cut-off
was recorded as zero. Early in the season the cut-off was one or two goals and
almost everyone was included, so it looked fine. By December the cut-off had
climbed to seven goals and most of the pool had silently fallen off.

The nightly job then started failing outright — which was the "totals can't fall"
rail doing its job. Had it not been there, the table would have been wiped
instead. The job failed every night from then on, which is why the numbers froze.
