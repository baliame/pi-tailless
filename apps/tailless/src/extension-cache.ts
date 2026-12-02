/** Private content-addressed artifacts and separate authority-scoped consent records. */
import { randomUUID } from "node:crypto";
import { lstat, mkdir, open, rename, rm, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { chunkSize, type ExtensionPackage, hash, maxArtifact } from "./extension-manifest.ts";
import { object, optionalObject, string } from "./json.ts";

export type Choice = { version: string; digest: string; signer: string } | "skip";

export class ExtensionCache {
	private root: string;
	constructor(
		root = process.platform === "win32"
			? join(homedir(), "AppData", "Local", "pi-tailless", "extension-manager")
			: join(homedir(), ".local", "state", "pi-tailless", "extension-manager"),
	) {
		this.root = root;
	}

	/** Read only choices owned by this authority; artifact presence does not affect consent. */
	async choices(authority: string): Promise<Map<string, Choice>> {
		const bytes = await readBounded(join(this.root, `choices-${hash(authority)}.json`), 256 * 1024);
		if (!bytes) return new Map();
		const record = object(JSON.parse(bytes.toString("utf8")));
		return new Map<string, Choice>(
			Object.entries(record).map(([id, value]) => {
				if (value === "skip") return [id, value];
				const choice = optionalObject(value);
				return [
					id,
					{ version: string(choice.version), digest: string(choice.digest), signer: string(choice.signer) },
				];
			}),
		);
	}

	/** Replace this authority's choice record only after successful installation. */
	async remember(authority: string, choices: Map<string, Choice>): Promise<void> {
		await this.promote(`choices-${hash(authority)}.json`, JSON.stringify(Object.fromEntries(choices)));
	}

	/** Recheck integrity before treating a file as an available artifact. */
	async cached(pkg: ExtensionPackage): Promise<string | undefined> {
		const file = join(this.root, `${pkg.digest}.mjs`);
		const bytes = await readBounded(file, maxArtifact);
		return bytes?.length === pkg.size && hash(bytes) === pkg.digest ? file : undefined;
	}

	/** Fetch, bound and verify before promoting an executable artifact. */
	async install(
		pkg: ExtensionPackage,
		fetch: (offset: number) => Promise<string>,
		progress: (phase: string) => void,
		signal: AbortSignal,
	): Promise<string> {
		const bytes = Buffer.alloc(pkg.size);
		for (let offset = 0; offset < bytes.length; ) {
			signal.throwIfAborted();
			const raw = await fetch(offset);
			if (raw.length > Math.ceil(chunkSize / 3) * 4) throw new Error("Extension chunk exceeds limit");
			const data = Buffer.from(raw, "base64");
			const length = Math.min(chunkSize, bytes.length - offset);
			if (length !== data.length || data.toString("base64") !== raw) throw new Error("Invalid extension chunk");
			data.copy(bytes, offset);
			offset += length;
			progress(`Downloading ${pkg.id} · ${offset} / ${bytes.length} bytes`);
		}
		signal.throwIfAborted();
		progress(`Verifying ${pkg.id}`);
		if (hash(bytes) !== pkg.digest) throw new Error(`Digest mismatch for ${pkg.id}`);
		new TextDecoder("utf-8", { fatal: true }).decode(bytes);
		progress(`Installing ${pkg.id}`);
		return this.promote(`${pkg.digest}.mjs`, bytes, signal);
	}

	private async promote(name: string, data: string | Buffer, signal?: AbortSignal): Promise<string> {
		await mkdir(this.root, { recursive: true, mode: 0o700 });
		const file = join(this.root, name);
		const candidate = join(this.root, `${randomUUID()}.stage`);
		try {
			await writeFile(candidate, data, { mode: 0o600, flag: "wx", signal });
			signal?.throwIfAborted();
			await rename(candidate, file);
			return file;
		} finally {
			await rm(candidate, { force: true });
		}
	}
}

async function readBounded(file: string, limit: number): Promise<Buffer | undefined> {
	try {
		if (!(await lstat(file)).isFile()) return undefined;
		const handle = await open(file, "r");
		try {
			const stats = await handle.stat();
			if (!stats.isFile() || stats.size > limit) return undefined;
			const bytes = Buffer.alloc(stats.size);
			for (let offset = 0; offset < bytes.length; ) {
				const { bytesRead } = await handle.read(bytes, offset, bytes.length - offset, offset);
				if (!bytesRead) return undefined;
				offset += bytesRead;
			}
			return (await handle.stat()).size === stats.size ? bytes : undefined;
		} finally {
			await handle.close();
		}
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
		throw error;
	}
}
