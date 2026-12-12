import { afterAll, expect, test } from "bun:test";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Session, SessionManager, startServer, type BackendKind } from "@get-ouroboros/ouroboros-server";
import { randomLocalhost } from "@get-ouroboros/ouroboros-server/server";
import { FakeBackend } from "../../server/test/fake-backend.ts";
import { TerminalManager, isTerminalReply, terminalExtension } from "../src/server.ts";

const newSession = (cwd = "/tmp") =>
	new Session({
		create: (kind, o) => new FakeBackend(kind, o.role, o.model, o.effort, [], o),
		parseSpec: (s) => ({ kind: s.split(":")[0] as BackendKind, model: s.split(":")[1]! }),
		cwd,
		builder: { spec: "claude:opus" },
		simplifier: { spec: "agy:gemini" },
		rounds: 1,
	});

const sessions = new SessionManager();
sessions.add("main", () => newSession());
const otherDir = realpathSync(mkdtempSync(join(tmpdir(), "ouro-term-")));
sessions.add("other", () => newSession(otherDir));
const dir = realpathSync(mkdtempSync(join(tmpdir(), "ouro-term-")));
sessions.add("dir", () => newSession(dir));
const server = startServer({ sessions, port: 0, host: randomLocalhost(), token: "secret", extensions: [terminalExtension({ shell: ["/bin/sh"] })] });
afterAll(() => {
	server.stop();
	rmSync(dir, { recursive: true, force: true });
	rmSync(otherDir, { recursive: true, force: true });
	for (const d of extraDirs) rmSync(d, { recursive: true, force: true });
});
const extraDirs: string[] = [];
const tmpDir = () => {
	const d = realpathSync(mkdtempSync(join(tmpdir(), "ouro-term-")));
	extraDirs.push(d);
	return d;
};

async function connect(session = "main") {
	const sock = new WebSocket(`ws://${server.host}:${server.port}/ws?token=secret&session=${session}`, { headers: { Origin: `http://${server.host}:${server.port}` } } as unknown as string[]);
	const msgs: any[] = [];
	const text = () => msgs.filter((m) => m.type === "termData").map((m) => m.data).join("");
	const waitFor = async (pred: (m: any) => boolean) => {
		for (let i = 0; i < 300 && !msgs.some(pred); i++) await Bun.sleep(10);
		return msgs.find(pred);
	};
	const waitText = async (s: string) => {
		for (let i = 0; i < 300 && !text().includes(s); i++) await Bun.sleep(10);
		return text().includes(s);
	};
	sock.onmessage = (m) => msgs.push(JSON.parse(String(m.data)));
	await new Promise((r) => (sock.onopen = r));
	const send = (m: object) => sock.send(JSON.stringify(m));
	return { sock, msgs, send, waitFor, waitText, text };
}

test("open, input and output round trip, with scrollback replayed to a second client", async () => {
	const a = await connect();
	a.send({ type: "termOpen", cols: 80, rows: 24 });
	expect((await a.waitFor((m) => m.type === "termData" && m.reset))?.data).toBe("");
	a.send({ type: "termInput", data: "echo mark$((20+22))\n" });
	expect(await a.waitText("mark42")).toBe(true);
	const b = await connect();
	b.send({ type: "termOpen", cols: 100, rows: 30 });
	const replay = await b.waitFor((m) => m.type === "termData" && m.reset);
	expect(replay.data).toContain("mark42");
	a.sock.close();
	b.sock.close();
});

test("a client that never opened the terminal gets no output, and a detached one stops getting it", async () => {
	const a = await connect();
	const idle = await connect();
	a.send({ type: "termOpen", cols: 80, rows: 24 });
	await a.waitFor((m) => m.reset);
	a.send({ type: "termInput", data: "echo seen1\n" });
	expect(await a.waitText("seen1")).toBe(true);
	a.send({ type: "termDetach" });
	await Bun.sleep(50);
	const before = a.msgs.length;
	a.send({ type: "termInput", data: "echo seen2\n" });
	await Bun.sleep(300);
	expect(a.msgs.length).toBe(before);
	expect(idle.msgs.some((m) => m.type === "termData" || m.type === "termExit")).toBe(false);
	a.sock.close();
	idle.sock.close();
});

test("termKill reports termExit and the next termOpen starts a fresh shell", async () => {
	const a = await connect("other");
	a.send({ type: "termOpen", cols: 80, rows: 24 });
	await a.waitFor((m) => m.reset);
	a.send({ type: "termInput", data: "echo old1\n" });
	await a.waitText("old1");
	a.send({ type: "termKill" });
	expect(await a.waitFor((m) => m.type === "termExit")).toBeDefined();
	a.msgs.length = 0;
	a.send({ type: "termOpen", cols: 80, rows: 24 });
	expect((await a.waitFor((m) => m.reset)).data).toBe("");
	a.send({ type: "termKill" });
	await a.waitFor((m) => m.type === "termExit");
	a.sock.close();
});

test("termOpen right after termKill (restart) starts a fresh shell, not the dying one", async () => {
	const a = await connect("other");
	a.send({ type: "termOpen", cols: 80, rows: 24 });
	await a.waitFor((m) => m.reset);
	a.send({ type: "termInput", data: "echo before$((1+1))\n" });
	await a.waitText("before2");
	a.msgs.length = 0;
	a.send({ type: "termKill" });
	a.send({ type: "termOpen", cols: 80, rows: 24 });
	expect((await a.waitFor((m) => m.reset)).data).toBe("");
	// The killed shell's exit is reported before the fresh shell's replay, and nothing exits after it.
	expect(a.msgs.findIndex((m) => m.type === "termExit")).toBeLessThan(a.msgs.findIndex((m) => m.reset));
	a.send({ type: "termInput", data: "echo after$((1+2))\n" });
	expect(await a.waitText("after3")).toBe(true);
	await Bun.sleep(200);
	expect(a.msgs.filter((m) => m.type === "termExit").length).toBe(1);
	a.send({ type: "termKill" });
	await a.waitFor((m) => m.type === "termExit" && a.msgs.filter((x) => x.type === "termExit").length === 2);
	a.sock.close();
});

test("termRestart gives every attached client a reset and a fresh shell, without termExit", async () => {
	const a = await connect("other");
	const b = await connect("other");
	for (const c of [a, b]) {
		c.send({ type: "termOpen", cols: 80, rows: 24 });
		await c.waitFor((m) => m.reset);
	}
	a.send({ type: "termInput", data: "echo oldpid=$$=\n" });
	// The evaluated $$, not the PTY's echo of the typed command.
	for (let i = 0; i < 300 && !/oldpid=\d+=/.test(a.text()); i++) await Bun.sleep(10);
	const pid = (c: typeof a) => /(?:old|new)pid=(\d+)=\r?\n/.exec(c.text().replaceAll("\r", ""))?.[1];
	const oldPid = pid(a);
	a.msgs.length = 0;
	b.msgs.length = 0;
	a.send({ type: "termRestart", cols: 90, rows: 20 });
	a.send({ type: "termInput", data: "echo newpid=$$=\n" });
	for (let i = 0; i < 300 && !/newpid=\d+=/.test(a.text()); i++) await Bun.sleep(10);
	await b.waitFor((m) => m.reset);
	await Bun.sleep(200);
	for (const c of [a, b]) {
		expect(c.msgs.filter((m) => m.reset).length).toBe(1);
		expect(c.msgs.some((m) => m.type === "termExit")).toBe(false);
	}
	expect(a.msgs.find((m) => m.reset).data).toBe("");
	for (let i = 0; i < 300 && !/newpid=\d+=/.test(b.text()); i++) await Bun.sleep(10);
	expect(b.text()).toMatch(/newpid=\d+=/);
	expect(oldPid).toBeDefined();
	expect(pid(a)).toBeDefined();
	expect(pid(a)).not.toBe(oldPid);
	a.send({ type: "termKill" });
	await a.waitFor((m) => m.type === "termExit");
	await b.waitFor((m) => m.type === "termExit");
	a.sock.close();
	b.sock.close();
});

test("the shell starts in the session's working directory", async () => {
	const a = await connect("dir");
	a.send({ type: "termOpen", cols: 80, rows: 24 });
	await a.waitFor((m) => m.reset);
	a.send({ type: "termInput", data: "echo \"cwd=$(pwd -P)=\"\n" });
	expect(await a.waitText(`cwd=${dir}=`)).toBe(true);
	a.send({ type: "termKill" });
	await a.waitFor((m) => m.type === "termExit");
	a.sock.close();
});

test("a shell that exits on its own reports its exit code, and nothing after it", async () => {
	const a = await connect("dir");
	a.send({ type: "termOpen", cols: 80, rows: 24 });
	await a.waitFor((m) => m.reset);
	a.send({ type: "termInput", data: "exit 7\n" });
	const exit = await a.waitFor((m) => m.type === "termExit");
	expect(exit).toMatchObject({ code: 7 });
	await Bun.sleep(100);
	expect(a.msgs.at(-1)).toBe(exit);
	a.sock.close();
});

test("attaching to a running shell sends output still being batched once, to each client", () => {
	const sent: string[] = [];
	const terms = new TerminalManager({ data: (_id, d) => sent.push(d), exit: () => {} }, ["/bin/sh"]);
	terms.open(dir, 80, 24);
	// Output that arrived but whose batch has not gone out yet.
	const priv = terms as unknown as { shells: Map<string, unknown>; output: (id: string, sh: unknown, text: string) => void };
	priv.output(dir, priv.shells.get(dir), "batched-chunk");
	const scrollback = terms.open(dir, 80, 24);
	// The attached clients got it now; the new one gets it in the scrollback, and no later batch repeats it.
	expect(sent.join("")).toContain("batched-chunk");
	expect(scrollback.split("batched-chunk").length).toBe(2);
	priv.output(dir, priv.shells.get(dir), "next");
	expect(sent.join("").split("batched-chunk").length).toBe(2);
	terms.disposeAll();
});

test("rejects bad sizes and input; input without a shell is ignored", async () => {
	const a = await connect("other");
	for (const m of [{ type: "termOpen", cols: 0, rows: 24 }, { type: "termOpen", cols: 80, rows: 1.5 }, { type: "termOpen", cols: "80", rows: 24 }, { type: "termInput", data: 5 }, { type: "termResize", cols: -1, rows: 5 }]) {
		a.msgs.length = 0;
		a.send(m);
		expect(await a.waitFor((x) => x.type === "rejected")).toBeDefined();
	}
	a.msgs.length = 0;
	a.send({ type: "termInput", data: "x" });
	a.send({ type: "termResize", cols: 80, rows: 24 });
	a.send({ type: "termKill" });
	await Bun.sleep(100);
	expect(a.msgs.some((m) => m.type === "rejected")).toBe(false);
	a.sock.close();
});

/** Whether the pid is alive. */
const alive = (pid: number) => {
	try {
		process.kill(pid, 0);
		return true;
	} catch {
		return false;
	}
};

async function shellPid(a: Awaited<ReturnType<typeof connect>>) {
	a.send({ type: "termOpen", cols: 80, rows: 24 });
	await a.waitFor((m) => m.reset);
	a.send({ type: "termInput", data: "echo pid=$$=\n" });
	for (let i = 0; i < 300 && !/pid=\d+=/.test(a.text()); i++) await Bun.sleep(10);
	return Number(/pid=(\d+)=/.exec(a.text())![1]);
}

test("closing the session kills its shell", async () => {
	const a = await connect("other");
	const pid = await shellPid(a);
	expect(alive(pid)).toBe(true);
	await sessions.close("other");
	for (let i = 0; i < 100 && alive(pid); i++) await Bun.sleep(10);
	expect(alive(pid)).toBe(false);
	a.sock.close();
});

test("sessions in the same directory share one shell, its scrollback and its output", async () => {
	const d = tmpDir();
	sessions.add("share1", () => newSession(d));
	sessions.add("share2", () => newSession(d));
	const a = await connect("share1");
	const b = await connect("share2");
	a.send({ type: "termOpen", cols: 80, rows: 24 });
	await a.waitFor((m) => m.reset);
	a.send({ type: "termInput", data: "echo shared$((20+22)); echo pid=$$=\n" });
	expect(await a.waitText("shared42")).toBe(true);
	b.send({ type: "termOpen", cols: 80, rows: 24 });
	expect((await b.waitFor((m) => m.reset)).data).toContain("shared42");
	// Input through the second session's client is shown to the first one's.
	b.send({ type: "termInput", data: "echo fromb$((1+2)); echo pid=$$=\n" });
	expect(await a.waitText("fromb3")).toBe(true);
	expect(await b.waitText("fromb3")).toBe(true);
	for (let i = 0; i < 300 && !/pid=\d+=\r?\n.*pid=\d+=/s.test(a.text().replaceAll("\r", "")); i++) await Bun.sleep(10);
	const pids = [...a.text().replaceAll("\r", "").matchAll(/pid=(\d+)=\n/g)].map((m) => m[1]);
	expect(pids.length).toBeGreaterThanOrEqual(2);
	expect(new Set(pids).size).toBe(1);
	a.send({ type: "termKill" });
	await a.waitFor((m) => m.type === "termExit");
	await b.waitFor((m) => m.type === "termExit");
	a.sock.close();
	b.sock.close();
	await sessions.close("share1");
	await sessions.close("share2");
});

test("sessions in different directories get different shells", async () => {
	sessions.add("apart1", () => newSession(tmpDir()));
	sessions.add("apart2", () => newSession(tmpDir()));
	const a = await connect("apart1");
	const b = await connect("apart2");
	const pa = await shellPid(a);
	const pb = await shellPid(b);
	expect(pa).not.toBe(pb);
	a.send({ type: "termInput", data: "echo onlya\n" });
	expect(await a.waitText("onlya")).toBe(true);
	await Bun.sleep(100);
	expect(b.text()).not.toContain("onlya");
	for (const c of [a, b]) {
		c.send({ type: "termKill" });
		await c.waitFor((m) => m.type === "termExit");
		c.sock.close();
	}
	await sessions.close("apart1");
	await sessions.close("apart2");
});

test("closing one of two sessions in a directory keeps the shell; closing the last one kills it", async () => {
	const d = tmpDir();
	sessions.add("pair1", () => newSession(d));
	sessions.add("pair2", () => newSession(d));
	const a = await connect("pair1");
	const pid = await shellPid(a);
	await sessions.close("pair2");
	await Bun.sleep(200);
	expect(alive(pid)).toBe(true);
	await sessions.close("pair1");
	for (let i = 0; i < 100 && alive(pid); i++) await Bun.sleep(10);
	expect(alive(pid)).toBe(false);
	a.sock.close();
});

test("isTerminalReply accepts only terminal reports", () => {
	for (const d of ["\x1b]11;rgb:f0f0/eeee/e6e6\x07", "\x1b]10;rgb:0000/0000/0000\x1b\\", "\x1b[12;1R", "\x1b[0n", "\x1b[?1;2c", "\x1b[>0;276;0c", "\x1b[?2004;1$y", "\x1b[8;24;80t", "\x1bP>|xterm.js(5)\x1b\\", "\x1b[12;1R\x1b]11;rgb:1/2/3\x07"]) expect(isTerminalReply(d)).toBe(true);
	for (const d of ["", "ls\n", "\x1b[A", "\x1b[12;1Rls", "a\x1b[12;1R", "\x1b[200~paste\x1b[201~", "\x1b[1;5C", "\x1b]11;rgb:1/2/3\x07x"]) expect(isTerminalReply(d)).toBe(false);
});

test("terminal replies from a socket other than the responder are dropped", async () => {
	const d = tmpDir();
	sessions.add("resp1", () => newSession(d));
	const a = await connect("resp1");
	const b = await connect("resp1");
	a.send({ type: "termOpen", cols: 80, rows: 24 });
	b.send({ type: "termOpen", cols: 80, rows: 24 });
	await b.waitFor((m) => m.type === "termData" && m.reset);
	a.send({ type: "termInput", data: "cat -v\n" }); // real input makes a the responder
	await Bun.sleep(100);
	b.send({ type: "termInput", data: "\x1b[1;1R" });
	await Bun.sleep(100);
	a.send({ type: "termInput", data: "\x1b[2;2R" });
	expect(await a.waitText("^[[2;2R")).toBe(true);
	expect(a.text()).not.toContain("^[[1;1R");
	b.send({ type: "termInput", data: "x\n" }); // real input from b passes and makes it the responder
	expect(await a.waitText("x")).toBe(true);
	a.send({ type: "termInput", data: "\x1b[3;3R" });
	await Bun.sleep(100);
	b.send({ type: "termInput", data: "\x1b[4;4R" });
	expect(await b.waitText("^[[4;4R")).toBe(true);
	expect(b.text()).not.toContain("^[[3;3R");
	b.sock.close(); // a gone responder no longer blocks the others
	await Bun.sleep(100);
	a.send({ type: "termInput", data: "\x1b[5;5R" });
	expect(await a.waitText("^[[5;5R")).toBe(true);
	a.send({ type: "termKill" });
	await a.waitFor((m) => m.type === "termExit");
	a.sock.close();
	await sessions.close("resp1");
});

test("when the responder leaves, the first remaining socket to reply takes over and the others stay quiet", async () => {
	const d = tmpDir();
	sessions.add("resp3", () => newSession(d));
	const a = await connect("resp3");
	const b = await connect("resp3");
	const c = await connect("resp3");
	for (const s of [a, b, c]) s.send({ type: "termOpen", cols: 80, rows: 24 });
	await c.waitFor((m) => m.type === "termData" && m.reset);
	c.send({ type: "termInput", data: "cat -v\n" }); // c is the responder
	await Bun.sleep(100);
	c.send({ type: "termDetach" });
	await Bun.sleep(100);
	a.send({ type: "termInput", data: "\x1b[1;1R" }); // no responder: a's reply passes and a takes over
	await Bun.sleep(100);
	b.send({ type: "termInput", data: "\x1b[2;2R" });
	await Bun.sleep(100);
	a.send({ type: "termInput", data: "\x1b[3;3R" });
	expect(await a.waitText("^[[3;3R")).toBe(true);
	expect(a.text()).toContain("^[[1;1R");
	expect(a.text()).not.toContain("^[[2;2R");
	a.send({ type: "termKill" });
	await a.waitFor((m) => m.type === "termExit");
	for (const s of [a, b, c]) s.sock.close();
	await sessions.close("resp3");
});

test("server.stop kills the shells", async () => {
	const a = await connect("main");
	const pid = await shellPid(a);
	expect(alive(pid)).toBe(true);
	server.stop();
	for (let i = 0; i < 100 && alive(pid); i++) await Bun.sleep(10);
	expect(alive(pid)).toBe(false);
});

