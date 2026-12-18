import { clearSessionCookie, hasSameOrigin } from '@/lib/auth';

export const dynamic = 'force-dynamic';

export async function POST(request: Request) {
  if (!hasSameOrigin(request)) {
    return Response.json({ error: 'Запрос отклонён.' }, { status: 403 });
  }

  return Response.json(
    { ok: true },
    { headers: { 'Set-Cookie': clearSessionCookie(request), 'Cache-Control': 'no-store' } },
  );
}
