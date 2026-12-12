// Shared contract between the CLI/loop and the two agent backends.

import type { Usage } from "./usage.ts";
import type { ContextUsage } from "./context.ts";

/** A role with its own pane. The default app has "builder" and "simplifier"; a session may configure others
 *  (see RoleInfo and SessionOptions.roles). */
export type Role = "builder" | "simplifier" | (string & {});
export type BackendKind = "claude" | "agy";
export type Effort = "low" | "medium" | "high" | "xhigh" | "max";
/** The default app's pane roles. A session's own roles are in SessionState.agents. */
export const ROLES: readonly Role[] = ["builder", "simplifier"];

/** An agent a session runs, each with its own pane, as the page shows it. The primary role is the first one. */
export interface RoleInfo {
	id: Role;
	label: string;
}

/** Optional parts of a session. loop: builder/simplifier review rounds and finish modes (needs a "simplifier"
 *  role). */
export interface SessionFeatures {
	loop: boolean;
}
export const EFFORTS: readonly Effort[] = ["low", "medium", "high", "xhigh", "max"];

/** The OpenCode models listed with effort variants (`-low` ... `-xhigh`): the Google AI plan's. Other OpenCode ids are
 *  used as they are, even when they end in an effort word (`opencode:openrouter/qwen/qwen3-max`). */
export const OPENCODE_EFFORT_PREFIX = "opencode:google-ai-plan/";

/** OpenCode providers that reach only Google's APIs (*.googleapis.com): the Google AI plan, a Gemini API key, Vertex AI.
 *  The only ones a read-only agent's sandbox lets through. */
const OPENCODE_GOOGLE_PROVIDERS = ["google-ai-plan", "google", "google-vertex"];

/** Whether a model id (an agy id or `opencode:<provider>/<model>`) talks only to Google's APIs. */
export function reachesGoogleOnly(id: string): boolean {
	if (!id.startsWith("opencode:")) return true;
	return OPENCODE_GOOGLE_PROVIDERS.includes(id.slice("opencode:".length).split("/")[0]!);
}

/** Splits an agy model id like "gemini-4-neon-high" into its base and effort suffix. */
export function parseAgyEffort(id: string): { base: string; effort: Effort } | undefined {
	if (id.startsWith("opencode:") && !id.startsWith(OPENCODE_EFFORT_PREFIX)) return undefined;
	const m = /^(.+)-([a-z]+)$/.exec(id);
	if (!m || !(EFFORTS as readonly string[]).includes(m[2]!)) return undefined;
	return { base: m[1]!, effort: m[2] as Effort };
}

/** Image types the UI accepts and the backends forward. */
export const IMAGE_TYPES = ["image/png", "image/jpeg", "image/gif", "image/webp"] as const;
export type ImageType = (typeof IMAGE_TYPES)[number];
/** Per image, decoded. */
export const MAX_IMAGE_BYTES = 5 * 1024 * 1024;
export const MAX_IMAGES = 10;
/** Non-image files attached to a message: per file (decoded) and per message. The server saves them where the
 *  agent can read them with its own tools and lists their paths in the prompt. */
export const MAX_FILE_BYTES = 10 * 1024 * 1024;
export const MAX_FILES = 10;

/** A byte count as "512 B", "3.4 KB" or "1.2 MB". */
export const formatBytes = (n: number) => (n < 1024 ? `${n} B` : n < 1024 * 1024 ? `${(n / 1024).toFixed(1)} KB` : `${(n / 1024 / 1024).toFixed(1)} MB`);

/** The display name of Claude's wait_for_sessions tool calls; their summary lists the sessions still pending. */
export const WAIT_TOOL_NAME = "Wait for sessions";

/** Read-file tools across backends (Claude's `Read`, ACP's `read_file`). */
export const isReadTool = (name?: string) => !!name && /^read(_?file)?$/i.test(name);

/** The file path in a tool's input, if any. */
export function inputPath(input: unknown): string | undefined {
	if (!input || typeof input !== "object") return undefined;
	const o = input as Record<string, unknown>;
	const v = o.file_path ?? o.path ?? o.Path ?? o.FilePath ?? o.filePath ?? o.absolute_path ?? o.AbsolutePath;
	return typeof v === "string" && v ? v : undefined;
}

const slashes = (s: string) => s.replace(/\\/g, "/");

/** path relative to dir when it lies inside it ("src/a.ts"), otherwise path as given (dir itself included).
 *  "/" and "\\" count as the same separator, so mixed Windows paths match. */
export function relativePath(path: string, dir: string | undefined): string {
	const base = dir && slashes(dir).replace(/\/+$/, "");
	if (!base || !slashes(path).startsWith(`${base}/`)) return path;
	return path.slice(base.length).replace(/^[\\/]+/, "") || path;
}

const IMAGE_EXTS: Record<string, ImageType> = { png: "image/png", jpg: "image/jpeg", jpeg: "image/jpeg", gif: "image/gif", webp: "image/webp" };
/** The MIME type of an image file, by extension; undefined for anything else. */
export const imageMimeType = (path: string): ImageType | undefined => IMAGE_EXTS[/\.([a-z]+)$/i.exec(path)?.[1]?.toLowerCase() ?? ""];

/** An image attached to a user message (or returned by an agent): base64 data without a data: prefix. */
export interface ImageAttachment {
	mimeType: ImageType;
	data: string;
	/** Only in history the server replays: a content key. data is "" then, and the page loads the image from
	 *  /event-image?token=<token>&ref=<ref>. */
	ref?: string;
	/** Only in replayed history: pixel size read from the image header, when it could be parsed. */
	width?: number;
	height?: number;
}

/** A non-image file sent with a message: base64 data (no data: prefix); mimeType may be empty. A resend may
 *  instead name a file an earlier message saved (path, as in its FileRef). */
export type FileAttachment = { name: string; mimeType?: string; data: string } | { path: string; mimeType?: string };

/** A file the server saved for a message (shown on the user message; the agent gets the path). */
export interface FileRef {
	name: string;
	path: string;
	size: number;
	mimeType?: string;
}

/** Streamed while a turn runs. Backends emit these; the UI renders them. */
export type AgentEvent =
	/** Assistant text delta. parentId: the subagent call (e.g. an Agent tool call) that produced it. */
	| { type: "text"; text: string; parentId?: string }
	| { type: "thinking"; text: string; parentId?: string } // reasoning delta (may be empty/absent)
	/**
	 * The server's one-line summary of prose the agent wrote before a tool call in the same response. Unlike thinking
	 * it is meant for the user. A whole block, never merged with another. parentId: the subagent call that produced it.
	 */
	| { type: "narration"; text: string; parentId?: string }
	| {
			type: "tool";
			id: string;
			name: string; // e.g. "Edit", "Bash", "Agent(implementer)"
			summary: string; // one line: file path, command, subagent task...
			/** What the call is for, in words, when the backend reports it (e.g. Bash's `description`). */
			description?: string;
			status: "started" | "completed" | "failed";
			/** Full input, on "started" (long strings truncated). */
			input?: unknown;
			/** Result text, on "completed"/"failed" (truncated, except a subagent's report). */
			output?: string;
			/** Id of the tool call (e.g. a subagent) this one ran under. */
			parentId?: string;
			/** For a finished subagent call: the id other agents address it by (e.g. in SendMessage). */
			agentId?: string;
			/** For a subagent call: the kind of subagent it runs (e.g. Claude's subagent_type, "implementer"). */
			subagentType?: string;
			/** For a subagent call, on "started": the model it runs on as far as known up front (the call's own model, else its agent definition's, else the session's for an inheriting definition); a later context event may report the exact id. */
			model?: string;
			/** For a subagent call, on "started": its effort, when known. */
			effort?: Effort;
	  }
	/** A message one agent sent another (Claude's SendMessage). parentId: the subagent call that sent it,
	 *  if a subagent did; to: the recipient as the sender named it (an agent id or name). */
	| { type: "agent-message"; id: string; to: string; text: string; parentId?: string }
	/** A one-line description of the tool calls in toolIds (Claude's tool_use_summary). */
	| { type: "tool-summary"; summary: string; toolIds: string[] }
	/** An image the agent or a tool returned. parentId: the tool call it came from, if any. ref, width, height: as on ImageAttachment (set only in replayed history, where data is ""). */
	| { type: "image"; mimeType: string; data: string; parentId?: string; ref?: string; width?: number; height?: number }
	| { type: "notice"; text: string } // retries, model fallbacks, etc.
	/** The agent suggests the user start a new session with this prompt as its first message (suggest_new_session);
	 *  title: a short label for it. */
	| { type: "suggestion"; prompt: string; title?: string }
	/** A background task (a backgrounded shell command or subagent, a Monitor, ...) started, progressed or ended.
	 *  Each event carries the task's state so far; later events for the same id replace earlier ones. */
	| ({ type: "task" } & BackgroundTask)
	/** How much of the main agent's context window the conversation now uses (tokens). used 0 after a compaction
	 *  until the next response reports a count. With parentId: a subagent's own context (parentId: its tool call),
	 *  and model: the model it runs on. */
	| ({ type: "context"; parentId?: string; model?: string; effort?: Effort } & ContextUsage);

export type TaskStatus = "running" | "completed" | "failed" | "stopped";

/** A task running in the background of a turn. Claude keeps the turn open until every one has settled. */
export interface BackgroundTask {
	id: string;
	status: TaskStatus;
	/** What it is, as the backend names it, e.g. "local_bash", "local_agent", "monitor". */
	kind?: string;
	/** For a subagent task: the subagent's type, e.g. "implementer". */
	subagentType?: string;
	description: string;
	/** For a shell task (or Monitor): the full command it runs. */
	command?: string;
	/** The tool call that started it. */
	toolId?: string;
	/** The subagent tool call it runs under, if a subagent started it. */
	parentId?: string;
	/** When it started (ms since epoch), and when it ended. */
	startedAt?: number;
	endedAt?: number;
	/** A one-line status (progress) or the final summary. */
	summary?: string;
	/** The end of its output, once it has ended (a shell command's output; truncated). */
	output?: string;
	/** The id the agent itself uses for the task, when that differs from `id` (agy: "<conversation>/task-N", as its
	 *  manage_task calls name it). */
	ref?: string;
	/** The task outlives the turn that started it and can't be stopped from here (agy's background commands): it stays
	 *  listed when the turn ends, and its later events arrive between turns. */
	detached?: boolean;
}

export interface TurnResult {
	/** Full assistant text of the turn (what the other agent gets to read). */
	text: string;
	/** "end_turn", "cancelled", "max_turns", "error", ... */
	stopReason: string;
	/** Cost of this turn only, not a running total. */
	costUsd?: number;
}

export interface ModelInfo {
	id: string;
	name: string;
}

export interface PermissionRequest {
	tool: string;
	summary: string;
	/** The whole input behind the summary (e.g. the untruncated command), when the summary does not show all of it. */
	detail?: string;
	/** Set when a subagent made the call (Claude only): its id, and its type (`subagent_type`) when known. */
	agent?: PermissionAgent;
}

export interface PermissionAgent {
	id: string;
	type?: string;
}

export const FEEDBACK_CATEGORIES = ["limitation", "bug", "friction", "improvement"] as const;
export type FeedbackCategory = (typeof FEEDBACK_CATEGORIES)[number];
/** Longest stored text per field; longer text is cut. */
export const FEEDBACK_LIMITS = { title: 200, details: 4000, suggestion: 2000, subagent: 100, subagentModel: 100 } as const;

/** What an agent files about the harness itself (not about the user's project). */
export interface FeedbackInput {
	category: FeedbackCategory;
	title: string;
	details: string;
	suggestion?: string;
}

/** A FeedbackInput plus who filed it; what a backend hands to BackendOptions.onFeedback. */
export interface FeedbackReport extends FeedbackInput {
	/** The session's agent (for a subagent's entry, the agent that started it). */
	role: Role;
	kind: BackendKind;
	/** The session agent's model (for a subagent's entry too; see subagentModel). */
	model: string;
	/** Set when a subagent filed the entry rather than the session's own agent: its type (`subagent_type`, e.g.
	 *  "implementer" or "general-purpose"). Claude only. */
	subagent?: string;
	/** The subagent's model, when known: the model its own replies reported, else its agent definition's model when
	 *  that names one (an alias such as "opus" is kept as is). Unset when neither is known (e.g. a definition with
	 *  no model or "inherit", before the subagent's first reply was seen). */
	subagentModel?: string;
}

/** A stored entry (one line of feedback.jsonl). at: ISO time. */
export interface FeedbackEntry extends FeedbackReport {
	id: string;
	at: string;
	sessionId?: string;
	cwd?: string;
	/** ISO time the user dismissed the entry: the panel hides it (until shown again) and leaves it out of the badge
	 *  count, while agents' list_feedback still sees it. Absent while not dismissed. */
	dismissed?: string;
}

/** A question an agent left for the user with the submit_question tool; shown once the loop (or turn) finishes. */
export interface OutstandingQuestion {
	/** The id submit_question returned (what cancel_question takes); absent in sessions saved before withdrawing. */
	id?: string;
	question: string;
	/** Why the agent asks, or what it assumed meanwhile. */
	context?: string;
	/** What the agent does meanwhile, as a short imperative ("Use Postgres"): the "keep assumption" answer. */
	assumption?: string;
	/** Possible answers the agent suggests. */
	options?: string[];
	/** The session's agent that asked (for a subagent's question, the agent that started it). */
	role: Role;
	/** Set when a subagent asked rather than the session's own agent: its type. */
	subagent?: string;
}

/** A multiple-choice question an agent asks the user (Claude's AskUserQuestion). */
export interface Question {
	question: string;
	header: string;
	multiSelect: boolean;
	/** The agent's options followed by OTHER_OPTION, which takes a free-text description. */
	options: { label: string; description: string }[];
}

/** The option that lets the user describe their own answer instead of picking one of the agent's. */
export const OTHER_OPTION = "Other";

/** The user's answer to one Question: chosen option labels, and the description typed for OTHER_OPTION. */
export interface QuestionAnswer {
	selected: string[];
	other?: string;
}

export interface BackendOptions {
	role: Role;
	cwd: string;
	model: string;
	/** Models to try, in order, when `model` is unavailable (e.g. not permitted for this account). Claude only. */
	fallbackModels?: string[];
	/** Claude backend only; agy encodes effort as a model id suffix. */
	effort?: Effort;
	/** Simplifier: must not modify files (Claude: read-only tools; agy: plan mode). */
	readOnly: boolean;
	/** The model and effort of the builder's `implementer` subagents (Claude, non-read-only backends only); default
	 *  DEFAULTS.implementer. */
	implementer?: ImplementerSettings;
	/** Start in research mode (see Backend.setResearch); ignored for read-only and side backends. */
	research?: boolean;
	/** Skip permission prompts entirely. */
	yolo?: boolean;
	/** Asked before a tool that is not auto-approved runs. Resolve true to allow. */
	askPermission?: (req: PermissionRequest) => Promise<boolean>;
	/** Asked when the agent poses questions; one answer per question, or undefined if the user dismissed them. */
	askQuestion?: (questions: Question[]) => Promise<QuestionAnswer[] | undefined>;
	/** Claude only: days Claude Code keeps its transcripts, read at each query so a changed setting applies on the next
	 *  one. Passed as the `cleanupPeriodDays` setting, but never shorter than the user's own Claude Code setting. */
	cleanupPeriodDays?: () => number;
	/** Backend session to continue (Claude: SDK resume; agy: ACP session/resume or session/load). */
	resumeSessionId?: string;
	/** The resumed session's cumulative cost in USD as of its last result. Cost reports are cumulative over a resumed
	 *  session, so this is the baseline a turn's cost is measured from; without it the first resumed turn's cost is unknown. */
	resumeCostUsd?: number;
	/** Called when the backend's session id changes (undefined after reset), so it can be persisted. */
	onSessionId?: (id: string | undefined) => void;
	/** Called when the session's cumulative cost changes, so it can be persisted for resumeCostUsd. */
	onSessionCost?: (usd: number) => void;
	/** Warnings meant for the terminal, e.g. a session that could not be resumed. */
	onNotice?: (text: string) => void;
	/** Called when the backend started a new conversation by itself (e.g. its model moved to another agent, which can't carry
	 *  the earlier one over), so the session can stop relying on the agent's memory of earlier turns. */
	onNewConversation?: () => void;
	/** Called when the agent files feedback about the harness. Giving it turns the feedback tool on (Claude only);
	 *  throwing reports the failure to the agent. */
	onFeedback?: (report: FeedbackReport) => void | Promise<void>;
	/** Reads the feedback already filed. Giving it (with onFeedback) adds a list_feedback tool so agents can check for
	 *  an existing entry before filing a new one (Claude only). */
	listFeedback?: () => FeedbackEntry[] | Promise<FeedbackEntry[]>;
	/** Turns on the submit_question and cancel_question tools (Claude only). `submit` is called when the agent (or a
	 *  subagent) queues a question and returns the id it was queued under; `cancel` is called when the agent withdraws
	 *  one by that id: "queued" when it had not been shown yet, "shown" when it was withdrawn from an open block, false
	 *  when the id is unknown, belongs to another pane or the user already answered or dismissed it. */
	outstandingQuestions?: { submit: (q: OutstandingQuestion) => string; cancel: (id: string) => "queued" | "shown" | false };
	/** Turns on the suggest_new_session tool (Claude only): the agent can offer the user a new session with a prompt
	 *  of its writing as the first message. Each call comes back as a `suggestion` event in the turn's stream. */
	suggestSessions?: boolean;
	/** Waits until the given sessions are idle, at most `timeoutMs`, or until `signal` aborts. `sessions` are ids of
	 *  other sessions working in this session's directory (or one overlapping it), as the peer note lists them; an
	 *  unknown id (or an empty list) rejects. Giving it turns the wait_for_sessions
	 *  tool on (Claude builder only). `onPending` is called with the labels of the busy peers being waited on when the
	 *  wait starts (only if there are any) and again whenever that list changes while the wait is pending; never with an
	 *  empty list. */
	waitForPeers?: (sessions: string[], timeoutMs: number, signal: AbortSignal, onPending?: (pending: string[]) => void) => Promise<PeerWaitResult>;
}

/** How a BackendOptions.waitForPeers wait ended. Peers are the sessions waited for, as one-line labels: a title or task, with the directory when
 *  it differs from the waiting session's. */
export interface PeerWaitResult {
	/** Why it ended: every waited-for peer is idle (or waiting behind this one), the timeout ran out, or the signal aborted. */
	ended: "idle" | "timeout" | "aborted";
	/** Peers that were blocking when the wait began and have since gone idle or closed. */
	finished: string[];
	/** Peers still blocking when it ended (empty when ended is "idle"). */
	busy: string[];
	/** Busy peers not waited for: their agent started waiting after this one did and their waits lead back to this
	 *  session (directly or through other waiting sessions), so they wait for it in turn (waits are served in the order
	 *  they began, so sessions waiting on each other never deadlock). */
	waiting: string[];
}

export interface Backend {
	readonly kind: BackendKind;
	readonly role: Role;
	/** Models selectable on this backend. */
	listModels(): Promise<ModelInfo[]>;
	getModel(): string;
	/** Takes effect on the next turn; the conversation is kept. */
	setModel(id: string): Promise<void>;
	getEffort(): Effort | undefined;
	/** On agy, switches to the sibling model id; throws if the id has no effort suffix. */
	setEffort(effort: Effort): Promise<void>;
	/** Changes the implementer subagents' model and effort; takes effect on the next query. Absent when the backend
	 *  has no implementer subagents (agy). */
	setImplementer?(settings: ImplementerSettings): void;
	/** Switches the agent between its own role and research mode (read-only tools plus web search/fetch, a research
	 *  prompt, no implementers); takes effect from the next turn; the conversation is kept. Absent when the backend has
	 *  no research mode (agy). */
	setResearch?(on: boolean): void;
	/** Turns permission prompts off (true) or back on (false) for this backend, as the `yolo` option does at start.
	 *  A read-only backend stays read-only. Absent when the backend can't switch. */
	setYolo?(on: boolean): void;
	/** Run one turn in this backend's ongoing conversation. Never called concurrently. */
	send(prompt: string, onEvent: (e: AgentEvent) => void, images?: ImageAttachment[]): Promise<TurnResult>;
	/** Inject a user message into the running turn. Resolves false if it could not be taken. A backend that can
	 *  tell resolves { delivered } instead: whether the model actually received it (true) or the turn ended first. */
	steer?(text: string, images?: ImageAttachment[]): Promise<boolean | { delivered: Promise<boolean> }>;
	/** Whether prompts may carry images. Treated as true when absent. */
	supportsImages?(): Promise<boolean>;
	/** Stop a background task of the running turn (see the "task" AgentEvent); a final task event follows. */
	stopTask?(id: string): Promise<void>;
	/** Stop the running turn, if any; send() then resolves with stopReason "cancelled". */
	interrupt(): Promise<void>;
	/** Plan usage limits for the current model; undefined when unavailable. Must not run a paid turn. */
	usage?(): Promise<Usage | undefined>;
	/** A copy of the backend's current conversation as a new session the caller can resume (Claude: SDK forkSession);
	 *  undefined when it has none yet. Absent when the backend cannot fork. */
	fork?(): Promise<string | undefined>;
	/** Marks the point just before the next send(): an opaque token rewind() can return the conversation to
	 *  (dropping that send's prompt and everything after it). Absent when the backend cannot rewind. */
	checkpoint?(): string;
	/** Return the conversation to a checkpoint() taken earlier; the next send() continues from there. */
	rewind?(checkpoint: string): Promise<void>;
	/** Drop the conversation; the next send() starts a fresh one. */
	reset(): Promise<void>;
	close(): Promise<void>;
}

/** The builder's `implementer` subagents (Claude only). model: a Claude model alias ("sonnet", "opus", "haiku",
 *  "fable"), "inherit" for the builder's own model, or a full Claude model id such as "claude-sonnet-5-5". */
export interface ImplementerSettings {
	model: string;
	effort: Effort;
}

/** The implementer models the page offers; any Claude model id is accepted too (see isValidImplementerModel). */
export const IMPLEMENTER_MODELS: readonly { id: string; label: string }[] = [
	{ id: "inherit", label: "Same as builder" },
	{ id: "fable", label: "Fable" },
	{ id: "opus", label: "Opus" },
	{ id: "sonnet", label: "Sonnet" },
	{ id: "haiku", label: "Haiku" },
];

/** An implementer model: a listed alias (or "inherit"), or a Claude model id such as "claude-sonnet-5-5", including
 *  Vertex ("claude-sonnet-4-5@20250929") and Bedrock ("us.anthropic.claude-sonnet-4-5-20250929-v1:0", "us-gov.anthropic.…") forms,
 *  optionally with a "[1m]"-style suffix. Lowercase only. */
export const isValidImplementerModel = (m: unknown): m is string =>
	typeof m === "string" && (IMPLEMENTER_MODELS.some((x) => x.id === m) || /^(?:(?:[a-z][a-z-]*\.)?anthropic\.)?claude-[a-z0-9][a-z0-9.@:-]{0,90}(?:\[[a-z0-9]+\])?$/.test(m));

/** `v` as implementer settings when it holds a valid model and effort; otherwise undefined. */
export function parseImplementer(v: unknown): ImplementerSettings | undefined {
	if (!v || typeof v !== "object" || Array.isArray(v)) return undefined;
	const { model, effort } = v as Record<string, unknown>;
	return isValidImplementerModel(model) && EFFORTS.includes(effort as Effort) ? { model, effort: effort as Effort } : undefined;
}

export const DEFAULTS = {
	builder: { kind: "claude" as BackendKind, model: "claude-opus-5-5", effort: "medium" as Effort },
	simplifier: { kind: "agy" as BackendKind, model: "gemini-4-neon-medium" },
	rounds: 2,
	finish: "multi" as Finish,
	implementer: { model: "sonnet", effort: "medium" } as ImplementerSettings,
};

/** How a finished loop delivers its changes: atomic commits on the current branch (multi), a pull request, or
 *  whatever the task itself asks for (custom). */
export type Finish = "multi" | "pr" | "custom";
export const FINISHES: Finish[] = ["multi", "pr", "custom"];

/** Loop rounds: a whole number from 0 to 20. */
/** A session name as /rename stores it: one line, at most 200 characters. */
export const normalizeSessionTitle = (raw: string) => raw.replace(/\s+/g, " ").trim().slice(0, 200).trim();

export const isValidRounds = (n: unknown): n is number => typeof n === "number" && Number.isInteger(n) && n >= 0 && n <= 20;

/** Client -> server messages (each goes to the session named by the WebSocket URL's `session` param). Server ->
 *  client: { type: "replay", events: SessionEvent[] } and { type: "state" } of that session on connect, then every
 *  SessionEvent of it live; { type: "feedback", entries, path } to every client on connect and whenever an agent
 *  files feedback (only when the server has a feedback store); { type: "models", id? } and { type: "rejected", message, id? } go only to the sender. Any client
 *  message may carry a string `id` (a non-string `id` is rejected); every direct reply to it (models, rejected,
 *  sessionCreated excepted: its `id` is the new session's) echoes that id (for messages whose `id` names a target, such as
 *  closeSession or permission, that is the id echoed). */
/** A subagent a steer is addressed to. id: its Agent tool call id; agentId: the id SendMessage addresses it by,
 *  once known; name: its display name. */
export interface SteerTarget {
	id: string;
	agentId?: string;
	name: string;
}

/** Server -> page: the reply to ntfyTest. error: why the test notification could not be sent. */
export interface NtfyTestedMessage {
	type: "ntfyTested";
	error?: string;
	id?: string;
}

/** Any client message may also carry a client-supplied request `id` (see above). */
export type ClientMessage = { id?: string } & (
	/** spec/effort: switch the role's model and/or effort (as setModel/setEffort would) before sending. research: turn
	 *  research mode on first (the primary only; /research <question>), refusing the message if it can't be.
	 *  hidden: the message is for the agent only; it is kept in the history but the page shows no bubble for it. */
	| { type: "chat"; role: Role; text: string; images?: ImageAttachment[]; files?: FileAttachment[]; spec?: string; effort?: Effort; research?: true; hidden?: true }
	/** to: a subagent of the role the message is meant for; the role's main agent is asked to forward it. */
	| { type: "steer"; role: Role; text: string; images?: ImageAttachment[]; files?: FileAttachment[]; to?: SteerTarget }
	/** Queue a message for the role to get as a turn of its own once the loop (or its running turn) ends; sent at
	 *  once as a chat message when nothing is running. hidden: as for chat. */
	| { type: "after"; role: Role; text: string; images?: ImageAttachment[]; files?: FileAttachment[]; hidden?: true }
	/** Interrupt the role's running chat turn and start one with its queued steers right away. */
	| { type: "sendNow"; role: Role }
	/** Replace an earlier chat message (by its SessionEvent mid) with text: the role's transcript and agent are
	 *  rewound to just before it, then text is sent as the next turn. The role must be idle.
	 *  The message's images and files are sent again, except those listed in drop (indices into its images / files);
	 *  absent keeps them all. Text may be empty when an attachment remains. */
	| { type: "edit"; role: Role; mid: string; text: string; drop?: { images?: number[]; files?: number[] } }
	/** Withdraw a queued steer (by its id) that has not been delivered yet. */
	| { type: "cancelSteer"; role: Role; id: string }
	/** Start the loop with a task (build, then review rounds), or without one: review rounds on existing work. */
	| { type: "loop"; task?: string; images?: ImageAttachment[]; files?: FileAttachment[]; review?: never }
	/** Review rounds on existing work (`/review <prompt>`) with the user's instructions for the reviewer (the
	 *  simplifier), e.g. "focus on the auth module". */
	| { type: "loop"; review: string; task?: never; images?: never; files?: never }
	| { type: "stop" }
	/** Stop the loop's simplifier now and pass its review so far on to the builder. */
	| { type: "handOver" }
	/** Continue the last stopped loop from the step it was interrupted at. */
	| { type: "continueLoop" }
	/** Continue the role's interrupted chat turn (see RoleState.canContinue). */
	| { type: "continueTurn"; role: Role }
	| { type: "setModel"; role: Role; spec: string }
	| { type: "setEffort"; role: Role; effort: Effort }
	| { type: "setRounds"; rounds: number }
	| { type: "setFinish"; finish: Finish }
	/** Turn research mode on or off (the builder idle, no loop). */
	| { type: "setResearch"; on: boolean }
	/** Turn permission prompts off (on: true) or back on for this session only (/yolo). */
	| { type: "setYolo"; on: boolean }
	/** Name this session (/rename); kept over generated titles, edits and /clear. Empty clears the name. */
	| { type: "rename"; title: string }
	/** Change the primary agent's implementer subagents' model and/or effort (omitted fields keep their value). */
	| { type: "setImplementer"; model?: string; effort?: Effort }
	| { type: "listModels" }
	/** Change settings: global keys are saved to settings.json, launch keys kept in memory; unknown keys are ignored. */
	| { type: "setSettings"; settings: Partial<Settings> }
	| { type: "permission"; id: string; allow: boolean }
	/** Answers to a question request, one per question; omitted to dismiss it. */
	| { type: "question"; id: string; answers?: QuestionAnswer[] }
	/** Ask a side question in the role's side chat (opened on first use) without touching its main conversation. */
	| { type: "btw"; role: Role; text: string }
	/** Stop the side chat's current answer, keeping the chat open. */
	| { type: "btwStop"; role: Role }
	/** Close the role's side chat and discard its backend. */
	| { type: "btwClose"; role: Role }
	/** Serve the page to the tailnet (like `ouroboros rc`); replies { type: "remoteEnabled", url } or { ..., error }. */
	| { type: "enableRemote" }
	/** Stop serving the page to the tailnet (/rc off); replies { type: "remoteDisabled" } or { ..., error }. */
	| { type: "disableRemote" }
	/** Whether this page is visible and focused; the server sends no phone notification (ntfy) while any page is. */
	| { type: "active"; active: boolean }
	/** Send a test notification; replies { type: "ntfyTested" } or { ..., error }. url/token: the Settings fields as
	 *  typed (validated like setSettings), else the saved settings. */
	| { type: "ntfyTest"; url?: string; token?: string }
	/** Start another session; replies { type: "sessionCreated", id }. cwd is the workspace root or a directory inside
	 *  it, absolute or relative to the root (default: the root). prompt is sent to the new session's main agent as its
	 *  first message: a loop task when loop is set and the session has the loop, else a plain chat message. */
	| { type: "newSession"; cwd?: string; prompt?: string; loop?: boolean }
	/** Start a fork of the session this client shows: a new session in its directory with its models, efforts, loop
	 *  settings and transcript, whose agents continue forks of its conversations (Claude; other backends start fresh).
	 *  The source session is untouched. Replies { type: "sessionCreated", id, note? }, note naming roles that start
	 *  fresh. prompt and loop as in newSession. */
	| { type: "forkSession"; prompt?: string; loop?: boolean }
	/** List the subdirectories of path (relative to the workspace root, default the root); replies { type: "dirs" } & DirListing. */
	| { type: "listDirs"; path?: string }
	/** Close a session, including the one this client shows; closing the last one opens a fresh one in its directory. */
	| { type: "closeSession"; id: string }
	/** Reorder the sidebar's folders: `folders` in their new order (absolute paths, as in the sessions message's `folders`).
	 *  Unknown ones are ignored; listed folders left out keep their relative order after the given ones. Every client of
	 *  the user gets the updated sessions message. */
	| { type: "reorderFolders"; folders: string[] }
	/** Stop a running background task (by its task event id) of the role's running turn. With message, then send it
	 *  to the role's main agent (mid-turn, like steer) behind a note naming the stopped task (e.g. a subagent). */
	| { type: "stopTask"; role: Role; taskId: string; message?: string }
	/** Delete a feedback entry by its id; every client then gets the updated { type: "feedback" } list. */
	| { type: "deleteFeedback"; feedbackId: string }
	/** Dismiss a feedback entry (dismissed: true) or restore it (false); every client then gets the updated
	 *  { type: "feedback" } list. */
	| { type: "dismissFeedback"; feedbackId: string; dismissed: boolean }
	/** Mark the role's outstanding-questions block (by its event id) answered or dismissed; the session then emits
	 *  outstanding-resolved. A block already resolved is left as is. */
	| { type: "resolveOutstanding"; role: Role; id: string; answered: boolean }
	/** Attach this client to the terminal of the session's working directory (a shell in its cwd, shared by all sessions in that directory), starting the shell if none runs, sized
	 *  cols x rows. Replies { type: "termData", reset: true } with the scrollback so far; this client then gets the
	 *  shell's output live until termDetach or disconnect. */
	| { type: "termOpen"; cols: number; rows: number }
	/** Stop sending this client the terminal's output (the panel was hidden); the shell keeps running, shared with the other sessions in the directory. */
	| { type: "termDetach" }
	/** Keystrokes (or pasted text) for the session's shell. */
	| { type: "termInput"; data: string }
	/** Resize the directory's terminal (shared by all its sessions); the last client to resize wins. */
	| { type: "termResize"; cols: number; rows: number }
	/** Kill the directory's shell (shared by all sessions in it); clients attached to any of them get termExit. The next termOpen starts a fresh one. */
	| { type: "termKill" }
	/** Replace the directory's shell (shared by all sessions in it) with a fresh one in the session's cwd, sized cols x rows, without any termExit
	 *  (so no panel closes). Subscribes the sender like termOpen; every client attached to the terminal, of any session in that directory, the sender included, gets
	 *  { type: "termData", reset: true, data: "" }. */
	| { type: "termRestart"; cols: number; rows: number }
	/** Check for a newer version now; every client then gets { type: "update", status }. */
	| { type: "checkUpdate" }
	/** Install the available update (UpdateStatus.available with installable) and restart into it: the agents are
	 *  stopped and the new version resumes the workspace on the same URL, so pages reconnect on their own. */
	| { type: "installUpdate" }
	/** The composer's /restart: restarts the server process (the agents are stopped), typically on the same URL so open
	 *  pages reconnect. Handled by ServerOptions.onRestart. In the ouroboros CLI, a source checkout rebuilds the web
	 *  UI first; the compiled binary restarts only into a downloaded update (UpdateStatus.downloaded). Replies
	 *  { type: "restarted" } just before it restarts, or { type: "restarted", error } when it can't (build failure,
	 *  already restarting); { type: "rejected" } when the server has no onRestart. */
	| { type: "restart" }
);

/** What the app knows about updates: broadcast as { type: "update", status } on connect and whenever it changes. */
export interface UpdateStatus {
	/** The running version, e.g. "0.20.0". */
	current: string;
	/** "binary": the release executable, which can update itself; "source": a git checkout, which only reports
	 *  that its upstream branch has new commits. */
	mode: "binary" | "source";
	/** A check is running. */
	checking?: boolean;
	/** When the last check finished (ms since the epoch). */
	checkedAt?: number;
	/** Why the last check or install failed. */
	error?: string;
	/** A newer version, when the last check found one. */
	available?: {
		/** "0.21.0" for a release; for a source checkout, the upstream branch, e.g. "origin/main". */
		version: string;
		/** Release page (or repository) to read about it. */
		url?: string;
		/** Whether installUpdate can install it from the page. */
		installable: boolean;
		/** What to do instead when it can't be installed from the page (e.g. a command to run). */
		hint?: string;
	};
	/** Set while an update installs (installUpdate, or an automatic download). received/total: bytes downloaded so
	 *  far and in all, during "downloading"; "restarting" only after installUpdate. */
	installing?: { phase: "downloading" | "verifying" | "restarting"; received?: number; total?: number };
	/** A newer version installed in place of the running executable (an automatic download, see
	 *  UpdaterOptions.autoDownload): it runs from the next restart, e.g. the composer's /restart. */
	downloaded?: string;
}

/** Server -> client messages of a working directory's terminal, shared by all sessions in it; sent only to the clients attached to it (termOpen), whichever of those sessions they show. */
export type TerminalMessage =
	/** Shell output, decoded as UTF-8. reset: the reply to termOpen, or the broadcast of a termRestart; clear the screen, then write data (the scrollback). */
	| { type: "termData"; data: string; reset?: boolean }
	/** The shell ended (it exited on its own, or termKill): clients close their terminal panel. The next termOpen
	 *  starts a fresh shell. A termRestart does not send this. */
	| { type: "termExit"; code: number | null; signal?: string };

/** What a session's agents wait on the user for (SessionSummary.waiting). */
export type SessionWaiting = { kind: "question" } | { kind: "permission"; detail: string };

/** One session in the sidebar list: { type: "sessions", sessions, root?, folders? } is broadcast to every client on connect and
 *  whenever a session is added, removed, retitled or starts or stops working. root is present when the server has a
 *  workspace root (sessions can then run in directories inside it). folders, present with root, lists the folders that
 *  have had a session in this workspace (absolute paths, in the user's order: oldest first by default), including ones from a resumed workspace, so the
 *  sidebar can keep showing a folder after its last session is closed. */
export interface SessionSummary {
	id: string;
	/** The session's absolute working directory. */
	cwd: string;
	title?: string;
	lastTask?: string;
	busy: boolean;
	/** Whether the agent working now is the primary one (false: another pane's agent, e.g. the simplifier). */
	busyPrimary?: boolean;
	/** How many background tasks are running. */
	tasks?: number;
	/** Set while an agent waits on the user: an unanswered question (preferred) or permission request, with the
	 *  newest pending permission's notification line (permissionDetail). */
	waiting?: SessionWaiting;
	/** Set while the session's agent is in wait_for_sessions, waiting for other sessions to go idle. */
	peerWait?: true;
	/** Set until the session's first turn starts. */
	empty?: true;
}

/** Reply to listDirs. path: "/"-separated, relative to root ("" is the root itself), canonical (symlinks resolved). */
export interface DirListing {
	root: string;
	path: string;
	dirs: string[];
	truncated?: boolean;
}

/** Global settings: the same for every launch, saved in ~/.ouroboros/settings.json (see settings.ts). */
export interface GlobalSettings {
	/** Keep the Mac awake while any agent turn or loop is running. */
	preventSleep: boolean;
	/** Let the display sleep (and the screensaver start) while the Mac is held awake for a task. */
	allowDisplaySleep: boolean;
	/** Let the Mac sleep when its display (lid) is closed, even while awake for a task. */
	allowClosedDisplaySleep: boolean;
	/** Check for a newer version at startup and every 6 hours ($OUROBOROS_NO_UPDATE_CHECK turns this off regardless). */
	checkUpdates: boolean;
	/** The ntfy topic URL phone notifications are published to (e.g. https://ntfy.sh/<topic>); "" turns them off. */
	ntfyUrl: string;
	/** Access token for the ntfy server (sent as a Bearer token); "" for none. */
	ntfyToken: string;
	/** Days to keep saved sessions (ouroboros deletes older ones at startup) and, passed to Claude Code as its
	 *  cleanupPeriodDays, its transcripts (never shorter than the user's own setting). A whole number, at least 1. */
	cleanupPeriodDays: number;
	/** Models the agy backend falls back to, in order, when its model is out of quota or unavailable: agy ids,
	 *  `opencode:<provider>/<model>[-effort]`, or `opencode:<provider>` (the same model through that OpenCode provider). */
	agyFallbacks: string[];
}
/** Settings of one launch (a running server): shared by its sessions, kept in memory, never written to settings.json. */
export interface LaunchSettings {
	/** The Loop switch: whether a message to the primary agent starts a loop. */
	loopEnabled: boolean;
}
/** What the page gets in { type: "settings" } and changes with setSettings. */
export type Settings = GlobalSettings & LaunchSettings;

/** What the wake lock (wakelock.ts) is doing. */
export interface WakeLockStatus {
	/** A caffeinate assertion is held. */
	awake: boolean;
	/** Closed-display sleep is disabled (IOPMrootDomain clamshell state). */
	lidSleepBlocked: boolean;
	/** The display (and screensaver) is kept awake too: the held caffeinate has -d. */
	displaySleepBlocked: boolean;
	/** Why a requested behavior isn't in effect, if it isn't. */
	notice?: string;
}
