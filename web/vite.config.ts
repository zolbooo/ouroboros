import { defineWebConfig } from "@get-ouroboros/ouroboros-web/vite-config";

// The app's page, built into build/web (which src/index.ts serves). It reuses the generic web package's public files
// (manifest, icons, service worker).
export default defineWebConfig({
	root: import.meta.dirname,
	outDir: "../build/web",
	publicDir: `${import.meta.dirname}/../packages/web/public`,
});
