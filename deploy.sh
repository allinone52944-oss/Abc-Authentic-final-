#!/bin/bash
# Never stop the active service to deploy. Serialize pulls and traffic switches.
set -euo pipefail
cd /opt/all-in-one-abc-authentic
exec 9>.git/rolling-deploy.lock
flock -n 9 || { echo 'Deployment already running' >&2; exit 1; }
git fetch -q origin main
git merge --ff-only origin/main
test "$(git rev-parse HEAD)" = "$(git rev-parse origin/main)"
exec python3 -u ops/rolling.py
