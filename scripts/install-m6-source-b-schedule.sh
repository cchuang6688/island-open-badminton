#!/usr/bin/env bash
# macOS launchd installer for M6 Source B (docs/timing/match-sources.md) daily schedule.
#
# Usage:
#   bash scripts/install-m6-source-b-schedule.sh --install [--hour 3] [--minute 30]
#   bash scripts/install-m6-source-b-schedule.sh --status
#   bash scripts/install-m6-source-b-schedule.sh --run-now
#   bash scripts/install-m6-source-b-schedule.sh --uninstall
set -euo pipefail

REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
LABEL="com.island.badminton.m6-source-b"
PLIST_PATH="${HOME}/Library/LaunchAgents/${LABEL}.plist"
RUNNER="${REPO_ROOT}/scripts/m6-schedule-source-b.sh"

ACTION=""
HOUR="3"
MINUTE="30"

while [[ $# -gt 0 ]]; do
  case "$1" in
    --install|--uninstall|--status|--run-now)
      ACTION="${1#--}"
      shift
      ;;
    --hour)
      HOUR="$2"
      shift 2
      ;;
    --minute)
      MINUTE="$2"
      shift 2
      ;;
    *)
      echo "Unknown option: $1" >&2
      exit 1
      ;;
  esac
done

if [[ -z "${ACTION}" ]]; then
  echo "Usage: $0 <--install [--hour 3] [--minute 30] | --status | --run-now | --uninstall>"
  exit 1
fi

chmod +x "${RUNNER}"

case "${ACTION}" in
  install)
    mkdir -p "${HOME}/Library/LaunchAgents" "${REPO_ROOT}/logs"
    cat > "${PLIST_PATH}" <<EOF
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>${LABEL}</string>
  <key>ProgramArguments</key>
  <array>
    <string>/bin/bash</string>
    <string>${RUNNER}</string>
  </array>
  <key>WorkingDirectory</key>
  <string>${REPO_ROOT}</string>
  <key>StartCalendarInterval</key>
  <dict>
    <key>Hour</key>
    <integer>${HOUR}</integer>
    <key>Minute</key>
    <integer>${MINUTE}</integer>
  </dict>
  <key>EnvironmentVariables</key>
  <dict>
    <key>PATH</key>
    <string>/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin</string>
    <key>M6_MAX_VIDEOS</key>
    <string>1</string>
    <key>M6_SECTION</key>
    <string>*08:00-18:00</string>
    <key>M6_AUTO_PUSH</key>
    <string>1</string>
    <key>M6_AUTO_DEPLOY</key>
    <string>0</string>
  </dict>
  <key>StandardOutPath</key>
  <string>${REPO_ROOT}/logs/m6-source-b-launchd.out.log</string>
  <key>StandardErrorPath</key>
  <string>${REPO_ROOT}/logs/m6-source-b-launchd.err.log</string>
</dict>
</plist>
EOF
    launchctl unload "${PLIST_PATH}" 2>/dev/null || true
    launchctl load "${PLIST_PATH}"
    echo "[ok] Installed & loaded ${LABEL} (daily at $(printf '%02d:%02d' "${HOUR}" "${MINUTE}"))"
    echo "     Plist: ${PLIST_PATH}"
    echo "     Logs : ${REPO_ROOT}/logs/m6-source-b.log"
    ;;
  uninstall)
    launchctl unload "${PLIST_PATH}" 2>/dev/null || true
    rm -f "${PLIST_PATH}"
    echo "[ok] Uninstalled ${LABEL}"
    ;;
  status)
    if launchctl list | grep -q "${LABEL}"; then
      echo "[active] ${LABEL} is loaded:"
      launchctl list | grep "${LABEL}"
    else
      echo "[inactive] ${LABEL} is not loaded."
    fi
    if [[ -f "${PLIST_PATH}" ]]; then
      echo "Plist exists: ${PLIST_PATH}"
    fi
    ;;
  run-now)
    echo "[run-now] Executing ${RUNNER}..."
    bash "${RUNNER}"
    tail -n 25 "${REPO_ROOT}/logs/m6-source-b.log" || true
    ;;
esac
