# trending-oss-data

Daily snapshot of every public GitHub repository with 500 or more stars.
It is the data source for the "요즘 뜨는 오픈소스" desktop app.

- Runs every day at 00:05 UTC (09:05 KST) on GitHub Actions. The run takes about an hour.
- The latest snapshot is always at
  `https://github.com/smdggun2-source/trending-oss-data/releases/download/latest/snapshot-latest.json.gz`
- Older snapshots are in monthly releases (`snapshots-YYYY-MM`).

## File format

Gzipped JSON:

```json
{ "date": "2026-12-07", "minStars": 500,
  "fields": ["id", "full_name", "stars", "forks", "description", "language", "license", "pushed_at", "created_at", "archived"],
  "rows": [[...], ...] }
```

## Run locally

```sh
GITHUB_TOKEN=... MIN_STARS=20000 node src/snapshot.mjs
```

## Star gains (trending-latest.json.gz)

`src/trending.mjs` runs every hour (`trending.yml`). It keeps one count of new stars
per day per repository and writes the lists the app shows:

`https://github.com/smdggun2-source/trending-oss-data/releases/download/latest/trending-latest.json.gz`

```json
{ "date": "2026-12-07", "asOf": "2026-12-06",
  "coverage": { "done": 127230, "total": 127230 },
  "periods": [30, 90, 365],
  "fields": ["full_name", "stars", "forks", "description", "language", "license", "pushed_at", "created_at", "archived", "gains", "exact", "star_check"],
  "repos": [[...], ...],
  "lists": { "30": { "many": [0, 5, ...], "fast": [...] }, "90": {...}, "365": {...}, "all": [...] } }
```

- `gains` and `exact` have one value per period. `exact: 0` means the gain was extrapolated
  (only repositories too slow to make any list are fetched with less than a year of history).
- `star_check` is `[level, forks per 1,000 stars, % of stars in the busiest 3 days,
  other young low-fork repositories of the same owner, outside issue/PR authors in the
  last 90 days]`. The last value is only there for level 1 and 2; it counts people with
  no prior role in the repository (bots excluded). These are observed facts, not a
  verdict: GitHub no longer shows who starred. Level 0: nothing unusual. 1: fewer than
  10 forks per 1,000 stars (bottom 1-2%; typical is ~100). 2: that, in a repository from
  the last 2 years, plus 80%+ of its stars in 3 days or 2+ such sibling repositories.
  Nothing is removed from the lists.
- `health` is `[commits on the default branch in the last 30 days, archived (0/1), latest
  release tag, published security advisories, advisories without a patched version,
  day checked]`, refreshed once a day per listed repository. `null` values mean unknown.
- `many` sorts by stars received; `fast` by stars received / max(stars at the start, 500).
- Past daily counts come from GitHub's star-history endpoint. Filling all repositories the
  first time takes about a day of hourly runs; `coverage` shows how far it is.
- The per-day counts live in the `state` release (`history.json.gz`).

```sh
GITHUB_TOKEN=... SNAPSHOT=snapshot-latest.json.gz MAX_MINUTES=1 node src/trending.mjs
```
