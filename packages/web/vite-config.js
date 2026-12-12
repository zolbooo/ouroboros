// The web UI's Vite settings as a helper, so an app that builds its own page (its index.html and entry file
// importing "@get-ouroboros/ouroboros-web/src/main.ts") gets the same CSS-module naming and build options:
//
//   // vite.config.ts
//   import { defineWebConfig } from "@get-ouroboros/ouroboros-web/vite-config";
//   export default defineWebConfig({ root: import.meta.dirname, outDir: "dist" });
//
// Plain JavaScript (types in vite-config.d.ts) so Node can load it from node_modules, where it will not strip types.

import { defineConfig } from "vite";

/**
 * Vite configuration for a page built on the web UI. No inline scripts, so the server's CSP stays strict.
 * @param {import("./vite-config.d.ts").WebConfigOptions} options
 * @returns {import("vite").UserConfig}
 */
export function defineWebConfig({ root, outDir = "dist", publicDir }) {
	return defineConfig({
		root,
		...(publicDir === undefined ? {} : { publicDir }),
		css: {
			// *.module.css files are scoped per component; short hashed names in the build.
			modules: { generateScopedName: process.env.NODE_ENV === "production" ? "_[hash:base64:6]" : "[name]_[local]_[hash:base64:4]" },
		},
		build: {
			outDir,
			emptyOutDir: true,
			modulePreload: { polyfill: false },
			// CSS is split per JS chunk: the entry's CSS loads with the page, lazily loaded parts (the image viewer)
			// bring their own stylesheet when first used.
			cssCodeSplit: true,
		},
	});
}
