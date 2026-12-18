#!/usr/bin/env bash
# Memory Box Quick Note — Alfred Workflow Script
# Configure in Alfred: "Run Script" -> Language: /bin/bash -> "with input as argv"
# Optional prefixes before ":":
#   team: <text>
#   org: <text>
#   gotcha: <text>
#   team gotcha: <text>
#   org decision: <text>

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

RAW_QUERY="${1:-}"
if [[ -z "${RAW_QUERY//[[:space:]]/}" ]]; then
  printf 'Memory Box: note text is required.\n' >&2
  exit 2
fi

if ! MB_EXECUTABLE="$(resolve_mb_bin)"; then
  printf 'Memory Box: "mb" binary not found (set MB_BIN or add mb to PATH).\n' >&2
  exit 127
fi

TARGET="personal"
EPISTEMIC_TYPE="observation"
NOTE_TEXT="$RAW_QUERY"

# Parse optional leading directive prefix ("team gotcha: <text>") only if every token is a known keyword.
if [[ "$RAW_QUERY" == *:* ]]; then
  PREFIX="${RAW_QUERY%%:*}"
  REMAINDER="${RAW_QUERY#*:}"
  if [[ -n "${PREFIX//[[:space:]]/}" && -n "${REMAINDER//[[:space:]]/}" ]]; then
    PARSED_TARGET="$TARGET"
    PARSED_TYPE="$EPISTEMIC_TYPE"
    ALL_VALID=1

    # Read whitespace-separated tokens safely without glob expansion.
    set -f
    # shellcheck disable=SC2206
    TOKENS=($PREFIX)
    set +f

    for RAW_TOKEN in "${TOKENS[@]}"; do
      TOKEN="$(printf '%s' "$RAW_TOKEN" | tr '[:upper:]' '[:lower:]')"
      case "$TOKEN" in
        personal)
          PARSED_TARGET="personal"
          ;;
        team | project)
          PARSED_TARGET="team"
          ;;
        org)
          PARSED_TARGET="org"
          ;;
        observation | proposal | decision | constraint | gotcha)
          PARSED_TYPE="$TOKEN"
          ;;
        *)
          ALL_VALID=0
          break
          ;;
      esac
    done

    if [[ "$ALL_VALID" -eq 1 && "${#TOKENS[@]}" -gt 0 ]]; then
      TARGET="$PARSED_TARGET"
      EPISTEMIC_TYPE="$PARSED_TYPE"
      # Trim leading whitespace after ":"
      NOTE_TEXT="${REMAINDER#"${REMAINDER%%[![:space:]]*}"}"
    fi
  fi
fi

ARGS=(note --source alfred:note --type "$EPISTEMIC_TYPE")

case "$TARGET" in
  personal)
    ARGS+=(--scope personal)
    ;;
  team)
    ARGS+=(--team)
    ;;
  org)
    ARGS+=(--scope org)
    ;;
esac

if [[ "$TARGET" == "team" && -n "${MEMORYBOX_PROJECT:-}" ]]; then
  ARGS+=(--project "$MEMORYBOX_PROJECT")
fi

# Pass user text exclusively over stdin so leading dashes or shell metacharacters are never parsed as flags.
printf '%s' "$NOTE_TEXT" | "$MB_EXECUTABLE" "${ARGS[@]}"
