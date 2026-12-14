import { APIConnectionError } from 'openai';

type ProviderError = {
    status?: number;
    code?: string;
    message?: string;
    headers?: Headers;
};

function requestedDelay(headers: Headers | undefined, now: number): number | undefined {
    const ms = headers?.get('retry-after-ms')?.trim();
    if (ms && /^\d+(?:\.\d+)?$/.test(ms)) return Math.ceil(Number(ms));
    const value = headers?.get('retry-after')?.trim();
    if (!value) return;
    if (/^\d+(?:\.\d+)?$/.test(value)) return Math.ceil(Number(value) * 1000);
    const date = Date.parse(value);
    if (Number.isFinite(date) && date > now) return date - now;
}

// One counter per configured provider. Never mistake a number in a 4xx error
// message for the HTTP status, or spin on a quota that requires user action.
export function providerRetry(error: ProviderError, attempt: number, now = Date.now()) {
    const { status, headers, code } = error;
    const directive = headers?.get('x-should-retry');
    if (directive === 'false' || code === 'insufficient_quota') return;
    const rateLimited = status === 429 || (status == null &&
        /\b429\b|rate[_ ]limit|resource[_ ]?exhausted/i.test([code, error.message].join(' ')));
    const transient = status === 408 || status === 409 || (status != null && status >= 500) ||
        error instanceof APIConnectionError;
    if (!rateLimited && !transient && directive !== 'true') return;
    const limit = rateLimited ? 15 : 3;
    if (attempt >= limit) return;
    const backoff = rateLimited ? Math.min(2000 * 1.5 ** attempt, 30000) : 500 * 2 ** (attempt - 1);
    const delayMs = Math.max(1, Math.ceil(requestedDelay(headers, now) ?? backoff));
    return { rateLimited, delayMs, limit };
}
