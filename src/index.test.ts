import { describe, expect, it, vi } from "vitest";
import { importCdn } from "./index";
import { fakeContext, hooks } from "./test-utils";
import type { FetchImpl } from "./types";

const createMockFetch = (responses: Record<string, string>): FetchImpl => {
	return async (url: string) => {
		const content = responses[url];
		if (!content) {
			throw new Error(`Not found: ${url}`);
		}
		return {
			ok: true,
			url,
			text: async () => content,
		};
	};
};

describe("importCdn", () => {
	it("should create a rollup plugin with correct name", () => {
		const plugin = importCdn({
			fetchImpl: createMockFetch({}),
		});

		expect(plugin.name).toBe("plugin-import-cdn");
	});

	it("should throw error when no fetch implementation available", () => {
		const originalFetch = globalThis.fetch;
		// @ts-expect-error - intentionally removing fetch
		globalThis.fetch = undefined;

		expect(() => importCdn()).toThrow(
			"[rollup-plugin-import-cdn] No fetch implementation found. Run Rollup on a Node version with a global fetch, or pass one as the fetchImpl option.",
		);

		globalThis.fetch = originalFetch;
	});

	describe("option validation", () => {
		const fetchImpl = createMockFetch({});

		it("rejects an unknown CDN name in priority", () => {
			expect(() => importCdn({ fetchImpl, priority: ["unpkg" as never] })).toThrow(
				'[rollup-plugin-import-cdn] Unknown CDN "unpkg" in priority; expected one of: skypack, esm.sh, jsdelivr, or a function (key) => url',
			);
		});

		it("rejects a priority entry that is neither a name nor a function", () => {
			expect(() => importCdn({ fetchImpl, priority: [42 as never] })).toThrow('Unknown CDN "42"');
		});

		// A known name or a function on its own used to pass and fail at the first import
		// with "priorities.map is not a function".
		it.each([
			["a misspelt name", "skypak"],
			["a known name", "skypack"],
			["a function", (key: string) => `https://esm.sh/${key}`],
		])("rejects a priority that is not an array: %s", (_, priority) => {
			expect(() => importCdn({ fetchImpl, priority: priority as never })).toThrow(
				"[rollup-plugin-import-cdn] The priority option must be an array of CDN names or functions (key) => url.",
			);
		});

		it("accepts known names and functions", () => {
			expect(() =>
				importCdn({ fetchImpl, priority: ["skypack", (key) => `https://esm.sh/${key}`] }),
			).not.toThrow();
		});

		it("rejects an empty cache directory", () => {
			expect(() => importCdn({ fetchImpl, cache: "" })).toThrow("cache option");
		});

		it("rejects a non-string cache directory", () => {
			expect(() => importCdn({ fetchImpl, cache: true as never })).toThrow("cache option");
		});

		it("rejects an invalid SRI value, naming its URL", () => {
			expect(() =>
				importCdn({ fetchImpl, integrity: { "https://esm.sh/react@18.2.0": "md5-abc" } }),
			).toThrow(
				'[rollup-plugin-import-cdn] Invalid integrity for https://esm.sh/react@18.2.0: "md5-abc" does not start with sha256-, sha384- or sha512-',
			);
		});

		it.each([
			["a non-string value", { "https://esm.sh/x": 1 }, "expected a string"],
			["an array", [], "must be an object"],
			["null", null, "must be an object"],
		])("rejects %s for integrity", (_, integrity, message) => {
			expect(() => importCdn({ fetchImpl, integrity: integrity as never })).toThrow(message);
		});

		// Entries are matched against fetched URLs, so a bare name used to leave the module unchecked.
		it.each([
			["a package name", "lodash"],
			["a versioned specifier", "lodash@4.17.21"],
			["a root-relative path", "/lodash@4.17.21"],
			["a protocol-relative URL", "//cdn.skypack.dev/lodash@4.17.21"],
		])("rejects %s as an integrity key", (_, key) => {
			const sri = `sha384-${"A".repeat(64)}`;
			expect(() => importCdn({ fetchImpl, integrity: { [key]: sri } })).toThrow(
				`[rollup-plugin-import-cdn] Invalid integrity key ${JSON.stringify(key)}: expected the absolute URL the plugin fetches`,
			);
		});

		it("accepts an absolute URL as an integrity key", () => {
			const sri = `sha384-${"A".repeat(64)}`;
			expect(() =>
				importCdn({ fetchImpl, integrity: { "https://cdn.skypack.dev/lodash@4.17.21": sri } }),
			).not.toThrow();
		});

		// A string or array used to be read entry by entry, so nothing was pinned; a number lost
		// trailing zeros on its way into the URL.
		it.each([
			["a string", "18.2.0"],
			["an array", ["react@18.2.0"]],
			["null", null],
		])("rejects %s for versions", (_, versions) => {
			expect(() => importCdn({ fetchImpl, versions: versions as never })).toThrow(
				"[rollup-plugin-import-cdn] The versions option must be an object mapping package names or specifiers to versions.",
			);
		});

		it.each([
			["a number", 18.1, "got 18.1"],
			["an empty string", "", 'got ""'],
			["an object", { version: "18.2.0" }, "got an object"],
			["a bigint", 18n, "got 18"],
			["undefined", undefined, "got undefined"],
		])("rejects %s as a version, naming its key", (_, version, got) => {
			expect(() => importCdn({ fetchImpl, versions: { react: version as never } })).toThrow(
				`[rollup-plugin-import-cdn] Invalid version for react: expected a non-empty string, ${got}.`,
			);
		});

		it("accepts string versions for names and specifiers", () => {
			expect(() =>
				importCdn({
					fetchImpl,
					versions: { react: "18.2.0", "react-dom/client": "^18", "@scope/pkg": "latest" },
				}),
			).not.toThrow();
		});

		// A non-function used to pass and fail every request with "baseFetch is not a function",
		// which reads as a network error: each import was warned about and left unresolved.
		it.each([
			["a string", "https://cdn.skypack.dev"],
			["an object", { fetch: createMockFetch({}) }],
			["a number", 1],
		])("rejects %s as fetchImpl", (_, value) => {
			expect(() => importCdn({ fetchImpl: value as never })).toThrow(
				"[rollup-plugin-import-cdn] The fetchImpl option must be a function (url, init) => Promise<Response>.",
			);
		});

		it.each([
			["a negative count", -1],
			["a fraction", 1.5],
			["NaN", Number.NaN],
			["a string", "2"],
			["an array", [2]],
			["null", null],
			["an object without attempts", { delayMs: 100 }],
			["a negative delay", { attempts: 1, delayMs: -1 }],
			["a delay setTimeout cannot hold", { attempts: 1, delayMs: 2 ** 31 }],
			["a string delay", { attempts: 1, delayMs: "100" }],
		])("rejects %s for retries", (_, retries) => {
			expect(() =>
				importCdn({ fetchImpl: createMockFetch({}), retries: retries as never }),
			).toThrow("[rollup-plugin-import-cdn] The retries option must be a non-negative integer");
		});

		it.each([0, 3, { attempts: 1 }, { attempts: 4, delayMs: 0 }])(
			"accepts %j for retries",
			(retries) => {
				expect(() => importCdn({ fetchImpl: createMockFetch({}), retries })).not.toThrow();
			},
		);
	});

	it("should use global fetch when available", () => {
		const mockFetch = vi.fn().mockResolvedValue({
			ok: true,
			url: "https://esm.sh/test",
			text: async () => "export const test = true;",
		});

		const originalFetch = globalThis.fetch;
		globalThis.fetch = mockFetch as unknown as typeof fetch;

		const plugin = importCdn();
		expect(plugin.name).toBe("plugin-import-cdn");

		globalThis.fetch = originalFetch;
	});

	it("should use provided fetchImpl over global fetch", async () => {
		const customFetch = createMockFetch({
			"https://esm.sh/custom": 'export const custom = "yes";',
		});

		const plugin = importCdn({ fetchImpl: customFetch });

		const { resolveId } = hooks(plugin);
		const result = await resolveId("custom");

		expect(result).toBe("custom");
	});

	describe("resolveId hook", () => {
		it("should resolve CDN package names", async () => {
			const plugin = importCdn({
				fetchImpl: createMockFetch({
					"https://esm.sh/lodash": 'export const _ = "lodash";',
				}),
			});

			const { resolveId } = hooks(plugin);
			const result = await resolveId("lodash");

			expect(result).toBe("lodash");
		});

		it("should return undefined for local imports", async () => {
			const plugin = importCdn({
				fetchImpl: createMockFetch({}),
			});

			const { resolveId } = hooks(plugin);

			expect(await resolveId("./local")).toBeUndefined();
			expect(await resolveId("/absolute")).toBeUndefined();
			expect(await resolveId("../parent")).toBeUndefined();
		});

		it("should return undefined and warn through Rollup for unresolvable packages", async () => {
			const warn = vi.spyOn(console, "warn");
			const plugin = importCdn({
				fetchImpl: createMockFetch({}),
				onNetworkFailure: "external",
				retries: 0,
			});

			const { resolveId, logs } = hooks(plugin);
			const result = await resolveId("nonexistent");

			expect(result).toBeUndefined();
			expect(logs.warn).toHaveLength(1);
			expect(logs.warn[0]).toMatch(/^Could not resolve dependency nonexistent\n/);
			expect(logs.debug).toEqual([
				"Failed to fetch nonexistent from https://esm.sh/nonexistent: Not found: https://esm.sh/nonexistent",
			]);
			expect(warn).not.toHaveBeenCalled();
		});

		it("should reject when every CDN fails with a network error by default", async () => {
			const { resolveId } = hooks(importCdn({ fetchImpl: createMockFetch({}), retries: 0 }));

			await expect(resolveId("nonexistent")).rejects.toThrow(
				"Failed to fetch nonexistent from https://esm.sh/nonexistent",
			);
		});

		it.each(["warn", "", null, 1, true])("rejects onNetworkFailure %s", (value) => {
			expect(() =>
				importCdn({
					fetchImpl: createMockFetch({}),
					// @ts-expect-error - checking runtime validation of untyped input
					onNetworkFailure: value,
				}),
			).toThrow("The onNetworkFailure option must be");
		});

		it("should drop debug messages on a Rollup without this.debug", async () => {
			const plugin = importCdn({
				fetchImpl: createMockFetch({}),
				onNetworkFailure: "external",
				retries: 0,
			});

			const { resolveId, logs } = hooks(plugin, fakeContext({ withDebug: false }));

			expect(await resolveId("nonexistent")).toBeUndefined();
			expect(logs.warn).toHaveLength(1);
			expect(logs.debug).toEqual([]);
		});
	});

	describe("load hook", () => {
		it("should load module content from CDN", async () => {
			const moduleContent = "export const value = 42;";
			const plugin = importCdn({
				fetchImpl: createMockFetch({
					"https://esm.sh/my-package": moduleContent,
				}),
			});

			const { load } = hooks(plugin);
			const result = await load("my-package");

			expect(result).toBe(moduleContent);
		});

		it("should transform relative imports to absolute URLs", async () => {
			const moduleContent = 'import { util } from "./util.js";\nexport { util };';
			const plugin = importCdn({
				fetchImpl: createMockFetch({
					"https://esm.sh/my-package": moduleContent,
				}),
			});

			const { load } = hooks(plugin);
			const result = await load("my-package");

			expect(result).toContain("https://esm.sh/util.js");
		});
	});

	describe("options", () => {
		it("should respect custom priority", async () => {
			const plugin = importCdn({
				fetchImpl: createMockFetch({
					"https://esm.sh/react": "export const React = {};",
				}),
				priority: [(key) => `https://esm.sh/${key}`],
			});

			const { resolveId } = hooks(plugin);
			const result = await resolveId("react");

			expect(result).toBe("react");
		});

		it("should respect version pinning", async () => {
			const plugin = importCdn({
				fetchImpl: createMockFetch({
					"https://esm.sh/react@18.2.0": "export const React = {};",
				}),
				versions: {
					react: "18.2.0",
				},
			});

			const { resolveId } = hooks(plugin);
			const result = await resolveId("react");

			expect(result).toBe("react");
		});
	});
	describe("fetch memoization", () => {
		it("fetches a module once for resolveId followed by load", async () => {
			const fetchImpl = vi.fn(createMockFetch({ "https://esm.sh/memo": "export const memo = 1;" }));
			const plugin = importCdn({ fetchImpl });
			const { resolveId, load } = hooks(plugin);

			expect(await resolveId("memo")).toBe("memo");
			expect(await load("memo")).toBe("export const memo = 1;");
			expect(fetchImpl).toHaveBeenCalledTimes(1);
		});

		it("refetches after buildStart", async () => {
			const fetchImpl = vi.fn(createMockFetch({ "https://esm.sh/memo": "export const memo = 1;" }));
			const plugin = importCdn({ fetchImpl });
			const { buildStart, resolveId, load } = hooks(plugin);

			buildStart();
			await resolveId("memo");
			await load("memo");
			buildStart();
			await resolveId("memo");
			await load("memo");

			expect(fetchImpl).toHaveBeenCalledTimes(2);
		});

		it("reuses the response of a pinned URL after buildStart", async () => {
			const fetchImpl = vi.fn(
				createMockFetch({ "https://esm.sh/memo@1.0.0": "export const memo = 1;" }),
			);
			const plugin = importCdn({ fetchImpl, versions: { memo: "1.0.0" } });
			const { buildStart, resolveId, load } = hooks(plugin);

			buildStart();
			await resolveId("memo");
			await load("memo");
			buildStart();
			await resolveId("memo");

			expect(await load("memo")).toBe("export const memo = 1;");
			expect(fetchImpl).toHaveBeenCalledTimes(1);
		});

		it.each([
			["a non-OK status", { ok: false, status: 404, body: "Not found" }],
			["an HTML page", { ok: true, status: 200, body: "<!doctype html><title>Portal</title>" }],
		])("refetches a pinned URL after buildStart when it answered with %s", async (_, first) => {
			const url = "https://esm.sh/memo@1.0.0";
			const fetchImpl = vi
				.fn<FetchImpl>()
				.mockResolvedValueOnce({ ...first, url, text: async () => first.body })
				.mockResolvedValue({
					ok: true,
					status: 200,
					url,
					text: async () => "export const memo = 1;",
				});
			const plugin = importCdn({ fetchImpl, versions: { memo: "1.0.0" } });
			const { buildStart, resolveId } = hooks(plugin);

			buildStart();
			await expect(resolveId("memo")).rejects.toThrow(url);
			buildStart();

			expect(await resolveId("memo")).toBe("memo");
			expect(fetchImpl).toHaveBeenCalledTimes(2);
		});
	});

	describe("retries", () => {
		const url = "https://esm.sh/flaky";
		const unavailable = { ok: false, status: 503, url, text: async () => "" };
		const served = { ok: true, status: 200, url, text: async () => "export const flaky = 1;" };

		it("retries a 503 once for resolveId and load together, with a 500ms first delay", async () => {
			vi.useFakeTimers();
			try {
				const fetchImpl = vi
					.fn<FetchImpl>()
					.mockResolvedValueOnce(unavailable)
					.mockResolvedValue(served);
				const { resolveId, load, logs } = hooks(importCdn({ fetchImpl }));

				const resolved = resolveId("flaky");
				await vi.advanceTimersByTimeAsync(499);
				expect(fetchImpl).toHaveBeenCalledTimes(1);
				await vi.advanceTimersByTimeAsync(1);

				expect(await resolved).toBe("flaky");
				expect(await load("flaky")).toBe("export const flaky = 1;");
				expect(fetchImpl).toHaveBeenCalledTimes(2);
				expect(logs.debug).toEqual([`Retrying ${url} in 500ms after HTTP 503 (retry 1 of 2)`]);
			} finally {
				vi.useRealTimers();
			}
		});

		it("waits for a Retry-After header, read case-insensitively from Headers", async () => {
			vi.useFakeTimers();
			try {
				const fetchImpl = vi
					.fn<FetchImpl>()
					.mockResolvedValueOnce({
						...unavailable,
						status: 429,
						headers: new Headers({ "Retry-After": "2" }),
					})
					.mockResolvedValue(served);
				const { resolveId } = hooks(importCdn({ fetchImpl }));

				const resolved = resolveId("flaky");
				await vi.advanceTimersByTimeAsync(1999);
				expect(fetchImpl).toHaveBeenCalledTimes(1);
				await vi.advanceTimersByTimeAsync(1);

				expect(await resolved).toBe("flaky");
				expect(fetchImpl).toHaveBeenCalledTimes(2);
			} finally {
				vi.useRealTimers();
			}
		});

		it("fails with the attempts made once retries run out", async () => {
			const fetchImpl = vi.fn<FetchImpl>().mockResolvedValue(unavailable);
			const { resolveId } = hooks(importCdn({ fetchImpl, retries: { attempts: 1, delayMs: 1 } }));

			await expect(resolveId("flaky")).rejects.toThrow(
				`Failed to fetch flaky from ${url}: HTTP 503 after 2 attempts`,
			);
			expect(fetchImpl).toHaveBeenCalledTimes(2);
		});

		it("does not retry a 404", async () => {
			const fetchImpl = vi.fn<FetchImpl>().mockResolvedValue({ ...unavailable, status: 404 });
			const { resolveId } = hooks(importCdn({ fetchImpl }));

			await expect(resolveId("flaky")).rejects.toThrow(
				`Failed to fetch flaky from ${url}: HTTP 404\n`.trimEnd(),
			);
			expect(fetchImpl).toHaveBeenCalledTimes(1);
		});
	});

	describe("request timeout", () => {
		const hangingUrl = "https://hang.example/slow";
		const workingUrl = "https://ok.example/slow";
		const priority = [() => hangingUrl, () => workingUrl];

		const hangingFirst = (onHang?: (init?: Parameters<FetchImpl>[1]) => void) =>
			vi.fn<FetchImpl>(async (url, init) => {
				if (url === hangingUrl) {
					onHang?.(init);
					return new Promise(() => {});
				}
				return { ok: true, url, text: async () => "export const slow = 1;" };
			});

		it("fails over to the next CDN when a request hangs", async () => {
			const fetchImpl = hangingFirst();
			const { resolveId, load } = hooks(
				importCdn({ fetchImpl, priority, retries: 0, timeout: 20 }),
			);

			const started = Date.now();
			expect(await resolveId("slow")).toBe("slow");
			expect(Date.now() - started).toBeLessThan(1000);
			expect(await load("slow")).toBe("export const slow = 1;");
		});

		it("aborts the signal it passes to fetchImpl", async () => {
			let signal: AbortSignal | undefined;
			const fetchImpl = hangingFirst((init) => {
				signal = init?.signal;
			});
			const { resolveId } = hooks(importCdn({ fetchImpl, priority, retries: 0, timeout: 20 }));

			await resolveId("slow");

			expect(signal?.aborted).toBe(true);
			expect(String(signal?.reason)).toContain(`${hangingUrl} timed out after 20ms`);
		});

		it("covers reading the body", async () => {
			const fetchImpl = vi.fn<FetchImpl>(async (url) =>
				url === hangingUrl
					? { ok: true, url, text: () => new Promise<string>(() => {}) }
					: { ok: true, url, text: async () => "export const slow = 1;" },
			);
			const { resolveId, load } = hooks(
				importCdn({ fetchImpl, priority, retries: 0, timeout: 20 }),
			);

			expect(await resolveId("slow")).toBe("slow");
			expect(await load("slow")).toBe("export const slow = 1;");
		});

		it("uses a 30 second default", async () => {
			vi.useFakeTimers();
			try {
				const fetchImpl = hangingFirst();
				const { resolveId } = hooks(importCdn({ fetchImpl, priority, retries: 0 }));

				const result = resolveId("slow");
				await vi.advanceTimersByTimeAsync(29_999);
				expect(fetchImpl).toHaveBeenCalledTimes(1);
				await vi.advanceTimersByTimeAsync(1);

				expect(await result).toBe("slow");
				expect(fetchImpl).toHaveBeenCalledTimes(2);
			} finally {
				vi.useRealTimers();
			}
		});

		it("passes no init and sets no timer when timeout is 0", async () => {
			vi.useFakeTimers();
			try {
				const fetchImpl = vi.fn(
					createMockFetch({ "https://esm.sh/memo": "export const memo = 1;" }),
				);
				const { resolveId } = hooks(importCdn({ fetchImpl, timeout: 0 }));

				expect(await resolveId("memo")).toBe("memo");
				expect(fetchImpl).toHaveBeenCalledWith("https://esm.sh/memo");
				expect(vi.getTimerCount()).toBe(0);
			} finally {
				vi.useRealTimers();
			}
		});

		it("accepts the largest delay setTimeout can hold", async () => {
			const fetchImpl = vi.fn<FetchImpl>(async (url) => {
				await new Promise((resolve) => setTimeout(resolve, 20));
				return { ok: true, url, text: async () => "export const slow = 1;" };
			});
			const { resolveId } = hooks(
				importCdn({ fetchImpl, priority: [() => workingUrl], timeout: 2 ** 31 - 1 }),
			);

			expect(await resolveId("slow")).toBe("slow");
		});

		// Node runs a longer setTimeout after 1ms, so every request would time out at once.
		it.each([-1, Number.NaN, Number.POSITIVE_INFINITY, "1000", 2 ** 31, Number.MAX_SAFE_INTEGER])(
			"rejects timeout %s",
			(timeout) => {
				expect(() =>
					importCdn({
						fetchImpl: createMockFetch({}),
						// @ts-expect-error - checking runtime validation of untyped input
						timeout,
					}),
				).toThrow("The timeout option must be a non-negative number");
			},
		);
	});

	describe("importer-relative specifiers", () => {
		it("resolves a relative dynamic import against the CDN module's URL", async () => {
			const fetchImpl = vi.fn(
				createMockFetch({
					"https://cdn.test/pkg/index.js": 'export const load = () => import("./chunk.js");',
					"https://cdn.test/pkg/chunk.js": "export const chunk = 1;",
				}),
			);
			const plugin = importCdn({ fetchImpl, priority: [() => "https://cdn.test/pkg/index.js"] });
			const { resolveId, load } = hooks(plugin);

			expect(await resolveId("pkg")).toBe("pkg");
			expect(await load("pkg")).toContain('import("./chunk.js")');
			expect(await resolveId("./chunk.js", "pkg")).toBe("https://cdn.test/pkg/chunk.js");
			expect(await load("https://cdn.test/pkg/chunk.js")).toBe("export const chunk = 1;");
		});

		it("resolves a root-relative import against the CDN origin", async () => {
			const plugin = importCdn({
				fetchImpl: createMockFetch({
					"https://cdn.test/pkg/index.js": 'export const load = () => import("/-/dep@1.0.0/x.js");',
					"https://cdn.test/-/dep@1.0.0/x.js": "export const x = 1;",
				}),
				priority: [() => "https://cdn.test/pkg/index.js"],
			});
			const { resolveId } = hooks(plugin);

			await resolveId("pkg");
			expect(await resolveId("/-/dep@1.0.0/x.js", "pkg")).toBe("https://cdn.test/-/dep@1.0.0/x.js");
		});

		it("resolves against the redirected URL, not the requested one", async () => {
			const plugin = importCdn({
				fetchImpl: async (url) => ({
					ok: true,
					url: url === "https://cdn.test/pkg" ? "https://cdn.test/pkg@1.0.0/index.js" : url,
					text: async () => "export {};",
				}),
				priority: [() => "https://cdn.test/pkg"],
			});
			const { resolveId } = hooks(plugin);

			await resolveId("pkg");
			expect(await resolveId("./chunk.js", "pkg")).toBe("https://cdn.test/pkg@1.0.0/chunk.js");
		});

		it("resolves against an importer that is itself a URL", async () => {
			const plugin = importCdn({
				fetchImpl: createMockFetch({ "https://cdn.test/a/b.js": "export {};" }),
			});
			const { resolveId } = hooks(plugin);

			expect(await resolveId("../b.js", "https://cdn.test/a/c/d.js")).toBe(
				"https://cdn.test/a/b.js",
			);
		});

		it("resolves a protocol-relative static import from a CDN module", async () => {
			const plugin = importCdn({
				fetchImpl: createMockFetch({
					"https://cdn.test/pkg/index.js": 'export { x } from "//other.test/x.js";',
					"https://other.test/x.js": "export const x = 1;",
				}),
				priority: [() => "https://cdn.test/pkg/index.js"],
			});
			const { resolveId, load } = hooks(plugin);

			expect(await resolveId("pkg")).toBe("pkg");
			const code = await load("pkg");
			expect(code).toBe('export { x } from "https://other.test/x.js";');
			expect(await resolveId("https://other.test/x.js", "pkg")).toBe("https://other.test/x.js");
		});

		it("resolves a protocol-relative dynamic import against the CDN module's URL", async () => {
			const plugin = importCdn({
				fetchImpl: createMockFetch({
					"https://cdn.test/pkg/index.js": 'export const load = () => import("//other.test/x.js");',
					"https://other.test/x.js": "export const x = 1;",
				}),
				priority: [() => "https://cdn.test/pkg/index.js"],
			});
			const { resolveId } = hooks(plugin);

			await resolveId("pkg");
			expect(await resolveId("//other.test/x.js", "pkg")).toBe("https://other.test/x.js");
		});

		it("takes the protocol from the redirected importer URL", async () => {
			const plugin = importCdn({
				fetchImpl: async (url) => ({
					ok: true,
					url: url === "https://cdn.test/pkg" ? "http://mirror.test/pkg@1.0.0/index.js" : url,
					text: async () => "export {};",
				}),
				priority: [() => "https://cdn.test/pkg"],
			});
			const { resolveId } = hooks(plugin);

			await resolveId("pkg");
			expect(await resolveId("//other.test/x.js", "pkg")).toBe("http://other.test/x.js");
		});

		it("leaves a protocol-relative id from a local file to Rollup", async () => {
			const fetchImpl = vi.fn(createMockFetch({}));
			const plugin = importCdn({ fetchImpl });
			const { resolveId } = hooks(plugin);

			expect(await resolveId("//other.test/x.js", "/abs/src/main.js")).toBeUndefined();
			expect(await resolveId("//other.test/x.js")).toBeUndefined();
			expect(fetchImpl).not.toHaveBeenCalled();
		});

		it("leaves relative imports from local files to Rollup", async () => {
			const fetchImpl = vi.fn(createMockFetch({}));
			const plugin = importCdn({ fetchImpl });
			const { resolveId } = hooks(plugin);

			expect(await resolveId("./chunk.js", "/abs/src/main.js")).toBeUndefined();
			expect(await resolveId("/abs/src/other.js", "/abs/src/main.js")).toBeUndefined();
			expect(await resolveId("../x.js", "C:\\abs\\main.js")).toBeUndefined();
			expect(fetchImpl).not.toHaveBeenCalled();
		});

		it("forgets importer URLs after buildStart", async () => {
			const fetchImpl = vi.fn(createMockFetch({ "https://cdn.test/pkg/index.js": "export {};" }));
			const plugin = importCdn({ fetchImpl, priority: [() => "https://cdn.test/pkg/index.js"] });
			const { buildStart, resolveId } = hooks(plugin);

			await resolveId("pkg");
			buildStart();
			expect(await resolveId("./chunk.js", "pkg")).toBeUndefined();
			expect(fetchImpl).toHaveBeenCalledTimes(1);
		});
	});

	describe("foreign ids", () => {
		it.each(["\0virtual", "node:fs", "fs", "C:\\a\\b.js", "index.html", "pages/about.html"])(
			"skips %s without fetching",
			async (id) => {
				const fetchImpl = vi.fn(createMockFetch({}));
				const plugin = importCdn({ fetchImpl });
				const { resolveId, load } = hooks(plugin);

				expect(await resolveId(id)).toBeUndefined();
				expect(await load(id)).toBeUndefined();
				expect(fetchImpl).not.toHaveBeenCalled();
			},
		);
	});
});
