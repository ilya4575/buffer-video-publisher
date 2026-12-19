import { authorizeRequest } from '@/lib/auth';
import { bufferGraphQL, getBufferApiKey, publicErrorMessage } from '@/lib/buffer';

export const dynamic = 'force-dynamic';

export async function GET(request: Request) {
  const unauthorized = authorizeRequest(request);
  if (unauthorized) return unauthorized;

  const apiKey = getBufferApiKey(request);
  if (!apiKey) {
    return Response.json({ error: 'Введите ваш Buffer API key на сайте.' }, { status: 401 });
  }

  try {
    const data = await bufferGraphQL<{
      account: { organizations: Array<{ id: string; name: string }> };
    }>(`
      query GetOrganizations {
        account {
          organizations {
            id
            name
          }
        }
      }
    `, apiKey, undefined, { timeoutMs: 15_000 });

    return Response.json(
      { organizations: data.account.organizations ?? [] },
      { headers: { 'Cache-Control': 'no-store, max-age=0' } },
    );
  } catch (error) {
    return Response.json({ error: publicErrorMessage(error) }, { status: 502 });
  }
}
