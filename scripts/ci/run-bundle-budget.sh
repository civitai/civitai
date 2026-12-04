#!/bin/sh
# Report-only runner for scripts/bundle-budget.mjs, used by the Dockerfile's bundle-budget stage.
#
# Two guarantees, both needed by the image build:
#   1. It ends. The node run is bounded by `timeout`: a release build once hung in this step for
#      27+ minutes after the script had written both reports, because the node process never
#      exited. Nothing else bounds the step.
#   2. It always leaves both report files and exits 0. The runner stage COPYs
#      bundle-budget.txt and bundle-budget.json from this stage, so a missing file fails the
#      image build. If the run timed out or failed and left no valid JSON, a placeholder is
#      written. A JSON file the script already wrote is kept.
#
# POSIX sh: the Alpine builder has no bash. `timeout -k` is in both BusyBox and coreutils.
#
# Settings (environment; defaults are what the Dockerfile uses):
#   BUNDLE_BUDGET_TIMEOUT     seconds before SIGTERM (120)
#   BUNDLE_BUDGET_KILL_AFTER  seconds after SIGTERM before SIGKILL (10)
#   BUNDLE_BUDGET_SCRIPT      script to run (scripts/bundle-budget.mjs)
#   BUNDLE_TXT_FILE           text report (bundle-budget.txt)
#   BUNDLE_JSON_FILE          JSON snapshot (bundle-budget.json); also read by the script

LIMIT="${BUNDLE_BUDGET_TIMEOUT:-120}"
KILL_AFTER="${BUNDLE_BUDGET_KILL_AFTER:-10}"
SCRIPT="${BUNDLE_BUDGET_SCRIPT:-scripts/bundle-budget.mjs}"
TXT="${BUNDLE_TXT_FILE:-bundle-budget.txt}"
BUNDLE_JSON_FILE="${BUNDLE_JSON_FILE:-bundle-budget.json}"
export BUNDLE_JSON_FILE
JSON="$BUNDLE_JSON_FILE"

# Only this run's JSON may be kept: a file left from before it would pass the check below.
rm -f "$JSON"

timeout -k "$KILL_AFTER" "$LIMIT" node "$SCRIPT" --json > "$TXT" 2>&1
rc=$?

# coreutils reports a timeout as 124, BusyBox as 143 (SIGTERM); 137 means it took the SIGKILL.
timed_out=false
case "$rc" in
  124 | 137 | 143)
    timed_out=true
    echo "bundle-budget: timed out after ${LIMIT}s" >> "$TXT"
    ;;
  0) ;;
  *) echo "bundle-budget: exited with status $rc (report-only, not failing the build)" >> "$TXT" ;;
esac

# Keep the script's JSON if it parses to an object. The check prints a token rather than relying
# on its exit status, so a check process that itself fails to exit cannot discard a good file.
valid=""
if [ -s "$JSON" ]; then
  valid=$(timeout -k 5 30 node -e '
    const v = JSON.parse(require("fs").readFileSync(process.argv[1], "utf8"));
    if (v !== null && typeof v === "object" && !Array.isArray(v)) process.stdout.write("valid");
  ' "$JSON" 2>/dev/null)
fi

if [ "$valid" != "valid" ]; then
  # Same keys as the real snapshot, with null figures: the perf-trend job skips null
  # shared/total/routes, and the PR comment's `jq -e .routes` check skips a null routes.
  # (An empty routes object would read there as "no regression".)
  commit=null
  case "${SOURCE_COMMIT:-}" in
    '' | *[!0-9A-Za-z]*) ;;
    *) commit="\"$SOURCE_COMMIT\"" ;;
  esac
  if [ "$timed_out" = true ]; then
    error="timed out after ${LIMIT}s"
  else
    error="exited with status $rc without a valid snapshot"
  fi
  printf '{\n  "commit": %s,\n  "builtAt": "%s",\n  "unit": "bytes-brotli",\n  "shared": null,\n  "total": null,\n  "routes": null,\n  "timedOut": %s,\n  "error": "%s"\n}\n' \
    "$commit" "$(date -u +%Y-%m-%dT%H:%M:%SZ)" "$timed_out" "$error" > "$JSON"
  echo "bundle-budget: no valid $JSON from the run; wrote a placeholder" >> "$TXT"
fi

cat "$TXT"
exit 0
