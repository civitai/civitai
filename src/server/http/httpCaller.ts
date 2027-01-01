import { QS } from '~/utils/qs';
import { fetchTimeoutSignal } from '~/server/utils/fetch-timeout';
import { handleLogError } from '../utils/errorHandling';
import { getRetryAfterSeconds } from '~/server/services/orchestrator/retry-after';

export abstract class HttpCaller {
  private baseUrl: string;
  private baseHeaders: MixedObject;
  // Anti-hang ceiling only — without it a hung vendor (payment/orchestrator/etc.)
  // parks the request for undici's ~300s default. Generous so slow-but-legit
  // captures are never cut off; override per-caller via the constructor option.
  private timeout: number;

  constructor(baseUrl: string, options?: { headers?: MixedObject; timeout?: number }) {
    this.baseUrl = baseUrl;
    this.baseHeaders = options?.headers || {};
    this.timeout = options?.timeout ?? 120_000;
  }

  protected async requestHeaders(): Promise<MixedObject> {
    return this.baseHeaders;
  }

  private async prepareResponse<TData = any>(response: Response) {
    return {
      status: response.status,
      ok: response.ok,
      data: (await response.json().catch(() => null)) as TData | null,
      /** A 429's `Retry-After`, in seconds, when the vendor sent one. */
      retryAfterSeconds: response.status === 429 ? getRetryAfterSeconds(response) : undefined,
    };
  }

  private handleFetchError(error: Error) {
    handleLogError(error);
    return { ok: false, status: 500, message: error.message } as const;
  }

  public async getRaw(
    endpoint: string,
    opts?: {
      queryParams?: MixedObject;
      headers?: MixedObject;
      /** Overrides the caller's timeout for this request, in ms. */
      timeout?: number;
    }
  ) {
    const url = QS.stringifyUrl({ url: `${this.baseUrl}${endpoint}`, query: opts?.queryParams });
    return await fetch(url, {
      headers: {
        ...(await this.requestHeaders()),
        ...opts?.headers,
      },
      signal: fetchTimeoutSignal(opts?.timeout ?? this.timeout),
    });
  }

  public async get<TResponse = unknown>(endpoint: string, opts?: { queryParams?: MixedObject }) {
    try {
      const response = await this.getRaw(endpoint, opts);
      return this.prepareResponse<TResponse>(response);
    } catch (error) {
      return this.handleFetchError(error as Error);
    }
  }

  public async postRaw(
    endpoint: string,
    opts: {
      body: BodyInit | null | undefined;
      headers?: MixedObject;
      queryParams?: MixedObject;
      /** Overrides the caller's timeout for this request, in ms. */
      timeout?: number;
    }
  ) {
    const { body, headers, queryParams, timeout } = opts;
    const url = QS.stringifyUrl({ url: `${this.baseUrl}${endpoint}`, query: queryParams });
    return await fetch(url, {
      method: 'POST',
      body,
      headers: { ...(await this.requestHeaders()), ...headers },
      signal: fetchTimeoutSignal(timeout ?? this.timeout),
    });
  }

  public async post<TResponse = unknown, TPayload = unknown>(
    endpoint: string,
    opts: {
      payload: TPayload;
      headers?: MixedObject;
      queryParams?: MixedObject;
      /** Overrides the caller's timeout for this request, in ms. */
      timeout?: number;
    }
  ) {
    const { payload, headers, queryParams, timeout } = opts;

    try {
      const response = await this.postRaw(endpoint, {
        body: JSON.stringify(payload),
        headers: { 'Content-Type': 'application/json', ...headers },
        queryParams,
        timeout,
      });

      return this.prepareResponse<TResponse>(response);
    } catch (error) {
      return this.handleFetchError(error as Error);
    }
  }

  public async putRaw(
    endpoint: string,
    opts: { body: BodyInit | null | undefined; headers?: MixedObject; queryParams?: MixedObject }
  ) {
    const { body, headers, queryParams } = opts;
    const url = QS.stringifyUrl({ url: `${this.baseUrl}${endpoint}`, query: queryParams });
    return await fetch(url, {
      method: 'PUT',
      body,
      headers: { ...(await this.requestHeaders()), ...headers },
      signal: fetchTimeoutSignal(this.timeout),
    });
  }

  public async put<TResponse = unknown, TPayload = unknown>(
    endpoint: string,
    opts: { payload: TPayload; headers?: MixedObject; queryParams?: MixedObject }
  ) {
    const { payload, headers, queryParams } = opts;
    try {
      const response = await this.putRaw(endpoint, {
        body: JSON.stringify(payload),
        headers: { 'Content-Type': 'application/json', ...headers },
        queryParams,
      });

      return this.prepareResponse<TResponse>(response);
    } catch (error) {
      return this.handleFetchError(error as Error);
    }
  }

  public async deleteRaw(endpoint: string) {
    return await fetch(`${this.baseUrl}${endpoint}`, {
      method: 'DELETE',
      signal: fetchTimeoutSignal(this.timeout),
    });
  }

  public async delete<TResponse = unknown>(endpoint: string) {
    try {
      const response = await this.deleteRaw(endpoint);

      return this.prepareResponse<TResponse>(response);
    } catch (error) {
      return this.handleFetchError(error as Error);
    }
  }
}
