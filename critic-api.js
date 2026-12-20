/**
 * 故事导演 · 独立审稿模型连接层
 *
 * 借鉴 SillyTavern-Auto-Rewrite-Studio 的 aux-api 设计，提供三种可选连接：
 *   1. oracle              —— 复用「故事神谕」（默认，零配置）
 *   2. connection_profile  —— 使用酒馆原生 Connection Profile（ConnectionManagerRequestService）
 *   3. custom_openai       —— 独立 OpenAI 兼容端点（经酒馆后端代理发送，支持拉取模型与流式输出）
 */

const ST_GENERATE_URL = '/api/backends/chat-completions/generate';
const ST_STATUS_URL = '/api/backends/chat-completions/status';
const DEFAULT_TIMEOUT_SEC = 120;
const MIN_CRITIC_MAX_TOKENS = 4096;

export const CRITIC_API_MODES = Object.freeze({
    oracle: '复用故事神谕（默认）',
    connection_profile: '酒馆连接配置（Connection Profile）',
    custom_openai: '独立 OpenAI 兼容 API',
});

export class CriticApiError extends Error {
    constructor(message, status = undefined) {
        super(message);
        this.name = 'CriticApiError';
        this.status = status;
    }
}

export function normalizeCriticApiConfig(raw) {
    const src = raw && typeof raw === 'object' ? raw : {};
    const custom = src.customApi && typeof src.customApi === 'object' ? src.customApi : {};
    const mode = Object.prototype.hasOwnProperty.call(CRITIC_API_MODES, src.mode) ? src.mode : 'oracle';
    const maxTokNum = Number(src.maxTokens);
    const timeoutNum = Number(src.timeoutSec);
    const tempRaw = src.temperature;
    const tempNum = (tempRaw === '' || tempRaw === null || tempRaw === undefined) ? NaN : Number(tempRaw);
    return {
        mode,
        profileId: String(src.profileId ?? '').trim(),
        customApi: {
            url: String(custom.url ?? '').trim(),
            key: String(custom.key ?? '').trim(),
            model: String(custom.model ?? '').trim(),
            stream: custom.stream !== false,
            reasoningEffort: String(custom.reasoningEffort ?? '').trim(),
        },
        temperature: Number.isFinite(tempNum) ? Math.max(0, Math.min(2, tempNum)) : '',
        maxTokens: Number.isFinite(maxTokNum) && maxTokNum > 0
            ? Math.max(512, Math.min(32768, Math.round(maxTokNum)))
            : MIN_CRITIC_MAX_TOKENS,
        timeoutSec: Number.isFinite(timeoutNum) && timeoutNum > 0
            ? Math.max(10, Math.min(600, Math.round(timeoutNum)))
            : DEFAULT_TIMEOUT_SEC,
        customSystemPrompt: String(src.customSystemPrompt ?? ''),
    };
}

export function normalizeBaseUrl(url) {
    const u = String(url ?? '').trim().replace(/\/+$/, '');
    if (!u) return '';
    if (/\/chat\/completions$/i.test(u)) return u.replace(/\/chat\/completions$/i, '');
    if (/\/models$/i.test(u)) return u.replace(/\/models$/i, '');
    if (/^https?:\/\/[^/?#]+$/i.test(u)) return `${u}/v1`;
    return u;
}

function alternateBaseUrl(url) {
    return /\/v1$/i.test(url) ? url.replace(/\/v1$/i, '') : `${url}/v1`;
}

export function extractModelIdsFromResponse(data) {
    const rawList = Array.isArray(data?.data)
        ? data.data
        : Array.isArray(data?.models)
            ? data.models
            : Array.isArray(data)
                ? data
                : [];
    const seen = new Set();
    const ids = [];
    for (const item of rawList) {
        const id = typeof item === 'string'
            ? item.trim()
            : String(item?.id || item?.name || '').trim();
        if (!id || seen.has(id)) continue;
        seen.add(id);
        ids.push(id);
    }
    ids.sort((a, b) => a.localeCompare(b));
    return ids;
}

export function listConnectionProfiles(getContext = () => globalThis.SillyTavern?.getContext?.()) {
    const ctx = getContext?.();
    const profiles = ctx?.extensionSettings?.connectionManager?.profiles;
    if (!Array.isArray(profiles)) return [];
    return profiles
        .filter((p) => p && typeof p.id === 'string' && p.id.trim())
        .map((p) => ({
            id: p.id,
            name: String(p.name || p.id),
            api: String(p.api || ''),
            model: String(p.model || ''),
            mode: String(p.mode || ''),
        }))
        .sort((a, b) => a.name.localeCompare(b.name, 'zh-CN'));
}

export function describeCriticApiConfig(raw, getContext = () => globalThis.SillyTavern?.getContext?.()) {
    const cfg = normalizeCriticApiConfig(raw);
    if (cfg.mode === 'oracle') return '复用故事神谕';
    if (cfg.mode === 'custom_openai') {
        if (cfg.customApi.model) return `独立 API · ${cfg.customApi.model}`;
        if (cfg.customApi.url) return '独立 API（未填模型名）';
        return '独立 API（未配置）';
    }
    const profiles = listConnectionProfiles(getContext);
    const hit = profiles.find((p) => p.id === cfg.profileId);
    if (hit) return `连接配置 · ${hit.name}${hit.model ? ` (${hit.model})` : ''}`;
    return cfg.profileId ? '连接配置（已失效，请重选）' : '连接配置（未选择）';
}

export function extractTextFromResponse(data) {
    if (typeof data === 'string') return data.trim();
    if (!data || typeof data !== 'object') return '';
    if (typeof data.content === 'string') return data.content.trim();
    if (typeof data.text === 'string') return data.text.trim();

    const choice = data.choices?.[0];
    if (choice) {
        if (typeof choice.message?.content === 'string') return choice.message.content.trim();
        if (Array.isArray(choice.message?.content)) {
            const joined = choice.message.content
                .map((part) => (typeof part === 'string' ? part : part?.text ?? ''))
                .join('');
            if (joined.trim()) return joined.trim();
        }
        if (typeof choice.text === 'string') return choice.text.trim();
    }

    if (Array.isArray(data.content)) {
        const joined = data.content.map((c) => c?.text ?? '').join('');
        if (joined.trim()) return joined.trim();
    }

    return '';
}

function extractDeltaText(json) {
    const choice = json?.choices?.[0];
    const candidates = [
        choice?.delta?.content,
        choice?.message?.content,
        choice?.text,
        json?.delta?.text,
    ];
    for (const candidate of candidates) {
        if (typeof candidate === 'string' && candidate) return candidate;
        if (Array.isArray(candidate)) {
            const joined = candidate.map((part) => (typeof part === 'string' ? part : part?.text ?? '')).join('');
            if (joined) return joined;
        }
    }
    return '';
}

function formatApiErrorMessage(errObj, fallback) {
    if (typeof errObj === 'string' && errObj.trim()) return errObj.trim();
    if (errObj && typeof errObj === 'object' && typeof errObj.message === 'string' && errObj.message.trim()) {
        return errObj.message.trim();
    }
    return fallback;
}

export async function readSseStream(resp, onDelta) {
    const contentType = String(resp.headers?.get?.('content-type') || '').toLowerCase();
    if (contentType.includes('application/json')) {
        const data = await resp.json().catch(() => null);
        if (data?.error) throw new CriticApiError(formatApiErrorMessage(data.error, '审稿模型返回错误'));
        return extractTextFromResponse(data);
    }

    const reader = resp.body?.getReader?.();
    if (!reader) {
        const data = await resp.json().catch(() => null);
        if (data?.error) throw new CriticApiError(formatApiErrorMessage(data.error, '审稿模型返回错误'));
        return extractTextFromResponse(data);
    }

    const decoder = new TextDecoder();
    let buf = '';
    let out = '';
    let sawDataLine = false;
    let rawFallback = '';

    const handleLine = (line) => {
        const trimmed = line.trim();
        if (!trimmed || !trimmed.startsWith('data:')) return;
        sawDataLine = true;
        const payload = trimmed.slice(5).trim();
        if (payload === '[DONE]') return;
        let json;
        try {
            json = JSON.parse(payload);
        } catch {
            return;
        }
        if (json?.error) throw new CriticApiError(formatApiErrorMessage(json.error, '审稿模型流式返回错误'));
        const delta = extractDeltaText(json);
        if (delta) {
            out += delta;
            try { onDelta?.(out, delta); } catch { /* ignore listener error */ }
        }
    };

    let finished = false;
    try {
        for (;;) {
            const { done, value } = await reader.read();
            if (done) break;
            const decoded = decoder.decode(value, { stream: true });
            if (!sawDataLine && rawFallback.length < 32768) rawFallback += decoded;
            buf += decoded;
            const lines = buf.split('\n');
            buf = lines.pop() ?? '';
            for (const line of lines) handleLine(line);
        }
        const tail = decoder.decode();
        if (!sawDataLine && rawFallback.length < 32768) rawFallback += tail;
        buf += tail;
        if (buf) {
            for (const line of buf.split('\n')) handleLine(line);
        }
        finished = true;
    } finally {
        if (!finished) reader.cancel?.().catch(() => {});
    }

    if (!out.trim() && !sawDataLine && rawFallback.trim()) {
        let parsed = null;
        try { parsed = JSON.parse(rawFallback.trim()); } catch { parsed = null; }
        if (parsed?.error) throw new CriticApiError(formatApiErrorMessage(parsed.error, '审稿模型返回错误'));
        const fallbackText = extractTextFromResponse(parsed);
        if (fallbackText) return fallbackText;
    }

    return out.trim();
}

export function buildCustomProxyBody(customApi, messages, stream, { maxTokens = MIN_CRITIC_MAX_TOKENS, temperature = '' } = {}) {
    const reverseProxy = normalizeBaseUrl(customApi?.url);
    const effort = String(customApi?.reasoningEffort || '').trim();
    const apiKey = String(customApi?.key || '').trim();
    const hasTemp = temperature !== '' && temperature != null && Number.isFinite(Number(temperature));
    const maxTokNum = Number(maxTokens);
    const common = {
        model: String(customApi?.model || '').trim(),
        messages,
        temperature: hasTemp ? Number(temperature) : 0.4,
        max_tokens: Number.isFinite(maxTokNum) && maxTokNum > 0 ? Math.floor(maxTokNum) : MIN_CRITIC_MAX_TOKENS,
        stream: Boolean(stream),
    };
    if (effort) {
        const body = {
            chat_completion_source: 'custom',
            custom_url: reverseProxy,
            custom_include_body: JSON.stringify({ reasoning_effort: effort }),
            ...common,
        };
        if (apiKey) body.custom_include_headers = JSON.stringify({ Authorization: `Bearer ${apiKey}` });
        return body;
    }
    return {
        chat_completion_source: 'openai',
        reverse_proxy: reverseProxy,
        proxy_password: apiKey,
        ...common,
    };
}

async function withTimeout(timeoutSec, externalSignal, label, task) {
    const sec = Number.isFinite(Number(timeoutSec)) && Number(timeoutSec) > 0
        ? Math.floor(Number(timeoutSec))
        : DEFAULT_TIMEOUT_SEC;
    const ctrl = new AbortController();
    let timedOut = false;
    const onExternalAbort = () => ctrl.abort();
    if (externalSignal?.aborted) onExternalAbort();
    else externalSignal?.addEventListener?.('abort', onExternalAbort, { once: true });

    const timer = setTimeout(() => {
        timedOut = true;
        ctrl.abort();
    }, Math.max(3000, sec * 1000));

    try {
        return await task(ctrl.signal);
    } catch (err) {
        if (timedOut) throw new CriticApiError(`${label}超时（>${sec}s）`);
        if (externalSignal?.aborted || ctrl.signal.aborted) {
            const abortErr = new CriticApiError(`${label}已取消`);
            abortErr.cancelled = true;
            throw abortErr;
        }
        throw err;
    } finally {
        clearTimeout(timer);
        externalSignal?.removeEventListener?.('abort', onExternalAbort);
    }
}

async function fetchModelsAtBaseUrl(ctx, fetchImpl, baseUrl, key, signal) {
    const headers = typeof ctx?.getRequestHeaders === 'function'
        ? ctx.getRequestHeaders()
        : { 'Content-Type': 'application/json' };
    const resp = await fetchImpl(ST_STATUS_URL, {
        method: 'POST',
        headers,
        body: JSON.stringify({
            chat_completion_source: 'openai',
            reverse_proxy: baseUrl,
            proxy_password: key || '',
        }),
        signal,
    });
    if (!resp.ok) {
        const errText = await resp.text().catch(() => '');
        throw new CriticApiError(`拉取模型失败 (${resp.status}): ${errText.slice(0, 200)}`, resp.status);
    }
    const data = await resp.json();
    if (data?.error) {
        const msg = typeof data.error === 'string' ? data.error : data.error.message || '接口返回错误';
        throw new CriticApiError(`拉取模型失败：${msg}`);
    }
    return extractModelIdsFromResponse(data);
}

export async function fetchCriticCustomModels({
    url,
    key,
    timeoutSec = 30,
    getContext = () => globalThis.SillyTavern?.getContext?.(),
    fetchImpl = (...args) => globalThis.fetch(...args),
} = {}) {
    const ctx = getContext?.();
    if (!ctx) throw new CriticApiError('SillyTavern 上下文尚未就绪');
    const baseUrl = normalizeBaseUrl(url);
    if (!baseUrl) throw new CriticApiError('请先填写独立 API 的 Base URL 再拉取模型列表');

    return withTimeout(timeoutSec, undefined, '拉取模型列表', async (signal) => {
        try {
            const models = await fetchModelsAtBaseUrl(ctx, fetchImpl, baseUrl, key, signal);
            if (models.length) return models;
            const alt = alternateBaseUrl(baseUrl);
            if (alt !== baseUrl) {
                const altModels = await fetchModelsAtBaseUrl(ctx, fetchImpl, alt, key, signal).catch(() => []);
                if (altModels.length) return altModels;
            }
            throw new CriticApiError('接口已连通但未返回模型列表，请手动填写模型名');
        } catch (err) {
            if (err instanceof CriticApiError && (err.status === 404 || err.status === 405)) {
                const alt = alternateBaseUrl(baseUrl);
                if (alt !== baseUrl) {
                    const altModels = await fetchModelsAtBaseUrl(ctx, fetchImpl, alt, key, signal);
                    if (altModels.length) return altModels;
                }
            }
            throw err;
        }
    });
}

async function callViaConnectionProfile(ctx, cfg, messages, { signal, label = '独立审稿模型' } = {}) {
    const service = ctx?.ConnectionManagerRequestService;
    if (!service || typeof service.sendRequest !== 'function') {
        throw new CriticApiError('当前酒馆版本不支持 ConnectionManagerRequestService，请改用「独立 OpenAI API」或「复用故事神谕」');
    }
    if (!cfg.profileId) {
        throw new CriticApiError('请先在「设定 → 独立审稿连接」里选择一条酒馆连接配置');
    }
    return withTimeout(cfg.timeoutSec, signal, label, async (reqSignal) => {
        const res = await service.sendRequest(
            cfg.profileId,
            messages,
            cfg.maxTokens,
            {
                stream: false,
                signal: reqSignal,
                extractData: true,
                includePreset: false,
                includeInstruct: false,
            },
            { tool_choice: 'none' },
        );
        const content = extractTextFromResponse(res);
        if (!content) throw new CriticApiError(`${label}返回了空内容`);
        return content;
    });
}

async function callViaCustomOpenAi(ctx, fetchImpl, cfg, messages, { signal, onDelta, label = '独立审稿模型' } = {}) {
    const reverseProxy = normalizeBaseUrl(cfg.customApi.url);
    if (!reverseProxy || !cfg.customApi.model) {
        throw new CriticApiError('独立审稿 API 配置不完整：请先填写 Base URL 和模型名称');
    }
    const stream = Boolean(cfg.customApi.stream);
    const body = buildCustomProxyBody(cfg.customApi, messages, stream, {
        maxTokens: cfg.maxTokens,
        temperature: cfg.temperature,
    });
    const headers = typeof ctx?.getRequestHeaders === 'function'
        ? ctx.getRequestHeaders()
        : { 'Content-Type': 'application/json' };

    return withTimeout(cfg.timeoutSec, signal, label, async (reqSignal) => {
        const resp = await fetchImpl(ST_GENERATE_URL, {
            method: 'POST',
            headers,
            body: JSON.stringify(body),
            signal: reqSignal,
        });
        if (!resp.ok) {
            const errText = await resp.text().catch(() => '');
            throw new CriticApiError(`${label}失败 (${resp.status}): ${errText.slice(0, 300)}`, resp.status);
        }
        if (stream) {
            const content = await readSseStream(resp, onDelta);
            if (!content) throw new CriticApiError(`${label}流式返回空内容`);
            return content;
        }
        const data = await resp.json();
        if (data?.error) throw new CriticApiError(formatApiErrorMessage(data.error, `${label}返回错误`));
        const content = extractTextFromResponse(data);
        if (!content) throw new CriticApiError(`${label}返回了空内容`);
        return content;
    });
}

async function callViaOracle(oracleApi, cfg, messages, { signal, onDelta, label = '审稿请求' } = {}) {
    const api = oracleApi?.();
    if (typeof api?.run !== 'function') {
        throw new CriticApiError('当前选择「复用故事神谕」，但 StoryOracleAPI 未就绪；请启用故事神谕或切换为独立审稿连接');
    }
    const result = await api.run(messages, {
        signal,
        onDelta,
        maxTokens: Math.max(MIN_CRITIC_MAX_TOKENS, cfg.maxTokens || MIN_CRITIC_MAX_TOKENS),
    });
    if (signal?.aborted) {
        const err = new CriticApiError(`${label}已取消`);
        err.cancelled = true;
        throw err;
    }
    const text = String(result ?? '').trim();
    if (!text) throw new CriticApiError(`${label}返回了空内容`);
    return text;
}

export async function requestCriticCompletion(rawConfig, messages, {
    signal,
    onDelta,
    label = '独立审稿模型',
    getContext = () => globalThis.SillyTavern?.getContext?.(),
    oracleApi = () => globalThis.StoryOracleAPI,
    fetchImpl = (...args) => globalThis.fetch(...args),
} = {}) {
    const cfg = normalizeCriticApiConfig(rawConfig);
    if (cfg.mode === 'oracle') {
        return callViaOracle(oracleApi, cfg, messages, { signal, onDelta, label });
    }
    const ctx = getContext?.();
    if (!ctx) throw new CriticApiError('SillyTavern 上下文尚未就绪');
    if (cfg.mode === 'connection_profile') {
        return callViaConnectionProfile(ctx, cfg, messages, { signal, label });
    }
    return callViaCustomOpenAi(ctx, fetchImpl, cfg, messages, { signal, onDelta, label });
}

export async function testCriticConnection(rawConfig, opts = {}) {
    const testMessages = [
        { role: 'system', content: '你是连接测试助手，请只回复 OK 两个字母。' },
        { role: 'user', content: 'ping' },
    ];
    const startedAt = Date.now();
    const reply = await requestCriticCompletion(rawConfig, testMessages, { ...opts, label: '审稿连接测试' });
    return {
        ok: true,
        elapsedMs: Date.now() - startedAt,
        preview: reply.slice(0, 80),
        modelLabel: describeCriticApiConfig(rawConfig, opts.getContext),
    };
}
