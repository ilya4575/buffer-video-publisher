import { issueSignedToken, presignUrl } from '@vercel/blob';
import { authorizeRequest, hasSameOrigin, sameOriginError } from '@/lib/auth';
import { bufferGraphQL, getBufferApiKey, publicErrorMessage } from '@/lib/buffer';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
export const maxDuration = 60;

const MAX_VIDEO_BYTES = 500 * 1024 * 1024;
const ALLOWED_PATH = /^buffer-uploads\/[a-z0-9-]{1,180}\.mp4$/i;
const UPLOAD_URL_LIFETIME_MS = 30 * 60 * 1000;

export async function POST(request: Request) {
  if (!hasSameOrigin(request)) return sameOriginError();

  const unauthorized = authorizeRequest(request);
  if (unauthorized) return unauthorized;

  const apiKey = getBufferApiKey(request);
  if (!apiKey) {
    return Response.json({ error: 'Введите ваш Buffer API key на сайте.' }, { status: 401 });
  }

  let body: { pathname?: unknown };
  try {
    body = (await request.json()) as { pathname?: unknown };
  } catch {
    return Response.json({ error: 'Некорректный запрос загрузки.' }, { status: 400 });
  }

  const pathname = typeof body.pathname === 'string' ? body.pathname : '';
  if (!ALLOWED_PATH.test(pathname)) {
    return Response.json({ error: 'Разрешены только временные MP4-файлы приложения.' }, { status: 400 });
  }

  try {
    await bufferGraphQL<{ account: { organizations: Array<{ id: string }> } }>(`
      query ValidateBufferApiKey {
        account {
          organizations { id }
        }
      }
    `, apiKey, undefined, { timeoutMs: 15_000 });
  } catch (error) {
    const message = publicErrorMessage(error);
    const unreachable = /не ответил вовремя|Не удалось связаться/.test(message);
    return Response.json(
      {
        error: unreachable
          ? 'Buffer API не ответил вовремя при проверке ключа. Повторите попытку.'
          : 'Не удалось проверить Buffer API key. Проверьте ключ и разрешение account:read.',
      },
      { status: unreachable ? 504 : 401 },
    );
  }

  try {
    const validUntil = Date.now() + UPLOAD_URL_LIFETIME_MS;
    const signedToken = await issueSignedToken({
      pathname,
      operations: ['put'],
      allowedContentTypes: ['video/mp4'],
      maximumSizeInBytes: MAX_VIDEO_BYTES,
      validUntil,
    });
    const { presignedUrl } = await presignUrl(signedToken, {
      operation: 'put',
      pathname,
      access: 'private',
      allowedContentTypes: ['video/mp4'],
      maximumSizeInBytes: MAX_VIDEO_BYTES,
      addRandomSuffix: false,
      allowOverwrite: false,
      validUntil,
    });

    return Response.json(
      { presignedUrl, pathname },
      { headers: { 'Cache-Control': 'no-store' } },
    );
  } catch (error) {
    return Response.json(
      {
        error: `Не удалось подготовить загрузку в Vercel Blob. Проверьте, что приватное Blob-хранилище подключено к проекту. ${publicErrorMessage(error)}`.slice(0, 700),
      },
      { status: 502 },
    );
  }
}
