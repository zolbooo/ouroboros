// Predictive local echo, as a pure state machine: typed printable characters are predicted until the shell's echo
// confirms them. No DOM, xterm, clock or connection state in here; callers pass time and online state in.

/** Predictions only render above this smoothed latency (or while offline). */
const LATENCY_THRESHOLD = 60;
const EWMA = 0.3;
const MAX_PENDING = 200;
/** Online predictions the shell hasn't echoed after this long are dropped. */
export const PREDICTION_TTL = 3000;
/** Input typed while the socket is down, sent after the reconnect. */
export const MAX_QUEUE = 8 * 1024;

/** Strips escape sequences and control characters, leaving the text a shell echo would show. */
export const visibleText = (text: string) =>
	text
		// oxlint-disable-next-line no-control-regex
		.replace(/\x1b\[[0-9;?<=> ]*[@-~]|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)|\x1b[\s\S]/g, "")
		// oxlint-disable-next-line no-control-regex
		.replace(/[\x00-\x1f\x7f]/g, "");

export interface InputContext {
	online: boolean;
	/** False in the alternate screen (full-screen apps), where nothing is predicted. */
	normalBuffer: boolean;
	/** Whether the panel is open; offline input is only queued then. Default true. */
	open?: boolean;
	/** The session the input is typed in; offline input is only replayed into the session it was typed in. */
	session: string | undefined;
	now: number;
}

export class LocalEcho {
	private pendingText = "";
	/** The time each pending character was sent, or -1 when it was queued offline (not a latency sample). */
	private sentAt: number[] = [];
	private smoothed = 0;
	private queue = "";
	/** The session the queued input was typed in. */
	private queueSession: string | undefined;
	private gen = 0;
	/** An online control key (Enter, Backspace, arrows…) moved the cursor somewhere only the shell knows: nothing is
	 *  predicted from online input until its output arrives. */
	private awaitingOutput = false;

	/** What to draw, and the latency to label when it is over the threshold. Predictions only show while offline or
	 *  when the smoothed latency is over the threshold. */
	view(online: boolean): { pending: string; latency?: number } {
		const slow = this.smoothed > LATENCY_THRESHOLD;
		return {
			pending: !online || slow ? this.pendingText : "",
			latency: slow ? Math.round(this.smoothed) : undefined,
		};
	}

	/** Drops all predictions (and the wait for output). */
	reset() {
		this.gen++;
		this.pendingText = "";
		this.sentAt = [];
		this.awaitingOutput = false;
	}

	/** The panel closed: drops predictions, the offline queue and the latency. */
	clear() {
		this.reset();
		this.queue = "";
		this.queueSession = undefined;
		this.smoothed = 0;
	}

	/** The socket reconnected: returns the queued input to send now (none if it was typed in another session or the
	 *  panel is closed). Predictions and latency are dropped either way: the server replays the screen. */
	reconnect(session: string | undefined, open: boolean) {
		const q = this.queue;
		const typedIn = this.queueSession;
		this.queue = "";
		this.queueSession = undefined;
		this.smoothed = 0;
		this.reset();
		return open && typedIn === session ? q : "";
	}

	/** Handles typed input: records a prediction (or drops them) and says what to send now; offline it is queued. */
	input(data: string, { online, normalBuffer, open = true, session, now }: InputContext): { send?: string } {
		if (online) {
			this.predict(data, normalBuffer, now);
			return { send: data };
		}
		if (!open) {
			this.reset();
			return {};
		}
		if (this.queue !== "" && this.queueSession !== session) {
			// Typed in another session: that input and its predictions don't belong here.
			this.queue = "";
			this.reset();
		}
		this.queueSession = session;
		if (
			data === "\x7f" &&
			normalBuffer &&
			this.pendingText &&
			this.sentAt[this.sentAt.length - 1] === -1 &&
			this.queue.endsWith(this.pendingText.slice(-1))
		) {
			// Never sent, so erase it from the queue instead of sending a Backspace.
			this.pendingText = this.pendingText.slice(0, -1);
			this.sentAt.pop();
			this.queue = this.queue.slice(0, -1);
			return {};
		}
		const part = data.slice(0, MAX_QUEUE - this.queue.length);
		if (!part) return {};
		this.predict(part, normalBuffer, -1);
		this.queue += part;
		return {};
	}

	private predict(data: string, normalBuffer: boolean, t: number) {
		// Control characters (Backspace included: the shell echoes it), escape sequences and wide characters (two
		// cells) end predicting.
		if (!normalBuffer || ![...data].every((ch) => ch >= " " && ch !== "\x7f" && ch.codePointAt(0)! < 0x1100)) {
			this.reset();
			// Offline the cursor won't move either, so predicting can go on.
			if (t >= 0) this.awaitingOutput = true;
			return;
		}
		if (t >= 0 && this.awaitingOutput) return;
		if (this.pendingText.length + data.length > MAX_PENDING) return this.reset();
		this.pendingText += data;
		for (let i = 0; i < data.length; i++) this.sentAt.push(t);
	}

	/** Captures the current generation for output that is about to be written; the returned commit confirms it against
	 *  the predictions unless a reset happened meanwhile, and returns whether the predictions changed. */
	receive(data: string, receivedAt: number): () => boolean {
		const gen = this.gen;
		return () => gen === this.gen && this.confirm(data, receivedAt);
	}

	/** Matches the shell's output against the predictions: echoed characters are confirmed, anything else cancels
	 *  them. Takes at most one latency sample per call. Returns whether the predictions changed. */
	private confirm(data: string, receivedAt: number) {
		this.awaitingOutput = false;
		if (!this.pendingText) return false;
		if (data.includes("\b")) {
			// A cursor move (an erase's echo): what it deletes or overwrites is unknowable here.
			this.reset();
			return true;
		}
		let last = -1;
		let mismatch = false;
		let changed = false;
		for (const ch of visibleText(data)) {
			if (!this.pendingText) break;
			if (ch !== this.pendingText[0]) {
				mismatch = true;
				break;
			}
			this.pendingText = this.pendingText.slice(1);
			const t = this.sentAt.shift()!;
			changed = true;
			if (t >= 0) last = t;
		}
		if (last >= 0) {
			const d = receivedAt - last;
			this.smoothed = this.smoothed === 0 ? d : this.smoothed + EWMA * (d - this.smoothed);
		}
		if (mismatch) {
			this.reset();
			return true;
		}
		return changed;
	}

	/** Drops online predictions the shell never echoed. Returns whether it did. */
	expire(now: number) {
		if (!this.pendingText || this.sentAt[0]! < 0 || now - this.sentAt[0]! < PREDICTION_TTL) return false;
		this.reset();
		return true;
	}
}
