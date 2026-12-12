import { afterAll, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startServer } from "../src/server.ts";
import { Session } from "../src/session.ts";
import { SessionManager, type ManagedSession } from "../src/sessions.ts";
import type { BackendKind } from "@get-ouroboros/ouroboros-protocol/types";
import { FakeBackend } from "./fake-backend.ts";

/** Builders by session id, to check where prompts went. */
const builders = new Map<string, FakeBackend>();
let seq = 0;
const manager = new SessionManager(
	(id, peers) =>
		new Session({
			create: (kind, o) => {
				const b = new FakeBackend(kind, o.role, o.model, o.effort, [], o);
				if (o.role === "builder") builders.set(id, b);
				return b;
			},
			parseSpec: (s) => ({ kind: s.split(":")[0] as BackendKind, model: s.split(":")[1]! }),
			cwd: "/tmp/shared",
			builder: { spec: "claude:opus" },
			simplifier: { spec: "agy:gemini" },
			rounds: 1,
			generateTitle: async (text) => `T ${text}`,
			peers,
		}),
	() => `s${++seq}`,
);
const first = manager.create();
const server = startServer({ sessions: manager, port: 0, token: "secret" });
afterAll(() => server.stop());

async function connect(session?: string, srv: { host: string; port: number } = server) {
	const sock = new WebSocket(`ws://${srv.host}:${srv.port}/ws?token=secret${session ? `&session=${session}` : ""}`, { headers: { Origin: `http://${srv.host}:${srv.port}` } } as unknown as string[]);
	const msgs: any[] = [];
	const waitFor = async (pred: (m: any) => boolean) => {
		for (let i = 0; i < 100 && !msgs.some(pred); i++) await Bun.sleep(10);
		return msgs.find(pred);
	};
	sock.onmessage = (m) => msgs.push(JSON.parse(String(m.data)));
	await new Promise((r) => (sock.onopen = r));
	return { sock, msgs, waitFor };
}

test("newSession creates a session, routes its client's messages to it, and broadcasts the list", async () => {
	const a = await connect();
	expect((await a.waitFor((m) => m.type === "sessions")).sessions.map((s: any) => s.id)).toEqual([first.id]);
	a.sock.send(JSON.stringify({ type: "newSession" }));
	const { id } = await a.waitFor((m) => m.type === "sessionCreated");
	expect(id).not.toBe(first.id);
	expect(await a.waitFor((m) => m.type === "sessions" && m.sessions.length === 2)).toBeTruthy();

	const b = await connect(id);
	expect((await b.waitFor((m) => m.type === "state")).state.cwd).toBe("/tmp/shared");
	b.sock.send(JSON.stringify({ type: "chat", role: "builder", text: "only in b" }));
	expect(await b.waitFor((m) => m.type === "turn-end" && m.role === "builder")).toBeTruthy();
	expect(builders.get(id)!.prompts.at(-1)).toContain("only in b");
	expect(builders.get(first.id)!.prompts).toHaveLength(0);
	// The first client sees none of b's events, but gets the new title in the sessions list.
	expect(a.msgs.some((m) => m.type === "user")).toBe(false);
	expect(await a.waitFor((m) => m.type === "sessions" && m.sessions.some((s: any) => s.id === id && s.title === "T only in b"))).toBeTruthy();

	// An unknown id falls back to the first session; a client can close the session it shows.
	const c = await connect("nope");
	b.sock.send(JSON.stringify({ type: "closeSession", id }));
	expect(await a.waitFor((m) => m.type === "sessions" && m.sessions.length === 1)).toBeTruthy();
	for (let i = 0; i < 50 && !builders.get(id)!.closed; i++) await Bun.sleep(10);
	expect(builders.get(id)!.closed).toBe(true);
	c.sock.send(JSON.stringify({ type: "closeSession", id: first.id }));
	// Closing the last session leaves a fresh, empty one in its directory, and a new message there works.
	const fresh = await c.waitFor((m) => m.type === "sessions" && m.sessions.length === 1 && m.sessions[0].id !== first.id);
	const z = await connect(fresh.sessions[0].id);
	z.sock.send(JSON.stringify({ type: "chat", role: "builder", text: "after close" }));
	expect(await z.waitFor((m) => m.type === "turn-end" && m.role === "builder")).toBeTruthy();
	expect(await z.waitFor((m) => m.type === "sessions" && m.sessions[0].title === "T after close")).toBeTruthy();
	expect(c.msgs.some((m) => m.type === "rejected")).toBe(false);
	z.sock.close();
	for (const x of [a, b, c]) x.sock.close();
});

const peerSession = (id: string, peers: () => string | undefined, cwd: string, key = id) =>
	new Session({
		create: (kind, o) => {
			const b = new FakeBackend(kind, o.role, o.model, o.effort, [], o);
			if (o.role === "builder") builders.set(key, b);
			return b;
		},
		parseSpec: (s) => ({ kind: s.split(":")[0] as BackendKind, model: s.split(":")[1]! }),
		cwd,
		builder: { spec: "claude:opus" },
		simplifier: { spec: "agy:gemini" },
		rounds: 1,
		generateTitle: async (text) => text,
		peers,
	});

test("the peer note is prepended once, and again only when the peers' status changes", async () => {
	const m = new SessionManager((id, peers) => peerSession(id, peers, "/tmp/peers", `p-${id}`));
	const a = m.add("a");
	const b = m.add("b");
	const ab = builders.get("p-a")!;
	await a.session.chat("builder", "alone");
	expect(ab.prompts[0]).toBe("alone");

	await b.session.chat("builder", "fix the parser");
	await Bun.sleep(0);
	await a.session.chat("builder", "one");
	expect(ab.prompts[1]).toStartWith("<system-reminder>\nOther agent sessions are working in this same directory concurrently:\n- fix the parser (id: b, idle)");
	expect(ab.prompts[1]).toEndWith("\n\none");
	await a.session.chat("builder", "two");
	expect(ab.prompts[2]).toBe("two");

	builders.get("p-b")!.replies = ["hang"];
	const running = b.session.chat("builder", "more");
	await Bun.sleep(0);
	await a.session.chat("builder", "three");
	expect(ab.prompts[3]).toContain("- fix the parser (id: b, busy)");
	await b.session.stop();
	await running;
	await m.closeAll();
});

test("workspaces: newSession in a directory inside the root, listDirs, and rejections", async () => {
	const root = mkdtempSync(join(tmpdir(), "sessions-ws-"));
	mkdirSync(join(root, "sub"));
	mkdirSync(join(root, "zed"));
	const wm = new SessionManager((id, peers, cwd = root) => peerSession(id, peers, cwd, `w-${id}`), () => `w${++seq}`, root);
	wm.create();
	const srv = startServer({ sessions: wm, port: 0, token: "secret" });
	try {
		const a = await connect(undefined, srv);
		const list = await a.waitFor((m) => m.type === "sessions");
		expect(list.root).toBe(root);
		expect(list.sessions[0].cwd).toBe(root);
		a.sock.send(JSON.stringify({ type: "newSession", cwd: "sub" }));
		const { id } = await a.waitFor((m) => m.type === "sessionCreated");
		expect(await a.waitFor((m) => m.type === "sessions" && m.sessions.some((s: any) => s.id === id && s.cwd === join(root, "sub")))).toBeTruthy();
		const b = await connect(id, srv);
		expect((await b.waitFor((m) => m.type === "state")).state.cwd).toBe(join(root, "sub"));

		a.sock.send(JSON.stringify({ type: "newSession", cwd: "../x", id: "r1" }));
		expect((await a.waitFor((m) => m.type === "rejected" && m.id === "r1")).message).toBeTruthy();
		a.sock.send(JSON.stringify({ type: "listDirs", id: "d1" }));
		expect(await a.waitFor((m) => m.type === "dirs")).toEqual({ type: "dirs", id: "d1", root, path: "", dirs: ["sub", "zed"] });
		for (const x of [a, b]) x.sock.close();
	} finally {
		srv.stop();
		await wm.closeAll();
		rmSync(root, { recursive: true, force: true });
	}
});

test("a manager without a root rejects workspaces", () => {
	expect(() => manager.create("sub")).toThrow("Workspaces are not available.");
	expect(() => manager.dirs()).toThrow("Workspaces are not available.");
});

test("the peer note lists sessions in overlapping directories, with where they are", async () => {
	const m = new SessionManager((id, peers, cwd = "/repo") => peerSession(id, peers, cwd, `o-${id}`), undefined, "/repo");
	const parent = m.add("parent");
	m.add("child", undefined, "/repo/packages/web");
	m.add("sibling", undefined, "/repo/packages/server");
	await m.get("child").session.chat("builder", "fix the parser");
	await m.get("sibling").session.chat("builder", "tune the server");
	await Bun.sleep(0);
	const note = m.peerNote("parent")!;
	expect(note).toContain("Other agent sessions are working in this directory or ones that overlap it concurrently:");
	expect(note).toContain("- fix the parser (id: child, idle, in /repo/packages/web)");
	expect(note).toContain("- tune the server (id: sibling, idle, in /repo/packages/server)");
	await parent.session.chat("builder", "build");
	await Bun.sleep(0);
	const childNote = m.peerNote("child")!;
	expect(childNote).toContain("- build (id: parent, idle, in /repo)");
	expect(childNote).not.toContain("tune the server");
	await m.closeAll();
});

test("the session list reports a session waiting on a permission answer, and broadcasts the change", async () => {
	const { id, session } = manager.create();
	const b = builders.get(id)!;
	const waiting = () => manager.list().find((s) => s.id === id)?.waiting;
	const seen: unknown[] = [];
	const unsub = manager.subscribe((e) => {
		if (e.type === "changed" && e.id === id) seen.push(waiting());
	});
	b.replies = [async () => ({ text: String(await b.opts!.askPermission!({ tool: "Bash", summary: "ls" })), stopReason: "end_turn" })];
	const turn = session.chat("builder", "go");
	for (let i = 0; i < 50 && !waiting(); i++) await Bun.sleep(1);
	expect(waiting()).toEqual({ kind: "permission", detail: "Permission: Bash · ls" });
	const req = session.history().find((e) => e.type === "permission") as { id: string };
	session.answerPermission(req.id, true);
	await turn;
	expect(waiting()).toBeUndefined();
	// Both transitions reached subscribers (the server broadcasts the list on "changed").
	expect(seen).toContainEqual({ kind: "permission", detail: "Permission: Bash · ls" });
	expect(seen.at(-1)).toBeUndefined();
	unsub();
	await manager.close(id);
});

test("closing the last session replaces it with a fresh one in the same directory", async () => {
	const m = new SessionManager((id, peers, cwd = "/tmp/default") => peerSession(id, peers, cwd, `only-${id}`), () => `o${++seq}`);
	m.add("first", undefined, "/tmp/only");
	await m.close("first");
	const list = m.list();
	expect(list).toHaveLength(1);
	expect(list[0]!.id).not.toBe("first");
	expect(list[0]!.cwd).toBe("/tmp/only");
	await m.closeAll();
});

test("newSession with a prompt sends it to the new session's primary agent", async () => {
	const a = await connect();
	a.sock.send(JSON.stringify({ type: "newSession", prompt: "hello" }));
	const { id } = await a.waitFor((m) => m.type === "sessionCreated");
	for (let i = 0; i < 100 && !builders.get(id)?.prompts.length; i++) await Bun.sleep(10);
	expect(builders.get(id)!.prompts.join("\n")).toContain("hello");
	expect(a.msgs.some((m) => m.type === "rejected")).toBe(false);
	a.sock.send(JSON.stringify({ type: "closeSession", id }));
	a.sock.close();
});

test("a session is listed as empty until its first turn starts", async () => {
	const m = new SessionManager((id, peers) => peerSession(id, peers, "/tmp/empty", `empty-${id}`), () => `e${++seq}`);
	const { session } = m.create();
	expect(m.list()[0]!.empty).toBe(true);
	await session.chat("builder", "hello");
	expect(m.list()[0]!.empty).toBeUndefined();
	await m.closeAll();
});

const folderManager = (root?: string, folders: string[] = []) =>
	new SessionManager((id, peers, cwd = root ?? "/tmp/nf") => peerSession(id, peers, cwd, `f-${id}`), () => `f${++seq}`, root, folders);

test("folders: seeded in order, then recorded by first appearance, and kept after closing", async () => {
	const root = mkdtempSync(join(tmpdir(), "sessions-folders-"));
	mkdirSync(join(root, "a"));
	mkdirSync(join(root, "b"));
	try {
		const wm = folderManager(root, [join(root, "b")]);
		expect(wm.folders()).toEqual([join(root, "b")]);
		wm.create();
		const a = wm.create("a");
		wm.create("b");
		expect(wm.folders()).toEqual([join(root, "b"), root, join(root, "a")]);
		await wm.close(a.id);
		expect(wm.folders()).toContain(join(root, "a"));
		await wm.closeAll();
		expect(wm.folders()).toContain(join(root, "a"));
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

test("reorderFolders: given folders first, unknown ignored, the rest kept, no event when unchanged", () => {
	const root = mkdtempSync(join(tmpdir(), "sessions-folders-"));
	for (const d of ["a", "b", "c"]) mkdirSync(join(root, d));
	try {
		const wm = folderManager(root, [root, join(root, "a"), join(root, "b"), join(root, "c")]);
		const events: string[] = [];
		wm.subscribe((e) => events.push(e.type));
		wm.reorderFolders([`${join(root, "c")}/`, join(root, "nope"), join(root, "a")]);
		expect(wm.folders()).toEqual([join(root, "c"), join(root, "a"), root, join(root, "b")]);
		expect(events).toEqual(["reordered"]);
		wm.reorderFolders([join(root, "c"), join(root, "a")]);
		wm.reorderFolders([]);
		wm.reorderFolders(["/nowhere"]);
		expect(events).toEqual(["reordered"]);
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

test("reorderFolders: owned folders are reordered per principal", () => {
	const root = mkdtempSync(join(tmpdir(), "sessions-folders-"));
	for (const d of ["a", "b"]) mkdirSync(join(root, d));
	try {
		const wm = folderManager(root);
		for (const who of ["ann", "bob"]) {
			wm.create("a", who);
			wm.create("b", who);
		}
		const events: unknown[] = [];
		wm.subscribe((e) => events.push(e));
		wm.reorderFolders([join(root, "b")], "ann");
		expect(wm.folders("ann")).toEqual([join(root, "b"), join(root, "a")]);
		expect(wm.folders("bob")).toEqual([join(root, "a"), join(root, "b")]);
		expect(events).toEqual([{ type: "reordered", owner: "ann" }]);
		wm.reorderFolders([join(root, "a")], "nobody");
		wm.reorderFolders([root], "nobody");
		expect(events).toHaveLength(1);
		expect(wm.folders("nobody")).toEqual([]);
		// The root has a sidebar group without a session there, so it can be placed too.
		wm.reorderFolders([join(root, "a"), root], "bob");
		expect(wm.folders("bob")).toEqual([join(root, "a"), root, join(root, "b")]);
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

test("folders: seeds drop missing and out-of-root entries and normalise duplicates", () => {
	const root = mkdtempSync(join(tmpdir(), "sessions-folders-"));
	const outside = mkdtempSync(join(tmpdir(), "sessions-outside-"));
	mkdirSync(join(root, "a"));
	mkdirSync(join(root, "b"));
	writeFileSync(join(root, "file"), "x");
	try {
		const wm = folderManager(root, [join(root, "b") + "/", join(root, "gone"), outside, join(root, "file"), join(root, "a"), join(root, "b"), join(root, "a", "..", "b")]);
		expect(wm.folders()).toEqual([join(root, "b"), join(root, "a")]);
	} finally {
		rmSync(root, { recursive: true, force: true });
		rmSync(outside, { recursive: true, force: true });
	}
});

test("folders: ignored without a root", () => {
	const dir = mkdtempSync(join(tmpdir(), "sessions-folders-"));
	try {
		const wm = folderManager(undefined, [dir]);
		expect(wm.folders()).toEqual([]);
		wm.add("x");
		expect(wm.folders()).toEqual(["/tmp/nf"]);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("the sessions message carries folders with a root (kept after closing) and omits them without one", async () => {
	const root = mkdtempSync(join(tmpdir(), "sessions-folders-ws-"));
	mkdirSync(join(root, "sub"));
	const wm = folderManager(root);
	wm.create();
	const plain = folderManager();
	plain.create();
	const srv = startServer({ sessions: wm, port: 0, token: "secret" });
	const srv2 = startServer({ sessions: plain, port: 0, token: "secret" });
	try {
		const a = await connect(undefined, srv);
		expect((await a.waitFor((m) => m.type === "sessions")).folders).toEqual([root]);
		a.sock.send(JSON.stringify({ type: "newSession", cwd: "sub" }));
		const { id } = await a.waitFor((m) => m.type === "sessionCreated");
		expect(await a.waitFor((m) => m.type === "sessions" && m.sessions.length === 2 && m.folders?.length === 2)).toMatchObject({ folders: [root, join(root, "sub")] });
		a.sock.send(JSON.stringify({ type: "closeSession", id }));
		const after = await a.waitFor((m) => m.type === "sessions" && m.sessions.length === 1 && m.sessions[0].cwd === root && m !== a.msgs[0] && a.msgs.indexOf(m) > a.msgs.findIndex((x) => x.type === "sessionCreated"));
		expect(after.folders).toEqual([root, join(root, "sub")]);

		const b = await connect(undefined, srv2);
		const list = await b.waitFor((m) => m.type === "sessions");
		expect("folders" in list).toBe(false);
		expect("root" in list).toBe(false);
		a.sock.close();
		b.sock.close();
	} finally {
		srv.stop();
		srv2.stop();
		await wm.closeAll();
		await plain.closeAll();
		rmSync(root, { recursive: true, force: true });
	}
});

/** Titles a session after `task id`, then leaves a second turn hanging (busy until its session is stopped); the turn is pushed to `runs`. */
const hang = async (s: { session: Session }, id: string, runs: Promise<unknown>[]) => {
	await s.session.chat("builder", `task ${id}`);
	await Bun.sleep(10);
	builders.get(`wp-${id}`)!.replies = ["hang"];
	runs.push(s.session.chat("builder", "more"));
	await Bun.sleep(0);
};

/** Two overlapping sessions plus an unrelated one. */
const waitSetup = () => {
	const m = new SessionManager((id, peers, cwd = "/w/repo") => peerSession(id, peers, cwd, `wp-${id}`));
	const a = m.add("a");
	const b = m.add("b", undefined, "/w/repo/sub");
	const far = m.add("far", undefined, "/w/other");
	return { m, a, b, far, runs: [] as Promise<unknown>[] };
};

test("waitForPeers resolves idle at once with no busy peers, or for an unknown session", async () => {
	const { m } = waitSetup();
	const r = await m.waitForPeers("a", ["b"], 1000, new AbortController().signal);
	expect(r).toEqual({ ended: "idle", finished: [], busy: [], waiting: [] });
	expect((await m.waitForPeers("nope", ["x"], 1000, new AbortController().signal)).ended).toBe("idle");
	await m.closeAll();
});

test("waitForPeers waits for a busy overlapping peer to go idle, and ignores non-overlapping ones", async () => {
	const { m, b, far, runs } = waitSetup();
	await hang(far, "far", runs);
	await hang(b, "b", runs);
	const wait = m.waitForPeers("a", ["b"], 5000, new AbortController().signal);
	let settled = false;
	void wait.then(() => (settled = true));
	await Bun.sleep(10);
	expect(settled).toBe(false);
	await b.session.stop();
	expect(await wait).toEqual({ ended: "idle", finished: ["task b (in /w/repo/sub)"], busy: [], waiting: [] });
	await far.session.stop();
	await Promise.all(runs);
	await m.closeAll();
});

test("a session waiting for peers is marked peerWait in the list, with a change event as it starts and stops", async () => {
	const { m, b, runs } = waitSetup();
	const changed: string[] = [];
	m.subscribe((e) => e.type === "changed" && changed.push(e.id));
	const peerWait = (id: string) => m.list().find((s) => s.id === id)?.peerWait;
	// Nothing busy: never marked.
	await m.waitForPeers("a", ["b"], 1000, new AbortController().signal);
	expect(peerWait("a")).toBeUndefined();
	await hang(b, "b", runs);
	changed.length = 0;
	const wait = m.waitForPeers("a", ["b"], 5000, new AbortController().signal);
	await Bun.sleep(10);
	expect(peerWait("a")).toBe(true);
	expect(peerWait("b")).toBeUndefined();
	expect(changed).toContain("a");
	changed.length = 0;
	await b.session.stop();
	await wait;
	expect(peerWait("a")).toBeUndefined();
	expect(changed).toContain("a");
	await Promise.all(runs);
	await m.closeAll();
});

test("closing a session while it waits for peers emits no change for it after its removal", async () => {
	const { m, b, runs } = waitSetup();
	await hang(b, "b", runs);
	const wait = m.waitForPeers("a", ["b"], 5000, new AbortController().signal);
	await Bun.sleep(10);
	const events: string[] = [];
	m.subscribe((e) => "id" in e && e.id === "a" && events.push(e.type));
	await m.close("a");
	expect((await wait).ended).toBe("aborted");
	expect(events).toEqual(["removed"]);
	await b.session.stop();
	await Promise.all(runs);
	await m.closeAll();
});

test("waitForPeers reports the pending peers through onPending, and again as they finish", async () => {
	const { m, b, runs } = waitSetup();
	const c = m.add("c", undefined, "/w/repo/c");
	const calls: string[][] = [];
	// Nothing busy: no call.
	await m.waitForPeers("a", ["b"], 1000, new AbortController().signal, (p) => calls.push(p));
	expect(calls).toEqual([]);
	await hang(b, "b", runs);
	await hang(c, "c", runs);
	const wait = m.waitForPeers("a", ["b", "c"], 5000, new AbortController().signal, (p) => calls.push(p));
	await Bun.sleep(10);
	expect(calls).toEqual([["task b (in /w/repo/sub)", "task c (in /w/repo/c)"]]);
	await b.session.stop();
	await Bun.sleep(10);
	expect(calls).toEqual([["task b (in /w/repo/sub)", "task c (in /w/repo/c)"], ["task c (in /w/repo/c)"]]);
	await c.session.stop();
	await wait;
	expect(calls).toHaveLength(2);
	await Promise.all(runs);
	await m.closeAll();
});

test("onPending is not called again when an unrelated session changes", async () => {
	const { m, b, far, runs } = waitSetup();
	await hang(b, "b", runs);
	const calls: string[][] = [];
	const wait = m.waitForPeers("a", ["b"], 5000, new AbortController().signal, (p) => calls.push(p));
	await Bun.sleep(10);
	expect(calls).toEqual([["task b (in /w/repo/sub)"]]);
	// A session in a non-overlapping directory goes busy, then idle, with a new title.
	await hang(far, "far", runs);
	await Bun.sleep(10);
	await far.session.stop();
	await Bun.sleep(10);
	expect(calls).toHaveLength(1);
	await b.session.stop();
	await wait;
	expect(calls).toHaveLength(1);
	await Promise.all(runs);
	await m.closeAll();
});

test("onPending drops a peer that started waiting behind the waiter", async () => {
	const { m, a, b, runs } = waitSetup();
	const c = m.add("c", undefined, "/w/repo/sub");
	await hang(a, "a", runs);
	await hang(b, "b", runs);
	await hang(c, "c", runs);
	const calls: string[][] = [];
	const waiter = m.waitForPeers("a", ["b", "c"], 5000, new AbortController().signal, (p) => calls.push(p));
	await Bun.sleep(10);
	expect(calls).toEqual([["task b (in /w/repo/sub)", "task c (in /w/repo/sub)"]]);
	// b begins waiting (for a) after a did: a no longer waits for b, so only c is left to wait for.
	const second = m.waitForPeers("b", ["a"], 5000, new AbortController().signal);
	await Bun.sleep(10);
	expect(calls).toEqual([["task b (in /w/repo/sub)", "task c (in /w/repo/sub)"], ["task c (in /w/repo/sub)"]]);
	await c.session.stop();
	expect((await waiter).ended).toBe("idle");
	await a.session.stop();
	expect((await second).ended).toBe("idle");
	await b.session.stop();
	await Promise.all(runs);
	await m.closeAll();
});

test("a throwing onPending does not break the wait or other sessions' waits", async () => {
	const { m, b, runs } = waitSetup();
	const d = m.add("d", undefined, "/w/repo");
	await hang(b, "b", runs);
	let threw = 0;
	const bad = m.waitForPeers("a", ["b"], 5000, new AbortController().signal, () => {
		threw++;
		throw new Error("listener broke");
	});
	const other = m.waitForPeers("d", ["b"], 5000, new AbortController().signal);
	await Bun.sleep(10);
	expect(threw).toBe(1);
	await b.session.stop();
	expect((await bad).ended).toBe("idle");
	expect((await other).ended).toBe("idle");
	expect(d.session.busy).toBe(false);
	await Promise.all(runs);
	await m.closeAll();
});

test("waitForPeers times out listing the peer that is still busy, and aborts", async () => {
	const { m, b, runs } = waitSetup();
	await hang(b, "b", runs);
	const t = await m.waitForPeers("a", ["b"], 20, new AbortController().signal);
	expect(t).toEqual({ ended: "timeout", finished: [], busy: ["task b (in /w/repo/sub)"], waiting: [] });
	const ac = new AbortController();
	const wait = m.waitForPeers("a", ["b"], 5000, ac.signal);
	setTimeout(() => ac.abort(), 10);
	expect((await wait).ended).toBe("aborted");
	const pre = new AbortController();
	pre.abort();
	expect((await m.waitForPeers("a", ["b"], 5000, pre.signal)).ended).toBe("aborted");
	await b.session.stop();
	await Promise.all(runs);
	await m.closeAll();
});

test("a wait ends aborted when its own session is closed", async () => {
	const { m, b, runs } = waitSetup();
	await hang(b, "b", runs);
	const wait = m.waitForPeers("a", ["b"], 5000, new AbortController().signal);
	await Bun.sleep(10);
	await m.close("a");
	expect((await wait).ended).toBe("aborted");
	await b.session.stop();
	await Promise.all(runs);
	await m.closeAll();
});

test("sessions waiting on each other go in the order they began waiting", async () => {
	const { m, a, b, runs } = waitSetup();
	await hang(a, "a", runs);
	await hang(b, "b", runs);
	const ac = new AbortController();
	const wa = m.waitForPeers("a", ["b"], 5000, ac.signal);
	await Bun.sleep(10);
	expect(m.peerNote("b")).toContain("task a (id: a, waiting, in /w/repo)");
	// b starts waiting after a: a goes ahead (b is waiting, not done), and b waits for a's session to go idle.
	const wb = m.waitForPeers("b", ["a"], 5000, ac.signal);
	let bSettled = false;
	void wb.then(() => (bSettled = true));
	expect(await wa).toEqual({ ended: "idle", finished: [], busy: [], waiting: ["task b (in /w/repo/sub)"] });
	await Bun.sleep(10);
	expect(bSettled).toBe(false);
	await a.session.stop();
	expect(await wb).toEqual({ ended: "idle", finished: ["task a (in /w/repo)"], busy: [], waiting: [] });
	await b.session.stop();
	await Promise.all(runs);
	await m.closeAll();
});

test("a wait that returns at once does not count as waiting, so it releases no earlier wait", async () => {
	const { m, b, runs } = waitSetup();
	await hang(b, "b", runs);
	const wa = m.waitForPeers("a", ["b"], 5000, new AbortController().signal);
	let aSettled = false;
	void wa.then(() => (aSettled = true));
	// a is idle, so b has nothing to wait for: it returns at once and keeps working, and a keeps waiting for it.
	expect((await m.waitForPeers("b", ["a"], 5000, new AbortController().signal)).ended).toBe("idle");
	await Bun.sleep(10);
	expect(aSettled).toBe(false);
	await b.session.stop();
	expect((await wa).ended).toBe("idle");
	await Promise.all(runs);
	await m.closeAll();
});

test("parallel waits of one session share its place in line", async () => {
	const m = new SessionManager((id, peers, cwd = "/w/repo") => peerSession(id, peers, cwd, `wp-${id}`));
	const s = { a: m.add("a"), b: m.add("b"), c: m.add("c") };
	const runs: Promise<unknown>[] = [];
	for (const [id, e] of Object.entries(s)) await hang(e, id, runs);
	const sig = new AbortController().signal;
	const a1 = m.waitForPeers("a", ["b", "c"], 5000, sig); // a's place: first
	const b = m.waitForPeers("b", ["a", "c"], 5000, sig); // second: waits for a
	const a2 = m.waitForPeers("a", ["b", "c"], 5000, sig); // a again, still first
	let bSettled = false;
	void b.then(() => (bSettled = true));
	await s.c.session.stop();
	expect((await a1).ended).toBe("idle");
	expect((await a2).ended).toBe("idle");
	await Bun.sleep(10);
	expect(bSettled).toBe(false);
	await s.a.session.stop();
	expect((await b).ended).toBe("idle");
	await s.b.session.stop();
	await Promise.all(runs);
	await m.closeAll();
});


test("waitForPeers takes session ids: trimmed, deduped, and only those of other sessions in overlapping directories", async () => {
	const { m, a, b, far, runs } = waitSetup();
	await hang(b, "b", runs);
	await hang(far, "far", runs);
	const sig = new AbortController().signal;
	const wait = m.waitForPeers("a", [" b ", "b"], 5000, sig);
	let settled = false;
	void wait.then(() => (settled = true));
	await Bun.sleep(10);
	expect(settled).toBe(false);
	await b.session.stop();
	expect((await wait).finished).toEqual(["task b (in /w/repo/sub)"]);
	// Unknown ids, a name instead of an id, the session's own id and a non-overlapping session's all reject.
	const listed = 'Sessions in this directory or overlapping ones: task b (id: b, in /w/repo/sub).';
	await expect(m.waitForPeers("a", ["b", "nope"], 5000, sig)).rejects.toThrow(`No session with id "nope". ${listed}`);
	await expect(m.waitForPeers("a", ["task b"], 5000, sig)).rejects.toThrow('No session with id "task b"');
	await expect(m.waitForPeers("a", ["a"], 5000, sig)).rejects.toThrow('No session with id "a"');
	await expect(m.waitForPeers("a", ["far"], 5000, sig)).rejects.toThrow('No session with id "far"');
	await expect(m.waitForPeers("a", [], 5000, sig)).rejects.toThrow(listed);
	const lone = new SessionManager((id, peers, cwd = "/w/repo") => peerSession(id, peers, cwd, `wp-${id}`));
	lone.add("a");
	await expect(lone.waitForPeers("a", ["x"], 5000, sig)).rejects.toThrow("There are no other sessions");
	expect(a.session.busy).toBe(false);
	await far.session.stop();
	await Promise.all(runs);
	await m.closeAll();
	await lone.closeAll();
});

test("a busy peer that is not named is not waited for", async () => {
	const { m, b, runs } = waitSetup();
	const c = m.add("c", undefined, "/w/repo/c");
	await hang(b, "b", runs);
	await hang(c, "c", runs);
	const wait = m.waitForPeers("a", ["c"], 5000, new AbortController().signal);
	await Bun.sleep(10);
	await c.session.stop();
	// b is still busy, but a did not name it.
	expect(await wait).toEqual({ ended: "idle", finished: ["task c (in /w/repo/c)"], busy: [], waiting: [] });
	expect(b.session.busy).toBe(true);
	await b.session.stop();
	await Promise.all(runs);
	await m.closeAll();
});

/** Sessions with these ids, all busy in one directory, so any of them can wait for any other. */
const crowd = async (ids: string[]) => {
	const m = new SessionManager((id, peers, cwd = "/w/repo") => peerSession(id, peers, cwd, `wp-${id}`));
	const runs: Promise<unknown>[] = [];
	const s: Record<string, ManagedSession> = {};
	for (const id of ids) {
		s[id] = m.add(id);
		await hang(s[id], id, runs);
	}
	const wait = (id: string, on: string[]) => {
		const p = m.waitForPeers(id, on, 5000, new AbortController().signal);
		const state = { settled: false };
		void p.then(() => (state.settled = true));
		return Object.assign(p, { state });
	};
	const stop = async (id: string) => {
		await s[id]!.session.stop();
		await Bun.sleep(10);
	};
	return { m, runs, wait, stop };
};

test("a later waiter that is not waiting on this session is still waited for", async () => {
	const { m, runs, wait, stop } = await crowd(["a", "b", "c"]);
	const wa = wait("a", ["b"]);
	// b starts waiting after a, but for c: it does not wait on a, so a still waits for b.
	const wb = wait("b", ["c"]);
	await Bun.sleep(10);
	expect(wa.state.settled).toBe(false);
	await stop("c");
	expect(wb.state.settled).toBe(true);
	expect(wa.state.settled).toBe(false);
	await stop("b");
	expect(await wa).toEqual({ ended: "idle", finished: ["task b"], busy: [], waiting: [] });
	await stop("a");
	await Promise.all(runs);
	await m.closeAll();
});

test("a later waiter listing an idle waiter does not release it: only busy sessions form a cycle", async () => {
	const { m, runs, wait, stop } = await crowd(["b", "c"]);
	m.add("a"); // idle
	const wa = wait("a", ["b"]);
	// b lists a too, but a is idle, so b waits only for c and a must keep waiting for b.
	const wb = wait("b", ["a", "c"]);
	await Bun.sleep(10);
	expect(wa.state.settled).toBe(false);
	await stop("c");
	expect(wb.state.settled).toBe(true);
	expect(wa.state.settled).toBe(false);
	await stop("b");
	expect(await wa).toEqual({ ended: "idle", finished: ["task b"], busy: [], waiting: [] });
	await Promise.all(runs);
	await m.closeAll();
});

test("a 3-cycle of waits resolves instead of deadlocking", async () => {
	const { m, runs, wait, stop } = await crowd(["a", "b", "c"]);
	const wa = wait("a", ["b"]);
	const wb = wait("b", ["c"]);
	const wc = wait("c", ["a"]);
	// a -> b -> c -> a: the earliest waiter skips its (later, leading back) target and goes ahead while all stay busy.
	expect(await wa).toEqual({ ended: "idle", finished: [], busy: [], waiting: ["task b"] });
	expect(wb.state.settled || wc.state.settled).toBe(false);
	await stop("a");
	expect((await wc).ended).toBe("idle");
	await stop("c");
	expect((await wb).ended).toBe("idle");
	await stop("b");
	await Promise.all(runs);
	await m.closeAll();
});

test("only the earliest waiter of a cycle drops its edge: b keeps waiting for c, which waits on the earlier a", async () => {
	const { m, runs, wait, stop } = await crowd(["a", "b", "c", "d"]);
	const wa = wait("a", ["b", "d"]);
	const wb = wait("b", ["c"]);
	const wc = wait("c", ["a"]);
	await Bun.sleep(10);
	// a skips b (b -> c -> a) but still waits for d; b must not skip c, or it would run alongside it.
	expect([wa, wb, wc].map((w) => w.state.settled)).toEqual([false, false, false]);
	await stop("d");
	expect(await wa).toEqual({ ended: "idle", finished: ["task d"], busy: [], waiting: ["task b"] });
	expect([wb, wc].map((w) => w.state.settled)).toEqual([false, false]);
	await stop("a");
	expect((await wc).ended).toBe("idle");
	expect(wb.state.settled).toBe(false);
	await stop("c");
	expect((await wb).ended).toBe("idle");
	await stop("b");
	await Promise.all(runs);
	await m.closeAll();
});

test("a waiter skipped by an earlier one does not make that one skip its own target", async () => {
	const { m, runs, wait, stop } = await crowd(["a", "b", "c", "d"]);
	const wa = wait("a", ["b"]);
	const wb = wait("b", ["c", "d"]);
	const wc = wait("c", ["b", "a"]);
	await Bun.sleep(10);
	// b skips c (c waits on b), so c's edge to a is not an edge a can follow: a keeps waiting for b.
	expect([wa, wb, wc].map((w) => w.state.settled)).toEqual([false, false, false]);
	await stop("d");
	expect(await wb).toEqual({ ended: "idle", finished: ["task d"], busy: [], waiting: ["task c"] });
	expect(wa.state.settled).toBe(false);
	await stop("b");
	expect((await wa).ended).toBe("idle");
	expect(wc.state.settled).toBe(false);
	await stop("a");
	expect((await wc).ended).toBe("idle");
	await stop("c");
	await Promise.all(runs);
	await m.closeAll();
});

test("a parallel second wait of the earliest waiter skips its cycle without releasing the later ones", async () => {
	const { m, runs, wait, stop } = await crowd(["a", "b", "c", "d"]);
	const wa1 = wait("a", ["d"]);
	const wb = wait("b", ["c"]);
	const wc = wait("c", ["a"]);
	const wa2 = wait("a", ["b"]);
	expect(await wa2).toEqual({ ended: "idle", finished: [], busy: [], waiting: ["task b"] });
	await Bun.sleep(10);
	expect([wa1, wb, wc].map((w) => w.state.settled)).toEqual([false, false, false]);
	await stop("d");
	expect((await wa1).ended).toBe("idle");
	expect(wb.state.settled).toBe(false);
	await stop("a");
	expect((await wc).ended).toBe("idle");
	expect(wb.state.settled).toBe(false);
	await stop("c");
	expect((await wb).ended).toBe("idle");
	await stop("b");
	await Promise.all(runs);
	await m.closeAll();
});

test("owners: list, all, get, folders and ownerOf only show a principal's own sessions", () => {
	const root = mkdtempSync(join(tmpdir(), "ouro-owners-"));
	mkdirSync(join(root, "x"));
	mkdirSync(join(root, "y"));
	try {
		let n = 0;
		const m = new SessionManager((id, peers, cwd = root) => peerSession(id, peers, cwd, `ow-${id}`), () => `o${++n}`, root);
		const u1 = m.create("x", "u1");
		const u2 = m.create("y", "u2");
		const plain = m.create();
		expect(m.ownerOf(u1.id)).toBe("u1");
		expect(m.ownerOf(plain.id)).toBeUndefined();
		expect(m.list("u1").map((s) => s.id)).toEqual([u1.id]);
		expect(m.all("u2").map((s) => s.id)).toEqual([u2.id]);
		expect(m.list().map((s) => s.id)).toEqual([u1.id, u2.id, plain.id]);
		expect(m.get(u2.id, "u1").id).toBe(u1.id);
		expect(m.get(u2.id, "u2").id).toBe(u2.id);
		expect(m.get(u2.id).id).toBe(u2.id);
		expect(() => m.get(undefined, "nobody")).toThrow("No sessions.");
		expect(m.folders("u1")).toEqual([join(root, "x")]);
		expect(m.folders("u2")).toEqual([join(root, "y")]);
		expect(m.folders("nobody")).toEqual([]);
		expect(m.folders()).toEqual(expect.arrayContaining([join(root, "x"), join(root, "y"), root]));
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

test("owners: close is per owner, and a fork keeps its source's owner", async () => {
	let n = 0;
	const m = new SessionManager((id, peers, cwd = "/w/repo") => peerSession(id, peers, cwd, `oc-${id}`), () => `c${++n}`);
	const a = m.add("a", undefined, "/w/a", undefined, "u1");
	m.add("b", undefined, "/w/b", undefined, "u2");
	await expect(m.close("a", "u2")).rejects.toThrow("No session a.");
	await expect(m.close("a", "nobody")).rejects.toThrow("No session a.");
	// u1's last session closes: a fresh one opens for u1 in its directory; u2's is untouched
	await m.close("a", "u1");
	expect(m.list("u1")).toHaveLength(1);
	expect(m.get(undefined, "u1").id).not.toBe("a");
	expect(m.get(undefined, "u1").session.cwd).toBe("/w/a");
	expect(m.ownerOf(m.get(undefined, "u1").id)).toBe("u1");
	expect(m.list("u2").map((s) => s.id)).toEqual(["b"]);
	const fork = await m.fork("b");
	expect(m.ownerOf(fork.id)).toBe("u2");
	expect(m.list("u1")).toHaveLength(1);
	expect(a.owner).toBe("u1");
	const events: any[] = [];
	m.subscribe((e) => events.push(e));
	await m.close("b", "u2");
	expect(events.find((e) => e.type === "removed")).toMatchObject({ id: "b", owner: "u2" });
	await m.closeAll();
});

test("owners: peer notes and waitForPeers never cross owners", async () => {
	const m = new SessionManager((id, peers, cwd = "/w/repo") => peerSession(id, peers, cwd, `op-${id}`));
	const a = m.add("a", undefined, "/w/repo", undefined, "u1");
	const b = m.add("b", undefined, "/w/repo", undefined, "u2");
	const c = m.add("c", undefined, "/w/repo", undefined, "u1");
	await a.session.chat("builder", "secret task of one");
	await b.session.chat("builder", "task of two");
	await c.session.chat("builder", "task of three");
	await Bun.sleep(10);
	const noteC = m.peerNote("c")!;
	expect(noteC).toContain("secret task of one");
	expect(noteC).not.toContain("task of two");
	expect(m.peerNote("b")).toBeUndefined();
	await expect(m.waitForPeers("c", ["b"], 100, new AbortController().signal)).rejects.toThrow('No session with id "b"');
	expect((await m.waitForPeers("c", ["a"], 100, new AbortController().signal)).ended).toBe("idle");
	await m.closeAll();
});
