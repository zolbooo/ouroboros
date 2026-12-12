// Per-directory terminal: one login shell in a PTY per working directory (shared by the sessions in it), started on first use and kept across client reconnects.

import { existsSync } from "node:fs";

/** Scrollback kept for replay to a client that (re)attaches. */
const SCROLLBACK_BYTES = 256 * 1024;
const MAX_INPUT = 1024 * 1024;
const MIN_SIZE = 2;
const MAX_SIZE = 1000;
/** Output chunks arriving within this window go out as one message. */
const FLUSH_MS = 5;

/** The shell to run: $SHELL, else zsh, else sh. -l so it reads the user's profile like a terminal app would. */
const defaultShell = () => [[process.env.SHELL, "/bin/zsh", "/bin/sh"].find((s) => s && existsSync(s)) ?? "/bin/sh", "-l"];

/** A positive integer size, clamped to a sane range. */
function size(v: unknown, what: string) {
	if (typeof v !== "number" || !Number.isInteger(v) || v < 1) throw new Error(`${what} must be a positive integer.`);
	return Math.min(MAX_SIZE, Math.max(MIN_SIZE, v));
}

interface Shell {
	proc: Bun.Subprocess;
	term: Bun.Terminal;
	decoder: TextDecoder;
	scrollback: string;
	/** Output decoded but not yet sent. */
	pending: string;
	timer?: ReturnType<typeof setTimeout>;
	killed: boolean;
}

// oxlint-disable-next-line no-control-regex
const TERMINAL_REPLIES = /^(?:\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)|\x1b\[[<=>?]?[\d;:]*\$?[Rncyt]|\x1bP[^\x1b]*\x1b\\)+$/;

/** True if `data` is only terminal reports (OSC/DCS replies, CSI ending in R n c y t) that xterm sends back for a program's query. */
export const isTerminalReply = (data: string) => TERMINAL_REPLIES.test(data);

export interface TerminalCallbacks {
	/** Output to send to the clients attached to the terminal of directory `cwd`. */
	data: (cwd: string, data: string) => void;
	exit: (cwd: string, code: number | null, signal?: string) => void;
}

/** At most one shell per working directory. Knows nothing about clients: the server decides who gets the callbacks' output. */
export class TerminalManager {
	private shells = new Map<string, Shell>();

	/** `shell`: argv to run instead of the default (tests). */
	constructor(private cb: TerminalCallbacks, private shell?: string[]) {}

	/** `key` names the shell (default: `cwd`), so several shells can run in one directory; callbacks, input, resize, kill
	 *  and dispose address it by that key. Starts the directory's shell sized cols x rows unless one runs (then resizes it). Returns the scrollback to replay. */
	open(cwd: string, cols: unknown, rows: unknown, key: string = cwd): string {
		const c = size(cols, "cols");
		const r = size(rows, "rows");
		const running = this.shells.get(key);
		if (running) {
			running.term.resize(c, r);
			// Send output still batched to the clients already attached, so the new one gets it once, in the scrollback.
			this.flush(key, running);
			return running.scrollback;
		}
		const argv = this.shell ?? defaultShell();
		const sh: Shell = { proc: undefined as never, term: undefined as never, decoder: new TextDecoder(), scrollback: "", pending: "", killed: false };
		const proc = Bun.spawn(argv, {
			cwd,
			env: { ...process.env, TERM: "xterm-256color", COLORTERM: "truecolor" },
			terminal: {
				cols: c,
				rows: r,
				data: (_t, bytes) => this.output(key, sh, sh.decoder.decode(bytes, { stream: true })),
			},
		});
		sh.proc = proc;
		sh.term = proc.terminal!;
		this.shells.set(key, sh);
		void proc.exited.then((code) => {
			// A newer shell may already have replaced this one (kill, then open).
			if (this.shells.get(key) !== sh) return;
			this.flush(key, sh);
			this.shells.delete(key);
			// Nothing may follow termExit: drop any output the closing PTY still delivers.
			sh.killed = true;
			sh.term.close();
			this.cb.exit(key, code, proc.signalCode ? String(proc.signalCode) : undefined);
		});
		return "";
	}

	input(cwd: string, data: unknown) {
		if (typeof data !== "string") throw new Error("data must be a string.");
		if (data.length > MAX_INPUT) throw new Error("Terminal input is too large.");
		this.shells.get(cwd)?.term.write(data);
	}

	resize(cwd: string, cols: unknown, rows: unknown) {
		const c = size(cols, "cols");
		const r = size(rows, "rows");
		this.shells.get(cwd)?.term.resize(c, r);
	}

	/** Kills the directory's shell, if any, and reports its exit at once, so a termOpen right after (restart) starts a
	 *  fresh shell rather than attaching to the dying one. An interactive shell ignores SIGTERM, so it gets SIGHUP
	 *  (what closing a terminal window sends), and SIGKILL if it hangs on. */
	kill(cwd: string) {
		this.stop(cwd, false);
	}

	private stop(cwd: string, silent: boolean) {
		const sh = this.shells.get(cwd);
		if (!sh) return;
		if (silent) clearTimeout(sh.timer);
		else this.flush(cwd, sh);
		this.shells.delete(cwd);
		sh.killed = true;
		sh.proc.kill("SIGHUP");
		setTimeout(() => sh.proc.exitCode === null && sh.proc.signalCode === null && sh.proc.kill("SIGKILL"), 1000).unref();
		void sh.proc.exited.then(() => sh.term.close());
		if (!silent) this.cb.exit(cwd, null, "SIGHUP");
	}

	/** Replaces the directory's shell with a fresh one, reporting no exit and dropping the old one's unsent output. */
	restart(cwd: string, cols: unknown, rows: unknown, key: string = cwd) {
		size(cols, "cols");
		size(rows, "rows");
		this.stop(key, true);
		this.open(cwd, cols, rows, key);
	}

	/** Kills the directory's shell without reporting an exit (its last session is gone). */
	dispose(cwd: string) {
		const sh = this.shells.get(cwd);
		if (!sh) return;
		this.shells.delete(cwd);
		clearTimeout(sh.timer);
		sh.killed = true;
		sh.proc.kill("SIGKILL");
		sh.term.close();
	}

	disposeAll() {
		for (const cwd of this.shells.keys()) this.dispose(cwd);
	}

	private output(cwd: string, sh: Shell, text: string) {
		if (!text || sh.killed) return;
		sh.scrollback = trim(sh.scrollback + text);
		sh.pending += text;
		sh.timer ??= setTimeout(() => this.flush(cwd, sh), FLUSH_MS);
	}

	private flush(cwd: string, sh: Shell) {
		clearTimeout(sh.timer);
		sh.timer = undefined;
		if (!sh.pending) return;
		const data = sh.pending;
		sh.pending = "";
		this.cb.data(cwd, data);
	}
}

/** Keeps roughly the last SCROLLBACK_BYTES, cutting after a newline so an escape sequence is less likely to be split. */
function trim(s: string) {
	if (s.length <= SCROLLBACK_BYTES) return s;
	const cut = s.length - SCROLLBACK_BYTES;
	const nl = s.indexOf("\n", cut);
	return s.slice(nl === -1 ? cut : nl + 1);
}
