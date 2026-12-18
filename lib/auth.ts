import { createHash, createHmac, timingSafeEqual } from 'node:crypto';

const COOKIE_NAME = 'buffer-video-session';
const SESSION_LIFETIME_SECONDS = 60 * 60 * 24 * 7;

function configuredPassword(): string | null {
  const password = process.env.APP_PASSWORD;
  return password && password.length > 0 ? password : null;
}

export function isPasswordEnabled(): boolean {
  return configuredPassword() !== null;
}

function safeEqual(left: string, right: string): boolean {
  const leftDigest = createHash('sha256').update(left).digest();
  const rightDigest = createHash('sha256').update(right).digest();
  return timingSafeEqual(leftDigest, rightDigest);
}

function sessionSignature(expiry: string, password: string): string {
  return createHmac('sha256', password)
    .update(`buffer-video-session:${expiry}`)
    .digest('base64url');
}

export function isAuthenticated(request: Request): boolean {
  const password = configuredPassword();
  if (!password) return true;

  const cookieHeader = request.headers.get('cookie') ?? '';
  const cookie = cookieHeader
    .split(';')
    .map((part) => part.trim())
    .find((part) => part.startsWith(`${COOKIE_NAME}=`));

  if (!cookie) return false;

  const token = cookie.slice(COOKIE_NAME.length + 1);
  const separator = token.indexOf('.');
  if (separator < 1) return false;

  const expiry = token.slice(0, separator);
  const signature = token.slice(separator + 1);
  const expiryMs = Number(expiry);
  if (!Number.isSafeInteger(expiryMs) || expiryMs <= Date.now()) return false;
  if (!signature) return false;

  return safeEqual(signature, sessionSignature(expiry, password));
}

export function authorizeRequest(request: Request): Response | null {
  if (isAuthenticated(request)) return null;
  return Response.json({ error: 'Войдите в приложение, чтобы продолжить.' }, { status: 401 });
}

/**
 * For browser writes, accept requests only when their Origin matches the request host.
 * This is a CSRF guard, not a substitute for authentication.
 */
export function hasSameOrigin(request: Request): boolean {
  const origin = request.headers.get('origin');
  if (!origin) return false;

  const forwardedHost = request.headers.get('x-forwarded-host')?.split(',')[0]?.trim();
  const host = forwardedHost || request.headers.get('host');
  if (!host) return false;

  try {
    return new URL(origin).host.toLowerCase() === host.toLowerCase();
  } catch {
    return false;
  }
}

export function sameOriginError(): Response {
  return Response.json({ error: 'Запрос отклонён: источник запроса не совпадает с сайтом.' }, { status: 403 });
}

export function setSessionCookie(request: Request): string {
  const password = configuredPassword();
  if (!password) return '';

  const expiry = String(Date.now() + SESSION_LIFETIME_SECONDS * 1000);
  const signature = sessionSignature(expiry, password);
  const secure = new URL(request.url).protocol === 'https:' || request.headers.get('x-forwarded-proto') === 'https';
  const secureFlag = secure ? '; Secure' : '';

  return `${COOKIE_NAME}=${expiry}.${signature}; Path=/; HttpOnly; SameSite=Strict; Max-Age=${SESSION_LIFETIME_SECONDS}${secureFlag}`;
}

export function clearSessionCookie(request: Request): string {
  const secure = new URL(request.url).protocol === 'https:' || request.headers.get('x-forwarded-proto') === 'https';
  const secureFlag = secure ? '; Secure' : '';
  return `${COOKIE_NAME}=; Path=/; HttpOnly; SameSite=Strict; Max-Age=0${secureFlag}`;
}

export function passwordMatches(candidate: unknown): boolean {
  const password = configuredPassword();
  if (!password || typeof candidate !== 'string') return false;
  return safeEqual(candidate, password);
}
