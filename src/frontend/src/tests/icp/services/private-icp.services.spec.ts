import {
	claimPrivateIcpPayment,
	clearIdbPrivateIcp,
	enablePrivateIcp,
	findPrivateIcpPayment,
	loadPrivateIcp,
	makeIcpPrivate,
	moveIcpOutOfPrivate,
	quotePrivateIcp,
	quotePrivateIcpPayment,
	sendIcpPrivately,
	takeBackPrivateIcpPayment,
	toProgressStep,
	warmUpPrivateIcp
} from '$icp/services/private-icp.services';
import { privateIcpStore } from '$icp/stores/private-icp.store';
import { ZERO } from '$lib/constants/app.constants';
import { ProgressStepsPrivateIcp } from '$lib/enums/progress-steps';
import {
	mockIdentity,
	mockPrincipal,
	mockPrincipal2,
	mockPrincipalText
} from '$tests/mocks/identity.mock';
import type { Identity } from '@icp-sdk/core/agent';
import type { FindPaymentResult, IncomingPayment, OnProgress, Snapshot } from 'menese-shielded-icp';
import { get } from 'svelte/store';

const engine = vi.hoisted(() => ({
	created: [] as { identity: unknown; keysBase: string }[],
	failNextOpen: false,
	instances: [] as unknown[],
	// When set, `open` (or an action) waits for it: an open stalled on the network, an action in progress.
	openGate: undefined as Promise<void> | undefined,
	actGate: undefined as Promise<void> | undefined,
	found: { error: 'reference-not-found' } as FindPaymentResult
}));

const deferred = () => {
	let resolve: () => void = () => undefined;
	const promise = new Promise<void>((done) => (resolve = done));
	return { promise, resolve };
};

const snapshotOf = (privateE8s: bigint): Snapshot => ({
	privateE8s,
	publicE8s: 500_000_000n,
	noteCount: 2,
	incoming: [],
	pendingSent: [],
	received: [],
	registered: true
});

vi.mock('menese-shielded-icp', () => {
	class PrivateEngine {
		snapshot = snapshotOf(ZERO);
		fees = { sendE8s: 10_000_000n, moveOutBps: 30, ledgerE8s: 10_000n };
		keysCached = false;
		open = vi.fn(() => {
			if (engine.failNextOpen) {
				engine.failNextOpen = false;
				return Promise.reject(new Error('directory unreachable'));
			}
			return engine.openGate ?? Promise.resolve();
		});
		sync = vi.fn(() => {
			this.snapshot = snapshotOf(100_000_000n);
			return Promise.resolve(this.snapshot);
		});
		quote = vi.fn(() =>
			Promise.resolve({
				possible: true,
				reason: null,
				privateFeesE8s: 10_000_000n,
				publicFeesE8s: ZERO,
				claimable: false,
				steps: ['prove', 'submit', 'confirm']
			})
		);
		enable = vi.fn(() => Promise.resolve());
		findPayment = vi.fn(() => Promise.resolve(engine.found));
		close = vi.fn();
		private act = async ({ onProgress }: { onProgress: OnProgress }) => {
			onProgress({ step: 'prove', fraction: 0.4 });
			await engine.actGate;
			onProgress({ step: 'submit', fraction: 0.8 });
			this.snapshot = snapshotOf(50_000_000n);
		};
		makePrivate = vi.fn(this.act);
		moveOut = vi.fn(this.act);
		claim = vi.fn(this.act);
		takeBack = vi.fn(this.act);
		sendPrivately = vi.fn(async (args: { onProgress: OnProgress }) => {
			await this.act(args);
			return { claimable: false, reference: '48213-0-7' };
		});
		constructor({ identity, network }: { identity: unknown; network: { keysBase: string } }) {
			engine.created.push({ identity, keysBase: network.keysBase });
			engine.instances.push(this);
		}
	}
	return { PrivateEngine, mainnet: ({ keysBase }: { keysBase: string }) => ({ keysBase }) };
});
vi.mock('menese-shielded-icp/workers/prover?worker', () => ({ default: class {} }));
vi.mock('menese-shielded-icp/workers/claim-scan?worker', () => ({ default: class {} }));
vi.mock('menese-shielded-icp/wasm/prover.wasm?url', () => ({ default: '/prover.wasm' }));
vi.mock('menese-shielded-icp/wasm/claim-scan.wasm?url', () => ({ default: '/claim-scan.wasm' }));
const clearLocalData = vi.hoisted(() => vi.fn(() => Promise.resolve()));
vi.mock('menese-shielded-icp/local-data', () => ({ clearLocalData }));

interface MockEngine {
	open: ReturnType<typeof vi.fn>;
	sync: ReturnType<typeof vi.fn>;
	quote: ReturnType<typeof vi.fn>;
	close: ReturnType<typeof vi.fn>;
	makePrivate: ReturnType<typeof vi.fn>;
	sendPrivately: ReturnType<typeof vi.fn>;
	claim: ReturnType<typeof vi.fn>;
	takeBack: ReturnType<typeof vi.fn>;
	moveOut: ReturnType<typeof vi.fn>;
	enable: ReturnType<typeof vi.fn>;
	findPayment: ReturnType<typeof vi.fn>;
	fees: { sendE8s: bigint };
	keysCached: boolean;
}
const instance = (index: number): MockEngine => engine.instances[index] as MockEngine;

const otherIdentity = { getPrincipal: () => mockPrincipal2 } as unknown as Identity;
// The same account after its session is renewed in another tab: a new Identity object.
const renewedIdentity = { getPrincipal: () => mockPrincipal } as unknown as Identity;

describe('private-icp.services', () => {
	beforeEach(async () => {
		await clearIdbPrivateIcp();
		engine.created.length = 0;
		engine.instances.length = 0;
		engine.failNextOpen = false;
		engine.openGate = undefined;
		engine.actGate = undefined;
		engine.found = { error: 'reference-not-found' };
		clearLocalData.mockClear();
	});

	describe('loadPrivateIcp', () => {
		it('opens one engine per principal and reuses it', async () => {
			await loadPrivateIcp({ identity: mockIdentity });
			await loadPrivateIcp({ identity: mockIdentity });

			expect(engine.created).toHaveLength(1);
			expect(instance(0).open).toHaveBeenCalledOnce();
			expect(instance(0).sync).toHaveBeenCalledTimes(2);
		});

		it('passes the identity and the configured keys location to the engine', async () => {
			await loadPrivateIcp({ identity: mockIdentity });

			expect(engine.created[0]).toEqual({ identity: mockIdentity, keysBase: '/zk-keys' });
		});

		it('opens a separate engine for another principal', async () => {
			await loadPrivateIcp({ identity: mockIdentity });
			await loadPrivateIcp({ identity: otherIdentity });

			expect(engine.created).toHaveLength(2);
		});

		it('keeps the snapshot by principal', async () => {
			const snapshot = await loadPrivateIcp({ identity: mockIdentity });

			expect(snapshot.privateE8s).toBe(100_000_000n);
			expect(get(privateIcpStore)[mockPrincipalText]?.privateE8s).toBe(100_000_000n);
		});

		it("opens a new engine when the account's session is renewed, and closes the previous one", async () => {
			await loadPrivateIcp({ identity: mockIdentity });
			await loadPrivateIcp({ identity: renewedIdentity });

			expect(engine.created).toHaveLength(2);
			expect(engine.created[1]?.identity).toBe(renewedIdentity);

			await vi.waitFor(() => expect(instance(0).close).toHaveBeenCalledOnce());

			await loadPrivateIcp({ identity: renewedIdentity });

			expect(engine.created).toHaveLength(2);
			expect(instance(1).close).not.toHaveBeenCalled();
		});

		it('keeps the previous engine open until the action using it settles', async () => {
			await loadPrivateIcp({ identity: mockIdentity });

			const action = deferred();
			engine.actGate = action.promise;
			const running = makeIcpPrivate({
				identity: mockIdentity,
				amount: 100_000_000n,
				progress: () => undefined
			});

			await vi.waitFor(() => expect(instance(0).makePrivate).toHaveBeenCalledOnce());
			engine.actGate = undefined;

			await loadPrivateIcp({ identity: renewedIdentity });

			expect(instance(0).close).not.toHaveBeenCalled();

			action.resolve();
			await running;

			await vi.waitFor(() => expect(instance(0).close).toHaveBeenCalledOnce());

			expect(instance(1).close).not.toHaveBeenCalled();
		});

		it('opens again after a failed open', async () => {
			engine.failNextOpen = true;

			await expect(loadPrivateIcp({ identity: mockIdentity })).rejects.toThrow(
				'directory unreachable'
			);

			await loadPrivateIcp({ identity: mockIdentity });

			expect(engine.created).toHaveLength(2);
			expect(instance(1).open).toHaveBeenCalledOnce();
		});
	});

	describe('quotePrivateIcp', () => {
		it('asks the engine with the kind, amount and recipient', async () => {
			const quote = await quotePrivateIcp({
				identity: mockIdentity,
				kind: 'send',
				amount: 20_000_000n,
				to: mockPrincipalText
			});

			expect(instance(0).quote).toHaveBeenCalledWith({
				kind: 'send',
				amountE8s: 20_000_000n,
				to: mockPrincipalText
			});
			expect(quote.privateFeesE8s).toBe(10_000_000n);
		});
	});

	describe('quotePrivateIcpPayment', () => {
		it("costs the ledger's transfer fee, and lists the proof keys while this device has none", async () => {
			const quote = await quotePrivateIcpPayment({ identity: mockIdentity });

			expect(quote).toEqual({
				possible: true,
				reason: null,
				privateFeesE8s: 10_000_000n,
				publicFeesE8s: ZERO,
				claimable: false,
				steps: ['keys', 'prove', 'submit', 'confirm']
			});
			expect(instance(0).quote).not.toHaveBeenCalled();
		});

		it('follows the fee the ledger sets', async () => {
			await loadPrivateIcp({ identity: mockIdentity });
			instance(0).fees.sendE8s = 20_000_000n;

			const quote = await quotePrivateIcpPayment({ identity: mockIdentity });

			expect(quote.privateFeesE8s).toBe(20_000_000n);
		});

		it('leaves out the proof keys once they are loaded', async () => {
			await loadPrivateIcp({ identity: mockIdentity });
			instance(0).keysCached = true;

			const quote = await quotePrivateIcpPayment({ identity: mockIdentity });

			expect(quote.steps).toEqual(['prove', 'submit', 'confirm']);
		});
	});

	describe('actions', () => {
		const actions = [
			{
				name: 'makeIcpPrivate',
				run: (progress: (s: ProgressStepsPrivateIcp) => void) =>
					makeIcpPrivate({ identity: mockIdentity, amount: 30_000_000n, progress }),
				method: 'makePrivate' as const,
				args: { amountE8s: 30_000_000n }
			},
			{
				name: 'sendIcpPrivately',
				run: (progress: (s: ProgressStepsPrivateIcp) => void) =>
					sendIcpPrivately({
						identity: mockIdentity,
						to: mockPrincipalText,
						amount: 20_000_000n,
						progress
					}),
				method: 'sendPrivately' as const,
				args: { to: mockPrincipalText, amountE8s: 20_000_000n }
			},
			{
				name: 'claimPrivateIcpPayment',
				run: (progress: (s: ProgressStepsPrivateIcp) => void) =>
					claimPrivateIcpPayment({ identity: mockIdentity, paymentId: 'otk', progress }),
				method: 'claim' as const,
				args: { paymentId: 'otk' }
			},
			{
				name: 'takeBackPrivateIcpPayment',
				run: (progress: (s: ProgressStepsPrivateIcp) => void) =>
					takeBackPrivateIcpPayment({ identity: mockIdentity, paymentId: 'otk', progress }),
				method: 'takeBack' as const,
				args: { paymentId: 'otk' }
			},
			{
				name: 'moveIcpOutOfPrivate',
				run: (progress: (s: ProgressStepsPrivateIcp) => void) =>
					moveIcpOutOfPrivate({ identity: mockIdentity, amount: 10_000_000n, progress }),
				method: 'moveOut' as const,
				args: { amountE8s: 10_000_000n }
			}
		];

		it.each(actions)('$name calls the engine with its arguments', async ({ run, method, args }) => {
			await run(() => {});

			expect(instance(0)[method]).toHaveBeenCalledWith(expect.objectContaining(args));
		});

		it.each(actions)('$name reports the engine steps as progress steps', async ({ run }) => {
			const steps: ProgressStepsPrivateIcp[] = [];

			await run((step) => steps.push(step));

			expect(steps).toEqual([
				ProgressStepsPrivateIcp.INITIALIZATION,
				ProgressStepsPrivateIcp.PROVE,
				ProgressStepsPrivateIcp.SUBMIT
			]);
		});

		it.each(actions)('$name keeps the snapshot after the action', async ({ run }) => {
			await run(() => {});

			expect(get(privateIcpStore)[mockPrincipalText]?.privateE8s).toBe(50_000_000n);
		});

		it('keeps the snapshot and passes the error on when the engine refuses', async () => {
			await loadPrivateIcp({ identity: mockIdentity });
			instance(0).moveOut.mockRejectedValueOnce(
				new Error('The ledger refused moving out (REJECT:x). Nothing was moved.')
			);

			await expect(
				moveIcpOutOfPrivate({ identity: mockIdentity, amount: 1n, progress: () => {} })
			).rejects.toThrow('Nothing was moved.');
			expect(get(privateIcpStore)[mockPrincipalText]?.privateE8s).toBe(100_000_000n);
		});

		it('returns the payment reference of a send', async () => {
			const result = await sendIcpPrivately({
				identity: mockIdentity,
				to: mockPrincipalText,
				amount: 1n,
				progress: () => {}
			});

			expect(result).toEqual({ claimable: false, reference: '48213-0-7' });
		});
	});

	describe('findPrivateIcpPayment', () => {
		const payment: IncomingPayment = {
			id: 'otk-1',
			amountE8s: 15_000_000n,
			parts: 2,
			reference: '41-42-3',
			orderId: null,
			receivedAt: 0
		} as unknown as IncomingPayment;

		it('returns what the engine finds by the reference, without reading the balance', async () => {
			engine.found = { payment };

			const result = await findPrivateIcpPayment({ identity: mockIdentity, reference: '41-42-3' });

			expect(result).toEqual({ payment });
			expect(instance(0).findPayment).toHaveBeenCalledWith({ reference: '41-42-3' });
			expect(instance(0).sync).not.toHaveBeenCalled();
		});

		it('passes on why nothing was found', async () => {
			engine.found = { error: 'payment-settled' };

			await expect(
				findPrivateIcpPayment({ identity: mockIdentity, reference: '41-42-3' })
			).resolves.toEqual({ error: 'payment-settled' });
		});

		it('lists the payment with the others once the balance has been read', async () => {
			await loadPrivateIcp({ identity: mockIdentity });
			engine.found = { payment };

			await findPrivateIcpPayment({ identity: mockIdentity, reference: '41-42-3' });

			const stored = get(privateIcpStore)[mockPrincipalText];

			expect(stored?.incoming).toEqual([payment]);
			expect(stored?.privateE8s).toBe(100_000_000n);
		});

		it('stores nothing before the balance has been read', async () => {
			engine.found = { payment };

			await findPrivateIcpPayment({ identity: mockIdentity, reference: '41-42-3' });

			expect(get(privateIcpStore)).toEqual({});
		});

		it('stores nothing from a claim refused before the balance was read', async () => {
			engine.found = { payment };
			await findPrivateIcpPayment({ identity: mockIdentity, reference: '41-42-3' });
			instance(0).claim.mockRejectedValueOnce(new Error('REJECT:nullifier-spent'));

			await expect(
				claimPrivateIcpPayment({
					identity: mockIdentity,
					paymentId: payment.id,
					progress: () => undefined
				})
			).rejects.toThrow('REJECT:nullifier-spent');

			expect(get(privateIcpStore)).toEqual({});
		});
	});

	describe('warmUpPrivateIcp', () => {
		it('loads nothing on a device where this account has not opened Private ICP', async () => {
			await warmUpPrivateIcp({ identity: mockIdentity });

			expect(engine.created).toHaveLength(0);
		});

		it('reads the balance in the background once this account has opened it on this device', async () => {
			await loadPrivateIcp({ identity: mockIdentity });

			await warmUpPrivateIcp({ identity: mockIdentity });

			expect(instance(0).sync).toHaveBeenCalledTimes(2);
		});

		it('loads nothing for another account on the same device', async () => {
			await loadPrivateIcp({ identity: mockIdentity });

			await warmUpPrivateIcp({ identity: otherIdentity });

			expect(engine.created).toHaveLength(1);
		});

		it('forgets on sign-out that this device used it', async () => {
			await loadPrivateIcp({ identity: mockIdentity });
			await clearIdbPrivateIcp();

			await warmUpPrivateIcp({ identity: mockIdentity });

			expect(engine.created).toHaveLength(1);
		});

		it('leaves a failure to the open the user makes', async () => {
			await loadPrivateIcp({ identity: mockIdentity });
			engine.failNextOpen = true;

			await expect(warmUpPrivateIcp({ identity: renewedIdentity })).resolves.toBeUndefined();
		});

		it('shares its read with the modal opening meanwhile', async () => {
			await loadPrivateIcp({ identity: mockIdentity });
			const opening = deferred();
			engine.openGate = opening.promise;

			const warming = warmUpPrivateIcp({ identity: renewedIdentity });
			const modal = loadPrivateIcp({ identity: renewedIdentity });
			opening.resolve();
			await Promise.all([warming, modal]);

			expect(instance(1).sync).toHaveBeenCalledOnce();
		});
	});

	describe('enablePrivateIcp', () => {
		it('files the private address through the engine', async () => {
			await enablePrivateIcp({ identity: mockIdentity });

			expect(instance(0).enable).toHaveBeenCalledOnce();
		});
	});

	describe('toProgressStep', () => {
		it('maps every engine step', () => {
			expect(
				(['keys', 'prepare', 'approve', 'prove', 'submit', 'confirm'] as const).map(toProgressStep)
			).toEqual([
				ProgressStepsPrivateIcp.KEYS,
				ProgressStepsPrivateIcp.PREPARE,
				ProgressStepsPrivateIcp.APPROVE,
				ProgressStepsPrivateIcp.PROVE,
				ProgressStepsPrivateIcp.SUBMIT,
				ProgressStepsPrivateIcp.CONFIRM
			]);
		});
	});

	describe('clearIdbPrivateIcp', () => {
		it('closes open engines, forgets the snapshots and deletes the local data', async () => {
			await loadPrivateIcp({ identity: mockIdentity });

			await clearIdbPrivateIcp();

			expect(instance(0).close).toHaveBeenCalledOnce();
			expect(get(privateIcpStore)).toEqual({});
			expect(clearLocalData).toHaveBeenCalledOnce();
		});

		it('does not wait for an engine still opening, and closes it once it opens', async () => {
			const open = deferred();
			engine.openGate = open.promise;

			const loading = loadPrivateIcp({ identity: mockIdentity });
			await vi.waitFor(() => expect(instance(0).open).toHaveBeenCalledOnce());

			// Resolves while the open is still stalled.
			await clearIdbPrivateIcp();

			expect(clearLocalData).toHaveBeenCalledOnce();
			expect(instance(0).close).not.toHaveBeenCalled();

			open.resolve();

			await expect(loading).rejects.toThrow('closed while it opened');
			expect(instance(0).close).toHaveBeenCalledOnce();
			expect(instance(0).sync).not.toHaveBeenCalled();
			expect(get(privateIcpStore)).toEqual({});
		});

		it('stops an action in progress and keeps nothing it read', async () => {
			await loadPrivateIcp({ identity: mockIdentity });

			const action = deferred();
			engine.actGate = action.promise;
			const running = moveIcpOutOfPrivate({
				identity: mockIdentity,
				amount: 100_000_000n,
				progress: () => undefined
			});
			await vi.waitFor(() => expect(instance(0).moveOut).toHaveBeenCalledOnce());

			await clearIdbPrivateIcp();

			await vi.waitFor(() => expect(instance(0).close).toHaveBeenCalledOnce());

			action.resolve();
			await running;

			expect(get(privateIcpStore)).toEqual({});
		});

		it('opens a new engine after clearing', async () => {
			await loadPrivateIcp({ identity: mockIdentity });
			await clearIdbPrivateIcp();
			await loadPrivateIcp({ identity: mockIdentity });

			expect(engine.created).toHaveLength(2);
		});
	});
});
