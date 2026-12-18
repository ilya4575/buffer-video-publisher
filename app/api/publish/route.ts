import { del, head, issueSignedToken, presignUrl } from '@vercel/blob';
import {
  authorizeRequest,
  hasSameOrigin,
  sameOriginError,
} from '@/lib/auth';
import { bufferGraphQL, getBufferApiKey, publicErrorMessage } from '@/lib/buffer';
import { importFileFromUrlToBuffer, safeMp4Filename, type UploadedBufferAsset } from '@/lib/buffer-media';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
export const maxDuration = 300;

const MAX_VIDEO_BYTES = 500 * 1024 * 1024;
const MAX_CHANNELS_PER_SUBMISSION = 20;
const MAX_TEXT_LENGTH = 10_000;
const ALLOWED_PATH = /^buffer-uploads\/[a-z0-9-]{1,180}\.mp4$/i;
const SIGNED_URL_LIFETIME_MS = 15 * 60 * 1000;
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
};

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
};

type ChannelResult = {
  channelId: string;
  channelName: string;
  ok: boolean;
  postId?: string;
  dueAt?: string | null;
  message?: string;
};

const CHANNELS_QUERY = (organizationId: string) => `
  query GetChannelsForPublishing {
    channels(input: { organizationId: ${JSON.stringify(organizationId)} }) {
      id
      name
      displayName
      service
      type
      metadata {
        ... on PinterestMetadata {
          boards {
            serviceId
            name
          }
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
  return null;
}

function wait(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitUntilAssetReady(
  organizationId: string,
  asset: UploadedBufferAsset,
  apiKey: string,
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

  const deadline = Date.now() + 180_000;
  let delayMs = 5_000;

  while (status === 'processing' && Date.now() < deadline) {
    await wait(delayMs);
    const data = await bufferGraphQL<{
      assets: { edges: Array<{ node: { id: string; status: string; type: string } }> };
    }>(query, apiKey);
    const current = data.assets.edges.find((edge) => edge.node.id === asset.id)?.node;

    if (!current) {
      throw new Error('Buffer не нашёл загруженный asset. Проверьте ключ и разрешение assets:read.');
    }

    status = current.status;
    if (status === 'failed') {
      throw new Error('Buffer не смог обработать MP4. Проверьте кодек/файл и загрузите его повторно.');
    }
    delayMs = Math.min(delayMs * 2, 60_000);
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

  if (!organizationId) return responseError('Выберите организацию Buffer.', 400);
  if (!pathname || !ALLOWED_PATH.test(pathname)) return responseError('Временный MP4-файл не найден. Загрузите его ещё раз.', 400);
  if (!originalFileName.toLowerCase().endsWith('.mp4')) return responseError('Нужен файл с расширением .mp4.', 400);
  if (!title || !description) return responseError('Заполните название и описание.', 400);
  if (text.length > MAX_TEXT_LENGTH) {
    return responseError(`Название и описание вместе должны быть не длиннее ${MAX_TEXT_LENGTH} символов.`, 400);
  }
  if (channelIds.length === 0) return responseError('Выберите хотя бы один канал.', 400);
  if (channelIds.length > MAX_CHANNELS_PER_SUBMISSION) {
    return responseError(`За одну отправку можно выбрать не более ${MAX_CHANNELS_PER_SUBMISSION} каналов.`, 400);
  }
  try {
    const channelData = await bufferGraphQL<{ channels: Array<Omit<BufferChannel, 'boards'> & { metadata: { boards?: PinterestBoard[] } | null }> }>(
      CHANNELS_QUERY(organizationId),
      apiKey,
    );
    const allChannels: BufferChannel[] = (channelData.channels ?? []).map(({ metadata, ...channel }) => ({
      ...channel,
      boards: metadata?.boards ?? [],
    }));
    const byId = new Map(allChannels.map((channel) => [channel.id, channel]));
    const chosenChannels = channelIds.map((id) => byId.get(id)).filter((channel): channel is BufferChannel => Boolean(channel));

    if (chosenChannels.length !== channelIds.length) {
      return responseError('Один или несколько выбранных каналов не принадлежат этой организации. Обновите список каналов.', 400);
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
      if (title.length > 100) return responseError('Название для YouTube не должно превышать 100 символов.', 400);
      if (text.length > 5000) return responseError('Описание видео YouTube вместе с названием не должно превышать 5000 символов.', 400);
    }

    if (pinterestChannels.length > 0) {
      if (title.length > 100) return responseError('Название для Pinterest не должно превышать 100 символов.', 400);
      if (text.length > 500) return responseError('Текст публикации для Pinterest не должен превышать 500 символов.', 400);
      const hasInvalidBoard = pinterestChannels.some((channel) =>
        !channel.boards.some((board) => board.serviceId === pinterestBoardIds[channel.id]),
      );
      if (hasInvalidBoard) {
        return responseError('Выберите доску Pinterest для каждого выбранного канала Pinterest.', 400);
      }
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
    const asset = await importFileFromUrlToBuffer(
      presignedUrl,
      safeMp4Filename(originalFileName),
      organizationId,
      apiKey,
    );

    await waitUntilAssetReady(organizationId, asset, apiKey);

    const createPostMutation = `
      mutation CreateVideoPost($input: CreatePostInput!) {
        createPost(input: $input) {
          ... on PostActionSuccess {
            post {
              id
              dueAt
            }
          }
          ... on MutationError {
            message
          }
        }
      }
    `;

    const results: ChannelResult[] = [];
    for (const channel of chosenChannels) {
      try {
        const input: Record<string, unknown> = {
          channelId: channel.id,
          text,
          schedulingType: 'automatic',
          mode: 'addToQueue',
          assets: [{ video: { id: asset.id } }],
        };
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
            post?: { id: string; dueAt: string | null };
            message?: string;
          };
        }>(createPostMutation, apiKey, { input });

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
    }

    return Response.json(
      {
        assetId: asset.id,
        text,
        results,
        successCount: results.filter((result) => result.ok).length,
      },
      { headers: { 'Cache-Control': 'no-store' } },
    );
  } catch (error) {
    return responseError(publicErrorMessage(error), 502);
  } finally {
    // Buffer now holds the durable asset, so remove the temporary private Blob copy.
    try {
      await del(pathname);
    } catch {
      // A failed cleanup must not hide the upload/post result; the private object can be deleted in Storage.
    }
  }
}
