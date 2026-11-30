import { PRIVATE_ICP_KEYS_BASE } from '$env/private-icp.env';
import { privateIcpStore } from '$icp/stores/private-icp.store';
import { ZERO } from '$lib/constants/app.constants';
import { ProgressStepsPrivateIcp } from '$lib/enums/progress-steps';
import type { Identity } from '@icp-sdk/core/agent';
import type {
	OnProgress,
	PrivateEngine,
	Quote,
	SendResult,
	Snapshot,
	StepId
} from 'menese-shielded-icp';
import { clearLocalData } from 'menese-shielded-icp/local-data';

// The engine, its two workers and its two wasm modules load only when Private ICP is opened:
// a session that never opens it downloads none of them and makes no call to the shielded ledger.

const ENGINE_STEP: Record<StepId, ProgressStepsPrivateIcp> = {
	keys: ProgressStepsPrivateIcp.KEYS,
	prepare: ProgressStepsPrivateIcp.PREPARE,
	approve: ProgressStepsPrivateIcp.APPROVE,
	prove: ProgressStepsPrivateIcp.PROVE,
	submit: ProgressStepsPrivateIcp.SUBMIT,
	confirm: ProgressStepsPrivateIcp.CONFIRM
};

export const toProgressStep = (step: StepId): ProgressStepsPrivateIcp => ENGINE_STEP[step];

// One engine per principal, for the identity it was opened with.
interface Entry {
	identity: Identity;
	opening: Promise<PrivateEngine>;
	// Calls using the engine right now.
	users: number;
	// A newer identity of the same principal has its own engine: this one closes once unused.
	replaced: boolean;
	// Closed, or set to close as soon as it has opened.
	closing: boolean;
}

const engines = new Map<string, Entry>();

// Bumped on sign-out: what an engine from before it reads is not kept.
let generation = 0;

// Closes the engine. Never waits on a pending open: an engine that finishes opening after this closes
// itself (see `createEngine`).
const retire = (entry: Entry) => {
	if (entry.closing) {
		return;
	}
	entry.closing = true;
	entry.opening.then((engine) => engine.close()).catch(() => undefined);
};

const createEngine = async (entry: Pick<Entry, 'identity' | 'closing'>): Promise<PrivateEngine> => {
	const { identity } = entry;
	const [
		{ PrivateEngine, mainnet },
		{ default: ProverWorker },
		{ default: ClaimScanWorker },
		{ default: proverWasm },
		{ default: claimScanWasm }
	] = await Promise.all([
		import('menese-shielded-icp'),
		import('menese-shielded-icp/workers/prover?worker'),
		import('menese-shielded-icp/workers/claim-scan?worker'),
		import('menese-shielded-icp/wasm/prover.wasm?url'),
		import('menese-shielded-icp/wasm/claim-scan.wasm?url')
	]);

	const engine = new PrivateEngine({
		network: mainnet({ keysBase: PRIVATE_ICP_KEYS_BASE }),
		identity,
		workers: { prover: () => new ProverWorker(), claimScan: () => new ClaimScanWorker() },
		wasm: { prover: proverWasm, claimScan: claimScanWasm }
	});

	// Opening derives the account's vetKey (one update call to the shielded directory), so it is
	// done once per identity per page load.
	try {
		await engine.open();
	} catch (err: unknown) {
		engine.close();
		throw err;
	}

	// Closed while it opened (signed out): it is not used.
	if (entry.closing) {
		engine.close();
		throw new Error('Private ICP was closed while it opened.');
	}

	return engine;
};

// The engine for this identity. The auth store emits a new Identity object when the session is
// renewed (another tab signing in): an engine keeps the identity it was made with, so a new object
// gets a new engine, and the previous one closes once nothing uses it. The same object again keeps
// the engine, as the signer store does. A failed open is not kept, so the next attempt opens again.
const entryFor = (identity: Identity): Entry => {
	const key = identity.getPrincipal().toText();

	const known = engines.get(key);
	if (known !== undefined && known.identity === identity) {
		return known;
	}

	if (known !== undefined) {
		known.replaced = true;
		if (known.users === 0) {
			retire(known);
		}
	}

	const state = { identity, users: 0, replaced: false, closing: false };
	const entry: Entry = Object.assign(state, { opening: createEngine(state) });

	engines.set(key, entry);
	entry.opening.catch(() => {
		if (engines.get(key) === entry) {
			engines.delete(key);
		}
	});

	return entry;
};

// Runs `use` with the identity's engine, holding it open until `use` settles.
const withEngine = async <T>({
	identity,
	use
}: {
	identity: Identity;
	use: (params: { engine: PrivateEngine; current: () => boolean }) => Promise<T>;
}): Promise<T> => {
	const entry = entryFor(identity);
	const opened = generation;
	entry.users++;

	try {
		const engine = await entry.opening;
		return await use({ engine, current: () => opened === generation });
	} finally {
		entry.users--;
		if (entry.replaced && entry.users === 0) {
			retire(entry);
		}
	}
};

const keep = ({
	identity,
	snapshot,
	current
}: {
	identity: Identity;
	snapshot: Snapshot;
	current: () => boolean;
}): Snapshot => {
	// Nothing read by an engine from before a sign-out goes back into the store.
	if (current()) {
		const key = identity.getPrincipal().toText();
		privateIcpStore.update((all) => ({ ...all, [key]: { ...snapshot } }));
	}
	return snapshot;
};

const onEngineProgress =
	(progress: (step: ProgressStepsPrivateIcp) => void): OnProgress =>
	({ step }) =>
		progress(toProgressStep(step));

// Opens the engine for this principal if needed, then reads the private balance, the payments waiting
// to be claimed and this account's own unclaimed sends from the ledger.
export const loadPrivateIcp = ({ identity }: { identity: Identity }): Promise<Snapshot> =>
	withEngine({
		identity,
		use: async ({ engine, current }) => keep({ identity, snapshot: await engine.sync(), current })
	});

// What an action will cost and take, worked out before anything is sent.
export const quotePrivateIcp = ({
	identity,
	kind,
	amount,
	to
}: {
	identity: Identity;
	kind: 'makePrivate' | 'send' | 'moveOut';
	amount: bigint;
	to?: string;
}): Promise<Quote> =>
	withEngine({ identity, use: ({ engine }) => engine.quote({ kind, amountE8s: amount, to }) });

// The quote for claiming a payment or taking one back. The engine's `quote` does not cover these: each
// is one transfer that spends the payment's notes, so it is always possible, costs the ledger's transfer
// fee out of the payment, and takes the steps the engine's `claim` / `takeBack` report (the proof keys
// first, when this device has not loaded them yet).
export const quotePrivateIcpPayment = ({ identity }: { identity: Identity }): Promise<Quote> =>
	withEngine({
		identity,
		use: ({ engine }) =>
			Promise.resolve({
				possible: true,
				reason: null,
				privateFeesE8s: engine.fees.sendE8s,
				publicFeesE8s: ZERO,
				claimable: false,
				steps: [...(engine.keysCached ? [] : (['keys'] as const)), 'prove', 'submit', 'confirm']
			})
	});

interface ActionParams {
	identity: Identity;
	progress: (step: ProgressStepsPrivateIcp) => void;
}

const run = <T>({
	identity,
	progress,
	action
}: ActionParams & {
	action: (params: { engine: PrivateEngine; onProgress: OnProgress }) => Promise<T>;
}): Promise<T> => {
	progress(ProgressStepsPrivateIcp.INITIALIZATION);

	return withEngine({
		identity,
		use: async ({ engine, current }) => {
			try {
				return await action({ engine, onProgress: onEngineProgress(progress) });
			} finally {
				// Every action syncs once it is accepted; a refused one leaves the balance as it was.
				keep({ identity, snapshot: engine.snapshot, current });
			}
		}
	});
};

export const makeIcpPrivate = ({
	amount,
	...params
}: ActionParams & { amount: bigint }): Promise<void> =>
	run({
		...params,
		action: ({ engine, onProgress }) => engine.makePrivate({ amountE8s: amount, onProgress })
	});

export const sendIcpPrivately = ({
	to,
	amount,
	...params
}: ActionParams & { to: string; amount: bigint }): Promise<SendResult> =>
	run({
		...params,
		action: ({ engine, onProgress }) => engine.sendPrivately({ to, amountE8s: amount, onProgress })
	});

export const claimPrivateIcpPayment = ({
	paymentId,
	...params
}: ActionParams & { paymentId: string }): Promise<void> =>
	run({
		...params,
		action: ({ engine, onProgress }) => engine.claim({ paymentId, onProgress })
	});

export const takeBackPrivateIcpPayment = ({
	paymentId,
	...params
}: ActionParams & { paymentId: string }): Promise<void> =>
	run({
		...params,
		action: ({ engine, onProgress }) => engine.takeBack({ paymentId, onProgress })
	});

export const moveIcpOutOfPrivate = ({
	amount,
	...params
}: ActionParams & { amount: bigint }): Promise<void> =>
	run({
		...params,
		action: ({ engine, onProgress }) => engine.moveOut({ amountE8s: amount, onProgress })
	});

// Files this account's private address in the shielded directory, so others can pay it directly
// rather than with a claimable payment.
export const enablePrivateIcp = ({ identity }: { identity: Identity }): Promise<void> =>
	withEngine({
		identity,
		use: async ({ engine, current }) => {
			await engine.enable();
			keep({ identity, snapshot: engine.snapshot, current });
		}
	});

// On sign-out with storage clearing: closes every open engine and deletes what the engine kept on this
// device (its note cache and proving-key cache). Neither holds a secret, but either shows that the
// device has used Private ICP. `clearLocalData` is the package's small local-data module (no
// dependencies), imported statically so sign-out never waits on loading it.
//
// Sign-out never waits on the network: an engine still opening (downloads, the directory call) is not
// awaited, and closes itself when its open settles. An action in progress stops with its engine.
export const clearIdbPrivateIcp = async (): Promise<void> => {
	generation++;
	const open = [...engines.values()];
	engines.clear();
	privateIcpStore.set({});

	open.forEach(retire);

	await clearLocalData();
};
