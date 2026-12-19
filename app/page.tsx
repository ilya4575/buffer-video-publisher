'use client';

import { type ChangeEvent, type FormEvent, useEffect, useMemo, useRef, useState } from 'react';
import { limitsForChannels, validateChannelText } from '@/lib/buffer-limits';
import { uploadFileToPresignedUrl } from '@/lib/upload-client';

type AppStatus = {
  passwordRequired: boolean;
  authenticated: boolean;
  blobConfigured: boolean;
};

type Organization = { id: string; name: string };

type PinterestBoard = { serviceId: string; name: string };

type BufferChannel = {
  id: string;
  name: string;
  displayName: string | null;
  service: string;
  type: string;
  boards: PinterestBoard[];
  maxCharacters?: number | null;
  twitterSubscription?: string | null;
  isDisconnected?: boolean;
  isLocked?: boolean;
  isQueuePaused?: boolean;
};

type StepStatus = 'idle' | 'active' | 'done' | 'error';

type StepState = {
  status: StepStatus;
  progress: number;
  detail: string;
};

type Steps = [StepState, StepState, StepState];

const IDLE_STEPS: Steps = [
  { status: 'idle', progress: 0, detail: 'Видео ещё не выбрано для отправки' },
  { status: 'idle', progress: 0, detail: 'Ждёт загрузки файла' },
  { status: 'idle', progress: 0, detail: 'Ждёт, пока Buffer примет видео' },
];

type PublishEvent =
  | { type: 'progress'; stage: 'buffer' | 'posts'; progress: number; message?: string; done?: number; total?: number }
  | { type: 'error'; stage: 'buffer' | 'posts'; error: string }
  | { type: 'result'; assetId: string; results: ResultItem[]; successCount: number };

type ResultItem = {
  channelId: string;
  channelName: string;
  ok: boolean;
  postId?: string;
  dueAt?: string | null;
  message?: string;
};

const MAX_VIDEO_BYTES = 500 * 1024 * 1024;
const BUFFER_API_KEY_STORAGE_KEY = 'buffer-video-queue:buffer-api-key';
const STEP_TITLES = [
  'Отправлено',
  'Буфер принял видео',
  'Опубликовано',
] as const;
const YOUTUBE_CATEGORIES = [
  ['1', 'Film & Animation'], ['2', 'Autos & Vehicles'], ['10', 'Music'], ['15', 'Pets & Animals'],
  ['17', 'Sports'], ['19', 'Travel & Events'], ['20', 'Gaming'], ['22', 'People & Blogs'],
  ['23', 'Comedy'], ['24', 'Entertainment'], ['25', 'News & Politics'], ['26', 'Howto & Style'],
  ['27', 'Education'], ['28', 'Science & Technology'], ['29', 'Nonprofits & Activism'],
] as const;

function formatBytes(bytes: number): string {
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(0)} КБ`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} МБ`;
}

function normalizedService(channel: BufferChannel): string {
  return channel.service.toLowerCase().replace(/[^a-z]/g, '');
}

function channelIneligibilityReason(channel: BufferChannel): string | null {
  const service = normalizedService(channel);
  const type = channel.type.toLowerCase();

  if (service === 'instagram' && type === 'profile') return 'нужен reminder';
  if (service === 'facebook' && type === 'group') return 'нужен reminder';
  if (['google', 'googlebusiness', 'googlebusinessprofile'].includes(service)) return 'видео не поддерживается';
  if (!['bluesky', 'facebook', 'instagram', 'linkedin', 'mastodon', 'pinterest', 'substack', 'threads', 'tiktok', 'twitter', 'youtube'].includes(service)) {
    return 'сервис не поддерживается';
  }
  if (service === 'pinterest' && channel.boards.length === 0) return 'нет доступных досок';
  if (channel.isDisconnected) return 'канал отключён';
  if (channel.isLocked) return 'канал заблокирован';
  return null;
}

function formatDueAt(value?: string | null): string | null {
  if (!value) return null;
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return null;
  return new Intl.DateTimeFormat('ru-RU', { dateStyle: 'medium', timeStyle: 'short' }).format(date);
}

/** Value for <input type="datetime-local"> in the device's own time zone. */
function toLocalDateTimeInput(date: Date): string {
  const pad = (value: number) => String(value).padStart(2, '0');
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}T${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

async function readJson<T>(response: Response): Promise<T & { error?: string }> {
  const data = (await response.json().catch(() => ({}))) as T & { error?: string };
  if (!response.ok) throw new Error(data.error || `Ошибка HTTP ${response.status}.`);
  return data;
}

export default function HomePage() {
  const fileInput = useRef<HTMLInputElement>(null);
  const [status, setStatus] = useState<AppStatus | null>(null);
  const [initializing, setInitializing] = useState(true);
  const [loginPassword, setLoginPassword] = useState('');
  const [loginError, setLoginError] = useState('');
  const [loginBusy, setLoginBusy] = useState(false);
  const [bufferApiKey, setBufferApiKey] = useState('');
  const [apiKeyInput, setApiKeyInput] = useState('');
  const [connectionError, setConnectionError] = useState('');
  const [connectingBuffer, setConnectingBuffer] = useState(false);

  const [organizations, setOrganizations] = useState<Organization[]>([]);
  const [organizationId, setOrganizationId] = useState('');
  const [channels, setChannels] = useState<BufferChannel[]>([]);
  const [selectedChannelIds, setSelectedChannelIds] = useState<string[]>([]);
  const [pinterestBoardIds, setPinterestBoardIds] = useState<Record<string, string>>({});
  const [youtubeCategoryId, setYoutubeCategoryId] = useState('');
  const [youtubeVideoType, setYoutubeVideoType] = useState<'short' | 'regularVideo'>('regularVideo');
  const [scheduleMode, setScheduleMode] = useState<'now' | 'queue' | 'custom'>('queue');
  const [customDueAt, setCustomDueAt] = useState('');
  const [loadingOrganizations, setLoadingOrganizations] = useState(false);
  const [loadingChannels, setLoadingChannels] = useState(false);

  const [file, setFile] = useState<File | null>(null);
  const [title, setTitle] = useState('');
  const [description, setDescription] = useState('');
  const [busyStage, setBusyStage] = useState<'blob' | 'buffer' | null>(null);
  const [uploadProgress, setUploadProgress] = useState(0);
  const [steps, setSteps] = useState<Steps>(IDLE_STEPS);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [results, setResults] = useState<ResultItem[]>([]);
  const [assetId, setAssetId] = useState('');

  const selectedChannels = useMemo(
    () => channels.filter((channel) => selectedChannelIds.includes(channel.id)),
    [channels, selectedChannelIds],
  );
  const eligibleChannels = useMemo(() => channels.filter((channel) => !channelIneligibilityReason(channel)), [channels]);
  const youtubeSelected = selectedChannels.some((channel) => normalizedService(channel) === 'youtube');
  const pinterestChannels = selectedChannels.filter((channel) => normalizedService(channel) === 'pinterest');
  const selectedLimits = useMemo(() => limitsForChannels(selectedChannels), [selectedChannels]);
  const titleMaxLength = selectedLimits.titleLimit;
  const textMaxLength = selectedLimits.textLimit;
  const descriptionMaxLength = Math.max(0, textMaxLength - title.trim().length - (title.trim() ? 1 : 0));
  const selectedText = `${title.trim()}\n${description.trim()}`;
  const selectedTextLength = title.trim().length + (title.trim() && description.trim() ? 1 : 0) + description.trim().length;
  const pinterestBoardsReady = pinterestChannels.every((channel) =>
    channel.boards.some((board) => board.serviceId === pinterestBoardIds[channel.id]),
  );
  const youtubeSettingsReady = !youtubeSelected || Boolean(youtubeCategoryId);
  const titleFitsChannel = title.trim().length <= titleMaxLength;
  const textFitsChannel = selectedTextLength <= textMaxLength;
  const channelTextProblems = selectedChannels
    .map((channel) =>
      validateChannelText(channel, channel.displayName || channel.name, title.trim(), selectedText),
    )
    .filter((problem): problem is string => Boolean(problem));
  const customDueDate = customDueAt ? new Date(customDueAt) : null;
  const customDueValid = Boolean(customDueDate && !Number.isNaN(customDueDate.getTime()) && customDueDate.getTime() > Date.now() + 60_000);
  const customDueMin = toLocalDateTimeInput(new Date(Date.now() + 2 * 60_000));
  const scheduleReady = scheduleMode !== 'custom' || customDueValid;
  const busy = busyStage !== null;

  useEffect(() => {
    void bootstrap();
    // Run once when the page opens.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  async function bootstrap() {
    setInitializing(true);
    setError('');
    setConnectionError('');
    setNotice('');
    try {
      const currentStatus = await readJson<AppStatus>(await fetch('/api/status', { cache: 'no-store' }));
      setStatus(currentStatus);

      if (currentStatus.passwordRequired && !currentStatus.authenticated) return;

      const savedApiKey = window.localStorage.getItem(BUFFER_API_KEY_STORAGE_KEY)?.trim() ?? '';
      setApiKeyInput(savedApiKey);
      if (savedApiKey) {
        await loadOrganizations(savedApiKey);
      } else {
        setBufferApiKey('');
        setOrganizations([]);
        setChannels([]);
        setSelectedChannelIds([]);
        setOrganizationId('');
      }
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : 'Не удалось открыть приложение.');
    } finally {
      setInitializing(false);
    }
  }

  async function loadOrganizations(apiKey: string): Promise<boolean> {
    if (!apiKey.trim()) return false;
    setLoadingOrganizations(true);
    setConnectionError('');
    try {
      const data = await readJson<{ organizations: Organization[] }>(
        await fetch('/api/organizations', {
          cache: 'no-store',
          headers: { 'x-buffer-api-key': apiKey },
        }),
      );
      const list = data.organizations ?? [];
      try {
        window.localStorage.setItem(BUFFER_API_KEY_STORAGE_KEY, apiKey);
      } catch {
        throw new Error('Не удалось сохранить ключ в localStorage. Проверьте настройки приватности браузера и повторите попытку.');
      }
      setBufferApiKey(apiKey);
      setApiKeyInput('');
      setOrganizations(list);
      setChannels([]);
      setSelectedChannelIds([]);
      setPinterestBoardIds({});

      if (list.length === 1) {
        setOrganizationId(list[0].id);
        await loadChannels(list[0].id, apiKey);
      } else {
        setOrganizationId('');
      }
      return true;
    } catch (caught) {
      setConnectionError(caught instanceof Error ? caught.message : 'Не удалось подключиться к Buffer.');
      return false;
    } finally {
      setLoadingOrganizations(false);
    }
  }

  async function loadChannels(id: string, apiKey: string) {
    if (!id || !apiKey) return;
    setLoadingChannels(true);
    setError('');
    setChannels([]);
    setSelectedChannelIds([]);
    setPinterestBoardIds({});
    try {
      const query = new URLSearchParams({ organizationId: id });
      const data = await readJson<{ channels: BufferChannel[] }>(
        await fetch(`/api/channels?${query.toString()}`, {
          cache: 'no-store',
          headers: { 'x-buffer-api-key': apiKey },
        }),
      );
      const list = data.channels ?? [];
      setChannels(list);
      setPinterestBoardIds(Object.fromEntries(
        list
          .filter((channel) => normalizedService(channel) === 'pinterest' && channel.boards.length === 1)
          .map((channel) => [channel.id, channel.boards[0].serviceId]),
      ));
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : 'Не удалось загрузить каналы Buffer.');
    } finally {
      setLoadingChannels(false);
    }
  }

  async function handleConnectBuffer(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const apiKey = apiKeyInput.trim();
    if (!apiKey) {
      setConnectionError('Вставьте ваш Buffer API key.');
      return;
    }

    setConnectingBuffer(true);
    setConnectionError('');
    try {
      await loadOrganizations(apiKey);
    } finally {
      setConnectingBuffer(false);
    }
  }

  function clearBufferApiKey() {
    let removalError = '';
    try {
      window.localStorage.removeItem(BUFFER_API_KEY_STORAGE_KEY);
    } catch {
      removalError = 'Не удалось удалить ключ из localStorage. Удалите его в настройках браузера.';
    }
    setBufferApiKey('');
    setApiKeyInput('');
    setConnectionError(removalError);
    setOrganizations([]);
    setOrganizationId('');
    setChannels([]);
    setSelectedChannelIds([]);
    setPinterestBoardIds({});
    setResults([]);
    setAssetId('');
    setError('');
    setNotice('');
  }

  async function handleLogin(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setLoginBusy(true);
    setLoginError('');
    try {
      await readJson<{ ok: boolean }>(
        await fetch('/api/login', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ password: loginPassword }),
        }),
      );
      setLoginPassword('');
      await bootstrap();
    } catch (caught) {
      setLoginError(caught instanceof Error ? caught.message : 'Не удалось войти.');
    } finally {
      setLoginBusy(false);
    }
  }

  async function handleLogout() {
    await fetch('/api/logout', { method: 'POST' }).catch(() => undefined);
    setStatus((current) => current ? { ...current, authenticated: false } : current);
  }

  function handleFileChange(event: ChangeEvent<HTMLInputElement>) {
    setError('');
    setNotice('');
    setResults([]);
    const selected = event.target.files?.[0] ?? null;
    if (!selected) {
      setFile(null);
      return;
    }
    if (!selected.name.toLowerCase().endsWith('.mp4')) {
      setFile(null);
      event.target.value = '';
      setError('Выберите файл с расширением .mp4.');
      return;
    }
    if (selected.size > MAX_VIDEO_BYTES) {
      setFile(null);
      event.target.value = '';
      setError('Максимальный размер файла в этой версии приложения — 500 МБ.');
      return;
    }
    setFile(selected);
  }

  function toggleChannel(channelId: string) {
    if (!selectedChannelIds.includes(channelId) && selectedChannelIds.length >= 20) {
      setError('За одну отправку можно выбрать не более 20 каналов.');
      return;
    }
    setError('');
    setSelectedChannelIds((current) =>
      current.includes(channelId) ? current.filter((id) => id !== channelId) : [...current, channelId],
    );
    setResults([]);
  }

  function selectAllEligible() {
    setSelectedChannelIds(eligibleChannels.slice(0, 20).map((channel) => channel.id));
    setError('');
    setResults([]);
  }

  function clearSelection() {
    setSelectedChannelIds([]);
    setResults([]);
  }

  async function handleSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setError('');
    setNotice('');
    setResults([]);
    setAssetId('');

    if (!bufferApiKey) {
      setError('Сначала подключите свой Buffer API key.');
      return;
    }
    if (!file) {
      setError('Сначала выберите MP4-файл.');
      return;
    }
    if (!organizationId) {
      setError('Выберите организацию Buffer.');
      return;
    }
    if (!title.trim() || !description.trim()) {
      setError('Заполните название и описание.');
      return;
    }
    if (selectedChannelIds.length === 0) {
      setError('Выберите хотя бы один канал.');
      return;
    }
    if (!titleFitsChannel) {
      setError(`Для YouTube и Pinterest название не должно превышать ${titleMaxLength} символов.`);
      return;
    }
    if (!textFitsChannel) {
      setError(`Для выбранных каналов текст публикации не должен превышать ${textMaxLength} символов.`);
      return;
    }
    if (!youtubeSettingsReady) {
      setError('Для публикации на YouTube выберите категорию видео.');
      return;
    }
    if (!pinterestBoardsReady) {
      setError('Выберите доску Pinterest для каждого выбранного канала Pinterest.');
      return;
    }

    if (channelTextProblems.length > 0) {
      setError(`Текст не подходит для выбранных каналов: ${channelTextProblems.join('; ')}.`);
      return;
    }
    if (scheduleMode === 'custom' && !customDueValid) {
      setError('Укажите дату и время публикации минимум на минуту вперёд.');
      return;
    }

    setBusyStage('blob');
    setUploadProgress(0);
    setSteps([
      { status: 'active', progress: 0, detail: 'Загружаем MP4 во временное приватное хранилище…' },
      IDLE_STEPS[1],
      IDLE_STEPS[2],
    ]);
    try {
      const pathname = `buffer-uploads/${globalThis.crypto.randomUUID()}.mp4`;
      setSteps((current) => [
        { ...current[0], status: 'active', progress: 0, detail: 'Получаем разрешение на загрузку в хранилище…' },
        current[1],
        current[2],
      ]);
      const uploadTicket = await readJson<{ presignedUrl: string; pathname: string }>(
        await fetch('/api/blob-upload', {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'x-buffer-api-key': bufferApiKey,
          },
          body: JSON.stringify({ pathname }),
        }),
      );
      if (!uploadTicket.presignedUrl) throw new Error('Сервер не вернул ссылку для загрузки видео.');

      let lastPercent = -1;
      let lastShownAt = 0;
      await uploadFileToPresignedUrl(uploadTicket.presignedUrl, file, {
        contentType: 'video/mp4',
        onProgress: (loaded, total) => {
          const value = total > 0 ? Math.max(0, Math.min(100, Math.floor((loaded / total) * 100))) : 0;
          const now = Date.now();
          // Re-render at most ~4 times a second, and always show the first and final value.
          if (value === lastPercent && now - lastShownAt < 250) return;
          lastPercent = value;
          lastShownAt = now;
          setUploadProgress(value);
          setSteps((current) => [
            { ...current[0], status: 'active', progress: value, detail: `Загрузка файла: ${value}%` },
            current[1],
            current[2],
          ]);
        },
      });
      const temporaryBlob = { pathname: uploadTicket.pathname || pathname };

      setBusyStage('buffer');
      setUploadProgress(100);
      setSteps([
        { status: 'done', progress: 100, detail: 'Видео отправлено в Buffer' },
        { status: 'active', progress: 0, detail: 'Buffer скачивает видео…' },
        IDLE_STEPS[2],
      ]);

      const response = await fetch('/api/publish', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-buffer-api-key': bufferApiKey,
          Accept: 'application/x-ndjson',
        },
        body: JSON.stringify({
          organizationId,
          channelIds: selectedChannelIds,
          title: title.trim(),
          description: description.trim(),
          pathname: temporaryBlob.pathname,
          fileName: file.name,
          pinterestBoardIds,
          youtubeCategoryId,
          youtubeVideoType,
          scheduleMode,
          dueAt: scheduleMode === 'custom' && customDueDate ? customDueDate.toISOString() : undefined,
        }),
      });

      if (!response.ok || !response.body) {
        const data = (await response.json().catch(() => ({}))) as { error?: string };
        throw new Error(data.error || `Ошибка HTTP ${response.status}.`);
      }

      const reader = response.body.getReader();
      const decoder = new TextDecoder();
      let leftover = '';
      let finalResult: Extract<PublishEvent, { type: 'result' }> | null = null;
      let streamError: string | null = null;

      const handleLine = (line: string) => {
        if (!line.trim()) return;
        let event: PublishEvent;
        try {
          event = JSON.parse(line) as PublishEvent;
        } catch {
          return;
        }
        if (event.type === 'progress') {
          if (event.stage === 'buffer') {
            const value = Math.max(0, Math.min(100, Math.round(event.progress)));
            setSteps((current) => [
              current[0],
              {
                status: value >= 100 ? 'done' : 'active',
                progress: value,
                detail: event.message || (value >= 100 ? 'Буфер принял видео' : 'Buffer скачивает видео…'),
              },
              value >= 100
                ? { status: 'active', progress: 0, detail: 'Создаём посты в очереди Buffer…' }
                : current[2],
            ]);
          } else {
            const value = Math.max(0, Math.min(100, Math.round(event.progress)));
            setSteps((current) => [
              current[0],
              { ...current[1], status: 'done', progress: 100 },
              {
                status: value >= 100 ? 'done' : 'active',
                progress: value,
                detail: event.message || 'Создаём посты в очереди Buffer…',
              },
            ]);
          }
        } else if (event.type === 'error') {
          streamError = event.error;
          setSteps((current) => {
            const next: Steps = [...current] as Steps;
            if (event.stage === 'buffer') {
              next[1] = { ...next[1], status: 'error', detail: event.error };
            } else {
              next[2] = { ...next[2], status: 'error', detail: event.error };
            }
            return next;
          });
        } else if (event.type === 'result') {
          finalResult = event;
        }
      };

      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        leftover += decoder.decode(value, { stream: true });
        const lines = leftover.split('\n');
        leftover = lines.pop() ?? '';
        for (const line of lines) handleLine(line);
      }
      leftover += decoder.decode();
      if (leftover.trim()) handleLine(leftover);

      if (streamError) throw new Error(streamError);
      if (!finalResult) throw new Error('Сервер не вернул результат публикации.');

      const data = finalResult as Extract<PublishEvent, { type: 'result' }>;
      setAssetId(data.assetId);
      setResults(data.results ?? []);
      const count = data.successCount ?? 0;
      const total = data.results?.length ?? 0;
      setSteps((current) => [
        current[0],
        { ...current[1], status: 'done', progress: 100 },
        {
          status: count > 0 ? 'done' : 'error',
          progress: 100,
          detail: count > 0
            ? `Постов добавлено в очередь: ${count} из ${total}`
            : 'Посты не добавлены — см. ошибки по каналам',
        },
      ]);
      if (count === total && total > 0) {
        const doneText = scheduleMode === 'now'
          ? 'Готово: пост отправлен на публикацию сейчас.'
          : scheduleMode === 'custom'
            ? `Готово: пост запланирован на ${formatDueAt(customDueDate?.toISOString()) ?? 'выбранное время'}.`
            : `Готово: пост добавлен в очередь ${count === 1 ? 'выбранного канала' : `для ${count} каналов`}.`;
        setNotice(doneText);
      } else if (count > 0) {
        setNotice(`Частичный успех: добавлено ${count} из ${total}. Ошибки показаны по каждому каналу.`);
      } else {
        setError('Видео загружено в Buffer, но посты не добавлены. См. ошибки по каналам ниже.');
      }
    } catch (caught) {
      const message = caught instanceof Error ? caught.message : 'Не удалось загрузить или поставить пост в очередь.';
      setError(message);
      setSteps((current) => {
        const next: Steps = [...current] as Steps;
        const activeIndex = next.findIndex((step) => step.status === 'active');
        const failedIndex = next.findIndex((step) => step.status === 'error');
        const index = activeIndex !== -1 ? activeIndex : failedIndex !== -1 ? failedIndex : 1;
        next[index] = { ...next[index], status: 'error', detail: message };
        return next;
      });
    } finally {
      setBusyStage(null);
      setUploadProgress(0);
    }
  }

  if (initializing) {
    return (
      <main className="page-shell">
        <div className="loading-card"><span className="spinner" /> Подключаем Buffer…</div>
      </main>
    );
  }

  if (status?.passwordRequired && !status.authenticated) {
    return (
      <main className="page-shell login-shell">
        <div className="login-card">
          <div className="brand-mark" aria-hidden="true">B</div>
          <p className="eyebrow">BUFFER VIDEO QUEUE</p>
          <h1>Вход в приложение</h1>
          <p className="muted">Введите пароль доступа, заданный в настройках Vercel.</p>
          <form className="login-form" onSubmit={handleLogin}>
            <label htmlFor="login-password">Пароль</label>
            <input
              id="login-password"
              type="password"
              value={loginPassword}
              onChange={(event) => setLoginPassword(event.target.value)}
              autoComplete="current-password"
              required
            />
            {loginError && <div className="alert alert-error" role="alert">{loginError}</div>}
            <button className="primary-button" type="submit" disabled={loginBusy}>
              {loginBusy ? 'Проверяем…' : 'Войти'}
            </button>
          </form>
        </div>
      </main>
    );
  }

  const configurationMissing = status && !status.blobConfigured;
  const canSubmit = Boolean(
    !busy && bufferApiKey && status?.blobConfigured && file && organizationId &&
    title.trim() && description.trim() && selectedChannelIds.length > 0 && titleFitsChannel &&
    textFitsChannel && youtubeSettingsReady && pinterestBoardsReady && channelTextProblems.length === 0 &&
    scheduleReady,
  );

  return (
    <main className="page-shell">
      <header className="topbar">
        <div className="brand-lockup">
          <div className="brand-mark" aria-hidden="true">B</div>
          <div>
            <p className="eyebrow">BUFFER VIDEO QUEUE</p>
            <span className="brand-subtitle">Загрузка видео в очередь Buffer</span>
          </div>
        </div>
        {status?.passwordRequired && status.authenticated && (
          <button className="quiet-button" type="button" onClick={handleLogout}>Выйти</button>
        )}
      </header>

      <section className="hero">
        <div>
          <p className="eyebrow">ПУБЛИКАЦИЯ ВИДЕО</p>
          <h1>Одно видео.<br /><span>Нужные каналы.</span></h1>
          <p className="hero-copy">Выберите MP4, задайте текст и добавьте посты в очередь Buffer для одного или нескольких каналов.</p>
        </div>
        <div className="hero-note">
          <span className="hero-note-icon" aria-hidden="true">↗</span>
          <div><strong>Вы сами выбираете время</strong><br /><span>Опубликовать сразу, поставить в очередь или назначить дату и время.</span></div>
        </div>
      </section>

      {configurationMissing && (
        <section className="setup-alert" role="status">
          <div className="setup-alert-icon" aria-hidden="true">!</div>
          <div>
            <strong>Нужно завершить настройку Vercel</strong>
            <ul>
              {!status?.blobConfigured && <li>Создайте и подключите к проекту приватное Vercel Blob-хранилище с <code>BLOB_READ_WRITE_TOKEN</code>.</li>}
            </ul>
          </div>
        </section>
      )}

      <section className="buffer-connection-card">
        <div className="buffer-connection-heading">
          <div>
            <p className="eyebrow">ЛИЧНЫЙ ДОСТУП</p>
            <h2>Подключение Buffer</h2>
          </div>
          {bufferApiKey && <span className="connection-badge">подключено</span>}
        </div>
        {bufferApiKey ? (
          <div className="buffer-connected-row">
            <div className="buffer-connection-copy">
              <strong>Ваш Buffer подключён</strong>
              <small>Ключ сохранён в этом браузере, а не в настройках Vercel.</small>
            </div>
            <button className="quiet-button" type="button" onClick={clearBufferApiKey} disabled={busy || loadingOrganizations || loadingChannels}>
              Сменить ключ
            </button>
          </div>
        ) : (
          <form className="buffer-key-form" onSubmit={handleConnectBuffer}>
            <label className="field-label" htmlFor="buffer-api-key">Ваш Buffer API key</label>
            <div className="buffer-key-row">
              <input
                id="buffer-api-key"
                className="text-input"
                type="password"
                value={apiKeyInput}
                onChange={(event) => setApiKeyInput(event.target.value)}
                autoComplete="off"
                maxLength={500}
                placeholder="Вставьте ключ из настроек Buffer"
                required
                disabled={connectingBuffer || loadingOrganizations}
              />
              <button className="primary-button" type="submit" disabled={connectingBuffer || loadingOrganizations || !apiKeyInput.trim()}>
                {connectingBuffer || loadingOrganizations ? 'Проверяем…' : 'Подключить'}
              </button>
            </div>
            <p className="field-hint">Ключ проверяется и сохраняется в localStorage этого браузерного профиля; хранилище не шифруется. На опубликованном сайте ключ передаётся серверу по HTTPS для запросов к Buffer, но приложение не сохраняет его на сервере. Не используйте на общем устройстве.</p>
            {apiKeyInput && (
              <button className="text-button clear-key-button" type="button" onClick={clearBufferApiKey} disabled={connectingBuffer || loadingOrganizations}>
                Удалить ключ из этого браузера
              </button>
            )}
          </form>
        )}
        {connectionError && <p className="connection-error" role="alert">{connectionError}</p>}
      </section>

      <form className="composer" onSubmit={handleSubmit}>
        <div className="composer-heading">
          <div>
            <span className="step-number">01</span>
            <div><h2>Подготовьте пост</h2><p>Укажите MP4 и текст для публикации.</p></div>
          </div>
          <span className="format-pill">MP4 · до 500 МБ</span>
        </div>

        <div className="field-group">
          <label className="field-label" htmlFor="video-file">Видеофайл</label>
          <div className={`file-picker ${file ? 'file-picker-selected' : ''}`}>
            <input
              ref={fileInput}
              id="video-file"
              type="file"
              accept=".mp4,video/mp4"
              onChange={handleFileChange}
              disabled={busy}
            />
            {file ? (
              <div className="file-selected-row">
                <div className="file-icon" aria-hidden="true">▶</div>
                <div className="file-details"><strong>{file.name}</strong><span>{formatBytes(file.size)} · MP4</span></div>
                <button className="quiet-button" type="button" disabled={busy} onClick={() => { setFile(null); if (fileInput.current) fileInput.current.value = ''; }}>Заменить</button>
              </div>
            ) : (
              <label className="file-empty" htmlFor="video-file">
                <span className="file-icon" aria-hidden="true">↑</span>
                <span><strong>Выберите MP4-файл</strong><small>Нажмите, чтобы выбрать видео на устройстве</small></span>
                <span className="browse-label">Обзор</span>
              </label>
            )}
          </div>
          <p className="field-hint">Временная копия передаётся через приватное Vercel Blob-хранилище и удаляется после загрузки в Buffer.</p>
        </div>

        <div className="two-columns">
          <div className="field-group">
            <label className="field-label" htmlFor="post-title">Название</label>
            <input
              id="post-title"
              className="text-input"
              type="text"
              maxLength={titleMaxLength}
              value={title}
              onChange={(event) => setTitle(event.target.value)}
              placeholder="Например: Новая коллекция уже здесь"
              required
              disabled={busy}
            />
            {titleMaxLength === 100 && <span className="field-hint">Для выбранного YouTube/Pinterest заголовок ограничен 100 символами.</span>}
          </div>
          <div className="field-group">
            <label className="field-label" htmlFor="post-description">Описание</label>
            <textarea
              id="post-description"
              className="text-input text-area"
              maxLength={descriptionMaxLength}
              value={description}
              onChange={(event) => setDescription(event.target.value)}
              placeholder="Напишите текст публикации…"
              required
              disabled={busy}
            />
            <span className={`character-count ${description.length > descriptionMaxLength ? 'character-count-over' : ''}`}>
              {selectedTextLength} / {textMaxLength} символов всего
            </span>
          </div>
        </div>
        {selectedLimits.restrictions.length > 0 && (
          <div className="limit-box">
            <strong>Лимиты выбранных каналов</strong>
            <ul>
              {selectedLimits.restrictions.map((line) => <li key={line}>{line}</li>)}
            </ul>
            {selectedLimits.forbidsAngleBrackets && <p>YouTube не принимает символы &lt; и &gt; в названии и описании.</p>}
          </div>
        )}
        {channelTextProblems.length > 0 && (
          <div className="alert alert-error" role="alert">
            <span className="alert-mark" aria-hidden="true">!</span>
            <span>{channelTextProblems.join('; ')}</span>
          </div>
        )}

        <div className="divider" />

        <div className="composer-heading channels-heading">
          <div>
            <span className="step-number">02</span>
            <div><h2>Выберите каналы</h2><p>Список загружается из вашего аккаунта Buffer.</p></div>
          </div>
          <button
            className="quiet-button"
            type="button"
            onClick={() => void loadOrganizations(bufferApiKey)}
            disabled={busy || loadingOrganizations || !bufferApiKey}
          >
            {loadingOrganizations ? 'Обновляем…' : 'Обновить'}
          </button>
        </div>

        <div className="field-group org-field">
          <label className="field-label" htmlFor="organization">Организация Buffer</label>
          <select
            id="organization"
            className="text-input select-input"
            value={organizationId}
            onChange={(event) => {
              const nextId = event.target.value;
              setOrganizationId(nextId);
              setChannels([]);
              setSelectedChannelIds([]);
              setPinterestBoardIds({});
              setResults([]);
              if (nextId) void loadChannels(nextId, bufferApiKey);
            }}
            disabled={busy || loadingOrganizations || organizations.length === 0}
          >
            <option value="">{organizations.length ? 'Выберите организацию…' : 'Организации не найдены'}</option>
            {organizations.map((organization) => (
              <option key={organization.id} value={organization.id}>{organization.name}</option>
            ))}
          </select>
        </div>

        <div className="channel-toolbar">
          <span>{loadingChannels ? 'Загружаем каналы…' : `${selectedChannelIds.length} выбрано`}</span>
          <div>
            <button className="text-button" type="button" onClick={selectAllEligible} disabled={busy || eligibleChannels.length === 0}>Выбрать все</button>
            <span className="toolbar-separator">·</span>
            <button className="text-button" type="button" onClick={clearSelection} disabled={busy || selectedChannelIds.length === 0}>Снять выбор</button>
          </div>
        </div>

        <div className="channel-list">
          {!organizationId && !loadingOrganizations && (
            <div className="empty-state">Сначала выберите организацию Buffer.</div>
          )}
          {organizationId && !loadingChannels && channels.length === 0 && (
            <div className="empty-state">В этой организации пока нет подключённых каналов.</div>
          )}
          {channels.map((channel) => {
            const reason = channelIneligibilityReason(channel);
            const checked = selectedChannelIds.includes(channel.id);
            const isPinterest = normalizedService(channel) === 'pinterest';
            return (
              <div key={channel.id} className="channel-list-item">
                <label className={`channel-row ${reason ? 'channel-disabled' : ''} ${checked ? 'channel-checked' : ''}`}>
                  <input
                    type="checkbox"
                    checked={checked}
                    disabled={busy || Boolean(reason)}
                    onChange={() => toggleChannel(channel.id)}
                  />
                  <span className="channel-checkbox" aria-hidden="true">{checked ? '✓' : ''}</span>
                  <span className="channel-avatar" aria-hidden="true">{(channel.service || channel.name).slice(0, 1).toUpperCase()}</span>
                  <span className="channel-info"><strong>{channel.displayName || channel.name}</strong><small>{channel.service} · {channel.type}</small></span>
                  {reason && <span className="channel-warning">{reason}</span>}
                </label>
                {checked && isPinterest && (
                  <div className="channel-extra">
                    <label htmlFor={`pinterest-board-${channel.id}`}>Доска для видео</label>
                    <select
                      id={`pinterest-board-${channel.id}`}
                      className="text-input select-input"
                      value={pinterestBoardIds[channel.id] ?? ''}
                      onChange={(event) => setPinterestBoardIds((current) => ({ ...current, [channel.id]: event.target.value }))}
                      disabled={busy}
                    >
                      <option value="">Выберите доску…</option>
                      {channel.boards.map((board) => (
                        <option key={board.serviceId} value={board.serviceId}>{board.name}</option>
                      ))}
                    </select>
                  </div>
                )}
              </div>
            );
          })}
        </div>
        {youtubeSelected && (
          <div className="youtube-settings">
            <p className="field-label">Параметры YouTube</p>
            <div className="youtube-settings-grid">
              <div>
                <label className="field-label" htmlFor="youtube-category">Категория видео</label>
                <select
                  id="youtube-category"
                  className="text-input select-input"
                  value={youtubeCategoryId}
                  onChange={(event) => setYoutubeCategoryId(event.target.value)}
                  disabled={busy}
                  required
                >
                  <option value="">Выберите категорию…</option>
                  {YOUTUBE_CATEGORIES.map(([id, label]) => (
                    <option key={id} value={id}>{label}</option>
                  ))}
                </select>
              </div>
              <div>
                <label className="field-label" htmlFor="youtube-video-type">Формат видео</label>
                <select
                  id="youtube-video-type"
                  className="text-input select-input"
                  value={youtubeVideoType}
                  onChange={(event) => setYoutubeVideoType(event.target.value as 'short' | 'regularVideo')}
                  disabled={busy}
                >
                  <option value="regularVideo">Обычное видео</option>
                  <option value="short">YouTube Shorts</option>
                </select>
              </div>
            </div>
            <p className="field-hint">Заголовок YouTube берётся из поля «Название». Buffer также получит выбранные категорию и формат.</p>
          </div>
        )}
        <p className="field-hint channel-hint">Видео Instagram Business/Creator добавляется как Reel, а Facebook Page — как видеопост. Instagram personal profile и Facebook Group требуют напоминания; Google Business не поддерживает видео. Для Pinterest выберите доску, для YouTube — категорию и формат.</p>

        <div className="divider" />

        <div className="composer-heading">
          <div>
            <span className="step-number">03</span>
            <div><h2>Когда опубликовать</h2><p>Сразу, в ближайший слот очереди или в заданное время.</p></div>
          </div>
        </div>

        <div className="schedule-options" role="radiogroup" aria-label="Время публикации">
          <label className={`schedule-option ${scheduleMode === 'now' ? 'schedule-option-active' : ''}`}>
            <input
              type="radio"
              name="schedule-mode"
              value="now"
              checked={scheduleMode === 'now'}
              onChange={() => setScheduleMode('now')}
              disabled={busy}
            />
            <span className="schedule-option-copy">
              <strong>Сейчас</strong>
              <small>Buffer отправит пост сразу, не дожидаясь слота очереди</small>
            </span>
          </label>
          <label className={`schedule-option ${scheduleMode === 'queue' ? 'schedule-option-active' : ''}`}>
            <input
              type="radio"
              name="schedule-mode"
              value="queue"
              checked={scheduleMode === 'queue'}
              onChange={() => setScheduleMode('queue')}
              disabled={busy}
            />
            <span className="schedule-option-copy">
              <strong>В очередь</strong>
              <small>Ближайший свободный слот по расписанию канала</small>
            </span>
          </label>
          <label className={`schedule-option ${scheduleMode === 'custom' ? 'schedule-option-active' : ''}`}>
            <input
              type="radio"
              name="schedule-mode"
              value="custom"
              checked={scheduleMode === 'custom'}
              onChange={() => setScheduleMode('custom')}
              disabled={busy}
            />
            <span className="schedule-option-copy">
              <strong>В своё время</strong>
              <small>Конкретные дата и время публикации</small>
            </span>
          </label>
        </div>

        {scheduleMode === 'custom' && (
          <div className="schedule-datetime">
            <label className="field-label" htmlFor="custom-due-at">Дата и время публикации (ваше местное время)</label>
            <input
              id="custom-due-at"
              className="text-input"
              type="datetime-local"
              value={customDueAt}
              min={customDueMin}
              onChange={(event) => setCustomDueAt(event.target.value)}
              disabled={busy}
              required
            />
            {customDueAt && !customDueValid && (
              <p className="field-hint schedule-error">Время должно быть минимум на минуту в будущем.</p>
            )}
            {customDueValid && customDueDate && (
              <p className="field-hint">Пост выйдет {formatDueAt(customDueDate.toISOString())} по времени устройства.</p>
            )}
          </div>
        )}

        {(error || notice) && (
          <div className={`alert ${error ? 'alert-error' : 'alert-success'}`} role={error ? 'alert' : 'status'}>
            <span className="alert-mark" aria-hidden="true">{error ? '!' : '✓'}</span>
            <span>{error || notice}</span>
          </div>
        )}

        {steps.some((step) => step.status !== 'idle') && (
          <div className="pipeline" role="status" aria-live="polite">
            <div className="pipeline-head">
              <strong>{busy ? 'Ход публикации' : 'Публикация завершена'}</strong>
              <span className="pipeline-total">
                {Math.round(steps.reduce((sum, step) => sum + step.progress, 0) / steps.length)}%
              </span>
            </div>
            <ol className="pipeline-list">
              {steps.map((step, index) => (
                <li key={STEP_TITLES[index]} className={`pipeline-step pipeline-${step.status}`}>
                  <div className="pipeline-step-top">
                    <span className="pipeline-marker" aria-hidden="true">
                      {step.status === 'done' ? '✓' : step.status === 'error' ? '!' : index + 1}
                    </span>
                    <div className="pipeline-step-copy">
                      <strong>{STEP_TITLES[index]}</strong>
                      <small>{step.detail}</small>
                    </div>
                    <span className="pipeline-percent">{step.progress}%</span>
                  </div>
                  <div className="pipeline-track">
                    <div className="pipeline-fill" style={{ width: `${step.progress}%` }} />
                  </div>
                </li>
              ))}
            </ol>
            {busy && (
              <p className="pipeline-note">Не закрывайте страницу: для больших файлов Buffer обрабатывает видео до нескольких минут.</p>
            )}
          </div>
        )}

        <div className="submit-row">
          <div className="queue-footnote"><span className="queue-dot" /> Будет создан отдельный пост на каждый выбранный канал</div>
          <button className="primary-button submit-button" type="submit" disabled={!canSubmit}>
            {busy
              ? 'Обрабатываем…'
              : scheduleMode === 'now'
                ? 'Опубликовать сейчас'
                : scheduleMode === 'custom'
                  ? 'Запланировать'
                  : 'В очередь'}
            {!busy && <span aria-hidden="true">→</span>}
          </button>
        </div>
      </form>

      {results.length > 0 && (
        <section className="results-card" aria-live="polite">
          <div className="results-heading">
            <div><p className="eyebrow">РЕЗУЛЬТАТ</p><h2>Статус по каналам</h2></div>
            <span className="asset-chip">asset {assetId ? assetId.slice(0, 8) : '—'}</span>
          </div>
          <ul className="results-list">
            {results.map((result) => (
              <li key={result.channelId} className="result-row">
                <span className={`result-status ${result.ok ? 'result-ok' : 'result-fail'}`} aria-hidden="true">{result.ok ? '✓' : '!'}</span>
                <span className="result-copy"><strong>{result.channelName}</strong>{result.ok ? (
                  <small>{scheduleMode === 'now'
                    ? 'Отправлено на публикацию сейчас'
                    : scheduleMode === 'custom'
                      ? (formatDueAt(result.dueAt) ? `Запланировано на ${formatDueAt(result.dueAt)}` : 'Запланировано в Buffer')
                      : (formatDueAt(result.dueAt) ? `Добавлено в очередь · ${formatDueAt(result.dueAt)}` : 'Добавлено в очередь Buffer')}</small>
                ) : <small className="result-error-text">{result.message || 'Ошибка Buffer API.'}</small>}</span>
                {result.ok && result.postId && <code className="post-id">{result.postId.slice(0, 8)}</code>}
              </li>
            ))}
          </ul>
          <p className="field-hint results-footnote">Если запрос оборвался или показал ошибку тайм-аута, сначала проверьте очередь Buffer: часть постов могла уже успеть создаться.</p>
        </section>
      )}

      <footer className="page-footer">
        <span>Buffer Video Queue</span>
        <span>Buffer API key хранится в этом браузере; Blob-токен остаётся только в настройках Vercel.</span>
      </footer>
    </main>
  );
}
