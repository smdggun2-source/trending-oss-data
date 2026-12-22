#!/usr/bin/env bash
# Collects what the automatic runs did into a running record (markdown), for
# the "proof" stage: how often runs succeed, are late or skipped, and what each
# one changed. Only reads run results and logs (gh); changes nothing on GitHub.
# Usage: scripts/ops-log.sh <record.md>   (runs already in the record are skipped)
set -euo pipefail
OUT=${1:?record file}
[ -f "$OUT" ] || printf '# 운영 기록 — 자동 수집\n\n시간은 한국 시간. `scripts/ops-log.sh`로 모아요(읽기만 함).\n\n| 실행 | 종류 | 계기 | 시작 | 걸린 시간 | 결과 | 한 일 |\n|---|---|---|---|---|---|---|\n' > "$OUT"
gh run list --limit "${LIMIT:-60}" --json databaseId,workflowName,event,status,conclusion,createdAt,updatedAt \
  -q '.[] | select(.status=="completed") | [.databaseId,.workflowName,.event,.conclusion,.createdAt,.updatedAt] | @tsv' |
sort -n | while IFS=$'\t' read -r id wf ev res t0 t1; do
  grep -q "| $id |" "$OUT" && continue
  secs=$(( $(date -d "$t1" +%s) - $(date -d "$t0" +%s) ))
  start=$(date -u -d "$t0 9 hours" '+%m-%d %H:%M')  # KST
  what=$(gh run view "$id" --log 2>/dev/null | sed 's/^[^\t]*\t[^\t]*\t[^ ]* //' |
    grep -E '^(year bar|folded (another )?snapshot|today.s snapshot is already|backfilled|health facts|wrote |translated |named the field|nothing changed|[0-9-]+: [0-9]+ repositories)' |
    sed -E 's/\|/\//g' | tr '\n' ';' | sed 's/;$//; s/;/; /g' | cut -c1-400 || true)
  echo "| $id | $wf | $ev | $start | ${secs}s | $res | ${what:-} |" >> "$OUT"
done
echo "record: $OUT ($(grep -c '^| [0-9]' "$OUT") runs)"
