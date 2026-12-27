import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import * as model from '../model.js';

const INDEX_SOURCE = fs.readFileSync(new URL('../index.js', import.meta.url), 'utf8');

function sliceFn(source, signature) {
    const start = source.indexOf(signature);
    if (start < 0) throw new Error(`Missing function: ${signature}`);
    const end = source.indexOf('\n}\n', start);
    if (end < 0) throw new Error(`Unterminated function: ${signature}`);
    return source.slice(start, end + 2);
}

test('normalizeStyleFlags / styleFlagsSummary / styleFlavorHint：归一化与跨层级实时提示各不相同', () => {
    assert.deepEqual(model.normalizeStyleFlags(null), { weilan: false, feimu: false, feimuLevel: 'balanced' });
    assert.deepEqual(
        model.normalizeStyleFlags({ weilan: 1, feimu: true, feimuLevel: 'unknown' }),
        { weilan: true, feimu: true, feimuLevel: 'balanced' },
    );
    assert.equal(model.hasStyleFlags({ weilan: false, feimu: false }), false);
    assert.equal(model.hasStyleFlags({ weilan: true, feimu: false }), true);
    assert.equal(model.styleFlagsSummary({ weilan: true, feimu: true, feimuLevel: 'rich' }), '微澜日常 + 绯慕·浓郁');

    const subdivHint = model.styleFlavorHint({ weilan: true, feimu: true, feimuLevel: 'balanced' }, 'subdiv');
    const chapterHint = model.styleFlavorHint({ weilan: true, feimu: true, feimuLevel: 'balanced' }, 'chapter');
    const epicHint = model.styleFlavorHint({ weilan: true, feimu: true, feimuLevel: 'balanced' }, 'epic');
    assert.match(subdivHint, /7 维日常取材/);
    assert.match(chapterHint, /守住每拍简练提纲/);
    assert.match(epicHint, /咬合五阶关系节奏/);
});

test('styleDirectiveBlock：内核共用 + 细拍 / 章节 / 间章支线插曲 / 篇章 4 层分档互不串位', () => {
    assert.equal(model.styleDirectiveBlock({ weilan: false, feimu: false }, 'subdiv'), '');

    const both = { weilan: true, feimu: true, feimuLevel: 'light' };
    const subdiv = model.styleDirectiveBlock(both, 'subdiv', { budget: 3 });
    assert.match(subdiv, /【微澜日常 · 共用内核】/);
    assert.match(subdiv, /人物唯一性检验/);
    assert.match(subdiv, /【微澜 · 细拍专属落笔】/);
    assert.match(subdiv, /反差与立场交换/);
    assert.match(subdiv, /【绯慕模式 · 点缀 · 共用内核】/);
    assert.match(subdiv, /禁止动不动靠“跌倒、下雨、强行同房/);
    assert.match(subdiv, /【绯慕 · 细拍专属落笔】/);
    assert.match(subdiv, /本拍共 3 段中，仅安排 1 段顺带穿插细小偏爱/);
    assert.match(subdiv, /段尾留活口/);
    assert.match(subdiv, /【微澜 × 绯慕协同】/);

    const chapter = model.styleDirectiveBlock({ weilan: true, feimu: true, feimuLevel: 'balanced' }, 'chapter', { budget: 4 });
    assert.match(chapter, /【微澜 · 本章节拍专属落笔】/);
    assert.match(chapter, /守住每拍 1~2 句（约 40~90 字）的简练提纲粒度/);
    assert.match(chapter, /【绯慕 · 本章节拍专属落笔】/);
    assert.match(chapter, /本章 4 拍中约半数拍（约 2 拍）交织关系升温/);
    assert.doesNotMatch(chapter, /【微澜 · 细拍专属落笔】/);

    const epic = model.styleDirectiveBlock({ weilan: true, feimu: true, feimuLevel: 'rich' }, 'epic');
    assert.match(epic, /【微澜 · 篇章专属落笔】/);
    assert.match(epic, /绝不破坏整部主线的起承转合与大高潮/);
    assert.match(epic, /【绯慕 · 篇章专属落笔】/);
    assert.match(epic, /与五阶关系锁协同/);
    assert.match(epic, /单部最多跨 1 阶/);

    const interlude = model.styleDirectiveBlock({ weilan: true, feimu: false }, 'interlude');
    assert.match(interlude, /【微澜 · 间章专属落笔】/);
    assert.doesNotMatch(interlude, /【绯慕模式/);

    const thread = model.styleDirectiveBlock({ weilan: false, feimu: true, feimuLevel: 'rich' }, 'thread');
    assert.match(thread, /【绯慕 · 支线专属落笔】/);
    assert.match(thread, /不抢主线当下那一拍的戏/);
    assert.doesNotMatch(thread, /【微澜日常/);

    const side = model.styleDirectiveBlock({ weilan: true, feimu: true, feimuLevel: 'light' }, 'side');
    assert.match(side, /【微澜 · 插曲专属落笔】/);
    assert.match(side, /【绯慕 · 插曲专属落笔】/);
});

test('pinAsk / pinnedStyleFlags / syncChapterPin / syncGapPin / clearPin & buildUserPrompt：风味开关随文本钉同生共死并正确注入', async () => {
    const runState = {
        epicPin: '',
        epicStylePin: null,
        chapterPin: '',
        chapterStylePin: null,
        chapterPinFor: '',
        threadPin: '',
        threadStylePin: null,
        interludePin: '',
        interludeStylePin: null,
        gapPin: '',
        gapStylePin: null,
        gapPinFor: '',
        gapPinPending: false,
    };
    let mainTitle = '第一章·夜探';
    let gapTitle = '间章·春夜';
    let savedCount = 0;

    const context = {
        ...model,
        toNumber: model.toNumber,
        unwrap: model.unwrap,
        MAIN_TITLE: model.MAIN_TITLE,
        IL: model.IL,
        settings: () => ({
            subdivCount: 3,
            beatTarget: 4,
            interludeBeats: 3,
            run: runState,
        }),
        rootOf: () => ({}),
        mainState: () => ({ [model.MAIN_TITLE]: mainTitle }),
        interludeChapterOf: () => ({ [model.IL.title]: gapTitle }),
        save: () => { savedCount++; },
        collectContextBlocks: async () => ['=== 上下文 ==='],
        antiRepeatBlock: () => '',
        chaptersPerEpic: () => 5,
    };
    vm.createContext(context);
    for (const sig of [
        'function pinnedAskText(',
        'function pinnedStyleFlags(',
        'function syncGapPin(',
        'function syncChapterPin(',
        'function pinAsk(',
        'function clearPin(',
        'async function buildUserPrompt(',
    ]) {
        vm.runInContext(sliceFn(INDEX_SOURCE, sig), context);
    }

    // 1. 仅勾选风味开关也能被单独钉住，且 buildUserPrompt 自动重生成（不传 taskOpts.style）时仍能继承
    const ok = context.pinAsk({ task: 'chapter', ask: '', style: { weilan: true, feimu: true, feimuLevel: 'rich' } });
    assert.equal(ok, true);
    assert.equal(savedCount > 0, true);
    assert.equal(context.pinnedStyleFlags('chapter').feimuLevel, 'rich');

    const autoRePrompt = await context.buildUserPrompt('chapter', '', {});
    assert.match(autoRePrompt, /额外风味指令（用户勾选：微澜日常 \+ 绯慕·浓郁/);
    assert.match(autoRePrompt, /【微澜 · 本章节拍专属落笔】/);
    assert.match(autoRePrompt, /【绯慕 · 本章节拍专属落笔】/);

    // 2. 手动提交显式取消风味时（taskOpts.style = { weilan: false, feimu: false }），本次覆盖钉住风味
    const manualClear = await context.buildUserPrompt('chapter', '', {
        style: { weilan: false, feimu: false, feimuLevel: 'balanced' },
    });
    assert.doesNotMatch(manualClear, /额外风味指令/);

    // 3. 换章名后，chapterStylePin 与 chapterPin 一起自动清掉
    mainTitle = '第二章·风雨';
    assert.equal(context.pinnedStyleFlags('chapter').weilan, false);
    assert.equal(runState.chapterStylePin, null);

    // 4. 细分是一次性任务：不吃任何钉住的风味，只在显式传 style 时生效
    context.pinAsk({ task: 'chapter', ask: '保留正剧基调', style: { weilan: true, feimu: false } });
    const subdivNoStyle = await context.buildUserPrompt('subdiv', '', {});
    assert.doesNotMatch(subdivNoStyle, /额外风味指令/);
    const subdivWithStyle = await context.buildUserPrompt('subdiv', '', {
        style: { weilan: true, feimu: true, feimuLevel: 'balanced' },
    });
    assert.match(subdivWithStyle, /【微澜 · 细拍专属落笔】/);
    assert.match(subdivWithStyle, /【绯慕 · 细拍专属落笔】/);

    // 5. 间章钉住 pending 期间不因标题变化提前清掉；落定后标题再变才自动失效
    context.pinAsk({ task: 'interlude', ask: '', style: { weilan: false, feimu: true, feimuLevel: 'light' } });
    assert.equal(runState.gapPinPending, true);
    gapTitle = '间章·新标题';
    assert.equal(context.pinnedStyleFlags('interlude').feimu, true);
    runState.gapPinPending = false;
    assert.equal(context.pinnedStyleFlags('interlude').feimu, false);
    assert.equal(runState.gapStylePin, null);
});

test('index.js 与 style.css：所有 7 类要求弹窗均接入风味开关控件且包含样式', () => {
    const css = fs.readFileSync(new URL('../style.css', import.meta.url), 'utf8');
    assert.match(css, /\.sd-style-bar\b/);
    assert.match(css, /\.sd-style-toggle\b/);

    const calls = INDEX_SOURCE.match(/renderStyleFlavorControls\(/g) || [];
    const binds = INDEX_SOURCE.match(/bindStyleFlavorControls\(/g) || [];
    // 定义处各 1 次 + 7 个表单（epic / chapter / interlude / subdiv / autoSubdiv / side&thread / remainingReplan）
    assert.equal(calls.length, 8);
    assert.equal(binds.length, 8);
    for (const task of ['epic', 'chapter', 'interlude', 'subdiv']) {
        assert.ok(INDEX_SOURCE.includes(`bindStyleFlavorControls(body, '${task}')`));
    }
    assert.ok(INDEX_SOURCE.includes('bindStyleFlavorControls(body, task)'));
});
