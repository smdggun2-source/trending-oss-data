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
