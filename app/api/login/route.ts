import { hasSameOrigin, passwordMatches, setSessionCookie } from '@/lib/auth';

export const dynamic = 'force-dynamic';

export async function POST(request: Request) {
  if (!hasSameOrigin(request)) {
    return Response.json({ error: 'Запрос отклонён.' }, { status: 403 });
  }

  if (!process.env.APP_PASSWORD) {
    return Response.json({ ok: true });
  }

  let body: { password?: unknown };
  try {
    body = (await request.json()) as { password?: unknown };
  } catch {
    return Response.json({ error: 'Некорректный запрос.' }, { status: 400 });
  }

  if (!passwordMatches(body.password)) {
    return Response.json({ error: 'Неверный пароль.' }, { status: 401 });
  }

  return Response.json(
    { ok: true },
    { headers: { 'Set-Cookie': setSessionCookie(request), 'Cache-Control': 'no-store' } },
  );
}
