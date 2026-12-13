#!/bin/sh
# Start wrapper for the brain API. Used by BOTH install paths:
#   container   ENTRYPOINT in Dockerfile
#   systemd     ExecStart in brain-api.service
#
# The API itself refuses to start without TEAMKB_TENANT_ID. This script checks
# first so a packaged install stops with exit 78 (a configuration error the
# service manager does not restart) and one clear line, then replaces itself
# with the real command, unchanged.
#
# Exit 78 (EX_CONFIG) marks a configuration error rather than a crash;
# brain-api.service does not restart on it.
set -eu

case "${TEAMKB_TENANT_ID:-}" in
  *[![:space:]]*) ;;
  *)
    echo "brain-api: TEAMKB_TENANT_ID is not set. Set it to your own tenant id" \
      "in the env file and start again." >&2
    exit 78
    ;;
esac

# Select the image's owned qmd runtime unless the operator chose one. The file
# is written at build time and is read-only to the runtime user.
if [ -z "${TEAMKB_QMD_RUNTIME:-}" ] && [ -r /app/deploy/qmd-runtime.json ]; then
  TEAMKB_QMD_RUNTIME="$(cat /app/deploy/qmd-runtime.json)"
  export TEAMKB_QMD_RUNTIME
fi

if [ "$#" -eq 0 ]; then
  echo "brain-api: no command given to start" >&2
  exit 64
fi

exec "$@"
