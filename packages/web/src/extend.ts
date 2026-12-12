// Extension points for a fork's entry file: handlers for extra (or observers of known) server messages, observers of the session state,
// the connection, custom client messages, and side panels opened from a header button.
// Register before (or right after) importing "./main.ts": handlers and panels work in either order, so an opt-in
// plugin package (such as ouroboros-terminal) can be imported from the entry file before or after main.ts.
//
//   import { addPanel, onServerMessage, onState, request, sendCustom } from "@get-ouroboros/ouroboros-web/src/extend.ts";
//   import "@get-ouroboros/ouroboros-web/src/main.ts";
//   const ws = addPanel({
//     id: "workspace", label: "Workspace", mode: "docked",
//     onOpen: () => save(true),
//     // "replaced": another panel (such as Feedback) took its place and it comes back when that one closes; keep the saved state.
//     onClose: (reason) => { if (reason === "user") save(false); },
//   });
//   onServerMessage<WorkspaceMessage>("workspace", (m) => renderWorkspace(ws.body, m));
//   onState((state) => (runButton.disabled = state.busy));
//   const files = await request<FilesMessage>({ type: "listFiles" }); // resolves with the reply echoing its id

import type { SessionState } from "@get-ouroboros/ouroboros-protocol";
import { send } from "./connection.ts";
import { $, el, ensureShell, icon, type IconName, type IconPath, ui } from "./dom.ts";
import s from "./extend.module.css";
export type { AgentGroupInfo, AgentGrouping } from "./agentGroups.ts";
/**
 * Group the sidebar's subagent list: the function gets each top-level subagent (its type, name and task) as its row
 * is added and returns the heading to list it under, or undefined to list it ungrouped, right after "Main agent".
 * Groups appear in the order their first subagent spawned; "Main agent" stays first. Rows already listed keep their
 * place, so set it at startup. By default rows are grouped by subagent type; pass undefined to stop grouping.
 *
 *   setAgentGrouping((sub) => (sub.type === "implementer" ? "Implementers" : sub.type && "Reviewers"));
 */
export { setAgentGrouping } from "./agentGroups.ts";

let sessionGroupLabel = "Current directory";
let onSessionGroupLabel: ((label: string) => void) | undefined;

/**
 * Without a workspace root from the server, the sidebar lists every session in one group headed "Current directory"
 * (and the composer leaves out "/open"). Set that heading, or pass "" to show none; the sidebar updates at once:
 *
 *   setSessionGroupLabel("");
 */
export function setSessionGroupLabel(label: string) {
	sessionGroupLabel = label;
	onSessionGroupLabel?.(label);
}

/** For the sidebar: the lone group's current heading; `onChange` (replacing any earlier one) gets each later one. */
export function bindSessionGroupLabel(onChange?: (label: string) => void): string {
	onSessionGroupLabel = onChange;
	return sessionGroupLabel;
}

export { isOnline, send, sessionId, switchSession } from "./connection.ts";

/**
 * Sets what a markdown code block's Run and Paste buttons do (the shell blocks of agent replies): `run(command, submit)`
 * puts the command somewhere (such as a terminal) and, when `submit`, runs it. Without a runner (the default) no buttons
 * are shown; pass undefined to take them away again.
 */
export { type CommandRunner, setCommandRunner } from "./markdown.ts";

let leaveSettingsHook: (() => boolean) | undefined;

/** For main.ts: the function that closes the settings page. */
export function bindLeaveSettings(leave: () => boolean) {
	leaveSettingsHook = leave;
}

/**
 * Brings the main view (panes) back when the settings page covers it, for a panel or view of your own that the user
 * just asked for. Returns whether the settings page was open.
 */
export function leaveSettings(): boolean {
	return leaveSettingsHook?.() ?? false;
}

/** Any server or client message: an object with a `type`. Interfaces need no index signature. */
export type CustomMessage = { type: string };

/**
 * Per type, the registered handlers in registration order. For a type main.ts knows they all observe it;
 * for one it does not, only the latest handles it (a later registration replaces an earlier one).
 */
const handlers = new Map<string, ((m: CustomMessage) => void)[]>();
const stateHandlers = new Set<(state: SessionState) => void>();
const connectionHandlers = new Set<(online: boolean) => void>();

/** Runs every handler, so one that throws does not stop the others or the page. */
function each<T>(fns: Iterable<(v: T) => void>, v: T) {
	for (const fn of Array.from(fns)) {
		try {
			fn(v);
		} catch (e) {
			console.error(e);
		}
	}
}

/**
 * Handles server messages of `type`. For a type the page does not know, the handler replaces the transcript's
 * handling (one per type; a later registration replaces an earlier one until it is unregistered). For a type the
 * page knows (such as `rejected`, `state` or `sessions`), the handler observes it: the page's own handling still
 * runs, and every handler registered for the type runs, none replacing another. Returns an unregister function.
 */
export function onServerMessage<M extends { type: string } = CustomMessage>(type: M["type"], handler: (m: M) => void): () => void {
	const h = handler as unknown as (m: CustomMessage) => void;
	const list = handlers.get(type) ?? [];
	// The same function registered twice still gets one call per message (and one unregister removes it).
	handlers.set(type, [...list.filter((x) => x !== h), h]);
	return () => {
		const rest = (handlers.get(type) ?? []).filter((x) => x !== h);
		if (rest.length) handlers.set(type, rest);
		else handlers.delete(type);
	};
}

/** Called with each session state the server sends, after the page has rendered it. Returns an unregister function. */
export function onState(handler: (state: SessionState) => void): () => void {
	stateHandlers.add(handler);
	return () => void stateHandlers.delete(handler);
}

/** Called with true when the connection opens and false when it drops. Returns an unregister function. */
export function onConnection(handler: (online: boolean) => void): () => void {
	connectionHandlers.add(handler);
	return () => void connectionHandlers.delete(handler);
}

/** For main.ts: a live server message the page handled itself; every onServerMessage handler for its type observes it. */
export function observeMessage(m: CustomMessage) {
	settleRequest(m);
	const list = handlers.get(m.type);
	if (list) each(list, m);
}

/** For main.ts: a state was rendered. */
export const notifyState = (state: SessionState) => each(stateHandlers, state);
/** For main.ts: the connection opened (true) or dropped (false). */
export function notifyConnection(online: boolean) {
	if (!online) {
		const waiting = [...pending.values()];
		pending.clear();
		for (const p of waiting) p.reject(new Error("connection lost"));
	}
	each(connectionHandlers, online);
}

/** Runs the handler registered for an unknown message type; false when there is none. */
export function dispatchCustom(m: CustomMessage): boolean {
	settleRequest(m);
	const h = handlers.get(m.type)?.at(-1);
	if (!h) return false;
	h(m);
	return true;
}

let lastId = 0;
/** A fresh request id, unique within the page. */
const newId = () => `r${Date.now().toString(36)}-${(++lastId).toString(36)}`;

/**
 * Sends a message the server's `onMessage` option (or a built-in handler) handles, with a generated string `id`
 * (unless `msg` has one) that the server echoes on its direct reply and on `rejected`. Returns that id.
 */
export function sendCustom<M extends { type: string; id?: string }>(msg: M): string {
	const id = msg.id ?? newId();
	send({ ...msg, id } as never);
	return id;
}

/** A server message answering a request: it echoes the request's id. */
export type Reply<M extends { type: string } = CustomMessage> = M & { id: string };
/** A request the server refused: `rejected` echoing the request's id. The rejection's `message` is the error's message. */
export class RequestRejected extends Error {
	constructor(readonly reply: Reply<{ type: "rejected"; message?: string }>) {
		super(reply.message ?? "rejected");
		this.name = "RequestRejected";
	}
}

const pending = new Map<string, { resolve: (m: Reply) => void; reject: (e: Error) => void }>();

/** Settles the request a server message answers, if any: `rejected` rejects it, any other type resolves it. */
function settleRequest(m: CustomMessage) {
	const id = (m as { id?: unknown }).id;
	if (typeof id !== "string") return;
	const p = pending.get(id);
	if (!p) return;
	pending.delete(id);
	if (m.type === "rejected") p.reject(new RequestRejected(m as Reply<{ type: "rejected"; message?: string }>));
	else p.resolve(m as Reply);
}

/**
 * Sends `msg` like sendCustom and resolves with the first server message echoing its id; rejects with
 * RequestRejected on a `rejected` echoing it, with a timeout error after `timeoutMs` (default 30s; 0 waits
 * forever), when the connection drops, and with `signal`'s reason when it aborts (which also forgets the request,
 * so a `timeoutMs: 0` request the server never answers directly can be cleaned up). Handlers registered for the
 * reply's type still run.
 */
export function request<R extends { type: string } = CustomMessage>(
	msg: { type: string; id?: string },
	{ timeoutMs = 30_000, signal }: { timeoutMs?: number; signal?: AbortSignal } = {},
): Promise<Reply<R>> {
	const id = msg.id ?? newId();
	return new Promise<Reply<R>>((resolve, reject) => {
		if (signal?.aborted) return reject(signal.reason);
		const onAbort = () => pending.get(id)?.reject(signal!.reason);
		const timer = timeoutMs > 0 ? setTimeout(() => pending.get(id)?.reject(new Error(`request ${msg.type} timed out`)), timeoutMs) : undefined;
		const done = <T>(fn: (v: T) => void) => (v: T) => {
			clearTimeout(timer);
			signal?.removeEventListener("abort", onAbort);
			pending.delete(id);
			fn(v);
		};
		pending.set(id, { resolve: done(resolve as (m: Reply) => void), reject: done(reject) });
		signal?.addEventListener("abort", onAbort, { once: true });
		try {
			sendCustom({ ...msg, id });
		} catch (e) {
			pending.get(id)?.reject(e as Error);
		}
	});
}

/** Whether a request with this id is still waiting (for tests). */
export const isPending = (id: string) => pending.has(id);

export interface PanelOptions {
	id: string;
	/** Header button text and panel heading. */
	label: string;
	/** Button tooltip; default the label. */
	title?: string;
	/**
	 * An icon shown before the button text: one of the built-in names, a custom path (`{ d: "M2 2h12" }`, drawn on
	 * a 16x16 grid like the built-ins), or your own SVG element. With an icon, narrow screens show the button icon-only.
	 */
	icon?: IconName | IconPath | SVGElement;
	/**
	 * overlay (default): floats over the page. docked: sits beside the panes, which narrow to make room; when that
	 * would leave the panes narrower than 360px (small windows, or the sessions sidebar taking the room) it floats instead.
	 */
	mode?: "overlay" | "docked";
	/**
	 * Called each time the panel opens, with whether it is docked (see Panel.docked). Focus has moved into the panel,
	 * except when it comes back after being replaced and focus was not in the panel that closed (see addPanel).
	 */
	onOpen?: (docked: boolean) => void;
	/** Called while the panel is open when it switches between docked and floating (window or sidebar resized). */
	onDockChange?: (docked: boolean) => void;
	/**
	 * Called each time the panel closes, with why: "replaced" when another panel opened in its place (it may come
	 * back when that one closes; see addPanel), "user" otherwise (its button, its close button, Escape, or
	 * `panel.close()`). Persist a closed state only for "user".
	 */
	onClose?: (reason: PanelCloseReason) => void;
}

/** Why a panel closed: "replaced" when another panel opened in its place, "user" for anything else. */
export type PanelCloseReason = "user" | "replaced";

export interface Panel {
	button: HTMLButtonElement;
	/** Fixed above the body (tabs, filters); empty and hidden until it has content. */
	header: HTMLDivElement;
	/** Where the fork renders its content; the only part that scrolls. */
	body: HTMLDivElement;
	/** Fixed below the body (actions); empty and hidden until it has content. */
	footer: HTMLDivElement;
	open(): void;
	close(): void;
	/**
	 * Shows `text` (e.g. a count) on the header button, also in its accessible name; undefined or "" removes it.
	 * `description` says what is counted in the accessible name, e.g. setBadge("3", "3 unread") reads "Inbox, 3 unread".
	 */
	setBadge(text?: string, description?: string): void;
	readonly isOpen: boolean;
	/**
	 * True while the panel is open and docked beside the panes (body[data-panel-docked]); false while it is closed,
	 * floats over the page (overlay mode), or is docked mode but too wide to fit and so floats.
	 */
	readonly docked: boolean;
}

/** A panel's internal show (focusing into it or not) and hide (with a reason; returns whether focus was inside). */
type PanelControl = { show(focus: boolean): void; hide(reason: PanelCloseReason): boolean };
/** The panel on show, if any. */
let openPanel: PanelControl | undefined;
/** The panel closed as "replaced" that comes back when the open panel is closed for reason "user". */
let restore: PanelControl | undefined;

const NOT_SKIPPED = ':not([tabindex="-1"])';
/** Controls reachable with Tab: disabled ones and those taken out of the tab order with tabindex="-1" are skipped. */
const FOCUSABLE = [
	"button:not([disabled])",
	"[href]",
	"input:not([disabled]):not([type=hidden])",
	"select:not([disabled])",
	"textarea:not([disabled])",
	"[tabindex]",
]
	.map((sel) => sel + NOT_SKIPPED)
	.join(", ");

/** The docked panel's full width (matches extend.module.css), the narrowest it may shrink to, and the narrowest the panes may get beside it. */
export const DOCK_WIDTH = 420;
export const MIN_DOCK_WIDTH = 360;
export const MIN_PANES_WIDTH = 360;

/** The docked panel's width beside the panes: up to DOCK_WIDTH, narrowed so the panes keep MIN_PANES_WIDTH; 0 when even MIN_DOCK_WIDTH does not fit. */
export function dockWidth(viewport: number, sidebar: number): number {
	const room = viewport - sidebar - MIN_PANES_WIDTH;
	return room < MIN_DOCK_WIDTH ? 0 : Math.min(DOCK_WIDTH, room);
}

/** Whether a docked panel fits beside the panes (at MIN_DOCK_WIDTH or wider) leaving them at least MIN_PANES_WIDTH. */
export const dockFits = (viewport: number, sidebar: number) => dockWidth(viewport, sidebar) > 0;

/** While a panel is open: tracks the header's height (it can wrap) and, for a docked one, whether and how wide it docks. */
function layoutPanel(docking: boolean) {
	document.body.style.setProperty("--panel-top", `${$("top").getBoundingClientRect().bottom}px`);
	if (!docking) return;
	const sidebar = $("sessions");
	const width = dockWidth(document.documentElement.clientWidth, sidebar?.getBoundingClientRect().width ?? 0);
	document.body.style.setProperty("--panel-width", `${width || DOCK_WIDTH}px`);
	document.body.toggleAttribute("data-panel-docked", width > 0);
}

export interface ActionButtonOptions {
	/** Becomes the button's id (`header-<id>` or `composer-<id>`). */
	id: string;
	/** Button text and accessible name. */
	label: string;
	/** Tooltip; default the label. */
	title?: string;
	/** As PanelOptions.icon: with an icon, narrow screens show the button icon-only. */
	icon?: IconName | IconPath | SVGElement;
	/** Accent (primary) style instead of the quiet one panel buttons use. */
	primary?: boolean;
	onClick?: (e: MouseEvent) => void;
}

export type HeaderButtonOptions = ActionButtonOptions;
export type ComposerButtonOptions = ActionButtonOptions;

/** A header or composer action button whose label (and optional badge) can change. */
export interface ActionButton {
	button: HTMLButtonElement;
	/** Replaces the button text and accessible name (keeping a shown badge), and the tooltip (default the label). */
	setLabel(label: string, title?: string): void;
	/**
	 * Shows `text` (e.g. a count) on the button, also in its accessible name; undefined or "" removes it.
	 * `description` says what is counted in the accessible name, e.g. setBadge("3", "3 unread") reads "Inbox, 3 unread".
	 */
	setBadge(text?: string, description?: string): void;
	/** Takes the button out of the page for good. */
	remove(): void;
}

/** The part of an ActionButton shared with panel buttons. */
type LabelledButton = Omit<ActionButton, "remove">;

/** A button with optional icon, a label span and a (hidden) badge, with setLabel/setBadge over them. */
function labelledButton(label: string, title: string | undefined, iconOpt: ActionButtonOptions["icon"], cls: string): LabelledButton {
	const button = el("button", cls);
	button.type = "button";
	if (iconOpt) {
		button.append(iconOpt instanceof Element ? iconOpt : icon(iconOpt));
		button.classList.add(s.iconic!);
	}
	const text = button.appendChild(el("span", s.label, label));
	const badge = button.appendChild(el("span", s.badge));
	badge.hidden = true;
	badge.setAttribute("aria-hidden", "true");
	let current = label;
	let badgeText = "";
	let badgeDesc = "";
	// The label may be hidden on narrow screens; the accessible name stays.
	const name = () => button.setAttribute("aria-label", badgeText ? `${current}, ${badgeDesc || badgeText}` : current);
	const handle: LabelledButton = {
		button,
		setLabel(next, nextTitle) {
			current = next;
			text.textContent = next;
			button.title = nextTitle ?? next;
			name();
		},
		setBadge(t, description) {
			badgeText = t ?? "";
			badgeDesc = description ?? "";
			badge.hidden = !badgeText;
			badge.textContent = badgeText;
			name();
		},
	};
	button.title = title ?? label;
	name();
	return handle;
}

/** A header button styled like the panel buttons; inserted before the cwd. */
function headerButton(label: string, title: string | undefined, iconOpt: ActionButtonOptions["icon"], cls: string): LabelledButton {
	ensureShell();
	const handle = labelledButton(label, title, iconOpt, `${cls} ${s.open}`);
	// Before the cwd, which sits at the far right of the header; buttons keep call order.
	$("top").insertBefore(handle.button, $("cwd"));
	return handle;
}

/**
 * Adds a plain action button to the page header (after earlier header and panel buttons). Returns a handle
 * (since 0.7; earlier versions returned the button itself, now `handle.button`).
 */
export function addHeaderButton({ id, label, title, icon: iconOpt, primary, onClick }: ActionButtonOptions): ActionButton {
	const handle = headerButton(label, title, iconOpt, primary ? `${ui.primary} ${s.action}` : ui.ghost!);
	handle.button.id = `header-${id}`;
	if (onClick) handle.button.addEventListener("click", onClick);
	return { ...handle, remove: () => handle.button.remove() };
}

const composerButtons: HTMLButtonElement[] = [];
let composerSend: HTMLButtonElement | undefined;
let composerInput: HTMLTextAreaElement | undefined;

/**
 * For main.ts: (re)places the composer buttons just before `send`, the primary pane's Send button, in call order,
 * and records the primary pane's input for setComposerText.
 * Called after each state, so the buttons follow the primary pane when panes are made or the primary changes.
 */
export function placeComposerButtons(sendButton: HTMLButtonElement | undefined, input?: HTMLTextAreaElement) {
	composerSend = sendButton;
	composerInput = input;
	if (!sendButton || !composerButtons.length) return;
	const inPlace = composerButtons.every((b, i) => b.nextElementSibling === (composerButtons[i + 1] ?? sendButton));
	if (!inPlace) sendButton.before(...composerButtons);
}

/**
 * Adds an action button to the primary pane's composer bar, just before Send (after earlier composer buttons).
 * It stays there when panes are rebuilt. It keeps its label whole (up to a max-width); the model picker and toggles shrink first to keep Send on the row.
 */
export function addComposerButton({ id, label, title, icon: iconOpt, primary, onClick }: ActionButtonOptions): ActionButton {
	const handle = labelledButton(label, title, iconOpt, `${primary ? ui.primary : ui.ghost} ${s.composerAction}`);
	handle.button.id = `composer-${id}`;
	if (onClick) handle.button.addEventListener("click", onClick);
	composerButtons.push(handle.button);
	placeComposerButtons(composerSend);
	return {
		...handle,
		remove() {
			const i = composerButtons.indexOf(handle.button);
			if (i >= 0) composerButtons.splice(i, 1);
			handle.button.remove();
		},
	};
}

/**
 * Adds a header button that toggles a side panel. One panel shows at a time: opening one while another is open
 * closes that one with reason "replaced", and it comes back (its onOpen runs again) when the new one is closed for
 * reason "user". When the new one is itself replaced before that, the panel opened after it takes over: only the
 * first panel of such a chain comes back, not the ones that stood in for it. Opening or closing the replaced panel
 * yourself (its button or `open()`/`close()`) in the meantime cancels its return. A returning panel takes focus only
 * if focus was inside the panel that closed (e.g. Escape there); otherwise focus stays where it was.
 */
export function addPanel({ id, label, title, icon: iconOpt, mode = "overlay", onOpen, onClose, onDockChange }: PanelOptions): Panel {
	const labelled = headerButton(label, title, iconOpt, ui.ghost!);
	const { button } = labelled;
	button.setAttribute("aria-expanded", "false");
	button.setAttribute("aria-controls", `panel-${id}`);
	const aside = el("aside", `${s.panel}${mode === "docked" ? ` ${s.docked}` : ""}`);
	aside.id = `panel-${id}`;
	aside.hidden = true;
	aside.tabIndex = -1;
	aside.setAttribute("aria-label", label);
	const head = aside.appendChild(el("div", s.head));
	head.append(el("h2", null, label));
	const x = head.appendChild(el("button", `${ui.ghost} ${ui.round}`));
	x.type = "button";
	x.title = "Close";
	x.setAttribute("aria-label", `Close ${label}`);
	x.append(icon("cross"));
	const header = aside.appendChild(el("div", s.header));
	const body = aside.appendChild(el("div", s.body));
	const footer = aside.appendChild(el("div", s.footer));

	let resize: ResizeObserver | undefined;
	let wasDocked = false;
	const layout = () => {
		layoutPanel(mode === "docked");
		const now = panel.docked;
		if (now === wasDocked) return;
		wasDocked = now;
		try {
			onDockChange?.(now);
		} catch (e) {
			console.error(e);
		}
	};
	const track = (on: boolean) => {
		resize?.disconnect();
		resize = undefined;
		window.removeEventListener("resize", layout);
		if (!on) {
			if (mode === "docked") {
				document.body.removeAttribute("data-panel-docked");
				document.body.style.removeProperty("--panel-width");
			}
			wasDocked = false;
			return;
		}
		layoutPanel(mode === "docked");
		wasDocked = panel.docked;
		window.addEventListener("resize", layout);
		if (typeof ResizeObserver !== "undefined") {
			resize = new ResizeObserver(layout);
			resize.observe($("top"));
			const sidebar = $("sessions");
			if (sidebar) resize.observe(sidebar);
		}
	};
	const show = (focus: boolean) => {
		openPanel = control;
		aside.hidden = false;
		button.setAttribute("aria-expanded", "true");
		track(true);
		if (focus) ([header, body, footer].map((part) => part.querySelector<HTMLElement>(FOCUSABLE)).find(Boolean) ?? aside).focus();
		onOpen?.(panel.docked);
	};
	/** Hides the panel and reports whether focus was inside it (it then moves to the button). */
	const hide = (reason: PanelCloseReason) => {
		const had = aside.contains(document.activeElement);
		if (openPanel === control) openPanel = undefined;
		aside.hidden = true;
		button.setAttribute("aria-expanded", "false");
		track(false);
		if (had) button.focus();
		onClose?.(reason);
		return had;
	};
	const control: PanelControl = { show, hide };
	const panel: Panel = {
		button,
		header,
		body,
		footer,
		open() {
			if (panel.isOpen) return;
			// Opened on purpose: it no longer waits to come back.
			if (restore === control) restore = undefined;
			const current = openPanel;
			if (current) {
				// A stand-in being replaced hands the panel waiting to come back to this one.
				restore ??= current;
				current.hide("replaced");
			} else restore = undefined;
			show(true);
		},
		close() {
			if (!panel.isOpen) {
				// Closed on purpose while replaced: it stays closed.
				if (restore === control) restore = undefined;
				return;
			}
			const back = restore;
			restore = undefined;
			const had = hide("user");
			// Unless onClose opened a panel itself.
			if (back && !openPanel) back.show(had);
		},
		setBadge: labelled.setBadge,
		get isOpen() {
			return !aside.hidden;
		},
		get docked() {
			return mode === "docked" && !aside.hidden && document.body.hasAttribute("data-panel-docked");
		},
	};
	button.addEventListener("click", () => (panel.isOpen ? panel.close() : panel.open()));
	x.addEventListener("click", () => panel.close());
	aside.addEventListener("keydown", (e) => {
		if (e.key !== "Escape" || e.defaultPrevented) return;
		e.preventDefault();
		panel.close();
	});
	document.body.append(aside);
	return panel;
}

export interface ComposerTextOptions {
	/** Focus the composer, with the caret at the end (default true). */
	focus?: boolean;
	/** Keep an existing draft and add the text after it, on a new paragraph (default false: replace the draft). */
	keepDraft?: boolean;
}

/**
 * Puts `text` into the primary pane's composer (replacing the draft unless `keepDraft`), without sending it.
 * Returns false when there is no composer yet (before the first state).
 */
export function setComposerText(text: string, { focus = true, keepDraft = false }: ComposerTextOptions = {}): boolean {
	const input = composerInput;
	if (!input) return false;
	const draft = keepDraft ? input.value.trimEnd() : "";
	input.value = draft ? `${draft}\n\n${text}` : text;
	// Lets the pane save the draft and resize, as typing does.
	input.dispatchEvent(new Event("input", { bubbles: true }));
	if (focus) {
		input.focus();
		input.setSelectionRange(input.value.length, input.value.length);
	}
	return true;
}
