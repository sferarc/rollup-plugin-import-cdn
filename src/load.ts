import { createHash, randomUUID } from "node:crypto";
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import path from "node:path";
// The minimal build keeps the v2 import record shape (`s`/`e` specifier offsets) that the
// rewrite below relies on. The default entry point in es-module-lexer 3 reports tagged
// records with renamed fields, so `s` and `e` read as undefined there and every import was
// replaced with the whole module source.
import { init, parse } from "es-module-lexer/minimal";
import { hasIntegrity, integrityOf, verifyIntegrity } from "./integrity";
import type { AvailableCDNs, Dependency, PluginOptions, RetryOptions } from "./types";

// The plugin wires these to Rollup's `this.warn` and `this.debug`; omitted, messages are dropped.
export interface Logger {
	warn(message: string): void;
	debug(message: string): void;
}

const silent: Logger = { warn: () => {}, debug: () => {} };

const isUrl = (value: string) => /^(http(s){0,1}:){0,1}\/\//.test(value);

// `./x`, `../x`, `/x` or `//host/x`: anything that needs a base URL to fetch.
export const isRelativeReference = (value: string) => /^\.{0,2}\//.test(value);

// `name` is `pkg` or `@scope/pkg`; `subpath` is the rest, starting with `/`, `?` or `#` or,
// when the specifier carries its own version, with `@`.
function splitSpecifier(key: string): { name: string; subpath: string } {
	const [, name = key, subpath = ""] = /^(@[^/]+\/[^/@?#]+|[^/@?#]+)(.*)$/.exec(key) ?? [];
	return { name, subpath };
}

// A query such as esm.sh's `?dev` ends the path, so `/+esm` goes before it.
function splitQuery(key: string): [path: string, query: string] {
	const index = key.search(/[?#]/);
	return index === -1 ? [key, ""] : [key.slice(0, index), key.slice(index)];
}

const withVersion = (key: string, version?: string) => {
	const { name, subpath } = splitSpecifier(key);
	if (!version || subpath.startsWith("@")) return key;
	return `${name}@${version}${subpath}`;
};

const parseCDN: Record<AvailableCDNs, (key: string, version?: string) => string> = {
	skypack: (key, version) => `https://cdn.skypack.dev/${withVersion(key, version)}`,
	"esm.sh": (key, version) => `https://esm.sh/${withVersion(key, version)}`,
	jsdelivr: (key, version) => {
		const [path, query] = splitQuery(withVersion(key, version));
		return `https://cdn.jsdelivr.net/npm/${path}/+esm${query}`;
	},
};

function pinnedVersion(key: string, versions: PluginOptions["versions"]) {
	// A Map keeps inherited names such as `constructor` from reading as entries.
	const entries = new Map(Object.entries(versions ?? {}));
	const exact = entries.get(key);
	if (exact) return exact;
	const { name, subpath } = splitSpecifier(key);
	return subpath.startsWith("@") ? undefined : entries.get(name);
}

// Only the path names the package version; a query or fragment can carry any text. Skypack
// serves the code from `/-/<pkg>@v<x.y.z>-<hash>/...` and its pinned URLs from `/pin/` alike.
function isPinnedUrl(value: string) {
	if (!URL.canParse(value)) return false;
	const { pathname } = new URL(value);
	return (
		/@\d+\.\d+\.\d+(?:-[\w.-]+)?(?:\+[\w.-]+)?(?=\/|$)/.test(pathname) ||
		/^\/(?:-|pin)\/(?:@[^/]+\/)?[^/@]+@v\d+\.\d+\.\d+-[\w.-]+\//.test(pathname)
	);
}

// Skypack serves an unbuildable package as HTTP 200 from `/error/build:<pkg>`, a module that throws.
function isSkypackError(value: string) {
	if (!URL.canParse(value)) return false;
	const { hostname, pathname } = new URL(value);
	return hostname === "cdn.skypack.dev" && /^\/error\/[\w-]+:/.test(pathname);
}

const escapeRegExp = (value: string) => value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

// Skypack can serve another release for `/react@18.2.0`; its code then imports only `/-/react@v<other>-<hash>/`.
function skypackServedVersion(requested: string, main: string): string | undefined {
	if (!URL.canParse(requested)) return;
	const { hostname, pathname } = new URL(requested);
	if (hostname !== "cdn.skypack.dev") return;
	const pin = /^\/((?:@[^/]+\/)?[^/@]+)@(\d+\.\d+\.\d+(?:-[\w.-]+)?)(?:\+[\w.-]+)?(?=\/|$)/.exec(
		pathname,
	);
	const [, name, version] = pin ?? [];
	if (!name || !version) return;
	const prefix = `/-/${escapeRegExp(name)}@v`;
	if (new RegExp(`${prefix}${escapeRegExp(version)}-`).test(main)) return;
	return new RegExp(`${prefix}(\\d+\\.\\d+\\.\\d+[\\w.-]*?)-\\w+/`).exec(main)?.[1];
}

// jsDelivr serves a `+esm` file it cannot build as HTTP 200: a `/** Failed to bundle ... */` comment, then a throw.
function jsdelivrBuildError(url: string, main: string): string | undefined {
	if (!URL.canParse(url)) return;
	const { hostname, pathname } = new URL(url);
	if (hostname !== "cdn.jsdelivr.net" || !pathname.endsWith("/+esm")) return;
	return /^\s*\/\*[\s*]*(Failed to bundle\b[^\n]*)/.exec(main)?.[1]?.trim();
}

// A captive portal or a soft error page answers 200 with HTML, which no module can start with.
export const isHtmlPage = (main: string) =>
	/^\s*<(?:!doctype\s+html|html|head|body)[\s>]/i.test(main);

const isHttpUrl = (value: unknown): value is string =>
	typeof value === "string" && URL.canParse(value) && /^https?:$/.test(new URL(value).protocol);

const cacheFile = (dir: string, cdnUrl: string) =>
	path.join(dir, `${createHash("sha256").update(cdnUrl).digest("hex")}.json`);

const errorMessage = (error: unknown) => (error instanceof Error ? error.message : String(error));

function warnCache(logger: Logger, action: string, file: string, cdnUrl: string, reason: string) {
	logger.warn(`Could not ${action} cache entry ${file} for ${cdnUrl}: ${reason}`);
}

async function readCache(
	dir: string,
	cdnUrl: string,
	logger: Logger,
): Promise<Pick<Dependency, "url" | "main"> | null> {
	const file = cacheFile(dir, cdnUrl);
	let entry: unknown;
	try {
		entry = JSON.parse(await readFile(file, "utf8"));
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
			warnCache(logger, "read", file, cdnUrl, errorMessage(error));
		}
		return null;
	}
	const { url, main } = (entry ?? {}) as Record<string, unknown>;
	if (isHttpUrl(url) && typeof main === "string") return { url, main };
	warnCache(logger, "read", file, cdnUrl, "expected an http(s) `url` and a string `main`");
	return null;
}

async function writeCache(
	dir: string,
	cdnUrl: string,
	entry: Pick<Dependency, "url" | "main">,
	logger: Logger,
) {
	const file = cacheFile(dir, cdnUrl);
	const temporary = `${file}.${process.pid}.${randomUUID()}.tmp`;
	try {
		await mkdir(dir, { recursive: true });
		await writeFile(temporary, JSON.stringify(entry));
		await rename(temporary, file);
	} catch (error) {
		await rm(temporary, { force: true }).catch(() => {});
		warnCache(logger, "write", file, cdnUrl, errorMessage(error));
	}
}

function resolveDependencyUrls(key: string, options: PluginOptions): string[] {
	if (key.startsWith("/") || key.startsWith("file://") || key.startsWith(".")) return [];

	if (isUrl(key)) return [key];

	const priorities = options.priority ?? ["esm.sh"];
	const version = pinnedVersion(key, options.versions);
	// An npm name has no `:` and does not start with `#`, so `virtual:x`, `data:...` or a
	// package.json `imports` key such as `#internal` belongs to another plugin, not a built-in
	// CDN. A custom function still sees it and may map a scheme such as `npm:` itself.
	const notPackageName = /^[a-z][a-z\d+.-]*:/i.test(key) || key.startsWith("#");

	return priorities.flatMap((cdn, index) => {
		if (typeof cdn !== "string") {
			// A function returns undefined for a specifier it does not serve, so no request is made.
			const url: unknown = cdn(key, version);
			if (url == null) return [];
			// A relative result cannot be fetched by the global `fetch` or serve as a base for the module's own imports.
			if (typeof url !== "string" || !URL.canParse(url)) {
				const shown = typeof url === "string" ? JSON.stringify(url) : String(url);
				throw new Error(
					`[rollup-plugin-import-cdn] priority[${index}] returned ${shown} for ${key}; expected an absolute URL or undefined`,
				);
			}
			return [url];
		}
		return notPackageName ? [] : [parseCDN[cdn](key, version)];
	});
}

function describeError(error: unknown): string {
	if (!(error instanceof Error)) return String(error);
	const { cause } = error as { cause?: unknown };
	if (cause instanceof Error && cause.message) return `${error.message} (${cause.message})`;
	return error.message;
}

// Statuses a CDN may answer differently on the next request; a 404 stays kept.
export const isTransientStatus = (status: number) =>
	status === 408 || status === 429 || status >= 500;

const DEFAULT_RETRIES = { attempts: 2, delayMs: 500 };
// Node runs a setTimeout longer than this after 1ms, which would time out every request.
export const MAX_TIMER_MS = 2 ** 31 - 1;
// With `timeout` disabled, a longer `Retry-After` still moves on rather than stalling the build.
const MAX_RETRY_AFTER_MS = 30_000;

// The response or error `fetchWithRetries` settled with, mapped to the requests it took.
const requestCounts = new WeakMap<object, number>();

const requestsMade = (value: unknown) =>
	(typeof value === "object" && value !== null && requestCounts.get(value)) || 1;

const afterRequests = (reason: string, value: unknown) => {
	const requests = requestsMade(value);
	return requests > 1 ? `${reason} after ${requests} attempts` : reason;
};

// Delta seconds or an HTTP date, per RFC 9110; undefined when absent or unreadable.
export function retryAfterMs(value: string | null | undefined, now = Date.now()) {
	const trimmed = value?.trim();
	if (!trimmed) return;
	if (/^\d+$/.test(trimmed)) return Number(trimmed) * 1000;
	// Every HTTP date format names the month, which keeps Date.parse from reading "1.5" as a date.
	if (!/[a-z]/i.test(trimmed)) return;
	const date = Date.parse(trimmed);
	return Number.isNaN(date) ? undefined : Math.max(0, date - now);
}

export function retryPolicy(retries: PluginOptions["retries"]): Required<RetryOptions> {
	if (retries === undefined) return DEFAULT_RETRIES;
	if (typeof retries === "number") return { ...DEFAULT_RETRIES, attempts: retries };
	return { ...DEFAULT_RETRIES, ...retries };
}

// Each call to `request` is one attempt with its own timeout; a 404 or an OK response is returned at once.
export async function fetchWithRetries<
	T extends { status?: number; headers?: { get(name: string): string | null } },
>(
	url: string,
	request: () => Promise<T>,
	{ attempts, delayMs }: Required<RetryOptions>,
	timeout: number,
	logger: Logger = silent,
): Promise<T> {
	for (let retry = 0; ; retry++) {
		let wait = Math.min(delayMs * 2 ** retry, MAX_TIMER_MS);
		let reason: string;
		try {
			const response = await request();
			const status = response.status ?? 0;
			const retryAfter = retryAfterMs(response.headers?.get("retry-after"));
			if (
				retry >= attempts ||
				!isTransientStatus(status) ||
				(retryAfter !== undefined && retryAfter > (timeout || MAX_RETRY_AFTER_MS))
			) {
				requestCounts.set(response, retry + 1);
				return response;
			}
			if (retryAfter !== undefined) wait = retryAfter;
			reason = `HTTP ${status}`;
		} catch (error) {
			if (retry >= attempts) {
				if (typeof error === "object" && error !== null) requestCounts.set(error, retry + 1);
				throw error;
			}
			reason = describeError(error);
		}
		logger.debug(
			`Retrying ${url} in ${wait}ms after ${reason} (retry ${retry + 1} of ${attempts})`,
		);
		await new Promise((resolve) => setTimeout(resolve, wait));
	}
}

function formatAttempts(name: string, attempts: { url: string; reason: string }[]): string {
	return attempts
		.map(
			({ url, reason }) =>
				`[rollup-plugin-import-cdn] Failed to fetch ${name} from ${url}: ${reason}`,
		)
		.join("\n");
}

// `checked` collects the URLs a returned module was verified against, `hinted` those logged without
// an entry, `reusable` the pinned URLs whose fetched response was returned, `uncached` the unpinned
// URLs logged as skipped by `cache`.
export async function resolveDependency(
	name: string,
	options: PluginOptions,
	logger: Logger = silent,
	checked?: Set<string>,
	hinted?: Set<string>,
	reusable?: Set<string>,
	uncached?: Set<string>,
): Promise<Dependency | null> {
	const urls = resolveDependencyUrls(name, options);
	if (urls.length === 0) return null;

	const { fetchImpl, cache, integrity } = options;
	const attempts: { url: string; reason: string }[] = [];
	let sawHttpError = false;
	let lastError: unknown;
	const verify = (urls: string[], main: string) => {
		const matched = verifyIntegrity(urls, main, integrity);
		for (const url of matched) checked?.add(url);
		// The final URL is named too, since a cached redirect is only trusted when both have entries.
		if (!integrity || matched.length > 0) return;
		const value = integrityOf(main);
		for (const url of new Set(urls)) {
			if (hinted?.has(url)) continue;
			hinted?.add(url);
			logger.debug(`No integrity entry for ${url}: ${value}`);
		}
	};
	const fail = (url: string, reason: string) => {
		attempts.push({ url, reason });
		logger.debug(`Failed to fetch ${name} from ${url}: ${reason}`);
	};

	for (const cdnUrl of urls) {
		const cacheable = cache !== undefined && isPinnedUrl(cdnUrl);
		if (cacheable) {
			const cached = await readCache(cache, cdnUrl, logger);
			// The cached `url` is the base for relative imports and is not covered by the hash of
			// `main`, so a checked URL only trusts it when it is unchanged or has an entry of its own.
			if (
				cached &&
				!isSkypackError(cached.url) &&
				!skypackServedVersion(cdnUrl, cached.main) &&
				!jsdelivrBuildError(cached.url, cached.main) &&
				!isHtmlPage(cached.main) &&
				(cached.url === cdnUrl ||
					!hasIntegrity(cdnUrl, integrity) ||
					hasIntegrity(cached.url, integrity))
			) {
				verify([cdnUrl, cached.url], cached.main);
				return { name, ...cached };
			}
		}

		let fetched: Pick<Dependency, "url" | "main">;
		try {
			const response = await fetchImpl(cdnUrl);
			if (!response.ok) {
				sawHttpError = true;
				fail(cdnUrl, afterRequests(`HTTP ${response.status ?? "error"}`, response));
				continue;
			}
			if (isSkypackError(response.url || cdnUrl)) {
				sawHttpError = true;
				fail(cdnUrl, `Skypack could not build the package (${response.url || cdnUrl})`);
				continue;
			}
			const main = await response.text();
			const served = skypackServedVersion(cdnUrl, main);
			if (served) {
				sawHttpError = true;
				fail(cdnUrl, `Skypack served version ${served} instead`);
				continue;
			}
			const buildError = jsdelivrBuildError(response.url || cdnUrl, main);
			if (buildError) {
				sawHttpError = true;
				fail(cdnUrl, `jsDelivr could not build the package (${buildError})`);
				continue;
			}
			if (isHtmlPage(main)) {
				sawHttpError = true;
				fail(
					cdnUrl,
					`served an HTML page instead of a JavaScript module (${response.url || cdnUrl})`,
				);
				continue;
			}
			// Custom and mocked fetches can leave `url` empty; without a base the rewrite is a no-op.
			fetched = { url: response.url || cdnUrl, main };
		} catch (error) {
			lastError = error;
			fail(cdnUrl, afterRequests(describeError(error), error));
			continue;
		}

		// Outside the try: a mismatch means tampered content, so it fails rather than trying the next CDN.
		verify([cdnUrl, fetched.url], fetched.main);
		if (cacheable) await writeCache(cache, cdnUrl, fetched, logger);
		if (cache !== undefined && !cacheable && !uncached?.has(cdnUrl)) {
			uncached?.add(cdnUrl);
			logger.debug(
				`Not caching ${cdnUrl}: it is not pinned to an exact version, so every build fetches it`,
			);
		}
		if (isPinnedUrl(cdnUrl)) reusable?.add(cdnUrl);

		return { name, ...fetched };
	}

	const detail = formatAttempts(name, attempts);
	if (sawHttpError || options.onNetworkFailure !== "external") {
		const error = new Error(detail);
		// tsconfig targets ES2020, which lacks the ErrorOptions constructor overload.
		if (lastError !== undefined) Object.assign(error, { cause: lastError });
		throw error;
	}

	logger.warn(`Could not resolve dependency ${name}\n${detail}`);

	return null;
}

export async function loadHook(key: string, options: PluginOptions, logger: Logger = silent) {
	const dependency = await resolveDependency(key, options, logger);
	if (!dependency) return;
	return rewriteImports(dependency);
}

// Matches `.url` after `import.meta`, but not `.urls` or an assignment a literal cannot take.
const IMPORT_META_URL = /\s*\.\s*url(?![\w$])(?!\s*=(?!=))/y;

const isStylesheet = (url: string) => URL.canParse(url) && /\.css$/i.test(new URL(url).pathname);

// `fonts/x.woff2`, `./x`, `/x` or `//host/x`; not `data:`, `https:`, `#id` (an SVG reference) or empty.
const isCssRelativeReference = (value: string) =>
	value !== "" && !value.startsWith("#") && !/^[a-z][a-z\d+.-]*:/i.test(value);

const CSS_STRING = String.raw`"(?:[^"\\\n]|\\.)*"|'(?:[^'\\\n]|\\.)*'`;
// Comments and other strings match too, so a `url(` inside one is skipped rather than rewritten.
const CSS_REFERENCE = new RegExp(
	String.raw`\/\*[\s\S]*?(?:\*\/|$)|@import\s*(${CSS_STRING})|\burl\(\s*(${CSS_STRING}|[^\s"'()\\]*)\s*\)|${CSS_STRING}`,
	"gi",
);

// Emitted with the app's CSS, a relative reference would resolve against the app instead of the CDN.
function rewriteStylesheet({ url, main }: Dependency) {
	return main.replace(CSS_REFERENCE, (match, imported?: string, linked?: string) => {
		const reference = imported ?? linked;
		if (reference === undefined) return match;
		const value = /^["']/.test(reference) ? reference.slice(1, -1) : reference;
		// A CSS escape would need decoding first; such references are rare enough to leave.
		if (value.includes("\\") || !isCssRelativeReference(value)) return match;
		const href = new URL(value, url).href.replace(/["\\]/g, "\\$&");
		const at = match.lastIndexOf(reference);
		return `${match.slice(0, at)}"${href}"${match.slice(at + reference.length)}`;
	});
}

export async function rewriteImports(dependency: Dependency, { inlineImportMetaUrl = false } = {}) {
	if (isStylesheet(dependency.url)) return rewriteStylesheet(dependency);

	await init();

	const { main } = dependency;
	let imports: ReturnType<typeof parse>[0];
	try {
		[imports] = parse(main);
	} catch (cause) {
		const reason = cause instanceof Error ? cause.message : String(cause);
		const hint = main.trimStart().startsWith("<")
			? " (the CDN returned HTML rather than a JavaScript module)"
			: "";
		throw Object.assign(
			new Error(
				`[rollup-plugin-import-cdn] Could not parse ${dependency.name} from ${dependency.url}: ${reason}${hint}`,
			),
			{ cause },
		);
	}

	const parts: string[] = [];
	let last = 0;

	for (const { n, s, e, d } of imports) {
		// The lexer reports `import.meta` as a record with d === -2 whose span is the
		// `import.meta` expression itself, not a specifier.
		if (d === -2) {
			if (!inlineImportMetaUrl) continue;
			IMPORT_META_URL.lastIndex = e;
			if (IMPORT_META_URL.test(main)) {
				parts.push(main.slice(last, s), JSON.stringify(dependency.url));
				last = IMPORT_META_URL.lastIndex;
			}
			continue;
		}

		// Dynamic imports (d > -1) are left alone. Their span is the whole argument,
		// quotes included, so rewriting it would put the quotes inside the URL.
		if (d > -1) continue;

		// `n` is the string's value, so `"./\u00fc.js"` names `./ü.js`; the source text would
		// turn its backslash into a path separator. The URL goes back between the original
		// quotes, where a `'` or a `\` it keeps from the value (`\` survives in a query or
		// fragment) needs escaping.
		const specifier = n ?? main.slice(s, e);
		if (!isRelativeReference(specifier)) continue;

		const url = new URL(specifier, dependency.url).href.replace(/['"\\]/g, "\\$&");
		parts.push(main.slice(last, s), url);
		last = e;
	}

	parts.push(main.slice(last));

	return parts.join("");
}
