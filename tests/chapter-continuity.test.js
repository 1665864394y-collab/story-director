// ★ 0.66.0（按《故事导演-节拍提示词DSH替换修改指南》）：章节/拍提示词的衔接与弹性规则回归
import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import * as model from '../model.js';
import { directorFixture } from './prompt-fixture.js';

const functionSource = (source, name) => {
    const start = source.indexOf('function ' + name + '(');
    assert.ok(start >= 0, name);
    return source.slice(start, source.indexOf('\n}\n', start) + 2);
};

test('remaining>0 with keep===0 is not treated as a partial replan', () => {
    const f = directorFixture();
    const prompt = f.build('buildChapterSystemPrompt', { remaining: 6, keep: 0 });
    assert.ok(!prompt.includes('局部重排'), '开新章不该进局部重排');
    assert.ok(!prompt.includes('剩余的 6 拍'));
    assert.ok(prompt.includes('无缝承接前一楼'));
    assert.ok(prompt.includes('拍数弹性与有机丰满'));
});

test('keep>0 && remaining>0 enters partial replan and keeps its minimum-beat guard', () => {
    const f = directorFixture();
    const prompt = f.build('buildChapterSystemPrompt', { remaining: 3, keep: 2 });
    assert.ok(prompt.includes('局部重排'));
    assert.ok(prompt.includes('剩余的 3 拍'));
    assert.ok(prompt.includes('不为达到整章最少拍数而加拍'));
    assert.ok(!prompt.includes('自检之后如果不足 3 拍'));
});

test('a finished previous chapter is labelled as just-finished, not as the current chapter', () => {
    const f = directorFixture();
    Object.assign(f.root[model.NS][model.EPIC], {
        [model.EP.title]: '修船',
        [model.EP.line]: '共同合作',
        [model.EP.chapters]: ['行动：备料；收获：找到分工', '行动：试航'],
    });
    Object.assign(f.root[model.NS].主线, {
        标题: '上一章',
        拍: ['第一拍', '第二拍'],
        当前拍: 3,
    });
    Object.assign(f.context, { threadsState: () => [], interludesState: () => [], epicIsArchived: () => false });
    vm.runInContext(functionSource(f.source, 'focusedStateBlock'), f.context);
    const result = f.context.focusedStateBlock('chapter');
    assert.ok(result.includes('刚演完的上一章'));
    assert.ok(result.includes('你要细化的只有 ▶ 那一条'));
    assert.ok(!result.includes('【当前这一章】'));
});

test('regenerate prompts do not carry the old "换个说法" negative echo', () => {
    const f = directorFixture();
    const regen = f.build('buildChapterSystemPrompt', { regenerate: true, keep: 0 });
    assert.ok(!regen.includes('换个说法'));
    const scrap = f.build('buildChapterSystemPrompt', { regenerate: true, keep: 0, rejected: { scrap: true } });
    assert.ok(!scrap.includes('换个说法'));
});

test('chapter prompts enforce concise director-cue length and pause at open decision crossroads', () => {
    const f = directorFixture();
    const nextPrompt = f.build('buildChapterSystemPrompt', { remaining: 6, keep: 0 });
    assert.ok(nextPrompt.includes('40~90 字'));
    assert.ok(nextPrompt.includes('关节节点停顿与开放式抉择'));
    assert.ok(!nextPrompt.includes('每拍必须能在正文里演出一整层楼的丰富画面与细节'));

    const partialPrompt = f.build('buildChapterSystemPrompt', { remaining: 3, keep: 2 });
    assert.ok(partialPrompt.includes('40~90 字'));
    assert.ok(partialPrompt.includes('关节节点停顿与开放式抉择'));
    assert.ok(!partialPrompt.includes('每拍必须能在正文里演出一整层楼的丰富画面与细节'));
});

test('beatTarget is treated as target count (Plan B: at most 1 beat fewer, no 3~4 beat anchor)', () => {
    const f = directorFixture();
    f.settings.beatTarget = 6;
    const nextPrompt = f.build('buildChapterSystemPrompt', { remaining: 0, keep: 0 });
    assert.ok(nextPrompt.includes('目标拍数为 **6 拍**'));
    assert.ok(nextPrompt.includes('5~6 拍'));
    assert.ok(!nextPrompt.includes('3~4 拍已完整交代清楚就停在 3~4 拍'));
    assert.ok(!nextPrompt.includes('3~4 拍已饱满即可收束'));
    assert.ok(!nextPrompt.includes('宁可少排几拍留白'));

    const partialPrompt = f.build('buildChapterSystemPrompt', { remaining: 4, keep: 2 });
    assert.ok(partialPrompt.includes('剩余的 4 拍'));
    assert.ok(partialPrompt.includes('3~4 拍'));
});

test('user ask and critique explicitly override epic defaults, sit after anti-repeat, and override stale pins', async () => {
    const f = directorFixture();
    f.settings.beatTarget = 6;
    Object.assign(f.root[model.NS][model.EPIC], {
        [model.EP.title]: '旧账',
        [model.EP.line]: '查清旧案',
        [model.EP.chapters]: ['起：按原定去码头', '起：去库房'],
    });
    const sys = f.build('buildChapterSystemPrompt', { keep: 0, remaining: 0 });
    assert.ok(sys.includes('可覆盖或微调当前篇章章表的默认安排'));
    assert.ok(sys.includes('执行用户要求与朱批的铁律'));
    assert.ok(sys.includes('一律以用户为准，允许偏离原章表'));

    Object.assign(f.context, {
        collectContextBlocks: async () => ['=== 上下文 ==='],
        antiRepeatBlock: () => '=== 防重复 ===\n已经走过的章：第一章',
        pinnedAskText: () => '旧的钉住要求：先去码头',
    });
    const buildUserSrc = f.source.slice(f.source.indexOf('async function buildUserPrompt('), f.source.indexOf('\n}\n', f.source.indexOf('async function buildUserPrompt(')) + 2);
    vm.runInContext(buildUserSrc, f.context);
    const newAsk = model.userAskText('本次改去后院试探，不去码头', 'chapter');
    const critique = model.critiqueText('上一版硬按原篇章写了码头，改掉', 'chapter');
    const userPrompt = await f.context.buildUserPrompt('chapter', newAsk, { critique, keep: 0 });

    assert.ok(userPrompt.includes('若与下方「用户本次的明确要求」或「朱批」冲突，一律以下方本次要求与朱批为准'));
    assert.ok(userPrompt.includes('用户本次的明确要求（最高优先'));
    assert.ok(userPrompt.indexOf('=== 防重复 ===') < userPrompt.indexOf('用户本次的明确要求'));
    assert.ok(userPrompt.indexOf('用户本次的明确要求') < userPrompt.indexOf('朱批'));
    assert.ok(userPrompt.includes('先逐条核对上方的「用户要求 / 倾向」与「朱批」'));
});

test('subdiv regeneration injects previous subdiv items and focusedStateBlock trims full epic chapter table', () => {
    const f = directorFixture();
    f.settings.subdivCount = 3;
    Object.assign(f.root[model.NS][model.EPIC], {
        [model.EP.title]: '旧账',
        [model.EP.line]: '查清旧案',
        [model.EP.climax]: '第 4 章 · 当庭对质',
        [model.EP.chapters]: ['第 1 章内容', '第 2 章内容'],
        [model.EP.ledger]: '已经拿到半本账册',
    });
    Object.assign(f.root[model.NS].主线, {
        标题: '夜谈',
        章目标: '套出实话',
        拍: ['先试探', '亮账册'],
        当前拍: 2,
        [model.SUBDIV_TABLE]: {
            2: {
                [model.SD.title]: '旧展开标题',
                [model.SD.plan]: '旧展开分析',
                [model.SD.items]: ['旧第一段', '旧第二段'],
                [model.SD.current]: 1,
            },
        },
    });
    const subdivSys = f.build('buildSubdivSystemPrompt', { beat: 2 });
    assert.ok(subdivSys.includes('上一版展开'));
    assert.ok(subdivSys.includes('旧展开标题'));
    assert.ok(subdivSys.includes('旧展开分析'));
    assert.ok(subdivSys.includes('旧第一段'));
    assert.ok(subdivSys.includes('旧第二段'));
    assert.ok(subdivSys.includes('执行用户要求与朱批的铁律'));
    assert.ok(subdivSys.includes('【局面推进】'));
    assert.ok(subdivSys.includes('【导演着墨】'));
    assert.ok(subdivSys.includes('为什么会发生'));
    assert.ok(subdivSys.includes('感情提升/关系拉扯的关键过程'));
    assert.ok(subdivSys.includes('尾巴留活口，收尾交给下一段按需衔接'));
    assert.ok(subdivSys.includes('尾巴交给下一段按需收尾'));
    assert.ok(!subdivSys.includes('一行一件事，和上面那几拍一个粒度'));

    Object.assign(f.context, { threadsState: () => [], interludesState: () => [], epicIsArchived: () => false });
    vm.runInContext(functionSource(f.source, 'focusedStateBlock'), f.context);
    const subdivState = f.context.focusedStateBlock('subdiv');
    assert.ok(subdivState.includes('【篇章背景】'));
    assert.ok(!subdivState.includes('第 4 章 · 当庭对质'));
    assert.ok(!subdivState.includes('章内容（一条一章'));
});

test('regenerateRemainingBeats aligns remaining target with beatTarget rather than stale tail length', async () => {
    const f = directorFixture();
    f.settings.beatTarget = 6;
    f.settings.run = { chapterPin: '' };
    Object.assign(f.root[model.NS].主线, {
        标题: '夜谈',
        拍: ['拍一', '拍二', '拍三', '拍四'],
        当前拍: 3,
    });
    let captured = null;
    Object.assign(f.context, {
        mainState: () => model.mainOf(f.root),
        toast: () => {},
        generateChapter: async (opts) => { captured = opts; },
    });
    const fnStart = f.source.indexOf('async function regenerateRemainingBeats(');
    const fnSrc = f.source.slice(fnStart, f.source.indexOf('\n}\n', fnStart) + 2);
    vm.runInContext(fnSrc, f.context);
    await f.context.regenerateRemainingBeats({ ask: '后半段改走暗访', critique: '不要硬碰硬' });
    assert.ok(captured, 'should invoke generateChapter');
    assert.equal(captured.keep, 2);
    assert.ok(captured.userText.includes('目标 4 拍'));
    assert.ok(captured.userText.includes('不要超过 4 拍'));
    assert.ok(!captured.userText.includes('不要超过 2 拍'));
    assert.ok(!captured.userText.includes('但这一章的定位不要变'));
});
