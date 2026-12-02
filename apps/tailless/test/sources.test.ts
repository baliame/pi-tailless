/** Exercise the multi-source startup picker with separate ACP peers and colliding IDs. */
import assert from "node:assert/strict";
import { resolve } from "node:path";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { FrontendApp } from "../src/app.ts";
import { object } from "../src/json.ts";
import { MemoryTerminal } from "./memory-terminal.ts";

async function until(check: () => boolean) {
	for (let tries = 0; tries < 300; tries++) {
		if (check()) return;
		await delay(15);
	}
	throw new Error("Picker did not reach expected state");
}

const launch = { command: process.execPath, args: [resolve(import.meta.dirname, "fixtures/session-peer.mjs")] };
const sources = [
	{ id: "local", kind: "local" as const, launch, peerCwd: "/local/work" },
	{ id: "remote", kind: "remote" as const, launch, peerCwd: "/remote/work" },
];

test(
	"picker startup, Escape, saved workspace, visible-source /new and explicit override",
	{ timeout: 15000 },
	async (t) => {
		const app = new FrontendApp({
			launch,
			peerCwd: "/peer/default",
			extensions: [],
			keybindings: {},
			theme: "dark",
			sources,
		});
		const terminal = new MemoryTerminal();
		app.ui.tui.terminal = terminal;
		t.after(() => app.stop());
		const starting = app.start();
		await until(() => terminal.output.includes("Open a session") && terminal.output.includes("New remote"));
		terminal.input("\u001b");
		await starting;
		assert.equal(app.client.model.visible, undefined);
		app.ui.chooseLive = async (_title, start) =>
			new Promise((resolve) =>
				start((rows) => {
					if (
						rows.some((row) => row.value === "local:retained") &&
						rows.some((row) => row.value === "remote:retained")
					)
						resolve("remote:retained");
				}),
			);
		app.ui.setEditorText("keep this draft");
		app.ui.onSubmit("/sessions");
		await until(() => app.client.model.visible === "retained");
		const remote = app.client;
		assert.equal(remote.model.get("retained").cwd, "/peer/saved");
		app.ui.onSubmit("/new");
		await until(() => remote.model.visible === "new");
		assert.equal(remote.model.get("new").cwd, "/remote/work");
		app.ui.onSubmit("/new local");
		await until(() => app.client !== remote && app.client.model.visible === "new");
		assert.equal(app.client.model.get("new").cwd, "/local/work");
		assert(remote.connected);
		assert.equal(app.ui.getEditorText(), "keep this draft");
		const { methods } = object(await remote.request("_com.example/requests", {}));
		assert(Array.isArray(methods) && !methods.includes("session/prompt"));
	},
);

test("explicit resume bypasses the picker and keeps the selected source", { timeout: 10000 }, async (t) => {
	const app = new FrontendApp({
		launch,
		peerCwd: "/peer/default",
		extensions: [],
		keybindings: {},
		theme: "dark",
		sources,
	});
	app.ui.tui.terminal = new MemoryTerminal();
	t.after(() => app.stop());
	app.ui.chooseLive = async () => {
		throw new Error("Unexpected picker");
	};
	await app.start("retained", undefined, "local");
	assert.equal(app.client.model.visible, "retained");
	assert.equal(app.client.model.get("retained").cwd, "/peer/saved");
});

test("fast local rows remain selectable while remote fails", { timeout: 10000 }, async (t) => {
	const app = new FrontendApp({
		launch,
		peerCwd: "/peer/default",
		extensions: [],
		keybindings: {},
		theme: "dark",
		sources: [sources[0]!, { ...sources[1]!, launch: { command: "nonexistent-tailless-test-command", args: [] } }],
	});
	app.ui.tui.terminal = new MemoryTerminal();
	t.after(() => app.stop());
	app.ui.chooseLive = async (_title, start) =>
		new Promise((resolve) =>
			start((rows) => {
				if (
					rows.some((row) => row.value === "local:retained") &&
					rows.some((row) => row.label.includes("Remote (remote) · unavailable"))
				)
					resolve("local:retained");
			}),
		);
	await app.start();
	assert.equal(app.client.model.visible, "retained");
});
