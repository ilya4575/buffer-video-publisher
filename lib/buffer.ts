const BUFFER_GRAPHQL_URL = 'https://api.buffer.com';
export const BUFFER_API_KEY_HEADER = 'x-buffer-api-key';

type GraphQLErrorEntry = {
  message?: string;
  extensions?: { code?: string };
};

type GraphQLResponse<T> = {
  data?: T;
  errors?: GraphQLErrorEntry[];
};

export class BufferApiError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'BufferApiError';
  }
}

export type BufferRequestOptions = {
  /** Abort the request after this many milliseconds. */
  timeoutMs?: number;
};

export function getBufferApiKey(request: Request): string | null {
  const apiKey = request.headers.get(BUFFER_API_KEY_HEADER)?.trim();
  if (!apiKey || apiKey.length > 500) return null;
  return apiKey;
}

export async function bufferGraphQL<T>(
  query: string,
  apiKey: string,
  variables?: Record<string, unknown>,
  options: BufferRequestOptions = {},
): Promise<T> {
  if (!apiKey.trim()) {
    throw new BufferApiError('Введите ваш Buffer API key на сайте.');
  }

  let response: Response;
  try {
    response = await fetch(BUFFER_GRAPHQL_URL, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${apiKey}`,
        'Content-Type': 'application/json',
        Accept: 'application/json',
      },
      body: JSON.stringify({ query, ...(variables ? { variables } : {}) }),
      cache: 'no-store',
      signal: options.timeoutMs ? AbortSignal.timeout(options.timeoutMs) : undefined,
    });
  } catch (error) {
    const timedOut = error instanceof Error && (error.name === 'TimeoutError' || error.name === 'AbortError');
    throw new BufferApiError(
      timedOut
        ? 'Buffer API не ответил вовремя. Повторите попытку.'
        : 'Не удалось связаться с Buffer API. Проверьте соединение и повторите попытку.',
    );
  }

  let payload: GraphQLResponse<T> | null = null;
  try {
    payload = (await response.json()) as GraphQLResponse<T>;
  } catch {
    // Buffer normally returns JSON, but a proxy or upstream error may not.
  }

  if (!response.ok) {
    const bodyMessage = payload?.errors?.map((error) => error.message).filter(Boolean).join('; ');
    throw new BufferApiError(bodyMessage || `Buffer API ответил HTTP ${response.status}.`);
  }

  // Buffer GraphQL may return HTTP 200 even when the operation failed.
  if (payload?.errors?.length) {
    const messages = payload.errors
      .map((error) => {
        const code = error.extensions?.code;
        const message = error.message || 'Неизвестная ошибка GraphQL.';
        return code ? `${code}: ${message}` : message;
      })
      .join('; ');
    throw new BufferApiError(messages);
  }

  if (!payload?.data) {
    throw new BufferApiError('Buffer API вернул пустой ответ.');
  }

  return payload.data;
}

export function publicErrorMessage(error: unknown): string {
  if (error instanceof Error) return error.message.slice(0, 700);
  return 'Произошла неизвестная ошибка.';
}
