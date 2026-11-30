<script lang="ts">
	import { nonNullish } from '@dfinity/utils';
	import { onMount } from 'svelte';
	import PrivateIcpModal from '$icp/components/private-icp/PrivateIcpModal.svelte';
	import { warmUpPrivateIcp } from '$icp/services/private-icp.services';
	import ButtonHero from '$lib/components/hero/ButtonHero.svelte';
	import IconShield from '$lib/components/icons/IconShield.svelte';
	import { PRIVATE_ICP_BUTTON } from '$lib/constants/test-ids.constants';
	import { authIdentity } from '$lib/derived/auth.derived';
	import { isBusy } from '$lib/derived/busy.derived';
	import { modalPrivateIcp } from '$lib/derived/modal.derived';
	import { i18n } from '$lib/stores/i18n.store';
	import { modalStore } from '$lib/stores/modal.store';

	const modalId = Symbol();

	// On a device where this account has used Private ICP, it is opened in the background, so the
	// balance is ready when the user opens it. Other sessions load nothing (see warmUpPrivateIcp).
	onMount(() => {
		if (nonNullish($authIdentity)) {
			warmUpPrivateIcp({ identity: $authIdentity });
		}
	});
</script>

<!-- Not gated on the page's outflow state: that follows the ICP balance, and a user whose ICP is
	 all private still needs to open this to move it out. -->
<ButtonHero
	ariaLabel={$i18n.private_icp.text.title}
	disabled={$isBusy}
	onclick={() => modalStore.openPrivateIcp(modalId)}
	testId={PRIVATE_ICP_BUTTON}
>
	{#snippet icon()}
		<IconShield size="24" />
	{/snippet}
	{#snippet label()}
		{$i18n.private_icp.text.private}
	{/snippet}
</ButtonHero>

{#if $modalPrivateIcp && $modalStore?.id === modalId}
	<PrivateIcpModal />
{/if}
