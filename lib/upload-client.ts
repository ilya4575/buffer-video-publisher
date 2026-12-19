/**
 * Browser helper: PUT a File to a presigned Vercel Blob URL with real upload
 * progress (XHR upload events) and watchdog timers.
 *
 * The @vercel/blob client upload() streams the body through fetch, which on
 * some mobile browsers never reports progress after the first 0% event and
 * hangs silently. A plain XMLHttpRequest PUT sends the File as-is, reports
 * `upload.onprogress` reliably and can be aborted on a stall.
 */

export type UploadProgressHandler = (loaded: number, total: number) => void;

export type UploadToBlobOptions = {
  contentType?: string;
  onProgress?: UploadProgressHandler;
  /** Abort when no progress event arrives for this long. Default 60 s. */
  stallTimeoutMs?: number;
  /** Hard overall deadline. Default 15 min. */
  timeoutMs?: number;
};

function readableError(status: number, body: string): string {
  const text = body.trim().slice(0, 300);
  if (status === 403) return 'Хранилище отклонило загрузку (403). Проверьте, что Blob-хранилище приватное и подключено к проекту.';
  if (status === 413) return 'Файл слишком большой для этого хранилища (413).';
  if (status === 400) return `Хранилище отклонило запрос (400)${text ? `: ${text}` : ''}.`;
  return `Хранилище ответило ошибкой HTTP ${status}${text ? `: ${text}` : ''}.`;
}

export function uploadFileToPresignedUrl(
  url: string,
  file: File,
  options: UploadToBlobOptions = {},
): Promise<void> {
  const stallTimeoutMs = options.stallTimeoutMs ?? 60_000;
  const timeoutMs = options.timeoutMs ?? 15 * 60 * 1000;

  return new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    let settled = false;
    let stallTimer: ReturnType<typeof setTimeout> | null = null;
    let hardTimer: ReturnType<typeof setTimeout> | null = null;

    const cleanup = () => {
      if (stallTimer) clearTimeout(stallTimer);
      if (hardTimer) clearTimeout(hardTimer);
      stallTimer = null;
      hardTimer = null;
    };

    const fail = (message: string) => {
      if (settled) return;
      settled = true;
      cleanup();
      try {
        xhr.abort();
      } catch {
        // ignore
      }
      reject(new Error(message));
    };

    const armStallTimer = () => {
      if (stallTimer) clearTimeout(stallTimer);
      stallTimer = setTimeout(() => {
        fail(`Загрузка файла остановилась: от хранилища нет ответа уже ${Math.round(stallTimeoutMs / 1000)} с. Проверьте соединение и повторите попытку.`);
      }, stallTimeoutMs);
    };

    xhr.open('PUT', url, true);
    // Mirror the headers the @vercel/blob SDK sends for a presigned PUT.
    xhr.setRequestHeader('x-vercel-blob-access', 'private');
    xhr.setRequestHeader('x-api-version', '13');
    if (options.contentType) {
      // Same value the SDK sends; the store also reads the type from the .mp4 pathname.
      xhr.setRequestHeader('x-content-type', options.contentType);
    }

    xhr.upload.onprogress = (event) => {
      armStallTimer();
      options.onProgress?.(event.loaded, event.lengthComputable ? event.total : file.size);
    };

    xhr.onload = () => {
      if (settled) return;
      if (xhr.status >= 200 && xhr.status < 300) {
        settled = true;
        cleanup();
        options.onProgress?.(file.size, file.size);
        resolve();
      } else {
        fail(readableError(xhr.status, xhr.responseText || ''));
      }
    };

    xhr.onerror = () => fail('Не удалось связаться с хранилищем. Проверьте интернет-соединение (VPN) и повторите попытку.');
    xhr.ontimeout = () => fail('Хранилище не ответило вовремя. Повторите попытку.');
    xhr.onabort = () => {
      if (!settled) fail('Загрузка отменена.');
    };

    armStallTimer();
    hardTimer = setTimeout(() => {
      fail('Загрузка файла заняла слишком много времени. Проверьте соединение и повторите попытку.');
    }, timeoutMs);

    xhr.send(file);
  });
}
