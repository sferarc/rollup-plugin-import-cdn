---
"rollup-plugin-import-cdn": minor
---

Retry a CDN request that answered HTTP 408, 429 or 5xx, or failed with a network error or a timeout, before moving to the next CDN, so a single busy response from esm.sh no longer fails the build. The new `retries` option takes a count or `{ attempts, delayMs }`, defaults to two retries starting at 500 ms with exponential backoff, and honours a `Retry-After` header up to the `timeout`. Set `retries: 0` to keep the old behaviour.
