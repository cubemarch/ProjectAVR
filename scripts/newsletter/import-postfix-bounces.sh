#!/usr/bin/env bash
# Run on the Postfix host, with Docker access to the web container. Overlap is intentional.
set -euo pipefail
container=${LUSTXR_CONTAINER:-lustxr}
journalctl --since "24 hours ago" -t postfix/smtp -t postfix/relay -o cat --no-pager |
    awk '/status=bounced/ && /dsn=5\./' |
    docker exec -i "$container" node server/newsletter/bounces.js
