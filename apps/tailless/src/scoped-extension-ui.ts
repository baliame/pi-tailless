/** Gate managed presentation effects to the lane that owns them. */
import type { UI } from "./extensions.ts";

type Effect = () => () => void;

export class ScopedExtensionUI {
	readonly ui: UI;
	private effects = new Map<string | symbol, { apply: Effect; clear?: () => void }>();
	private visible = false;

	constructor(base: UI) {
		const set = (key: string | symbol, effect?: Effect) => {
			this.effects.get(key)?.clear?.();
			this.effects.delete(key);
			if (effect) this.effects.set(key, { apply: effect, clear: this.visible ? effect() : undefined });
			return () => set(key);
		};
		this.ui = {
			select: (title, items, signal) =>
				this.visible ? base.select(title, items, signal) : Promise.resolve(undefined),
			input: (title, value, signal) =>
				this.visible ? base.input(title, value, signal) : Promise.resolve(undefined),
			confirm: (title, text, signal) => (this.visible ? base.confirm(title, text, signal) : Promise.resolve(false)),
			custom: (factory, options) => (this.visible ? base.custom(factory, options) : Promise.resolve(undefined)),
			notify: (text) => {
				if (this.visible) base.notify(text);
			},
			getEditorText: () => (this.visible ? base.getEditorText() : ""),
			setEditorText: (text) => {
				if (this.visible) base.setEditorText(text);
			},
			setTheme: (theme) => {
				if (this.visible) base.setTheme(theme);
			},
			get theme() {
				return base.theme;
			},
			setTitle: (value) => {
				if (this.visible) base.setTitle(value);
			},
			setStatus: (key, value) => {
				set(
					`status:${key}`,
					value === undefined
						? undefined
						: () => {
								base.setStatus(key, value);
								return () => base.setStatus(key, undefined);
							},
				);
			},
			setWidget: (key, value, placement) => {
				set(
					`widget:${key}`,
					value === undefined
						? undefined
						: () => {
								base.setWidget(key, value, placement);
								return () => base.setWidget(key, undefined);
							},
				);
			},
			setHeader: (value) => {
				set(
					"header",
					value
						? () => {
								base.setHeader(value);
								return () => base.setHeader(undefined);
							}
						: undefined,
				);
			},
			setFooter: (value) => {
				set(
					"footer",
					value
						? () => {
								base.setFooter(value);
								return () => base.setFooter(undefined);
							}
						: undefined,
				);
			},
			setEditorComponent: (value) => {
				set(
					"editor",
					value
						? () => {
								base.setEditorComponent(value);
								return () => base.setEditorComponent(undefined);
							}
						: undefined,
				);
			},
			addAutocompleteProvider: (factory) => set(Symbol(), () => base.addAutocompleteProvider(factory)),
			onTerminalInput: (handler) => set(Symbol(), () => base.onTerminalInput(handler)),
		};
	}

	/** Show or remove this lane's widgets, chrome and input subscriptions. */
	show(visible: boolean): void {
		if (this.visible === visible) return;
		this.visible = visible;
		for (const effect of this.effects.values()) {
			if (visible) effect.clear = effect.apply();
			else {
				effect.clear?.();
				effect.clear = undefined;
			}
		}
	}
}
