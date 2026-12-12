// Publishes the workspace packages to GitHub Packages, in dependency order, skipping versions already published.
// Needs NPM_CONFIG_TOKEN (a token with write:packages) and an ~/.npmrc that uses it; `--dry-run` is passed to bun publish.

const REGISTRY = "https://npm.pkg.github.com";
const PACKAGES = ["protocol", "server", "acp", "web", "terminal"];

const root = `${import.meta.dir}/..`;
const dryRun = Bun.argv.includes("--dry-run");
const token = process.env.NPM_CONFIG_TOKEN;

if (!(await Bun.file(`${root}/packages/web/dist/index.html`).exists())) {
	console.error("packages/web/dist/index.html is missing; run `bun run build` first");
	process.exit(1);
}

/** Whether `name@version` is already in the registry. */
async function published(name: string, version: string): Promise<boolean> {
	if (!token) {
		if (dryRun) return false;
		throw new Error("NPM_CONFIG_TOKEN is not set");
	}
	const res = await fetch(`${REGISTRY}/${name.replace("/", "%2f")}`, { headers: { Authorization: `Bearer ${token}`, Accept: "application/json" } });
	if (res.status === 404) return false;
	if (!res.ok) throw new Error(`GET ${name}: ${res.status} ${await res.text()}`);
	const meta = (await res.json()) as { versions?: Record<string, unknown> };
	return Boolean(meta.versions?.[version]);
}

for (const dir of PACKAGES) {
	const cwd = `${root}/packages/${dir}`;
	const { name, version } = (await Bun.file(`${cwd}/package.json`).json()) as { name: string; version: string };
	if (await published(name, version)) {
		console.log(`${name}@${version} is already published; skipping`);
		continue;
	}
	console.log(`publishing ${name}@${version}${dryRun ? " (dry run)" : ""}`);
	// Ship the repository's license in each package; npm packs a LICENSE file in the package root.
	await Bun.write(`${cwd}/LICENSE`, Bun.file(`${root}/LICENSE`));
	const proc = Bun.spawnSync(["bun", "publish", "--registry", REGISTRY, ...(dryRun ? ["--dry-run"] : [])], { cwd, stdio: ["inherit", "inherit", "inherit"] });
	await Bun.file(`${cwd}/LICENSE`).delete();
	if (proc.exitCode !== 0) process.exit(proc.exitCode ?? 1);
}
