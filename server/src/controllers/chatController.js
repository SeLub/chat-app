// server/src/controllers/chatController.js
//
// ТЗ «один system, [Материалы] / [Ранее] / [Вопрос]»: промпт строит
// buildLLMContext (contextBuilder.js) — РОВНО один system (sysprompt) +
// user-разделители [Материалы] (filesContext из реестра attachments) и
// [Ранее в этой сессии] (+ обрезанная история). chatController добавляет
// последнее user-сообщение [Вопрос] (в vision-ветке — с images).
// - message = только текст пользователя (после URL-extract); файлы НЕ инлайнятся
//   в message — они в реестре attachments и входят в промпт через [Материалы].
//   processDocument/processCodeFiles (fileService) демонтированы; невалидный
//   документ — warn + строка реестра без extracted_text (не 400).
// - Vision-ветка (isImageFile) использует ту же архитектуру buildLLMContext
//   (до ТЗ — регрессия: без system, без истории). base64-картинка крепится
//   к [Вопрос]: m.images — Ollama native; llama.cpp /v1/chat/completions поле
//   images не стандартизовано (см. TODO в LlamaCppProvider) — не блокер.
// - info.* (excludedIndices, includedQAPairs, …) — контракт с фронтом не изменён.
//
// ТЗ Project mode A (§3.8): ветка по session.mode ('chat' legacy → research).
// PROJECT: multipart-вложения (file/codeFiles, включая картинки) НЕ принимаются —
// только reference через attach; currentAttachments — текущий пул reference
// из реестра; buildLLMContext(mode='project') читает файлы с диска (mtime-кэш);
// contextInfo += mode/filesAttached/filesMissing/filesTooLarge.
// RESEARCH-ветка не изменена.

import fs from 'fs';
import { processUrlsFromText } from '../services/webService.js';
import { createLogger } from '../utils/logger.js';
import { parseGenerationParams } from '../utils/generationParams.js';
import * as sessionService from '../services/sessionService.js';
import * as attachmentService from '../services/attachmentService.js';
import { getContextConfig } from '../services/contextBuilder.js';

const log = createLogger('ChatController');

const isImageFile = (mimetype) => Boolean(mimetype && mimetype.startsWith('image/'));

// ТЗ adaptive-context-budget (№4 из списка владельца): кап на длину message.
// Закрывает канал «мегабайты из поля ввода» мгновенным 400 ДО URL-обработки
// и реестра вложений. Фронт блокирует раньше (композер, messageCap.ts — там
// дубликат этой константы, менять ОБА места); здесь — контракт для прямых
// запросов. Граница снизу: ровно MAX_MESSAGE_CHARS проходит.
export const MAX_MESSAGE_CHARS = 64000;

// ТЗ send-error-persist (№3 context-overflow-ux): персистентная плашка последней
// провальной отправки на сессии (sessions.last_send_error). Провальная отправка не
// оставляет следов в messages/attachments (вопрос откатывается, строки реестра
// чистятся) — без этой записи F5 стирает инцидент безвозвратно, и сессия выглядит
// «чистой». Пишется на каждом известном серверу провале, чистится на успехе и по
// явному dismiss. Ни запись, ни очистка не роняют основной обработчик.
function persistSendError(sessionId, payload) {
    try {
        sessionService.setSessionSendError(sessionId, { ...payload, at: new Date().toISOString() });
    } catch (e) {
        log.warn('Failed to persist send error', { error: e.message });
    }
}

function clearSendErrorSafe(sessionId) {
    try {
        sessionService.clearSessionSendError(sessionId);
    } catch (e) {
        log.warn('Failed to clear send error', { error: e.message });
    }
}

// ТЗ Last Prompt: сохранение финального промпта последнего запроса (per session).
// Вызывается ПОСЛЕ buildLLMContext, ДО provider.chat (провал провайдера не
// стирает «что ушло в модель»), затем повторно — после done/error с
// finishReason/usage (перезапись; timestamp — время отправки, передаётся явно).
// base64-картинки НЕ храним — только { size, type }. Ни запись не роняет
// основной обработчик (try/catch + warn).
function persistLastPrompt(sessionId, contextResult, contextMessages, extra = {}) {
    try {
        sessionService.setLastPrompt(sessionId, {
            prompt: contextMessages.map((m) => ({
                role: m.role,
                content: m.content,
                ...(m.images
                    ? {
                        images: m.images.map((img) => ({
                            size: typeof img === 'string' ? img.length : 0,
                            type: 'base64',
                        })),
                    }
                    : {}),
            })),
            meta: {
                mode: extra.mode,
                currentAttachments: (extra.currentAttachments || []).map((a) => ({
                    fileId: a.fileId, name: a.name, kind: a.kind, size: a.size,
                })),
                fixedChars: contextResult.info?.fixedChars ?? 0,
                actualHistoryChars: contextResult.info?.actualHistoryChars ?? 0,
                targetChars: contextResult.info?.targetChars ?? 0,
                includedQAPairs: contextResult.info?.includedQAPairs ?? 0,
                totalQAPairs: contextResult.info?.totalQAPairs ?? 0,
                excludedIndices: contextResult.info?.excludedIndices ?? [],
                syspromptId: extra.promptSelection?.syspromptId ?? null,
                selectedTemplateIds: extra.promptSelection?.selectedTemplateIds ?? [],
                generationParams: extra.generationParams ?? {},
                questionId: extra.questionId,
                model: extra.model,
                provider: extra.provider,
                timestamp: extra.timestamp ?? Date.now(),
                ...(extra.finishReason !== undefined ? { finishReason: extra.finishReason } : {}),
                ...(extra.usage !== undefined ? { usage: extra.usage } : {}),
            },
        });
    } catch (e) {
        log.warn('Failed to persist last_prompt', { sessionId: sessionId?.slice(0, 8), error: e.message });
    }
}

// Классификация details провайдера (тот же контракт, что пробрасывается на фронт):
// жёсткий 400 llama.cpp → context_overflow с реальными числами токенизатора,
// остальное → server. Используется catch-ветками chat и vision.
function classifyProviderError(details) {
    const d = details && typeof details === 'object' ? details : {};
    const promptTok = typeof d.n_prompt_tokens === 'number' ? d.n_prompt_tokens : undefined;
    const nCtxTok = typeof d.n_ctx === 'number' ? d.n_ctx : undefined;
    const isOverflow = d.type === 'exceed_context_size_error' || (promptTok != null && nCtxTok != null);
    return { isOverflow, promptTok, nCtxTok };
}

// ТЗ Streaming_Reasoning: сохранение partial-сообщения при разрыве mid-stream
// или ошибке. Использует composeAssistantAnswer для маркера обрыва.
function savePartialStreamMessage(sessionId, streamState, message, model, currentAttachments, promptSelection, contextLength) {
    try {
        const { answer, reasoningSaved } = composeAssistantAnswer({
            content: streamState.fullResponse,
            reasoning: streamState.fullReasoning,
            finishReason: streamState.finishReason,
            metrics: streamState.metrics,
            contextLength
        });

        const userMsgId = sessionService.addMessage(sessionId, {
            role: 'user',
            content: message,
            model,
            questionId: streamState.questionId,
            attachmentsMeta: currentAttachments,
            syspromptId: promptSelection?.syspromptId
        });
        attachmentService.claimAttachments(
            currentAttachments.map((a) => a.fileId).filter(Boolean),
            userMsgId
        );
        sessionService.addMessage(sessionId, {
            role: 'assistant',
            content: answer,
            model,
            questionId: streamState.questionId,
            metrics: {
                ...(streamState.metrics || {}),
                ...(reasoningSaved
                    ? {
                        reasoningChars: (streamState.fullReasoning || '').length,
                        reasoningPreview: (streamState.fullReasoning || '').slice(0, 1000),
                    }
                    : {})
            },
            reasoning: streamState.fullReasoning || null
        });
        streamState.saved = true;
        log.info('Partial stream message saved', {
            sessionId: sessionId?.slice(0, 8),
            questionId: streamState.questionId,
            contentChars: (streamState.fullResponse || '').length,
            reasoningChars: (streamState.fullReasoning || '').length
        });
    } catch (e) {
        log.error('Failed to save partial stream message', { error: e.message });
    } finally {
        streamState.saved = true;
    }
}

// ============================================================
// ТЗ answer-loss-diagnostics (2026-11-12)
// ============================================================
// Инцидент: reasoning-модель (Qwen3.8) потратила 9901 токен на размышления,
// контекст (16384) кончился до видимого ответа; llama.cpp вернул
// reasoning_content с пустым content и finish_reason=length. Приложение
// читало только content → в чате и в БД — пустой ответ без единого
// объяснения («ответ не дошёл, логов нет»). Чистая функция сборки итогового
// текста ответа:
//   content есть → он и есть ответ (+ маркер обрыва при length);
//   content пуст + есть reasoning → статусный маркер + НАЧАЛО размышлений
//     (полные — в логах сервера; писать 35 КБ размышлений в messages —
//     раздувать будущие промпты [Ранее в этой сессии]);
//   оба пусты → маркер пустого ответа.
// Маркеры пишутся В content: они попадают в чат, в Copy Q&A и в БД —
// причина инцидента видна сразу и переживает F5.
export const REASONING_PREVIEW_CHARS = 1200;

export function composeAssistantAnswer({ content, reasoning, finishReason, metrics, contextLength } = {}) {
    const text = typeof content === 'string' ? content : '';
    const reasoningText = typeof reasoning === 'string' ? reasoning : '';
    const truncated = finishReason === 'length' || metrics?.truncated === true;

    // 1. Ответ есть — маркер обрыва добавляется только при length
    if (text !== '') {
        if (!truncated) return { answer: text, reasoningSaved: false };
        const note = `[Ответ оборван лимитом контекста: промпт ${metrics?.inputTokens ?? '?'} + ответ ${metrics?.outputTokens ?? '?'} из ${contextLength ?? '?'} токенов, finish_reason=length. Увеличьте --ctx-size llama-server или ограничьте длину ответа (--n-predict).]`;
        return { answer: `${text}\n\n---\n${note}`, reasoningSaved: false };
    }

    // 2. Модель «думала» и не дошла до ответа
    if (reasoningText.length > 0) {
        const preview = reasoningText.trimEnd().slice(0, REASONING_PREVIEW_CHARS);
        const moreNote = reasoningText.length > REASONING_PREVIEW_CHARS
            ? `\n…(сокращено: всего ${reasoningText.length} символов размышлений — полные в блоке Reasoning)`
            : '';
        const note = `[Ответ не сформирован] Модель потратила ${metrics?.outputTokens ?? '?'} токенов на внутренние размышления (reasoning), но контекст (${contextLength ?? '?'} токенов) закончился до начала видимого ответа.\n\nНачало размышлений:\n${preview}${moreNote}\n\n[Что делать: увеличьте --ctx-size llama-server, отключите размышления модели или ограничьте их.]`;
        return { answer: note, reasoningSaved: true };
    }

    // 3. Ноль от модели (и content, и reasoning пусты)
    const note = `[Пустой ответ модели] finish_reason=${finishReason ?? 'unknown'}, токенов ответа: ${metrics?.outputTokens ?? 0}. Подробности в логах сервера.`;
    return { answer: note, reasoningSaved: false };
}

export async function chatHandler(req, res) {
    let { message, model, sessionId, questionId, contextLength, retainPercent, includeQuestionIds, syspromptId } = req.body;

    // ТЗ Streaming_Reasoning: определение streaming по Accept header
    const isStream = req.headers.accept?.includes('text/event-stream');

    // P0.2: selectedTemplateIds — JSON array in a single FormData field
    let selectedTemplateIds = [];
    if (req.body.selectedTemplateIds) {
        try {
            const parsed = typeof req.body.selectedTemplateIds === 'string'
                ? JSON.parse(req.body.selectedTemplateIds)
                : req.body.selectedTemplateIds;
            if (Array.isArray(parsed)) selectedTemplateIds = parsed;
        } catch { /* malformed JSON → empty */ }
    }
    const promptSelection = { syspromptId: syspromptId || null, selectedTemplateIds };

    const file = req.files?.file?.[0];
    const codeFiles = req.files?.codeFiles || [];

    log.info('Received message', {
        model,
        sessionId: sessionId?.slice(0, 8),
        provider: req.providerName,
        hasFile: !!file,
        codeFiles: codeFiles.length,
        questionId,
        isStream,
        // P0.1: какие generation params пришли (пустые поля = server default).
        generationParams: Object.keys(req.body).filter((k) =>
            ['temperature', 'top_p', 'top_k', 'min_p', 'n_predict', 'presence_penalty', 'repeat_penalty'].includes(k)
        ).reduce((acc, k) => ({ ...acc, [k]: req.body[k] }), {})
    });

    // TZ-B.3: временные файлы (diskStorage, uploads/tmp) удаляются после обработки в любом исходе.
    // Это единственное разрешённое удаление — пользовательские файлы реестра не удаляются никогда.
    const tmpFilePaths = [file?.path, ...codeFiles.map((cf) => cf?.path)].filter(Boolean);

    // ТЗ Last Prompt: общий результат buildLLMContext — доступен в catch-ветках
    // (обновление meta.finishReason='error' при провале ПОСЛЕ построения контекста).
    let contextResult = null;
    let contextMessages = null;
    let chatLastPromptTs = null;

    // ТЗ Streaming_Reasoning: состояние для streaming (накопленный контент, partial save)
    let streamState = {
        fullResponse: '',
        fullReasoning: '',
        finishReason: null,
        metrics: null,
        questionId: null,
        saved: false
    };

    // ТЗ answer-loss-diagnostics (доп. изучение 2026-11-12): в логе llama.cpp
    // владельца первая задача отменялась («stop: cancel task» = разрыв
    // HTTP-соединения КЛИЕНТОМ этой задачи), а приложение обрыв со своей
    // стороны не логировало вовсе — инцидент было невозможно расследовать
    // («нет никаких логов почему»). req 'close' до отправки ответа = клиент
    // ушёл (F5, повторная отправка, смерть соединения) — теперь это видно
    // с таймкодом. 'close' у Node 18+ срабатывает и после нормального
    // завершения — фильтруем по res.writableEnded. Guard typeof: в тестах
    // req мокается плоским объектом без EventEmitter-методов.
    if (typeof req.on === 'function') {
        req.on('close', () => {
            if (!res.writableEnded) {
                log.warn('Client disconnected before the response was sent', {
                    sessionId: sessionId?.slice(0, 8),
                    questionId,
                    hasFile: !!file,
                    codeFiles: codeFiles.length,
                    isStream
                });

                // ТЗ Streaming_Reasoning: при разрыве mid-stream сохранить накопленный partial
                if (isStream && !streamState.saved && (streamState.fullResponse || streamState.fullReasoning)) {
                    savePartialStreamMessage(sessionId, streamState, message, model, currentAttachments, promptSelection, contextLength);
                }
            }
        });
    }

    // Переменная для currentAttachments (нужна в close handler)
    let currentAttachments = [];

    // ТЗ attachment-cascade: fileIds строк реестра, созданных ЭТОЙ отправкой (RESEARCH).
    // PROJECT-ветка строки не создаёт (reference — пул сессии): claim/cleanup к ней неприменимы.
    let sentFileIds = [];
    // ТЗ send-error-persist (№3): имена вложений провальной отправки — плашка
    // показывает, с какими файлами отправка не прошла (сами файлы не переживают F5).
    let sentFileNames = [];

    try {
        // === ТЗ adaptive-context-budget (№4): кап на длину message —
        // мгновенный 400 до URL-обработки/реестра. Валидация без persist:
        // строки реестра ещё не созданы, вопрос фронт всегда откатывает в
        // поле ввода (семейство прочих 400-валидаций handler'а).
        if (typeof message === 'string' && message.length > MAX_MESSAGE_CHARS) {
            log.warn('Message exceeds cap, rejecting', {
                length: message.length,
                max: MAX_MESSAGE_CHARS,
                sessionId: sessionId?.slice(0, 8)
            });
            return res.status(400).json({
                error: `Message is too long: ${message.length} chars, limit is ${MAX_MESSAGE_CHARS}. Trim the input or move part of it into an attached file.`,
                code: 'message_too_long',
                messageLength: message.length,
                maxMessageChars: MAX_MESSAGE_CHARS
            });
        }

        // TZ-B.1: при diskStorage у файлов нет буфера — восстанавливаем из файла на диске.
        if (file?.path) file.buffer = await fs.promises.readFile(file.path);
        for (const cf of codeFiles) {
            if (cf?.path) cf.buffer = await fs.promises.readFile(cf.path);
        }

        // === Валидация динамических generation params (P0.1) ===
        // Контракт: «не прислано — не передаём» — absent/'' поля просто не
        // уходят в провайдера. Валидация ДО URL-обработки/реестра (семейство
        // прочих 400-валидаций handler'а, без persist — строки реестра ещё не
        // созданы, вопрос фронт откатывает в поле ввода).
        const genParamsResult = parseGenerationParams(req.body);
        if (!genParamsResult.ok) {
            const { field, value, min, max, message: paramError } = genParamsResult.error;
            log.warn('Invalid generation params, rejecting', { field, value, sessionId: sessionId?.slice(0, 8) });
            return res.status(400).json({
                error: paramError,
                code: 'invalid_generation_param',
                field,
                value,
                min,
                max
            });
        }
        const generationParams = genParamsResult.params;

        // === Обработка URL ===
        const { processedText } = await processUrlsFromText(message);
        message = processedText;

        // === Валидация ===
        if (!model) {
            return res.status(400).json({ error: 'Model not specified' });
        }

        const modelType = req.provider.detectModelType(model);
        if (modelType === 'embedding') {
            return res.status(400).json({ error: 'Embedding models cannot generate text responses' });
        }

        if (!sessionId) {
            return res.status(400).json({ error: 'sessionId is required' });
        }

        const session = sessionService.getSession(sessionId);
        if (!session) {
            return res.status(404).json({ error: 'Session not found' });
        }

        // === Режим сессии (ТЗ Project mode A §3.8): legacy 'chat' трактуется как research ===
        const mode = session.mode === 'project' ? 'project' : 'research';

        // PROJECT: multipart-файлы не поддерживаются — только reference через attach
        // (§10.1: явная ошибка лучше тихого игнора; картинки — RESEARCH-only в этом ТЗ)
        if (mode === 'project' && (file || codeFiles.length > 0)) {
            return res.status(400).json({ error: 'Use /api/projects/:id/attach for files in Project mode' });
        }

        // === Классификация вложений ===
        const isImage = file && isImageFile(file.mimetype);
        if (isImage && modelType !== 'vision') {
            return res.status(400).json({ error: 'Images require vision models (llama3.2-vision, llava, gemma3, etc.)' });
        }

        // === Шаг 1. Все вложения — в единый реестр attachments ===
        // PROJECT: currentAttachments — текущий пул reference сессии (attach);
        // attachments_meta сообщения — снимок на момент отправки (§3.8.4).
        currentAttachments = [];
        if (mode === 'project') {
            const refs = attachmentService.listSessionAttachments(sessionId, 'reference');
            for (const r of refs) {
                currentAttachments.push({
                    fileId: r.id,
                    name: r.filename,
                    size: r.file_size,
                    kind: 'reference',
                    language: r.language
                });
            }
        } else {
            try {
                if (isImage) {
                    const meta = await attachmentService.addImageAttachment({
                        sessionId,
                        questionId: questionId || `q_${Date.now()}`,
                        buffer: file.buffer,
                        originalName: file.originalname,
                        mimetype: file.mimetype,
                    });
                    currentAttachments.push(meta);
                } else if (file) {
                    const { results, errors } = await attachmentService.extractFiles([file.path], sessionId, 'document');
                    if (errors.length > 0) log.warn('Document extraction errors', { errors });
                    for (const r of results) currentAttachments.push({ fileId: r.fileId, name: r.name, size: r.size, type: r.type, kind: r.kind });
                }
                for (const cf of codeFiles) {
                    if (!cf?.path) continue;
                    const { results, errors } = await attachmentService.extractFiles([cf.path], sessionId, 'code');
                    if (errors.length > 0) log.warn('Code extraction errors', { errors });
                    for (const r of results) currentAttachments.push({ fileId: r.fileId, name: r.name, size: r.size, type: r.type, kind: r.kind });
                }
            } catch (error) {
                log.error('Attachment save error', { error: error.message });
                return res.status(500).json({ error: 'Failed to save attachments' });
            }

            // ТЗ attachment-cascade: claim/cleanup касаются только строк, созданных этой
            // отправкой; PROJECT-reference — пул сессии (message_id всегда NULL).
            sentFileIds = currentAttachments.map((a) => a.fileId).filter(Boolean);
            sentFileNames = currentAttachments.map((a) => a.name).filter(Boolean);
        }

        // === Шаг 2. Контекст-конфиг — общий для chat и vision веток ===
        contextLength = parseInt(contextLength, 10) || 65536;

        const config = getContextConfig(sessionId);
        let rp = parseInt(retainPercent, 10);
        retainPercent = (isNaN(rp) ? (config.retainPercent ?? 80) : rp);

        // Дополнительная защита от некорректных значений
        retainPercent = Math.min(Math.max(retainPercent, 10), 100);

        let parsedIncludeIds = null;
        if (includeQuestionIds) {
            try {
                parsedIncludeIds = typeof includeQuestionIds === 'string'
                    ? JSON.parse(includeQuestionIds)
                    : includeQuestionIds;
            } catch (e) {
                log.warn('Failed to parse includeQuestionIds', e);
            }
        }

        log.info('📤 IncludeQuestionIds parsed', {
            hasIds: !!parsedIncludeIds,
            count: parsedIncludeIds?.length || 0,
            ids: parsedIncludeIds
        });

        // === Vision-ветка (есть картинка) — единая архитектура buildLLMContext ===
        // До ТЗ one-system: [{ role:'user', content, images }] — без system и истории
        // (регрессия: sysprompt не применялся, файлы/история терялись).
        if (isImage) {
            const imageMeta = currentAttachments.find((a) => a.kind === 'image');
            const base64Image = file.buffer.toString('base64');
            const visionQuestionId = questionId || `q_${Date.now()}`;

            try {
                log.info('Sending image to vision model', { model });

                const contextResult = await sessionService.buildContext(
                    sessionId,
                    currentAttachments,
                    contextLength,
                    retainPercent,
                    parsedIncludeIds,
                    mode,
                    promptSelection
                );

                // system + [Материалы]? + [Ранее]? + history + user[Вопрос] с images;
                // картинка НЕ попадает в [Материалы] (фильтр kind != 'image' в contextBuilder).
                const contextMessages = [
                    ...contextResult.conversation,
                    {
                        role: 'user',
                        content: `[Вопрос]\n${message || 'What is in this image?'}`,
                        images: [base64Image],
                    },
                ];

                // ТЗ Last Prompt: сохранить финальный промпт ДО provider.chat
                // (провал провайдера не стирает «что ушло в модель»).
                const visionLastPromptTs = Date.now();
                persistLastPrompt(sessionId, contextResult, contextMessages, {
                    mode,
                    currentAttachments,
                    promptSelection,
                    generationParams,
                    questionId: visionQuestionId,
                    model,
                    provider: req.providerName,
                    timestamp: visionLastPromptTs,
                });

                const result = await req.provider.chat({
                    model,
                    messages: contextMessages,
                    stream: false,
                    // P0.1: динамические generation params (best effort на vision-ветке).
                    generationParams
                });

                const userMsgId = sessionService.addMessage(sessionId, {
                    role: 'user',
                    content: message || 'What is in this image?',
                    model,
                    questionId: visionQuestionId,
                    attachmentsMeta: currentAttachments,
                    syspromptId: promptSelection.syspromptId
                });
                // ТЗ attachment-cascade: строки реестра принадлежат сообщению —
                // удаление Q&A чистит их каскадом БД (файлы на диске остаются — File Manager).
                attachmentService.claimAttachments(sentFileIds, userMsgId);
                sessionService.addMessage(sessionId, {
                    role: 'assistant',
                    content: result.response,
                    model,
                    questionId: visionQuestionId,
                    metrics: result.metrics,
                    // ТЗ Streaming_Reasoning: сохраняем reasoning если провайдер вернул
                    reasoning: result.reasoning || null
                });

                // ТЗ send-error-persist (№3): успешная отправка гасит персистентную плашку.
                clearSendErrorSafe(sessionId);

                // ТЗ Last Prompt: обновить meta (finishReason/usage), timestamp — отправки.
                persistLastPrompt(sessionId, contextResult, contextMessages, {
                    mode,
                    currentAttachments,
                    promptSelection,
                    generationParams,
                    questionId: visionQuestionId,
                    model,
                    provider: req.providerName,
                    timestamp: visionLastPromptTs,
                    finishReason: result.finishReason ?? null,
                    usage: {
                        inputTokens: result.metrics?.inputTokens ?? null,
                        outputTokens: result.metrics?.outputTokens ?? null,
                    },
                });

                return res.json({
                    response: result.response,
                    model,
                    metrics: result.metrics,
                    questionId: visionQuestionId,
                    imageData: imageMeta ? {
                        thumbnailUrl: imageMeta.thumbnailUrl,
                        fullUrl: imageMeta.fullUrl,
                        filename: imageMeta.name,
                    } : undefined,
                    attachmentsMeta: currentAttachments,
                });
            } catch (error) {
                log.error('Vision model error', { error: error.message, details: error.details });
                // ТЗ attachment-cascade: проваленная отправка не оставляет строк в реестре
                attachmentService.deleteUnclaimedAttachments(sentFileIds);
                // ТЗ send-error-persist (№3): плашка последней провальной отправки —
                // переживает F5 (провальная vision-отправка тоже не пишет в messages).
                const { isOverflow, promptTok, nCtxTok } = classifyProviderError(error.details);
                persistSendError(sessionId, {
                    kind: isOverflow ? 'context_overflow' : 'server',
                    providerName: req.providerName,
                    failedText: message || '',
                    fileNames: sentFileNames,
                    ...(isOverflow ? { nPromptTokens: promptTok, nCtxTokens: nCtxTok } : {}),
                    message: error.message,
                });
                // ТЗ context-overflow-ux: details провайдера (n_prompt_tokens/n_ctx/type
                // из тела 400 llama.cpp) — верхним уровнем, баннер фронта покажет числа.
                return res.status(500).json({
                    error: error.message || 'Vision model connection failed',
                    ...(error.details && typeof error.details === 'object' ? error.details : {})
                });
            }
        }

        // === Обычный chat (без картинки) ===
        try {

            contextResult = await sessionService.buildContext(
                sessionId,
                currentAttachments,
                contextLength,
                retainPercent,
                parsedIncludeIds,
                mode,
                promptSelection
            );

            // ТЗ one-system: последнее user-сообщение — [Вопрос] с чистым текстом
            // (файлы не инлайнятся — они в [Материалы] через реестр)
            contextMessages = [...contextResult.conversation, { role: 'user', content: `[Вопрос]\n${message}` }];

            // ТЗ Last Prompt: сохранить финальный промпт ДО provider.chat
            // (пре-флайт/провал провайдера не стирают «что ушло в модель»).
            chatLastPromptTs = Date.now();
            persistLastPrompt(sessionId, contextResult, contextMessages, {
                mode,
                currentAttachments,
                promptSelection,
                generationParams,
                questionId: questionId || `q_${Date.now()}`,
                model,
                provider: req.providerName,
                timestamp: chatLastPromptTs,
            });

            log.info('Context built', {
                contextSize: contextResult.contextSize,
                retainPercent: contextResult.retainPercent,
                fixedChars: contextResult.info?.fixedChars ?? 0,
                totalQAPairs: contextResult.info?.totalQAPairs ?? 0,
                includedQAPairs: contextResult.info?.includedQAPairs ?? 0,
                removedQAPairs: contextResult.info?.removedQAPairs ?? 0,
                excludedIndices: contextResult.info?.excludedIndices ?? []
            });

            // ТЗ context-overflow-ux (№1) + adaptive-context-budget (№3): пре-флайт
            // ДО вызова LLM. filesContext ([Материалы]) бюджетом НЕ обрезается —
            // fixedChars может быть >> maxChars (большой документ уходит в промпт
            // целиком; в RESEARCH — в каждый запрос), история при этом зажимается
            // в 0, и llama.cpp отвечает 400 exceed_context_size_error уже после
            // дорогостоящей обработки вложений. Оценка — не константная chars/4,
            // а ИЗМЕРЕННАЯ плотность этого хода (info.charsPerToken из
            // buildLLMContext; у моков без поля — фолбэк 4): на кириллице оценка
            // совпадает с реальностью в разы точнее и ловит переполнение раньше.
            // Vision-ветку не трогаем: base64-картинку токенизирует mmproj,
            // char-плотность неприменима.
            const PROMPT_OVERHEAD_CHARS = 64; // [Ранее в этой сессии] + обвязка шаблона
            const questionChars = ('[Вопрос]\n' + (message || '')).length;
            // Числитель оценки — он же promptChars assistant-метрики этого хода (№3):
            // следующая посылка этой сессии измерит плотность как promptChars/inputTokens.
            const promptChars = contextResult.info.fixedChars +
                contextResult.info.actualHistoryChars + questionChars + PROMPT_OVERHEAD_CHARS;
            const charsPerToken = Number.isFinite(contextResult.info?.charsPerToken)
                ? contextResult.info.charsPerToken : 4;
            const estimatedPromptTokens = Math.ceil(promptChars / charsPerToken);
            if (Number.isFinite(contextLength) && estimatedPromptTokens > contextLength) {
                log.warn('Pre-flight: prompt exceeds context, rejecting before LLM call', {
                    estimatedPromptTokens,
                    contextLength,
                    fixedChars: contextResult.info.fixedChars,
                    historyChars: contextResult.info.actualHistoryChars
                });
                attachmentService.deleteUnclaimedAttachments(sentFileIds);
                // ТЗ send-error-persist (№3): пре-флайт-провал — персистентная плашка
                // (после F5 сессия не выглядит «чистой», вопрос восстанавливается).
                persistSendError(sessionId, {
                    kind: 'context_overflow',
                    providerName: req.providerName,
                    failedText: message,
                    fileNames: sentFileNames,
                    estimatedTokens: estimatedPromptTokens,
                    contextLength,
                });
                return res.status(400).json({
                    error: `Prompt (~${estimatedPromptTokens} tokens) exceeds the context size (${contextLength} tokens)`,
                    code: 'context_overflow',
                    estimatedTokens: estimatedPromptTokens,
                    contextLength
                });
            }

            const totalQAPairs = contextResult.info?.totalQAPairs ?? 0;
            const isManualMode = parsedIncludeIds && parsedIncludeIds.length < totalQAPairs;

            // ТЗ Streaming_Reasoning: ветка streaming vs non-streaming
            if (isStream) {
                // Установка SSE-заголовков
                res.writeHead(200, {
                    'Content-Type': 'text/event-stream',
                    'Cache-Control': 'no-cache',
                    'Connection': 'keep-alive',
                    'X-Accel-Buffering': 'no'
                });

                const finalQuestionId = questionId || `q_${Date.now()}`;
                streamState.questionId = finalQuestionId;

                const onToken = (type, delta) => {
                    if (type === 'token') {
                        streamState.fullResponse += delta;
                        if (!res.writableEnded) {
                            res.write(`data: ${JSON.stringify({ type: 'token', delta })}\n\n`);
                        }
                    } else if (type === 'reasoning') {
                        streamState.fullReasoning += delta;
                        if (!res.writableEnded) {
                            res.write(`data: ${JSON.stringify({ type: 'reasoning', delta })}\n\n`);
                        }
                    }
                };

                const result = await req.provider.chat({
                    model,
                    messages: contextMessages,
                    stream: true,
                    cache_prompt: !isManualMode,
                    n_keep: isManualMode ? 0 : undefined,
                    generationParams,
                    onToken
                });

                // ТЗ answer-loss-diagnostics: честная фиксация исхода хода в логе
                log.info('LLM response received (stream)', {
                    finishReason: result.finishReason ?? null,
                    truncated: result.metrics?.truncated === true,
                    contentChars: (result.response || '').length,
                    reasoningChars: (result.reasoning || '').length,
                    inputTokens: result.metrics?.inputTokens ?? null,
                    outputTokens: result.metrics?.outputTokens ?? null
                });

                const { answer, reasoningSaved } = composeAssistantAnswer({
                    content: result.response,
                    reasoning: result.reasoning,
                    finishReason: result.finishReason,
                    metrics: result.metrics,
                    contextLength
                });

                const userMsgId = sessionService.addMessage(sessionId, {
                    role: 'user',
                    content: message,
                    model,
                    questionId: finalQuestionId,
                    attachmentsMeta: currentAttachments,
                    syspromptId: promptSelection.syspromptId
                });
                attachmentService.claimAttachments(sentFileIds, userMsgId);
                sessionService.addMessage(sessionId, {
                    role: 'assistant',
                    content: answer,
                    model,
                    questionId: finalQuestionId,
                    metrics: {
                        ...(result.metrics || {}),
                        promptChars,
                        ...(reasoningSaved
                            ? {
                                reasoningChars: (result.reasoning || '').length,
                                reasoningPreview: (result.reasoning || '').slice(0, 1000),
                            }
                            : {})
                    },
                    // ТЗ Streaming_Reasoning: полный reasoning в БД
                    reasoning: result.reasoning || null
                });

                // ТЗ send-error-persist (№3): успешная отправка гасит персистентную плашку.
                clearSendErrorSafe(sessionId);
                streamState.saved = true;

                // ТЗ Last Prompt: обновить meta (finishReason/usage), timestamp — отправки.
                persistLastPrompt(sessionId, contextResult, contextMessages, {
                    mode,
                    currentAttachments,
                    promptSelection,
                    generationParams,
                    questionId: finalQuestionId,
                    model,
                    provider: req.providerName,
                    timestamp: chatLastPromptTs,
                    finishReason: result.finishReason ?? null,
                    usage: {
                        inputTokens: result.metrics?.inputTokens ?? null,
                        outputTokens: result.metrics?.outputTokens ?? null,
                    },
                });

                // Отправка done-чанка
                res.write(`data: ${JSON.stringify({
                    type: 'done',
                    metrics: result.metrics,
                    finishReason: result.finishReason,
                    questionId: finalQuestionId,
                    excludedIndices: contextResult.info.excludedIndices || [],
                    contextInfo: {
                        contextSize: contextResult.contextSize,
                        fixedChars: contextResult.info.fixedChars,
                        actualHistoryChars: contextResult.info.actualHistoryChars,
                        totalChars: contextResult.info.fixedChars + contextResult.info.actualHistoryChars,
                        targetChars: contextResult.info.targetChars,
                        includedQAPairs: contextResult.info.includedQAPairs,
                        totalQAPairs: contextResult.info.totalQAPairs,
                        mode: contextResult.info.mode,
                        filesAttached: currentAttachments.length,
                        filesMissing: contextResult.info.filesMissing || [],
                        filesTooLarge: contextResult.info.filesTooLarge || []
                    }
                })}\n\n`);
                res.end();
            } else {
                // Non-streaming (как раньше)
                const result = await req.provider.chat({
                    model,
                    messages: contextMessages,
                    stream: false,
                    cache_prompt: !isManualMode,
                    n_keep: isManualMode ? 0 : undefined,
                    generationParams
                });

                // ТЗ answer-loss-diagnostics: честная фиксация исхода хода в логе
                log.info('LLM response received', {
                    finishReason: result.finishReason ?? null,
                    truncated: result.metrics?.truncated === true,
                    contentChars: (result.response || '').length,
                    reasoningChars: (result.reasoning || '').length,
                    inputTokens: result.metrics?.inputTokens ?? null,
                    outputTokens: result.metrics?.outputTokens ?? null
                });

                const { answer, reasoningSaved } = composeAssistantAnswer({
                    content: result.response,
                    reasoning: result.reasoning,
                    finishReason: result.finishReason,
                    metrics: result.metrics,
                    contextLength
                });

                const finalQuestionId = questionId || `q_${Date.now()}`;
                const userMsgId = sessionService.addMessage(sessionId, {
                    role: 'user',
                    content: message,
                    model,
                    questionId: finalQuestionId,
                    attachmentsMeta: currentAttachments,
                    syspromptId: promptSelection.syspromptId
                });
                // ТЗ attachment-cascade: строки реестра принадлежат сообщению (см. vision-ветку)
                attachmentService.claimAttachments(sentFileIds, userMsgId);
                sessionService.addMessage(sessionId, {
                    role: 'assistant',
                    content: answer,
                    model,
                    questionId: finalQuestionId,
                    // ТЗ adaptive-context-budget (№3): promptChars — символы промпта
                    // ЭТОГО хода; вместе с inputTokens (полный промпт, см.
                    // metricsService) — измеренная плотность следующего хода.
                    // Vision-ветка promptChars не пишет (mmproj, char-плотность неприменима).
                    // ТЗ answer-loss-diagnostics: при reasoning-only ходе в метрики
                    // пишутся reasoningChars/reasoningPreview (диагностика в Copy Q&A).
                    metrics: {
                        ...(result.metrics || {}),
                        promptChars,
                        ...(reasoningSaved
                            ? {
                                reasoningChars: (result.reasoning || '').length,
                                reasoningPreview: (result.reasoning || '').slice(0, 1000),
                            }
                            : {})
                    },
                    // ТЗ Streaming_Reasoning: полный reasoning в БД
                    reasoning: result.reasoning || null
                });

                // ТЗ send-error-persist (№3): успешная отправка гасит персистентную плашку.
                clearSendErrorSafe(sessionId);

                // ТЗ Last Prompt: обновить meta (finishReason/usage), timestamp — отправки.
                persistLastPrompt(sessionId, contextResult, contextMessages, {
                    mode,
                    currentAttachments,
                    promptSelection,
                    generationParams,
                    questionId: finalQuestionId,
                    model,
                    provider: req.providerName,
                    timestamp: chatLastPromptTs,
                    finishReason: result.finishReason ?? null,
                    usage: {
                        inputTokens: result.metrics?.inputTokens ?? null,
                        outputTokens: result.metrics?.outputTokens ?? null,
                    },
                });

                res.json({
                    response: answer,
                    model,
                    metrics: result.metrics,
                    questionId: finalQuestionId,
                    attachmentsMeta: currentAttachments,
                    excludedIndices: contextResult.info.excludedIndices || [],
                    contextInfo: {
                        contextSize: contextResult.contextSize,
                        fixedChars: contextResult.info.fixedChars,
                        actualHistoryChars: contextResult.info.actualHistoryChars,
                        totalChars: contextResult.info.fixedChars + contextResult.info.actualHistoryChars,
                        targetChars: contextResult.info.targetChars,
                        includedQAPairs: contextResult.info.includedQAPairs,
                        totalQAPairs: contextResult.info.totalQAPairs,
                        // ТЗ Project mode A (§3.8.6): новые поля — опциональны для фронта
                        mode: contextResult.info.mode,
                        filesAttached: currentAttachments.length,
                        filesMissing: contextResult.info.filesMissing || [],
                        filesTooLarge: contextResult.info.filesTooLarge || []
                    }
                });
            }
        } catch (error) {
            log.error('Chat error', { error: error.message, code: error.code, details: error.details, isStream });

            // ТЗ Last Prompt: провал ПОСЛЕ buildLLMContext — обновить meta (finishReason='error').
            // last_prompt сохранён (до provider.chat) — пользователь видит, ЧТО ушло.
            if (isStream) {
                persistLastPrompt(sessionId, contextResult, contextMessages, {
                    mode,
                    currentAttachments,
                    promptSelection,
                    generationParams,
                    questionId: streamState.questionId,
                    model,
                    provider: req.providerName,
                    timestamp: chatLastPromptTs,
                    finishReason: 'error',
                });
            }

            // ТЗ Streaming_Reasoning: при ошибке mid-stream — отправить error-чанк и сохранить partial
            if (isStream && !streamState.saved) {
                // Сохранить накопленный partial (если есть)
                if (streamState.fullResponse || streamState.fullReasoning) {
                    savePartialStreamMessage(sessionId, streamState, message, model, currentAttachments, promptSelection, contextLength);
                }

                // Отправить error-чанк (без done)
                if (!res.writableEnded) {
                    res.write(`data: ${JSON.stringify({
                        type: 'error',
                        error: error.message || 'Connection failed',
                        ...(error.details && typeof error.details === 'object' ? error.details : {})
                    })}\n\n`);
                    res.end();
                }
            } else if (isStream) {
                // Streaming, но partial уже сохранён или нет контента — просто завершить
                if (!res.writableEnded) {
                    res.write(`data: ${JSON.stringify({
                        type: 'error',
                        error: error.message || 'Connection failed',
                        ...(error.details && typeof error.details === 'object' ? error.details : {})
                    })}\n\n`);
                    res.end();
                }
            } else {
                // Non-streaming (как раньше)
                // ТЗ attachment-cascade: проваленная отправка не оставляет строк в реестре
                attachmentService.deleteUnclaimedAttachments(sentFileIds);
                // ТЗ send-error-persist (№3): плашка последней провальной отправки —
                // переживает F5 (в messages ничего не пишется, вопрос был optimistic).
                const { isOverflow, promptTok, nCtxTok } = classifyProviderError(error.details);
                persistSendError(sessionId, {
                    kind: isOverflow ? 'context_overflow' : 'server',
                    providerName: req.providerName,
                    failedText: message,
                    fileNames: sentFileNames,
                    ...(isOverflow ? { nPromptTokens: promptTok, nCtxTokens: nCtxTok } : {}),
                    message: error.message,
                });
                // ТЗ context-overflow-ux: details провайдера (n_prompt_tokens/n_ctx/type
                // из тела 400 llama.cpp) — верхним уровнем, баннер фронта покажет числа.
                res.status(500).json({
                    error: error.message || 'Connection failed',
                    ...(error.details && typeof error.details === 'object' ? error.details : {})
                });
            }
        }
    } catch (error) {
        log.error('Error processing URLs', { error: error.message, isStream });

        // ТЗ Streaming_Reasoning: при ошибке до начала streaming — отправить error-чанк
        if (isStream && !streamState.saved) {
            if (!res.writableEnded) {
                res.write(`data: ${JSON.stringify({
                    type: 'error',
                    error: error.message || 'Failed to process message'
                })}\n\n`);
                res.end();
            }
        } else {
            // Non-streaming (как раньше)
            // ТЗ attachment-cascade: реестр не переживает проваленную отправку
            // (ветка context-config вне inner-try — строки уже вставлены)
            attachmentService.deleteUnclaimedAttachments(sentFileIds);
            // ТЗ send-error-persist (№3): провал до веток chat/vision — тоже плашка
            // (message на этом этапе ещё исходный текст запроса).
            persistSendError(sessionId, {
                kind: 'server',
                providerName: req.providerName,
                failedText: message || '',
                fileNames: sentFileNames,
                message: error.message,
            });
            res.status(500).json({ error: 'Failed to process message' });
        }
    } finally {
        // TZ-B.3: cleanup временных файлов — сама директория uploads/tmp сохраняется
        await Promise.all(tmpFilePaths.map((p) => fs.promises.unlink(p).catch(() => {})));
    }
}
