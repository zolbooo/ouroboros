// The sessions a process serves: id -> session, plus the peer note each one's agents
// get about the others working in the same or overlapping directories.

import { newSessionId } from "./persist.ts";
import type { Session, SessionFork } from "./session.ts";
import { sep } from "node:path";
import type { DirListing, PeerWaitResult, SessionSummary } from "@get-ouroboros/ouroboros-protocol/types";
import { listDirs, resolveWorkspace } from "./workspace.ts";

/** Who a session belongs to when one server serves several users: an opaque user id. */
export type Principal = string;

export interface ManagedSession {
	id: string;
	session: Session;
	/** The user the session belongs to; undefined in single-user use (seen by everyone, as no principal is asked for). */
	owner?: string;
}

/** Builds a session with the given id; `peers` is its SessionOptions.peers, `cwd` its directory (default: the builder's),
 *  `fork` what it starts from when it is a fork of another session (see SessionManager.fork), `owner` the user it is for
 *  (undefined in single-user use). */
export type SessionBuilder = (id: string, peers: () => string | undefined, cwd?: string, fork?: SessionFork, owner?: Principal) => Session;

/** removed carries the closed session's cwd, since the session is no longer in the manager when it is emitted. */
export type ManagerEvent = { type: "added" | "changed"; id: string; owner?: string } | { type: "removed"; id: string; cwd: string; owner?: string } | { type: "reordered"; owner?: string };

const trim = (p: string) => (p.length > 1 ? p.replace(/\/+$/, "") : p);

export class SessionManager {
	private entries = new Map<string, ManagedSession & { unsub: () => void }>();
	private listeners = new Set<(e: ManagerEvent) => void>();
	/** Folders of unowned sessions (seeded by the constructor); owned sessions' folders are in ownerFolders. */
	private seenFolders = new Set<string>();
	private ownerFolders = new Map<string, Set<string>>();
	/** Ids whose agent is inside waitForPeers -> the place in line (from waitSeq) its waits share, and the session ids
	 *  each pending wait is for (one set per wait; the count of pending waits is their number). */
	private waiting = new Map<string, { ticket: number; waits: Set<Set<string>> }>();
	private waitSeq = 0;
	/** The pending waits' re-check callbacks. */
	private rechecks = new Set<() => void>();

	/** `build` makes the sessions created by create(); without it only add() works. `root` is the workspace root:
	 *  with it, create() and dirs() can open directories inside it. `folders` are the folders a resumed workspace
	 *  had sessions in (absolute or relative to the root): they are listed first, in order, and ones that no longer
	 *  resolve inside the root are dropped. Without a root they are ignored. */
	constructor(
		private build?: SessionBuilder,
		private newId: () => string = newSessionId,
		readonly root?: string,
		folders: Iterable<string> = [],
	) {
		if (root === undefined) return;
		for (const d of folders) {
			try {
				this.seenFolders.add(resolveWorkspace(root, d).cwd);
			} catch {}
		}
	}

	/** Adds a session built by `build` (default: the manager's builder) under `id`, owned by `owner` when given. */
	add(id: string, build: SessionBuilder | undefined = this.build, cwd?: string, fork?: SessionFork, owner?: string): ManagedSession {
		if (!build) throw new Error("New sessions are not available.");
		if (this.entries.has(id)) throw new Error(`Session ${id} already exists.`);
		const session = build(id, () => this.peerNote(id), cwd, fork, owner);
		let key = this.keyOf(id, session);
		const unsub = session.subscribe((e) => {
			if (e.type !== "state" && e.type !== "permission" && e.type !== "question" && e.type !== "permission-resolved" && e.type !== "question-resolved") return;
			const next = this.keyOf(id, session);
			if (next === key) return;
			key = next;
			this.emit({ type: "changed", id, owner });
		});
		const entry = { id, session, unsub, ...(owner !== undefined && { owner }) };
		this.entries.set(id, entry);
		if (owner === undefined) this.seenFolders.add(session.cwd);
		else {
			const set = this.ownerFolders.get(owner) ?? new Set<string>();
			set.add(session.cwd);
			this.ownerFolders.set(owner, set);
		}
		this.emit({ type: "added", id, owner });
		return entry;
	}

	/** The folders (absolute paths) that have had a session, in the user's order (oldest first until reorderFolders). Closing sessions never removes one. With a
	 *  principal: only the folders their sessions used. Without: every folder (the unowned ones first). */
	folders(principal?: Principal): string[] {
		if (principal !== undefined) return [...(this.ownerFolders.get(principal) ?? [])];
		return [...new Set([...this.seenFolders, ...[...this.ownerFolders.values()].flatMap((f) => [...f])])];
	}

	/** Moves the folders in `order` (as folders() lists them; trailing slashes ignored) to the front of the principal's
	 *  list (the unowned one without), in that order; the rest keep their order after them. Unknown paths are ignored.
	 *  Emits "reordered" when the order changed. */
	reorderFolders(order: string[], principal?: Principal): void {
		const set = principal === undefined ? this.seenFolders : this.ownerFolders.get(principal);
		if (!set?.size) return;
		const byKey = new Map([...set].map((f) => [trim(f), f]));
		// The root always has a group in the sidebar, so it can be placed even before a session has run there.
		if (this.root !== undefined && !byKey.has(trim(this.root)) && order.some((p) => typeof p === "string" && trim(p) === trim(this.root!))) byKey.set(trim(this.root), this.root);
		const first = [...new Set(order.filter((p) => typeof p === "string").map(trim))].filter((k) => byKey.has(k)).map((k) => byKey.get(k)!);
		const next = [...first, ...[...set].filter((f) => !first.includes(f))];
		const before = [...set];
		if (next.length === before.length && next.every((f, i) => f === before[i])) return;
		set.clear();
		for (const f of next) set.add(f);
		this.emit({ type: "reordered", owner: principal });
	}

	/** The owner of session `id`, if it has one (undefined too for an unknown id). */
	ownerOf(id: string): string | undefined {
		return this.entries.get(id)?.owner;
	}

	/** A new session in `path` (inside the root, absolute or relative to it), or the builder's default directory. */
	create(path?: string, owner?: Principal): ManagedSession {
		if (path === undefined) return this.add(this.newId(), undefined, undefined, undefined, owner);
		return this.add(this.newId(), undefined, resolveWorkspace(this.requireRoot(), path).cwd, undefined, owner);
	}

	/** A new session in session `id`'s directory, built from its forkSource(): same models, efforts and loop settings,
	 *  its transcript, and copies of its agents' conversations. The source session is left as it is. */
	async fork(id: string): Promise<ManagedSession & { note?: string }> {
		const src = this.entries.get(id);
		if (!src) throw new Error(`No session ${id}.`);
		const fork = await src.session.forkSource();
		return { ...this.add(this.newId(), undefined, src.session.cwd, fork, src.owner), ...(fork.note && { note: fork.note }) };
	}

	/** The subdirectories of `path` inside the root. */
	dirs(path?: string): DirListing {
		return listDirs(this.requireRoot(), path);
	}

	private requireRoot(): string {
		if (this.root === undefined) throw new Error("Workspaces are not available.");
		return this.root;
	}

	/** The session with `id`, or the first one when it is missing or unknown. With a principal, only their sessions
	 *  count: another user's id falls back to their first session, and having none throws. */
	get(id?: string | null, principal?: Principal): ManagedSession {
		const mine = (e: ManagedSession | undefined) => (e && (principal === undefined || e.owner === principal) ? e : undefined);
		const e = (id ? mine(this.entries.get(id)) : undefined) ?? this.all(principal)[0];
		if (!e) throw new Error("No sessions.");
		return e;
	}

	/** Every session, or only `principal`'s. */
	all(principal?: Principal): ManagedSession[] {
		const all = [...this.entries.values()];
		return principal === undefined ? all : all.filter((e) => e.owner === principal);
	}

	get busy(): boolean {
		return this.all().some((e) => e.session.busy);
	}

	list(principal?: Principal): SessionSummary[] {
		return this.all(principal).map(({ id, session }) => ({ id, ...session.summary(), ...(this.waiting.has(id) && { peerWait: true as const }) }));
	}

	/** Closes a session's backends and drops it. Closing the last one first opens a fresh, empty session in its
	 *  directory, so there is always one to show; "last" is among the sessions with the same owner. With a principal,
	 *  a session they don't own is not found. */
	async close(id: string, principal?: Principal): Promise<ManagedSession> {
		const e = this.entries.get(id);
		if (!e || (principal !== undefined && e.owner !== principal)) throw new Error(`No session ${id}.`);
		if (this.all().filter((x) => x.owner === e.owner).length === 1) this.add(this.newId(), undefined, e.session.cwd, undefined, e.owner);
		this.entries.delete(id);
		e.unsub();
		this.emit({ type: "removed", id, cwd: e.session.cwd, owner: e.owner });
		await e.session.close();
		return e;
	}

	async closeAll(): Promise<void> {
		await Promise.all(this.all().map((e) => e.session.close()));
	}

	subscribe(fn: (e: ManagerEvent) => void): () => void {
		this.listeners.add(fn);
		return () => this.listeners.delete(fn);
	}

	/** What session `id`'s agents are told about the other sessions in its directory; undefined when there are none. */
	peerNote(id: string): string | undefined {
		const self = this.entries.get(id);
		if (!self) return undefined;
		const cwd = self.session.cwd;
		const peers = this.all().filter((e) => e.id !== id && e.owner === self.owner && overlaps(e.session.cwd, cwd) && (e.session.busy || e.session.title || e.session.lastTask));
		if (!peers.length) return undefined;
		const same = peers.every((e) => e.session.cwd === cwd);
		const lines = peers.map(
			(e) => `- ${peerLabel(e.session, cwd, e.session.busy ? (this.waiting.has(e.id) ? "waiting" : "busy") : "idle", e.id)}`,
		);
		// Tagged as context so the listed tasks aren't read as part of (or instead of) the user's request that follows.
		return (
			"<system-reminder>\n" +
			(same ? "Other agent sessions are working in this same directory concurrently:\n" : "Other agent sessions are working in this directory or ones that overlap it concurrently:\n") +
			lines.join("\n") +
			"\nCoordinate: avoid editing files they are likely touching, don't revert or commit changes you didn't make, and stage only your own files when committing. " +
			"Their tasks are listed for context only; your task is the user's message below.\n</system-reminder>"
		);
	}

	/** Waits until the sessions with ids `sessions` are idle, at most `timeoutMs`, or until `signal` aborts (or session
	 *  `id` is closed). The ids must be other sessions in directories overlapping `id`'s (see matchPeers); an unknown id
	 *  or an empty list rejects. The set of sessions is fixed when the wait starts. Waits are served in the order they
	 *  began: a busy peer in the list whose agent started waiting after this session did, and whose own waits lead back to
	 *  this session (see skips), is not waited for, so sessions waiting on each other go one at a time and never
	 *  deadlock. */
	waitForPeers(id: string, sessions: string[], timeoutMs: number, signal: AbortSignal, onPending?: (pending: string[]) => void): Promise<PeerWaitResult> {
		const none = { finished: [], busy: [], waiting: [] };
		// A progress report only: a throwing listener must not stall this wait's bookkeeping or other sessions' rechecks.
		const tell = (labels: string[]) => {
			try {
				onPending?.(labels);
			} catch {}
		};
		if (signal.aborted) return Promise.resolve({ ended: "aborted", ...none });
		const self = this.entries.get(id);
		if (!self) return Promise.resolve({ ended: "idle", ...none });
		const { cwd } = self.session;
		const { owner } = self;
		let targets: Set<string>;
		try {
			targets = this.matchPeers(id, cwd, sessions, owner);
		} catch (e) {
			return Promise.reject(e);
		}
		// A session already waiting (a parallel call) keeps its place in line.
		const ticket = this.waiting.get(id)?.ticket ?? this.waitSeq + 1;
		const label = ({ session }: ManagedSession) => peerLabel(session, cwd);
		const peers = () => {
			const busy = [...targets].map((t) => this.entries.get(t)).filter((e): e is ManagedSession & { unsub: () => void } => !!e && e.session.busy);
			const later = (e: ManagedSession) => this.skips(id, ticket, e.id);
			return { blocking: busy.filter((e) => !later(e)), waiting: busy.filter(later) };
		};
		const start = peers();
		if (!start.blocking.length) return Promise.resolve({ ended: "idle", ...none, waiting: start.waiting.map(label) });
		const waitedOn = new Map(start.blocking.map((e) => [e.id, label(e)]));
		return new Promise((resolve) => {
			const entry = this.waiting.get(id);
			if (entry) entry.waits.add(targets);
			else this.waiting.set(id, { ticket: (this.waitSeq = ticket), waits: new Set([targets]) });
			let over = false;
			const done = (ended: PeerWaitResult["ended"]) => {
				if (over) return;
				over = true;
				clearTimeout(timer);
				signal.removeEventListener("abort", onAbort);
				this.rechecks.delete(check);
				const now = peers();
				const still = new Set([...now.blocking, ...now.waiting].map((e) => e.id));
				const finished = [...waitedOn].filter(([peer]) => !still.has(peer)).map(([, l]) => l);
				resolve({ ended, finished, busy: now.blocking.map(label), waiting: now.waiting.map(label) });
				const w = this.waiting.get(id)!;
				w.waits.delete(targets);
				if (w.waits.size > 0) return this.recheckWaits();
				// The last of its waits: the session's sidebar entry stops showing it waiting (emit rechecks the others). A
				// closed session has no entry left to change.
				this.waiting.delete(id);
				if (this.entries.has(id)) this.emit({ type: "changed", id, owner });
				else this.recheckWaits();
			};
			const sent = start.blocking.map(label);
			let sentKey = sent.join("\n");
			const check = () => {
				if (over) return;
				if (!this.entries.has(id)) return done("aborted");
				const { blocking } = peers();
				if (!blocking.length) return done("idle");
				const labels = blocking.map(label);
				const key = labels.join("\n");
				if (key === sentKey) return;
				sentKey = key;
				tell(labels);
			};
			const onAbort = () => done("aborted");
			const timer = setTimeout(() => done("timeout"), timeoutMs);
			signal.addEventListener("abort", onAbort);
			this.rechecks.add(check);
			tell(sent);
			// This session now counts as waiting, which may be what an earlier wait was held up by. Its first wait also
			// changes its sidebar entry (emit rechecks the waits too).
			if (entry) this.recheckWaits();
			else this.emit({ type: "changed", id, owner });
		});
	}

	/** The ids in `ids` (trimmed, deduped), which must belong to other sessions in directories overlapping `cwd` (busy
	 *  or idle). Throws on an unknown id (also this session's own or a non-overlapping one) or an empty list. */
	private matchPeers(id: string, cwd: string, ids: string[], owner: string | undefined): Set<string> {
		const candidates = this.all().filter((e) => e.id !== id && e.owner === owner && overlaps(e.session.cwd, cwd));
		const list = () =>
			candidates.length
				? `Sessions in this directory or overlapping ones: ${candidates.map((e) => peerLabel(e.session, cwd, undefined, e.id)).join(", ")}.`
				: "There are no other sessions in this directory or overlapping ones.";
		if (!ids.length) throw new Error(`Give the ids of the sessions to wait for. ${list()}`);
		const found = new Set<string>();
		for (const given of ids) {
			const key = given.trim();
			if (!candidates.some((e) => e.id === key)) throw new Error(`No session with id "${given}". ${list()}`);
			found.add(key);
		}
		return found;
	}

	/** Whether the wait of session `waiter` (place in line `ticket`) skips busy session `peer`: peer started waiting
	 *  after it did, and a path of active edges leads from peer back to the waiter, so peer waits for it in turn. An edge
	 *  x -> t is a wait of a session x that started after `ticket`, for a busy t that x does not itself skip; so a waiter
	 *  drops an edge only when it is the earliest member of a cycle, and the recursion ends because tickets rise. */
	private skips(waiter: string, ticket: number, peer: string): boolean {
		const ticketOf = (x: string) => this.waiting.get(x)?.ticket ?? 0;
		const busy = (x: string) => !!this.entries.get(x)?.session.busy;
		// Only a busy waiter can hold a peer up: an edge into an idle or closed one is not part of a cycle.
		if (ticketOf(peer) <= ticket || !busy(peer) || !busy(waiter)) return false;
		const seen = new Set([peer]);
		const stack = [peer];
		for (let x = stack.pop(); x !== undefined; x = stack.pop()) {
			for (const w of this.waiting.get(x)?.waits ?? []) {
				for (const t of w) {
					if (t === waiter) return true;
					if (seen.has(t) || !busy(t) || ticketOf(t) <= ticket || this.skips(x, ticketOf(x), t)) continue;
					seen.add(t);
					stack.push(t);
				}
			}
		}
		return false;
	}

	/** Re-checks every pending waitForPeers, after a session or the set of waiting sessions changed. */
	private recheckWaits() {
		for (const fn of this.rechecks) fn();
	}

	private keyOf(id: string, s: Session) {
		return JSON.stringify({ id, ...s.summary() });
	}

	private emit(e: ManagerEvent) {
		for (const fn of this.listeners) fn(e);
		// A new session starts idle, so only changes and removals can end a wait.
		if (e.type === "changed" || e.type === "removed") this.recheckWaits();
	}
}

/** Whether one directory is, is inside, or contains the other. */
const overlaps = (a: string, b: string) => inside(a, b) || inside(b, a);
const inside = (x: string, y: string) => x === y || x.startsWith(y.endsWith(sep) ? y : y + sep);

/** A peer in a note or wait result: its title or task, and where it is when that differs from `cwd`; the peer note
 *  also gives its id. */
const peerLabel = (s: Session, cwd: string, status?: string, id?: string) => {
	const where = s.cwd === cwd ? "" : `in ${s.cwd}`;
	const extra = [id && `id: ${id}`, status, where].filter(Boolean).join(", ");
	return `${oneLine(s.title ?? s.lastTask ?? "Untitled session")}${extra && ` (${extra})`}`;
};

const oneLine = (text: string) => {
	const line = text.trim().split("\n", 1)[0]!.trim();
	return line.length > 80 ? `${line.slice(0, 79).trimEnd()}…` : line;
};
