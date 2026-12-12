// Public API of the server: sessions, the builder/simplifier loop, the agent backends, persistence and the HTTP/WebSocket
// server. Also re-exports the protocol (types, events and helpers shared with the page).

export * from "@get-ouroboros/ouroboros-protocol";

export { Session, FINISH_PROMPTS, CONTINUE_TURN_NOTE, formatAnswers, type BackendFactory, type RoleOption, type SessionFork, type SessionOptions } from "./session.ts";
export { resolveWorkspace } from "./workspace.ts";
export { SessionManager, type ManagedSession, type Principal, type ManagerEvent, type SessionBuilder } from "./sessions.ts";
export { startServer, isServerAddress, isValidPort, type ServerAddress, MAX_MESSAGE_BYTES, type CustomMessage, type ServerOptions, type MessageContext, type ServerExtension, type ExtensionHost, type ExtensionHandlers, type ExtensionClient } from "./server.ts";
export { createBackend, parseModelSpec, type BackendConstructor, type BackendRegistry } from "./backends/index.ts";
export { ClaudeBackend, taskNoteFor, type ClaudeBackendOptions } from "./backends/claude.ts";
export {
	runLoop,
	isNoSuggestions,
	HANDOVER_NOTE,
	CONTINUE_NOTE,
	type LoopOptions,
	type LoopResume,
	type LoopStep,
	type LoopSummary,
	type StopReason,
} from "./loop.ts";
export {
	SessionStore,
	saveWorkspace,
	loadWorkspace,
	loadSaved,
	loadHistory,
	pruneSessions,
	newSessionId,
	resumeHint,
	isValidId,
	sessionsDir,
	appHome,
	envPrefix,
	type SavedHistory,
	type SavedRole,
	type SavedRoles,
	type SavedSession,
	type SavedWorkspace,
	WorkspacePrefsStore,
	trackChoices,
	workspacePrefsPath,
	type WorkspacePrefs,
} from "./persist.ts";
export { ImageStore } from "./image-store.ts";
export { SettingsStore, DEFAULT_SETTINGS, settingsPath, parseSettings } from "./settings.ts";
export { FeedbackStore, feedbackPath, parseFeedbackInput } from "./feedback.ts";
export { FEEDBACK_TOOL, FEEDBACK_LIST_TOOL, FEEDBACK_SERVER, FEEDBACK_NOTE, FEEDBACK_LIST_NOTE } from "./backends/feedback-tool.ts";
export { SUGGEST_TOOL, SUGGEST_SERVER, SUGGEST_NOTES } from "./backends/suggest-tool.ts";
export { WAIT_TOOL, WAIT_SERVER, WAIT_NOTE } from "./backends/wait-tool.ts";
export { WakeLock, type WakeLockDeps, type WakeLockSettings } from "./wakelock.ts";
export { generateTitle, cleanTitle, TITLE_PROMPT, type TitleOptions } from "./title.ts";
export { writeCompileEntry, compileEntrySource, type CompileEntryOptions } from "./compile-entry.ts";
export { compiled, claudeExecutable, type CompiledAssets } from "./compiled.ts";
export { Updater, type UpdaterOptions, type GitRunner } from "./update.ts";
export { runUpdateCommand, type UpdateCommandOptions, type UpdateCommandOutput } from "./update-command.ts";
export { RemoteControl, findTailnet, TailscaleError, type RemoteControlOptions, type RemoteControlEvent, type Tailnet, type TailnetProxy } from "./tailscale.ts";
export { qrCode, type QrStream } from "./qr.ts";
