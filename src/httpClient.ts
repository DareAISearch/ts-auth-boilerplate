const DEFAULT_TIMEOUT_MS = 10_000;

export interface HttpClientOptions extends RequestInit {
  timeoutMs?: number;
}

export async function httpFetch(url: string, options: HttpClientOptions = {}): Promise<Response> {
  const { timeoutMs = DEFAULT_TIMEOUT_MS, ...init } = options;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    // Deliberately not followed: a JWKS/IAM endpoint redirecting is unexpected, and silently
    // following would expand the set of hosts this library ends up trusting/sending credentials to
    // without the caller ever choosing that.
    return await fetch(url, { redirect: 'manual', ...init, signal: controller.signal });
  } finally {
    clearTimeout(timer);
  }
}
