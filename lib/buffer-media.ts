const BUFFER_URL_IMPORT_ENDPOINT = 'https://uploads.buffer.com/uploads/url';

export type UploadedBufferAsset = {
  id: string;
  status: string;
  type?: string;
  mimeType?: string;
};

type BufferUrlImportResponse = Partial<UploadedBufferAsset> & {
  error?: string;
};

export function safeMp4Filename(input: string): string {
  const lastPart = input.replaceAll('\\', '/').split('/').pop() || 'video.mp4';
  const withoutControls = lastPart.replace(/[\u0000-\u001f\u007f]/g, '').trim();
  const base = withoutControls.replace(/\.[^.]*$/, '').slice(0, 150) || 'video';
  return `${base}.mp4`;
}

function messageForImportStatus(status: number): string {
  if (status === 401 || status === 403) {
    return 'Buffer отклонил API-ключ или для него не включены разрешения assets:write и assets:read.';
  }
  if (status === 413) return 'Buffer отклонил видео из-за ограничения размера.';
  if (status === 415 || status === 422) {
    return 'Buffer не смог скачать или распознать видео. Проверьте MP4 и повторите попытку.';
  }
  if (status === 429) return 'Buffer временно ограничил загрузки. Подождите и повторите попытку.';
  return `Buffer не смог импортировать видео по URL (HTTP ${status}).`;
}

export async function importFileFromUrlToBuffer(
  url: string,
  filename: string,
  organizationId: string,
  apiKey: string,
): Promise<UploadedBufferAsset> {
  if (!apiKey.trim()) throw new Error('Введите ваш Buffer API key на сайте.');

  let response: Response;
  try {
    response = await fetch(BUFFER_URL_IMPORT_ENDPOINT, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${apiKey}`,
        'Content-Type': 'application/json',
        Accept: 'application/json',
        Prefer: 'wait=30',
      },
      body: JSON.stringify({
        url,
        metadata: { name: filename, organizationId },
      }),
      cache: 'no-store',
      signal: AbortSignal.timeout(240_000),
    });
  } catch {
    throw new Error('Не удалось передать видео в Buffer по временной приватной ссылке. Проверьте соединение и повторите попытку.');
  }

  let payload: BufferUrlImportResponse | null = null;
  try {
    payload = (await response.json()) as BufferUrlImportResponse;
  } catch {
    // Do not include upstream response text: it may echo the temporary signed URL.
  }

  if (!response.ok) throw new Error(messageForImportStatus(response.status));
  if (typeof payload?.id !== 'string' || !payload.id) {
    throw new Error('Buffer не вернул ID загруженного видео.');
  }

  return {
    id: payload.id,
    status: typeof payload.status === 'string' ? payload.status : 'processing',
    ...(typeof payload.type === 'string' ? { type: payload.type } : {}),
    ...(typeof payload.mimeType === 'string' ? { mimeType: payload.mimeType } : {}),
  };
}
