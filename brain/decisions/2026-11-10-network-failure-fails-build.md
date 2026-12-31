# A network failure fails the build

Owner decision of 2026-11-10, from [#235](https://github.com/sferarc/rollup-plugin-import-cdn/issues/235). Shipped in the next major.

## Decision

When every CDN attempt for a specifier ends in a network error or a timeout, `resolveDependency` throws the same `Failed to fetch <name> from <url>: <reason>` lines an HTTP error produces, with `cause` set to the last error. The option `onNetworkFailure: "external"` restores the old behaviour: a Rollup warning and the import left to the next plugin or Rollup. The default is `"fail"`; any other value throws when the plugin is created (`src/index.ts`, `src/load.ts`).

## Why

The old warning let the build pass with a bundle that throws at runtime on a bare specifier, while an HTTP 404 from the same CDN failed the build. Unreachable and refused should not differ in whether the build succeeds.

## Not changed

A custom `priority` function that returns `undefined` for every entry is still a silent skip. Under `vite dev` a failed request is still forgotten on the next page load, whichever value is set ([[architecture/resolution]]).

## How it could be undone by accident

Moving the `onNetworkFailure` check in `resolveDependency` so the default warns again, or a test that relies on a mock fetch throwing for an unknown URL without setting the option; those tests set `onNetworkFailure: "external"` themselves.
