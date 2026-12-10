#!/bin/sh
# Mandatory outer sandbox for Chromium on hosts without a usable native sandbox.
# No home, repository, host /tmp, resolver configuration or credentials are mounted.
set -eu
bundle=${PUBLIC_READER_CHROMIUM_BUNDLE:-}
case "$bundle" in /*) ;; *) exit 126 ;; esac
[ -x "$bundle/chrome-headless-shell" ] || exit 126
# bubblewrap 0.11.1 has no --preserve-fds flag: inherited descriptors are retained
# by default. Playwright's fd 3/4 pipes are the only non-stdio descriptors inherited.
# --no-sandbox (if supplied by Playwright) executes ONLY after all namespaces/mounts
# have been established; bwrap setup failure exits without starting Chromium.
exec /usr/bin/bwrap \
  --unshare-all --die-with-parent --new-session --cap-drop ALL --clearenv \
  --ro-bind "$bundle" /opt/chromium \
  --ro-bind /usr/lib /usr/lib \
  --ro-bind /usr/lib64 /usr/lib64 \
  --symlink usr/lib /lib --symlink usr/lib64 /lib64 \
  --ro-bind /usr/share/fonts /usr/share/fonts \
  --ro-bind /etc/fonts /etc/fonts \
  --ro-bind /etc/ld.so.cache /etc/ld.so.cache \
  --proc /proc --dev /dev --size 268435456 --tmpfs /tmp \
  --dir /tmp/home --dir /tmp/runtime \
  --setenv HOME /tmp/home --setenv XDG_RUNTIME_DIR /tmp/runtime \
  --setenv LANG C.UTF-8 --chdir /tmp \
  -- /opt/chromium/chrome-headless-shell "$@"
