// Left sidebar: the sessions this server runs, under one heading per folder (the launch directory, the root, always
// shows); each heading's "+" starts a session there, and dragging a heading (or Alt+Up/Down on its "+") reorders the folders. Click one to switch to it; "Open folder…" starts one elsewhere.
// Under the session on show it lists the latest turn's subagents of each agent (see transcript.ts).
// On wide screens it can be collapsed (remembered per browser); on narrow ones it is a drawer.

import type { Role, SessionSummary } from "@get-ouroboros/ouroboros-protocol";
import { send, sessionId, switchSession } from "./connection.ts";
import { confirmDialog } from "./confirm.ts";
import { version } from "../package.json";
import { $, el, icon, ui } from "./dom.ts";
import s from "./sidebar.module.css";
import { paneRoles, pref, primaryRole, roleLabel } from "./store.ts";
import { groupSessions, openFolderDialog, relativeTo } from "./workspaces.ts";
import { dirChoices, openTarget } from "./openDir.ts";
import { armDraft, dropPendingDraft } from "./newSessionDraft.ts";
import { sessionKeys } from "./sessionKeys.ts";
import { bindSessionGroupLabel } from "./extend.ts";

/** The session hotkeys here: Ctrl+1..9 and Ctrl+N on the Mac, Alt+1..9 and Alt+N on Windows, Ctrl+Alt+1..9 and Ctrl+Alt+N on Linux. */
const KEYS = sessionKeys(navigator.platform);

let list: HTMLUListElement;
let nav: HTMLElement;
/** The ids of the sessions in display order (across groups), as last rendered: the hotkeys pick from it. */
let displayedIds: string[] = [];
let versionLabel: HTMLElement;
/** "Update available" button under the version; opens Settings, where the update can be installed. */
const updatePill = el("button", s.updatePill, "Update available");
updatePill.type = "button";
updatePill.hidden = true;
let toggle: HTMLButtonElement;
let folderButton: HTMLButtonElement;
/** The launch directory, once a sessions message has brought it. */
let root: string | undefined;
/** Folders that have had a session, so closing a folder's last session keeps its heading: the server's list (which a
 *  resumed workspace restores) when it sends one, else the ones seen here since the root was set. */
const seenFolders = new Set<string>();
/** The lone group's heading (shown when the server has no workspace root), as rendered, and the text it shows. */
let loneHeading: HTMLHeadingElement | undefined;
let loneLabel = bindSessionGroupLabel((label) => {
	loneLabel = label;
	if (loneHeading) setHeading(loneHeading, label);
});
/** Shows `text` in a group heading; a blank one is hidden from screen readers (the "+" keeps its place at the row's end). */
function setHeading(h: HTMLHeadingElement, text: string) {
	h.textContent = text;
	if (text.trim()) h.removeAttribute("aria-hidden");
	else h.setAttribute("aria-hidden", "true");
}
/** Whether the server has a workspace root, so folder workspaces ("/open", "Open folder…") are available. */
export const hasWorkspace = () => root !== undefined;
/** The open folder (the launch directory, or one that has had a session) whose last path segment is `name`. */
export const openFolder = (name: string) => [root, ...seenFolders].find((d) => d?.split("/").filter(Boolean).at(-1) === name);
const collapsedPref = pref("sidebar", "open", ["open", "collapsed"]);
const narrow = matchMedia("(max-width: 640px)");
/** Called when the user picks a session (even the current one); true when that closed a page covering the panes. */
let onPickSession: () => boolean = () => false;
/** The open session menu (at most one), with its trigger. */
let openMenu: { trigger: HTMLButtonElement; menu: HTMLElement } | null = null;

function closeMenu(refocus = false) {
	if (!openMenu) return;
	openMenu.menu.hidden = true;
	openMenu.trigger.setAttribute("aria-expanded", "false");
	if (refocus) openMenu.trigger.focus();
	openMenu = null;
}

/**
 * The row's "⋯" button and its dropdown: Copy session ID, and Close session (see `closeSession`).
 */
function sessionMenu(session: SessionSummary, name: string): HTMLElement {
	const wrap = el("div", s.menuWrap);
	const trigger = wrap.appendChild(el("button", `${ui.ghost} ${s.rowAction}`));
	trigger.type = "button";
	trigger.title = "More";
	trigger.setAttribute("aria-label", `More actions for ${name}`);
	trigger.setAttribute("aria-haspopup", "menu");
	trigger.setAttribute("aria-expanded", "false");
	trigger.append(icon("more"));
	const menu = wrap.appendChild(el("div", s.menu));
	menu.setAttribute("role", "menu");
	menu.hidden = true;
	const copy = menu.appendChild(el("button", s.menuItem));
	copy.type = "button";
	copy.setAttribute("role", "menuitem");
	copy.append(icon("copy"), el("span", null, "Copy session ID"));
	copy.addEventListener("click", () => {
		void navigator.clipboard.writeText(session.id).then(
			() => {
				copy.replaceChildren(icon("check"), el("span", null, "Copied"));
				setTimeout(() => closeMenu(true), 600);
			},
			() => closeMenu(true),
		);
	});
	trigger.addEventListener("click", () => {
		const wasOpen = openMenu?.menu === menu;
		closeMenu();
		if (wasOpen) return;
		menu.hidden = false;
		trigger.setAttribute("aria-expanded", "true");
		openMenu = { trigger, menu };
		copy.focus();
	});
	const close = menu.appendChild(el("button", s.menuItem));
	close.type = "button";
	close.setAttribute("role", "menuitem");
	close.append(icon("cross"), el("span", null, "Close session"));
	close.addEventListener("click", () => {
		closeMenu();
		void closeSession(session);
	});
	menu.addEventListener("keydown", (e) => {
		if (e.key !== "Escape") return;
		e.stopPropagation();
		closeMenu(true);
	});
	return wrap;
}

/** The current session's subagents, kept across re-renders of the session list. */
const agents = el("div", s.agents);
const roleSlots: Partial<Record<Role, HTMLElement>> = {};
/** aria-expanded on the current session's button, only while it has subagents to show. */
function syncCurrentPick() {
	const pick = list?.querySelector<HTMLElement>(`.${s.pick}[aria-current]`);
	if (!pick) return;
	const has = Object.values(roleSlots).some((x) => !x!.hidden);
	if (has) pick.setAttribute("aria-expanded", String(!agents.hidden));
	else pick.removeAttribute("aria-expanded");
}

/** A role's slot under the current session, made on first use and kept in the panes' order. */
function slotFor(role: Role): HTMLElement {
	let slot = roleSlots[role];
	if (!slot) {
		slot = el("section", s.roleAgents);
		slot.dataset.role = role;
		slot.hidden = true;
		roleSlots[role] = slot;
	}
	slot.toggleAttribute("data-primary", role === primaryRole());
	if (slot.parentNode !== agents) {
		agents.append(slot);
		for (const r of paneRoles()) if (roleSlots[r]) agents.append(roleSlots[r]);
	}
	return slot;
}

/** Whether the sidebar is showing: on narrow screens the drawer is open, otherwise it is not collapsed. */
const isShown = () => (narrow.matches ? nav.classList.contains(s.open!) : !nav.classList.contains(s.collapsed!));

function syncToggle() {
	toggle.setAttribute("aria-expanded", String(isShown()));
	toggle.title = isShown() ? "Hide sessions" : "Show sessions";
}

function setShown(show: boolean) {
	if (narrow.matches) nav.classList.toggle(s.open!, show);
	else {
		nav.classList.toggle(s.collapsed!, !show);
		collapsedPref.set(show ? "open" : "collapsed");
	}
	nav.inert = !isShown();
	syncToggle();
}

/**
 * Modifier+1..9 (see `KEYS`) switches to the Nth listed session; holding the modifier alone for a moment shows the
 * numbers. Modifier+N starts a session in the folder of the one on show (as /new does).
 */
function initSessionHotkeys() {
	let timer: ReturnType<typeof setTimeout> | undefined;
	const hide = () => {
		clearTimeout(timer);
		timer = undefined;
		nav.classList.remove(s.keys!);
	};
	document.addEventListener(
		"keydown",
		(ev) => {
			if (ev.isComposing || document.querySelector("dialog[open]")) return;
			const pick = KEYS.keyDown(ev, displayedIds, sessionId ?? onShow?.session.id);
			if (pick === "hide") return hide();
			if (pick === "new") {
				hide();
				// In an xterm terminal (the opt-in terminal package) the keys are the shell's (Ctrl+N is the next history line there).
				if (document.activeElement?.closest(".xterm")) return;
				ev.preventDefault();
				ev.stopPropagation();
				// A held key repeats: one session per press.
				if (!ev.repeat) newSessionHere();
				return;
			}
			if (pick === "keep") return;
			if (pick === "reveal") {
				if (timer === undefined && !nav.classList.contains(s.keys!)) {
					timer = setTimeout(() => {
						timer = undefined;
						nav.classList.add(s.keys!);
					}, 200);
				}
				return;
			}
			ev.preventDefault();
			ev.stopPropagation();
			// Even the session on show: the hotkey brings it back from a page covering the panes.
			onPickSession();
			if (pick.switch) {
				// As a click on the session does: show the new session's subagents, even if the last one's were folded.
				agents.hidden = false;
				switchSession(pick.id);
			}
			// The badges stay while the modifier is held.
		},
		true,
	);
	document.addEventListener("keyup", (ev) => {
		const up = KEYS.keyUp(ev.key, nav.classList.contains(s.keys!));
		if (!up) return;
		if (up.preventDefault) ev.preventDefault();
		hide();
	});
	window.addEventListener("blur", hide);
	// A Ctrl+click (the context menu on the Mac) can swallow the Control keyup.
	document.addEventListener("pointerdown", hide, true);
	document.addEventListener("contextmenu", hide, true);
	document.addEventListener("visibilitychange", () => {
		if (document.hidden) hide();
	});
}

/** `onPickSession`: the user chose a session (even the current one), so a page covering the panes should close;
 *  returns whether one did. */
export function initSidebar(opts: { onOpenUpdate: () => void; onPickSession: () => boolean }) {
	onPickSession = opts.onPickSession;
	updatePill.addEventListener("click", opts.onOpenUpdate);
	nav = $("sessions");
	nav.className = s.sidebar;
	initSessionHotkeys();
	if (collapsedPref.get() === "collapsed") nav.classList.add(s.collapsed!);
	folderButton = el("button", s.new, "Open folder…");
	folderButton.type = "button";
	folderButton.title = "Start a session in a folder inside the launch directory";
	folderButton.hidden = true;
	folderButton.addEventListener("click", () => {
		if (root !== undefined) openFolderDialog(root);
	});
	list = el("ul", s.list);
	initFolderDrops();
	nav.append(folderButton, list, (versionLabel = el("p", s.version, `Ouroboros v${version}`)), updatePill);
	document.addEventListener("pointerdown", (e) => {
		if (openMenu && !openMenu.menu.parentElement!.contains(e.target as Node)) closeMenu();
	});

	// Always in the header: collapses/expands the sidebar on wide screens, opens/closes the drawer on narrow ones.
	toggle = el("button", `${ui.ghost} ${s.toggle}`);
	toggle.type = "button";
	toggle.setAttribute("aria-controls", "sessions");
	toggle.append(icon("sidebar"), el("span", null, "Sessions"));
	toggle.addEventListener("click", () => setShown(!isShown()));
	$("top").prepend(toggle);
	// A subagent shows in its pane: leave a page covering the panes first (capture, before the row's own handler), so
	// the panes are laid out when it restores the subagent's scroll position.
	nav.addEventListener(
		"click",
		(e) => {
			if ((e.target as HTMLElement).closest(`.${s.agents} button`)) onPickSession();
		},
		true,
	);
	nav.addEventListener("click", (e) => {
		// Picking another session or a subagent closes the drawer (re-clicking the current one only folds its list).
		const t = e.target as HTMLElement;
		if (narrow.matches && t.closest(`.${s.pick}:not([aria-current]), .${s.agents} button`)) setShown(false);
	});
	narrow.addEventListener("change", () => {
		nav.classList.remove(s.open!);
		nav.inert = !isShown();
		syncToggle();
	});
	nav.inert = !isShown();
	syncToggle();
	// Only animate changes made after the first paint.
	requestAnimationFrame(() => nav.classList.add(s.ready!));
}

/**
 * Put a role's subagent list (or nothing) under the current session's entry. Role headings show only when
 * both agents have subagents.
 */
export function setRoleAgents(role: Role, content: HTMLElement | null) {
	const slot = slotFor(role);
	slot.replaceChildren();
	if (content) slot.append(el("h3", s.roleLabel, roleLabel(role)), content);
	slot.hidden = !content;
	const shown = Object.values(roleSlots).filter((x) => !x!.hidden);
	agents.dataset.both = String(shown.length > 1);
	syncCurrentPick();
}

/** A session's status dot: idle, working (the secondary agent's colour when only it works), or waiting for peers. */
function sessionDot(x: SessionSummary): HTMLElement {
	const dot = el("span", `${s.dot}${x.busy ? ` ${s.busy}` : ""}${x.busy && x.peerWait ? ` ${s.peerWait}` : ""}`);
	dot.setAttribute("aria-hidden", "true");
	if (x.busy && x.busyPrimary === false) dot.dataset.secondary = "";
	return dot;
}

/** What a busy session's dot means, for screen readers. */
const busyNote = (x: SessionSummary) => el("span", s.srOnly, x.peerWait ? " (waiting for other sessions)" : " (working)");

/** One session's entry. */
function sessionItem(x: SessionSummary, current: string | undefined, index: number): HTMLLIElement {
	const li = el("li", s.item);
	const row = li.appendChild(el("div", s.row));
	const name = x.title ?? x.lastTask?.trim().split("\n", 1)[0] ?? "New session";
	const pick = el("button", s.pick);
	pick.type = "button";
	pick.title = name;
	if (x.id === current) pick.setAttribute("aria-current", "true");
	pick.append(sessionDot(x), el("span", s.name, name));
	if (x.tasks) {
		const n = el("span", s.tasks, String(x.tasks));
		n.title = `${x.tasks} background task${x.tasks === 1 ? "" : "s"} running`;
		n.setAttribute("aria-label", n.title);
		pick.append(n);
	}
	if (x.busy) pick.append(busyNote(x));
	if (index < 9) {
		const key = el("kbd", s.key, String(index + 1));
		key.setAttribute("aria-hidden", "true");
		pick.append(key);
		pick.setAttribute("aria-keyshortcuts", KEYS.shortcut(index));
	}
	// Re-clicking the current session folds or unfolds its subagent list.
	pick.addEventListener("click", () => {
		// Leaving the settings page for the current session shows it as it was, rather than folding its subagents.
		const left = onPickSession();
		agents.hidden = x.id === current ? (left ? agents.hidden : !agents.hidden) : false;
		syncCurrentPick();
		// Back to the current session from a page: the drawer would cover it.
		if (left) closeDrawer();
		if (x.id !== current) switchSession(x.id);
	});
	row.append(pick, sessionMenu(x, name));
	if (x.id === current) li.append(agents);
	return li;
}

/** The placeholder entry for the lone blank session on show (see isBlankOnly): no menu, no hotkey. Clicking it leaves
 *  a page covering the panes, as clicking the current session does. */
function blankItem(x: SessionSummary): HTMLLIElement {
	const li = el("li", s.item);
	const row = li.appendChild(el("div", s.row));
	const pick = row.appendChild(el("button", s.pick));
	pick.type = "button";
	pick.setAttribute("aria-current", "true");
	pick.append(sessionDot(x), el("span", s.name, "New session"));
	if (x.busy) pick.append(busyNote(x));
	pick.addEventListener("click", () => {
		if (onPickSession()) closeDrawer();
	});
	return li;
}

/** The session on show and the neighbour closing it moves to (none when it is the only session: the server then opens a
 *  fresh one in its directory), as of the last render. */
let onShow: { session: SessionSummary; fallback?: string } | undefined;

/** Close a session, confirming first if it is working; closing the one on show moves to its neighbour. */
async function closeSession(session: SessionSummary) {
	// Fixed when the close starts, not after the confirm dialog.
	const fallback = session.id === onShow?.session.id ? onShow.fallback : undefined;
	if (session.busy && !(await confirmDialog({ title: "Stop and close this session?", body: "This session is still working. Closing it stops the current turn.", confirmLabel: "Stop and close" }))) return;
	send({ type: "closeSession", id: session.id });
	if (fallback) switchSession(fallback);
}

/** Close the drawer on narrow screens (a new session is on its way); the wide-screen sidebar stays as it is. */
export function closeDrawer() {
	if (narrow.matches && isShown()) setShown(false);
}

/** Close the session on show (the composer's /exit). */
export async function closeCurrentSession(): Promise<void> {
	if (onShow) await closeSession(onShow.session);
}

/** Start a session in the folder of the one on show (the composer's /new), with an optional first message. */
export function newSessionHere(prompt?: string, loop?: boolean): boolean;
export function newSessionHere(start: { draft: string }): boolean;
export function newSessionHere(start?: string | { draft: string }, loop?: boolean): boolean {
	return typeof start === "object" ? newSession(onShow?.session.cwd, start) : newSession(onShow?.session.cwd, start, loop);
}

/** The composer's "/open" completions for `raw`; none when the server has no workspace. */
export const openChoices = (raw: string, refresh: () => void) => (root === undefined ? [] : dirChoices(root, onShow?.session.cwd, raw, refresh));

/** The composer's "/open [folder]": a new session in the folder, or the folder dialog without one. Returns an error to flash. */
export function openTyped(typed?: string): string | undefined {
	if (root === undefined) return "The server has no workspace folder.";
	if (!typed) return void openFolderDialog(root);
	const dir = openTarget(root, onShow?.session.cwd, typed);
	if (dir === undefined) return "That folder is outside the workspace.";
	newSession(dir);
}

/** Start a session in `cwd` (the default directory when omitted or the server has no workspace root), with an optional
 *  first message to send, or `{ draft }`: text left unsent in its composer (see takeCreatedDraft). */
export function newSession(cwd?: string, prompt?: string, loop?: boolean): boolean;
export function newSession(cwd: string | undefined, start: { draft: string }): boolean;
export function newSession(cwd?: string, start?: string | { draft: string }, loop?: boolean): boolean {
	const dir = (root !== undefined && cwd) || undefined;
	const draft = typeof start === "object" ? start.draft : undefined;
	const prompt = typeof start === "string" ? start : undefined;
	const rid = armDraft(draft);
	const sent = send({ type: "newSession", cwd: dir, ...(rid && { id: rid }), ...(prompt && { prompt, loop }) });
	if (!sent) dropPendingDraft();
	return sent;
}

/** A lone untitled session with nothing in it yet (a fresh launch, or what closing the last session leaves): not listed
 *  as a session, only as a "New session" placeholder under its folder (blankItem). */
const isBlankOnly = (xs: SessionSummary[]) => xs.length === 1 && !!xs[0]!.empty && !xs[0]!.title;

/** Drag data type of a dragged folder group (not "Files", so attachment drops and guardPageDrops ignore it). */
const FOLDER_DRAG = "application/x-ouroboros-folder";
/** The arguments of the last render, to render again after a local reorder. */
let last: Parameters<typeof renderSessions> | undefined;
/** The cwd of the group being dragged; renders wait until the drag ends (replacing the list would detach its source). */
let dragging: string | undefined;
let renderHeld = false;
/** The folders (cwds) in display order, as last rendered. */
let groupCwds: string[] = [];

/** The folder order with `cwd`'s group inserted before the group at `at` (groupCwds.length: at the end), or undefined
 *  when that leaves the order as it is. */
function reordered(cwd: string, at: number): string[] | undefined {
	const from = groupCwds.indexOf(cwd);
	if (from < 0 || at < 0 || at > groupCwds.length || at === from || at === from + 1) return undefined;
	const order = groupCwds.filter((c) => c !== cwd);
	order.splice(at > from ? at - 1 : at, 0, cwd);
	return order;
}

/** Shows folder `order` at once and tells the server. */
function applyOrder(order: string[]) {
	seenFolders.clear();
	for (const c of order) seenFolders.add(c);
	send({ type: "reorderFolders", folders: order });
	if (last) renderSessions(last[0], last[1]);
}

/** Where a folder dropped at `y` goes: before the group whose middle is below it (the gaps between groups count too). */
function dropIndex(y: number): number {
	const groups = [...list.children] as HTMLElement[];
	const i = groups.findIndex((g) => {
		const r = g.getBoundingClientRect();
		return y < r.top + r.height / 2;
	});
	return i < 0 ? groups.length : i;
}

const clearDrop = () => {
	for (const x of list.querySelectorAll(`.${s.dropBefore}, .${s.dropAfter}`)) x.classList.remove(s.dropBefore!, s.dropAfter!);
};

/** Ends a drag: clears its marks and shows any render held back during it. */
function endDrag() {
	dragging = undefined;
	clearDrop();
	list.querySelector(`.${s.dragging}`)?.classList.remove(s.dragging!);
	if (renderHeld && last) {
		renderHeld = false;
		renderSessions(...last);
	}
}

/** Whether `e` carries a folder group being dragged here. */
const isFolderDrag = (e: DragEvent) => dragging !== undefined && !!e.dataTransfer?.types.includes(FOLDER_DRAG);

/** Drag-and-drop of folder groups over the whole list, so drops in the gaps between groups land too. */
function initFolderDrops() {
	list.addEventListener("dragover", (e) => {
		if (!isFolderDrag(e)) return;
		e.preventDefault();
		e.dataTransfer!.dropEffect = "move";
		const at = dropIndex(e.clientY);
		clearDrop();
		if (!reordered(dragging!, at)) return;
		const groups = list.children;
		if (at < groups.length) groups[at]!.classList.add(s.dropBefore!);
		else groups[groups.length - 1]?.classList.add(s.dropAfter!);
	});
	list.addEventListener("dragleave", (e) => {
		if (!list.contains(e.relatedTarget as Node | null)) clearDrop();
	});
	list.addEventListener("drop", (e) => {
		if (!isFolderDrag(e)) return;
		e.preventDefault();
		const from = dragging!;
		const at = dropIndex(e.clientY);
		const target = groupCwds[at];
		// Render what arrived during the drag first, so the move applies to the latest folders.
		endDrag();
		const order = reordered(from, target === undefined ? groupCwds.length : groupCwds.indexOf(target));
		if (order) applyOrder(order);
	});
}

/** Wires dragging `head` (the heading row of the group in `li`) to reorder it among the groups. */
function makeDraggable(li: HTMLElement, head: HTMLElement, cwd: string) {
	head.classList.add(s.grab!);
	head.draggable = true;
	let fromButton = false;
	head.addEventListener("pointerdown", (e) => {
		fromButton = !!(e.target as HTMLElement).closest("button");
	});
	head.addEventListener("dragstart", (e) => {
		if (fromButton || !e.dataTransfer) return e.preventDefault();
		dragging = cwd;
		e.dataTransfer.setData(FOLDER_DRAG, cwd);
		e.dataTransfer.effectAllowed = "move";
		e.dataTransfer.setDragImage(head, 8, 8);
		li.classList.add(s.dragging!);
	});
	// Not fired after a drop that already ended the drag (dragging is cleared then).
	head.addEventListener("dragend", () => {
		if (dragging !== undefined) endDrag();
	});
}

export function renderSessions(next: SessionSummary[], nextRoot?: string, folders?: string[]) {
	last = [next, nextRoot, folders];
	if (dragging !== undefined) {
		renderHeld = true;
		return;
	}
	// The session on show was closed elsewhere: move to the first one.
	if (sessionId && next.length && !next.some((x) => x.id === sessionId)) return switchSession(next[0]!.id);
	// The session shown: the one in the URL (known to be listed by now), else the server's default (the first).
	const current = sessionId ?? next[0]?.id;
	// The server's folder list, when it sends one, replaces ours: after a restart it may have dropped deleted folders.
	if (folders !== undefined || nextRoot !== root) seenFolders.clear();
	root = nextRoot;
	for (const f of folders ?? []) seenFolders.add(f);
	for (const x of next) seenFolders.add(x.cwd);
	folderButton.hidden = root === undefined;
	const blank = isBlankOnly(next);
	const groups = groupSessions(blank ? [] : next, root, seenFolders);
	// Display order, for the neighbour to fall back to when the shown session is closed.
	const ordered = groups.flatMap((g) => g.sessions);
	const at = ordered.findIndex((x) => x.id === current);
	const fallback = at < 0 ? undefined : (ordered[at + 1] ?? ordered[at - 1])?.id;
	const shown = next.find((x) => x.id === current);
	onShow = shown && { session: shown, fallback };
	displayedIds = ordered.map((x) => x.id);
	let index = 0;
	// Called in display order, so `index` is the session's place in `ordered`.
	const item = (x: SessionSummary) => sessionItem(x, current, index++);
	closeMenu();
	loneHeading = undefined;
	groupCwds = groups.map((g) => g.cwd);
	const reorderable = root !== undefined && groups.length >= 2;
	// The folder whose "+" has focus keeps it across the re-render (after a move, or an update from the server).
	const active = document.activeElement;
	const focusCwd = active instanceof HTMLElement && list.contains(active) && active.classList.contains(s.groupAdd!) ? active.dataset.cwd : undefined;
	// Each folder (or, without a root, the server's one directory, under setSessionGroupLabel's heading) gets a heading with a "+" to start a session there.
	list.replaceChildren(
		...groups.map((g) => {
			const li = el("li", s.group);
			const head = li.appendChild(el("div", s.groupHead));
			const label = head.appendChild(el("h3", s.groupLabel));
			setHeading(label, g.label || loneLabel);
			if (!g.label) loneHeading = label;
			if (g.cwd) label.title = g.cwd;
			const add = head.appendChild(el("button", `${ui.ghost} ${s.groupAdd}`));
			add.type = "button";
			add.title = g.label ? `New session in ${g.label}` : "New session";
			add.setAttribute("aria-label", add.title);
			// The hotkey starts a session in the folder of the one on show (else the root): this button's, when it is that folder.
			const here = root === undefined || relativeTo(g.cwd, shown?.cwd ?? root) === "";
			if (here) {
				add.setAttribute("aria-keyshortcuts", KEYS.newShortcut);
				add.title += ` (${KEYS.newShortcut.replace("Control", "Ctrl")})`;
			}
			add.append(icon("plus"));
			add.addEventListener("click", () => newSession(g.cwd));
			if (reorderable) {
				makeDraggable(li, head, g.cwd);
				add.dataset.cwd = g.cwd;
				add.title += " (drag the heading or press Alt+Up/Down to move)";
				add.addEventListener("keydown", (e) => {
					if (!e.altKey || (e.key !== "ArrowUp" && e.key !== "ArrowDown")) return;
					e.preventDefault();
					const i = groupCwds.indexOf(g.cwd);
					const order = reordered(g.cwd, e.key === "ArrowUp" ? i - 1 : i + 2);
					if (order) applyOrder(order);
				});
			}
			if (g.sessions.length) li.appendChild(el("ul", s.groupList)).append(...g.sessions.map(item));
			// The lone blank session isn't listed: a placeholder under its folder says where it runs.
			else if (blank && here && shown) li.appendChild(el("ul", s.groupList)).append(blankItem(shown));
			return li;
		}),
	);
	syncCurrentPick();
	if (focusCwd !== undefined) for (const b of list.querySelectorAll<HTMLElement>(`.${s.groupAdd}`)) if (b.dataset.cwd === focusCwd) b.focus();
}

/** Shows the launcher's full version (with commit and "(dev)" marker) in place of the package version. */
export function setVersion(full: string) {
	versionLabel.textContent = `Ouroboros v${full}`;
}

/** Shows the update pill with this label, or hides it when there is none. */
export function setUpdateBadge(label?: string) {
	updatePill.hidden = !label;
	if (label) updatePill.textContent = label;
}
