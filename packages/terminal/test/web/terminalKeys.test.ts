import { describe, expect, test } from "bun:test";
import { isClearKey, isToggleKey } from "../../src/web/terminalKeys.ts";

type Mods = Partial<Record<"metaKey" | "altKey" | "shiftKey" | "ctrlKey" | "isComposing", boolean>>;
const press = (key: string, code: string, mods: Mods = {}) => ({ key, code, ctrlKey: false, metaKey: false, altKey: false, shiftKey: false, isComposing: false, ...mods });

describe("isToggleKey", () => {
	test("Ctrl+` and Cmd+J toggle the panel", () => {
		expect(isToggleKey(press("`", "Backquote", { ctrlKey: true }))).toBe(true);
		expect(isToggleKey(press("j", "KeyJ", { metaKey: true }))).toBe(true);
	});

	test("Ctrl+J reaches the shell (a newline there), and J alone is typing", () => {
		expect(isToggleKey(press("j", "KeyJ", { ctrlKey: true }))).toBe(false);
		expect(isToggleKey(press("j", "KeyJ"))).toBe(false);
		expect(isToggleKey(press("`", "Backquote"))).toBe(false);
	});

	test("extra modifiers don't match (Cmd+Alt+J and Cmd+Shift+J are the browser's)", () => {
		for (const mods of [{ shiftKey: true }, { altKey: true }, { ctrlKey: true }]) expect(isToggleKey(press("j", "KeyJ", { metaKey: true, ...mods }))).toBe(false);
		for (const mods of [{ shiftKey: true }, { altKey: true }, { metaKey: true }]) expect(isToggleKey(press("`", "Backquote", { ctrlKey: true, ...mods }))).toBe(false);
	});

	test("CapsLock (an upper-case key) still matches", () => {
		expect(isToggleKey(press("J", "KeyJ", { metaKey: true }))).toBe(true);
	});

	test("the letter follows a Latin layout, and the physical key off Latin layouts", () => {
		// Dvorak: the physical J key types "h"; the key labelled J is physical C.
		expect(isToggleKey(press("h", "KeyJ", { metaKey: true }))).toBe(false);
		expect(isToggleKey(press("j", "KeyC", { metaKey: true }))).toBe(true);
		// Cyrillic (ЙЦУКЕН) and Greek: the physical J key.
		expect(isToggleKey(press("о", "KeyJ", { metaKey: true }))).toBe(true);
		expect(isToggleKey(press("ξ", "KeyJ", { metaKey: true }))).toBe(true);
	});

	test("not while an IME is composing", () => {
		expect(isToggleKey(press("j", "KeyJ", { metaKey: true, isComposing: true }))).toBe(false);
		expect(isToggleKey(press("`", "Backquote", { ctrlKey: true, isComposing: true }))).toBe(false);
	});
});

describe("isClearKey", () => {
	test("Cmd+K only", () => {
		expect(isClearKey(press("k", "KeyK", { metaKey: true }))).toBe(true);
		expect(isClearKey(press("K", "KeyK", { metaKey: true }))).toBe(true);
		expect(isClearKey(press("л", "KeyK", { metaKey: true }))).toBe(true);
		expect(isClearKey(press("k", "KeyK", { ctrlKey: true }))).toBe(false);
		expect(isClearKey(press("k", "KeyK", { metaKey: true, shiftKey: true }))).toBe(false);
		expect(isClearKey(press("j", "KeyJ", { metaKey: true }))).toBe(false);
	});
});
