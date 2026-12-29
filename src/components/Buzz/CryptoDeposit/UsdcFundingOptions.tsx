import { Anchor, Stack, Text } from '@mantine/core';
import type { CurrencySelectionState } from './CurrencySelector';

interface Props {
  chain: string;
  ticker: string;
  network: Pick<NonNullable<CurrencySelectionState['selectedNetwork']>, 'code' | 'network'> | null;
  currencies: { ticker: string; networks: { network?: string | null }[] }[] | undefined;
}

const destinations = {
  base: {
    name: 'Base',
    chain: 'evm',
    code: 'usdcbase',
    routes: [
      {
        ticker: 'eth',
        network: 'base',
        label: 'Swap ETH for USDC on Base',
        href: 'https://www.bitpont.com/swap/base/eth/usdc/#swap-workspace',
      },
      {
        ticker: 'usdc',
        network: 'eth',
        label: 'Bridge USDC from Ethereum to Base',
        href: 'https://www.bitpont.com/bridge/ethereum/usdc/base/usdc/#bridgeTicket',
      },
      {
        ticker: 'usdc',
        network: 'sol',
        label: 'Bridge USDC from Solana to Base',
        href: 'https://www.bitpont.com/bridge/solana/usdc/base/usdc/#bridgeTicket',
      },
      {
        ticker: 'usdc',
        network: 'bsc',
        label: 'Bridge Binance-Peg USDC from BNB Smart Chain to Base',
        href: 'https://www.bitpont.com/bridge/evm-56/usdc/base/usdc/#bridgeTicket',
      },
    ],
  },
  sol: {
    name: 'Solana',
    chain: 'sol',
    code: 'usdcsol',
    routes: [
      {
        ticker: 'sol',
        network: 'sol',
        label: 'Swap SOL for USDC on Solana',
        href: 'https://www.bitpont.com/swap/sol/usdc/#swap-workspace',
      },
      {
        ticker: 'usdt',
        network: 'bsc',
        label: 'Bridge Binance-Peg USDT from BNB Smart Chain to Solana',
        href: 'https://www.bitpont.com/bridge/evm-56/usdt/solana/usdc/#bridgeTicket',
      },
      {
        ticker: 'usdc',
        network: 'bsc',
        label: 'Bridge Binance-Peg USDC from BNB Smart Chain to Solana',
        href: 'https://www.bitpont.com/bridge/evm-56/usdc/solana/usdc/#bridgeTicket',
      },
    ],
  },
};

export function UsdcFundingOptions({ chain, ticker, network, currencies }: Props) {
  const net = network?.network?.toLowerCase();
  if (!currencies?.length || ticker.toLowerCase() !== 'usdc' || (net !== 'base' && net !== 'sol'))
    return null;
  const destination = destinations[net];
  // The selector can update before the new address has loaded.
  if (chain !== destination.chain || network?.code?.toLowerCase() !== destination.code) return null;

  const routes = destination.routes.filter(
    (source) =>
      !currencies.some(
        (group) =>
          group.ticker.toLowerCase() === source.ticker &&
          group.networks.some((n) => n.network?.toLowerCase() === source.network)
      )
  );
  if (!routes.length) return null;

  return (
    <details key={destination.code}>
      <summary className="cursor-pointer text-sm">Need USDC on {destination.name}?</summary>
      <Stack gap={6} mt="xs">
        <Text size="xs">
          Check the currency selector first. You may be able to deposit directly. If you need to
          convert, compare quotes on Bitpont. Bitpont may earn a fee on eligible routes. Check gas,
          fees and the minimum you’ll receive.
        </Text>
        <Text size="xs" fw={600}>
          Receive USDC in your own wallet. Never use your Buzz deposit address as the bridge
          recipient.
        </Text>
        <ul className="m-0 list-disc space-y-1 pl-5">
          {routes.map(({ href, label }) => (
            <li key={href}>
              <Anchor
                size="sm"
                href={href}
                target="_blank"
                rel="noopener noreferrer"
                referrerPolicy="no-referrer"
              >
                {label}
              </Anchor>
            </li>
          ))}
        </ul>
        <Text size="xs">
          Keep some {net === 'sol' ? 'SOL' : 'ETH'} for gas. Once USDC arrives, return here and
          check the network and minimum again. Send USDC on {destination.name} from your wallet as a
          separate transfer.
        </Text>
      </Stack>
    </details>
  );
}
