/** Independent frontend connections and a single interactive source-aware picker. */
import { AcpClient } from "./client.ts";
import type { SourceConfig } from "./config.ts";
import { extensionManager } from "./extension-manifest.ts";
import type { ExtensionSync } from "./extension-sync.ts";
import { array, message, type ObjectValue, object, optionalObject, string } from "./json.ts";
import type { ClientProtocolModule } from "./modules.ts";
import type { FrontendUI } from "./ui.ts";

interface Source extends SourceConfig {
	client: AcpClient;
	opening?: Promise<void>;
	lanes: Set<AcpClient>;
}
interface Row {
	id: string;
	cwd: string;
	label: string;
}
const profiles = "org.pi-acp.hub/profiles";

export class Sources {
	private sources: Source[];
	private ui: FrontendUI;
	visible?: { id: string; client: AcpClient };
	private modules: ClientProtocolModule[];
	private sync: ExtensionSync;
	constructor(config: SourceConfig[], ui: FrontendUI, modules: ClientProtocolModule[], sync: ExtensionSync) {
		this.ui = ui;
		this.modules = modules;
		this.sync = sync;
		this.sources = config.map((entry) => {
			const client = this.makeClient(entry);
			ui.observeClient(client, label(entry));
			return { ...entry, client, lanes: new Set([client]) };
		});
	}

	private makeClient(source: SourceConfig): AcpClient {
		const client = new AcpClient();
		client.declare(extensionManager, { version: 1 });
		if (source.kind === "remote") for (const module of this.modules) client.use(module);
		return client;
	}

	private async working(source: Source, route: ObjectValue | undefined, mode: "fresh" | "reconnect" = "fresh") {
		return this.sync.prepare(
			source.client,
			{
				identity: JSON.stringify([source.id, source.launch, source.version]),
				label: label(source),
				signers: source.extensionSigners ?? [],
				profiles: source.profileExtensionSigners,
			},
			route,
			() => this.makeClient(source),
			async (client, version) => {
				this.ui.observeClient(client, label(source));
				await client.connect({ timeoutMs: 5000, ...source.launch }, version);
			},
			mode,
		);
	}

	/** Disconnect every connector on frontend exit, not the underlying hosts. */
	disconnectAll(): void {
		for (const source of this.sources) for (const client of source.lanes) client.disconnect();
	}

	/** Render rows as each source answers, with actions available from the beginning. */
	async pick(): Promise<void> {
		const states = new Map(this.sources.map((source) => [source, { rows: [] as Row[], state: "loading…" }]));
		let selection = new Map<string, () => Promise<void>>();
		let done = false;
		const value = await this.ui.chooseLive("Open a session", (update) => {
			const render = () => {
				if (done) return;
				selection = new Map();
				const options: { value: string; label: string }[] = [];
				for (const kind of ["local", "remote"] as const) {
					if (!this.sources.some((source) => source.kind === kind)) continue;
					selection.set(`new:${kind}`, () => this.create(kind));
					options.push({ value: `new:${kind}`, label: `+ New ${kind} session` });
				}
				for (const [source, state] of states) {
					if (state.state)
						options.push({ value: `status:${source.id}`, label: `${label(source)} · ${state.state}` });
					for (const row of state.rows) {
						const key = `${source.id}:${row.id}`;
						options.push({ value: key, label: `${label(source)} · ${row.label}` });
						selection.set(key, () => this.open(source, row.id, row.cwd));
					}
				}
				update(options);
			};
			render();
			for (const [source, state] of states)
				void this.rows(source)
					.then(
						(rows) => {
							state.rows = rows;
							state.state = rows.length ? "" : "no saved sessions";
						},
						(error: unknown) => {
							state.state = `unavailable: ${message(error)}`;
						},
					)
					.then(render);
		});
		done = true;
		if (value) await selection.get(value)?.();
	}

	/** Create on the visible or explicitly selected source, never fall back on failure. */
	async create(target?: string): Promise<void> {
		const source = await this.select(target ?? this.visible?.id);
		if (!source) return;
		await this.ready(source);
		let profile: string | undefined;
		if (source.kind === "local" && optionalObject(source.client.capability(profiles)).version === 1) {
			const available = array(object(await source.client.request("_org.pi-acp.hub/list_profiles", {})).profiles).map(
				(value) => object(value),
			);
			if (!available.length) throw new Error("No compatible local harness profiles");
			const preferred =
				available.find((entry) => entry.default === true) ?? (available.length === 1 ? available[0] : undefined);
			profile = preferred
				? string(preferred.id)
				: await this.ui.select(
						"Local harness profile",
						available.map((entry) => string(entry.id)),
					);
			if (!profile) return;
		}
		const working = await this.working(source, profile ? { profile } : undefined);
		if (!working) return;
		const metadata: ObjectValue = {};
		if (profile) metadata["org.pi-acp.hub/profile"] = profile;
		if (working.binding) metadata[extensionManager] = working.binding;
		const id = await working.client.newSession(source.peerCwd, [], metadata);
		this.show(source, working.client);
		if (working.binding) this.watch(source, working.client, id, source.peerCwd);
	}

	/** Resume a supplied ID without opening the startup picker. */
	async resume(target: string, id: string): Promise<void> {
		const source = this.sources.find((source) => source.id === target);
		if (!source || !id) throw new Error("Resume requires an explicit configured source and session ID");
		const row = (await this.rows(source)).find((candidate) => candidate.id === id);
		if (!row) throw new Error(`Session not listed by ${label(source)}`);
		await this.open(source, row.id, row.cwd);
	}

	private async rows(source: Source): Promise<Row[]> {
		await this.ready(source);
		return (await source.client.listSessions()).map((value) => {
			const row = object(value);
			const id = string(row.sessionId);
			const cwd = string(row.cwd);
			return {
				id,
				cwd,
				label: `${typeof row.title === "string" && row.title ? `${row.title} · ` : ""}${id} · ${cwd}`.replace(
					/[\x00-\x1f\x7f]/g,
					" ",
				),
			};
		});
	}

	private async open(source: Source, id: string, cwd: string): Promise<void> {
		await this.ready(source);
		this.ui.setStatus("opening-source", `${label(source)} · opening ${id}…`);
		try {
			const active = [...source.lanes].find((client) => client.model.sessions.get(id)?.active);
			if (active) {
				active.model.visible = id;
				active.model.changed();
				this.show(source, active);
				return;
			}
			await this.attach(source, id, cwd, "fresh");
		} finally {
			this.ui.setStatus("opening-source", undefined);
		}
	}

	private async attach(source: Source, id: string, cwd: string, mode: "fresh" | "reconnect", previous?: AcpClient) {
		const routed = optionalObject(source.client.capability(profiles)).version === 1;
		const working = await this.working(source, routed ? { sessionId: id } : undefined, mode);
		if (!working) return;
		await working.client.resume(id, cwd, working.binding ? { [extensionManager]: working.binding } : undefined);
		source.lanes.add(working.client);
		if (!previous || this.visible?.client === previous) this.show(source, working.client);
		if (working.binding && mode === "fresh") this.watch(source, working.client, id, cwd);
	}

	private watch(source: Source, client: AcpClient, id: string, cwd: string): void {
		client.onTransportLost = () => {
			client.onTransportLost = undefined;
			void (async () => {
				await this.ui.releaseExtensions(client);
				await this.ready(source);
				await this.attach(source, id, cwd, "reconnect", client);
			})().catch((error: unknown) =>
				this.ui.notify(`${label(source)} · reconnect failed: ${message(error)}. Use /resume.`),
			);
		};
	}

	private async select(target?: string): Promise<Source | undefined> {
		const exact = this.sources.find((entry) => entry.id === target);
		if (exact) return exact;
		const candidates = this.sources.filter((entry) => target === undefined || entry.kind === target);
		if (!candidates.length) throw new Error(`Unknown session source: ${target}`);
		if (candidates.length === 1) return candidates[0];
		const picked = await this.ui.select(
			"Choose a source",
			candidates.map((entry) => label(entry)),
		);
		return candidates.find((entry) => label(entry) === picked);
	}

	private ready(source: Source): Promise<void> {
		if (source.client.connected) return Promise.resolve();
		source.opening ??= source.client.connect({ timeoutMs: 5000, ...source.launch }, source.version).finally(() => {
			source.opening = undefined;
		});
		return source.opening;
	}

	private show(source: Source, client: AcpClient): void {
		source.lanes.add(client);
		this.visible = { id: source.id, client };
		this.ui.showClient(client, label(source));
	}
}

function label(source: SourceConfig): string {
	return `${source.kind === "local" ? "Local" : "Remote"} (${source.id})`;
}
