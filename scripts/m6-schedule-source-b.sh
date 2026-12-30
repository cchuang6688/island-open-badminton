#!/usr/bin/env bash
# Zero-Human / Zero-LLM M6 Source B (Public Match Queue) Local Scheduled Runner
# Reads unprocessed URLs from docs/timing/match-sources.md, ephemerally analyzes
# a match slice via yt-dlp -> extract_timing.py -> qc_filter.py -> immediately deletes
# the temp video, runs full Stage 4 regression checks (auto-rollback on error), and
# conditionally commits/pushes if materiality threshold is met.
set -euo pipefail

REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
export PATH="/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:${PATH:-}"

LOG_DIR="${REPO_ROOT}/logs"
LOG_FILE="${LOG_DIR}/m6-source-b.log"
LOCK_DIR="/tmp/island-open-badminton-m6-source-b.lock"

# Tunable environment variables (can be overridden in launchd plist or cron)
# M6_MODE: "browser" (Chrome CDP, zero yt-dlp) or "yt-dlp"
M6_MODE="${M6_MODE:-browser}"
MAX_VIDEOS="${M6_MAX_VIDEOS:-1}"
START_SEC="${M6_START_SEC:-600}"
DURATION_SEC="${M6_DURATION_SEC:-15}"
SECTION="${M6_SECTION:-*08:00-18:00}"
MIN_DELTA_MS="${M6_MIN_DELTA_MS:-3}"
MIN_NEW_SAMPLES="${M6_MIN_NEW_SAMPLES:-5}"
AUTO_PUSH="${M6_AUTO_PUSH:-1}"
AUTO_DEPLOY="${M6_AUTO_DEPLOY:-0}"
COOKIES_BROWSER="${M6_COOKIES_BROWSER:-}"

mkdir -p "${LOG_DIR}"

if ! mkdir "${LOCK_DIR}" 2>/dev/null; then
  echo "[$(date '+%Y-%m-%d %H:%M:%S')] Another m6-source-b run is already active; skipping." | tee -a "${LOG_FILE}"
  exit 0
fi
trap 'rmdir "${LOCK_DIR}" 2>/dev/null || true' EXIT

cd "${REPO_ROOT}"

if [[ "${M6_MODE}" == "browser" ]]; then
  ARGS=(
    "scripts/m6-auto.mjs"
    "--browser"
    "--source-b-only"
    "--max-videos" "${MAX_VIDEOS}"
    "--start-sec" "${START_SEC}"
    "--duration-sec" "${DURATION_SEC}"
    "--min-delta-ms" "${MIN_DELTA_MS}"
    "--min-new-samples" "${MIN_NEW_SAMPLES}"
  )
else
  ARGS=(
    "scripts/m6-auto.mjs"
    "--yt-dlp"
    "--source-b-only"
    "--max-videos" "${MAX_VIDEOS}"
    "--section" "${SECTION}"
    "--min-delta-ms" "${MIN_DELTA_MS}"
    "--min-new-samples" "${MIN_NEW_SAMPLES}"
  )
  if [[ -n "${COOKIES_BROWSER}" ]]; then
    ARGS+=("--cookies-from-browser" "${COOKIES_BROWSER}")
  fi
fi

if [[ "${AUTO_DEPLOY}" == "1" ]]; then
  ARGS+=("--deploy")
elif [[ "${AUTO_PUSH}" == "1" ]]; then
  ARGS+=("--push")
fi

{
  echo "========================================================================"
  echo "[$(date '+%Y-%m-%d %H:%M:%S')] Starting M6 Source B scheduled run"
  echo "  repo=${REPO_ROOT} max_videos=${MAX_VIDEOS} section=${SECTION} auto_push=${AUTO_PUSH} auto_deploy=${AUTO_DEPLOY}"
  node "${ARGS[@]}"
  echo "[$(date '+%Y-%m-%d %H:%M:%S')] Finished M6 Source B scheduled run (OK)"
} >> "${LOG_FILE}" 2>&1
