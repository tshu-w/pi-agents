import { ExtensionEditorComponent, type AgentSession, type ExtensionRunner } from "@earendil-works/pi-coding-agent";
import { AsyncLocalStorage, AsyncResource } from "node:async_hooks";
import { customMessage, MESSAGE_TYPE, nodes } from "../agents/registry.ts";
import { deferred } from "../agents/wait.ts";
import type { RpcChannel } from "./rpc.ts";

type Patchable = Record<PropertyKey, any>;
export interface DialogHost { attached(): boolean; onChange(listener: () => void): () => void; }
export interface Job { channel: RpcChannel; prompts: { message: string; images?: unknown[] }[]; stopped: boolean; admitting: number; ended: Promise<void>; end(): void; }
export interface Lane { admitting: number; changed: Set<() => void>; holder?: Job; deferred: number; waiting: Job[]; draining: boolean; }

const shared: {
	patched: boolean;
	sessions: WeakMap<object, AgentSession>;
	forwards: WeakMap<object, (record: object) => void>;
	lanes: WeakMap<object, Lane>;
	host?: DialogHost;
	admit?: (session: AgentSession, job: Job, text: string, options: Patchable) => Promise<void>;
} = (globalThis as Patchable)[Symbol.for("pi-agents.rpc")] ??= { patched: false, sessions: new WeakMap(), forwards: new WeakMap(), lanes: new WeakMap() };

export function lane(session: object): Lane {
	let current = shared.lanes.get(session);
	if (!current) shared.lanes.set(session, current = { admitting: 0, changed: new Set(), deferred: 0, waiting: [], draining: false });
	return current;
}

function sharedUI(ui: Patchable, manager: object): Patchable {
	const forward = (record: object) => shared.forwards.get(manager)?.(record);
	const dialog = <T>(cancelled: T, show: (signal: AbortSignal) => Promise<T>): Promise<T> => {
		const host = shared.host;
		if (!host) return show(new AbortController().signal);
		if (!host.attached()) return Promise.resolve(cancelled);
		const controller = new AbortController();
		const stop = host.onChange(() => { if (!host.attached()) controller.abort(); });
		return show(controller.signal).finally(stop);
	};
	const sig = (a: AbortSignal, b?: AbortSignal) => b ? AbortSignal.any([a, b]) : a;
	return {
		...ui,
		select: (title: string, options: string[], opts?: Patchable) => dialog(undefined, s => ui.select(title, options, { ...opts, signal: sig(s, opts?.signal) })),
		confirm: (title: string, message: string, opts?: Patchable) => dialog(false, s => ui.confirm(title, message, { ...opts, signal: sig(s, opts?.signal) })),
		input: (title: string, placeholder?: string, opts?: Patchable) => dialog(undefined, s => ui.input(title, placeholder, { ...opts, signal: sig(s, opts?.signal) })),
		editor: (title: string, prefill?: string) => dialog(undefined, s => ui.custom((tui: any, _t: unknown, kb: any, done: (r: string | undefined) => void) => {
			s.addEventListener("abort", () => done(undefined), { once: true });
			return new ExtensionEditorComponent(tui, kb, title, prefill, done, () => done(undefined), undefined, shared.sessions.get(manager)?.settingsManager.getExternalEditorCommand());
		})),
		custom: (factory: (...args: any[]) => unknown, opts?: unknown) => dialog(undefined, s => ui.custom((tui: unknown, theme: unknown, kb: unknown, done: (r: unknown) => void) => {
			let cancelled = false;
			s.addEventListener("abort", () => { cancelled = true; done(undefined); }, { once: true });
			return Promise.resolve(factory(tui, theme, kb, done)).then((c: any) => (cancelled && c?.dispose?.(), c));
		}, opts)),
		notify: (message: string, type?: string) => { ui.notify(message, type); forward({ method: "notify", message, notifyType: type }); },
		setStatus: (key: string, text: string | undefined) => { ui.setStatus(key, text); forward({ method: "setStatus", statusKey: key, statusText: text }); },
		setWidget: (key: string, content: unknown, opts?: Patchable) => { ui.setWidget(key, content, opts); if (content === undefined || Array.isArray(content)) forward({ method: "setWidget", widgetKey: key, widgetLines: content, widgetPlacement: opts?.placement }); },
		setTitle: (title: string) => { ui.setTitle(title); forward({ method: "setTitle", title }); },
		pasteToEditor: (text: string) => { ui.pasteToEditor(text); forward({ method: "set_editor_text", text }); },
		setEditorText: (text: string) => { ui.setEditorText(text); forward({ method: "set_editor_text", text }); },
	};
}

export const agentSession = (manager: object): AgentSession | undefined => shared.sessions.get(manager);
export const setDialogHost = (host: DialogHost): void => { shared.host = host; };
export const admit = (session: AgentSession, job: Job, text: string, options: Patchable): Promise<void> => shared.admit!(session, job, text, options);
export const forwardUI = (manager: object, forward?: (record: object) => void): void => { forward ? shared.forwards.set(manager, forward) : shared.forwards.delete(manager); };

export function takeQueued(agent: AgentSession["agent"]) {
	const queues = agent as unknown as Record<"steeringQueue" | "followUpQueue", { messages: any[] }>;
	const steering = queues.steeringQueue.messages.slice(), followUps = queues.followUpQueue.messages.slice();
	agent.clearAllQueues();
	const ours = (m: any): m is Parameters<AgentSession["agent"]["steer"]>[0] & ReturnType<typeof customMessage> => m.role === "custom" && m.customType === MESSAGE_TYPE;
	for (const m of steering) if (!ours(m)) agent.steer(m);
	for (const m of followUps) if (!ours(m)) agent.followUp(m);
	return [...steering, ...followUps].filter(ours);
}

export function steerQueued(agent: AgentSession["agent"] | undefined): boolean {
	return Boolean(agent && (agent as unknown as { steeringQueue: { messages: any[] } }).steeringQueue.messages
		.some(m => !(m.role === "custom" && m.customType === MESSAGE_TYPE && m.details?.delivery === "write")));
}

export function installQueuePatches(Session: typeof AgentSession): void {
	const session = Session.prototype as unknown as Patchable, key = Symbol.for("pi-agents:queue-patched");
	if (session[key]) return;
	session[key] = true;
	const rootNode = (self: AgentSession) => { const n = nodes.get(self.sessionManager.getSessionId()); return n && n.ownerId === undefined ? n : undefined; };
	const { clearQueue, abort } = session;
	session.clearQueue = function (this: AgentSession) {
		if (!rootNode(this)) return clearQueue.call(this);
		const kept = takeQueued(this.agent), cleared = clearQueue.call(this);
		for (const m of kept) m.details.delivery === "followUp" ? this.agent.followUp(m) : this.agent.steer(m);
		return cleared;
	};
	session.abort = async function (this: AgentSession) {
		const node = rootNode(this);
		if (!node) return abort.call(this);
		if (this.isStreaming) { node.stopped = true; node.reportsStopped?.(); }
		const drain = async () => { for (const m of takeQueued(this.agent)) await this.sendCustomMessage(m, { triggerTurn: false }); };
		await drain();
		const res = await abort.call(this);
		await drain();
		return res;
	};
}

export function installRpcPatches(Session: typeof AgentSession, Runner: typeof ExtensionRunner): void {
	if (shared.patched) return;
	shared.patched = true;
	const session = Session.prototype as Patchable;
	const { bindExtensions: bind, prompt, _startRun: startRun } = session;
	const admissions = new WeakMap<object, Promise<void>>();
	const admitting = new AsyncLocalStorage<{ session: object; active: boolean; job?: Job }>();
	const doAdmit = (self: AgentSession, store: { session: object; active: boolean; job?: Job }, text: string, options?: Patchable) => {
		const cur = lane(self);
		cur.admitting++;
		if (store.job) store.job.admitting++;
		const done = () => {
			if (!store.active) return;
			store.active = false;
			cur.admitting--;
			if (store.job) store.job.admitting--;
			for (const fn of cur.changed) fn();
		};
		return admitting.run(store, () => prompt.call(self, text, { ...options, preflightResult: (d: string) => { done(); options?.preflightResult?.(d); } })).finally(done);
	};
	shared.admit = (self, job, text, options) => doAdmit(self, { session: self, active: true, job }, text, options);

	session.bindExtensions = function (this: Patchable, ...args: unknown[]) {
		shared.sessions.set(this.sessionManager, this as AgentSession);
		const deferredList: Patchable = this._deferredSettledActions;
		deferredList.push = (...actions: (() => Promise<unknown>)[]) => Array.prototype.push.apply(deferredList, actions.map((action) => {
			const store = admitting.getStore(), bound = AsyncResource.bind(action);
			return () => {
				const holder = lane(this).holder;
				if (!holder || (store?.session === this && store.job === holder)) return bound();
				bound().catch((e: unknown) => this.extensionRunner.emitError({ extensionPath: "<runtime>", event: "agent_settled", error: e instanceof Error ? e.message : String(e) }));
			};
		}));
		return bind.apply(this, args);
	};
	session.prompt = async function (this: AgentSession, text: string, options?: Patchable) {
		const store = admitting.getStore(), cur = lane(this);
		if (store?.session === this && store.active) return doAdmit(this, { session: this, active: true, job: store.job }, text, options);
		if (store?.session === this && store.job && store.job === cur.holder) return shared.admit!(this, store.job, text, options ?? {});
		const blocked = () => cur.holder && !this.isStreaming;
		for (;;) {
			while (blocked()) await cur.holder!.ended;
			const turn = deferred(), prev = admissions.get(this) ?? Promise.resolve();
			admissions.set(this, prev.then(() => turn.promise));
			await prev;
			if (blocked()) { turn.resolve(); continue; }
			try { return await doAdmit(this, { session: this, active: true }, text, { ...options, preflightResult: (d: string) => { turn.resolve(); options?.preflightResult?.(d); } }); }
			finally { turn.resolve(); }
		}
	};
	const heldByOther = (self: Patchable) => { const cur = lane(self), s = admitting.getStore(); return cur.holder !== undefined && (s?.session !== self || s.job !== cur.holder); };
	session._startRun = async function (this: Patchable, trigger: Patchable, onStarted?: () => void) {
		if (!heldByOther(this)) return startRun.call(this, trigger, onStarted);
		const cur = lane(this);
		do { cur.deferred++; try { while (cur.holder) await cur.holder.ended; } finally { cur.deferred--; } } while (heldByOther(this));
		if (this._isEmittingAgentSettled) return void this._deferredSettledActions.push(() => this._startRun(trigger, onStarted));
		if (this.isStreaming) {
			if (trigger.messageType === "custom") this.agent.followUp(trigger.message);
			else void this._queueFollowUp(trigger.prompt, trigger.images);
			return void onStarted?.();
		}
		return startRun.call(this, trigger, onStarted);
	};
	const runner = Runner.prototype as Patchable, setUI = runner.setUIContext;
	runner.setUIContext = function (this: Patchable, ui: Patchable | undefined, mode: string) {
		return setUI.call(this, ui && mode === "tui" ? sharedUI(ui, this.sessionManager) : ui, mode);
	};
}
