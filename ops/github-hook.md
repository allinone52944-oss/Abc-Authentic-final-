# GitHub push deployment

The repository webhook sends push events as JSON to `https://abc-authentic.store/hooks/github/deploy` with SSL verification enabled. The receiver accepts only signed main pushes for the configured repository ID and name. It never executes a supplied commit or command. The deployment service fetches origin/main independently and requires a fast-forward.

The receiver runs as a separate dynamic user on loopback port 3188. Keep the secret at `/etc/abc-github-hook/secret` readable only by root. Use the exact same value in GitHub. Never store it in this repository. The nginx snippet goes inside the HTTPS server block. Install the receiver as `/usr/local/lib/abc-github-hook.py` and the service, path and timer units in `/etc/systemd/system/`. Updating the checked-out files alone does not replace those installed copies.

The path unit watches a pending marker. A push during a deployment leaves the marker for the next run. The deployment service removes the marker before fetching. The persistent calendar timer reconciles at 00, 06, 12 and 18 UTC. Check the receiver, path and timer after reboot.

```sh
systemctl is-active abc-github-hook.service abc-authentic-deploy.path abc-authentic-deploy.timer
systemctl list-timers abc-authentic-deploy.timer
journalctl -u abc-github-hook.service -u abc-authentic-deploy.service -n 40
git rev-parse HEAD
cat .deploy-state
```

A 202 confirms the trigger was queued. A 204 acknowledges a ping, an ignored branch or a duplicate. Check the final verified revision in the deployment journal and .deploy-state. For immediate recovery, start abc-authentic-deploy.service. Do not restart the serving backend directly.

## Choosing a deployment path

The deployer compares the last verified commit in .deploy-state with the fetched main revision. Both sides of a rename count. A failed check leaves the previous verified revision in place.

- Markdown in the repository root, docs/ or ops/ requires only the serving slot health check.
- Browser HTML, CSS and JS in frontend/ also get a byte comparison through local HTTPS for each existing changed file. Bump versioned asset references for CDN and browser caches. The check verifies the origin, not every cache.
- Shared manual order scripts, abc-unlock.js, data files, fonts, backend or engine changes and unknown paths require the full rolling switch. A single such file selects this path for the whole release.

When adding a server dependency on any browser asset, exclude that asset from the static path in ops/rolling.py and update ops/test_rolling.py. Measure deployment duration with the difference between ExecMainExitTimestampMonotonic and ExecMainStartTimestampMonotonic in systemctl show abc-authentic-deploy.service, in microseconds. This excludes webhook transit time.
