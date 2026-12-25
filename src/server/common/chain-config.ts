/** Defines supported blockchain address families for crypto deposits. */

export type ChainConfig = {
  /** Address family identifier stored in DB */
  chain: string;
  /** Human-friendly name shown in the UI */
  displayName: string;
  /** NowPayments `network` field values that map to this chain */
  networks: string[];
  /** Currency code used when creating the NowPayments payment order */
  targetCurrency: string;
};

export const CHAIN_CONFIGS: ChainConfig[] = [
  {
    chain: 'evm',
    displayName: 'Ethereum',
    networks: ['base', 'eth', 'polygon', 'arb', 'bsc', 'op', 'matic'],
    targetCurrency: 'usdcbase',
  },
  { chain: 'sol', displayName: 'Solana', networks: ['sol'], targetCurrency: 'usdcsol' },
  { chain: 'trx', displayName: 'Tron', networks: ['trx'], targetCurrency: 'usdttrc20' },
  { chain: 'btc', displayName: 'Bitcoin', networks: ['btc'], targetCurrency: 'btc' },
  { chain: 'doge', displayName: 'Dogecoin', networks: ['doge'], targetCurrency: 'doge' },
  { chain: 'ltc', displayName: 'Litecoin', networks: ['ltc'], targetCurrency: 'ltc' },
];

/** Lookup: NowPayments network → chain config */
const NETWORK_TO_CHAIN = new Map<string, ChainConfig>();
for (const config of CHAIN_CONFIGS) {
  for (const network of config.networks) {
    NETWORK_TO_CHAIN.set(network, config);
  }
}

/** Get the chain config for a NowPayments network value. Returns undefined for unsupported networks. */
export function getChainForNetwork(network: string): ChainConfig | undefined {
  return NETWORK_TO_CHAIN.get(network.toLowerCase());
}

/**
 * Get chain config with fallback for unknown networks.
 * Returns the explicit config if one exists, otherwise synthesizes one
 * using the network name as chain, displayName, and targetCurrency.
 * This allows newly-enabled NowPayments currencies to show up without code changes.
 */
export function getChainForNetworkWithFallback(network: string): ChainConfig {
  const net = network.toLowerCase();
  return (
    NETWORK_TO_CHAIN.get(net) ?? {
      chain: net,
      displayName: NETWORK_DISPLAY_NAMES[net] ?? net.toUpperCase(),
      networks: [net],
      targetCurrency: net,
    }
  );
}

/** Get the chain config by chain identifier (e.g., 'evm', 'btc'). */
export function getChainConfig(chain: string): ChainConfig | undefined {
  return CHAIN_CONFIGS.find((c) => c.chain === chain);
}

/** Human-friendly network names for display (NowPayments network codes → pretty names). */
const NETWORK_DISPLAY_NAMES: Record<string, string> = {
  base: 'Base',
  eth: 'Ethereum',
  polygon: 'Polygon',
  arb: 'Arbitrum',
  bsc: 'BSC',
  op: 'Optimism',
  matic: 'Polygon',
  sol: 'Solana',
  trx: 'Tron',
  btc: 'Bitcoin',
  doge: 'Dogecoin',
  ltc: 'Litecoin',
  xmr: 'Monero',
  nano: 'Nano',
  xno: 'Nano',
};

/**
 * Get a human-friendly display name for a chain (e.g., 'evm' -> 'Ethereum'). A chain without a
 * config (a single-network currency such as 'xmr' or 'nano') uses its network display name.
 */
export function getChainDisplayName(chain: string): string {
  return getChainConfig(chain)?.displayName ?? getNetworkDisplayName(chain);
}

/** Display name for a NowPayments network, or undefined when we have no mapping for it. */
export function getKnownNetworkDisplayName(network: string): string | undefined {
  return NETWORK_DISPLAY_NAMES[network.toLowerCase()];
}

/** Get a human-friendly display name for a NowPayments network (e.g., 'bsc' -> 'BSC'). */
export function getNetworkDisplayName(network: string): string {
  return NETWORK_DISPLAY_NAMES[network.toLowerCase()] ?? network.toUpperCase();
}

/**
 * Convert a USDC outcome amount to Buzz.
 * 1 USDC = 1000 Buzz, fractional Buzz truncated.
 */
export function outcomeAmountToBuzz(outcomeAmount: number): number {
  return Math.floor(outcomeAmount * 1000);
}

/** Deposit statuses that mean buzz has been credited. */
const DEPOSIT_COMPLETED_STATUSES = new Set(['finished', 'partially_paid']);

/**
 * Deposits recorded from a signed IPN that NOWPayments has not confirmed. Their userId is only the
 * IPN's claim, so nothing a user or support sees reads them until processDeposit re-owns them.
 */
export const UNVERIFIED_DEPOSIT_STATUSES = ['unverified', 'unverified_exhausted'];

/** NOWPayments statuses of a payment still in flight: nothing credited yet, and nothing final. */
export const OPEN_DEPOSIT_STATUSES = ['waiting', 'confirming', 'confirmed', 'sending'];
export const OPEN_DEPOSIT_DIGEST_AFTER_DAYS = 3;

/** Check if a deposit status means buzz has been credited. */
export function isDepositComplete(status: string): boolean {
  return DEPOSIT_COMPLETED_STATUSES.has(status);
}
