// frontend/src/stores/sessionStore.ts
import { create } from 'zustand';
import type { ChatMessage, ResponseMetrics, SessionMode, StreamEvent } from '@/types';
import { apiGateway, ApiError } from '@/lib/apiGateway';
import { buildSendErrorInfo, buildPersistedSendErrorInfo, type SendErrorInfo } from '@/lib/sendError';
import { useProviderStore } from './providerStore';
import { useUIStore } from './uiStore';
import { useGenerationParamsStore } from './generationParamsStore';
import { usePromptStore } from './promptStore';
import type { GenerationParamKey } from '@/lib/generationParams';

// ── Loose JSON parser: field may be stringified JSON or already parsed ──
function parseLoose<T>(value: unknown, fallback: T): T {
  if (value === undefined || value === null) return fallback;
  if (typeof value === 'string') {
    try {
      return JSON.parse(value) as T;
    } catch {
      return fallback;
    }
  }
  if (typeof value === 'object') return value as T;
  return fallback;
}

// ── Map Q&A pairs from GET /sessions/:id/messages → ChatMessage[] ──
// Финальное ТЗ: image_data демонтирован — превью строится из attachments_meta
// (первый kind='image' с thumbnailUrl), которую возвращает реестр attachments.
type QAPairImageMeta = { kind?: string; thumbnailUrl?: string; fullUrl?: string; name?: string };

/** Sum assistant metrics from loaded messages (for F5 / switchToViewing restore). */
function sumMetricsFromMessages(messages: ChatMessage[]): { input: number; output: number } {
  let input = 0;
  let output = 0;
  for (const m of messages) {
    if (m.role === 'assistant' && m.metrics) {
      input += m.metrics.inputTokens || 0;
      output += m.metrics.outputTokens || 0;
    }
  }
  return { input, output };
}

function mapQAPairsToMessages(
  pairs: Array<{
    questionId: string;
    questionText: string;
    answerText?: string;
    model?: string;
    attachments_meta?: unknown;
    attachmentsMeta?: unknown;
    metrics?: unknown;
    reasoning?: string | null;
  }>,
): ChatMessage[] {
  const messages: ChatMessage[] = [];
  for (const m of pairs) {
    const attachmentsMeta = parseLoose(
      m.attachments_meta ?? m.attachmentsMeta,
      [],
    ) as unknown as ChatMessage['attachmentsMeta'];
    const metrics = parseLoose(m.metrics, undefined);

    const metaList = Array.isArray(attachmentsMeta) ? (attachmentsMeta as QAPairImageMeta[]) : [];
    const imageMeta = metaList.find((a) => a?.kind === 'image' && a?.thumbnailUrl);
    const imageData = imageMeta
      ? {
          thumbnailUrl: imageMeta.thumbnailUrl!,
          fullUrl: imageMeta.fullUrl!,
          filename: imageMeta.name!,
        }
      : undefined;

    // user message from every pair
    messages.push({
      role: 'user',
      content: m.questionText,
      questionId: m.questionId,
      model: m.model || 'unknown',
      attachmentsMeta: (attachmentsMeta ?? []) as ChatMessage['attachmentsMeta'],
      imageData,
    });

    // assistant message only if answerText is non-empty
    if (m.answerText && m.answerText.trim().length > 0) {
      messages.push({
        role: 'assistant',
        content: m.answerText,
        questionId: m.questionId,
        model: m.model || 'unknown',
        metrics: metrics as ResponseMetrics | undefined,
        attachmentsMeta: (attachmentsMeta ?? []) as ChatMessage['attachmentsMeta'],
        imageData,
        reasoning: m.reasoning ?? null,
      });
    }
  }
  return messages;
}

interface StreamingState {
  active: boolean;
  content: string;
  reasoning: string;
  questionId: string | null;
  metrics?: ResponseMetrics;
  finishReason?: string;
  excludedIndices?: number[];
  contextInfo?: SessionStore['contextInfo'];
}

interface SessionStore {
  activeSessionId: string | null;
  viewingSessionId: string | null;
  currentSessionTitle: string;
  messages: ChatMessage[];
  totalInputTokens: number;
  totalOutputTokens: number;
  questionCounter: number;
  contextMode: 'standard' | 'manual';
  selectedQuestionIds: string[];
  retainPercent: number;
  contextInfo?: { contextSize: number; totalChars: number; includedQAPairs: number; totalQAPairs: number };
  // Transient composer text for SelectedPromptsModal preview (not persisted)
  inputValue: string;
  setInputValue: (v: string) => void;
  // ТЗ Project mode A (§4): режим АКТИВНОЙ сессии; не дублируется в projectStore.
  // legacy 'chat' с бэка нормализуется в 'research'.
  mode: SessionMode;

  // ТЗ Streaming_Reasoning: streaming state
  streaming: StreamingState;
  startStreaming: (questionId: string) => void;
  appendStreamToken: (delta: string) => void;
  appendStreamReasoning: (delta: string) => void;
  finalizeStream: () => void;
  cancelStream: () => void;

  init: () => Promise<void>;
  switchToViewing: (sessionId: string) => Promise<void>;
  returnToCurrent: () => Promise<void>;
  addMessage: (msg: ChatMessage) => void;
  addBotMessage: (
    content: string,
    model: string,
    metrics?: ResponseMetrics,
    excludedIndices?: number[],
    contextInfo?: SessionStore['contextInfo'],
    reasoning?: string | null,
  ) => void;
  // ТЗ Project mode A (§4): переключение Research/Project через PATCH /api/sessions/:id
  setMode: (mode: SessionMode) => Promise<void>;
  deleteMessage: (questionId: string) => Promise<void>;
  clearChat: () => Promise<void>;
  exportConversation: () => void;
  loadViewingSession: () => Promise<void>;
  saveConversation: (title: string, category: string) => Promise<void>;
  sendMessage: (
    message: string,
    files?: { file?: File; codeFiles?: File[] },
  ) => Promise<void>;
  // ТЗ Streaming_Reasoning: streaming send
  sendMessageStream: (
    message: string,
    files?: { file?: File; codeFiles?: File[] },
  ) => Promise<void>;

  // ТЗ context-overflow-ux (№2): структурированная ошибка ПОСЛЕДНЕЙ провальной
  // отправки — баннер в ChatArea с кнопкой «Повторить»; вопрос возвращается в
  // поле ввода (failedText), вложения — в композер (failedFiles). Пара
  // «вопрос-ошибка» в чате больше не создаётся, F5 больше не нужен.
  sendError: SendErrorInfo | null;
  // ТЗ send-error-persist (№3): персистентная плашка последней провальной
  // отправки сессии (sessions.last_send_error) — переживает F5, в отличие от
  // транзитного sendError. null = инцидента нет / погашен.
  persistedSendError: SendErrorInfo | null;
  setSendErrorFromException: (
    e: unknown,
    failedText: string,
    failedFiles: { file?: File; codeFiles?: File[] } | undefined,
    providerName: string,
    sessionId: string | null,
  ) => void;
  dismissSendError: () => void;
  rollbackMessage: (questionId: string) => void;

  // ТЗ send-error-persist (№3): сборка плашки из снапшота сессии — вызывается
  // из всех точек открытия сессии (init / switchToViewing / returnToCurrent /
  // loadViewingSession); явный dismiss — крестик плашки (+ DELETE на бэке).
  setPersistedSendErrorFromSession: (
    session: { last_send_error?: string | null } | undefined,
    sessionId: string | null,
  ) => void;
  dismissPersistedSendError: () => Promise<void>;

  // context state
  saveContextState: () => void;
  loadContextState: () => void;
  resetContextState: () => void;
  toggleContextMode: () => void;
  toggleQuestionSelection: (id: string) => void;
  selectAllQuestions: () => void;
  deselectAllQuestions: () => void;
  setRetainPercent: (v: number) => void;
  purgeSessionKeys: (sessionId: string) => void;
  startFreshAfterDelete: () => Promise<void>;
  deleteSession: (sessionId: string) => Promise<'deleted' | 'fresh' | 'error'>;
}

// ── localStorage helpers with try/catch ──
function persistContextKey(sessionId: string, key: string, value: unknown) {
  try {
    localStorage.setItem(`contextMode_${sessionId}`, JSON.stringify(value));
  } catch {
    /* ignore */
  }
}

function persistSelectedKey(sessionId: string, value: unknown) {
  try {
    localStorage.setItem(`selectedIds_${sessionId}`, JSON.stringify(value));
  } catch {
    /* ignore */
  }
}

function loadContextMode(sessionId: string): 'standard' | 'manual' | null {
  try {
    const raw = localStorage.getItem(`contextMode_${sessionId}`);
    if (raw === null) return null;
    const parsed = JSON.parse(raw);
    return parsed === 'manual' ? 'manual' : 'standard';
  } catch {
    return null;
  }
}

function loadSelectedIds(sessionId: string): string[] | null {
  try {
    const raw = localStorage.getItem(`selectedIds_${sessionId}`);
    if (raw === null) return null;
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

const normalizeMode = (raw?: string | null): SessionMode => (raw === 'project' ? 'project' : 'research');

export const initialSessionState: Omit<SessionStore, 'init' | 'switchToViewing' | 'returnToCurrent' | 'addMessage' | 'addBotMessage' | 'updateSysprompt' | 'setSysprompt' | 'setMode' | 'deleteMessage' | 'clearChat' | 'exportConversation' | 'loadViewingSession' | 'saveConversation' | 'sendMessage' | 'sendMessageStream' | 'setSendErrorFromException' | 'dismissSendError' | 'rollbackMessage' | 'setPersistedSendErrorFromSession' | 'dismissPersistedSendError' | 'saveContextState' | 'loadContextState' | 'resetContextState' | 'toggleContextMode' | 'toggleQuestionSelection' | 'selectAllQuestions' | 'deselectAllQuestions' | 'setInputValue' | 'setRetainPercent' | 'purgeSessionKeys' | 'startFreshAfterDelete' | 'deleteSession' | 'startStreaming' | 'appendStreamToken' | 'appendStreamReasoning' | 'finalizeStream' | 'cancelStream'> = {
  activeSessionId: null,
  viewingSessionId: null,
  currentSessionTitle: '',
  messages: [],
  totalInputTokens: 0,
  totalOutputTokens: 0,
  questionCounter: 0,
  contextMode: 'standard',
  selectedQuestionIds: [],
  retainPercent: 80,
  contextInfo: undefined,
  inputValue: '',
  sendError: null,
  persistedSendError: null,
  mode: 'research',
  streaming: {
    active: false,
    content: '',
    reasoning: '',
    questionId: null,
  },
};

export const useSessionStore = create<SessionStore>((set, get) => ({
  ...initialSessionState,

  init: async () => {
    const savedActive = localStorage.getItem('activeSessionId');
    const savedViewing = localStorage.getItem('viewingSessionId');
    const savedRetain = localStorage.getItem('retainPercent');

    if (savedRetain) {
      try {
        const parsed = parseInt(savedRetain, 10);
        if (!isNaN(parsed)) {
          set({ retainPercent: parsed });
        }
      } catch {
        /* ignore */
      }
    }

    // Handle URL parameter ?session=<id>
    const params = new URLSearchParams(window.location.search);
    const urlSession = params.get('session');
    if (urlSession) {
      // Ensure active is set before switchToViewing
      if (savedActive) {
        set({ activeSessionId: savedActive });
      } else {
        try {
          const data = await apiGateway.sessions.create();
          if (data) {
            set({ activeSessionId: data.id });
            localStorage.setItem('activeSessionId', data.id);
          }
        } catch {
          /* ignore */
        }
      }
      await get().switchToViewing(urlSession);
      window.history.replaceState({}, '', window.location.pathname);
      return;
    }

    if (savedActive) {
      try {
        const session = await apiGateway.sessions.get(savedActive);
        if (session) {
          const viewing = savedViewing || savedActive;
          set({
            activeSessionId: savedActive,
            viewingSessionId: viewing,
            currentSessionTitle: session.title || '',
            mode: normalizeMode(session.mode),
            // плашка не «переезжает» с прошлой сессии — будет собрана из снапшота ниже
            persistedSendError: null,
          });
          get().setPersistedSendErrorFromSession(session, viewing);

          // restore context state
          set({ contextMode: 'standard', selectedQuestionIds: [] });
          get().loadContextState();

          const rawMessages = await apiGateway.sessions.getMessages(savedActive);
          if (rawMessages && Array.isArray(rawMessages)) {
            const normalized = mapQAPairsToMessages(rawMessages);
            const questionCount = normalized.filter((m) => m.role === 'user').length;
            const { input, output } = sumMetricsFromMessages(normalized);
            set({
              messages: normalized,
              questionCounter: questionCount,
              totalInputTokens: input,
              totalOutputTokens: output,
            });
          }
          return;
        }
      } catch {
        localStorage.removeItem('activeSessionId');
        localStorage.removeItem('viewingSessionId');
      }
    }

    // No valid saved session — create new
    try {
      const data = await apiGateway.sessions.create();
      if (data) {
        set({
          activeSessionId: data.id,
          viewingSessionId: data.id,
          currentSessionTitle: data.title || '',
        });
        localStorage.setItem('activeSessionId', data.id);
        localStorage.setItem('viewingSessionId', data.id);
      }
    } catch {
      console.error('Failed to create session');
    }
  },

  switchToViewing: async (sessionId: string) => {
    // Force standard mode when viewing a historical session
    set({
      viewingSessionId: sessionId,
      contextMode: 'standard',
      selectedQuestionIds: [],
      // ТЗ send-error-persist (№3): плашка не «переезжает» — соберётся из
      // снапшота открываемой сессии ниже.
      persistedSendError: null,
    });
    localStorage.setItem('viewingSessionId', sessionId);

    // Load metadata
    try {
      const session = await apiGateway.sessions.get(sessionId);
      if (session) {
        set({
          currentSessionTitle: session.title || '',
        });
        get().setPersistedSendErrorFromSession(session, sessionId);
      }
    } catch {
      set({ currentSessionTitle: '' });
    }

    // Load messages — do NOT call loadContextState (already forced standard + empty selected)
    const rawMessages = await apiGateway.sessions.getMessages(sessionId);
    if (rawMessages && Array.isArray(rawMessages)) {
      const normalized = mapQAPairsToMessages(rawMessages);
      const questionCount = normalized.filter((m) => m.role === 'user').length;
      const { input, output } = sumMetricsFromMessages(normalized);
      set({
        messages: normalized,
        questionCounter: questionCount,
        totalInputTokens: input,
        totalOutputTokens: output,
      });
    }
  },

  returnToCurrent: async () => {
    const { activeSessionId } = get();
    if (!activeSessionId) return;

    set({ viewingSessionId: activeSessionId, persistedSendError: null });
    localStorage.setItem('viewingSessionId', activeSessionId);

    try {
      const session = await apiGateway.sessions.get(activeSessionId);
      if (session) {
        set({
          currentSessionTitle: session.title || '',
        });
        get().setPersistedSendErrorFromSession(session, activeSessionId);
      }
    } catch {
      set({ currentSessionTitle: '' });
    }

    await get().loadViewingSession();
    get().loadContextState();
  },

  addMessage: (msg: ChatMessage) => {
    set((state) => ({
      messages: [...state.messages, msg],
      questionCounter: state.questionCounter + 1,
    }));
  },

  addBotMessage(
    content: string,
    model: string,
    metrics?: ResponseMetrics,
    excludedIndices?: number[],
    contextInfo?: SessionStore['contextInfo'],
    reasoning?: string | null,
  ) {
    const inputTokens = metrics?.inputTokens || 0;
    const outputTokens = metrics?.outputTokens || 0;

    set((state) => {
      const lastUserMsg = [...state.messages].reverse().find((m) => m.role === 'user');
      const updatedMessages = [
        ...state.messages,
        {
          role: 'assistant' as const,
          content,
          questionId: lastUserMsg?.questionId || '',
          model,
          metrics,
          excludedIndices,
          reasoning: reasoning ?? null,
        },
      ];

      return {
        messages: updatedMessages,
        totalInputTokens: state.totalInputTokens + inputTokens,
        totalOutputTokens: state.totalOutputTokens + outputTokens,
        contextInfo,
      };
    });
  },

  // ── ТЗ Streaming_Reasoning: streaming actions ──

  startStreaming: (questionId: string) => {
    set({
      streaming: {
        active: true,
        content: '',
        reasoning: '',
        questionId,
      },
    });
  },

  appendStreamToken: (delta: string) => {
    set((state) => ({
      streaming: {
        ...state.streaming,
        content: state.streaming.content + delta,
      },
    }));
  },

  appendStreamReasoning: (delta: string) => {
    set((state) => ({
      streaming: {
        ...state.streaming,
        reasoning: state.streaming.reasoning + delta,
      },
    }));
  },

  finalizeStream: () => {
    const { streaming, messages } = get();
    if (!streaming.active) return;

    const lastUserMsg = [...messages].reverse().find((m) => m.role === 'user');
    const botMsg: ChatMessage = {
      role: 'assistant',
      content: streaming.content,
      questionId: streaming.questionId || lastUserMsg?.questionId || '',
      model: useProviderStore.getState().currentModel || 'unknown',
      metrics: streaming.metrics,
      excludedIndices: streaming.excludedIndices,
      reasoning: streaming.reasoning || null,
      finishReason: streaming.finishReason,
    };

    const inputTokens = streaming.metrics?.inputTokens || 0;
    const outputTokens = streaming.metrics?.outputTokens || 0;

    set((state) => ({
      messages: [...state.messages, botMsg],
      totalInputTokens: state.totalInputTokens + inputTokens,
      totalOutputTokens: state.totalOutputTokens + outputTokens,
      contextInfo: streaming.contextInfo,
      streaming: {
        active: false,
        content: '',
        reasoning: '',
        questionId: null,
      },
    }));
  },

  cancelStream: () => {
    set({
      streaming: {
        active: false,
        content: '',
        reasoning: '',
        questionId: null,
        metrics: undefined,
        finishReason: undefined,
        excludedIndices: undefined,
        contextInfo: undefined,
      },
    });
  },

  // ── ТЗ send-error-persist (№3) ──
  // Сборка персистентной плашки из снапшота sessions.last_send_error —
  // вызывается из всех точек открытия сессии.
  setPersistedSendErrorFromSession: (session, sessionId) => {
    set({
      persistedSendError: buildPersistedSendErrorInfo(session?.last_send_error ?? null, sessionId),
    });
  },

  // Явный dismiss (крестик плашки): локально сразу, на бэке — best-effort.
  // Если запрос не прошёл — серверную запись погасит следующая успешная отправка.
  dismissPersistedSendError: async () => {
    const { viewingSessionId } = get();
    set({ persistedSendError: null });
    if (!viewingSessionId) return;
    try {
      await apiGateway.sessions.clearSendError(viewingSessionId);
    } catch {
      /* ignore — плашка уже скрыта локально */
    }
  },

  // ── ТЗ context-overflow-ux (№2) ──
  dismissSendError: () => {
    set({ sendError: null });
  },

  // Откат оптимистичного user-сообщения при провале отправки: в чате не
  // остаётся пары-призрака — вопрос уходит в поле ввода (sendError.failedText).
  rollbackMessage: (questionId: string) => {
    set((state) => {
      const hadUserMsg = state.messages.some(
        (m) => m.questionId === questionId && m.role === 'user',
      );
      return {
        messages: state.messages.filter((m) => m.questionId !== questionId),
        questionCounter: hadUserMsg
          ? Math.max(0, state.questionCounter - 1)
          : state.questionCounter,
      };
    });
  },

  // Сборка баннера из исключения отправки: buildSendErrorInfo — чистая функция
  // (см. lib/sendError.ts); подсказка про fallback-провайдера — как раньше,
  // плюс refreshStatus для провайдерских/серверных ошибок (как раньше для 503).
  setSendErrorFromException: (e, failedText, failedFiles, providerName, sessionId) => {
    const providers = useProviderStore.getState().providers;
    const fallback = providers.find(
      (p) => p.status === 'connected' && p.name !== providerName,
    );
    const info = buildSendErrorInfo(e, {
      sessionId,
      failedText,
      ...(failedFiles ? { failedFiles } : {}),
      providerName,
      ...(fallback ? { fallbackProvider: fallback.name } : {}),
    });
    set({ sendError: info });
    if (info.kind === 'provider_unavailable' || info.kind === 'server') {
      useProviderStore.getState().refreshStatus();
    }
  },

  // ТЗ Project mode A (§4): переключение режима активной сессии через PATCH.
  // project_id не сбрасывается ни в одну из сторон (правило §3.2 на бэке).
  setMode: async (mode: SessionMode) => {
    const { activeSessionId } = get();
    if (!activeSessionId) return;

    const previousMode = get().mode;
    set({ mode });
    try {
      await apiGateway.sessions.update(activeSessionId, { mode });
    } catch (error) {
      set({ mode: previousMode });
      throw error;
    }
  },

  deleteMessage: async (questionId: string) => {
    const { viewingSessionId } = get();
    if (!viewingSessionId) return;

    try {
      await apiGateway.sessions.deleteQAPair(viewingSessionId, questionId);
      set((state) => ({
        messages: state.messages.filter((m) => m.questionId !== questionId),
        selectedQuestionIds: state.selectedQuestionIds.filter((id) => id !== questionId),
      }));
      if (get().viewingSessionId === get().activeSessionId) {
        get().saveContextState();
      }
      useUIStore.getState().addToast('Q&A pair deleted', 'success');
    } catch {
      console.error('Failed to delete message');
      useUIStore.getState().addToast('Failed to delete', 'error');
    }
  },

  clearChat: async () => {
    const { viewingSessionId } = get();
    if (!viewingSessionId) return;

    // Archive current session
    try {
      const allSessions = await apiGateway.sessions.list();
      const session = allSessions?.find((s) => s.id === viewingSessionId);
      const unsavedPrefix = 'unsavedSession';
      const unsavedSessions = allSessions?.filter(
        (s) => !s.title || s.title.startsWith(unsavedPrefix),
      ) || [];

      let newTitle: string | undefined;
      if (!session?.title || session.title.startsWith(unsavedPrefix)) {
        const count = unsavedSessions.length;
        newTitle = `${unsavedPrefix} ${count + 1}`;
      }

      if (newTitle) {
        await apiGateway.sessions.update(viewingSessionId, { title: newTitle });
      }
    } catch {
      // ignore archive errors
    }

    // Create new session
    const newSession = await apiGateway.sessions.create();
    if (!newSession) return;

    const oldActive = viewingSessionId;
    set({
      activeSessionId: newSession.id,
      viewingSessionId: newSession.id,
      currentSessionTitle: newSession.title || '',
      messages: [],
      totalInputTokens: 0,
      totalOutputTokens: 0,
      questionCounter: 0,
      contextMode: 'standard',
      selectedQuestionIds: [],
      contextInfo: undefined,
      mode: 'research',
      persistedSendError: null,
    });
    localStorage.setItem('activeSessionId', newSession.id);
    localStorage.setItem('viewingSessionId', newSession.id);

    // Reset context state for old session
    try {
      localStorage.removeItem(`contextMode_${oldActive}`);
      localStorage.removeItem(`selectedIds_${oldActive}`);
    } catch {
      /* ignore */
    }
  },

  exportConversation: () => {
    const { messages, viewingSessionId } = get();
    if (messages.length === 0) return;

    const data = JSON.stringify(messages, null, 2);
    const blob = new Blob([data], { type: 'application/json' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `conversation-${viewingSessionId?.slice(0, 8)}-${Date.now()}.json`;
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
    URL.revokeObjectURL(url);
  },

  loadViewingSession: async () => {
    const { viewingSessionId } = get();
    if (!viewingSessionId) return;

    try {
      const session = await apiGateway.sessions.get(viewingSessionId);
      if (session) {
        set({
          currentSessionTitle: session.title || '',
        });
        get().setPersistedSendErrorFromSession(session, viewingSessionId);
      }

      const rawMessages = await apiGateway.sessions.getMessages(viewingSessionId);
      if (rawMessages && Array.isArray(rawMessages)) {
        const normalized = mapQAPairsToMessages(rawMessages);
        const questionCount = normalized.filter((m) => m.role === 'user').length;
        const { input, output } = sumMetricsFromMessages(normalized);
        set({
          messages: normalized,
          questionCounter: questionCount,
          totalInputTokens: input,
          totalOutputTokens: output,
        });
      }
    } catch {
      console.error('Failed to load viewing session');
    }
  },

  saveConversation: async (title: string, category: string) => {
    const { viewingSessionId } = get();
    if (!viewingSessionId) return;

    try {
      await apiGateway.sessions.update(viewingSessionId, { title, category });
      set({ currentSessionTitle: title });
    } catch {
      console.error('Failed to save conversation');
    }
  },

  // ── sendMessage contract (§3.1) ──
  sendMessage: async (message: string, files?: { file?: File; codeFiles?: File[] }) => {
    const { viewingSessionId, questionCounter, messages } = get();

    // Guards
    if (!viewingSessionId) {
      throw new Error('No viewing session');
    }
    const { currentModel, currentProvider } = useProviderStore.getState();
    if (!currentModel) {
      throw new Error('No model selected');
    }

    // ТЗ context-overflow-ux (№2): баннер отражает ПОСЛЕДНЮЮ провальную
    // отправку — новая отправка гасит предыдущий баннер.
    set({ sendError: null });

    // Generate questionId
    const n = questionCounter + 1;
    const questionId = `q_${n}_${Date.now()}`;

    // attachmentsMeta for optimistic message
    const attachmentsMeta = files
      ? [
          ...(files.file ? [{ name: files.file.name, size: files.file.size, type: files.file.type }] : []),
          ...(files.codeFiles ?? []).map((f) => ({ name: f.name, size: f.size, type: f.type })),
        ]
      : [];

    // Optimistic user message
    const userMsg: ChatMessage = {
      role: 'user',
      content: message,
      questionId,
      model: currentModel,
      attachmentsMeta,
    };
    get().addMessage(userMsg);

    // includeQuestionIds
    let includeQuestionIds: string[];
    if (get().contextMode === 'standard') {
      // ALL user messages including the new one
      includeQuestionIds = messages
        .filter((m) => m.role === 'user')
        .map((m) => m.questionId);
      includeQuestionIds.push(questionId);
    } else {
      // manual: selectedQuestionIds AS IS (new question may not be selected)
      includeQuestionIds = [...get().selectedQuestionIds];
    }

    // П0.1: динамические параметры генерации из стора (только переданные)
    const { params: genParams } = useGenerationParamsStore.getState();

    // P0.2: prompt selection from promptStore
    const { syspromptId, selectedTemplateIds } = usePromptStore.getState();

    // Call API
    let result: Awaited<ReturnType<typeof apiGateway.chat.send>>;
    try {
      result = await apiGateway.chat.send(
        {
          sessionId: viewingSessionId,
          message,
          model: currentModel,
          questionId,
          contextLength: useProviderStore.getState().currentContextLength ?? undefined,
          retainPercent: get().retainPercent,
          includeQuestionIds,
          generationParams: Object.keys(genParams).length > 0 ? genParams : undefined,
          syspromptId: syspromptId || undefined,
          selectedTemplateIds: selectedTemplateIds.length > 0 ? selectedTemplateIds : undefined,
        },
        currentProvider,
        files,
      );
    } catch (e) {
      // П0.1: 400 invalid_generation_param — тост + fieldError + rethrow
      // (ChatArea вернёт текст/файлы в композер через общий catch).
      if (e instanceof ApiError && e.status === 400 && (e.details as any)?.code === 'invalid_generation_param') {
        const field = (e.details as any).field as GenerationParamKey | undefined;
        if (field) useGenerationParamsStore.getState().setFieldError(field);
        useUIStore.getState().addToast(e.message, 'error');
        get().rollbackMessage(questionId);
        throw e;
      }
      // ТЗ context-overflow-ux (№2): никакого сообщения-пары в чате — откат
      // оптимистичного вопроса + баннер (sendError). Вопрос не теряется:
      // ChatArea вернёт failedText в поле ввода и failedFiles в композер.
      get().rollbackMessage(questionId);
      get().setSendErrorFromException(e, message, files, currentProvider, viewingSessionId);
      return;
    }

    if (!result) {
      // null response — network error already logged by apiGateway.
      // ТЗ context-overflow-ux (№2): пара-ошибка не создаётся — баннер.
      get().rollbackMessage(questionId);
      get().setSendErrorFromException(
        new Error('No response received from the server'),
        message,
        files,
        currentProvider,
        viewingSessionId,
      );
      // After failed send at viewing ≠ active, don't sync active
      return;
    }

    // Handle response
    // ТЗ context-overflow-ux (№2): 200 с error-полем (legacy-контракт) — тот же
    // баннер: откат вопроса + sendError (ECONNREFUSED-текст строит buildSendErrorInfo).
    if (result.error) {
      get().rollbackMessage(questionId);
      get().setSendErrorFromException(
        result.error,
        message,
        files,
        currentProvider,
        viewingSessionId,
      );
      return;
    }

    // Accumulate tokens
    const metrics = result.metrics
      ? {
          inputTokens: result.metrics.inputTokens || 0,
          outputTokens: result.metrics.outputTokens || 0,
          tps: result.metrics.tps,
          promptTps: result.metrics.promptTps,
          ttft: result.metrics.ttft,
          loadTime: result.metrics.loadTime,
          totalTime: result.metrics.totalTime,
        }
      : undefined;

    get().addBotMessage(
      result.response,
      currentModel,
      metrics,
      result.excludedIndices,
      result.contextInfo,
      result.reasoning ?? null,
    );

    // ТЗ send-error-persist (№3): успех гасит персистентную плашку локально
    // (сервер чистит sessions.last_send_error в той же точке — chatController).
    set({ persistedSendError: null });

    // After successful send at viewing ≠ active, sync active
    if (get().viewingSessionId !== get().activeSessionId) {
      const newActive = get().viewingSessionId!;
      set({ activeSessionId: newActive });
      localStorage.setItem('activeSessionId', newActive);
    }
  },

  // ── ТЗ Streaming_Reasoning: streaming send ──
  sendMessageStream: async (message: string, files?: { file?: File; codeFiles?: File[] }) => {
    const { viewingSessionId, questionCounter, messages } = get();

    if (!viewingSessionId) {
      throw new Error('No viewing session');
    }
    const { currentModel, currentProvider } = useProviderStore.getState();
    if (!currentModel) {
      throw new Error('No model selected');
    }

    set({ sendError: null });

    const n = questionCounter + 1;
    const questionId = `q_${n}_${Date.now()}`;

    const attachmentsMeta = files
      ? [
          ...(files.file ? [{ name: files.file.name, size: files.file.size, type: files.file.type }] : []),
          ...(files.codeFiles ?? []).map((f) => ({ name: f.name, size: f.size, type: f.type })),
        ]
      : [];

    const userMsg: ChatMessage = {
      role: 'user',
      content: message,
      questionId,
      model: currentModel,
      attachmentsMeta,
    };
    get().addMessage(userMsg);

    let includeQuestionIds: string[];
    if (get().contextMode === 'standard') {
      includeQuestionIds = messages
        .filter((m) => m.role === 'user')
        .map((m) => m.questionId);
      includeQuestionIds.push(questionId);
    } else {
      includeQuestionIds = [...get().selectedQuestionIds];
    }

    const { params: genParams } = useGenerationParamsStore.getState();
    const { syspromptId, selectedTemplateIds } = usePromptStore.getState();

    get().startStreaming(questionId);

    try {
      const stream = await apiGateway.chat.sendStream(
        {
          sessionId: viewingSessionId,
          message,
          model: currentModel,
          questionId,
          contextLength: useProviderStore.getState().currentContextLength ?? undefined,
          retainPercent: get().retainPercent,
          includeQuestionIds,
          generationParams: Object.keys(genParams).length > 0 ? genParams : undefined,
          syspromptId: syspromptId || undefined,
          selectedTemplateIds: selectedTemplateIds.length > 0 ? selectedTemplateIds : undefined,
        },
        currentProvider,
        files,
      );

      const reader = stream.getReader();

      while (true) {
        const { done, value } = await reader.read();
        if (done) break;

        const event = value as StreamEvent;

        if (event.type === 'token') {
          get().appendStreamToken(event.delta);
        } else if (event.type === 'reasoning') {
          get().appendStreamReasoning(event.delta);
        } else if (event.type === 'done') {
          // Set streaming metrics/context before finalizing
          set((state) => ({
            streaming: {
              ...state.streaming,
              metrics: event.metrics as ResponseMetrics | undefined,
              finishReason: event.finishReason,
              excludedIndices: event.excludedIndices,
              contextInfo: event.contextInfo as SessionStore['contextInfo'] | undefined,
            },
          }));
          get().finalizeStream();
          set({ persistedSendError: null });
        } else if (event.type === 'error') {
          const errorMsg = event.error || 'Stream error';
          // If we have partial content, save it as a message
          const { streaming } = get();
          if (streaming.content || streaming.reasoning) {
            set((state) => ({
              streaming: {
                ...state.streaming,
                metrics: undefined,
                finishReason: 'error',
              },
            }));
            get().finalizeStream();
          } else {
            get().cancelStream();
            get().rollbackMessage(questionId);
          }
          get().setSendErrorFromException(
            new Error(errorMsg),
            message,
            files,
            currentProvider,
            viewingSessionId,
          );
          return;
        }
      }

      // Stream ended without done/error event — finalize if we have content
      if (get().streaming.active) {
        const { streaming } = get();
        if (streaming.content || streaming.reasoning) {
          get().finalizeStream();
        } else {
          get().cancelStream();
          get().rollbackMessage(questionId);
        }
      }
    } catch (e) {
      get().cancelStream();
      get().rollbackMessage(questionId);
      get().setSendErrorFromException(e, message, files, currentProvider, viewingSessionId);
      return;
    }

    if (get().viewingSessionId !== get().activeSessionId) {
      const newActive = get().viewingSessionId!;
      set({ activeSessionId: newActive });
      localStorage.setItem('activeSessionId', newActive);
    }
  },

  // ── Context state persistence ──
  saveContextState: () => {
    const { activeSessionId, contextMode, selectedQuestionIds } = get();
    if (!activeSessionId) return;
    persistContextKey(activeSessionId, 'contextMode', contextMode);
    persistSelectedKey(activeSessionId, selectedQuestionIds);
  },

  loadContextState: () => {
    const { activeSessionId, messages } = get();
    if (!activeSessionId) return;

    const mode = loadContextMode(activeSessionId);
    const selected = loadSelectedIds(activeSessionId);

    if (mode !== null) {
      set({ contextMode: mode });
    }

    if (selected !== null) {
      set({ selectedQuestionIds: selected });
    } else {
      // No saved selection → default = all question ids
      const allIds = messages
        .filter((m) => m.role === 'user')
        .map((m) => m.questionId);
      set({ selectedQuestionIds: allIds });
    }
  },

  resetContextState: () => {
    const { activeSessionId } = get();
    if (!activeSessionId) return;
    try {
      localStorage.removeItem(`contextMode_${activeSessionId}`);
      localStorage.removeItem(`selectedIds_${activeSessionId}`);
    } catch {
      /* ignore */
    }
  },

  // ── Context actions ──
  toggleContextMode: () => {
    if (get().viewingSessionId !== get().activeSessionId) return;
    set((state) => {
      const newMode = state.contextMode === 'standard' ? 'manual' : 'standard';
      // Switching to standard → select all
      const newSelected =
        newMode === 'standard'
          ? state.messages
              .filter((m) => m.role === 'user')
              .map((m) => m.questionId)
          : state.selectedQuestionIds;
      return { contextMode: newMode, selectedQuestionIds: newSelected };
    });
    get().saveContextState();
  },

  toggleQuestionSelection: (id: string) => {
    if (get().viewingSessionId !== get().activeSessionId) return;
    if (get().contextMode === 'standard') return;
    set((state) => {
      const exists = state.selectedQuestionIds.includes(id);
      return {
        selectedQuestionIds: exists
          ? state.selectedQuestionIds.filter((x) => x !== id)
          : [...state.selectedQuestionIds, id],
      };
    });
    get().saveContextState();
  },

  selectAllQuestions: () => {
    if (get().viewingSessionId !== get().activeSessionId) return;
    if (get().contextMode === 'standard') return;
    const allIds = get().messages
      .filter((m) => m.role === 'user')
      .map((m) => m.questionId);
    set({ selectedQuestionIds: allIds });
    get().saveContextState();
  },

  deselectAllQuestions: () => {
    if (get().viewingSessionId !== get().activeSessionId) return;
    if (get().contextMode === 'standard') return;
    set({ selectedQuestionIds: [] });
    get().saveContextState();
  },

  setInputValue: (v: string) => {
    set({ inputValue: v });
  },

  setRetainPercent: (v: number) => {
    set({ retainPercent: v });
    try {
      localStorage.setItem('retainPercent', String(v));
    } catch {
      /* ignore */
    }
  },

  purgeSessionKeys: (sessionId: string) => {
    try {
      localStorage.removeItem(`contextMode_${sessionId}`);
      localStorage.removeItem(`selectedIds_${sessionId}`);
    } catch {
      /* ignore */
    }
  },

  startFreshAfterDelete: async () => {
    const newSession = await apiGateway.sessions.create();
    if (!newSession) return;

    set({
      activeSessionId: newSession.id,
      viewingSessionId: newSession.id,
      currentSessionTitle: newSession.title || '',
      messages: [],
      totalInputTokens: 0,
      totalOutputTokens: 0,
      questionCounter: 0,
      contextMode: 'standard',
      selectedQuestionIds: [],
      contextInfo: undefined,
      persistedSendError: null,
    });
    localStorage.setItem('activeSessionId', newSession.id);
    localStorage.setItem('viewingSessionId', newSession.id);
  },

  deleteSession: async (sessionId: string) => {
    try {
      await apiGateway.sessions.delete(sessionId);
    } catch {
      useUIStore.getState().addToast('Failed to delete', 'error');
      return 'error';
    }

    get().purgeSessionKeys(sessionId);

    if (sessionId === get().activeSessionId) {
      await get().startFreshAfterDelete();
      return 'fresh';
    }
    if (sessionId === get().viewingSessionId) {
      await get().returnToCurrent();
      return 'deleted';
    }

    return 'deleted';
  },
}));
