import { describe, expect, mock, test } from "bun:test";
import type { SessionSummary } from "@get-ouroboros/ouroboros-protocol";

// workspaces pulls in browser-only modules; give them the globals they read at load.
const g = globalThis as Record<string, unknown>;
g.document ??= { title: "Ouroboros" };
g.location ??= { search: "", href: "http://localhost/" };
mock.module("../src/connection.ts", () => ({ sessionId: undefined, switchSession: () => {}, isOnline: () => true, send: () => {} }));
const { groupSessions, workspaceLabel } = await import("../src/workspaces.ts");

const session = (id: string, cwd = "/r"): SessionSummary => ({ id, busy: false, cwd });
const ids = (groups: { sessions: SessionSummary[] }[]) => groups.map((x) => x.sessions.map((y) => y.id));

describe("workspaceLabel", () => {
	test("the root is its last path segment", () => {
		expect(workspaceLabel("/home/me/repo", "/home/me/repo")).toBe("repo");
		expect(workspaceLabel("/", "/")).toBe("/");
	});

	test("a folder inside the root is relative to it", () => {
		expect(workspaceLabel("/home/me/repo", "/home/me/repo/packages/web")).toBe("packages/web");
	});

	test("a folder outside the root is shown as is", () => {
		expect(workspaceLabel("/home/me/repo", "/home/me/repo2")).toBe("/home/me/repo2");
	});
});

describe("groupSessions", () => {
	const root = "/r";

	test("the root group comes first and is present when empty", () => {
		const groups = groupSessions([session("a", "/r/x")], root);
		expect(groups.map((x) => x.cwd)).toEqual(["/r", "/r/x"]);
		expect(groups.map((x) => x.label)).toEqual(["r", "x"]);
		expect(ids(groups)).toEqual([[], ["a"]]);
	});

	test("other groups follow in order of first appearance; sessions keep server order", () => {
		const groups = groupSessions([session("a", "/r/y"), session("b", "/r"), session("c", "/r/x"), session("d", "/r/y")], root);
		expect(groups.map((x) => x.cwd)).toEqual(["/r", "/r/y", "/r/x"]);
		expect(ids(groups)).toEqual([["b"], ["a", "d"], ["c"]]);
	});

	test("without a root everything is one group", () => {
		const groups = groupSessions([session("a", "/r/x"), session("b")]);
		expect(groups).toHaveLength(1);
		expect(ids(groups)).toEqual([["a", "b"]]);
	});

	test("known folders keep an empty group after their last session closes", () => {
		const groups = groupSessions([session("b", "/r/y")], root, ["/r/x", "/r/y"]);
		expect(groups.map((x) => x.cwd)).toEqual(["/r", "/r/x", "/r/y"]);
		expect(ids(groups)).toEqual([[], [], ["b"]]);
	});

	test("a root in the known folders takes its place there, trailing slash or not", () => {
		const groups = groupSessions([session("a", "/r/z")], root, ["/r/b", "/r/", "/r/a"]);
		expect(groups.map((x) => x.cwd)).toEqual(["/r/b", "/r/", "/r/a", "/r/z"]);
		expect(ids(groups)).toEqual([[], [], [], ["a"]]);
	});
});
