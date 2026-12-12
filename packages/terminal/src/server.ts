// The terminal as a server extension: a login shell in a PTY per working directory (and user), shared by the sessions in it.

import type { ExtensionClient, ServerExtension } from "@get-ouroboros/ouroboros-server/server";
import { TerminalManager, isTerminalReply } from "./manager.ts";
import type { TerminalAvailableMessage, TerminalClientMessage } from "./protocol.ts";

export { TerminalManager, isTerminalReply };
export type { TerminalAvailableMessage, TerminalClientMessage, TerminalMessage } from "./protocol.ts";

/** The key of a terminal: shared by everyone in a directory, or per owner when sessions have owners. */
const termKey = (owner: string | undefined, cwd: string) => (owner === undefined ? cwd : `${owner}\0${cwd}`);
/** Clients attached to a terminal (termOpen), as opposed to those merely showing the session. */
const termTopic = (key: string) => `term:${key}`;

/** Adds the terminal to a server: `startServer({ extensions: [terminalExtension()] })`. `shell`: argv instead of $SHELL -l (tests). */
export function terminalExtension(opts: { shell?: string[] } = {}): ServerExtension {
	return (host) => {
		const terminals = new TerminalManager({
			data: (key, data) => host.publish(termTopic(key), { type: "termData", data }),
			exit: (key, code, signal) => host.publish(termTopic(key), { type: "termExit", code, ...(signal && { signal }) }),
		}, opts.shell);
		/** Every attached xterm answers a program's terminal query, but the program wants one reply: per terminal, only the socket
		 *  that last opened/restarted it or sent it input may send replies. Others' reply-only input is dropped. A responder that
		 *  detaches or closes is forgotten, and the next attached socket to send anything (a reply included) takes over. */
		const responders = new Map<string, ExtensionClient>();
		return {
			onConnect: (client) => client.send({ type: "termAvailable" } satisfies TerminalAvailableMessage),
			onDisconnect(client) {
				for (const [key, r] of responders) if (r === client) responders.delete(key);
			},
			onSessionRemoved(e) {
				// Sessions of one owner in one directory share a terminal; the host reports each removal, so ask whether any is left.
				const key = termKey(e.owner, e.cwd);
				const left = host.sessions.all().some((s) => s.owner === e.owner && s.session.cwd === e.cwd);
				if (left) return;
				terminals.dispose(key);
				responders.delete(key);
			},
			onMessage(raw, client) {
				const m = raw as TerminalClientMessage;
				if (typeof m.type !== "string" || !m.type.startsWith("term")) return false;
				const cwd = client.session.cwd;
				// The session's owner, not the connection's principal: disposal (on removal) keys by the owner too.
				const key = termKey(client.owner, cwd);
				const topic = termTopic(key);
				switch (m.type) {
					case "termOpen": {
						const scrollback = terminals.open(cwd, m.cols, m.rows, key);
						client.subscribe(topic);
						responders.set(key, client);
						client.reply({ type: "termData", data: scrollback, reset: true });
						return true;
					}
					case "termRestart": {
						terminals.restart(cwd, m.cols, m.rows, key);
						client.subscribe(topic);
						responders.set(key, client);
						// publish skips the sender, who gets the reset as the reply: once each.
						const reset = { type: "termData", data: "", reset: true };
						client.publish(topic, reset);
						client.reply(reset);
						return true;
					}
					case "termDetach":
						if (responders.get(key) === client) responders.delete(key);
						client.unsubscribe(topic);
						return true;
					case "termInput": {
						const r = responders.get(key);
						if (r && r !== client && typeof m.data === "string" && isTerminalReply(m.data)) return true;
						terminals.input(key, m.data);
						// Real input, or a reply while no one else answers: this socket answers from now on (if it shows the terminal).
						if (client.isSubscribed(topic)) responders.set(key, client);
						return true;
					}
					case "termResize":
						terminals.resize(key, m.cols, m.rows);
						return true;
					case "termKill":
						terminals.kill(key);
						return true;
					default:
						return false;
				}
			},
			stop: () => terminals.disposeAll(),
		};
	};
}
