import PrivateIcpButton from '$icp/components/private-icp/PrivateIcpButton.svelte';
import * as privateIcpServices from '$icp/services/private-icp.services';
import { PRIVATE_ICP_BUTTON } from '$lib/constants/test-ids.constants';
import * as privateIcpAnalytics from '$lib/services/private-icp-analytics.services';
import { HERO_CONTEXT_KEY, initHeroContext } from '$lib/stores/hero.store';
import { modalStore } from '$lib/stores/modal.store';
import { mockAuthStore } from '$tests/mocks/auth.mock';
import en from '$tests/mocks/i18n.mock';
import { mockIdentity } from '$tests/mocks/identity.mock';
import { mockPrivateIcpSnapshot } from '$tests/mocks/private-icp.mock';
import { fireEvent, render } from '@testing-library/svelte';
import { get } from 'svelte/store';

describe('PrivateIcpButton', () => {
	const heroContext = () => {
		const context = initHeroContext();

		context.loading.set(false);

		return new Map<symbol, unknown>([[HERO_CONTEXT_KEY, context]]);
	};

	beforeEach(() => {
		vi.restoreAllMocks();
		modalStore.close();
		mockAuthStore();

		vi.spyOn(privateIcpServices, 'loadPrivateIcp').mockResolvedValue(mockPrivateIcpSnapshot());
		vi.spyOn(privateIcpServices, 'warmUpPrivateIcp').mockResolvedValue();
		vi.spyOn(privateIcpAnalytics, 'trackPrivateIcp').mockImplementation(() => undefined);
	});

	it('is enabled and labelled', () => {
		const { getByTestId } = render(PrivateIcpButton, { context: heroContext() });

		const button = getByTestId(PRIVATE_ICP_BUTTON);

		expect(button).not.toBeDisabled();
		expect(button).toHaveTextContent(en.private_icp.text.private);
		expect(button).toHaveAttribute('aria-label', en.private_icp.text.title);
	});

	it('asks for the background warm-up for the signed-in account when the page shows it', () => {
		render(PrivateIcpButton, { context: heroContext() });

		expect(privateIcpServices.warmUpPrivateIcp).toHaveBeenCalledExactlyOnceWith({
			identity: mockIdentity
		});
	});

	it('asks for no warm-up when signed out', () => {
		mockAuthStore(null);

		render(PrivateIcpButton, { context: heroContext() });

		expect(privateIcpServices.warmUpPrivateIcp).not.toHaveBeenCalled();
	});

	it('opens the Private ICP modal', async () => {
		const { container, getByTestId } = render(PrivateIcpButton, { context: heroContext() });

		await fireEvent.click(getByTestId(PRIVATE_ICP_BUTTON));

		expect(get(modalStore)?.type).toBe('private-icp');
		expect(container).toHaveTextContent(en.private_icp.text.description);
	});
});
