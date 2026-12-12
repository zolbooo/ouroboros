// Web UI entry: wires the connection to the store and the views.

// Global tokens and reset first, so component modules (imported below) come after them in the cascade.
import "./global.css";
import { trackKeyboard } from "./keyboard.ts";
import { guardPageDrops } from "./attachments.ts";
import { connect, flash, isOnline, send, switchSession, token } from "./connection.ts";
import { detachBtw, renderBtw } from "./btw.ts";
import { isUnknownTypeRejection, showOutdated } from "./outdated.ts";
import { renderRemote } from "./remote.ts";
import { $, ensureShell } from "./dom.ts";
import { bindDrafts, restoreDrafts, seedDraft, syncDrafts } from "./drafts.ts";
import { bindLeaveSettings, type CustomMessage, dispatchCustom, notifyConnection, notifyState, observeMessage, placeComposerButtons } from "./extend.ts";
import { initNotify, notifyActive, notifySessions } from "./notify.ts";
import { renderFeedback, syncDiscuss } from "./feedback.ts";
import { createPanes, focusPrimaryPane, panes, primaryPane, renderPanes, syncPanes } from "./panes.ts";
import { enableSettings, initSettings, leaveSettings, openSettings, renderSettings, handleSettingsRejected, showNtfyTested } from "./settings.ts";
import { closeDrawer, initSidebar, renderSessions, setUpdateBadge, setVersion } from "./sidebar.ts";
import { dropPendingDraft, dropRejectedDraft, takeCreatedDraft } from "./newSessionDraft.ts";
import { APP_NAME, primaryRole, type ServerMessage, store } from "./store.ts";
import { createTaskTitle } from "./taskTitle.ts";
import { renderUpdate } from "./update.ts";
import { badgeLabel } from "./updateText.ts";
import { clearPane, renderEvent, setReplaying } from "./transcript.ts";

/** `animateTitle` is false for the state that follows a session's history, so its title appears without typing. */
function renderState(animateTitle = true) {
	const state = store.state;
	const online = isOnline() && !!state;
	document.body.classList.toggle("offline", !online);
	renderPanes();
	if (!state) return;
	showTitle(state.title ?? taskTitle.current, animateTitle);
	$("cwd").textContent = state.cwd;
	$("cwd").title = `Working directory${state.yolo ? " (permission prompts are off)" : ""}`;
}

ensureShell();

const heading = document.querySelector("h1")!;
let typing: ReturnType<typeof setTimeout> | undefined;
/** The task title on show; undefined while the page shows the base title. */
let currentTitle: string | undefined;
/** What the page is titled until the session has a generated title: the primary's first message. */
const taskTitle = createTaskTitle();

/**
 * Sets the tab title right away and types the heading over to `title` (erase the differing tail, then type).
 * Undefined restores the base title. Only `animate` (a title set live, by the user or an agent) types it; switching sessions or
 * replaying history swaps it at once.
 */
function showTitle(title?: string, animate = false) {
	if (title === currentTitle) return;
	currentTitle = title;
	const text = title ?? APP_NAME;
	document.title = title ? `${title} \u00b7 ${APP_NAME}` : APP_NAME;
	heading.title = text;
	clearTimeout(typing);
	if (!animate || document.hidden || matchMedia("(prefers-reduced-motion: reduce)").matches) {
		heading.textContent = text;
		return;
	}
	const step = () => {
		const cur = heading.textContent ?? "";
		if (cur === text) return;
		const erase = !text.startsWith(cur);
		heading.textContent = erase ? cur.slice(0, -1) : text.slice(0, cur.length + 1);
		typing = setTimeout(step, erase ? 22 : 50);
	};
	step();
}
// Timers crawl in a hidden tab: finish typing the heading when it is left, so coming back doesn't type a stale title.
document.addEventListener("visibilitychange", () => {
	if (!document.hidden) return;
	clearTimeout(typing);
	heading.textContent = currentTitle ?? APP_NAME;
});
/** Titles the page after the task (the first message sent to the primary role) while there is no generated title. */
function setTaskTitle(text: string, mid: string | undefined, animate: boolean) {
	taskTitle.add(text, mid);
	showTitle(store.state?.title ?? taskTitle.current, animate);
}

/** A session's history, held until the state that follows it says which panes there are. */
let pendingReplay: ServerMessage[] | undefined;
/** The server version and process id first seen by this page load. */
let seenVersion: string | undefined;
let seenBoot: string | undefined;
/** Reloads when the server process is a different one than this page first saw (a restart keeps the version). */
function checkBoot(boot: string | undefined) {
	if (seenBoot && boot && seenBoot !== boot) location.reload();
	seenBoot ??= boot;
}
/** Whether the primary composer got focus after its pane was first made, or after this page started a session. */
let focused = false;

function replay(events: ServerMessage[]) {
	taskTitle.clear();
	showTitle(undefined);
	restoreDrafts();
	for (const p of Object.values(panes)) clearPane(p);
	setReplaying(true);
	try {
		for (const e of events) handle(e, true);
	} finally {
		setReplaying(false);
	}
}

/** `replaying` marks events from a session's history, so the title appears without typing. */
/** True when an extension's onServerMessage handler took over the message (a type the page does not know). */
function handle(m: ServerMessage, replaying = false): boolean {
	if (m.type === "user" && m.role === primaryRole() && m.source === "chat" && !m.hidden) setTaskTitle(m.text, m.mid, !replaying);
	switch (m.type) {
		case "state": {
			store.state = m.state;
			if (syncPanes().length) bindDrafts();
			const events = pendingReplay;
			pendingReplay = undefined;
			if (events) replay(events);
			renderState(!events);
			if (!focused) focused = focusPrimaryPane();
			placeComposerButtons(primaryPane()?.send, primaryPane()?.input);
			notifyState(m.state);
			break;
		}
		case "replay":
			// The server sends the state right after the history; replay once the panes for it exist.
			pendingReplay = m.events;
			break;
		case "models":
			store.models = m.models;
			renderState();
			break;
		case "settings": {
			store.settings = m.settings;
			renderSettings(m);
			renderPanes();
			break;
		}
		case "ntfyTested":
			showNtfyTested(m);
			break;
		case "version":
			// After an upgrade or a restart the server restarts and the socket reconnects to the new process: reload
			// so the page runs its UI (this page's old code could misread a newer protocol). A restart from source keeps
			// the version, so the process's boot id tells it apart.
			if (seenVersion && seenVersion !== m.version) location.reload();
			seenVersion ??= m.version;
			checkBoot(m.boot);
			setVersion(m.version);
			break;
		case "restartable":
			store.restartable = m.available !== false;
			store.restartVersion = m.version;
			checkBoot(m.boot);
			break;
		case "update":
			renderUpdate(m);
			enableSettings();
			setUpdateBadge(badgeLabel(m.status));
			break;
		case "feedback":
			renderFeedback(m);
			break;
		case "rejected":
			dropRejectedDraft(m.id);
			if (handleSettingsRejected(m.id, m.message)) {
				// Shown on the settings page.
			} else if (isUnknownTypeRejection(m.message)) showOutdated(store.restartable);
			else flash(m.message);
			renderState();
			break;
		case "outdated":
			showOutdated(store.restartable);
			break;
		case "btw":
			if (panes[m.role]) renderBtw(m, panes[m.role]);
			break;
		case "sessions":
			syncDrafts(m.sessions.map((x) => x.id));
			notifySessions(m.sessions);
			store.busySessions = m.sessions.filter((x) => x.busy).length;
			renderSessions(m.sessions, m.root, m.folders);
			syncDiscuss();
			break;
		case "dirs":
			// The reply to a listDirs request; its promise (extend.ts request) consumes it.
			break;
		case "remote":
			renderRemote(m.url);
			break;
		case "remoteEnabled":
		case "remoteDisabled":
		case "restarted":
			// The reply to /rc, /rc off or /restart; its promise (extend.ts request) consumes it.
			break;
		case "sessionCreated":
			// The reply to this page's new session (Ctrl+N, a folder's +, /new, /fork): type into it once its state arrives.
			focused = false;
			{
				const draft = takeCreatedDraft();
				if (draft !== undefined) seedDraft(m.id, draft);
			}
			closeDrawer();
			switchSession(m.id);
			// A fork whose agents couldn't all continue the conversation.
			if (m.note) flash(m.note);
			break;
		case "rewound":
			// Other panes were rewound too, or the message was hidden: replay the remaining history once the state that
			// follows arrives.
			if (m.events) pendingReplay = m.events;
			else {
				// When the edit took back the message that titled the page, the state that follows shows the generated
				// title, or the page's base title until the new message arrives.
				if (m.role === primaryRole()) taskTitle.rewind(m.mid);
				renderEvent(m);
			}
			break;
		default:
			if (dispatchCustom(m as CustomMessage)) return true;
			if (m.type === "cleared" && m.role === primaryRole()) {
				taskTitle.clear();
				showTitle(undefined);
			}
			renderEvent(m);
	}
	return false;
}

createPanes();
guardPageDrops();
trackKeyboard();
// iOS Safari ignores `user-scalable=no` (index.html), so cancel its pinch gestures to keep the page from zooming.
// Only on touch screens: desktop Safari fires the same events for trackpad pinch, which should still zoom.
if (navigator.maxTouchPoints > 0) {
	for (const type of ["gesturestart", "gesturechange"]) document.addEventListener(type, (e) => e.preventDefault(), { passive: false });
}
initSidebar({ onOpenUpdate: openSettings, onPickSession: leaveSettings });
initSettings({ onOpen: closeDrawer, onReturn: focusPrimaryPane });
bindLeaveSettings(leaveSettings);
renderState();
initNotify();

if (token) {
	connect({
		switched: () => {
			// sessionCreated took its draft before switching to the new session; a switch elsewhere abandons it.
			dropPendingDraft();
			leaveSettings();
			detachBtw();
		},
		message: (m) => {
			// Extensions observe after the page has handled the message.
			if (!handle(m)) observeMessage(m as CustomMessage);
		},
		open: () => {
			// The server may have restarted without onRestart; a restartable one says so again right away.
			store.restartable = false;
			store.restartVersion = undefined;
			// A live server sends the remote message right after; without it the badge from before is stale.
			renderRemote(undefined);
			send({ type: "listModels" });
			notifyConnection(true);
			notifyActive(true);
		},
		close: () => {
			dropPendingDraft();
			renderState();
			notifyConnection(false);
		},
	});
} else {
	document.body.classList.add("offline");
	$("conn").textContent = "Open the URL printed in the terminal; it includes the access token.";
}
