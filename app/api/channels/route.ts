import { authorizeRequest } from '@/lib/auth';
import { bufferGraphQL, getBufferApiKey, publicErrorMessage } from '@/lib/buffer';

export const dynamic = 'force-dynamic';

type PinterestBoard = { serviceId: string; name: string };

type BufferChannelResponse = {
  id: string;
  name: string;
  displayName: string | null;
  service: string;
  type: string;
  isDisconnected?: boolean;
  isLocked?: boolean;
  isQueuePaused?: boolean;
  metadata: {
    boards?: PinterestBoard[];
    maxCharacters?: number | null;
    subscriptionType?: string | null;
  } | null;
};

export async function GET(request: Request) {
  const unauthorized = authorizeRequest(request);
  if (unauthorized) return unauthorized;

  const apiKey = getBufferApiKey(request);
  if (!apiKey) {
    return Response.json({ error: 'Введите ваш Buffer API key на сайте.' }, { status: 401 });
  }

  const organizationId = new URL(request.url).searchParams.get('organizationId')?.trim();
  if (!organizationId) {
    return Response.json({ error: 'Выберите организацию Buffer.' }, { status: 400 });
  }

  // The ID is JSON-escaped before interpolation; this avoids accepting GraphQL syntax from the URL.
  const safeOrganizationId = JSON.stringify(organizationId);
  const query = `
    query GetChannels {
      channels(input: { organizationId: ${safeOrganizationId} }) {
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

  try {
    const data = await bufferGraphQL<{ channels: BufferChannelResponse[] }>(query, apiKey, undefined, {
      timeoutMs: 25_000,
    });
    const channels = (data.channels ?? []).map(({ metadata, ...channel }) => ({
      ...channel,
      boards: metadata?.boards ?? [],
      maxCharacters: metadata?.maxCharacters ?? null,
      twitterSubscription: metadata?.subscriptionType ?? null,
      isDisconnected: Boolean(channel.isDisconnected),
      isLocked: Boolean(channel.isLocked),
      isQueuePaused: Boolean(channel.isQueuePaused),
    }));

    return Response.json(
      { channels },
      { headers: { 'Cache-Control': 'no-store, max-age=0' } },
    );
  } catch (error) {
    return Response.json({ error: publicErrorMessage(error) }, { status: 502 });
  }
}
