import { timingSafeEqualStrings } from '~/server/utils/timing-safe-equal';
import { createHmac } from 'crypto';
import { env } from '~/env/server';
import { HttpCaller } from '~/server/http/httpCaller';
import { lazyProxy } from '~/shared/utils/lazy';
import { NOWPayments } from '~/server/http/nowpayments/nowpayments.schema';
import { logToAxiom } from '~/server/logging/client';

/** /estimate statuses that say NowPayments is unavailable to us, not that the pair has no rate. */
const ESTIMATE_RETRY_STATUSES = new Set([401, 403, 408, 429]);

// DOCUMENTATION
// https://documenter.getpostman.com/view/7907941/2s93JusNJt#api-documentation
type NOWPaymentsAccessToken = {
  accessToken: string;
  expiresIn: number;
  createdAt: number;
};

const AUTH_PAUSE_MS = 11 * 60 * 1000;
const AUTH_ERROR_DETAIL_MAX = 200;

/** Status plus NowPayments' own error code and message; never the request or a token. */
async function describeAuthFailure(response: Response) {
  let detail = '';
  try {
    const body = JSON.parse(await response.text());
    const parts = [body?.code, body?.message].filter(
      (part): part is string => typeof part === 'string' && part.length > 0
    );
    detail = parts.join(' ');
  } catch {
    // not JSON; the status alone is what we report
  }
  for (const secret of [
    env.NOW_PAYMENTS_EMAIL,
    env.NOW_PAYMENTS_PASSWORD,
    env.NOW_PAYMENTS_API_KEY,
  ]) {
    if (secret) detail = detail.split(secret).join('[redacted]');
  }
  detail = detail.slice(0, AUTH_ERROR_DETAIL_MAX);
  return `Failed to authenticate with NowPayments: HTTP ${response.status}${
    detail ? ` ${detail}` : ''
  }`;
}

class NOWPaymentsCaller extends HttpCaller {
  private static instance: NOWPaymentsCaller;
  private static acessToken: NOWPaymentsAccessToken;
  private static pendingAuth: Promise<string> | null = null;
  private static authPausedUntil = 0;

  protected constructor(baseUrl?: string) {
    baseUrl ??= env.NOW_PAYMENTS_API_URL;
    const apiKey = env.NOW_PAYMENTS_API_KEY;
    if (!baseUrl) throw new Error('Missing NOW_PAYMENTS_API_URL env');
    if (!apiKey) throw new Error('Missing NOW_PAYMENTS_API_KEY env');

    super(baseUrl, {
      headers: { 'x-api-key': apiKey, 'Content-Type': 'application/json' },
    });
  }

  private sortObject = (obj: MixedObject): MixedObject => {
    return Object.keys(obj)
      .sort()
      .reduce((result, key) => {
        result[key] =
          obj[key] && typeof obj[key] === 'object' ? this.sortObject(obj[key]) : obj[key];
        return result;
      }, {} as MixedObject);
  };

  validateWebhookEvent(signature: string, payload: MixedObject) {
    if (!env.NOW_PAYMENTS_IPN_KEY) throw new Error('Missing NOW_PAYMENTS_IPN_KEY env');

    const sortedPayload = this.sortObject(payload);

    const hash = createHmac('sha512', env.NOW_PAYMENTS_IPN_KEY)
      .update(JSON.stringify(sortedPayload))
      .digest('hex');
    return { isValid: timingSafeEqualStrings(hash.toLowerCase(), signature) };
  }

  static getInstance(): NOWPaymentsCaller {
    if (!this.instance) {
      this.instance = new NOWPaymentsCaller();
    }

    return this.instance;
  }
  async isAPIHealthy(): Promise<boolean | null> {
    const response = await this.getRaw(`/status`);
    if (response.status === 404) return null;
    if (!response.ok) {
      console.error('Failed to get API status', response.statusText);
      return false;
    }
    const { message } = (await response.json()) as { message: string };
    return message === 'OK' ? true : false;
  }

  async getCurrencies(): Promise<NOWPayments.CurrenciesResponse | null> {
    const response = await this.getRaw(`/currencies?fixed_rate=true`);
    if (response.status === 404) return null;
    if (!response.ok) {
      console.error('Failed to get currencies', response.statusText);
      return null;
    }
    const data = await response.json();

    // console.log('Currencies', data);
    return NOWPayments.currenciesResponseSchema.parse(data);
  }

  async getMinimumPaymentAmount(
    input: NOWPayments.MinAmountInput
  ): Promise<NOWPayments.MinAmountResponse | null> {
    const response = await this.getRaw(`/min-amount`, { queryParams: input });
    if (response.status === 404) return null;
    if (!response.ok) {
      console.error('Failed to get minimum payment amount', response.statusText);
      return null;
    }
    const data = await response.json();
    return NOWPayments.minAmountResponseSchema.parse(data);
  }

  /**
   * null when NowPayments answers that it cannot price this pair or amount (a 4xx such as 400 or
   * 404). Throws when it is unreachable, failing or refusing us (5xx, 408, 429, 401, 403), so a
   * caller retries instead of reading an outage as "no rate"; an HTTP answer's error carries `status`.
   */
  async getPriceEstimate(
    input: NOWPayments.EstimatePriceInput
  ): Promise<NOWPayments.EstimatePriceResponse | null> {
    const response = await this.getRaw(`/estimate`, { queryParams: input });
    if (!response.ok) {
      const unavailable = response.status >= 500 || ESTIMATE_RETRY_STATUSES.has(response.status);
      logToAxiom({
        name: 'nowpayments-caller',
        type: unavailable ? 'error' : 'warning',
        stage: 'estimate-failed',
        currency: input.currency_from,
        amount: input.amount,
        status: response.status,
      });
      if (unavailable)
        throw Object.assign(
          new Error(`NowPayments /estimate unavailable (HTTP ${response.status})`),
          { status: response.status }
        );
      return null;
    }
    return NOWPayments.estimatePriceResponseSchema.parse(await response.json());
  }

  async getExchangeRate(
    input: NOWPayments.ExchangeRateInput
  ): Promise<NOWPayments.ExchangeRateResponse | null> {
    const response = await this.getRaw(`/exchange-rate`, { queryParams: input });
    if (response.status === 404) return null;
    if (!response.ok) {
      console.error('Failed to get exchange rate', response.statusText);
      return null;
    }
    const data = await response.json();
    return NOWPayments.exchangeRateResponseSchema.parse(data);
  }

  async createPaymentInvoice(
    input: NOWPayments.CreatePaymentInvoiceInput
  ): Promise<NOWPayments.CreatePaymentInvoiceResponse | null> {
    const response = await this.postRaw(`/invoice`, { body: JSON.stringify(input) });
    if (response.status === 404) return null;
    if (!response.ok) {
      console.error('Failed to create payment invoice', response.statusText);
      return null;
    }
    const data = await response.json();

    return NOWPayments.createPaymentInvoiceResponseSchema.parse(data);
  }

  async createPayment(
    input: NOWPayments.CreatePaymentInput
  ): Promise<NOWPayments.CreatePaymentResponse | null> {
    const response = await this.postRaw(`/payment`, { body: JSON.stringify(input) });
    if (response.status === 404) return null;
    if (!response.ok) {
      console.error('Failed to create payment', response.statusText);
      return null;
    }
    const data = await response.json();
    return NOWPayments.createPaymentResponseSchema.parse(data);
  }

  async getPaymentStatus(
    payment_id: string | number
  ): Promise<NOWPayments.CreatePaymentResponse | null> {
    return (await this.lookupPayment(payment_id)).payment;
  }

  /** getPaymentStatus, keeping the HTTP status of a failed lookup. */
  async lookupPayment(payment_id: string | number) {
    const response = await this.getRaw(`/payment/${payment_id}`);
    if (!response.ok) {
      logToAxiom({
        name: 'nowpayments-caller',
        type: 'error',
        stage: 'payment-status-failed',
        paymentId: payment_id,
        status: response.status,
      });
      return { payment: null, status: response.status };
    }
    const data = await response.json();
    return {
      payment: NOWPayments.createPaymentResponseSchema.parse(data),
      status: response.status,
    };
  }

  async getListPayments(
    params: {
      limit?: number;
      page?: number;
      sortBy?: string;
      orderBy?: string;
      dateFrom?: string;
      dateTo?: string;
      invoiceId?: number;
    },
    {
      timeout,
      onUnreadable,
    }: {
      timeout?: number;
      /** Takes each row that fails validation; without it, one such row fails the whole page. */
      onUnreadable?: (row: unknown) => void;
    } = {}
  ): Promise<NOWPayments.PaymentsListResponse | null> {
    const token = await this.authenticate();
    const response = await this.getRaw(`/payment/`, {
      queryParams: params,
      headers: { Authorization: `Bearer ${token}` },
      timeout,
    });
    if (response.status === 404) return null;
    if (!response.ok) {
      console.error('Failed to get payments list', response.statusText);
      return null;
    }
    const data = await response.json();
    if (onUnreadable && Array.isArray(data?.data))
      data.data = data.data.filter((row: unknown) => {
        const readable = NOWPayments.createPaymentResponseSchema.safeParse(row).success;
        if (!readable) onUnreadable(row);
        return readable;
      });
    return NOWPayments.paymentsListResponseSchema.parse(data);
  }

  /** Fetch all payments associated with an invoice (wallet). Handles pagination. */
  async getPaymentsByInvoiceId(invoiceId: number): Promise<NOWPayments.CreatePaymentResponse[]> {
    const PAGE_SIZE = 100;
    let page = 0;
    const all: NOWPayments.CreatePaymentResponse[] = [];

    while (true) {
      const result = await this.getListPayments({
        limit: PAGE_SIZE,
        page,
        invoiceId,
        sortBy: 'created_at',
        orderBy: 'desc',
      });

      if (!result || result.data.length === 0) break;
      all.push(...result.data);
      if (result.data.length < PAGE_SIZE) break;
      page++;
    }

    return all;
  }

  async getMerchantCoins(): Promise<NOWPayments.MerchantCoinsResponse | null> {
    const response = await this.getRaw(`/merchant/coins`);
    if (response.status === 404) return null;
    if (!response.ok) {
      console.error('Failed to get merchant coins', response.statusText);
      return null;
    }
    const data = await response.json();
    return NOWPayments.merchantCoinsResponseSchema.parse(data);
  }

  async getFullCurrencies(): Promise<NOWPayments.FullCurrenciesResponse | null> {
    const response = await this.getRaw(`/full-currencies`);
    if (response.status === 404) return null;
    if (!response.ok) {
      console.error('Failed to get full currencies', response.statusText);
      return null;
    }
    const data = await response.json();
    return NOWPayments.fullCurrenciesResponseSchema.parse(data);
  }

  async getPayoutCurrencies(): Promise<NOWPayments.PayoutCurrenciesResponse | null> {
    const response = await this.getRaw(`/payout-currencies`);
    if (response.status === 404) return null;
    if (!response.ok) {
      console.error('Failed to get payout currencies', response.statusText);
      return null;
    }
    const data = await response.json();
    return NOWPayments.payoutCurrenciesResponseSchema.parse(data);
  }

  async authenticate(): Promise<string> {
    // Check cached token first
    if (
      NOWPaymentsCaller.acessToken &&
      Date.now() - NOWPaymentsCaller.acessToken.createdAt <
        NOWPaymentsCaller.acessToken.expiresIn * 1000
    ) {
      return NOWPaymentsCaller.acessToken.accessToken;
    }

    if (Date.now() < NOWPaymentsCaller.authPausedUntil) {
      throw new Error(
        `NowPayments sign-in paused until ${new Date(
          NOWPaymentsCaller.authPausedUntil
        ).toISOString()}`
      );
    }

    // Prevent concurrent auth calls — reuse in-flight request
    if (NOWPaymentsCaller.pendingAuth) {
      return NOWPaymentsCaller.pendingAuth;
    }

    NOWPaymentsCaller.pendingAuth = this._doAuthenticate();
    try {
      return await NOWPaymentsCaller.pendingAuth;
    } finally {
      NOWPaymentsCaller.pendingAuth = null;
    }
  }

  private async _doAuthenticate(): Promise<string> {
    const response = await this.postRaw('/auth', {
      body: JSON.stringify({
        email: env.NOW_PAYMENTS_EMAIL,
        password: env.NOW_PAYMENTS_PASSWORD,
      }),
    });
    if (!response.ok) {
      // Too many sign-in attempts are refused for a while, and trying again only prolongs it.
      if (response.status === 429) {
        NOWPaymentsCaller.authPausedUntil = Date.now() + AUTH_PAUSE_MS;
      }
      throw new Error(await describeAuthFailure(response));
    }
    const data = await response.json();
    const parsed = NOWPayments.authResponseSchema.parse(data);

    NOWPaymentsCaller.acessToken = {
      accessToken: parsed.token,
      expiresIn: parsed.expires_in ?? 300, // 5min default
      createdAt: Date.now(),
    };
    return parsed.token;
  }
}

export default lazyProxy(() => NOWPaymentsCaller.getInstance());
