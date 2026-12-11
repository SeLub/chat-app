// frontend/src/lib/apiGateway.ts
import { logger } from './logger';
import type {
  ChatRequestData,
  ChatResponse,
  ModelListResponse,
  ModelShowResponse,
  ProviderName,
  ProviderStatusResponse,
  ContextBaseDirStatus,
  ProjectInfo,
  ProjectFilesResponse,
  AttachResponse,
  SessionAttachmentsResponse,
  SessionMode,
  Prompt,
  StreamEvent,
  LastPrompt,
} from '@/types';

export class ApiError extends Error {
  constructor(
    public status: number,
    message: string,
    public details?: unknown,
  ) {
    super(message);
    this.name = 'ApiError';
  }
}

async function request<T>(
  method: string,
  path: string,
  options: { body?: unknown; provider?: ProviderName; headers?: Record<string, string>; silent404?: boolean } = {},
): Promise<T | null> {
  const { body, headers = {}, provider, silent404 } = options;

  const fetchHeaders: Record<string, string> = { ...headers };

  if (body && typeof body === 'object' && !(body instanceof FormData)) {
    fetchHeaders['Content-Type'] = 'application/json';
  }

  if (provider) {
    fetchHeaders['X-Provider'] = provider;
  }

  let requestBody: BodyInit | undefined;
  if (body instanceof FormData) {
    requestBody = body;
  } else if (body !== undefined) {
    requestBody = JSON.stringify(body);
  }

  try {
    const response = await fetch(path, {
      method,
      headers: fetchHeaders,
      body: requestBody,
    });

    if (!response.ok) {
      const errorData = await response.json().catch(() => ({ error: response.statusText }));
      const errorMessage = errorData.error || errorData.message || `HTTP ${response.status}`;
      if (response.status === 404 && silent404) {
        logger.warn(`API ${method} ${path} returned 404 (silent)`, { status: response.status, error: errorMessage });
      } else {
        logger.error(`API ${method} ${path} failed`, { status: response.status, error: errorMessage });
      }
      throw new ApiError(response.status, errorMessage, errorData);
    }

    if (response.status === 204) return null;
    return (await response.json()) as T;
  } catch (error) {
    if (error instanceof ApiError) throw error;
    logger.error(`Network error: ${method} ${path}`, error);
    throw new ApiError(0, `Network error: ${error instanceof Error ? error.message : String(error)}`, error);
  }
}

// === Sessions API ===
export const sessionsApi = {
  list(options?: { mode?: string; limit?: number; offset?: number; search?: string }) {
    const params = new URLSearchParams();
    if (options?.mode) params.append('mode', options.mode);
    if (options?.limit) params.append('limit', String(options.limit));
    if (options?.offset) params.append('offset', String(options.offset));
    if (options?.search) params.append('search', options.search);
    const qs = params.toString();
    return request<Array<{ id: string; title: string; category: string; message_count: number; model?: string; provider?: string; created_at: string; updated_at: string; mode?: SessionMode; project_id?: string; last_send_error?: string | null }>>(
      'GET',
      `/api/sessions${qs ? '?' + qs : ''}`,
    );
  },
  get(id: string) {
    // ТЗ send-error-persist (№3): last_send_error — сырой JSON-столбец sessions
    // (персистентная плашка последней провальной отправки, переживает F5).
    return request<{ id: string; title: string; category: string; model?: string; provider?: string; message_count: number; created_at: string; updated_at: string; mode?: SessionMode; project_id?: string; last_send_error?: string | null }>(
      'GET',
      `/api/sessions/${id}`,
    );
  },
  getMessages(id: string) {
    return request<Array<{
      questionId: string;
      questionText: string;
      answerText?: string;
      model?: string;
      attachmentsMeta?: unknown;
      metrics?: unknown;
      imageData?: unknown;
      reasoning?: string | null;
    }>>(
      'GET',
      `/api/sessions/${id}/messages`,
    );
  },
  create(title?: string, mode?: SessionMode, projectId?: string) {
    const body: Record<string, string | undefined> = {};
    if (title) body.title = title;
    if (mode) body.mode = mode;
    if (projectId) body.project_id = projectId;
    return request<{ id: string; title: string }>('POST', '/api/sessions', { body });
  },
  update(id: string, updates: Record<string, string>) {
    return request<{ id: string }>('PATCH', `/api/sessions/${id}`, { body: updates });
  },
  delete(id: string) {
    return request<{ ok: boolean }>('DELETE', `/api/sessions/${id}`);
  },
  deleteQAPair(sessionId: string, questionId: string) {
    return request<{ ok: boolean; deletedMessages: number; deletedAttachments: number }>(
      'DELETE',
      `/api/sessions/${sessionId}/messages/${questionId}`,
    );
  },
  // ТЗ send-error-persist (№3): явный dismiss персистентной плашки (крестик).
  clearSendError(id: string) {
    return request<{ ok: boolean }>('DELETE', `/api/sessions/${id}/send-error`);
  },
  // ТЗ Last Prompt: финальный промпт последней отправки (404 — промпта ещё нет).
  // silent404: 404 — не ошибка (новый чат / нет промпта), не спамить в консоль.
  getLastPrompt(id: string) {
    return request<LastPrompt>('GET', `/api/sessions/${id}/last-prompt`, { silent404: true });
  },
};

// === Chat API ===
export const chatApi = {
  send(
    data: ChatRequestData,
    provider: ProviderName,
    files?: { file?: File; codeFiles?: File[] },
  ): Promise<ChatResponse | null> {
    const formData = new FormData();
    formData.append('message', data.message);
    formData.append('model', data.model);
    formData.append('sessionId', data.sessionId);
    formData.append('questionId', data.questionId);
    formData.append('retainPercent', String(data.retainPercent));

    if (data.contextLength !== undefined) {
      formData.append('contextLength', String(data.contextLength));
    }

    formData.append('includeQuestionIds', JSON.stringify(data.includeQuestionIds));

    if (data.generationParams) {
      for (const [key, value] of Object.entries(data.generationParams)) {
        if (value === undefined || value === null) continue;
        formData.append(key, String(value));
      }
    }

    // P0.2: prompt selection
    if (data.syspromptId) {
      formData.append('syspromptId', data.syspromptId);
    }
    if (data.selectedTemplateIds && data.selectedTemplateIds.length > 0) {
      formData.append('selectedTemplateIds', JSON.stringify(data.selectedTemplateIds));
    }

    if (files?.file) {
      formData.append('file', files.file);
    }

    if (files?.codeFiles) {
      for (const codeFile of files.codeFiles) {
        formData.append('codeFiles', codeFile);
      }
    }

    return request<ChatResponse>(
      'POST',
      '/api/chat',
      { body: formData, provider },
    );
  },

  /**
   * ТЗ Streaming_Reasoning: SSE streaming send.
   * Returns a ReadableStream of parsed StreamEvent objects.
   * The caller is responsible for consuming the stream and handling events.
   */
  async sendStream(
    data: ChatRequestData,
    provider: ProviderName,
    files?: { file?: File; codeFiles?: File[] },
  ): Promise<ReadableStream<StreamEvent>> {
    const formData = new FormData();
    formData.append('message', data.message);
    formData.append('model', data.model);
    formData.append('sessionId', data.sessionId);
    formData.append('questionId', data.questionId);
    formData.append('retainPercent', String(data.retainPercent));

    if (data.contextLength !== undefined) {
      formData.append('contextLength', String(data.contextLength));
    }

    formData.append('includeQuestionIds', JSON.stringify(data.includeQuestionIds));

    if (data.generationParams) {
      for (const [key, value] of Object.entries(data.generationParams)) {
        if (value === undefined || value === null) continue;
        formData.append(key, String(value));
      }
    }

    if (data.syspromptId) {
      formData.append('syspromptId', data.syspromptId);
    }
    if (data.selectedTemplateIds && data.selectedTemplateIds.length > 0) {
      formData.append('selectedTemplateIds', JSON.stringify(data.selectedTemplateIds));
    }

    if (files?.file) {
      formData.append('file', files.file);
    }

    if (files?.codeFiles) {
      for (const codeFile of files.codeFiles) {
        formData.append('codeFiles', codeFile);
      }
    }

    const response = await fetch('/api/chat', {
      method: 'POST',
      headers: {
        'Accept': 'text/event-stream',
        'X-Provider': provider,
      },
      body: formData,
    });

    if (!response.ok) {
      const errorData = await response.json().catch(() => ({ error: response.statusText }));
      const errorMessage = errorData.error || errorData.message || `HTTP ${response.status}`;
      logger.error(`API POST /api/chat (stream) failed`, { status: response.status, error: errorMessage });
      throw new ApiError(response.status, errorMessage, errorData);
    }

    if (!response.body) {
      throw new ApiError(0, 'No response body for streaming');
    }

    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    let buffer = '';

    const stream = new ReadableStream<StreamEvent>({
      start(controller) {
        const read = () => {
          reader.read().then(({ done, value }) => {
            if (done) {
              controller.close();
              return;
            }

            buffer += decoder.decode(value, { stream: true });
            const lines = buffer.split('\n');
            buffer = lines.pop() || '';

            for (const line of lines) {
              const trimmed = line.trim();
              if (!trimmed.startsWith('data:')) continue;
              const jsonStr = trimmed.slice(5).trim();
              if (!jsonStr) continue;
              try {
                const event = JSON.parse(jsonStr) as StreamEvent;
                controller.enqueue(event);
              } catch {
                logger.warn('Failed to parse SSE chunk', { jsonStr });
              }
            }

            read();
          }).catch((err) => {
            logger.error('SSE stream read error', err);
            controller.error(err);
          });
        };
        read();
      },
      cancel() {
        reader.cancel().catch(() => {});
      },
    });

    return stream;
  },
};

// === Models API ===
export const modelsApi = {
  list(provider: ProviderName): Promise<ModelListResponse | null> {
    logger.debug('API GET /api/models', { provider });
    return request<ModelListResponse>(
      'GET',
      '/api/models',
      { provider },
    );
  },
  show(name: string, provider: ProviderName): Promise<ModelShowResponse | null> {
    return request<ModelShowResponse>(
      'POST',
      '/api/show',
      { body: { name }, provider },
    );
  },
};

// === Providers API ===
export const providersApi = {
  status(): Promise<ProviderStatusResponse | null> {
    return request<ProviderStatusResponse>(
      'GET',
      '/api/providers/status',
    );
  },
};

// === STT API ===
export const sttApi = {
  transcribe(audioBlob: Blob) {
    const formData = new FormData();
    formData.append('audio', audioBlob, 'recording.wav');
    return request<{ text: string }>(
      'POST',
      '/api/stt/transcribe',
      { body: formData },
    );
  },
};

// === Config API (ТЗ Project mode A §3.1) ===
export const configApi = {
  get() {
    return request<{ contextBaseDir: ContextBaseDirStatus }>('GET', '/api/config');
  },
};

// === Projects API (ТЗ Project mode A §3.3–3.5) ===
export const projectsApi = {
  /** Регистрация/поиск проекта + привязка к сессии (идемпотентно по path) */
  create(sessionId: string, relativePath: string) {
    return request<ProjectInfo & { totalFiles: number; created: boolean }>('POST', '/api/projects', {
      body: { sessionId, relativePath },
    });
  },
  /** Информация о проекте (восстановление CurrentProject после перезагрузки) */
  get(projectId: string) {
    return request<ProjectInfo>('GET', `/api/projects/${projectId}`);
  },
  /** Browse-список файлов проекта (filter — подстрока, лимит 500) */
  listFiles(projectId: string, filter = '') {
    const qs = filter ? `?filter=${encodeURIComponent(filter)}` : '';
    return request<ProjectFilesResponse>('GET', `/api/projects/${projectId}/files${qs}`);
  },
  /** Верхние директории проекта (плашки BrowseDialog); parent — подпапки выбранной папки 1-го уровня */
  listTopLevelDirs(projectId: string, parent: string | null = null) {
    const qs = parent ? `?parent=${encodeURIComponent(parent)}` : '';
    return request<{ dirs: string[] }>('GET', `/api/projects/${projectId}/top-level-dirs${qs}`);
  },
  /** Attach reference-файлов (идемпотентно по session_id + file_path) */
  attach(projectId: string, sessionId: string, relativePaths: string[]) {
    return request<AttachResponse>('POST', `/api/projects/${projectId}/attach`, {
      body: { sessionId, relativePaths },
    });
  },
  /** Remove project (§10.8: project_id=NULL, mode=research, авто-detach reference) */
  unlink(sessionId: string) {
    return request<{ ok: boolean }>('DELETE', `/api/sessions/${sessionId}/project`);
  },
};

// === Attachments API (ТЗ Project mode A §3.6–3.7) ===
export const attachmentsApi = {
  /** Список reference-файлов сессии с бейджами missing/mtimeStale */
  listBySession(sessionId: string) {
    return request<SessionAttachmentsResponse>(
      'GET',
      `/api/sessions/${sessionId}/attachments?kind=reference`,
    );
  },
  /** Detach: удаляется ТОЛЬКО строка реестра, файл на диске не трогается */
  detach(fileId: string) {
    return request<{ ok: boolean; deletedId: string }>('DELETE', `/api/attachments/${fileId}`);
  },
};

// === Prompts API (P0.2) ===
export const promptsApi = {
  list(): Promise<Prompt[] | null> {
    return request<Prompt[]>('GET', '/api/prompts');
  },
  get(id: string): Promise<Prompt | null> {
    return request<Prompt>('GET', `/api/prompts/${id}`);
  },
  create(data: { name: string; type: 'system' | 'user_template'; content: string; is_default?: number }): Promise<Prompt | null> {
    return request<Prompt>('POST', '/api/prompts', { body: data });
  },
  update(id: string, data: { name?: string; type?: 'system' | 'user_template'; content?: string; is_default?: number }): Promise<Prompt | null> {
    return request<Prompt>('PUT', `/api/prompts/${id}`, { body: data });
  },
  delete(id: string): Promise<{ success: boolean } | null> {
    return request<{ success: boolean }>('DELETE', `/api/prompts/${id}`);
  },
};

export const apiGateway = {
  sessions: sessionsApi,
  chat: chatApi,
  models: modelsApi,
  providers: providersApi,
  stt: sttApi,
  config: configApi,
  projects: projectsApi,
  attachments: attachmentsApi,
  prompts: promptsApi,
  ApiError,
};
