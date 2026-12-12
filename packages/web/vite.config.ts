import { defineWebConfig } from "./vite-config.js";

// Built into dist (packages/web/dist): the generic page, without plugins, that the package publishes. The ouroboros app
// serves its own page (web/, built into build/web), which adds the terminal plugin.
export default defineWebConfig({ root: import.meta.dirname, outDir: "dist" });
