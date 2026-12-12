import { describe, expect, test } from "bun:test";
import { LocalEcho, MAX_QUEUE, PREDICTION_TTL, visibleText } from "../../src/web/localEcho.ts";

const on = (now = 0) => ({ online: true, normalBuffer: true, session: "A", now });
const off = { online: false, normalBuffer: true, session: "A", now: 0 };
const offIn = (session: string) => ({ ...off, session });
/** Delivers output as xterm's write callback would. */
const recv = (e: LocalEcho, data: string, at = 0) => e.receive(data, at)();
const pending = (e: LocalEcho, online = false) => e.view(online).pending;
/** Pending text regardless of the threshold: offline always shows. */
const shown = (e: LocalEcho) => pending(e, false);

describe("visibleText", () => {
	test("strips CSI, OSC (BEL and ST), other ESC and control chars", () => {
		expect(visibleText("\x1b[31mred\x1b[0m")).toBe("red");
		expect(visibleText("\x1b[?2004hx")).toBe("x");
		expect(visibleText("\x1b]0;title\x07a")).toBe("a");
		expect(visibleText("\x1b]0;title\x1b\\a")).toBe("a");
		expect(visibleText("\x1b=a\x1b7b")).toBe("ab");
		expect(visibleText("a\r\nb\tc\x07")).toBe("abc");
		expect(visibleText("\b \b")).toBe(" ");
	});
});

describe("prediction", () => {
	test("printable input is predicted, sent, and confirmed by its echo", () => {
		const e = new LocalEcho();
		expect(e.input("a", on(10))).toEqual({ send: "a" });
		expect(e.input("b", on(11))).toEqual({ send: "b" });
		expect(shown(e)).toBe("ab");
		expect(recv(e, "a", 50)).toBe(true);
		expect(shown(e)).toBe("b");
		expect(recv(e, "b", 60)).toBe(true);
		expect(shown(e)).toBe("");
		expect(recv(e, "x", 70)).toBe(false);
	});
	test("a mismatch clears", () => {
		const e = new LocalEcho();
		e.input("ab", on());
		expect(recv(e, "x", 5)).toBe(true);
		expect(shown(e)).toBe("");
	});
	test("control chars, escapes, wide chars and the alternate buffer clear but still send", () => {
		for (const data of ["\r", "\x03", "\x1b[A", "中", "\x1b"]) {
			const e = new LocalEcho();
			e.input("ab", on());
			expect(e.input(data, on())).toEqual({ send: data });
			expect(shown(e)).toBe("");
		}
		const e = new LocalEcho();
		e.input("ab", on());
		expect(e.input("c", { ...on(), normalBuffer: false })).toEqual({ send: "c" });
		expect(shown(e)).toBe("");
	});
	test("too much pending clears", () => {
		const e = new LocalEcho();
		e.input("a".repeat(150), on());
		e.input("a".repeat(60), on());
		expect(shown(e)).toBe("");
	});
	test("a reset between receive and commit makes the commit a no-op", () => {
		const e = new LocalEcho();
		e.input("a", on(0));
		const commit = e.receive("a", 100);
		e.reset();
		e.input("a", on(0));
		expect(commit()).toBe(false);
		expect(shown(e)).toBe("a");
		expect(e.view(true).latency).toBeUndefined();
	});
	test("view shows only offline or above the latency threshold", () => {
		const e = new LocalEcho();
		expect(e.view(false)).toEqual({ pending: "", latency: undefined });
		e.input("a", on(0));
		expect(e.view(true).pending).toBe("");
		expect(e.view(false).pending).toBe("a");
		recv(e, "a", 100.4);
		e.input("b", on(0));
		expect(e.view(true)).toEqual({ pending: "b", latency: 100 });
		e.reconnect("A", true);
		e.input("b", on(0));
		expect(e.view(true)).toEqual({ pending: "", latency: undefined });
	});
});

describe("Backspace", () => {
	test("online it clears, and its echo does not confirm a later Space", () => {
		const e = new LocalEcho();
		e.input("a", on());
		e.input("b", on());
		expect(e.input("\x7f", on())).toEqual({ send: "\x7f" });
		expect(shown(e)).toBe("");
		// The cursor's place is unknown until the shell answers: a Space typed now is not predicted.
		e.input(" ", on());
		expect(shown(e)).toBe("");
		recv(e, "ab\b \b", 5);
		expect(shown(e)).toBe("");
		e.input("c", on());
		expect(shown(e)).toBe("c");
	});
	test("a split echo does not falsely confirm a later Space", () => {
		const e = new LocalEcho();
		e.input("a", on(0));
		e.input("\x7f", on(1));
		recv(e, "a", 50);
		e.input(" ", on(60));
		expect(shown(e)).toBe(" ");
		expect(recv(e, "\b \b", 70)).toBe(true);
		expect(shown(e)).toBe("");
		expect(e.view(true).latency).toBeUndefined();
		// No sample was taken: the next one is the first.
		e.input("x", on(100));
		recv(e, "x", 200);
		e.input("y", on(300));
		expect(e.view(true).latency).toBe(100);
	});
	test("a backspace echo with nothing pending changes nothing", () => {
		const e = new LocalEcho();
		expect(recv(e, "\b \b", 1)).toBe(false);
	});
	test("online Enter pauses predictions until output arrives; offline it doesn't", () => {
		const e = new LocalEcho();
		e.input("\r", on());
		e.input("l", on());
		expect(shown(e)).toBe("");
		recv(e, "\r\n$ ", 5);
		e.input("l", on());
		expect(shown(e)).toBe("l");
		const o = new LocalEcho();
		o.input("\r", off);
		o.input("l", off);
		expect(shown(o)).toBe("l");
	});
	test("awaitingOutput does not block offline input after the socket drops", () => {
		const e = new LocalEcho();
		e.input("\x7f", on());
		e.input("a", off);
		expect(shown(e)).toBe("a");
		expect(e.input("\x7f", off)).toEqual({});
		expect(shown(e)).toBe("");
		// Offline Backspace popped the queued "a" rather than queueing a Backspace.
		expect(e.reconnect("A", true)).toBe("");
	});
	test("awaitingOutput is cleared by reset, clear and reconnect", () => {
		for (const clearIt of [(e: LocalEcho) => e.reset(), (e: LocalEcho) => e.clear(), (e: LocalEcho) => e.reconnect("A", true)]) {
			const e = new LocalEcho();
			e.input("\r", on());
			clearIt(e);
			e.input("a", on());
			expect(shown(e)).toBe("a");
		}
	});
	test("online with nothing pending sends Backspace", () => {
		const e = new LocalEcho();
		expect(e.input("\x7f", on())).toEqual({ send: "\x7f" });
	});
	test("offline it pops from pending and the queue", () => {
		const e = new LocalEcho();
		e.input("a", off);
		e.input("b", off);
		expect(e.input("\x7f", off)).toEqual({});
		expect(shown(e)).toBe("a");
		expect(e.reconnect("A", true)).toBe("a");
	});
	test("offline with nothing to pop it clears and queues Backspace", () => {
		const e = new LocalEcho();
		expect(e.input("\x7f", off)).toEqual({});
		expect(e.reconnect("A", true)).toBe("\x7f");
		e.input("a", off);
		e.input("\x7f", off);
		e.input("\x7f", off);
		expect(shown(e)).toBe("");
		expect(e.reconnect("A", true)).toBe("\x7f");
	});
	test("offline Backspace does not pop an online-sent prediction", () => {
		const e = new LocalEcho();
		e.input("a", on(0));
		e.input("b", off);
		e.input("\x7f", off);
		expect(shown(e)).toBe("a");
		e.input("\x7f", off);
		expect(shown(e)).toBe("");
		expect(e.reconnect("A", true)).toBe("\x7f");
	});
});

describe("offline queue", () => {
	test("input is queued, not sent, and reconnect returns it once", () => {
		const e = new LocalEcho();
		expect(e.input("hi", off)).toEqual({});
		expect(shown(e)).toBe("hi");
		expect(e.reconnect("A", true)).toBe("hi");
		expect(e.reconnect("A", true)).toBe("");
	});
	test("capped at 8 KB", () => {
		const e = new LocalEcho();
		for (let i = 0; i < 100; i++) e.input("x".repeat(100), off);
		expect(e.reconnect("A", true).length).toBe(MAX_QUEUE);
	});
	test("a full queue predicts nothing more, and Backspace only pops what was itself queued", () => {
		const e = new LocalEcho();
		e.input("x".repeat(MAX_QUEUE - 2), off);
		e.input("ab", off);
		e.input("cd", off);
		expect(shown(e)).toBe("ab");
		e.input("\x7f", off);
		e.input("\x7f", off);
		expect(shown(e)).toBe("");
		// Nothing pending now: Backspace cannot eat the earlier payload, it is queued instead.
		e.input("\x7f", off);
		const q = e.reconnect("A", true);
		expect(q.length).toBe(MAX_QUEUE - 2 + 1);
		expect(q.endsWith("x\x7f")).toBe(true);
	});
	test("a partly fitting input predicts and queues only what fits", () => {
		const e = new LocalEcho();
		e.input("x".repeat(MAX_QUEUE - 2), off);
		e.reset();
		e.input("abcd", off);
		expect(shown(e)).toBe("ab");
		expect(e.reconnect("A", true).endsWith("xab")).toBe(true);
	});
	test("clear empties everything; a closed panel queues nothing", () => {
		const e = new LocalEcho();
		e.input("a", off);
		e.clear();
		expect(shown(e)).toBe("");
		expect(e.reconnect("A", true)).toBe("");
		e.input("a", { ...off, open: false });
		expect(shown(e)).toBe("");
		expect(e.reconnect("A", true)).toBe("");
	});
	test("reconnect sends nothing when the panel is closed or the session differs, and always drops predictions", () => {
		const e = new LocalEcho();
		e.input("a", off);
		expect(e.reconnect("A", false)).toBe("");
		e.input("a", off);
		expect(e.reconnect("B", true)).toBe("");
		e.input("a", off);
		expect(e.reconnect("A", true)).toBe("a");
		expect(shown(e)).toBe("");
	});
	test("offline input across a session switch does not merge into the first queue", () => {
		const e = new LocalEcho();
		e.input("foo", offIn("A"));
		e.input("bar", offIn("B"));
		expect(shown(e)).toBe("bar");
		expect(e.reconnect("A", true)).toBe("");
		e.input("foo", offIn("A"));
		e.input("bar", offIn("B"));
		expect(e.reconnect("B", true)).toBe("bar");
	});
});

describe("latency", () => {
	test("one sample per confirm chunk, using the last character's time", () => {
		const e = new LocalEcho();
		e.input("a", on(0));
		recv(e, "a", 100);
		expect(e.view(true).latency).toBe(100);
		for (let i = 0; i < 15; i++) e.input("x", on(1000 + i));
		recv(e, "x".repeat(15), 1114);
		expect(e.view(true).latency).toBe(100);
		for (let i = 0; i < 15; i++) e.input("y", on(2000 + i * 10));
		recv(e, "y".repeat(15), 2290);
		// Last char sent at 2140: sample 150, one step: 100 + 0.3 * 50.
		expect(e.view(true).latency).toBe(115);
	});
	test("offline-queued chars produce no sample", () => {
		const e = new LocalEcho();
		e.input("ab", off);
		recv(e, "ab", 500);
		expect(e.view(true).latency).toBeUndefined();
	});
	test("reconnect and clear reset the latency", () => {
		for (const f of [(e: LocalEcho) => e.reconnect("A", true), (e: LocalEcho) => e.clear()]) {
			const e = new LocalEcho();
			e.input("a", on(0));
			recv(e, "a", 80);
			expect(e.view(true).latency).toBe(80);
			f(e);
			expect(e.view(true).latency).toBeUndefined();
		}
	});
});

describe("expire", () => {
	test("drops online predictions older than the TTL, keeps offline ones", () => {
		const e = new LocalEcho();
		e.input("a", on(0));
		expect(e.expire(PREDICTION_TTL - 1)).toBe(false);
		expect(shown(e)).toBe("a");
		expect(e.expire(PREDICTION_TTL)).toBe(true);
		expect(shown(e)).toBe("");
		e.input("b", off);
		expect(e.expire(PREDICTION_TTL * 10)).toBe(false);
		expect(shown(e)).toBe("b");
	});
});
