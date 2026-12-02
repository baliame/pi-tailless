/** Reconcile a selected authority's extensions before admitting a session. */
import type { AcpClient } from "./client.ts";
import { type Choice, ExtensionCache } from "./extension-cache.ts";
import {
	type ExtensionChoice,
	type ExtensionPackage,
	extensionArtifact,
	extensionManager,
	extensionManifest,
	parseOffer,
	parseSigners,
	signer,
	supportsManager,
} from "./extension-manifest.ts";
import { message, type ObjectValue, object, string } from "./json.ts";
import type { FrontendUI } from "./ui.ts";

export interface ExtensionAuthority {
	identity: string;
	label: string;
	signers: string[];
	profiles?: Record<string, string[]>;
}

interface Selection {
	pkg: ExtensionPackage;
	pin?: string;
	file?: string;
	approved: boolean;
}

interface Prepared {
	client: AcpClient;
	binding?: ObjectValue;
}

export class ExtensionSync {
	private ui: FrontendUI;
	private cache: ExtensionCache;
	private lifetime = new AbortController();
	private managed = new Map<string, Prepared>();
	private connections = new Set<AcpClient>();
	private pending?: AbortController;

	constructor(ui: FrontendUI, cache = new ExtensionCache()) {
		this.ui = ui;
		this.cache = cache;
	}

	/** Cancel pending transfers and close only the working connections this manager opened. */
	stop(): void {
		this.lifetime.abort();
		for (const client of this.connections) client.disconnect();
		this.connections.clear();
		this.managed.clear();
	}

	/** Negotiate the selected route; the bootstrap connection never activates optional packages. */
	async prepare(
		bootstrap: AcpClient,
		authority: ExtensionAuthority,
		route: ObjectValue | undefined,
		working: (version: 1 | 2) => AcpClient,
		connect: (client: AcpClient, version: 1 | 2) => Promise<void>,
		mode: "fresh" | "reconnect" = "fresh",
	): Promise<Prepared | undefined> {
		if (!supportsManager(bootstrap.capability(extensionManager))) return { client: bootstrap };
		if (this.pending) throw new Error("An extension synchronization is already pending");
		const attempt = new AbortController();
		this.pending = attempt;
		const signal = AbortSignal.any([attempt.signal, this.lifetime.signal]);
		const stopListening = this.ui.onExtensionCancel(() => attempt.abort());
		try {
			const reply = await bootstrap.request(extensionManifest, route ?? {}, signal);
			const offer = parseOffer(reply, route ? "hub" : "direct");
			if (!offer) return { client: bootstrap };
			const scope = JSON.stringify([authority.identity, offer.profile ?? null]);
			const trusted = parseSigners(
				offer.profile && authority.profiles && Object.hasOwn(authority.profiles, offer.profile)
					? authority.profiles[offer.profile]!
					: authority.signers,
			);
			const choices = await this.cache.choices(scope);
			const selections = await Promise.all(
				offer.packages.map(async (pkg): Promise<Selection> => {
					const pin = pkg.abi === 1 ? signer(pkg, trusted) : undefined;
					const prior = choices.get(pkg.id);
					return {
						pkg,
						pin,
						file: pin ? await this.cache.cached(pkg) : undefined,
						approved:
							!!pin &&
							prior !== undefined &&
							prior !== "skip" &&
							prior.version === pkg.version &&
							prior.digest === pkg.digest &&
							prior.signer === pin,
					};
				}),
			);
			const previous = this.managed.get(scope);
			const offered = new Set(offer.packages.map(({ id }) => id));
			const removed = [...choices].filter(([id, choice]) => choice !== "skip" && !offered.has(id));
			const old = previous?.binding?.enabled;
			if (
				previous &&
				Array.isArray(old) &&
				old.some((value) => {
					const entry = object(value);
					return !selections.some(
						({ pkg, approved, file }) =>
							approved &&
							file &&
							pkg.id === entry.id &&
							pkg.version === entry.version &&
							pkg.digest === entry.digest,
					);
				})
			) {
				await this.ui.releaseExtensions(previous.client);
				this.managed.delete(scope);
			}
			const selected = await this.select(authority.label, selections, removed, previous, mode, signal);
			if (!selected) return undefined;
			let active = selections.filter(({ pkg, pin }) => pin && selected.has(pkg.id));
			let result: Prepared;
			for (;;) {
				const binding: ObjectValue = {
					offer: offer.offer,
					enabled: active.map(({ pkg: { id, version, digest } }) => ({ id, version, digest })),
					...(offer.profile ? { profile: offer.profile } : {}),
				};
				try {
					await this.stage(bootstrap, offer.offer, active, signal);
					result = await this.activate(scope, binding, active, bootstrap, working, connect, signal);
					break;
				} catch (error) {
					if (signal.aborted || mode === "reconnect" || !active.length) throw error;
					const action = await this.ui.select(
						`Extension synchronization failed: ${message(error)}`,
						["Retry", "Continue with core only"],
						signal,
					);
					if (!action) return undefined;
					if (action === "Continue with core only") {
						selected.clear();
						active = [];
					}
				}
			}
			if (previous && result.client !== previous.client) await this.ui.releaseExtensions(previous.client);
			if (mode === "fresh" && (selections.length || removed.length)) {
				for (const { pkg, pin } of selections)
					if (pin)
						choices.set(
							pkg.id,
							selected.has(pkg.id) ? { version: pkg.version, digest: pkg.digest, signer: pin } : "skip",
						);
				for (const [id] of removed) choices.delete(id);
				await this.cache.remember(scope, choices);
			}
			return result;
		} catch (error) {
			if (signal.aborted) return undefined;
			throw new Error(`Extensions from ${authority.label}: ${message(error)}`, { cause: error });
		} finally {
			stopListening();
			this.pending = undefined;
			this.ui.setStatus("extension-sync", undefined);
		}
	}

	private async select(
		label: string,
		offered: Selection[],
		removed: [string, Choice][],
		previous: Prepared | undefined,
		mode: "fresh" | "reconnect",
		signal: AbortSignal,
	): Promise<Set<string> | undefined> {
		if (mode === "reconnect") {
			const old = previous?.binding?.enabled;
			const prior = Array.isArray(old) ? old.map((entry) => object(entry)) : [];
			return new Set(
				offered
					.filter(
						({ pkg, approved, file }) =>
							approved &&
							file &&
							prior.some(
								(entry) => entry.id === pkg.id && entry.version === pkg.version && entry.digest === pkg.digest,
							),
					)
					.map(({ pkg }) => pkg.id),
			);
		}
		if (!removed.length && offered.every(({ approved, file }) => approved && file))
			return new Set(offered.map(({ pkg }) => pkg.id));
		const rows: ExtensionChoice[] = offered.map(({ pkg, pin, file, approved }) => ({
			id: pkg.id,
			selected: approved,
			blocked: !pin,
			label: `${pkg.name} (${pkg.id} ${pkg.version}, ${pkg.digest.slice(0, 12)}) · ${!pin ? "blocked: untrusted or incompatible" : file ? "cached" : `download ${pkg.size} bytes`}`,
		}));
		for (const [id] of removed) rows.push({ id, label: `${id} · no longer offered`, selected: false, blocked: true });
		return this.ui.chooseExtensions(label, rows, signal);
	}

	private async stage(bootstrap: AcpClient, offer: string, active: Selection[], signal: AbortSignal): Promise<void> {
		for (const [index, item] of active.entries()) {
			if (item.file) continue;
			const progress = (phase: string) =>
				this.ui.setStatus("extension-sync", `${index + 1}/${active.length} · ${phase} · Esc cancels`);
			progress(`Downloading ${item.pkg.id}`);
			item.file = await this.cache.install(
				item.pkg,
				async (offset) =>
					string(
						object(
							await bootstrap.request(
								extensionArtifact,
								{ offer, id: item.pkg.id, digest: item.pkg.digest, offset },
								signal,
							),
						).data,
					),
				progress,
				signal,
			);
		}
	}

	private async activate(
		scope: string,
		binding: ObjectValue,
		active: Selection[],
		bootstrap: AcpClient,
		working: (version: 1 | 2) => AcpClient,
		connect: (client: AcpClient, version: 1 | 2) => Promise<void>,
		signal: AbortSignal,
	): Promise<Prepared> {
		const previous = this.managed.get(scope);
		if (previous?.client.connected && JSON.stringify(previous.binding) === JSON.stringify(binding)) return previous;
		// An empty selection uses the original core-only bootstrap, preserving transient stdio peers.
		if (!active.length) {
			this.managed.delete(scope);
			return { client: bootstrap, binding };
		}
		const client = working(bootstrap.version);
		const host = this.ui.extensionScope(client);
		try {
			for (const { pkg } of active) {
				signal.throwIfAborted();
				this.ui.setStatus("extension-sync", `Reloading ${pkg.id}`);
				const file = await this.cache.cached(pkg);
				if (!file) throw new Error(`Verified cache entry unavailable: ${pkg.id}`);
				await host.loadVerified(file);
			}
			signal.throwIfAborted();
			client.declare(extensionManager, { version: 1, ...binding });
			await connect(client, bootstrap.version);
			signal.throwIfAborted();
			if (!supportsManager(client.capability(extensionManager)))
				throw new Error("Extension manager disappeared; connect again");
			const result = { client, binding };
			this.connections.add(client);
			this.managed.set(scope, result);
			return result;
		} catch (error) {
			client.disconnect();
			await this.ui.releaseExtensions(client);
			throw error;
		}
	}
}
