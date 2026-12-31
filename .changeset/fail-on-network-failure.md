---
"rollup-plugin-import-cdn": major
---

Fail the build when every CDN attempt for an import fails with a network error or a timeout, as an HTTP error status already does. Before, the plugin warned and left the import for Rollup, so the build passed with a bundle that throws at runtime on a bare specifier. Migration: pass `onNetworkFailure: "external"` to keep the warning and the old behaviour.
