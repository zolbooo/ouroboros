import { describe, expect, test } from "bun:test";
import { ReplayGate } from "../../src/web/replayGate.ts";

/** A fake xterm: write() queues, flush() parses in FIFO order and emits a reply per query in the data, like onData. */
function fake(gate: ReplayGate) {
	const queue: { data: string; cb?: () => void }[] = [];
	const forwarded: string[] = [];
	return {
		forwarded,
		write: (data: string, cb?: () => void) => void queue.push({ data, cb }),
		flush() {
			for (const w of queue.splice(0)) {
				if (w.data.includes("\x1b[6n") && !gate.replaying) forwarded.push("\x1b[1;1R");
				if (w.data.includes("\x1b]11;?") && !gate.replaying) forwarded.push("\x1b]11;rgb:f0f0/eeee/e6e6\x1b\\");
				w.cb?.();
			}
		},
	};
}

describe("ReplayGate", () => {
	test("suppresses replies emitted while a replay is parsed, not those after", () => {
		const gate = new ReplayGate();
		const t = fake(gate);
		let done = 0;
		gate.replay(t, "\x1b]11;?\x07\x1b[6n", () => done++);
		expect(gate.replaying).toBe(false); // not parsing yet
		t.flush();
		expect(t.forwarded).toEqual([]);
		expect(done).toBe(1);
		expect(gate.replaying).toBe(false);
		t.write("\x1b[6n");
		t.flush();
		expect(t.forwarded).toEqual(["\x1b[1;1R"]);
	});

	test("live output queued before the replay still gets its reply answered", () => {
		const gate = new ReplayGate();
		const t = fake(gate);
		t.write("\x1b[6n");
		gate.replay(t, "\x1b[6n", () => {});
		t.write("\x1b[6n");
		t.flush();
		expect(t.forwarded).toHaveLength(2);
	});

	test("overlapping replays keep gating until the last one is parsed", () => {
		const gate = new ReplayGate();
		const seen: boolean[] = [];
		const queue: (() => void)[] = [];
		const t = { write: (_: string, cb?: () => void) => void (cb && queue.push(cb)) };
		gate.replay(t, "a", () => {});
		gate.replay(t, "b", () => {});
		// start1, data1, start2, data2
		queue[0]?.();
		seen.push(gate.replaying);
		queue[1]?.();
		seen.push(gate.replaying);
		queue[2]?.();
		seen.push(gate.replaying);
		queue[3]?.();
		seen.push(gate.replaying);
		expect(seen).toEqual([true, false, true, false]);
	});

	test("a replay still queued at a reset stays gated but doesn't report done", () => {
		const gate = new ReplayGate();
		const t = fake(gate);
		const done: string[] = [];
		gate.replay(t, "\x1b]11;?\x07\x1b[6n", () => done.push("old"));
		gate.reset();
		gate.replay(t, "\x1b[6n", () => done.push("new"));
		t.flush();
		expect(t.forwarded).toEqual([]);
		expect(done).toEqual(["new"]);
		expect(gate.replaying).toBe(false);
	});

	test("a reset mid-replay keeps gating until that replay is parsed", () => {
		const gate = new ReplayGate();
		const queue: (() => void)[] = [];
		const t = { write: (_: string, cb?: () => void) => void (cb && queue.push(cb)) };
		gate.replay(t, "a", () => {});
		queue[0]?.();
		gate.reset();
		expect(gate.replaying).toBe(true);
		queue[1]?.();
		expect(gate.replaying).toBe(false);
	});
});
