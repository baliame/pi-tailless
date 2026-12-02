/** Validate the negotiated management protocol independently of any extension package. */
import { createHash, createPublicKey, type KeyObject, verify } from "node:crypto";
import { array, type Json, object, optionalObject, string } from "./json.ts";

export const extensionManager = "org.pi-acp.extensions/manage";
export const extensionManifest = "_org.pi-acp.extensions/manifest";
export const extensionArtifact = "_org.pi-acp.extensions/read_artifact";
export const chunkSize = 64 * 1024;
export const maxArtifact = 8 * 1024 * 1024;
const hex = /^[a-f0-9]{64}$/;

export interface PackageIdentity {
	id: string;
	version: string;
	digest: string;
}

export interface ExtensionPackage extends PackageIdentity {
	name: string;
	abi: number;
	size: number;
	signature: string;
}

export interface Offer {
	offer: string;
	packages: ExtensionPackage[];
	profile?: string;
}

export interface ExtensionChoice {
	id: string;
	label: string;
	selected: boolean;
	blocked?: boolean;
}

/** Digest the exact bytes or canonical representation used by the manager. */
export function hash(bytes: string | Buffer): string {
	return createHash("sha256").update(bytes).digest("hex");
}

/** Parse and confirm the peer's claimed canonical offer fingerprint. */
export function parseOffer(raw: Json, route: "direct" | "hub"): Offer | undefined {
	const record = object(raw);
	const profile = route === "hub" ? string(record.profile) : undefined;
	if (route === "hub" && (!profile || !/^[\w.-]{1,64}$/.test(profile))) throw new Error("Invalid extension profile");
	if (route === "hub" && record.supported === false) return undefined;
	if (route === "hub" && record.supported !== true) throw new Error("Invalid extension profile response");
	const offer = string(record.offer);
	if (!hex.test(offer) || !Array.isArray(record.packages) || record.packages.length > 64)
		throw new Error("Invalid extension offer");
	let size = 0;
	const seen = new Set<string>();
	const packages = array(record.packages).map((value) => {
		const entry = object(value);
		const id = string(entry.id),
			name = string(entry.name),
			version = string(entry.version);
		const digest = string(entry.digest),
			signature = string(entry.signature);
		const length = entry.size,
			abi = entry.abi;
		if (
			!/^[\w.-]{1,100}$/.test(id) ||
			seen.has(id) ||
			!name ||
			name.length > 100 ||
			/[\p{Cc}\p{Cf}]/u.test(name) ||
			!/^[\w.+-]{1,64}$/.test(version) ||
			!hex.test(digest) ||
			!/^[\w-]{86}$/.test(signature) ||
			typeof length !== "number" ||
			!Number.isSafeInteger(length) ||
			length < 1 ||
			length > maxArtifact ||
			typeof abi !== "number" ||
			!Number.isSafeInteger(abi) ||
			abi < 1
		)
			throw new Error("Invalid extension manifest entry");
		seen.add(id);
		size += length;
		return { id, name, version, digest, signature, size: length, abi };
	});
	packages.sort((a, b) => (a.id < b.id ? -1 : 1));
	if (
		size > 32 * 1024 * 1024 ||
		hash(
			JSON.stringify(
				packages.map(({ id, name, version, abi, digest, size, signature }) => [
					id,
					name,
					version,
					abi,
					digest,
					size,
					signature,
				]),
			),
		) !== offer
	)
		throw new Error("Extension manifest fingerprint or size mismatch");
	return { offer, packages, profile };
}

/** Compile local trust pins; remote keys are never accepted. */
export function parseSigners(pems: string[]): { key: KeyObject; pin: string }[] {
	return pems.map((pem) => {
		if (!pem.startsWith("-----BEGIN PUBLIC KEY-----"))
			throw new Error("Extension signer must be a public SPKI PEM key");
		const key = createPublicKey(pem);
		if (key.asymmetricKeyType !== "ed25519") throw new Error("Extension signer must be Ed25519");
		return { key, pin: hash(key.export({ type: "spki", format: "der" })) };
	});
}

/** Check a signature over the exact package identity, ABI, digest and length. */
export function signer(pkg: ExtensionPackage, signers: ReturnType<typeof parseSigners>): string | undefined {
	const encoded = JSON.stringify([extensionManager, 1, pkg.id, pkg.version, pkg.abi, pkg.digest, pkg.size]);
	return signers.find(({ key }) => verify(null, Buffer.from(encoded), key, Buffer.from(pkg.signature, "base64url")))
		?.pin;
}

/** Return true only if the peer declared a supported manager. */
export function supportsManager(capability: Json | undefined): boolean {
	return optionalObject(capability).version === 1;
}
