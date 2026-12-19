import { del, head, issueSignedToken, presignUrl } from '@vercel/blob';
import {
  authorizeRequest,
  hasSameOrigin,
  sameOriginError,
} from '@/lib/auth';
import { bufferGraphQL, getBufferApiKey, publicErrorMessage } from '@/lib/buffer';
import { importFileFromUrlToBuffer, safeMp4Filename, type UploadedBufferAsset } from '@/lib/buffer-media';
import {
  APP_MAX_TEXT_LENGTH,
  validateChannelText,
} from '@/lib/buffer-limits';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
export const maxDuration = 300;

const MAX_VIDEO_BYTES = 500 * 1024 * 1024;
const MAX_CHANNELS_PER_SUBMISSION = 20;
const ALLOWED_PATH = /^buffer-uploads\/[a-z0-9-]{1,180}\.mp4$/i;
const SIGNED_URL_LIFETIME_MS = 15 * 60 * 1000;
const IMPORT_TIMEOUT_MS = 90_000;
const ASSET_READY_TIMEOUT_MS = 120_000;
const YOUTUBE_CATEGORY_IDS = new Set([
  '1', '2', '10', '15', '17', '19', '20', '22', '23', '24', '25', '26', '27', '28', '29',
]);
const YOUTUBE_VIDEO_TYPES = new Set(['short', 'regularVideo']);
const VIDEO_SERVICES = new Set([
  'bluesky', 'facebook', 'instagram', 'linkedin', 'mastodon', 'pinterest',
  'substack', 'threads', 'tiktok', 'twitter', 'youtube',
]);

type PinterestBoard = { serviceId: string; name: string };

type BufferChannel = {
  id: string;
  name: string;
  displayName: string | null;
  service: string;
  type: string;
  boards: PinterestBoard[];
  maxCharacters: number | null;
  twitterSubscription: string | null;
  isDisconnected: boolean;
  isLocked: boolean;
};

type ChannelMetadataResponse = {
  boards?: PinterestBoard[];
  maxCharacters?: number | null;
  subscriptionType?: string | null;
} | null;

type PublishBody = {
  organizationId?: unknown;
  channelIds?: unknown;
  title?: unknown;
  description?: unknown;
  pathname?: unknown;
  fileName?: unknown;
  pinterestBoardIds?: unknown;
  youtubeCategoryId?: unknown;
  youtubeVideoType?: unknown;
  scheduleMode?: unknown;
  dueAt?: unknown;
};

type ScheduleMode = 'now' | 'queue' | 'custom';

type ParsedSchedule = {
  mode?: ScheduleMode;
  /** ISO timestamp in UTC, only for custom mode. */
  dueAt?: string;
  error?: string;
};

function parseSchedule(rawMode: unknown, rawDueAt: unknown): ParsedSchedule {
  const requested = typeof rawMode === 'string' && rawMode ? rawMode : 'queue';
  if (requested === 'now' || requested === 'queue') return { mode: requested };
  if (requested !== 'custom') return { error: 'Неизвестный режим публикации.' };
  const value = typeof rawDueAt === 'string' ? rawDueAt.trim() : '';
  if (!value) return { error: 'Укажите дату и время публикации.' };
  const when = new Date(value);
  if (Number.isNaN(when.getTime())) return { error: 'Некорректная дата и время публикации.' };
  if (when.getTime() <= Date.now() + 60_000) {
    return { error: 'Время публикации должно быть минимум на минуту в будущем. Выберите «Сейчас» или более позднее время.' };
  }
  return { mode: 'custom', dueAt: when.toISOString() };
}

type ChannelResult = {
  channelId: string;
  channelName: string;
  ok: boolean;
  postId?: string;
  dueAt?: string | null;
  message?: string;
};

type ProgressEvent =
  | { type: 'progress'; stage: 'buffer' | 'posts'; progress: number; message?: string; done?: number; total?: number }
  | { type: 'error'; stage: 'buffer' | 'posts'; error: string }
  | {
      type: 'result';
      assetId: string;
      text: string;
      results: ChannelResult[];
      successCount: number;
    };

const CHANNELS_QUERY = (organizationId: string) => `
  query GetChannelsForPublishing {
    channels(input: { organizationId: ${JSON.stringify(organizationId)} }) {
      id
      name
      displayName
      service
      type
      isDisconnected
      isLocked
      isQueuePaused
      metadata {
        ... on PinterestMetadata {
          boards {
            serviceId
            name
          }
        }
        ... on MastodonMetadata {
          maxCharacters
        }
        ... on TwitterMetadata {
          subscriptionType
        }
      }
    }
  }
`;

function responseError(message: string, status: number) {
  return Response.json({ error: message }, { status, headers: { 'Cache-Control': 'no-store' } });
}

function normalizedService(channel: BufferChannel): string {
  return channel.service.toLowerCase().replace(/[^a-z]/g, '');
}

function channelIneligibilityReason(channel: BufferChannel): string | null {
  const service = normalizedService(channel);
  const type = channel.type.toLowerCase();

  if (service === 'instagram' && type === 'profile') return 'требует публикацию через напоминание';
  if (service === 'facebook' && type === 'group') return 'требует публикацию через напоминание';
  if (['google', 'googlebusiness', 'googlebusinessprofile'].includes(service)) {
    return 'Buffer не поддерживает видео для Google Business Profile';
  }
  if (!VIDEO_SERVICES.has(service)) return 'этот сервис не поддерживается формой';
  if (service === 'pinterest' && channel.boards.length === 0) return 'у канала нет доступных досок Pinterest';
  if (channel.isDisconnected) return 'канал отключён от Buffer — переподключите его в Buffer';
  if (channel.isLocked) return 'канал заблокирован тарифом Buffer';
  return null;
}

function wait(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitUntilAssetReady(
  organizationId: string,
  asset: UploadedBufferAsset,
  apiKey: string,
  onProgress: (progress: number, message: string) => void,
): Promise<void> {
  let status = asset.status || 'processing';
  if (status === 'ready') return;
  if (status === 'failed') throw new Error('Buffer не смог обработать MP4. Проверьте файл и загрузите его повторно.');

  const assetId = JSON.stringify(asset.id);
  const orgId = JSON.stringify(organizationId);
  const query = `
    query GetUploadedAssetStatus {
      assets(input: { organizationId: ${orgId}, ids: [${assetId}] }) {
        edges {
          node {
            id
            status
            type
          }
        }
      }
    }
  `;

  const startedAt = Date.now();
  const deadline = startedAt + ASSET_READY_TIMEOUT_MS;
  let delayMs = 5_000;

  while (status === 'processing' && Date.now() < deadline) {
    await wait(delayMs);
    const data = await bufferGraphQL<{
      assets: { edges: Array<{ node: { id: string; status: string; type: string } }> };
    }>(query, apiKey, undefined, { timeoutMs: 20_000 });
    const current = data.assets.edges.find((edge) => edge.node.id === asset.id)?.node;

    if (!current) {
      throw new Error('Buffer не нашёл загруженный asset. Проверьте ключ и разрешение assets:read.');
    }

    status = current.status;
    if (status === 'failed') {
      throw new Error('Buffer не смог обработать MP4. Проверьте кодек/файл и загрузите его повторно.');
    }
    if (status === 'processing') {
      const elapsed = Date.now() - startedAt;
      onProgress(55 + Math.min(40, Math.round((elapsed / ASSET_READY_TIMEOUT_MS) * 40)), 'Buffer обрабатывает видео…');
    }
    delayMs = Math.min(delayMs * 2, 30_000);
  }

  if (status !== 'ready') {
    throw new Error('Buffer ещё обрабатывает видео. Подождите немного и попробуйте снова.');
  }
}

function readPinterestBoardIds(value: unknown): Record<string, string> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return {};
  return Object.fromEntries(
    Object.entries(value as Record<string, unknown>)
      .filter((entry): entry is [string, string] => typeof entry[1] === 'string'),
  );
}

function metadataForChannel(
  channel: BufferChannel,
  title: string,
  pinterestBoardIds: Record<string, string>,
  youtubeCategoryId: string,
  youtubeVideoType: string,
): Record<string, unknown> | undefined {
  const service = normalizedService(channel);
  const metadata: Record<string, unknown> = {};

  if (service === 'facebook') metadata.facebook = { type: 'post' };
  if (service === 'instagram') {
    metadata.instagram = { type: 'reel', shouldShareToFeed: true };
  }
  if (service === 'pinterest') {
    metadata.pinterest = {
      boardServiceId: pinterestBoardIds[channel.id],
      title,
    };
  }
  if (service === 'youtube') {
    metadata.youtube = {
      title,
      categoryId: youtubeCategoryId,
      type: youtubeVideoType,
    };
  }

  return Object.keys(metadata).length > 0 ? metadata : undefined;
}

export async function POST(request: Request) {
  if (!hasSameOrigin(request)) return sameOriginError();

  const unauthorized = authorizeRequest(request);
  if (unauthorized) return unauthorized;

  const apiKey = getBufferApiKey(request);
  if (!apiKey) return responseError('Введите ваш Buffer API key на сайте.', 401);

  let body: PublishBody;
  try {
    body = (await request.json()) as PublishBody;
  } catch {
    return responseError('Некорректный запрос публикации.', 400);
  }

  const organizationId = typeof body.organizationId === 'string' ? body.organizationId.trim() : '';
  const pathname = typeof body.pathname === 'string' ? body.pathname : '';
  const originalFileName = typeof body.fileName === 'string' ? body.fileName : '';
  const title = typeof body.title === 'string' ? body.title.trim() : '';
  const description = typeof body.description === 'string' ? body.description.trim() : '';
  const requestedChannelIds = Array.isArray(body.channelIds)
    ? body.channelIds.filter((value): value is string => typeof value === 'string')
    : [];
  const channelIds = Array.from(new Set(requestedChannelIds.map((id) => id.trim()).filter(Boolean)));
  const pinterestBoardIds = readPinterestBoardIds(body.pinterestBoardIds);
  const youtubeCategoryId = typeof body.youtubeCategoryId === 'string' ? body.youtubeCategoryId : '';
  const youtubeVideoType = typeof body.youtubeVideoType === 'string' ? body.youtubeVideoType : '';
  const text = `${title}\n${description}`;
  const schedule = parseSchedule(body.scheduleMode, body.dueAt);

  if (!organizationId) return responseError('Выберите организацию Buffer.', 400);
  if (!schedule) return responseError('Укажите время публикации: сейчас, в очередь или конкретные дату и время.', 400);
  if (schedule.error) return responseError(schedule.error, 400);
  if (!pathname || !ALLOWED_PATH.test(pathname)) return responseError('Временный MP4-файл не найден. Загрузите его ещё раз.', 400);
  if (!originalFileName.toLowerCase().endsWith('.mp4')) return responseError('Нужен файл с расширением .mp4.', 400);
  if (!title || !description) return responseError('Заполните название и описание.', 400);
  if (text.length > APP_MAX_TEXT_LENGTH) {
    return responseError(`Название и описание вместе должны быть не длиннее ${APP_MAX_TEXT_LENGTH} символов.`, 400);
  }
  if (channelIds.length === 0) return responseError('Выберите хотя бы один канал.', 400);
  if (channelIds.length > MAX_CHANNELS_PER_SUBMISSION) {
    return responseError(`За одну отправку можно выбрать не более ${MAX_CHANNELS_PER_SUBMISSION} каналов.`, 400);
  }

  let chosenChannels: BufferChannel[];
  try {
    const channelData = await bufferGraphQL<{
      channels: Array<{
        id: string;
        name: string;
        displayName: string | null;
        service: string;
        type: string;
        isDisconnected?: boolean;
        isLocked?: boolean;
        metadata: ChannelMetadataResponse;
      }>;
    }>(CHANNELS_QUERY(organizationId), apiKey, undefined, { timeoutMs: 25_000 });

    const allChannels: BufferChannel[] = (channelData.channels ?? []).map(({ metadata, ...channel }) => ({
      ...channel,
      boards: metadata?.boards ?? [],
      maxCharacters: metadata?.maxCharacters ?? null,
      twitterSubscription: metadata?.subscriptionType ?? null,
      isDisconnected: Boolean(channel.isDisconnected),
      isLocked: Boolean(channel.isLocked),
    }));
    const byId = new Map(allChannels.map((channel) => [channel.id, channel]));
    chosenChannels = channelIds
      .map((id) => byId.get(id))
      .filter((channel): channel is BufferChannel => Boolean(channel));

    if (chosenChannels.length !== channelIds.length) {
      return responseError('Один или несколько выбранных каналов не принадлежат этой организации. Обновите список каналов.', 400);
    }
  } catch (error) {
    return responseError(publicErrorMessage(error), 502);
  }

  const unavailable = chosenChannels
    .map((channel) => ({ channel, reason: channelIneligibilityReason(channel) }))
    .filter((entry): entry is { channel: BufferChannel; reason: string } => Boolean(entry.reason));
  if (unavailable.length > 0) {
    const names = unavailable
      .map(({ channel, reason }) => `${channel.displayName || channel.name} — ${reason}`)
      .join('; ');
    return responseError(`Нельзя добавить выбранные каналы: ${names}.`, 400);
  }

  const youtubeSelected = chosenChannels.some((channel) => normalizedService(channel) === 'youtube');
  const pinterestChannels = chosenChannels.filter((channel) => normalizedService(channel) === 'pinterest');
  if (youtubeSelected) {
    if (!YOUTUBE_CATEGORY_IDS.has(youtubeCategoryId)) {
      return responseError('Для публикации на YouTube выберите категорию видео.', 400);
    }
    if (!YOUTUBE_VIDEO_TYPES.has(youtubeVideoType)) {
      return responseError('Выберите формат видео YouTube: обычное видео или Shorts.', 400);
    }
  }

  if (pinterestChannels.length > 0) {
    const hasInvalidBoard = pinterestChannels.some((channel) =>
      !channel.boards.some((board) => board.serviceId === pinterestBoardIds[channel.id]),
    );
    if (hasInvalidBoard) {
      return responseError('Выберите доску Pinterest для каждого выбранного канала Pinterest.', 400);
    }
  }

  // Limits differ per network: X is 280, Threads 500, Bluesky 300, Instagram 2200 and so on.
  const limitProblems = chosenChannels
    .map((channel) =>
      validateChannelText(
        {
          service: channel.service,
          type: channel.type,
          maxCharacters: channel.maxCharacters,
          twitterSubscription: channel.twitterSubscription,
        },
        channel.displayName || channel.name,
        title,
        text,
      ),
    )
    .filter((problem): problem is string => Boolean(problem));
  if (limitProblems.length > 0) {
    return responseError(`Текст не подходит для выбранных каналов: ${limitProblems.join('; ')}.`, 400);
  }

  let blobMetadata;
  try {
    blobMetadata = await head(pathname);
  } catch {
    return responseError('Временное видео не найдено в приватном Vercel Blob. Загрузите файл ещё раз.', 404);
  }

  const size = blobMetadata.size;
  const contentType = (blobMetadata.contentType || '').split(';')[0].trim().toLowerCase();
  if (!Number.isSafeInteger(size) || size <= 0) {
    return responseError('Не удалось определить размер MP4-файла.', 400);
  }
  if (size > MAX_VIDEO_BYTES) {
    return responseError('Размер видео превышает лимит приложения 500 МБ.', 413);
  }
  if (contentType && contentType !== 'video/mp4') {
    return responseError('Загруженный файл не распознан как video/mp4.', 415);
  }

  const encoder = new TextEncoder();
  const stream = new ReadableStream<Uint8Array>({
    async start(controller) {
      let closed = false;
      const send = (event: ProgressEvent) => {
        if (closed) return;
        try {
          controller.enqueue(encoder.encode(`${JSON.stringify(event)}\n`));
        } catch {
          closed = true;
        }
      };
      let stage: 'buffer' | 'posts' = 'buffer';

      try {
        send({ type: 'progress', stage: 'buffer', progress: 5, message: 'Готовим приватную ссылку на видео…' });

        const validUntil = Date.now() + SIGNED_URL_LIFETIME_MS;
        const signedToken = await issueSignedToken({
          pathname,
          operations: ['get'],
          validUntil,
        });
        const { presignedUrl } = await presignUrl(signedToken, {
          operation: 'get',
          pathname,
          access: 'private',
          validUntil,
        });

        send({ type: 'progress', stage: 'buffer', progress: 15, message: 'Buffer скачивает видео по ссылке…' });

        const asset = await importFileFromUrlToBuffer(
          presignedUrl,
          safeMp4Filename(originalFileName),
          organizationId,
          apiKey,
          IMPORT_TIMEOUT_MS,
        );

        send({
          type: 'progress',
          stage: 'buffer',
          progress: asset.status === 'ready' ? 100 : 55,
          message: asset.status === 'ready' ? 'Буфер принял видео' : 'Buffer обрабатывает видео…',
        });

        await waitUntilAssetReady(organizationId, asset, apiKey, (progress, message) => {
          send({ type: 'progress', stage: 'buffer', progress, message });
        });

        send({ type: 'progress', stage: 'buffer', progress: 100, message: 'Буфер принял видео' });
        stage = 'posts';

        const createPostMutation = `
          mutation CreateVideoPost($input: CreatePostInput!) {
            createPost(input: $input) {
              ... on PostActionSuccess {
                post {
                  id
                  dueAt
                  status
                }
              }
              ... on MutationError {
                message
              }
            }
          }
        `;

        const results: ChannelResult[] = [];
        for (const [index, channel] of chosenChannels.entries()) {
          send({
            type: 'progress',
            stage: 'posts',
            progress: Math.round((index / chosenChannels.length) * 100),
            done: index,
            total: chosenChannels.length,
            message: schedule.mode === 'now'
              ? `Публикуем сейчас: ${channel.displayName || channel.name}`
              : `Создаём пост: ${channel.displayName || channel.name}`,
          });
          try {
            const input: Record<string, unknown> = {
              channelId: channel.id,
              text,
              schedulingType: 'automatic',
              mode: schedule.mode === 'now' ? 'shareNow' : schedule.mode === 'custom' ? 'customScheduled' : 'addToQueue',
              assets: [{ video: { id: asset.id } }],
            };
            if (schedule.mode === 'custom' && schedule.dueAt) input.dueAt = schedule.dueAt;
            const metadata = metadataForChannel(
              channel,
              title,
              pinterestBoardIds,
              youtubeCategoryId,
              youtubeVideoType,
            );
            if (metadata) input.metadata = metadata;

            const data = await bufferGraphQL<{
              createPost: {
                post?: { id: string; dueAt: string | null; status?: string | null };
                message?: string;
              };
            }>(createPostMutation, apiKey, { input }, { timeoutMs: 30_000 });

            const created = data.createPost;
            if (created?.post?.id) {
              results.push({
                channelId: channel.id,
                channelName: channel.displayName || channel.name,
                ok: true,
                postId: created.post.id,
                dueAt: created.post.dueAt,
              });
            } else {
              results.push({
                channelId: channel.id,
                channelName: channel.displayName || channel.name,
                ok: false,
                message: created?.message || 'Buffer не подтвердил создание поста.',
              });
            }
          } catch (error) {
            results.push({
              channelId: channel.id,
              channelName: channel.displayName || channel.name,
              ok: false,
              message: publicErrorMessage(error),
            });
          }
          send({
            type: 'progress',
            stage: 'posts',
            progress: Math.round(((index + 1) / chosenChannels.length) * 100),
            done: index + 1,
            total: chosenChannels.length,
            message: `Обработано каналов: ${index + 1} из ${chosenChannels.length}`,
          });
        }

        send({
          type: 'result',
          assetId: asset.id,
          text,
          results,
          successCount: results.filter((result) => result.ok).length,
        });
      } catch (error) {
        send({ type: 'error', stage, error: publicErrorMessage(error) });
      } finally {
        // Buffer now holds the durable asset, so remove the temporary private Blob copy.
        try {
          await del(pathname);
        } catch {
          // A failed cleanup must not hide the upload/post result; the private object can be deleted in Storage.
        }
        closed = true;
        try {
          controller.close();
        } catch {
          // The stream may already be cancelled by the browser.
        }
      }
    },
  });

  return new Response(stream, {
    headers: {
      'Content-Type': 'application/x-ndjson; charset=utf-8',
      'Cache-Control': 'no-store, no-transform',
      'X-Accel-Buffering': 'no',
    },
  });
}
