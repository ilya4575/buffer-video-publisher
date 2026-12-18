import { isAuthenticated, isPasswordEnabled } from '@/lib/auth';

export const dynamic = 'force-dynamic';

export async function GET(request: Request) {
  return Response.json(
    {
      passwordRequired: isPasswordEnabled(),
      authenticated: isAuthenticated(request),
      blobConfigured: Boolean(process.env.BLOB_READ_WRITE_TOKEN),
    },
    { headers: { 'Cache-Control': 'no-store, max-age=0' } },
  );
}
