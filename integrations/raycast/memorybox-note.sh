#!/usr/bin/env bash
# Required parameters:
# @raycast.schemaVersion 1
# @raycast.title Quick Note to Memory Box
# @raycast.mode compact
#
# Optional parameters:
# @raycast.icon 🧠
# @raycast.packageName Memory Box
# @raycast.argument1 { "type": "text", "placeholder": "Note text" }
# @raycast.argument2 { "type": "text", "placeholder": "personal | team | org", "optional": true }
# @raycast.argument3 { "type": "text", "placeholder": "observation | gotcha | decision | constraint | proposal", "optional": true }
#
# Documentation:
# @raycast.description Capture a personal note or quarantined team proposal into Memory Box in <= 2s.

set -euo pipefail

resolve_mb_bin() {
  if [[ -n "${MB_BIN:-}" ]]; then
    printf '%s' "$MB_BIN"
    return 0
  fi

  local found=""
  if found="$(command -v mb 2>/dev/null)"; then
    printf '%s' "$found"
    return 0
  fi

  local candidate
  for candidate in \
    /opt/homebrew/bin/mb \
    /usr/local/bin/mb \
    "${HOME}/.local/bin/mb" \
    "${HOME}/.npm-global/bin/mb"; do
    if [[ -x "$candidate" ]]; then
      printf '%s' "$candidate"
      return 0
    fi
  done

  return 1
}

NOTE_TEXT="${1:-}"
TARGET_RAW="${2:-personal}"
TYPE_RAW="${3:-observation}"

if [[ -z "${NOTE_TEXT//[[:space:]]/}" ]]; then
  printf 'Memory Box: note text is required.\n' >&2
  exit 2
fi

if ! MB_EXECUTABLE="$(resolve_mb_bin)"; then
  printf 'Memory Box: "mb" binary not found (set MB_BIN or add mb to PATH).\n' >&2
  exit 127
fi

TARGET="$(printf '%s' "$TARGET_RAW" | tr '[:upper:]' '[:lower:]' | tr -d '[:space:]')"
if [[ -z "$TARGET" ]]; then
  TARGET="personal"
fi

ARGS=(note --source raycast:note)

case "$TARGET" in
  personal)
    ARGS+=(--scope personal)
    ;;
  team | project)
    ARGS+=(--team)
    ;;
  org)
    ARGS+=(--scope org)
    ;;
  *)
    printf 'Memory Box: invalid target "%s" (expected personal, team, project, or org).\n' "$TARGET_RAW" >&2
    exit 2
    ;;
esac

EPISTEMIC_TYPE="$(printf '%s' "$TYPE_RAW" | tr '[:upper:]' '[:lower:]' | tr -d '[:space:]')"
if [[ -z "$EPISTEMIC_TYPE" ]]; then
  EPISTEMIC_TYPE="observation"
fi

case "$EPISTEMIC_TYPE" in
  observation | proposal | decision | constraint | gotcha)
    ARGS+=(--type "$EPISTEMIC_TYPE")
    ;;
  *)
    printf 'Memory Box: invalid type "%s" (expected observation, proposal, decision, constraint, or gotcha).\n' "$TYPE_RAW" >&2
    exit 2
    ;;
esac

if [[ "$TARGET" == "team" || "$TARGET" == "project" ]] && [[ -n "${MEMORYBOX_PROJECT:-}" ]]; then
  ARGS+=(--project "$MEMORYBOX_PROJECT")
fi

# Pass user text exclusively over stdin so leading dashes or shell metacharacters are never parsed as flags.
printf '%s' "$NOTE_TEXT" | "$MB_EXECUTABLE" "${ARGS[@]}"
