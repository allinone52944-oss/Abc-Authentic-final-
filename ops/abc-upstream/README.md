# ABC upstream deployment

Run build_ranges.py on the immutable export, then run
`python build_family.py EXPORT_DIR ranges.json` before installing the directory as
`functions/api/_abcRanges.json`. The family builder checks every source digest
and row count. Keep the generated JSON, seek dictionaries and export private.
Upload the dictionary file to the private bucket key named in the directory.
Only the authenticated function should access these files.

Copy functions/api/search.js to the same path in the Pages project. Copy
engines/abc-engine/family.mjs from All In One to the Pages project root as
family.mjs. Keep this module outside the public build directory. Apply
family-ui.patch, family-timing.patch family-visible.patch family-compact.patch and then family-latency.patch to the original server-search
React source if not already applied. Build with npm run build and deploy the
Pages project including functions. Run the Node tests with the backend
dependencies installed.

The run directory maps row offsets to anonymous groups within each shard.
Explicit house matches may cross groups, so those still use the broader
lookup. Missing run metadata falls back to the previous lookup.

## Bounded first read
Run python build_first.py EXPORT_DIR PRIVATE_DIR PATH_TO_RANGES_JSON after
generating the ranges. Upload PRIVATE_DIR/first.bin to the same private bucket
using the key in PRIVATE_DIR/_abcFirst.json. Copy _abcFirst.json next to
functions/api/search.js outside dist. Deploy Pages before the gateway.
Do not publish generated files or remove objects used by older deployments.
The signed smallPage request reads at most 3072 rows. If fewer than 30
preferred results match and the area continues, the gateway searches
the complete column index. No search response is cached.

## Full index v1

Use Node 20+ in this directory. Keep PRIVATE_DIR outside Git, dist, public
and the Pages routing tree. Use a fresh directory for a changed format or
normalization. Use the same immutable export for all three builders.

    node build_full.cjs EXPORT_DIR PRIVATE_DIR PATH_TO_RANGES_JSON
    node pack_full.cjs EXPORT_DIR PRIVATE_DIR PATH_TO_RANGES_JSON
    node verify_full.cjs PRIVATE_DIR EXPORT_DIR/manifest.json
    node --test search.test.mjs

The builder checks source digests and row counts. The packer checks all
segment boundaries, row counts and the sparse UTF-16 line offsets. It writes
a bit-sliced gram filter and independent gzip columns for 8192-row segments.
The verifier reads a deterministic sample from every area, checks the
candidate masks against stored terms, compares the first 30 matches with a
linear reference, and validates pack hashes, offsets and total counts.
Filters may produce extra candidates. The Worker checks exact normalized
field values for every candidate. Keep normalization and the gram hash
identical between builder, packer and Worker. Rebuild when they change.

Check bucket usage and billing headroom before publishing. The 3.9 GB
build guard is a secondary safeguard for this export. Account-wide Standard
storage, operation counts, daily Worker use and overlapping versions matter
for free-tier eligibility. A selective lookup can use multiple Worker and R2
requests. Upload each numbered .pack to the private bucket at the exact
SHA-256 object key given by the corresponding .meta file. Confirm uploads
and copy only _abcFull.json into functions/api alongside the other private
directories. Keep the /data allowlist limited to the original manifest and
shards. Apply full-ui.patch after family-latency.patch. Build the UI, deploy
Pages with its functions, verify signed calls and then release the gateway.
Keep prior objects for rollback. Revert the gateway before reverting Pages.

The gateway forwards signed operations with a validated search query.
Short results can display confirmed preferred hits before the final response.
Only the final set includes lower-priority literal matches. The gateway
retains the running job between polls, and never downloads or indexes an
entire shard for search. Incomplete reads fail closed.

Apply render-ui.patch after full-ui.patch in the Pages source tree.
Build with npm run build. With Chrome and playwright-core installed, run
`node render-smoke.cjs /path/to/dist` from this directory. Each viewport
uses a fresh browser context with intercepted requests and a synthetic
450 ms response. The timer includes two animation frames and requires
all 30 cards at full opacity. This measures UI behavior, not backend latency.

## Private continuation and family pages

Run `python build_first.py EXPORT_DIR NEXT_DIR RANGES_JSON --continuation`.
Upload NEXT_DIR/first.bin under the private key inside NEXT_DIR/_abcFirst.json
and install this directory file as functions/api/_abcNext.json. Keep the
original _abcFirst.json for the initial 3,072 rows. The second segment ends
at row 8,192. Only ordered preferred matches can terminate the query early.

Run `node pack_family.mjs EXPORT_DIR FAMILY_DIR SHARD_ID ...` to prepare
the first 8,192 centers per selected shard. The first rollout covers
Muradnagar (2a62f5c8743a). All rows of the shard participate in the house
and locality lookup. Rebuild when the ranking module or export changes.
Upload FAMILY_DIR/family.bin under the key in FAMILY_DIR/_abcFamily.json
and install that file as functions/api/_abcFamily.json. These private
artifacts contain source data. Never put them under dist or in Git.
Install the upstream function before rolling out the gateway. Missing
coverage falls back to the existing authenticated search and ranking paths.

Apply family-scope.patch after render-ui.patch. Deploy Pages before the
gateway. The gateway requests same-electoral-area matches with localOnly,
skipping precomputed family pages. Identical house strings outside the area
are excluded. The panel labels the scope and all relationships are estimates.
