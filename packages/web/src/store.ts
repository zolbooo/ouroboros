// Shared client state: what the server last told us, plus persisted UI preferences.

import { type BackendKind, type BtwEvent, type DirListing, type ModelInfo, type NtfyTestedMessage, type Role, ROLES, type SessionEvent, type SessionState, type Settings, type SessionSummary } from "@get-ouroboros/ouroboros-protocol";
import type { FeedbackMessage } from "./feedback.ts";
import type { SettingsMessage } from "./settings.ts";
import type { UpdateMessage } from "./update.ts";

export { EFFORTS, ROLES } from "@get-ouroboros/ouroboros-protocol";
export const KIND_LABEL: Record<string, string> = { claude: "Claude", agy: "Antigravity" };

/** Server -> client messages: session events plus the connection-only ones. */
export type ServerMessage =
	| SessionEvent
	| BtwEvent
	| { type: "replay"; events: SessionEvent[] }
	| { type: "version"; version: string; boot?: string }
	| { type: "models"; models: Partial<Record<BackendKind, ModelInfo[]>> }
	| { type: "rejected"; message: string; id?: string }
	/** The page on disk was rebuilt after this server started: the server may not know what the page sends. */
	| { type: "outdated" }
	| { type: "sessions"; sessions: SessionSummary[]; root?: string; folders?: string[] }
	| ({ type: "dirs"; id?: string } & DirListing)
	| { type: "sessionCreated"; id: string; note?: string }
	| { type: "remoteEnabled"; url?: string; error?: string; id?: string }
	| { type: "remoteDisabled"; error?: string; id?: string }
	| { type: "restarted"; error?: string; id?: string }
	/** Sent on connect when the server handles /restart (ServerOptions.onRestart), and again whenever `available` or
	 *  `version` changes; boot is the process's id. `available`: whether to offer /restart now (an older server omits it:
	 *  treat as true). `version`: the downloaded update a restart switches to. */
	| { type: "restartable"; boot: string; available?: boolean; version?: string }
	/** Remote control state: url while `tailscale serve` serves the page, absent once it stops. */
	| { type: "remote"; url?: string }
	| SettingsMessage
	| UpdateMessage
	| FeedbackMessage
	| NtfyTestedMessage;

export const store = {
	state: null as SessionState | null,
	models: {} as Partial<Record<BackendKind, ModelInfo[]>>,
	/** The global and launch settings from the server's last "settings" message (null until it arrives). */
	settings: null as Settings | null,
	/** How many sessions were working in the last "sessions" message. */
	busySessions: 0,
	/** The page offers /restart: the server handles it and says it is available now (from its last "restartable" message). */
	restartable: false,
	/** The downloaded update version a restart switches to (the last "restartable" message's `version`), if any. */
	restartVersion: undefined as string | undefined,
};

/** A role's label from the session state (e.g. "Builder"), else its id capitalised. */
export function roleLabel(role: string): string {
	return store.state?.agents?.find((a) => a.id === role)?.label ?? role.charAt(0).toUpperCase() + role.slice(1);
}

export const lowerLabel = (r: string) => roleLabel(r).toLowerCase();

/** Whether the session has the loop; assumed on until the first state arrives. */
export const hasLoop = () => store.state?.features?.loop ?? true;

/** The app's name: the server writes `appName` into <title>. Read at load, before the page puts a task title in front of it. */
export const APP_NAME = document.title.trim() || "Ouroboros";
/** The app's id for storage keys: its name in lowercase, dashed. */
const APP_ID = APP_NAME.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "") || "ouroboros";
/** A localStorage key scoped to the app: unchanged for ouroboros, `<app>.<key>` (minus any `ouroboros.` prefix) for any other app. */
export const storageKey = (key: string) => (APP_ID === "ouroboros" ? key : `${APP_ID}.${key.replace(/^ouroboros\./, "")}`);

/** A string preference in localStorage (key scoped by storageKey), restricted to known values. */
export function pref<T extends string>(key: string, fallback: T, allowed: readonly T[]) {
	const k = storageKey(key);
	return {
		get(): T {
			const v = localStorage.getItem(k) as T | null;
			return v != null && allowed.includes(v) ? v : fallback;
		},
		set(v: T) {
			localStorage.setItem(k, v);
		},
	};
}

/** The roles that get a pane, in order: the session's agents (before the first state: none). */
export function paneRoles(): Role[] {
	const state = store.state;
	if (!state) return [];
	const agents = state.agents;
	if (!agents?.length) return ROLES.filter((r) => state.roles?.[r]);
	return agents.map((a) => a.id);
}

/** The primary role (the first pane): it gets the loop controls and titles the task. */
export const primaryRole = (): Role | undefined => paneRoles()[0];
