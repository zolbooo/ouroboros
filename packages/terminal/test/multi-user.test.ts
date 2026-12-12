import { expect, test } from "bun:test";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Session, SessionManager, startServer, type BackendKind } from "@get-ouroboros/ouroboros-server";
import { randomLocalhost } from "@get-ouroboros/ouroboros-server/server";
import { FakeBackend } from "../../server/test/fake-backend.ts";
import { terminalExtension } from "../src/server.ts";

const newSession = (cwd = "/tmp") =>
	new Session({
		create: (kind, o) => new FakeBackend(kind, o.role, o.model, o.effort, [], o),
		parseSpec: (s) => ({ kind: s.split(":")[0] as BackendKind, model: s.split(":")[1]! }),
		cwd,
		builder: { spec: "claude:opus" },
		simplifier: { spec: "agy:gemini" },
		rounds: 1,
	});

const managerWith = (build: (cwd: string) => Session = (cwd) => newSession(cwd)) => {
	let n = 0;
	return { manager: new SessionManager((_id, _peers, cwd) => build(cwd ?? "/tmp"), () => `x${++n}`) };
};

const launch = (opts: Partial<Parameters<typeof startServer>[0]> & { sessions: SessionManager }) => {
	const srv = startServer({ port: 0, host: randomLocalhost(), authenticate: (req) => req.headers.get("x-user") ?? undefined, ...opts });
	const origin = `http://${srv.host}:${srv.port}`;
	const open = async (user: string, sessionId?: string) => {
		const sock = new WebSocket(`ws://${srv.host}:${srv.port}/ws${sessionId ? `?session=${sessionId}` : ""}`, { headers: { Origin: origin, "x-user": user } } as unknown as string[]);
		const msgs: any[] = [];
		const text = () => msgs.filter((m) => m.type === "termData").map((m) => m.data).join("");
		const waitFor = async (pred: (m: any) => boolean) => {
			for (let i = 0; i < 300 && !msgs.some(pred); i++) await Bun.sleep(10);
			return msgs.find(pred);
		};
		const waitText = async (t: string) => {
			for (let i = 0; i < 300 && !text().includes(t); i++) await Bun.sleep(10);
			return text().includes(t);
		};
		sock.onmessage = (m) => msgs.push(JSON.parse(String(m.data)));
		await new Promise((r) => (sock.onopen = r));
		return { sock, msgs, waitFor, waitText, text, send: (m: object) => sock.send(JSON.stringify(m)) };
	};
		return { srv, origin, open };
};

test("terminals are per user: separate shells in one cwd, and closing disposes only the owner's", async () => {
	const other = realpathSync(mkdtempSync(join(tmpdir(), "ouro-multi-term-")));
	try {
		const { manager: m } = managerWith((cwd) => newSession(cwd));
		const a1 = m.create(undefined, "alice");
		const a2 = m.add("alice-other", undefined, other, undefined, "alice");
		const b1 = m.create(undefined, "bob");
		const t = launch({ sessions: m, extensions: [terminalExtension({ shell: ["/bin/sh"] })] });
		try {
			const a = await t.open("alice", a1.id);
			const b = await t.open("bob", b1.id);
			a.send({ type: "termOpen", cols: 80, rows: 24 });
			b.send({ type: "termOpen", cols: 80, rows: 24 });
			await a.waitFor((x) => x.type === "termData" && x.reset);
			await b.waitFor((x) => x.type === "termData" && x.reset);
			a.send({ type: "termInput", data: "echo amark$((20+22))\n" });
			b.send({ type: "termInput", data: "echo bmark$((20+23))\n" });
			expect(await a.waitText("amark42")).toBe(true);
			expect(await b.waitText("bmark43")).toBe(true);
			expect(a.text()).not.toContain("bmark43");
			expect(b.text()).not.toContain("amark42");
			// alice closes her only session in /tmp (she keeps one elsewhere): her shell goes, bob's stays
			a.send({ type: "closeSession", id: a1.id });
			await a.waitFor((x) => x.type === "sessions" && x.sessions.length === 1);
			expect(m.list("alice").map((s) => s.id)).toEqual([a2.id]);
			b.send({ type: "termInput", data: "echo bagain$((20+24))\n" });
			expect(await b.waitText("bagain44")).toBe(true);
			const a3 = await t.open("alice", a2.id);
			a3.send({ type: "newSession" });
			const { id } = await a3.waitFor((x) => x.type === "sessionCreated");
			const a4 = await t.open("alice", id);
			a4.send({ type: "termOpen", cols: 80, rows: 24 });
			const replay = await a4.waitFor((x) => x.type === "termData" && x.reset);
			expect(replay.data).not.toContain("amark42");
			// bob's shell still has its history
			const b2 = await t.open("bob", b1.id);
			b2.send({ type: "termOpen", cols: 80, rows: 24 });
			expect((await b2.waitFor((x) => x.type === "termData" && x.reset)).data).toContain("bmark43");
			for (const c of [a, b, a3, a4, b2]) c.sock.close();
		} finally {
			t.srv.stop();
		}
	} finally {
		rmSync(other, { recursive: true, force: true });
	}
});
