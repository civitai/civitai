import { Button, Divider, Group, Paper, Stack, Tabs, Text, Title } from '@mantine/core';
import { Tooltip } from '~/components/MantineOverlays';
import { IconAlertTriangle, IconExternalLink, IconInfoCircle, IconX } from '@tabler/icons-react';
import { FEATURE_NOTICES } from '~/components/Alerts/notice-registry';
import { useFeatureNotice } from '~/components/Alerts/useFeatureNotice';
import { outerCardStyle } from '~/components/Buzz/CryptoDeposit/crypto-deposit.constants';

type OnrampService = {
  name: string;
  description: string;
  tip?: string;
  disclaimer?: React.ReactNode;
  url: string;
};

type OnrampRegion = {
  value: string;
  label: string;
  banner?: React.ReactNode;
  services: OnrampService[];
};

const batchWalletTooltip =
  "Some exchanges bundle withdrawals in a way NowPayments (our crypto payment provider) doesn't automatically pick up. Your funds are safe, but you'd need to contact support to get your Buzz credited.";

function SelfCustodyHint({ label }: { label: string }) {
  return (
    <Tooltip
      label={batchWalletTooltip}
      withArrow
      multiline
      w={280}
      events={{ hover: true, focus: true, touch: true }}
    >
      <Text
        span
        style={{
          textDecorationLine: 'underline',
          textDecorationStyle: 'dotted',
          cursor: 'help',
        }}
      >
        {label}
      </Text>
    </Tooltip>
  );
}

const NETWORK_REMINDER =
  'Send on the network shown with your deposit address. Other networks aren\u2019t credited.';

const regions: OnrampRegion[] = [
  {
    value: 'us',
    label: 'US',
    services: [
      {
        name: 'PayPal',
        description: 'Buy PYUSD in the PayPal app and send it to the address above.',
        url: 'https://www.paypal.com/myaccount/crypto',
      },
      {
        name: 'Cash App',
        description: 'Buy Bitcoin and send it directly from Cash App.',
        url: 'https://cash.app',
      },
      {
        name: 'Venmo',
        description: 'Buy crypto in Venmo, then send to this address.',
        url: 'https://venmo.com',
      },
      {
        name: 'Coinbase',
        description: 'Free USDC withdrawals on Base — the lowest fee option.',
        tip: 'USDC on Base has the lowest fees, if your deposit address shows Base.',
        url: 'https://www.coinbase.com',
      },
      {
        name: 'Peer',
        description:
          'Buy crypto from other people using Venmo, Cash App, PayPal, or Zelle — no exchange account needed.',
        url: 'https://www.peer.xyz/swap?tab=buy',
      },
    ],
  },
  {
    value: 'europe',
    label: 'Europe',
    banner: (
      <>
        Using an exchange? Route crypto through a self-custody wallet first &mdash;{' '}
        <SelfCustodyHint label="direct exchange sends aren't always detected" />.
      </>
    ),
    services: [
      {
        name: 'Revolut',
        description: 'If you already have Revolut, crypto buying is built right into the app.',
        url: 'https://www.revolut.com',
      },
      {
        name: 'MoonPay',
        description: 'Buy USDC directly to your wallet with a card — no exchange account needed.',
        url: 'https://www.moonpay.com',
      },
      {
        name: 'Kraken',
        description: 'Reputable exchange with low fees, licensed in multiple EU countries.',
        url: 'https://www.kraken.com',
      },
      {
        name: 'Coinbase',
        description: 'Free USDC withdrawals on Base — the lowest fee option.',
        tip: 'USDC on Base has the lowest fees, if your deposit address shows Base.',
        url: 'https://www.coinbase.com',
      },
      {
        name: 'Peer',
        description:
          'Buy crypto from other people using Revolut, Wise, Monzo, or PayPal — no exchange account needed.',
        url: 'https://www.peer.xyz/swap?tab=buy',
      },
    ],
  },
  {
    value: 'asia',
    label: 'Asia',
    services: [
      {
        name: 'Binance',
        description:
          'Dominant across Southeast Asia with USDC on Base support and local currency P2P.',
        tip: 'USDC on Base has the lowest fees, if your deposit address shows Base.',
        url: 'https://www.binance.com',
      },
      {
        name: 'OKX',
        description:
          'Licensed in Singapore and Dubai, great mobile app with a built-in Web3 wallet.',
        url: 'https://www.okx.com',
      },
      {
        name: 'Bybit',
        description: 'Popular across Asia with 15 language support and a $2 minimum purchase.',
        url: 'https://www.bybit.com',
      },
      {
        name: 'MoonPay',
        description:
          'Buy USDC with a card and have it sent directly to your wallet — no exchange needed.',
        url: 'https://www.moonpay.com',
      },
      {
        name: 'Peer',
        description:
          'Buy crypto from other people using Wise or PayPal — no exchange account needed.',
        url: 'https://www.peer.xyz/swap?tab=buy',
      },
    ],
  },
  {
    value: 'latam',
    label: 'Latin America',
    services: [
      {
        name: 'Binance',
        description: 'Universal across Latin America with P2P trading for local currencies.',
        tip: 'USDC on Base has the lowest fees, if your deposit address shows Base.',
        url: 'https://www.binance.com',
      },
      {
        name: 'Bitso',
        description: 'Largest Latin American exchange — supports MXN, BRL, ARS, and COP.',
        url: 'https://www.bitso.com',
      },
      {
        name: 'MoonPay',
        description:
          'Buy USDC with a card in one step — works across most Latin American countries.',
        url: 'https://www.moonpay.com',
      },
      {
        name: 'Peer',
        description:
          'Buy crypto from other people using Mercado Pago, PayPal, or Wise — no exchange account needed.',
        url: 'https://www.peer.xyz/swap?tab=buy',
      },
    ],
  },
  {
    value: 'other',
    label: 'Other',
    services: [
      {
        name: 'MoonPay',
        description:
          'Available in 160+ countries. Buy crypto with a card, Apple Pay, or Google Pay — sent directly to your wallet.',
        tip: 'Easiest option if you don\u2019t want to create an exchange account.',
        url: 'https://www.moonpay.com',
      },
      {
        name: 'Transak',
        description:
          'Available in 150+ countries. Integrates with Trust Wallet and MetaMask for in-wallet purchases.',
        url: 'https://www.transak.com',
      },
      {
        name: 'Binance',
        description: 'Available in 180+ countries with P2P trading for local currencies.',
        url: 'https://www.binance.com',
      },
      {
        name: 'Peer',
        description:
          'Buy crypto from other people using Wise, Revolut, or PayPal — no exchange account needed.',
        url: 'https://www.peer.xyz/swap?tab=buy',
      },
    ],
  },
];

export function useOnrampDismissed() {
  return useFeatureNotice(FEATURE_NOTICES.cryptoOnrampGuidance).isDismissed;
}

export function OnrampGuidance() {
  const { isDismissed, dismiss } = useFeatureNotice(FEATURE_NOTICES.cryptoOnrampGuidance);

  if (isDismissed) return null;

  return (
    <Paper p="lg" radius="md" withBorder style={outerCardStyle}>
      <Group justify="space-between" mb="xs">
        <Group gap="xs">
          <IconInfoCircle size={20} className="text-blue-500" />
          <Title order={5}>New to crypto?</Title>
        </Group>
        <Button
          variant="subtle"
          size="xs"
          color="gray"
          onClick={() => dismiss()}
          leftSection={<IconX size={14} />}
        >
          Dismiss
        </Button>
      </Group>
      <Stack gap="sm">
        <Text size="sm" c="dimmed">
          You&rsquo;ll need a crypto app to buy and send crypto to Civitai. Pick your region below
          for the easiest options. Whichever you use,{' '}
          <Text span fw={600}>
            send on the exact network shown with your deposit address
          </Text>
          : crypto sent on any other network isn&rsquo;t credited. USDC on Base has the lowest fees.
        </Text>
        <Tabs defaultValue="us" variant="pills">
          <Tabs.List mb="sm">
            {regions.map((r) => (
              <Tabs.Tab key={r.value} value={r.value} size="xs">
                {r.label}
              </Tabs.Tab>
            ))}
          </Tabs.List>
          {regions.map((region) => (
            <Tabs.Panel key={region.value} value={region.value}>
              <Paper
                radius="sm"
                withBorder
                className="bg-gray-50 dark:bg-white/[0.03] border border-gray-200 dark:border-white/10"
              >
                {region.banner && (
                  <>
                    <Group
                      gap={6}
                      p="sm"
                      wrap="nowrap"
                      align="flex-start"
                      className="bg-yellow-50 dark:bg-yellow-500/10"
                    >
                      <IconAlertTriangle
                        size={14}
                        className="text-yellow-700 dark:text-yellow-300"
                        style={{ flexShrink: 0, marginTop: 2 }}
                      />
                      <Text size="xs" className="text-yellow-800 dark:text-yellow-200">
                        {region.banner}
                      </Text>
                    </Group>
                    <Divider />
                  </>
                )}
                {region.services.map((service, i) => (
                  <div key={service.name}>
                    {i > 0 && <Divider />}
                    <Group gap="sm" p="sm" wrap="nowrap" justify="space-between" align="flex-start">
                      <Stack gap={2} style={{ flex: 1 }}>
                        <Text size="sm" fw={600}>
                          {service.name}
                        </Text>
                        <Text size="xs" c="dimmed">
                          {service.description}
                        </Text>
                        <Text size="xs" fw={500} data-testid="onramp-network-reminder">
                          {NETWORK_REMINDER}
                        </Text>
                        {service.tip && (
                          <Text size="xs" c="green" fw={500}>
                            {service.tip}
                          </Text>
                        )}
                        {service.disclaimer && (
                          <Group gap={4} wrap="nowrap" align="center">
                            <IconAlertTriangle
                              size={12}
                              className="text-yellow-500"
                              style={{ flexShrink: 0 }}
                            />
                            <Text size="xs" c="dimmed">
                              {service.disclaimer}
                            </Text>
                          </Group>
                        )}
                      </Stack>
                      <Button
                        component="a"
                        href={service.url}
                        target="_blank"
                        rel="noopener noreferrer"
                        variant="subtle"
                        size="xs"
                        color="gray"
                        rightSection={<IconExternalLink size={12} />}
                        style={{ flexShrink: 0 }}
                      >
                        Visit
                      </Button>
                    </Group>
                  </div>
                ))}
              </Paper>
            </Tabs.Panel>
          ))}
        </Tabs>
        <Text size="xs" c="dimmed">
          Copy your deposit address above (or scan the QR code on mobile), buy crypto in any of
          these apps, and send it to that address. Your Buzz will appear automatically.
        </Text>
        <Text size="xs" c="dimmed">
          <Text span fw={600} c="dimmed">
            Tip:
          </Text>{' '}
          USDC on Base has the lowest fees, if your deposit address shows Base. Sending Bitcoin or
          Ethereum may include $0.50–$2.00 in network fees.
        </Text>
      </Stack>
    </Paper>
  );
}

/** Small toggle to re-show the guidance card after it's been dismissed. Place at page bottom. */
export function OnrampGuidanceToggle() {
  const { isDismissed, restore } = useFeatureNotice(FEATURE_NOTICES.cryptoOnrampGuidance);

  if (!isDismissed) return null;

  const handleRestore = () => restore();

  return (
    <Button
      variant="subtle"
      size="xs"
      color="dimmed"
      onClick={handleRestore}
      leftSection={<IconInfoCircle size={14} />}
    >
      New to crypto? Show guide
    </Button>
  );
}
