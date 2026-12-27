import { clearBuzzBalance } from '~/components/Buzz/buzz-balance-reuse';
import { cloneElement } from 'react';
import { getClientStripe } from '~/utils/get-client-stripe';
import { trpc } from '~/utils/trpc';
import Router from 'next/router';
import { LoginPopover } from '~/components/LoginPopover/LoginPopover';

export function DonateButton({ children }: { children: React.ReactElement }) {
  const { mutate, isPending: isLoading } = trpc.stripe.createDonateSession.useMutation({
    async onSuccess({ sessionId, url }) {
      if (url) Router.push(url);
      else {
        const stripe = await getClientStripe();
        if (!stripe) {
          return;
        }
        clearBuzzBalance(); // a credit may land while no tab listens to signals
        await stripe.redirectToCheckout({ sessionId });
      }
    },
  });

  const handleClick = () => mutate({ returnUrl: location.href });

  return (
    <LoginPopover>
      {cloneElement(children, { onClick: handleClick, loading: isLoading })}
    </LoginPopover>
  );
}
