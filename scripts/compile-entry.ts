// Generates build/entry.ts, the entry point of the single-file executable (`bun run compile`).
// See writeCompileEntry in @get-ouroboros/ouroboros-server.

import { writeCompileEntry } from "@get-ouroboros/ouroboros-server/compile-entry";

const root = `${import.meta.dir}/..`;
const files = await writeCompileEntry({ entry: `${root}/src/index.ts`, webDir: `${root}/build/web`, outFile: `${root}/build/entry.ts` });
console.log(`build/entry.ts: embedded ${files.length} web files`);
