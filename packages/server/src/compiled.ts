// Assets embedded by the single-file build (`bun run compile`). Undefined when running from source.

export interface CompiledAssets {
	/** Web build path (e.g. "index.html", "assets/index-abc.js") -> embedded $bunfs path. */
	web: Record<string, string>;
	/** Extracts the embedded Claude Code CLI to a real path and returns it. */
	claudeBin: () => string;
}

export const compiled = (globalThis as { ouroborosCompiled?: CompiledAssets }).ouroborosCompiled;

let claudePath: string | undefined;
/** Path of the Claude Code CLI to spawn, when compiled; the SDK resolves it itself otherwise. */
export const claudeExecutable = () => (compiled ? (claudePath ??= compiled.claudeBin()) : undefined);
