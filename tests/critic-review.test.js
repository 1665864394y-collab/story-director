import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import * as criticApi from '../critic-api.js';
import * as critic from '../critic.js';
import * as model from '../model.js';

const INDEX_SOURCE = fs.readFileSync(new URL('../index.js', import.meta.url), 'utf8');
const CSS_SOURCE = fs.readFileSync(new URL('../style.css', import.meta.url), 'utf8');

test('critic-api：配置归一化、URL 规范化、模型提取与请求体构建', () => {
    const def = criticApi.normalizeCriticApiConfig(null);
    assert.equal(def.mode, 'oracle');
    assert.equal(def.maxTokens, 4096);
    assert.equal(def.timeoutSec, 120);
    assert.equal(def.customApi.stream, true);

    const custom = criticApi.normalizeCriticApiConfig({
        mode: 'custom_openai',
        customApi: { url: 'https://api.example.com/chat/completions', key: 'sk-1', model: 'gpt-4.1', reasoningEffort: 'high', stream: false },
        temperature: '0.3',
        maxTokens: 99999,
        timeoutSec: 5,
    });
    assert.equal(custom.mode, 'custom_openai');
    assert.equal(custom.maxTokens, 32768);
    assert.equal(custom.timeoutSec, 10);
    assert.equal(custom.temperature, 0.3);

    assert.equal(criticApi.normalizeBaseUrl('https://api.example.com'), 'https://api.example.com/v1');
    assert.equal(criticApi.normalizeBaseUrl('https://api.example.com/v1/chat/completions'), 'https://api.example.com/v1');
    assert.equal(criticApi.normalizeBaseUrl('https://api.example.com/v1/models/'), 'https://api.example.com/v1');

    assert.deepEqual(
        criticApi.extractModelIdsFromResponse({ data: [{ id: 'z-model' }, { id: 'a-model' }, { id: 'a-model' }] }),
        ['a-model', 'z-model'],
    );

    const bodyNoEffort = criticApi.buildCustomProxyBody(
        { url: 'https://api.example.com', key: 'sk-x', model: 'm1' },
        [{ role: 'user', content: 'hi' }],
        true,
        { maxTokens: 2048, temperature: '' },
    );
    assert.equal(bodyNoEffort.chat_completion_source, 'openai');
    assert.equal(bodyNoEffort.reverse_proxy, 'https://api.example.com/v1');
    assert.equal(bodyNoEffort.temperature, 0.4);
    assert.equal(bodyNoEffort.stream, true);

    const bodyWithEffort = criticApi.buildCustomProxyBody(
        { url: 'https://api.example.com/v1', key: 'sk-x', model: 'o3', reasoningEffort: 'medium' },
        [{ role: 'user', content: 'hi' }],
        false,
        { maxTokens: 4096, temperature: 0.2 },
    );
    assert.equal(bodyWithEffort.chat_completion_source, 'custom');
    assert.equal(bodyWithEffort.custom_include_body, JSON.stringify({ reasoning_effort: 'medium' }));
    assert.equal(bodyWithEffort.custom_include_headers, JSON.stringify({ Authorization: 'Bearer sk-x' }));
    assert.equal(bodyWithEffort.temperature, 0.2);
});

test('critic-api：三路路由（oracle / connection_profile / custom_openai）与 SSE 流解析', async () => {
    const oracleRes = await criticApi.requestCriticCompletion(
        { mode: 'oracle' },
        [{ role: 'user', content: 'ping' }],
        { oracleApi: () => ({ run: async () => '  OK_ORACLE  ' }) },
    );
    assert.equal(oracleRes, 'OK_ORACLE');

    const profileCtx = {
        extensionSettings: {
            connectionManager: { profiles: [{ id: 'p1', name: '主力审稿', model: 'claude-4' }] },
        },
        ConnectionManagerRequestService: {
            sendRequest: async (pid, _msgs, maxTok) => {
                assert.equal(pid, 'p1');
                assert.equal(maxTok, 4096);
                return { choices: [{ message: { content: 'OK_PROFILE' } }] };
            },
        },
    };
    assert.match(criticApi.describeCriticApiConfig({ mode: 'connection_profile', profileId: 'p1' }, () => profileCtx), /主力审稿/);
    const profileRes = await criticApi.requestCriticCompletion(
        { mode: 'connection_profile', profileId: 'p1' },
        [{ role: 'user', content: 'ping' }],
        { getContext: () => profileCtx },
    );
    assert.equal(profileRes, 'OK_PROFILE');

    const chunks = [];
    const ssePayload = 'data: {"choices":[{"delta":{"content":"Hel"}}]}\n\ndata: {"choices":[{"delta":{"content":"lo"}}]}\n\ndata: [DONE]\n';
    const encoder = new TextEncoder();
    const fakeStreamResp = {
        ok: true,
        headers: new Map([['content-type', 'text/event-stream']]),
        body: {
            getReader() {
                let done = false;
                return {
                    async read() {
                        if (done) return { done: true, value: undefined };
                        done = true;
                        return { done: false, value: encoder.encode(ssePayload) };
                    },
                    async cancel() {},
                };
            },
        },
    };
    const customRes = await criticApi.requestCriticCompletion(
        { mode: 'custom_openai', customApi: { url: 'https://api.example.com', model: 'm1', stream: true } },
        [{ role: 'user', content: 'ping' }],
        {
            getContext: () => ({ getRequestHeaders: () => ({ 'Content-Type': 'application/json' }) }),
            fetchImpl: async () => fakeStreamResp,
            onDelta: (full) => chunks.push(full),
        },
    );
    assert.equal(customRes, 'Hello');
    assert.deepEqual(chunks, ['Hel', 'Hello']);

    // fetchCriticCustomModels: first URL returns 404, alternate URL succeeds
    const triedUrls = [];
    const models = await criticApi.fetchCriticCustomModels({
        url: 'https://api.example.com/v1',
        key: 'sk',
        getContext: () => ({ getRequestHeaders: () => ({}) }),
        fetchImpl: async (_endpoint, init) => {
            const parsed = JSON.parse(init.body);
            triedUrls.push(parsed.reverse_proxy);
            if (parsed.reverse_proxy.endsWith('/v1')) {
                return { ok: false, status: 404, text: async () => 'not found' };
            }
            return { ok: true, json: async () => ({ data: [{ id: 'gpt-4.1' }] }) };
        },
    });
    assert.deepEqual(triedUrls, ['https://api.example.com/v1', 'https://api.example.com']);
    assert.deepEqual(models, ['gpt-4.1']);
});

test('critic：默认核心提示词融合 Auto-Rewrite-Studio 全维审校且按 6 层粒度豁免/专审', () => {
    assert.match(critic.DEFAULT_DIRECTOR_CRITIC_CORE, /反 OOC/);
    assert.match(critic.DEFAULT_DIRECTOR_CRITIC_CORE, /媚 \{\{user\}\}/);
    assert.match(critic.DEFAULT_DIRECTOR_CRITIC_CORE, /事先排练/);
    assert.match(critic.DEFAULT_DIRECTOR_CRITIC_CORE, /必须保留的亮点/);
    assert.match(critic.DEFAULT_DIRECTOR_CRITIC_CORE, /<verdict>PASS<\/verdict>/);

    const subdivSys = critic.buildDirectorCriticSystemPrompt({
        task: 'subdiv',
        styleFlags: { weilan: true, feimu: true, feimuLevel: 'light' },
    });
    assert.match(subdivSys, /【导演着墨】是否诱导角色 OOC/);
    assert.match(subdivSys, /段尾留活口/);
    assert.match(subdivSys, /替换人名测试/);
    assert.match(subdivSys, /绯慕模式·点缀核验/);
    assert.match(subdivSys, /瞬间变身油腻撩人或盲目恋爱脑/);

    const chapterSys = critic.buildDirectorCriticSystemPrompt({ task: 'chapter', keep: 2 });
    assert.match(chapterSys, /粒度豁免/);
    assert.match(chapterSys, /约 40~90 字/);
    assert.match(chapterSys, /前 2 拍已演不动/);
    assert.doesNotMatch(chapterSys, /微澜日常核验/);

    const epicSys = critic.buildDirectorCriticSystemPrompt({ task: 'epic', keepChapters: 2, adjustCurrent: true });
    assert.match(epicSys, /粒度豁免/);
    assert.match(epicSys, /五阶关系锁/);
    assert.match(epicSys, /第 3 章只微调收尾「合」/);

    assert.match(critic.criticTierRubric('interlude'), /人就在身边/);
    assert.match(critic.criticTierRubric('thread'), /配菜定位/);
    assert.match(critic.criticTierRubric('side'), /埋线不点破/);
});

test('critic：审稿结论解析、已存方案序列化与二阶段交接单', () => {
    const passParsed = critic.parseDirectorCritique('<verdict>PASS</verdict>\n【总体诊断】逻辑与人设均稳。\n【必须保留的亮点】好。');
    assert.equal(passParsed.passed, true);
    assert.equal(passParsed.verdict, 'PASS');
    assert.match(passParsed.summary, /逻辑与人设均稳/);

    const rwParsed = critic.parseDirectorCritique('<verdict>REWRITE</verdict>\n【总体诊断】第 2 段着墨 OOC。\n【逐项修改清单】改写。');
    assert.equal(rwParsed.passed, false);
    assert.equal(rwParsed.verdict, 'REWRITE');

    const epicText = critic.serializeSavedPlanForCritique('epic', {
        epic: {
            [model.EP.title]: '北境来信',
            [model.EP.line]: '追查旧案',
            [model.EP.chapters]: ['第一折', '第二折'],
            [model.EP.chapter]: 1,
            [model.EP.climax]: '第 2 章',
            [model.EP.hooks]: ['旧印'],
            [model.EP.ledger]: '已抵北境',
        },
    });
    assert.match(epicText, /\[已演锁定\] 第一折/);
    assert.match(epicText, /第二折/);

    const chapterText = critic.serializeSavedPlanForCritique('chapter', {
        main: {
            [model.MAIN_TITLE]: '夜雨',
            [model.MAIN_GOAL]: '查明来意',
            [model.MAIN_BEATS]: ['拍一', '拍二'],
            [model.MAIN_ANCHORS]: ['锚一', '锚二'],
        },
    });
    assert.match(chapterText, /<StoryChapters>/);
    assert.match(chapterText, /1\. 锚一/);

    const subdivText = critic.serializeSavedPlanForCritique('subdiv', {
        beat: 2,
        subdiv: { title: '试探', plan: '慢慢写', items: ['【局面推进】A｜【导演着墨】B'] },
    });
    assert.match(subdivText, /所属拍号: 第 2 拍/);
    assert.match(subdivText, /【导演着墨】B/);

    const handoff = critic.buildDirectorRewriteHandoff({
        task: 'subdiv',
        draftText: subdivText,
        critiqueText: '修正着墨 OOC',
        userNote: '保留拌嘴语气，不要太早软化',
    });
    assert.match(handoff, /【必须保留的亮点】/);
    assert.match(handoff, /【用户即时意见/);
    assert.match(handoff, /保留拌嘴语气，不要太早软化/);
    assert.match(handoff, /<StorySubBeats>\.\.\.<\/StorySubBeats>/);
    assert.match(handoff, /严禁将段尾写死入眠\/散场/);

    const directOnlyHandoff = critic.buildDirectorRewriteHandoff({
        task: 'chapter',
        draftText: chapterText,
        critiqueText: '',
        userNote: '直接把第 2 拍改成茶馆试探',
    });
    assert.doesNotMatch(directOnlyHandoff, /独立主审编辑修改意见单/);
    assert.match(directOnlyHandoff, /直接把第 2 拍改成茶馆试探/);
});

test('index.js 与 style.css：独立审稿开关、全 6 类弹窗、即时意见/重审与全页签按钮完整接线', () => {
    // 1 definition + 6 dialogs (epic / chapter / interlude / subdiv / side&thread / remainingReplan)
    assert.equal((INDEX_SOURCE.match(/renderReviewOptionControl\(/g) || []).length, 7);
    assert.equal((INDEX_SOURCE.match(/readReviewFlagFromFields\(/g) || []).length, 7);

    // Pre-review user note dialog + confirm dialog instant note & re-review
    assert.ok(INDEX_SOURCE.includes('async function openPreReviewDialog('));
    assert.ok(INDEX_SOURCE.includes('data-field="userCritique"'));
    assert.ok(INDEX_SOURCE.includes('data-field="userNote"'));
    assert.ok(INDEX_SOURCE.includes("action: 'reReview'"));
    assert.ok(INDEX_SOURCE.includes("action: 'directRewrite'"));

    // Saved-plan "审稿并重写" buttons across all tabs
    for (const cls of [
        'sd-review-epic',
        'sd-review-chapter',
        'sd-review-subdiv',
        'sd-review-subdiv-item',
        'sd-review-interlude',
        'sd-review-thread',
        'sd-review-side',
        'sd-critic-cfg',
        'sd-critic-test',
        'sd-critic-fetch-models',
        'sd-manual-epic',
    ]) {
        assert.ok(INDEX_SOURCE.includes(cls), `missing selector/class: ${cls}`);
    }

    assert.match(CSS_SOURCE, /\.sd-review-toggle\b/);
    assert.match(CSS_SOURCE, /\.sd-critic-verdict\b/);
    assert.match(CSS_SOURCE, /\.sd-critic-cfg\b/);

    // Version sync check
    const manifest = JSON.parse(fs.readFileSync(new URL('../manifest.json', import.meta.url), 'utf8'));
    const wb = JSON.parse(fs.readFileSync(new URL('../worldbook/story-director.json', import.meta.url), 'utf8'));
    assert.ok(/^\d+\.\d+\.\d+$/.test(manifest.version));
    assert.equal(wb.srVersion, manifest.version);
    assert.ok(INDEX_SOURCE.includes(`const VERSION = '${manifest.version}';`));
});
