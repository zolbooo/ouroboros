// The terminal panel: a shell in the session's working directory (shared by the sessions in it), docked below the panes. The shell lives on the
// server (it keeps running while the panel is hidden and across reloads); this is just a view onto it through xterm.

import type { TerminalClientMessage, TerminalMessage } from "../protocol.ts";
import type { FitAddon } from "@xterm/addon-fit";
import type { Terminal } from "@xterm/xterm";
import { flash } from "@get-ouroboros/ouroboros-web/src/connection.ts";
import { $, el, ensureShell, icon, ui } from "@get-ouroboros/ouroboros-web/src/dom.ts";
import { isOnline, send as sendMessage, sessionId } from "@get-ouroboros/ouroboros-web/src/extend.ts";
import { primaryPane } from "@get-ouroboros/ouroboros-web/src/panes.ts";
import { pref, storageKey } from "@get-ouroboros/ouroboros-web/src/store.ts";
import { LocalEcho, PREDICTION_TTL } from "./localEcho.ts";
import { ReplayGate } from "./replayGate.ts";
import s from "./terminal.module.css";
import { isClearKey, isToggleKey } from "./terminalKeys.ts";

/** The web package types `send` for its own client messages; the terminal's are this package's. */
const send = (m: TerminalClientMessage) => sendMessage(m as never);

const replay = new ReplayGate();
const openPref = pref("ouroboros.terminal", "closed", ["open", "closed"]);
const HEIGHT_KEY = storageKey("ouroboros.terminalHeight");
const MIN_HEIGHT = 120;
const DEFAULT_HEIGHT = 280;
/** Largest share of the viewport the panel may take, so the panes (and the composer) stay usable. */
const MAX_SHARE = 0.8;

let panel: HTMLElement;
let host: HTMLElement;
let cwdLabel: HTMLElement;
let toggle: HTMLButtonElement;
let term: Terminal | undefined;
let fit: FitAddon | undefined;
/** The xterm modules load on first open, keeping them out of the page's initial load. */
let loading: Promise<void> | undefined;
let isOpen = false;
let height = DEFAULT_HEIGHT;

// Predictive local echo (see localEcho.ts): typed printable characters are shown dimmed in an overlay at the cursor
// (never written into xterm's buffer) until the shell's echo confirms them, so a slow connection shows that the input
// is buffered.
const echo = new LocalEcho();
let overlay: HTMLElement;
let latencyLabel: HTMLElement;
let screen: HTMLElement | null = null;

/** The visual viewport: on iOS an on-screen keyboard shrinks it (and the body, keyboard.ts) but not innerHeight. */
const maxHeight = () => Math.max(MIN_HEIGHT, Math.floor((visualViewport?.height ?? innerHeight) * MAX_SHARE));
const clampHeight = (h: number) => Math.min(maxHeight(), Math.max(MIN_HEIGHT, Math.round(h)));

function applyHeight() {
	panel.style.setProperty("--terminal-height", `${clampHeight(height)}px`);
}

/** The panel's colours and font from the page's tokens, read at call time so a scheme change is picked up. */
function theme(): { fontFamily: string; theme: NonNullable<ConstructorParameters<typeof Terminal>[0]>["theme"] } {
	const css = getComputedStyle(document.documentElement);
	const v = (name: string) => css.getPropertyValue(name).trim();
	const clay = v("--clay");
	const hex = /^#([0-9a-f]{6})$/i.exec(clay)?.[1];
	const selection = hex ? `rgba(${parseInt(hex.slice(0, 2), 16)}, ${parseInt(hex.slice(2, 4), 16)}, ${parseInt(hex.slice(4), 16)}, 0.3)` : clay;
	const red = v("--danger");
	const green = v("--ok");
	const yellow = v("--plan");
	const blue = v("--simplifier");
	// ANSI black stays dark and white light in either scheme, whatever the page's text colour is; the terminal's
	// minimumContrastRatio keeps light-on-light (and dark-on-dark) text readable.
	const dark = matchMedia("(prefers-color-scheme: dark)").matches;
	const darkest = dark ? v("--sunken") : v("--text");
	const lightest = dark ? v("--text") : v("--raised");
	return {
		fontFamily: v("--mono"),
		theme: {
			background: v("--sunken"),
			foreground: v("--text"),
			cursor: clay,
			cursorAccent: v("--sunken"),
			selectionBackground: selection,
			black: darkest,
			red,
			green,
			yellow,
			blue,
			magenta: clay,
			cyan: blue,
			white: dark ? v("--text-soft") : "#dedcd1",
			brightBlack: v("--muted"),
			brightRed: red,
			brightGreen: green,
			brightYellow: yellow,
			brightBlue: blue,
			brightMagenta: clay,
			brightCyan: blue,
			brightWhite: lightest,
		},
	};
}

/** Redraws the overlay's characters and puts it at the cursor; hidden when empty, scrolled away or in a full-screen app. */
function renderOverlay(rebuild = true) {
	if (!overlay) return;
	const { pending } = echo.view(isOnline());
	if (rebuild) overlay.replaceChildren(...[...pending].map((ch) => el("span", null, ch)));
	updateIndicator();
	if (!pending || !term) {
		overlay.hidden = true;
		return;
	}
	screen ??= host.querySelector<HTMLElement>(".xterm-screen");
	const b = term.buffer.active;
	const row = b.baseY + b.cursorY - b.viewportY;
	if (!screen || b.type !== "normal" || row < 0 || row >= term.rows || !screen.clientWidth) {
		overlay.hidden = true;
		return;
	}
	const cellW = screen.clientWidth / term.cols;
	const cellH = screen.clientHeight / term.rows;
	const hr = host.getBoundingClientRect();
	const sr = screen.getBoundingClientRect();
	const x = b.cursorX * cellW;
	overlay.hidden = false;
	overlay.style.left = `${sr.left - hr.left + x}px`;
	overlay.style.top = `${sr.top - hr.top + row * cellH}px`;
	overlay.style.maxWidth = `${Math.max(0, screen.clientWidth - x)}px`;
	overlay.style.setProperty("--cell-w", `${cellW}px`);
	overlay.style.setProperty("--cell-h", `${cellH}px`);
}

/** The header label: the smoothed latency while predictions are on, or the offline notice. */
function updateIndicator() {
	if (!latencyLabel) return;
	const offline = isOpen && !isOnline();
	const latency = isOpen && !offline ? echo.view(true).latency : undefined;
	latencyLabel.hidden = !offline && latency === undefined;
	latencyLabel.classList.toggle(s.offline!, offline);
	latencyLabel.textContent = offline ? "Offline · input queued" : `${latency} ms`;
}

/** Handles typed input: predicts it, then sends it (or queues it while the connection is down). */
function typed(data: string) {
	const { send: out } = echo.input(data, {
		online: isOnline(),
		normalBuffer: term?.buffer.active.type === "normal",
		open: isOpen,
		session: sessionId,
		now: performance.now(),
	});
	if (out !== undefined) send({ type: "termInput", data: out });
	renderOverlay();
	setTimeout(() => echo.expire(performance.now()) && renderOverlay(), PREDICTION_TTL + 50);
}

function sendSize() {
	if (term && isOnline()) send({ type: "termResize", cols: term.cols, rows: term.rows });
}

/** Creates the xterm instance (once) inside the panel. */
function ensureTerm(): Promise<void> {
	loading ??= (async () => {
		const [{ Terminal }, { FitAddon }] = await Promise.all([import("@xterm/xterm"), import("@xterm/addon-fit"), import("@xterm/xterm/css/xterm.css")]);
		const t = theme();
		const x = new Terminal({ cursorBlink: true, fontSize: 13, scrollback: 5000, minimumContrastRatio: 4.5, fontFamily: t.fontFamily, theme: t.theme, allowProposedApi: false });
		const f = new FitAddon();
		x.loadAddon(f);
		x.open(host);
		x.attachCustomKeyEventHandler((ev) => {
			// Ctrl+` and Cmd+J toggle the panel (see initTerminal); keep them from reaching the shell (Ctrl+` as a NUL byte).
			if (isToggleKey(ev)) return false;
			// Cmd+K clears the screen and scrollback as in Terminal.app and VS Code, keeping the prompt line; the browser
			// would otherwise take it (Firefox focuses its search bar). Local to this view: the shell isn't told, and the
			// server's scrollback, replayed on reopen or reload, keeps it. Not in a full-screen program (vim, less): that
			// would wipe its screen behind its back. clear() fires onScroll, which repositions the overlay.
			if (isClearKey(ev)) {
				ev.preventDefault();
				if (ev.type === "keydown" && x.buffer.active.type === "normal") {
					x.clearSelection();
					x.clear();
					// Scrolled up before the clear, xterm would otherwise stop following new output.
					x.scrollToBottom();
				}
				return false;
			}
			return true;
		});
		x.onData((data) => {
			// Replies to queries inside replayed scrollback are not input.
			if (replay.replaying) return;
			typed(data);
		});
		x.onRender(() => renderOverlay(false));
		x.onScroll(() => renderOverlay(false));
		x.onCursorMove(() => renderOverlay(false));
		let timer: ReturnType<typeof setTimeout> | undefined;
		x.onResize(() => {
			clearTimeout(timer);
			timer = setTimeout(sendSize, 100);
			renderOverlay(false);
		});
		term = x;
		fit = f;
		new ResizeObserver(() => {
			if (isOpen) f.fit();
		}).observe(host);
		matchMedia("(prefers-color-scheme: dark)").addEventListener("change", () => {
			const n = theme();
			x.options.theme = n.theme;
		});
	})();
	// A failed load (e.g. the server restarting) is retried on the next open.
	loading.catch(() => (loading = undefined));
	return loading;
}

// Input sent right after a termOpen would reach a fresh shell before its prompt, or be pasted before the replayed
// scrollback has told xterm that the shell wants bracketed paste. `attached` settles once the reply has been drawn
// and, for a fresh shell, once it has started up: it turns bracketed paste on or its output goes quiet.
let attached: Promise<void> = Promise.resolve();
let settleAttach: (() => void) | undefined;
let awaitingOutput = false;
let quietTimer: ReturnType<typeof setTimeout> | undefined;
const ATTACH_TIMEOUT = 2000;
const STARTUP_QUIET = 200;

function attachDone() {
	clearTimeout(quietTimer);
	awaitingOutput = false;
	settleAttach?.();
	settleAttach = undefined;
}

/** Starts a new `attached` wait, for a termOpen or termRestart about to be sent; it replaces (settles) any earlier one. */
function waitAttach() {
	attachDone();
	attached = new Promise((resolve) => {
		settleAttach = resolve;
		// Only this attach's wait: a later attach starts its own.
		setTimeout(() => settleAttach === resolve && attachDone(), ATTACH_TIMEOUT);
	});
}

/** Asks the server to attach this client to the shell (starting one if needed), sized to the fitted panel. */
function attach() {
	if (!term || !fit || !isOpen || !isOnline()) return;
	fit.fit();
	waitAttach();
	send({ type: "termOpen", cols: term.cols, rows: term.rows });
}

async function setOpen(open: boolean, focus = true) {
	if (open === isOpen) return;
	isOpen = open;
	panel.hidden = !open;
	toggle.setAttribute("aria-expanded", String(open));
	openPref.set(open ? "open" : "closed");
	if (!open) {
		attachDone();
		echo.clear();
		renderOverlay();
		if (isOnline()) send({ type: "termDetach" });
		// Focus left with the hidden panel; hand it back to the composer.
		if (focus) primaryPane()?.input.focus();
		return;
	}
	applyHeight();
	try {
		await ensureTerm();
	} catch {
		flash("Couldn't load the terminal; try again.");
		if (isOpen) await setOpen(false, false);
		return;
	}
	// Closed again while the modules loaded.
	if (!isOpen) return;
	updateIndicator();
	attach();
	if (focus) term!.focus();
}

/** Pastes a command into the terminal (opening the panel first, and waiting for the shell) and, if `submit`, presses Enter. */
export async function runInTerminal(command: string, submit = true) {
	if (!isOpen) await setOpen(true);
	else await ensureTerm().catch(() => {});
	// A reconnect while waiting attaches again, settling this wait and starting another: wait for that one too.
	for (let wait = attached; ; wait = attached) {
		await wait;
		if (wait === attached) break;
	}
	if (!isOpen || !term) return;
	term.paste(command);
	if (submit) typed("\r");
	term.focus();
}

/** Drag the top edge to resize; arrow keys on the focused handle too. */
function initResize(handle: HTMLElement) {
	handle.addEventListener("pointerdown", (ev) => {
		if (ev.button !== 0) return;
		ev.preventDefault();
		handle.setPointerCapture(ev.pointerId);
		const startY = ev.clientY;
		const startH = panel.getBoundingClientRect().height;
		handle.classList.add(s.dragging!);
		const move = (e: PointerEvent) => {
			height = clampHeight(startH + startY - e.clientY);
			applyHeight();
		};
		const end = () => {
			handle.classList.remove(s.dragging!);
			handle.removeEventListener("pointermove", move);
			handle.removeEventListener("pointerup", end);
			handle.removeEventListener("pointercancel", end);
			localStorage.setItem(HEIGHT_KEY, String(height));
		};
		handle.addEventListener("pointermove", move);
		handle.addEventListener("pointerup", end);
		handle.addEventListener("pointercancel", end);
	});
	handle.addEventListener("keydown", (ev) => {
		if (ev.key !== "ArrowUp" && ev.key !== "ArrowDown") return;
		ev.preventDefault();
		height = clampHeight(panel.getBoundingClientRect().height + (ev.key === "ArrowUp" ? 24 : -24));
		applyHeight();
		localStorage.setItem(HEIGHT_KEY, String(height));
	});
	// A smaller window can leave the stored height too tall.
	addEventListener("resize", () => {
		if (isOpen) applyHeight();
	});
}

/** Builds the panel and the header button, once; restores the last open/closed state. */
/** `onShow`: the user opened or toggled the terminal; leaves a page covering it, returning whether there was one. */
export function initTerminal(opts: { onShow: () => boolean }) {
	if (panel) return;
	ensureShell();
	// Over a page that hides the terminal, the toggle shows it (open) rather than closing it unseen.
	const toggleOpen = () => {
		if (!opts.onShow()) void setOpen(!isOpen);
		else if (isOpen) term?.focus();
		else void setOpen(true);
	};
	const stored = Number(localStorage.getItem(HEIGHT_KEY));
	if (Number.isFinite(stored) && stored > 0) height = stored;

	panel = el("section", s.panel);
	panel.id = "terminal";
	panel.setAttribute("aria-label", "Terminal");
	panel.hidden = true;

	const handle = el("div", s.handle);
	handle.setAttribute("role", "separator");
	handle.setAttribute("aria-orientation", "horizontal");
	handle.setAttribute("aria-label", "Resize terminal");
	handle.tabIndex = 0;
	initResize(handle);

	const head = el("div", s.head);
	cwdLabel = el("span", s.cwd);
	const restart = el("button", `${ui.ghost} ${s.action}`);
	restart.type = "button";
	restart.title = "Restart the shell";
	restart.setAttribute("aria-label", "Restart the shell");
	restart.append(icon("loop"));
	restart.addEventListener("click", () => {
		if (!term || !isOnline()) return;
		waitAttach();
		send({ type: "termRestart", cols: term.cols, rows: term.rows });
		term.focus();
	});
	const close = el("button", `${ui.ghost} ${s.action}`);
	close.type = "button";
	close.title = "Hide the terminal (the shell keeps running)";
	close.setAttribute("aria-label", "Hide the terminal");
	close.append(icon("cross"));
	close.addEventListener("click", () => void setOpen(false));
	latencyLabel = el("span", s.latency);
	latencyLabel.hidden = true;
	latencyLabel.title = "Round-trip latency; typed input is shown dimmed until the shell echoes it";
	head.append(el("span", s.label, "Terminal"), cwdLabel, latencyLabel, restart, close);

	host = el("div", s.host);
	overlay = el("div", s.predicted);
	overlay.hidden = true;
	overlay.setAttribute("aria-hidden", "true");
	host.append(overlay);
	panel.append(handle, head, host);
	document.body.append(panel);

	toggle = el("button", `${ui.ghost} ${s.toggle}`);
	toggle.type = "button";
	toggle.title = "Terminal (Ctrl+` or Cmd+J)";
	toggle.setAttribute("aria-keyshortcuts", "Control+` Meta+J");
	toggle.setAttribute("aria-controls", "terminal");
	toggle.setAttribute("aria-expanded", "false");
	toggle.append(icon({ d: "M2.5 3.5h11v9h-11zM5 6.5l2 1.5-2 1.5M8.5 10h2.5" }), el("span", null, "Terminal"));
	toggle.addEventListener("click", toggleOpen);
	$("top").append(toggle);

	// Capture phase, so it works from inside the terminal too (xterm would otherwise take the key).
	document.addEventListener(
		"keydown",
		(ev) => {
			if (!isToggleKey(ev) || document.querySelector("dialog[open]")) return;
			ev.preventDefault();
			ev.stopPropagation();
			// A held key repeats: one toggle per press (the repeats are still swallowed, so the browser doesn't act on them).
			if (!ev.repeat) toggleOpen();
		},
		true,
	);

	if (openPref.get() === "open") void setOpen(true, false);
}

/** Shows the session's working directory in the panel header. */
export function syncTerminalCwd(cwd: string) {
	cwdLabel.textContent = cwd;
	cwdLabel.title = cwd;
}

/** The socket (re)connected: attach again, which replays the scrollback, then send what was typed while offline. */
export function terminalConnected() {
	attach();
	// Offline input goes to the session it was typed in, or nowhere.
	const queued = echo.reconnect(sessionId, isOpen);
	if (queued) send({ type: "termInput", data: queued });
	renderOverlay();
}

/** The socket dropped: typed input is queued from now on, and predictions show regardless of latency. */
export function terminalDisconnected() {
	// No reply is coming; a Run waiting for one goes ahead, its input queued.
	attachDone();
	renderOverlay();
}

/** Routes a termData / termExit message to the terminal. */
export function handleTerminalMessage(m: TerminalMessage) {
	if (m.type === "termExit") {
		attachDone();
		// The shell ended: close the panel like VS Code does; the next open starts a fresh shell.
		if (isOpen) void setOpen(false, panel.contains(document.activeElement));
		return;
	}
	if (!term) return;
	if (m.reset) {
		term.reset();
		replay.reset();
		echo.reset();
		renderOverlay();
		// An empty reset is a fresh shell (or a restart): wait for it to start up.
		if (m.data) replay.replay(term, m.data, attachDone);
		else term.write("", () => (awaitingOutput = !!settleAttach));
		return;
	}
	// xterm parses writes asynchronously: confirm and reposition the overlay once the cursor has moved.
	const commit = echo.receive(m.data, performance.now());
	term.write(m.data, () => {
		renderOverlay(commit());
		if (!awaitingOutput) return;
		clearTimeout(quietTimer);
		if (term?.modes.bracketedPasteMode) attachDone();
		else quietTimer = setTimeout(attachDone, STARTUP_QUIET);
	});
}
