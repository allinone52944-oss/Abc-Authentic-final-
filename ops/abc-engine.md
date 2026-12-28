# ABC Engine rollout

Use Node 20.20 or later. Set ABC_ENGINE_UPSTREAM=https://abc-bd.pages.dev
and ABC_ENGINE_SSO_SECRET in the backend service environment or protected
backend/.env. Use the same fresh secret text on both servers. Never prefix
these settings for browser builds or log cookies or request bodies.

1. Check the upstream protects every data file and API without a valid
   session. Only serve trusted scripts because they run on the site origin.
2. From backend run npm ci --omit=dev and npm run migrate. Restart
   abc-authentic.service. Publish the matching static frontend.
3. Include ops/abc-engine.nginx.conf in the tunnel and direct TLS server
   blocks with the existing $abc_forwarded_ip mapping. Run sudo nginx -t
   before sudo systemctl reload nginx. Bypass edge caches for /abc-engine,
   /abc-engine/* and /abc-engine.html. Purge stale dashboard and navigation assets.
4. Test a private window: /abc-engine/config.js and /abc-engine/data/manifest.json
   must return 401. Log in, open the card and inspect the local URLs and
   scoped HttpOnly cookies. Log out and repeat the protected resource checks.
   A session predating rollout uses the local refresh page once.

## Background area search

Install abc-preindex.service and abc-preindex.timer from ops in /etc/systemd/system.
Use systemctl daemon-reload and systemctl enable --now abc-preindex.timer.
The worker uses the backend directory and its existing ABC configuration. Run
only one timer per private search store. The worker writes compact SQLite
files and revision markers in backend/private/abc-search by default. Keep
that directory outside the web root and Git. No raw area download is saved.

Check coverage.json for the latest completed area count, record count and
failures in this batch. Check journalctl -u abc-preindex.service for timings.
The oneshot unit shows activating while it works. The timer resumes after
five minutes. The worker processes one area at a time and holds publication
until its row count matches the manifest. Existing readers keep their
snapshot during atomic replacement. A manifest generation or signing-key
change causes revalidation. Older SQLite indexes remain readable during
migration. Failed areas are deferred for one batch. Keep at least 6 GiB free
or new work pauses. To pause between batches, stop abc-preindex.timer.

## Adaptive background CPU limit

On Linux with cgroup v2, install ops/abc_index_control.py as root-owned
/usr/local/libexec/abc_index_control.py (0644) and abc-index-control.service
in /etc/systemd/system. Run systemctl daemon-reload and systemctl enable
--now abc-index-control.service. No web or worker restart is required.
The controller only adjusts abc-preindex.service. The unit's configured
CPUQuota remains 60%. Read /sys/fs/cgroup/system.slice/abc-preindex.service/cpu.max
for the effective quota while a batch runs. The two numbers are budget and
period in microseconds. See journalctl -u abc-index-control for transitions.

The 5-second samples include loopback health latency, web CPU consumption
and stalls, available memory, host idle time and I/O and memory pressure.
Limits are percentages of one core. Steady idle allows 90%, normal load
60%, busy 30%. Severe pressure pauses the background cgroup for up to
three samples, then allows 5% for I/O progress. Recovery steps require
three consecutive favorable samples. Stop and disable the controller to
unfreeze the worker and restore the static 60% quota.
