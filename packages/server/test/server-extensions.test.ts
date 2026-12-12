import { expect, test } from "bun:test";
import { randomLocalhost, startServer, type ExtensionClient, type ExtensionHandlers } from "../src/server.ts";
import { Session } from "../src/session.ts";
import { SessionManager } from "../src/sessions.ts";
import type { BackendKind } from "@get-ouroboros/ouroboros-protocol/types";
import { FakeBackend } from "./fake-backend.ts";

const newSession = (cwd = "/tmp") =>
	new Session({
		create: (kind, o) => new FakeBackend(kind, o.role, o.model, o.effort, [], o),
		parseSpec: (s) => ({ kind: s.split(":")[0] as BackendKind, model: s.split(":")[1]! }),
		cwd,
		builder: { spec: "claude:opus" },
		simplifier: { spec: "agy:gemini" },
		rounds: 1,
	});

const launch = (handlers: ExtensionHandlers, extra: Partial<Parameters<typeof startServer>[0]> = {}) => {
	const sessions = new SessionManager();
	sessions.add("main", () => newSession());
	const srv = startServer({ sessions, port: 0, host: randomLocalhost(), extensions: [() => handlers], ...extra });
	const open = async () => {
		const sock = new WebSocket(`ws://${srv.host}:${srv.port}/ws?token=${srv.token}`, { headers: { Origin: `http://${srv.host}:${srv.port}` } } as unknown as string[]);
		const msgs: any[] = [];
		sock.onmessage = (m) => msgs.push(JSON.parse(String(m.data)));
		await new Promise((r) => (sock.onopen = r));
		const waitFor = async (pred: (m: any) => boolean) => {
			for (let i = 0; i < 300 && !msgs.some(pred); i++) await Bun.sleep(10);
			return msgs.find(pred);
		};
		return { sock, msgs, waitFor, send: (m: object) => sock.send(JSON.stringify(m)) };
	};
	return { srv, sessions, open };
};

test("an extension gets unknown messages in order, before onMessage, and replies with the request id", async () => {
	const seen: string[] = [];
	const clients = new Set<ExtensionClient>();
	const t = launch({
		onMessage(m, c) {
			clients.add(c);
			if (m.type === "xping") {
				seen.push(`ext:${m.n}`);
				c.reply({ type: "xpong", sessionId: c.sessionId });
				return true;
			}
			if (m.type === "xboom") throw new Error("boom");
			return false;
		},
	}, { onMessage: (m) => (seen.push(`app:${m.type}`), m.type === "app") });
	try {
		const c = await t.open();
		for (let n = 0; n < 3; n++) c.send({ type: "xping", n, id: `r${n}` });
		c.send({ type: "app" });
		c.send({ type: "xboom", id: "b" });
		const pong = await c.waitFor((m) => m.type === "xpong" && m.id === "r2");
		expect(pong.sessionId).toBe("main");
		expect((await c.waitFor((m) => m.type === "rejected" && m.id === "b")).message).toBe("boom");
		expect(seen).toEqual(["ext:0", "ext:1", "ext:2", "app:app"]);
		expect(clients.size).toBe(1);
		c.sock.close();
	} finally {
		t.srv.stop();
	}
});

test("without extensions a term message is an unknown type", async () => {
	const t = launch({});
	const bare = startServer({ sessions: t.sessions, port: 0, host: randomLocalhost(), token: "s" });
	try {
		const sock = new WebSocket(`ws://${bare.host}:${bare.port}/ws?token=s`, { headers: { Origin: `http://${bare.host}:${bare.port}` } } as unknown as string[]);
		const msgs: any[] = [];
		sock.onmessage = (m) => msgs.push(JSON.parse(String(m.data)));
		await new Promise((r) => (sock.onopen = r));
		sock.send(JSON.stringify({ type: "termOpen", cols: 80, rows: 24 }));
		for (let i = 0; i < 300 && !msgs.some((m) => m.type === "rejected"); i++) await Bun.sleep(10);
		expect(msgs.find((m) => m.type === "rejected").message).toContain('Unknown message type "termOpen"');
		sock.close();
	} finally {
		bare.stop();
		t.srv.stop();
	}
});

const wait = async (pred: () => boolean) => {
	for (let i = 0; i < 300 && !pred(); i++) await Bun.sleep(10);
};

test("connect, disconnect, topics, session removal and stop reach the extension", async () => {
	const log: string[] = [];
	let host!: { publish(t: string, m: unknown): void };
	const sessions = new SessionManager();
	sessions.add("main", () => newSession());
	const other = sessions.add("other", () => newSession("/var"));
	const srv = startServer({
		sessions,
		port: 0,
		host: randomLocalhost(),
		token: "s",
		extensions: [(h) => {
			host = h;
			return {
				onConnect: (c) => {
					log.push("connect");
					c.subscribe("t");
					c.send({ type: "hello" });
				},
				onDisconnect: () => void log.push("disconnect"),
				onSessionRemoved: (e) => void log.push(`removed:${e.id}:${e.cwd}:${e.owner}`),
				stop: () => void log.push("stop"),
			};
		}],
	});
	const sock = new WebSocket(`ws://${srv.host}:${srv.port}/ws?token=s`, { headers: { Origin: `http://${srv.host}:${srv.port}` } } as unknown as string[]);
	const msgs: any[] = [];
	sock.onmessage = (m) => msgs.push(JSON.parse(String(m.data)));
	await new Promise((r) => (sock.onopen = r));
	await wait(() => msgs.some((m) => m.type === "hello"));
	host.publish("t", { type: "topical" });
	host.publish("nobody", { type: "unheard" });
	await wait(() => msgs.some((m) => m.type === "topical"));
	expect(msgs.some((m) => m.type === "unheard")).toBe(false);
	await sessions.close(other.id);
	expect(log).toContain("removed:other:/var:undefined");
	sock.close();
	await wait(() => log.includes("disconnect"));
	srv.stop();
	expect(log).toEqual(["connect", "removed:other:/var:undefined", "disconnect", "stop"]);
});
