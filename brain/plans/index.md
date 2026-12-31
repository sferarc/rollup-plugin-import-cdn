# Plans

GitHub Issues are the source of truth for todos, pending work, progress and the roadmap: [issues labelled `product:rollup-plugin-import-cdn`](https://github.com/sferarc/rollup-plugin-import-cdn/issues?q=is%3Aissue+is%3Aopen+label%3Aproduct%3Arollup-plugin-import-cdn). Notes here keep the vision, the phases and planning detail that does not fit an issue; they are not a todo list.

## Vision

Let a Rollup or Vite build import ESM packages and URLs from a CDN and bundle them like local code, with exact versions, an on-disk cache and integrity checks so builds stay reproducible.

## Phases

- **Close the known gaps (done).** Every item in [[2026-10-20-plugin-gaps]] is done or decided.
- **First release from this repository (done).** `0.4.0` published on 2026-11-01. Tracked in [#111](https://github.com/sferarc/rollup-plugin-import-cdn/issues/111): the npm trusted publisher ([#108](https://github.com/sferarc/rollup-plugin-import-cdn/issues/108)), enabling releases ([#109](https://github.com/sferarc/rollup-plugin-import-cdn/issues/109)) and merging the `0.4.0` version pull request ([#110](https://github.com/sferarc/rollup-plugin-import-cdn/issues/110)). See [[decisions/2026-10-08-release-off-until-enabled]] and [[development/release]].
- **Keep the built-in CDNs honest (done).** The URL shapes the plugin relies on were checked by hand with `curl`; a weekly live build now checks them ([#115](https://github.com/sferarc/rollup-plugin-import-cdn/issues/115), closed 2026-11-01, [[development/testing]]). The default `priority` moves from Skypack, which served React 17 for pinned 18.x and 19.x versions, to esm.sh ([#116](https://github.com/sferarc/rollup-plugin-import-cdn/issues/116), closed 2026-11-02, [[decisions/2026-11-01-default-priority-esm-sh]]).
- **Listing and positioning (done).** [#154](https://github.com/sferarc/rollup-plugin-import-cdn/issues/154), closed 2026-11-10: the npm description and keywords ([#151](https://github.com/sferarc/rollup-plugin-import-cdn/issues/151)), the README opening ([#152](https://github.com/sferarc/rollup-plugin-import-cdn/issues/152)) and a runnable Vite example ([#153](https://github.com/sferarc/rollup-plugin-import-cdn/issues/153)). The repository metadata, the sferadev.com docs page and the sponsor items are the owner's, in sferarc/hq ([hq#888](https://github.com/sferarc/hq/issues/888), [hq#889](https://github.com/sferarc/hq/issues/889), [hq#890](https://github.com/sferarc/hq/issues/890)), all open.
- **Findable by agents (done, two items left).** [#158](https://github.com/sferarc/rollup-plugin-import-cdn/issues/158), closed 2026-11-10: [#151](https://github.com/sferarc/rollup-plugin-import-cdn/issues/151), [#157](https://github.com/sferarc/rollup-plugin-import-cdn/issues/157), [#152](https://github.com/sferarc/rollup-plugin-import-cdn/issues/152), [#155](https://github.com/sferarc/rollup-plugin-import-cdn/issues/155), [#156](https://github.com/sferarc/rollup-plugin-import-cdn/issues/156), [#191](https://github.com/sferarc/rollup-plugin-import-cdn/issues/191) and [#200](https://github.com/sferarc/rollup-plugin-import-cdn/issues/200). Still open: the Context7 submission ([#181](https://github.com/sferarc/rollup-plugin-import-cdn/issues/181)), the owner's, and the `llms.txt` listing on sferarc.com ([sferarc/platform#2954](https://github.com/sferarc/platform/issues/2954)).
- **Fail on network errors, next major (current).** [#235](https://github.com/sferarc/rollup-plugin-import-cdn/issues/235): the build fails when every CDN attempt is a network error, with an opt-out. [#236](https://github.com/sferarc/rollup-plugin-import-cdn/issues/236) (retry with backoff) and [#237](https://github.com/sferarc/rollup-plugin-import-cdn/issues/237) (proxy docs) ship with or before it.

The repository has been in maintenance scope since 2026-11-07; work is filed as plain issues.

## Plan notes

One file per plan.

- [[2026-10-20-plugin-gaps]]: fixes for the known gaps and untested areas, ordered by risk and cost; every item done or decided by 2026-10-21
