import { handleUpload, type HandleUploadBody } from '@vercel/blob/client';
import { authorizeRequest, hasSameOrigin, sameOriginError } from '@/lib/auth';
import { bufferGraphQL, getBufferApiKey } from '@/lib/buffer';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
export const maxDuration = 60;

const MAX_VIDEO_BYTES = 500 * 1024 * 1024;
const ALLOWED_PATH = /^buffer-uploads\/[a-z0-9-]{1,180}\.mp4$/i;

export async function POST(request: Request) {
  if (!hasSameOrigin(request)) return sameOriginError();

  const unauthorized = authorizeRequest(request);
  if (unauthorized) return unauthorized;

  let body: HandleUploadBody;
  try {
    body = (await request.json()) as HandleUploadBody;
  } catch {
    return Response.json({ error: 'Некорректный запрос загрузки.' }, { status: 400 });
  }

  if (body.type === 'blob.generate-client-token') {
    const apiKey = getBufferApiKey(request);
    if (!apiKey) {
      return Response.json({ error: 'Введите ваш Buffer API key на сайте.' }, { status: 401 });
    }

    try {
      await bufferGraphQL<{ account: { organizations: Array<{ id: string }> } }>(`
        query ValidateBufferApiKey {
          account {
            organizations { id }
          }
        }
      `, apiKey);
    } catch {
      return Response.json(
        { error: 'Не удалось проверить Buffer API key. Проверьте ключ и разрешение account:read.' },
        { status: 401 },
      );
    }
  }

  try {
    const result = await handleUpload({
      body,
      request,
      onBeforeGenerateToken: async (pathname) => {
        if (!ALLOWED_PATH.test(pathname)) {
          throw new Error('Разрешены только временные MP4-файлы приложения.');
        }

        return {
          allowedContentTypes: ['video/mp4'],
          maximumSizeInBytes: MAX_VIDEO_BYTES,
          addRandomSuffix: false,
          validUntil: Date.now() + 30 * 60 * 1000,
          tokenPayload: JSON.stringify({ purpose: 'buffer-video-upload' }),
        };
      },
    });

    return Response.json(result, { headers: { 'Cache-Control': 'no-store' } });
  } catch {
    return Response.json(
      { error: 'Не удалось подготовить загрузку в Vercel Blob. Проверьте, что приватное Blob-хранилище подключено к проекту.' },
      { status: 400 },
    );
  }
}
