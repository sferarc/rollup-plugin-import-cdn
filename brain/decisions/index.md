# Decisions

Dated records of choices a later change could undo by accident. Each says what was decided, why, and what would reopen it. Newest first.

- [[2026-11-10-network-failure-fails-build]]: a build fails when every CDN attempt ends in a network error, from 1.0.0, with `onNetworkFailure: "external"` to opt out
- [[2026-11-01-default-priority-esm-sh]]: the default `priority` is `["esm.sh"]` from 0.5.0, since Skypack serves stale versions for unpinned imports
- [[2026-10-21-node-only]]: running outside Node is not planned until someone asks
- [[2026-10-16-integrity-mismatch-fails-build]]: a body that fails its `integrity` entry throws instead of falling back to the next CDN
- [[2026-10-08-release-off-until-enabled]]: `release.yml` does nothing until `RELEASE_ENABLED` is `true` (set on 2026-11-01), and publishes through trusted publishing only
- [[2026-10-08-standalone-repository]]: the plugin leaves the SferaDev/SferaDev monorepo for its own repository
- [[2026-09-14-es-module-lexer-minimal]]: import offsets come from `es-module-lexer/minimal`, not the default entry
