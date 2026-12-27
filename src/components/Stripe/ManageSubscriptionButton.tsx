import { cloneElement } from 'react';
import { trpc } from '~/utils/trpc';
import { redirectToPayment } from '~/components/Buzz/payment-redirect';

export function StripeManageSubscriptionButton({ children }: { children: React.ReactElement }) {
  const { mutate, isPending: isLoading } =
    trpc.stripe.createManageSubscriptionSession.useMutation();

  const handleClick = () => {
    mutate(undefined, {
      onSuccess: (data) => {
        redirectToPayment(data.url);
      },
    });
  };

  return cloneElement(children, { onClick: handleClick, loading: isLoading });
}
