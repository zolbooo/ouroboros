// Replayed scrollback can hold terminal queries (OSC 11 background, CSI 6n cursor position) that xterm answers through onData. Those replies would
// go to the live shell as typed input, so input is dropped while a replay is being parsed.

export type Writer = { write(data: string, callback?: () => void): void };

export class ReplayGate {
	private pending = 0;
	// Bumped by reset(), so a replay queued before it doesn't report done for the attach after it.
	private epoch = 0;

	/** True while xterm is parsing replayed output: drop what it emits through onData. */
	get replaying(): boolean {
		return this.pending > 0;
	}

	/** Writes replayed output. Writes are parsed in FIFO order, so the empty write marks the moment the replay starts parsing.
	 *  term.reset() doesn't drop queued writes, so every replay's callbacks run and the counter always comes back down. */
	replay(term: Writer, data: string, done: () => void): void {
		const epoch = this.epoch;
		term.write("", () => this.pending++);
		term.write(data, () => {
			this.pending--;
			if (epoch === this.epoch) done();
		});
	}

	/** The terminal was reset: replays still queued stay gated while they're parsed, but no longer report done. */
	reset(): void {
		this.epoch++;
	}
}
