// The web half of the terminal extension: importing this module registers it with the page (before or after
// "@get-ouroboros/ouroboros-web/src/main.ts"; extend.ts takes handlers in either order). It stays dormant (no header button,
// no shortcut, no Run/Paste buttons on code blocks) until the server says it has the terminal extension enabled with a
// `termAvailable` message, which it sends on every connect.

import { onConnection, onServerMessage, onState, leaveSettings, setCommandRunner } from "@get-ouroboros/ouroboros-web/src/extend.ts";
import type { TerminalAvailableMessage, TerminalMessage } from "../protocol.ts";
import { handleTerminalMessage, initTerminal, runInTerminal, syncTerminalCwd, terminalConnected, terminalDisconnected } from "./terminal.ts";

let active = false;
/** The session's directory as of the last state, shown in the panel once it exists. */
let cwd: string | undefined;

onState((state) => {
	cwd = state.cwd;
	if (active) syncTerminalCwd(state.cwd);
});

onServerMessage<TerminalAvailableMessage>("termAvailable", () => {
	if (active) return;
	active = true;
	initTerminal({ onShow: leaveSettings });
	setCommandRunner((cmd, submit) => void runInTerminal(cmd, submit));
	if (cwd !== undefined) syncTerminalCwd(cwd);
	// The socket opened before this message arrived: attach now (a no-op while the panel is closed).
	terminalConnected();
});

onServerMessage<TerminalMessage>("termData", (m) => active && handleTerminalMessage(m));
onServerMessage<TerminalMessage>("termExit", (m) => active && handleTerminalMessage(m));

onConnection((online) => {
	if (!active) return;
	if (online) terminalConnected();
	else terminalDisconnected();
});
