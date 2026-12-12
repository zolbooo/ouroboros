// The terminal panel's hotkeys. Pure, so they can be tested without a DOM.

type Keys = Pick<KeyboardEvent, "key" | "code" | "ctrlKey" | "metaKey" | "altKey" | "shiftKey" | "isComposing">;

/** Cmd+<letter>. ev.key follows the layout (AZERTY, Dvorak); off Latin layouts (Cyrillic, Greek) fall back to the physical key. */
const isCmdKey = (ev: Keys, letter: string) =>
	ev.metaKey && !ev.ctrlKey && !ev.altKey && !ev.shiftKey && !ev.isComposing && (ev.key.toLowerCase() === letter || (!/^[a-z]$/i.test(ev.key) && ev.code === `Key${letter.toUpperCase()}`));

/** Ctrl+` or Cmd+J (as in VS Code; the browser would otherwise open its downloads): shows or hides the panel. */
export const isToggleKey = (ev: Keys) =>
	(ev.ctrlKey && !ev.metaKey && !ev.altKey && !ev.shiftKey && !ev.isComposing && (ev.key === "`" || ev.code === "Backquote")) || isCmdKey(ev, "j");

/** Cmd+K: clears the screen and scrollback. */
export const isClearKey = (ev: Keys) => isCmdKey(ev, "k");
