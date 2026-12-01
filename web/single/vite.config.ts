// Single-file build of the unkernel page: one self-contained HTML file with the
// page's JS/CSS/workers inline and the kernels, GL/Vulkan renderers and distro
// images embedded as base64 (turned into Blob URLs at startup).
//   KW_WISP=<url>[,<url>]  default Wisp server(s) (the project's refuses file:// and other origins)
//   KW_DISTROS=debian,alpine  which images to embed (default: debian,alpine)
import { execFileSync } from "node:child_process";
import { copyFileSync, createWriteStream, readFileSync, renameSync, statSync } from "node:fs";
import { gzipSync } from "node:zlib";
import path from "node:path";
import { pipeline } from "node:stream/promises";
import tailwindcss from "@tailwindcss/vite";
import react from "@vitejs/plugin-react";
import { defineConfig, type Plugin } from "vite";

const here = import.meta.dirname;
const assets = path.join(here, "assets");
const page = JSON.parse(readFileSync(path.join(assets, "page.json"), "utf8"));
const wanted = (process.env.KW_DISTROS ?? "debian,alpine").split(",").map((s) => s.trim()).filter(Boolean);
const distroMeta = (page.distros as { name: string; file: string; size: number; image: string }[]).filter((d) => wanted.includes(d.name))
	.sort((a, b) => wanted.indexOf(a.name) - wanted.indexOf(b.name));

type Blobby = { id: string; file: string; type: string; gz: boolean };
const blobs: Blobby[] = [
	{ id: "up", file: "unkernel-up.wasm", type: "application/wasm", gz: true },
	{ id: "smp", file: "unkernel-smp.wasm", type: "application/wasm", gz: true },
	{ id: "glmjs", file: "virgl.mjs", type: "text/javascript", gz: true },
	{ id: "glwasm", file: "virgl.wasm", type: "application/wasm", gz: true },
	{ id: "vk", file: "kwvk-naga.wasm", type: "application/wasm", gz: true },
	...distroMeta.map((d) => ({ id: `d-${d.name}`, file: d.file, type: "application/octet-stream", gz: false })),
];

const git = () => { try { return execFileSync("git", ["log", "-1", "--format=%H %cI"], { cwd: here, encoding: "utf8" }).trim().split(" "); } catch { return ["", ""]; } };

/** virtual:unkernel-kernel: Blob URLs made at startup from the data the build appends to the HTML. */
function kernelPlugin(): Plugin {
	const ID = "\0virtual:unkernel-kernel";
	return {
		name: "single:kernel",
		resolveId: (id) => (id === "virtual:unkernel-kernel" ? ID : null),
		load(id) {
			if (id !== ID) return null;
			const list = JSON.stringify(blobs.map(({ id, type, gz }) => ({ id, type, gz })));
			return `
const urls = globalThis.__kwBlobs || {};
export const kernelUrl = urls.up;
export const kernelSmpUrl = urls.smp ?? null;
export const glUrl = urls.glmjs ?? null;
export const glWasmUrl = urls.glwasm ?? null;
export const vkShaderUrl = urls.vk ?? null;
export const distros = ${JSON.stringify(distroMeta.map((d) => d.name))}.map((name) => {
	const meta = ${JSON.stringify(Object.fromEntries(distroMeta.map((d) => [d.name, { size: d.size, imageId: d.image }])))}[name];
	return { name, url: urls["d-" + name].href, size: meta.size, imageId: meta.imageId };
});
`;
		},
	};
}


/** Runs before the app's module: decodes the embedded data into Blob URLs (globalThis.__kwBlobs). */
const bootstrap = `
const list = ${JSON.stringify(blobs.map(({ id, type, gz }) => ({ id, type, gz })))};
async function gunzip(bytes) {
	const s = new Blob([bytes]).stream().pipeThrough(new DecompressionStream("gzip"));
	return new Uint8Array(await new Response(s).arrayBuffer());
}
function fromB64(s) {
	if (typeof Uint8Array.fromBase64 === "function") return Uint8Array.fromBase64(s);
	const out = new Uint8Array(Math.floor(s.length * 3 / 4) - (s.endsWith("==") ? 2 : s.endsWith("=") ? 1 : 0));
	let o = 0; const CH = 1 << 22;
	for (let i = 0; i < s.length; i += CH) {
		const bin = atob(s.slice(i, i + CH));
		for (let j = 0; j < bin.length; j++) out[o++] = bin.charCodeAt(j);
	}
	return out;
}
const urls = {};
globalThis.__kwReady = (async () => {
await Promise.all(list.map(async ({ id, type, gz }) => {
	const el = document.getElementById("kw-data-" + id);
	if (!el) return;
	let bytes = fromB64(el.textContent.trim());
	el.remove();
	if (gz) bytes = await gunzip(bytes);
	urls[id] = new URL(URL.createObjectURL(new Blob([bytes], { type })));
}));
globalThis.__kwBlobs = urls;
})();
`;

/** `new Worker(new URL("./x.ts", import.meta.url), {...})` becomes an inlined Vite worker. */
function inlineWorkers(): Plugin {
	return {
		name: "single:inline-workers",
		enforce: "pre",
		transform(code, id) {
			if (!/(js\/web\/(worker|cpu|wasi)|src\/data)\.ts$/.test(id)) return null;
			let n = 0; const imports: string[] = [];
			const out = code.replace(/new Worker\(new URL\((["'])(\.\/[^"']+)\1, import\.meta\.url\), \{ type: "module", (.*?)\}\)/g, (_m, _q, file: string, opts: string) => {
				const name = `__KWW${n++}`;
				imports.push(`import ${name} from ${JSON.stringify(file + "?worker&inline")};`);
				return `new ${name}({ ${opts} })`;
			});
			return n ? { code: imports.join("\n") + "\n" + out, map: null } : null;
		},
	};
}

/** Module cycle apps/index -> ... -> appwindows -> apps/index reads APPS at load: enter it through appwindows first. */
function cycleOrder(): Plugin {
	return {
		name: "single:cycle-order",
		enforce: "pre",
		transform(code, id) {
			if (!id.endsWith("web/src/main.tsx")) return null;
			return { code: 'import "./appwindows.ts";\n' + code, map: null };
		},
	};
}

/** The GL module's wasm next to its Blob module: give sdk.ts the URL (locateFile). */
function glWasm(): Plugin {
	return {
		name: "single:gl-wasm",
		enforce: "pre",
		transform(code, id) {
			if (id.endsWith("web/src/config.ts"))
				// blob: URLs keep their scheme; and no fetch() routes to the project's mirror (it refuses other origins): apt etc. go through Wisp. ?routes=1 turns them back on.
				return code.replace("(u.origin === location.origin ?", "(u.protocol !== \"blob:\" && u.origin === location.origin ?")
					.replace('routes: url.get("routes") === "0" ? null : { ...DEFAULT_ROUTES }', 'routes: url.get("routes") === "1" ? { ...DEFAULT_ROUTES } : null');
			if (!id.endsWith("web/src/sdk.ts")) return null;
			return code
				.replace('import { glUrl, kernelSmpUrl', 'import { glWasmUrl, glUrl, kernelSmpUrl')
				.replace("glUrl ? { module: glUrl }", "glUrl ? { module: glUrl, wasm: glWasmUrl ?? undefined }");
		},
	};
}

/** Inline the entry chunk and CSS into index.html, drop the links that need files, append the data. */
function singleFile(): Plugin {
	let outDir = "";
	return {
		name: "single:file",
		apply: "build",
		configResolved(c) { outDir = path.resolve(c.root, c.build.outDir); },
		transformIndexHtml: {
			order: "post",
			handler(html) {
				return html
					.replace(/<link rel="(?:apple-touch-icon|manifest|alternate)"[^>]*>\n?/g, "")
					.replace(/<meta property="og:(?:image|url)[^>]*>\n?/g, "");
			},
		},
		generateBundle: { order: "post", handler(_o, bundle) {
			const htmlName = Object.keys(bundle).find((k) => k.endsWith(".html"))!;
			const htmlAsset = bundle[htmlName] as { source: string };
			let html = String(htmlAsset.source);
			for (const [name, f] of Object.entries(bundle)) {
				if (f.type === "chunk" && f.isEntry) {
					const re = new RegExp(`<script type="module"[^>]*src="[^"]*${name.split("/").pop()}"[^>]*></script>`);
					html = html.replace(re, () => "");
					// module script goes last (after the data), so it is added in closeBundle
					(this as any).__entry = f.code;
					delete bundle[name];
				} else if (f.type === "asset" && name.endsWith(".css")) {
					html = html.replace(new RegExp(`<link rel="stylesheet"[^>]*href="[^"]*${name.split("/").pop()}"[^>]*>`), () => `<style>${String(f.source)}</style>`);
					delete bundle[name];
				}
			}
			for (const [name, f] of Object.entries(bundle)) {
				if (f.type === "asset" && name.endsWith(".svg")) {
					html = html.replace(new RegExp(`href="[^"]*${name.split("/").pop()}"`), () => `href="data:image/svg+xml;base64,${Buffer.from(f.source as any).toString("base64")}"`);
					delete bundle[name];
				}
			}
			const entry = ((this as any).__entry as string).replace(/<\/script/gi, "<\\/script");
			(htmlAsset as any).source = html;
			(this as any).__pending = entry;
			pending.entry = entry;
		} },
		async closeBundle() {
			if (!pending.entry) return;
			const file = path.join(outDir, "index.html");
			const html = readFileSync(file, "utf8");
			const i = html.lastIndexOf("</body>");
			const out = path.join(outDir, "index.html.full");
			const ws = createWriteStream(out);
			const w = (s: string | Buffer) => new Promise<void>((r) => (ws.write(s) ? r() : ws.once("drain", () => r())));
			await w(html.slice(0, i));
			for (const b of blobs) {
				let buf = readFileSync(path.join(assets, b.file));
				const raw = buf.length;
				if (b.gz) buf = gzipSync(buf, { level: 9 });
				console.log(`[single] ${b.id}: ${(raw / 1048576).toFixed(1)} MiB${b.gz ? ` -> gz ${(buf.length / 1048576).toFixed(1)} MiB` : ""}`);
				await w(`<script type="application/octet-stream" id="kw-data-${b.id}">${buf.toString("base64")}</script>\n`);
			}
			await w(`<script>${bootstrap}</script>\n`);
			await w(`<script type="module">await globalThis.__kwReady;\n${pending.entry}</script>\n`);
			await w(html.slice(i));
			await new Promise<void>((r) => ws.end(r));
			renameSync(out, file);
			copyFileSync(file, path.join(outDir, "unkernel.html"));
			console.log(`[single] ${path.join(outDir, "unkernel.html")}: ${(statSync(file).size / 1048576).toFixed(1)} MiB`);
		},
	};
}
const pending: { entry: string } = { entry: "" };

const [commit, date] = git();
export default defineConfig({
	root: path.join(here, ".."),
	publicDir: false,
	base: "./",
	define: {
		__KW_BUILD__: JSON.stringify({ linux: page.linux, kernel: page.tag, commit, date }),
		__KW_WISP__: JSON.stringify((process.env.KW_WISP ?? "").split(",").map((s) => s.trim()).filter(Boolean)),
	},
	worker: { format: "es", plugins: () => [inlineWorkers()], rollupOptions: { output: { codeSplitting: false } } },
	build: {
		target: "esnext",
		minify: process.env.KW_MIN === "0" ? false : "oxc",
		outDir: path.join(here, "dist"),
		emptyOutDir: true,
		assetsInlineLimit: 1 << 30,
		cssCodeSplit: false,
		chunkSizeWarningLimit: 1 << 30,
		modulePreload: false,
		rolldownOptions: { input: path.join(here, "..", "index.html"), output: { codeSplitting: false, strictExecutionOrder: true } },
	},
	plugins: [kernelPlugin(), cycleOrder(), inlineWorkers(), glWasm(), react(), tailwindcss(), singleFile()],
});
