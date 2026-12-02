/** Product-local configuration; remote directories are never resolved against local paths. */
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import type { KeybindingsConfig, KeyId } from "@earendil-works/pi-tui";
import { array, object, string } from "./json.ts";
import type { Launch } from "./rpc.ts";

export interface SourceConfig {
	id: string;
	kind: "local" | "remote";
	launch: Launch;
	peerCwd: string;
	version?: 1 | 2;
	extensionSigners?: string[];
	profileExtensionSigners?: Record<string, string[]>;
}

export interface Config {
	launch: Launch;
	peerCwd: string;
	extensions: string[];
	keybindings: KeybindingsConfig;
	theme: "dark" | "light";
	experimental?: string[];
	extensionSigners?: string[];
	sources?: SourceConfig[];
}

/** Read the user's explicit launcher and trusted local extension paths. */
export function readConfig(path: string): Config {
	const input = object(JSON.parse(readFileSync(path, "utf8")), "configuration");
	const sources =
		input.sources === undefined
			? undefined
			: array(input.sources).map((value): SourceConfig => {
					const entry = object(value);
					const id = string(entry.id);
					if (!/^[\w.-]+$/.test(id) || (entry.kind !== "local" && entry.kind !== "remote"))
						throw new Error("Invalid source ID or kind");
					const version = entry.version;
					if (version !== undefined && version !== 1 && version !== 2) throw new Error("Invalid ACP lane version");
					return {
						id,
						kind: entry.kind,
						version,
						launch: parseLaunch(entry.endpoint, path),
						peerCwd: string(entry.peerCwd),
						extensionSigners: array(entry.extensionSigners).map((value) => string(value)),
						profileExtensionSigners: Object.fromEntries(
							Object.entries(object(entry.profileExtensionSigners ?? {})).map(([profile, keys]) => [
								profile,
								array(keys).map((key) => string(key)),
							]),
						),
					};
				});
	if (sources && (!sources.length || new Set(sources.map((source) => source.id)).size !== sources.length))
		throw new Error("Expected nonempty sources with distinct IDs");
	const primary = sources?.[0];
	const keys: KeybindingsConfig = {};
	for (const [key, value] of Object.entries(object(input.keybindings ?? {}))) {
		keys[key] = (Array.isArray(value) ? value.map((item) => string(item)) : string(value)) as KeyId | KeyId[];
	}
	const theme = input.theme ?? "dark";
	if (theme !== "dark" && theme !== "light") throw new Error("Theme must be dark or light");
	return {
		launch: primary?.launch ?? parseLaunch(input.endpoint, path),
		peerCwd: primary?.peerCwd ?? string(input.peerCwd, "absolute peerCwd"),
		sources,
		extensions: array(input.extensions).map((item) => resolve(dirname(path), string(item))),
		extensionSigners: array(input.extensionSigners).map((key) => string(key)),
		keybindings: keys,
		theme,
		experimental: array(input.experimental).map((value) => string(value)),
	};
}

function parseLaunch(value: unknown, path: string): Launch {
	const endpoint = object(value);
	const env: Record<string, string> = {};
	for (const [key, value] of Object.entries(object(endpoint.env ?? {})))
		env[key] = string(value, `environment ${key}`);
	return {
		command: string(endpoint.command),
		args: array(endpoint.args).map((item) => string(item)),
		env,
		cwd: endpoint.cwd ? resolve(dirname(path), string(endpoint.cwd)) : undefined,
	};
}
