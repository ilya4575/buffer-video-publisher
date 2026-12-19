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

export function messageForImportStatus(status: number): string {
  if (status === 401) {
    return 'Buffer отклонил Buffer API key (401). Проверьте ключ в настройках Buffer.';
  }
  if (status === 403) {
    return 'У Buffer API key нет разрешения assets:write (403). Создайте новый ключ в Buffer → Settings → API с правами account:read, posts:write, assets:write и assets:read.';
  }
  if (status === 413) return 'Buffer отклонил видео из-за ограничения размера (413).';
  if (status === 415) return 'Buffer не принимает такой формат файла (415). Нужен обычный MP4 (H.264/AAC).';
  if (status === 422) {
    return 'Buffer не смог скачать или прочитать видео (422). Проверьте MP4 или загрузите его заново.';
  }
  if (status === 429) return 'Buffer временно ограничил загрузки (429). Подождите минуту и повторите попытку.';
  if (status === 502 || status === 504) return `Buffer не успел скачать видео по ссылке (HTTP ${status}). Повторите попытку.`;
  return `Buffer не смог импортировать видео по URL (HTTP ${status}).`;
}

export async function importFileFromUrlToBuffer(
  url: string,
  filename: string,
  organizationId: string,
  apiKey: string,
  timeoutMs = 120_000,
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
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (error) {
    const timedOut = error instanceof Error && (error.name === 'TimeoutError' || error.name === 'AbortError');
    throw new Error(
      timedOut
        ? 'Buffer не ответил на передачу видео вовремя. Повторите попытку.'
        : 'Не удалось передать видео в Buffer по временной приватной ссылке. Проверьте соединение и повторите попытку.',
    );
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
