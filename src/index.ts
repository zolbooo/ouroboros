#!/usr/bin/env bun
// Entry point: parse flags, create the session, serve the web UI at a random <label>.localhost (bound to 127.0.0.1),
// and with `ouroboros rc` also to the tailnet through a foreground `tailscale serve`.

import {
	createBackend,
	type Role,
	ROLES,
	FeedbackStore,
	generateTitle,
	ImageStore,
	loadHistory,
	loadSaved,
	type ServerAddress,
	isServerAddress,
	loadWorkspace,
	resolveWorkspace,
	newSessionId,
	parseModelSpec,
	pruneSessions,
	type SavedHistory,
	type SavedRole,
	Session,
	SessionManager,
	SessionStore,
	SettingsStore,
	startServer,
	findTailnet,
	RemoteControl,
	type Tailnet,
	Updater,
	runUpdateCommand,
	WakeLock,
	saveWorkspace,
	sessionsDir,
	type WorkspacePrefs,
	WorkspacePrefsStore,
	trackChoices,
	qrCode,
} from "@get-ouroboros/ouroboros-server";
import { terminalExtension } from "@get-ouroboros/ouroboros-terminal/server";
import { join } from "node:path";
import { ACP_BACKENDS } from "@get-ouroboros/ouroboros-acp";
import { formatHelp, formatRemote, formatRunning, type Keys, printBanner, printError, printResumeCommand, printStatus, printWarning } from "./banner.ts";
import { CliError, HELP, implementerFrom, parseCli, relaunchArgs, relaunchCommand, type CliConfig } from "./cli.ts";
import { keyPresses } from "./keys.ts";
import { isCompiled, PACKAGE_VERSION, REPO, VERSION } from "./version.ts";

/** The app's page (web/, built by `bun run build`), which the server serves. */
const webDir = `${import.meta.dir}/../build/web`;

function fail(msg: string): never {
	printError(msg);
	process.exit(2);
}

let cfg: CliConfig;
try {
	cfg = parseCli(Bun.argv.slice(2), (id) => loadSaved(id), (id) => loadWorkspace(id));
} catch (e) {
	if (e instanceof CliError) fail(e.message);
	throw e;
}
// An update restart passes the old process's address (host, port, token) so the open pages reconnect to the same URL.
// Read once and removed, so the agents' child processes don't inherit it.
const restartAddress = (() => {
	const raw = process.env.OUROBOROS_RESTART_ADDRESS;
	delete process.env.OUROBOROS_RESTART_ADDRESS;
	try {
		const a: unknown = raw && JSON.parse(raw);
		return isServerAddress(a) ? a : undefined;
	} catch {
		return undefined;
	}
})();
if (restartAddress) {
	cfg.server = restartAddress;
	cfg.port = restartAddress.port;
}
if (cfg.version) {
	console.log(`ouroboros ${VERSION}`);
	process.exit(0);
}
/** Binary: installs new releases. Source checkout: only reports new upstream commits. `autoDownload`: install a found
 *  release in the background, to run from the next /restart. */
function createUpdater(onInstalled: (version: string) => Promise<void>, autoDownload = false) {
	return new Updater({
		repo: REPO,
		asset: "ouroboros",
		sourceHint: "git pull && bun install && bun run build, then restart ouroboros",
		root: `${import.meta.dir}/..`,
		mode: isCompiled ? "binary" : "source",
		current: PACKAGE_VERSION,
		restart: onInstalled,
		autoDownload,
	});
}
// `ouroboros update`: no server or sessions, and nothing to relaunch afterwards.
if (cfg.update) process.exit(await runUpdateCommand(createUpdater(async () => {}), { ...cfg.update, name: "ouroboros", out: { error: printError } }));
printBanner();
if (cfg.help) {
	console.log(formatHelp(HELP));
	process.exit(0);
}
// `ouroboros rc`: check Tailscale can serve HTTPS before starting anything.
let tailscale: Tailnet | undefined;
if (cfg.remote) {
	try {
		tailscale = await findTailnet();
	} catch (e) {
		fail(`remote control: ${(e as Error).message}`);
	}
}
const { cwd, task } = cfg;

/** Backend sessions to continue, per role, with each one's cumulative cost when saved. */
type Resume = Partial<Record<Role, { sessionId: string; costUsd?: number }>>;
const resumeOf = (role: SavedRole): Resume[Role] => (role.sessionId ? { sessionId: role.sessionId, ...(role.costUsd !== undefined && { costUsd: role.costUsd }) } : undefined);

// A resumed role whose backend kind or cwd changed starts fresh.
const resumeIds: Resume = {};
if (cfg.resume) {
	for (const role of ROLES) {
		const saved = cfg.resume.roles[role];
		if (!saved?.sessionId) continue;
		if (cfg.resume.cwd !== cfg.sessionCwd) printWarning(`--cwd differs from the saved session's; the ${role} starts a new conversation.`);
		else if (parseModelSpec(saved.spec).kind !== parseModelSpec(cfg[role as "builder"].spec).kind)
			printWarning(`the ${role} now uses a different backend; it starts a new conversation.`);
		else resumeIds[role] = resumeOf(saved);
	}
}

for (const w of cfg.warnings) printWarning(`--resume: ${w}`);

const safeSave = (fn: () => void) => {
	try {
		fn();
	} catch (e) {
		printWarning(`could not save the session: ${(e as Error).message}`);
	}
};
const onNotice = printWarning;

/** A session's models, efforts, rounds, finish mode and implementers: the launch's flags, or a resumed workspace session's saved ones. */
type SessionSettings = Pick<CliConfig, "builder" | "simplifier" | "rounds" | "finish" | "implementer"> & {
	/** Research mode on at the start: a resumed session's or a fork's, never a workspace preference. */
	research?: boolean;
	/** This session's own saved /yolo; the launch's --yolo applies on top. Never a workspace preference or a fork's. */
	yolo?: boolean;
};

/** A session's starting settings from `saved` (a resumed session's own, or its directory's preferences), except
 *  those given by a flag in `flags`, which keep the launch's value. */
function settingsFrom(saved: WorkspacePrefs & { research?: boolean; yolo?: boolean }, flags: CliConfig["flags"] = {}): SessionSettings {
	const role = (r: "builder" | "simplifier") => {
		const s = saved.roles?.[r];
		return !flags[r] && s ? { spec: s.spec, effort: s.effort } : cfg[r];
	};
	return {
		builder: role("builder"),
		simplifier: role("simplifier"),
		rounds: !flags.rounds && saved.rounds !== undefined ? saved.rounds : cfg.rounds,
		finish: !flags.finish && saved.finish !== undefined ? saved.finish : cfg.finish,
		implementer: implementerFrom(saved.implementer, cfg.implementer, flags),
		...(saved.research && { research: true }),
		...(saved.yolo && { yolo: true }),
	};
}

const workspacePrefs = new WorkspacePrefsStore();

/** Every session's saved screenshots, in one shared directory (content-addressed, so a fork's refs resolve too). */
const images = new ImageStore(join(sessionsDir(), "images"));

/**
 * Builds a session with its saved-session store (written as it changes) and transcript saving. `dir` is its working directory (default: the launch directory). `resume` are the
 * backend sessions to continue per role (the CLI's --resume, or a fork's copied conversations), `restore` the saved transcript. `opts` are its models and loop settings (default: its directory's saved preferences, with the launch's flags winning).
 */
function buildSession(id: string, peers: () => string | undefined, dir = cwd, resume: Resume = {}, restore?: SavedHistory, opts: SessionSettings = settingsFrom(workspacePrefs.get(dir), cfg.flags)) {
	const store = new SessionStore({
		id,
		cwd: dir,
		root: cwd,
		rounds: opts.rounds,
		finish: opts.finish,
		implementer: opts.implementer,
		...(opts.research && { research: true }),
		yolo: cfg.yolo || !!opts.yolo,
		loopEnabled: settings.get().loopEnabled,
		roles: { builder: { ...opts.builder, ...resume.builder }, simplifier: { ...opts.simplifier, ...resume.simplifier } },
	}, undefined, images);
	const session = new Session({
		create: (kind, { side, ...o }) => {
			if (side) return createBackend(kind, { ...o, cwd: dir, readOnly: true, side, onNotice, cleanupPeriodDays: () => settings.get().cleanupPeriodDays }, ACP_BACKENDS);
			// Only the first backend made for a role continues the saved session.
			const r = resume[o.role];
			delete resume[o.role];
			return createBackend(kind, {
				...o,
				cwd: dir,
				readOnly: o.role !== "builder",
				resumeSessionId: r?.sessionId,
				resumeCostUsd: r?.costUsd,
				onSessionCost: (usd) => safeSave(() => store.setSessionCost(o.role, usd)),
				onSessionId: (sid) => safeSave(() => {
					store.setSessionId(o.role, sid);
					saveWorkspaceFile();
				}),
				onNotice,
				cleanupPeriodDays: () => settings.get().cleanupPeriodDays,
				// Read now, so edits to the setting apply to backends made afterwards.
				...(kind === "agy" && { fallbackModels: o.fallbackModels ?? settings.get().agyFallbacks }),
				// A failed save throws, so the agent is told its feedback was not recorded.
				onFeedback: (report) => void feedback.add({ ...report, sessionId: id, cwd: dir }),
				listFeedback: () => feedback.list(),
				// Runs only at tool-call time, long after `sessions` is initialized.
				...(o.role === "builder" && { waitForPeers: (names, ms, signal, onPending) => sessions.waitForPeers(id, names, ms, signal, onPending) }),
			}, ACP_BACKENDS);
		},
		parseSpec: parseModelSpec,
		cwd: dir,
		builder: opts.builder,
		simplifier: opts.simplifier,
		rounds: opts.rounds,
		finish: opts.finish,
		implementer: opts.implementer,
		research: opts.research,
		yolo: cfg.yolo || !!opts.yolo,
		onArchive: ({ role, events }) => safeSave(() => store.archive(role, events)),
		generateTitle,
		// Taken before create() uses up resume: a role whose conversation isn't resumed can't continue a turn.
		restore: restore && { ...restore, resumed: Object.keys(resume) as Role[] },
		images,
		peers,
	});
	const savedHistory = () => session.transcript();
	// Model and loop choices the user changes become the workspace's preferences for its next sessions.
	trackChoices(session, store, (prefs) => workspacePrefs.update(dir, prefs), safeSave);
	session.subscribe(() => store.scheduleHistory(savedHistory));
	stores.set(id, store);
	return session;
}

const resumed = ROLES.filter((r) => resumeIds[r]);
// Loop on/off: a resumed session's saved value, else the launch directory's last one.
const settings = new SettingsStore(undefined, { loopEnabled: cfg.resume ? cfg.loopEnabled : (workspacePrefs.get(cfg.sessionCwd).loopEnabled ?? cfg.loopEnabled) });
// Saved sessions older than the "keep sessions" setting are deleted, except the ones this launch resumes.
try {
	const removed = pruneSessions(settings.get().cleanupPeriodDays, [cfg.resume?.id, cfg.workspace, ...cfg.resumeMore.map((r) => r.id)].filter((id): id is string => !!id));
	if (removed.length) printStatus(`Deleted ${removed.length} saved session${removed.length === 1 ? "" : "s"} older than ${settings.get().cleanupPeriodDays} days.`);
} catch (e) {
	printWarning(`could not delete old saved sessions: ${(e as Error).message}`);
}
const feedback = new FeedbackStore();
const wakeLock = new WakeLock(settings.get());
// Every session's store, including closed sessions', so all of them are flushed on exit.
const stores = new Map<string, SessionStore>();
// The launch's one resume id: a resumed workspace keeps its id, so exiting again prints the same command.
const workspaceId = cfg.workspace ?? newSessionId();
// The page's address, saved with the workspace so --resume reopens the same URL.
let serverAddress: ServerAddress | undefined;
settings.subscribe((s) => {
	wakeLock.setSettings(s);
	// Loop on/off belongs to the launch: every session's file carries it for --resume.
	for (const store of stores.values()) safeSave(() => store.setLoopEnabled(s.loopEnabled));
});
process.on("exit", () => wakeLock.dispose());
const sessions = new SessionManager(
	(id, peers, dir, fork) => {
		if (!fork) return buildSession(id, peers, dir);
		const resume: Resume = {};
		for (const [role, sessionId] of Object.entries(fork.resume)) if (sessionId) resume[role] = { sessionId };
		const session = buildSession(id, peers, dir, resume, fork.restore, settingsFrom(fork));
		// A fork resumes its own copied conversations from the start, so no new backend session id will trigger a
		// save: write its session and copied transcript now, or --resume would not find them.
		const store = stores.get(id)!;
		safeSave(() => {
			store.save();
			store.scheduleHistory(() => session.transcript());
			store.flushHistory();
		});
		return session;
	},
	newSessionId,
	cwd,
	// Folders a resumed workspace had sessions in, so they keep their order.
	cfg.folders,
);
// The open sessions that have started, primary first (closed sessions are no longer in the manager).
const workspaceSessions = () => sessions.all().map((e) => e.id).filter((id) => stores.get(id)?.started);
const saveWorkspaceFile = () =>
	safeSave(() => {
		const ids = workspaceSessions();
		if (ids.length) saveWorkspace(workspaceId, ids, undefined, serverAddress, sessions.folders());
	});
sessions.subscribe((e) => {
	// A new session may be a fork that starts out resumable, or the first in a new folder: either way the workspace
	// file (skipped while no session has started) is updated at once. Before the server is up, the launch's own
	// sessions are still being added; the workspace file is written once it is.
	if (e.type === "added" && serverAddress) saveWorkspaceFile();
	if (e.type === "reordered") saveWorkspaceFile();
	if (e.type === "removed") {
		safeSave(() => stores.get(e.id)?.flushHistory());
		// A session the user closed is no longer part of the workspace.
		saveWorkspaceFile();
	}
	// Busy while any session is.
	wakeLock.setBusy(sessions.busy);
});
const first = sessions.add(cfg.resume?.id ?? newSessionId(), (id, peers) => buildSession(id, peers, cfg.sessionCwd, resumeIds, cfg.resume ? loadHistory(cfg.resume.id) : undefined, cfg.resume ? { ...cfg, research: cfg.resume.research, yolo: cfg.resume.yolo } : undefined));
// A resumed workspace's other sessions, each with its own saved models and conversations.
for (const saved of cfg.resumeMore) {
	try {
		const dir = resolveWorkspace(cwd, saved.cwd).cwd;
		const opts = settingsFrom(saved);
		const ids: Resume = {};
		for (const role of ROLES) {
			const r = saved.roles[role];
			if (!r?.sessionId) continue;
			if (saved.cwd !== dir) printWarning(`session ${saved.id}'s directory moved; its ${role} starts a new conversation.`);
			else ids[role] = resumeOf(r);
		}
		sessions.add(saved.id, (id, peers) => buildSession(id, peers, dir, ids, loadHistory(saved.id), opts));
	} catch (e) {
		printWarning(`--resume: skipped session ${saved.id}: ${(e as Error).message}`);
	}
}
const flushHistory = () => {
	for (const store of stores.values()) safeSave(() => store.flushHistory());
	saveWorkspaceFile();
};
const printResumeHint = () => {
	const n = workspaceSessions().length;
	if (n) printResumeCommand(workspaceId, n);
};
if (cfg.workspace) {
	printStatus(`Resuming workspace ${workspaceId} (${sessions.all().length} session${sessions.all().length === 1 ? "" : "s"}).`);
} else if (cfg.resume) {
	printStatus(`Resuming session ${first.id}${resumed.length ? ` (${resumed.join(" and ")})` : ""}.`);
}

// Crashes: say how to resume before exiting.
let crashed = false;
const crash = (e: unknown) => {
	if (crashed) process.exit(1);
	crashed = true;
	printError(`crashed: ${e instanceof Error ? (e.stack ?? e.message) : String(e)}`);
	flushHistory();
	printResumeHint();
	process.exit(1);
};
process.on("uncaughtException", crash);
process.on("unhandledRejection", crash);

let quitting = false;
const remote = new RemoteControl();
// While `ouroboros rc` brings remote control up before the "running" lines are out.
let starting = cfg.remote;
process.on("exit", () => remote.kill());
// The binary downloads new releases in the background for /restart to switch to (a source checkout only reports new
// upstream commits).
const updater = createUpdater((version) => restart(`Restarting into v${version}…`), true);
// /restart is offered in a source checkout always; in the binary only once an update is downloaded to restart into.
const canRestart = () => !isCompiled || !!updater.get().downloaded;
const isPortTaken = (e: unknown) => (e as { code?: string }).code === "EADDRINUSE";
const serve = (p: number) =>
	startServer({
		sessions,
		extensions: [terminalExtension()],
		version: VERSION,
		port: p,
		host: cfg.server?.host,
		token: cfg.server?.token,
		settings,
		wakeLock,
		feedback,
		webDir,
		workspacePrefs,
		remoteControl: remote,
		// /restart: a source checkout rebuilds the web UI the server serves from disk; the binary only restarts into an
		// update downloaded in the background (the page offers /restart only then).
		canRestart,
		onRestart: async () => {
			let status = "Restarting…";
			if (isCompiled) {
				if (!canRestart()) throw new Error("No update has been downloaded yet.");
				status = `Restarting into v${updater.get().downloaded}…`;
			} else await rebuildWeb();
			return () => restart(status).catch((e) => printError((e as Error).message));
		},
		updater,
		onFirstConnect: () => {
			if (task) first.session.startLoop(task).catch((e) => printError((e as Error).message));
		},
	});

let server: ReturnType<typeof startServer>;
try {
	try {
		server = serve(cfg.port);
	} catch (e) {
		// Without --port, fall back to any free port rather than failing.
		if (cfg.portExplicit || !isPortTaken(e)) throw e;
		server = serve(0);
	}
} catch (e) {
	await sessions.closeAll();
	printResumeHint();
	fail(isPortTaken(e) ? `port ${cfg.port} is already in use; pick another with --port` : (e as Error).message);
}

serverAddress = { host: server.host, port: server.port, token: server.token };
saveWorkspaceFile();

// Whether the r/b/c key presses (and R in a source checkout) are handled (stdin is a terminal); the banner lists them only then.
const keys = process.stdin.isTTY === true;
const keyHints: Keys = keys && { reload: !isCompiled };
const printRunning = (phone?: { url: string; qr?: string }) => console.log(formatRunning(cwd, server.url, VERSION, keyHints, phone));

/** The Phone URL and its QR code, once remote control is on. */
function phoneUrl() {
	const url = server.remoteUrl!;
	return { url, qr: qrCode(url) };
}

// Terminal output for remote control; the server's own subscription (startServer) updates the page.
remote.subscribe((e) => {
	if (e.type !== "live") return;
	if (e.live) {
		// At startup the "running" lines print it instead, below.
		if (!starting) console.log(`\n${formatRemote(phoneUrl(), keyHints)}`);
	} else if (e.unexpected) {
		if (!quitting) printWarning("tailscale serve exited; the Phone URL no longer works.");
	} else printStatus("Remote control off.");
});

if (tailscale) {
	try {
		await remote.enable(server.port, tailscale);
		starting = false;
		printRunning(phoneUrl());
	} catch (e) {
		server.stop();
		await sessions.closeAll();
		printResumeHint();
		fail(`remote control: ${(e as Error).message}`);
	}
} else printRunning();
// The terminal gets one line when a new version is first found or downloaded, and when its download fails (the server
// tells every page). An installable release is downloaded at once, so it is announced once downloaded.
let announced: string | undefined;
let downloaded: string | undefined;
let failed: string | undefined;
updater.subscribe((status) => {
	if (quitting) return;
	const a = status.available;
	if (status.downloaded && status.downloaded !== downloaded) {
		downloaded = status.downloaded;
		printStatus(`Downloaded v${downloaded} — send /restart in the page to switch to it.`);
	}
	if (status.error?.startsWith("Update failed") && status.error !== failed) {
		failed = status.error;
		printWarning(failed);
	}
	if (!a || a.installable || a.version === announced) return;
	announced = a.version;
	printStatus(status.mode === "source" ? `${a.version} has new commits: ${a.hint}` : `Update available: v${a.version}. ${a.hint ?? ""}`.trim());
});
// Automatic checks follow the Settings toggle; "Check now" in the page works either way.
const syncAutoCheck = (s: { checkUpdates: boolean }) => (s.checkUpdates ? updater.start() : updater.stop());
syncAutoCheck(settings.get());
settings.subscribe((s) => {
	if (!quitting) syncAutoCheck(s);
});
const openBrowser = () => {
	const cmd = process.platform === "darwin" ? ["open"] : ["xdg-open"];
	try {
		Bun.spawn([...cmd, server.url], { stdout: "ignore", stderr: "ignore" });
	} catch (e) {
		printWarning(`couldn't open the browser: ${(e as Error).message}`);
	}
};
async function copyUrl() {
	const phone = remote.active ? server.remoteUrl : undefined;
	const url = phone ?? server.url;
	const cmd = process.platform === "darwin" ? ["pbcopy"] : ["xclip", "-selection", "clipboard"];
	try {
		const p = Bun.spawn(cmd, { stdin: Buffer.from(url), stdout: "ignore", stderr: "ignore" });
		if ((await p.exited) !== 0) throw new Error(`${cmd[0]} failed`);
		printStatus(`Copied ${phone ? "the Phone URL" : "the URL"} to the clipboard.`);
	} catch (e) {
		printWarning(`couldn't copy the URL: ${(e as Error).message}`);
	}
}
if (cfg.open) openBrowser();

// Key presses: r remote control, R reload (source checkout), b open in browser, c copy the URL. Raw mode swallows
// Ctrl+C, so it quits here.
if (keys) {
	process.stdin.setRawMode(true);
	process.stdin.setEncoding("utf8");
	process.stdin.on("data", onKey);
	process.stdin.resume();
}

function onKey(data: string) {
	for (const raw of keyPresses(data)) {
		const key = raw.toLowerCase();
		if (key === "\x03" || key === "\x04") void quit();
		else if (quitting) continue;
		// Shift+R only: r stays remote control.
		else if (raw === "R" && !isCompiled) void reload();
		else if (key === "b") openBrowser();
		else if (key === "c") void copyUrl();
		else if (key === "r") {
			if (remote.active) printStatus("Remote control is already on; send /rc off in the page to turn it off.");
			else {
				printStatus("Turning on remote control…");
				remote.enable(server.port).catch((e) => printWarning(`remote control: ${(e as Error).message}`));
			}
		}
	}
}

/** R (source checkout only): rebuilds the web UI and restarts on the same URL, like the page's /restart. */
async function reload() {
	if (rebuilding) return printStatus("Already reloading…");
	try {
		await rebuildWeb();
		if (!quitting) await restart("Restarting…");
	} catch (e) {
		// Ctrl+C during the build: quit() is already shutting down.
		if (!quitting) printError((e as Error).message);
	}
}

// The build shared by R and /restart so they never run two at once: set until it fails (so it can be retried); a
// successful one keeps it set, since the process is about to restart.
let rebuilding: Promise<void> | undefined;

/** /restart and R (source checkout only): rebuilds the web UI, which the server serves from disk. Throws why the
 *  restart can't go ahead. A call while a build is running waits for that one. */
function rebuildWeb() {
	return (rebuilding ??= (async () => {
		if (quitting) throw new Error("ouroboros is shutting down.");
		printStatus("Rebuilding the web UI…");
		let out: string, err: string, code: number;
		try {
			const build = Bun.spawn([process.execPath, "run", "build:app"], { cwd: `${import.meta.dir}/..`, stdout: "pipe", stderr: "pipe", stdin: "ignore" });
			[out, err, code] = await Promise.all([new Response(build.stdout).text(), new Response(build.stderr).text(), build.exited]);
		} catch (e) {
			throw new Error(`couldn't run the build: ${(e as Error).message}`, { cause: e });
		}
		// Ctrl+C during the build: quit() is already shutting down.
		if (quitting) throw new Error("ouroboros is shutting down.");
		if (code === 0) return;
		const tail = `${out}\n${err}`.trim().split("\n").slice(-20).join("\n");
		throw new Error(`the build failed (exit ${code}):\n${tail}`);
	})().catch((e) => {
		rebuilding = undefined;
		throw e;
	}));
}

/** Replaces this process with a new one on the same URL (the installed new version, or a fresh run of the source):
 *  like quit(), but then starts it and stays as a thin wrapper until it exits (Bun has no exec), passing its exit
 *  code on. `status` is the line printed first. */
async function restart(status: string) {
	if (quitting) throw new Error("ouroboros is shutting down.");
	quitting = true;
	updater.dispose();
	console.log();
	printStatus(status);
	server.stop();
	const hadRemote = remote.active;
	await Promise.all([sessions.closeAll(), remote.stop()]);
	flushHistory();
	if (keys) {
		process.stdin.off("data", onKey);
		process.stdin.setRawMode(false);
		process.stdin.pause();
	}
	const args = relaunchArgs(cfg, workspaceSessions().length ? workspaceId : undefined, hadRemote);
	let child: Bun.Subprocess;
	try {
		child = Bun.spawn(relaunchCommand(process.execPath, isCompiled ? undefined : Bun.main, args), {
			stdio: ["inherit", "inherit", "inherit"],
			env: { ...process.env, OUROBOROS_RESTART_ADDRESS: JSON.stringify(serverAddress) },
		});
	} catch (e) {
		printError(`couldn't start the new version: ${(e as Error).message}`);
		printResumeHint();
		process.exit(1);
	}
	// The child shares the terminal's process group and gets Ctrl+C itself.
	process.off("SIGINT", quit);
	process.on("SIGINT", () => {});
	process.off("SIGTERM", quit);
	process.on("SIGTERM", () => child.kill("SIGTERM"));
	void child.exited.then((code) => process.exit(code));
}

async function quit() {
	if (quitting) {
		flushHistory();
		printResumeHint();
		process.exit(130);
	}
	quitting = true;
	if (keys) process.stdin.setRawMode(false);
	console.log();
	printStatus("Shutting down…");
	updater.dispose();
	server.stop();
	remote.kill();
	await sessions.closeAll();
	flushHistory();
	printResumeHint();
	process.exit(0);
}
process.on("SIGINT", quit);
process.on("SIGTERM", quit);
