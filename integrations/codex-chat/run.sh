#!/bin/sh
set -eu
media=$1
effort=$2
model=$3
shift 3
exec /usr/bin/bwrap --die-with-parent --unshare-pid --unshare-ipc --unshare-uts --new-session --clearenv \
  --tmpfs / --ro-bind "$media" /media --proc /proc --dev /dev --dir /tmp --dir /work --dir /auth \
  --ro-bind "$HOME/.local/bin/codex" /bin/codex \
  --ro-bind "$HOME/.codex/auth.json" /auth/auth.json \
  --ro-bind /etc/resolv.conf /etc/resolv.conf --ro-bind /etc/ssl/certs /etc/ssl/certs \
  --setenv HOME /work --setenv CODEX_HOME /auth --setenv PATH /bin --chdir /work \
  /bin/codex exec --json --ignore-user-config --ignore-rules --ephemeral --skip-git-repo-check \
  -s read-only --disable shell_tool --disable unified_exec --disable apps --disable plugins \
  --disable skill_search --disable code_mode_host --disable multi_agent \
  -c 'web_search="disabled"' -c "model_reasoning_effort=\"$effort\"" -m "$model" "$@" -
