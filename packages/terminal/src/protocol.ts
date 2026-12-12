// Messages of the terminal extension, shared by the server and the page.

/** Client -> server messages of the terminal. The server runs one shell per working directory (and user), shared by its sessions. */
export type TerminalClientMessage =
	/** Attach this client to the terminal of the session's working directory (a shell in its cwd, shared by all sessions in that directory), starting the shell if none runs, sized
	 *  cols x rows. Replies { type: "termData", reset: true } with the scrollback so far; this client then gets the
	 *  shell's output live until termDetach or disconnect. */
	| { type: "termOpen"; cols: number; rows: number }
	/** Stop sending this client the terminal's output (the panel was hidden); the shell keeps running, shared with the other sessions in the directory. */
	| { type: "termDetach" }
	/** Keystrokes (or pasted text) for the session's shell. */
	| { type: "termInput"; data: string }
	/** Resize the directory's terminal (shared by all its sessions); the last client to resize wins. */
	| { type: "termResize"; cols: number; rows: number }
	/** Kill the directory's shell (shared by all sessions in it); clients attached to any of them get termExit. The next termOpen starts a fresh one. */
	| { type: "termKill" }
	/** Replace the directory's shell (shared by all sessions in it) with a fresh one in the session's cwd, sized cols x rows, without any termExit
	 *  (so no panel closes). Subscribes the sender like termOpen; every client attached to the terminal, of any session in that directory, the sender included, gets
	 *  { type: "termData", reset: true, data: "" }. */
	| { type: "termRestart"; cols: number; rows: number };

/** Server -> client messages of a working directory's terminal, shared by all sessions in it; sent only to the clients attached to it (termOpen), whichever of those sessions they show. */
export type TerminalMessage =
	/** Shell output, decoded as UTF-8. reset: the reply to termOpen, or the broadcast of a termRestart; clear the screen, then write data (the scrollback). */
	| { type: "termData"; data: string; reset?: boolean }
	/** The shell ended (it exited on its own, or termKill): clients close their terminal panel. The next termOpen
	 *  starts a fresh shell. A termRestart does not send this. */
	| { type: "termExit"; code: number | null; signal?: string };

/** Server -> client, on connect: this server has the terminal, so the page may offer it. */
export type TerminalAvailableMessage = { type: "termAvailable" };
