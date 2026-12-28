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

## Server-side search

The All In One route checks its own session and service permission on every
request. The main Pages project handles signed POST /api/search requests.
Only masked previews and the existing unlock token cross this API. Queries
requiring more than one page use a bounded in-memory job scoped to the
account, session and search criteria. No persistent local search index is
required. On cutover disable abc-preindex.timer and abc-index-control.service
and stop abc-preindex.service. Retain the legacy cache for rollback until
its removal is approved. The family and paid unlock flows remain separate.

## Publishing a matching main-engine release

1. From ops/abc-upstream run python build_ranges.py EXPORT PRIVATE_OUTPUT
   with indexed_gzip 1.x and Python 3.11+. Use the exact compressed files
   uploaded by the main exporter. Single-part R2 object ETags must match.
   Rebuild these artifacts whenever source shards change.
2. Upload ranges.bin to the private VOTER_BUCKET under the content-specific
   key in ranges.json. Treat the binary as private source data. Never put
   either generated file under dist or in Git. The Pages data handler only
   allows the manifest and public-facing authenticated shard paths.
3. In the existing abc-bd Pages source copy functions/api/search.js from
   ops/abc-upstream, ranges.json as functions/api/_abcRanges.json, and
   backend/lib/abcEngineNameAliases.json as functions/api/_abcAliases.json.
   Keep the original auth functions, R2 binding, and encrypted SSO_SECRET.
   Run node --test ops/abc-upstream/search.test.mjs from the repo root.
4. Deploy the existing Pages project with Wrangler. Verify an unsigned POST
   is rejected, and compare signed hits, empty searches and split-page results
   before deploying the All In One adapter. A changed shard fails closed until
   the corresponding range directory and private binary have been published.
