import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { build, createServer, type Plugin, type Rolldown, type WatchOptions } from "vite";
import { afterEach, beforeEach, describe, expect, it, type MockInstance, vi } from "vitest";
import { importCdn } from "./index";
import type { FetchImpl } from "./types";

// The fixture CDN has Skypack's URL shapes, so the plugin is given `priority: ["skypack"]`.
const PKG_A = "https://cdn.skypack.dev/pkg-a";
const PKG_A_REDIRECT = "https://cdn.skypack.dev/-/pkg-a@1.0.0/dist/index.js";
const HELPER = "https://cdn.skypack.dev/-/pkg-a@1.0.0/dist/helper.js";
const PKG_B = "https://cdn.skypack.dev/pkg-b";
const DIRECT = "https://esm.test/direct.js";
const META = "https://esm.test/meta.js";
// esm.sh redirects an unpinned package file to its version and serves package.json as raw JSON (curl, 2026-11-06).
const JSON_REQUEST = "https://esm.sh/lib/package.json";
const JSON_SERVED = "https://esm.sh/lib@1.0.0/package.json";
const JSON_BODY = JSON.stringify(
	{ name: "lib", version: "1.0.0", description: "UNUSED_FIELD" },
	null,
	2,
);

const cdn: Record<string, { url?: string; body: string }> = {
	[PKG_A]: {
		url: PKG_A_REDIRECT,
		body: [
			'import { helper } from "./helper.js";',
			'import { b } from "pkg-b";',
			"export const used = () => helper() + b;",
			'export const unused = () => "UNUSED_EXPORT";',
		].join("\n"),
	},
	[HELPER]: { body: 'export const helper = () => "HELPER";' },
	[PKG_B]: { body: 'export const b = "PKG_B";' },
	[DIRECT]: { body: 'export const direct = "DIRECT";' },
	[META]: { body: 'export const wasm = new URL("./mod.wasm", import.meta.url).href;' },
};

// No cast: a TypeScript Vite config takes the plugin as typed, so typecheck guards it.
const cdnPlugin = (fetchImpl: FetchImpl, retries?: number): Plugin =>
	importCdn({ fetchImpl, priority: ["skypack"], retries });

function mockCdn() {
	return vi.fn<FetchImpl>(async (url) => {
		const entry = cdn[url];
		return {
			ok: entry !== undefined,
			status: entry ? 200 : 404,
			url: entry?.url ?? url,
			text: async () => entry?.body ?? "Not found",
		};
	});
}

describe("Vite build", () => {
	let root: string;
	let globalFetch: MockInstance<typeof fetch>;

	const viteBuild = async (main: string, plugins: Plugin[]) => {
		await writeFile(path.join(root, "main.js"), main);
		const result = await build({
			root,
			configFile: false,
			logLevel: "silent",
			build: { write: false, minify: false },
			plugins,
		});
		const outputs = Array.isArray(result) ? result : [result];
		return outputs
			.flatMap((output) => ("output" in output ? output.output : []))
			.map((chunk) => (chunk.type === "chunk" ? chunk.code : ""))
			.join("\n");
	};

	beforeEach(async () => {
		globalFetch = vi
			.spyOn(globalThis, "fetch")
			.mockRejectedValue(new Error("Tests must not use the global fetch"));
		root = await mkdtemp(path.join(tmpdir(), "import-cdn-vite-"));
		await writeFile(
			path.join(root, "index.html"),
			'<script type="module" src="./main.js"></script>',
		);
	});

	afterEach(async () => {
		expect(globalFetch).not.toHaveBeenCalled();
		await rm(root, { recursive: true, force: true });
	});

	it("bundles URL imports instead of leaving them to Vite as externals", async () => {
		const fetchImpl = mockCdn();
		const code = await viteBuild(
			[
				'import { used } from "pkg-a";',
				`import { direct } from "${DIRECT}";`,
				"console.log(used(), direct);",
			].join("\n"),
			[cdnPlugin(fetchImpl)],
		);

		for (const marker of ['"HELPER"', '"PKG_B"', '"DIRECT"']) expect(code).toContain(marker);
		expect(code).not.toContain("UNUSED_EXPORT");
		expect(code).not.toMatch(/\bfrom\s*["']https?:/);
	});

	it("points import.meta.url in a CDN module at the URL it was served from", async () => {
		const code = await viteBuild(
			`import { wasm } from "${META}";\nconsole.log(wasm, import.meta.url);`,
			[cdnPlugin(mockCdn())],
		);

		expect(code).toContain(`new URL("./mod.wasm", "${META}")`);
		// The local entry keeps its own import.meta.url.
		expect(code).toContain("console.log(wasm, import.meta.url)");
	});

	it("names a CDN module in the sourcemap by the URL it was served from", async () => {
		await writeFile(
			path.join(root, "main.js"),
			'import { used } from "pkg-a";\nconsole.log(used());',
		);
		const result = await build({
			root,
			configFile: false,
			logLevel: "silent",
			build: { write: false, minify: false, sourcemap: true },
			plugins: [cdnPlugin(mockCdn())],
		});
		const maps = (Array.isArray(result) ? result : [result])
			.flatMap((output) => ("output" in output ? output.output : []))
			.flatMap((chunk) => (chunk.type === "chunk" && chunk.map ? [chunk.map] : []));
		const sources = maps.flatMap((map) => map.sources).filter((source) => source !== null);
		const ignored = maps.flatMap((map) =>
			(map.x_google_ignoreList ?? []).flatMap((index) => map.sources[index] ?? []),
		);

		expect(sources).toContain(PKG_A_REDIRECT);
		expect(sources.filter((source) => !source.startsWith("https://"))).toEqual([
			expect.stringMatching(/(^|\/)main\.js$/),
		]);
		expect(ignored.sort()).toEqual(
			sources.filter((source) => source.startsWith("https://")).sort(),
		);
	});

	it("leaves installed packages and Vite's own modules to Vite", async () => {
		const pkg = path.join(root, "node_modules", "local-pkg");
		await mkdir(pkg, { recursive: true });
		await writeFile(
			path.join(pkg, "package.json"),
			JSON.stringify({ name: "local-pkg", type: "module", main: "index.js" }),
		);
		await writeFile(path.join(pkg, "index.js"), 'export const local = "LOCAL_PKG";');
		const fetchImpl = mockCdn();

		const code = await viteBuild(
			'import { local } from "local-pkg";\nimport { b } from "pkg-b";\nconsole.log(local, b);',
			[cdnPlugin(fetchImpl)],
		);

		expect(code).toContain('"LOCAL_PKG"');
		expect(code).toContain('"PKG_B"');
		expect(fetchImpl.mock.calls.map(([url]) => url)).toEqual([PKG_B]);
	});

	it("leaves an unprefixed virtual id to the plugin that resolved it", async () => {
		const virtual: Plugin = {
			name: "virtual",
			resolveId: (id) => (id === "~virtual/greeting" ? id : undefined),
			load: (id) => (id === "~virtual/greeting" ? 'export const hi = "VIRTUAL";' : undefined),
		};
		const fetchImpl = mockCdn();

		const code = await viteBuild('import { hi } from "~virtual/greeting";\nconsole.log(hi);', [
			cdnPlugin(fetchImpl),
			virtual,
		]);

		expect(code).toContain('"VIRTUAL"');
		expect(fetchImpl).not.toHaveBeenCalled();
	});

	it("rebuilds under vite build --watch, refetching unpinned URLs and bundling a newly added URL import", async () => {
		const fetchImpl = mockCdn();
		await writeFile(
			path.join(root, "main.js"),
			'import { used } from "pkg-a";\nconsole.log(used(), "V1");',
		);
		// Polling, since macOS FSEvents can report a change seconds late. Vite builds Rolldown's `watcher` from `chokidar`, which its type omits.
		const watch: Rolldown.WatcherOptions & { chokidar: WatchOptions } = {
			chokidar: { usePolling: true, interval: 50 },
		};
		const watcher = (await build({
			root,
			configFile: false,
			logLevel: "silent",
			build: { watch, minify: false },
			plugins: [cdnPlugin(fetchImpl)],
		})) as Rolldown.RolldownWatcher;
		const nextEnd = () =>
			new Promise<void>((resolve, reject) => {
				const onEvent = (event: Rolldown.RolldownWatcherEvent) => {
					if (event.code === "BUNDLE_END") void event.result.close();
					if (event.code !== "END" && event.code !== "ERROR") return;
					watcher.off("event", onEvent);
					if (event.code === "ERROR") reject(event.error);
					else resolve();
				};
				watcher.on("event", onEvent);
			});
		const readOutput = async () => {
			const assets = path.join(root, "dist", "assets");
			const files = (await readdir(assets)).filter((file) => file.endsWith(".js"));
			const code = await Promise.all(
				files.map((file) => readFile(path.join(assets, file), "utf8")),
			);
			return code.join("\n");
		};

		try {
			await nextEnd();
			const first = await readOutput();
			expect(first).toContain('"V1"');
			expect(first).toContain('"HELPER"');
			expect(fetchImpl).toHaveBeenCalledTimes(3);

			const rebuilt = nextEnd();
			await writeFile(
				path.join(root, "main.js"),
				`import { used } from "pkg-a";\nimport { direct } from "${DIRECT}";\nconsole.log(used(), direct, "V2");`,
			);
			await rebuilt;

			const second = await readOutput();
			for (const marker of ['"V2"', '"HELPER"', '"PKG_B"', '"DIRECT"'])
				expect(second).toContain(marker);
			expect(second).not.toContain('"V1"');
			expect(second).not.toMatch(/\bfrom\s*["']https?:/);
			// buildStart drops unpinned responses, so the rebuild refetches all but the pinned HELPER.
			expect(
				fetchImpl.mock.calls
					.slice(3)
					.map(([url]) => url)
					.sort(),
			).toEqual([DIRECT, PKG_A, PKG_B].sort());
		} finally {
			await watcher.close();
		}
	});

	it("points relative url() and @import references in a CDN stylesheet at the CDN", async () => {
		const STYLE = "https://esm.test/lib@1.0.0/dist/style.css";
		const fetchImpl = vi.fn<FetchImpl>(async (url) => ({
			ok: url === STYLE,
			status: url === STYLE ? 200 : 404,
			url,
			text: async () =>
				url === STYLE
					? '@import "./base.css";\n.a { background: url(fonts/a.woff2); width: calc(100% / 3); }'
					: "Not found",
		}));
		await writeFile(path.join(root, "main.js"), `import "${STYLE}";\nconsole.log("MAIN");`);

		const result = await build({
			root,
			configFile: false,
			logLevel: "silent",
			build: { write: false, minify: false },
			plugins: [cdnPlugin(fetchImpl)],
		});
		const css = (Array.isArray(result) ? result : [result])
			.flatMap((output) => ("output" in output ? output.output : []))
			.flatMap((file) => (file.type === "asset" && file.fileName.endsWith(".css") ? [file] : []))
			.map((file) => String(file.source))
			.join("\n");

		// Before #219 the relative @import failed the build with ENOENT and url() resolved against the app.
		expect(css).toContain('@import "https://esm.test/lib@1.0.0/dist/base.css"');
		expect(css).toContain('url("https://esm.test/lib@1.0.0/dist/fonts/a.woff2")');
		expect(fetchImpl.mock.calls.map(([url]) => url)).toEqual([STYLE]);
	});

	it("bundles a package's JSON file from esm.sh through Vite's JSON support", async () => {
		const fetchImpl = vi.fn<FetchImpl>(async (url) => ({
			ok: url === JSON_REQUEST,
			status: url === JSON_REQUEST ? 200 : 404,
			url: url === JSON_REQUEST ? JSON_SERVED : url,
			text: async () => (url === JSON_REQUEST ? JSON_BODY : "Not found"),
		}));

		const code = await viteBuild(
			'import { version } from "lib/package.json";\nconsole.log(version);',
			[importCdn({ fetchImpl })],
		);

		expect(code).toContain('"1.0.0"');
		expect(code).not.toContain("UNUSED_FIELD");
		expect(fetchImpl.mock.calls.map(([url]) => url)).toEqual([JSON_REQUEST]);
	});
});

describe("Vite dev server", () => {
	let root: string;
	let globalFetch: MockInstance<typeof fetch>;

	const devServer = async (main: string, fetchImpl: FetchImpl, retries?: number) => {
		await writeFile(path.join(root, "main.js"), main);
		return createServer({
			root,
			configFile: false,
			logLevel: "silent",
			server: { middlewareMode: true, ws: false },
			optimizeDeps: { noDiscovery: true },
			plugins: [cdnPlugin(fetchImpl, retries)],
		});
	};

	beforeEach(async () => {
		globalFetch = vi
			.spyOn(globalThis, "fetch")
			.mockRejectedValue(new Error("Tests must not use the global fetch"));
		root = await mkdtemp(path.join(tmpdir(), "import-cdn-vite-dev-"));
		await writeFile(
			path.join(root, "index.html"),
			'<script type="module" src="./main.js"></script>',
		);
	});

	afterEach(async () => {
		expect(globalFetch).not.toHaveBeenCalled();
		await rm(root, { recursive: true, force: true });
	});

	it("serves a fetched package from the dev server and leaves URLs to the browser", async () => {
		const server = await devServer(
			`import { used } from "pkg-a";\nimport { direct } from "${DIRECT}";\nconsole.log(used(), direct);`,
			mockCdn(),
		);
		try {
			const main = await server.transformRequest("/main.js");
			expect(main?.code).toContain('from "/@id/pkg-a"');
			expect(main?.code).toContain(`from "${DIRECT}"`);

			// The browser requests /@id/pkg-a, which the dev server transforms as the id pkg-a.
			const pkgA = await server.transformRequest("pkg-a");
			expect(pkgA?.code).toContain(`from "${HELPER}"`);
			expect(pkgA?.code).toContain('from "/@id/pkg-b"');
		} finally {
			await server.close();
		}
	});

	it("points import.meta.url in a served CDN module at its CDN URL", async () => {
		const server = await devServer(
			'import { wasm } from "pkg-meta";\nconsole.log(wasm);',
			vi.fn<FetchImpl>(async () => ({
				ok: true,
				status: 200,
				url: META,
				text: async () => cdn[META]?.body ?? "",
			})),
		);
		try {
			await server.transformRequest("/main.js");
			const meta = await server.transformRequest("pkg-meta");
			expect(meta?.code).toContain(`new URL("./mod.wasm", "${META}")`);
		} finally {
			await server.close();
		}
	});

	it("refetches a failed request on the next page load", async () => {
		const cdnFetch = mockCdn();
		const fetchImpl = vi.fn<FetchImpl>(async (url) => cdnFetch(url));
		fetchImpl.mockRejectedValueOnce(new Error("ECONNRESET"));
		// With retries the first page load would already succeed.
		const server = await devServer('import { b } from "pkg-b";\nconsole.log(b);', fetchImpl, 0);
		try {
			await expect(server.transformRequest("/main.js")).rejects.toThrow(/pkg-b/);

			const main = await server.transformRequest("/main.js");
			expect(main?.code).toContain('from "/@id/pkg-b"');
			expect(fetchImpl.mock.calls.map(([url]) => url)).toEqual([PKG_B, PKG_B]);
		} finally {
			await server.close();
		}
	});

	it("does not fetch index.html when the root has none", async () => {
		await rm(path.join(root, "index.html"));
		const fetchImpl = mockCdn();
		const server = await devServer('import { b } from "pkg-b";\nconsole.log(b);', fetchImpl);
		try {
			const main = await server.transformRequest("/main.js");
			expect(main?.code).toContain('from "/@id/pkg-b"');
			expect(fetchImpl.mock.calls.map(([url]) => url)).toEqual([PKG_B]);
		} finally {
			await server.close();
		}
	});

	it.each([503, 429])("refetches a %i response on the next page load", async (status) => {
		const cdnFetch = mockCdn();
		const fetchImpl = vi.fn<FetchImpl>(async (url) => cdnFetch(url));
		fetchImpl.mockResolvedValueOnce({ ok: false, status, url: PKG_B, text: async () => "" });
		const server = await devServer('import { b } from "pkg-b";\nconsole.log(b);', fetchImpl, 0);
		try {
			await expect(server.transformRequest("/main.js")).rejects.toThrow(`HTTP ${status}`);

			const main = await server.transformRequest("/main.js");
			expect(main?.code).toContain('from "/@id/pkg-b"');
			expect(fetchImpl.mock.calls.map(([url]) => url)).toEqual([PKG_B, PKG_B]);
		} finally {
			await server.close();
		}
	});

	it("refetches an HTML page on the next page load", async () => {
		const cdnFetch = mockCdn();
		const fetchImpl = vi.fn<FetchImpl>(async (url) => cdnFetch(url));
		fetchImpl.mockResolvedValueOnce({
			ok: true,
			status: 200,
			url: "https://portal.test/login",
			text: async () => "<!doctype html><html><body>Sign in</body></html>",
		});
		const server = await devServer('import { b } from "pkg-b";\nconsole.log(b);', fetchImpl);
		try {
			await expect(server.transformRequest("/main.js")).rejects.toThrow("served an HTML page");

			const main = await server.transformRequest("/main.js");
			expect(main?.code).toContain('from "/@id/pkg-b"');
			expect(fetchImpl.mock.calls.map(([url]) => url)).toEqual([PKG_B, PKG_B]);
		} finally {
			await server.close();
		}
	});

	it("keeps a 404 for the server's lifetime", async () => {
		const fetchImpl = mockCdn();
		const server = await devServer('import { x } from "pkg-missing";\nconsole.log(x);', fetchImpl);
		try {
			await expect(server.transformRequest("/main.js")).rejects.toThrow("HTTP 404");
			await expect(server.transformRequest("/main.js")).rejects.toThrow("HTTP 404");
			expect(fetchImpl.mock.calls.map(([url]) => url)).toEqual([
				"https://cdn.skypack.dev/pkg-missing",
			]);
		} finally {
			await server.close();
		}
	});
});
