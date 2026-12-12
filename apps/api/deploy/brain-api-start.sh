#!/bin/sh
# Start wrapper for the brain API. Used by BOTH install paths:
#   container   ENTRYPOINT in Dockerfile
#   systemd     ExecStart in brain-api.service
#
# The API has a built-in fallback tenant that it uses when TEAMKB_TENANT_ID is
# unset or blank. A packaged install must never run on that fallback, so this
# script refuses to start without an explicit tenant and then replaces itself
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

if [ "$#" -eq 0 ]; then
  echo "brain-api: no command given to start" >&2
  exit 64
fi

exec "$@"
