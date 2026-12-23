// ★ 0.61.1（用户报的）：「按现在的情况重新校准」不许把进度打回第 1 章，也不许改写已经演过的章。
//
// 用户看到的现象：校准之后，新章表的第 1 章内容还是老的，但「正在写」的标记回到了第 1 章。
// 以前只靠提示词里一句「已经写过的章一个字都不许动」，模型重排章表时照样能改写前几章／整张表前挪。
// 现在落盘前按旧进度把前 N 章钉回去，并把进度显式写回旧值（applyEpic 的 keepProgress）。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import * as model from '../model.js';
import {createMessageRefreshQueue} from '../message-render.js';

const source = fs.readFileSync(new URL('../index.js', import.meta.url), 'utf8');
const code = source.slice(0, source.indexOf('\nlet appReady = false;'))
    .replace(/^import [\s\S]*? from ['"][^'"]+['"];\s*/gm, '')
    .replaceAll('import.meta.url', JSON.stringify(new URL('../index.js', import.meta.url).href));

function fixture() {
    model.setCoopScene(false); model.setInterludeWritesAllowed(false);
    const host = {name: 'chat-a', characterId: 0, groupId: null, chat: [], chatMetadata: {},
        characters: [{name: '角色A', avatar: 'a.png'}]};
    host.getCurrentChatId = () => host.name;
    const data = new Map(), events = new Map(), noop = () => {};
    const currentData = () => {
        const key = host.characterId + ':' + host.name;
        if (!data.has(key)) data.set(key, {stat_data: {[model.NS]: {}}});
        return data.get(key);
    };
    const api = {getMvuData: () => structuredClone(currentData()),
        replaceMvuData: async (value) => { data.set(host.characterId + ':' + host.name, structuredClone(value)); }};
    const c = vm.createContext({...model, createMessageRefreshQueue, AbortController, URL, queueMicrotask,
        extension_settings: {}, chat: host.chat, mvuApiFor: () => api,
        console: {info: noop, debug: noop, warn: noop, error: noop},
        saveSettingsDebounced: noop, saveChatDebounced: noop, updateMessageBlock: noop,
        setExtensionPrompt: noop, extension_prompt_types: {IN_CHAT: 1}, extension_prompt_roles: {SYSTEM: 0},
        event_types: {}, eventSource: {on: (n, fn) => events.set(n, fn), removeListener: (n) => events.delete(n)},
        document: {querySelector: () => null, getElementById: () => null, createElement: () => ({textContent: '',
            get innerHTML() { return this.textContent.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;'); }})},
        setInterval: () => 1, clearInterval: noop, setTimeout: () => 1, clearTimeout: noop,
        window: {SillyTavern: {getContext: () => host}, Mvu: api,
            StoryOracleAPI: {run: async () => '<StoryChapters>旧结果</StoryChapters>'},
            setTimeout: () => 1, clearTimeout: noop}});
    vm.runInContext(code, c, {filename: 'index.js'});
    const run = (s) => vm.runInContext(s, c);
    run('settings().run.chatId=chatKey();settings().run.armedAt=0;');
    return {host, c, run, currentData};
}

function seedEpic(run, {written = 2} = {}) {
    run(`settings().story.主线={...emptyMain(),标题:'当前章',拍:['第一拍','第二拍'],当前拍:1};
        settings().story.史诗={...emptyEpic(),标题:'篇章A',章内容:['章一','章二','章三','章四'],
            '更新到第几章':${written}};
        settings().story.间章=emptyInterlude();`);
}

const block = (chapters) => `<StoryEpic>
标题: 篇章A
篇章: 她要在导师与自己的画之间选一个。
章内容:
${chapters.map((text, i) => `${i + 1}. ${text}`).join('\n')}
大高潮: 第 4 章 · 决赛那场
伏笔: 旧名单
既成事实: 名额被换过一次
</StoryEpic>`;

test('calibrating keeps the progress of already performed chapters', async () => {
    const f = fixture();
    seedEpic(f.run, {written: 2});
    f.c.window.StoryOracleAPI.run = async () => block(['章一', '章二', '章三改了', '章四']);
    assert.equal(await f.run("generateEpic({quiet:true,force:true,mode:'evolve',entry:2})"), true);
    assert.equal(f.run("settings().story.史诗['更新到第几章']"), 2, '校准后进度必须还是第 2 章');
    assert.deepEqual(f.run("epicChapters(epicOf(rootOf()))"), ['章一', '章二', '章三改了', '章四']);
});

test('calibrating cannot rewrite chapters that were already performed', async () => {
    const f = fixture();
    seedEpic(f.run, {written: 2});
    // 模型重排时把前两章"换个说法"重写了，还把整张表往前挪
    f.c.window.StoryOracleAPI.run = async () => block(['重写过的第一章', '重写过的第二章', '章三', '章四']);
    await f.run("generateEpic({quiet:true,force:true,mode:'evolve',entry:2})");
    assert.deepEqual(f.run("epicChapters(epicOf(rootOf()))"), ['章一', '章二', '章三', '章四'],
        '已演过的两章要按原样钉回去，后面没演的照模型改');
    assert.equal(f.run("settings().story.史诗['更新到第几章']"), 2);
});

test('calibrating cannot shrink the table below the performed chapters', async () => {
    const f = fixture();
    seedEpic(f.run, {written: 3});
    // 模型只交了 2 章 —— 已写到第 3 章，不能让它把第 3 章删掉
    f.c.window.StoryOracleAPI.run = async () => block(['章一', '章二']);
    await f.run("generateEpic({quiet:true,force:true,mode:'evolve',entry:3})");
    const chapters = f.run("epicChapters(epicOf(rootOf()))");
    assert.ok(chapters.length >= 3, '章表不能比已经演过的章还短');
    assert.deepEqual(chapters.slice(0, 3), ['章一', '章二', '章三']);
    assert.equal(f.run("settings().story.史诗['更新到第几章']"), 3);
});

test('defining a new epic does start over from chapter one', async () => {
    const f = fixture();
    seedEpic(f.run, {written: 2});
    f.c.window.StoryOracleAPI.run = async () => block(['新章一', '新章二', '新章三', '新章四']);
    await f.run("generateEpic({quiet:true,force:true,mode:'establish',entry:0})");
    assert.equal(f.run("settings().story.史诗['更新到第几章']"), 0, '换新的一部才是真的从第 1 章开始');
    assert.deepEqual(f.run("epicChapters(epicOf(rootOf()))"), ['新章一', '新章二', '新章三', '新章四']);
});

test('extending an epic keeps locked chapters verbatim, expands total chapters, and preserves progress & global setting', async () => {
    const f = fixture();
    seedEpic(f.run, {written: 2});
    f.run('settings().chaptersPerEpic=4;');
    let captured = null;
    f.c.window.StoryOracleAPI.run = async (messages) => {
        captured = messages;
        return `<StoryEpic>
标题: 被模型乱改的标题
篇章: 扩展后的篇章概述。
章内容:
1. 被模型改写的第一章
2. 被模型改写的第二章
3. 被模型改写的第三章
4. 顺延后的大高潮
5. 新增的余波与归宿
大高潮: 第 4 章 · 顺延后的大高潮
伏笔: 旧名单；新加的伏笔
既成事实: 名额被换过一次
</StoryEpic>`;
    };
    const ok = await f.run("generateEpic({quiet:true,force:true,mode:'extend',entry:2,targetChapters:5,keepChapters:3})");
    assert.equal(ok, true);
    assert.equal(f.run("settings().story.史诗['标题']"), '篇章A', '同一部重排扩充不能换标题');
    assert.equal(f.run("settings().story.史诗['更新到第几章']"), 2, '已写进度必须停在 2');
    assert.deepEqual(f.run("epicChapters(epicOf(rootOf()))"), ['章一', '章二', '章三', '顺延后的大高潮', '新增的余波与归宿'],
        '选择保留前 3 章时，1~3 章必须一字不动钉回，第 4~5 章采用新规划');
    assert.equal(f.run('settings().chaptersPerEpic'), 4, '单次扩充不应永久改写全局默认章数');
    assert.equal(f.run("settings().run.epicHistory.at(-1).why"), 'extend');
    assert.ok(captured[0].content.includes('重排并扩充第 4~5 章（现共 5 章）'));
    assert.ok(captured[0].content.includes('保留已锁定章节不变，重排并扩充这一部篇章的后续章节'));
    assert.ok(captured[0].content.includes('"chaptersPerEpic":5'));
    assert.ok(captured[1].content.includes('按新目标共 5 章统筹重排第 4 章起的所有后续章节'));
});

test('extending a finished 4/4 epic adds a new chapter and reopens epicFinished', async () => {
    const f = fixture();
    seedEpic(f.run, {written: 4});
    f.run("settings().run.retiredEpics=[{title:'篇章A',chapters:['章一','章二','章三','章四'],why:'finished'}];");
    assert.equal(f.run('epicFinished(epicOf(rootOf()))'), true);
    f.c.window.StoryOracleAPI.run = async () => block(['改一', '改二', '改三', '改四', '新加第五章·余波清算']);
    const ok = await f.run("generateEpic({quiet:true,force:true,mode:'extend',entry:4,targetChapters:5,keepChapters:4})");
    assert.equal(ok, true);
    assert.deepEqual(f.run("epicChapters(epicOf(rootOf()))"), ['章一', '章二', '章三', '章四', '新加第五章·余波清算']);
    assert.equal(f.run("settings().story.史诗['更新到第几章']"), 4);
    assert.equal(f.run('epicFinished(epicOf(rootOf()))'), false, '扩充加章后不再视为已完结');
    assert.equal(f.run('epicIsArchived(epicOf(rootOf()))'), false, '章表变化后不再命中旧归档拦截');
});

test('extend prompt coordinates climax placement and preserves fixed <StoryEpic> contract', async () => {
    const { directorFixture } = await import('./prompt-fixture.js');
    const { configureDesignPrompt, splitDesignPrompt } = await import('../prompt-worldbook.js');
    const f = directorFixture();
    Object.assign(f.root[model.NS][model.EPIC], {
        [model.EP.title]: '旧画册',
        [model.EP.line]: '在名额与初心之间抉择',
        [model.EP.chapters]: ['起：画室争执', '承：名单被换', '转：决赛风波', '合：各自归位'],
        [model.EP.climax]: '第 3 章 · 决赛风波',
        [model.EP.chapter]: 2,
    });
    const raw = f.build('buildEpicSystemPrompt', { mode: 'extend', targetChapters: 5, keepChapters: 2 });
    assert.ok(raw.includes('已锁定前 2 章；本次将整部调整为 **共 5 章**'));
    assert.ok(raw.includes('🔒 第 1 章：起：画室争执'));
    assert.ok(raw.includes('🔒 第 2 章：承：名单被换'));
    assert.ok(raw.includes('✎ 第 3 章：转：决赛风波'));
    assert.ok(raw.includes('原定大高潮：第 3 章 · 决赛风波'));
    assert.ok(raw.includes('优先协调「大高潮」的位置'));
    assert.ok(raw.includes('章内容: 共 5 条编号条目'));

    const configured = configureDesignPrompt(raw, f.sections, { epicMode: 'extend', chaptersPerEpic: 5, keepChapters: 2, targetChapters: 5 });
    assert.ok(configured.includes('保留已锁定章节不变，重排并扩充这一部篇章的后续章节'));
    assert.ok(configured.endsWith(splitDesignPrompt(raw).format));
});

test('extending with adjustCurrent locks completed chapters, injects live chapter context, and allows tail handoff adjustment', async () => {
    const f = fixture();
    seedEpic(f.run, {written: 2});
    f.run("settings().story.主线={...emptyMain(),标题:'转折夜谈',章目标:'查明内鬼并压下风波',拍:['一·入府','二·试探','三·质问收尾'],当前拍:2};");
    let captured = null;
    f.c.window.StoryOracleAPI.run = async (messages) => {
        captured = messages;
        return block(['被乱改一', '被乱改二', '章三（保留主干，收尾改成留下余波引出第四章）', '章四（新增蓄势与冲突加码）', '章五（余波收束）']);
    };
    const ok = await f.run("generateEpic({quiet:true,force:true,mode:'extend',entry:2,targetChapters:5,keepChapters:2,adjustCurrent:true})");
    assert.equal(ok, true);
    assert.deepEqual(f.run("epicChapters(epicOf(rootOf()))"), [
        '章一',
        '章二',
        '章三（保留主干，收尾改成留下余波引出第四章）',
        '章四（新增蓄势与冲突加码）',
        '章五（余波收束）',
    ], '前两章锁死不变，第三章允许只微调收尾衔接');
    assert.equal(f.run("settings().story.史诗['更新到第几章']"), 2);
    assert.ok(captured[0].content.includes('🔧 第 3 章：章三'));
    assert.ok(captured[0].content.includes('第 3 章当前主线实况'));
    assert.ok(captured[0].content.includes('已演拍：1. 一·入府'));
    assert.ok(captured[0].content.includes('必须修改收尾「合」与转折钩子'));
    assert.ok(captured[1].content.includes('微调其收尾「合」以顺畅引出第 4 章'));
});

test('after extending an epic and finishing all beats of current chapter, opening next chapter advances epic progress and resets to beat 1', async () => {
    const f = fixture();
    seedEpic(f.run, {written: 2});
    f.run("settings().story.主线={...emptyMain(),标题:'第三章·夜探',章目标:'查明内鬼',拍:['一·入府','二·试探'],当前拍:1};");
    // 先扩充加章（4 -> 5 章）
    f.c.window.StoryOracleAPI.run = async () => block(['章一', '章二', '章三（微调收尾）', '章四（新增）', '章五（收束）']);
    assert.equal(await f.run("generateEpic({quiet:true,force:true,mode:'extend',entry:2,targetChapters:5,keepChapters:2,adjustCurrent:true})"), true);
    assert.equal(f.run("settings().story.史诗['更新到第几章']"), 2);

    // 推完本章所有拍（手动推进两拍 → 当前拍 = 3 > 2）
    await f.run('manualAdvanceBeat()');
    await f.run('manualAdvanceBeat()');
    assert.equal(f.run("settings().story.主线['当前拍']"), 3);

    // 直接点「设计下一章」（未先点「本章收尾」）→ 应自动补记上一章、把篇章进度推到 3/5、让神谕看到 ▶ 第 4 章，并从第 1 拍开新章
    let captured = null;
    f.c.window.StoryOracleAPI.run = async (messages) => {
        captured = messages;
        return `<StoryChapters>
章标题: 第四章·余波加码
篇章: 篇章A
范围: 城南旧馆
章目标: 顺藤摸瓜找到幕后人
拍:
1. 线索指向城南旧馆
2. 暗桩现身试探来意
剧情锚点:
1. 拿到旧馆账册
2. 识破暗桩身份
</StoryChapters>`;
    };
    assert.equal(await f.run("generateChapter({quiet:true,force:true,regenerate:false})"), true);
    assert.equal(f.run("settings().story.史诗['更新到第几章']"), 3, '开启下一章后篇章进度必须自动推进到 3');
    assert.ok(captured[1].content.includes('▶ 第 4 章：章四（新增）'), '发给神谕的篇章章表应已指向第 4 章');
    assert.equal(f.run("settings().story.主线['标题']"), '第四章·余波加码');
    assert.equal(f.run("settings().story.主线['当前拍']"), 1, '新章必须从第 1 拍起，不能保留上一章的旧拍');
    assert.deepEqual(f.run("beatsOf(mainState())"), ['线索指向城南旧馆', '暗桩现身试探来意']);
});

test('entering interlude or adopting next chapter after finishing main beats settles epic progress without double-counting', async () => {
    const f = fixture();
    seedEpic(f.run, {written: 1});
    f.run("settings().story.主线={...emptyMain(),标题:'第二章·旧账',章目标:'讨回名录',拍:['拍1','拍2'],当前拍:3};");
    await f.run("applyInterludeChapter({标题:'茶馆小憩',场合:'城东茶馆',拍:['泡茶闲聊']},{quiet:true})");
    assert.equal(f.run("settings().story.史诗['更新到第几章']"), 2, '演完主线直接开间章时应补记本章并推进篇章进度');

    // 直接采用新章（主线已收尾）不会重复 +1，且新章从第 1 拍起并清掉已收尾
    await f.run("applyChapter({标题:'第三章·新局',篇章:'篇章A',范围:'城西',章目标:'破局',拍:['新拍1','新拍2'],剧情锚点:['锚1','锚2']},{quiet:true})");
    assert.equal(f.run("settings().story.史诗['更新到第几章']"), 2, '同一章已记过章节史，不会重复 +1');
    assert.equal(f.run("settings().story.主线['当前拍']"), 1);
    assert.equal(f.run("settings().story.主线['已收尾']"), false);
});

test('entering interlude mid-chapter does not prematurely advance epic progress', async () => {
    const f = fixture();
    seedEpic(f.run, {written: 1});
    f.run("settings().story.主线={...emptyMain(),标题:'第二章·未完',章目标:'讨回名录',拍:['拍1','拍2'],当前拍:2};");
    await f.run("applyInterludeChapter({标题:'中途插播',场合:'客栈',拍:['歇脚']},{quiet:true})");
    assert.equal(f.run("settings().story.史诗['更新到第几章']"), 1, '主线尚未演完时开间章不应提前推进篇章进度');
});

test('manualAdvanceEpicChapter and manualRewindEpicChapter clamp boundaries and unarchive on rewind', async () => {
    const f = fixture();
    seedEpic(f.run, {written: 2});
    assert.equal(await f.run('manualAdvanceEpicChapter()'), true);
    assert.equal(f.run("settings().story.史诗['更新到第几章']"), 3);
    assert.equal(await f.run('manualAdvanceEpicChapter()'), true);
    assert.equal(f.run("settings().story.史诗['更新到第几章']"), 4);
    assert.equal(await f.run('manualAdvanceEpicChapter()'), false, '已写满全部章表后不可越界推进');
    assert.equal(f.run("settings().story.史诗['更新到第几章']"), 4);

    // 模拟已归档后手动退回一章 → 应同步撤回归档标记
    f.run('archiveFinishedEpic();');
    assert.equal(f.run('epicIsArchived(epicOf(rootOf()))'), true);
    assert.equal(await f.run('manualRewindEpicChapter()'), true);
    assert.equal(f.run("settings().story.史诗['更新到第几章']"), 3);
    assert.equal(f.run('epicIsArchived(epicOf(rootOf()))'), false, '从完结态退回一章后应撤回已归档状态');

    // 一直退到 0 章边界
    await f.run('manualRewindEpicChapter()');
    await f.run('manualRewindEpicChapter()');
    await f.run('manualRewindEpicChapter()');
    assert.equal(f.run("settings().story.史诗['更新到第几章']"), 0);
    assert.equal(await f.run('manualRewindEpicChapter()'), false, '已退到 0 章后不可再退');
});

test('preserveCurrent keeps active playing beat, its subdiv, and beat cursor intact when syncing tail beats', async () => {
    const f = fixture();
    seedEpic(f.run, {written: 3});
    f.run("settings().beatTarget = 4;");
    f.run(`settings().story.主线 = {
        ...emptyMain(),
        标题: '第四章·暗潮',
        章目标: '查明幕后手笔',
        拍: ['一·入城', '二·正在演的茶楼试探', '三·旧尾拍A', '四·旧尾拍B'],
        剧情锚点: ['锚1', '锚2·茶楼拿到半句线索', '旧锚3', '旧锚4'],
        当前拍: 2,
        [SUBDIV_TABLE]: {
            2: { [SD.title]: '茶楼细化', [SD.plan]: '慢慢试探', [SD.items]: ['落座', '试探掌柜'], [SD.current]: 2 },
            3: { [SD.title]: '旧第三拍细化', [SD.plan]: '旧', [SD.items]: ['旧段'], [SD.current]: 1 },
        },
    };`);
    let captured = null;
    f.c.window.StoryOracleAPI.run = async (messages) => {
        captured = messages;
        return `<StoryChapters>
章标题: 第四章·暗潮
篇章: 篇章A
范围: 城南茶楼
章目标: 查明幕后手笔
拍:
1. 三·新尾拍引出第五章
2. 四·留下余波接续下一章
剧情锚点:
1. 锁定城西密库线索
2. 余波未平引出第五章调查
</StoryChapters>`;
    };
    const ok = await f.run("generateChapter({quiet:true,regenerate:true,force:true,keep:2,preserveCurrent:true,userText:'只改后续收尾'})");
    assert.equal(ok, true);
    assert.equal(f.run("settings().story.主线['当前拍']"), 2, '当前正在演的第 2 拍指针不能跳到第 3 拍');
    assert.equal(f.run('settings().run.focusBeat'), 2);
    assert.deepEqual(f.run("beatsOf(mainState())"), [
        '一·入城',
        '二·正在演的茶楼试探',
        '三·新尾拍引出第五章',
        '四·留下余波接续下一章',
    ], '已演完第 1 拍和正在演的第 2 拍必须原样保留，仅重写第 3~4 拍');
    assert.deepEqual(f.run("anchorsOf(mainState())"), [
        '锚1',
        '锚2·茶楼拿到半句线索',
        '锁定城西密库线索',
        '余波未平引出第五章调查',
    ]);
    assert.ok(f.run("subdivTable(mainState())[2]"), '正在演的第 2 拍细分不能被清掉');
    assert.equal(f.run("subdivTable(mainState())[2].current"), 2);
    assert.equal(f.run("subdivTable(mainState())[3]"), undefined, '被重写的第 3 拍旧细分应清理');
    assert.ok(captured[0].content.includes('局部重排（保留已演及当前拍，仅微调后续收尾）'));
    assert.ok(captured[1].content.includes('含当前正在演的第 2 拍全部保留不动'));
});

test('extend dialog syncMain checkbox is opt-in (unchecked by default) and respects active beat', () => {
    const start = source.indexOf('async function openEpicDialog(');
    const end = source.indexOf('\nasync function openChapterDialog(', start);
    const fnSource = source.slice(start, end);
    assert.ok(fnSource.includes('data-field="syncMain"'));
    assert.ok(!fnSource.includes('data-field="syncMain" checked'), '扩充加章不应默认勾选自动重写当前主线节拍');
    assert.ok(fnSource.includes('preserveCurrent: true'), '微调模式下同步主线尾部时必须传入 preserveCurrent 保护正在演的一拍');
    assert.ok(fnSource.includes('data-field="total"'), '篇章弹窗应提供自定义章数输入框');
    assert.ok(fnSource.includes('-1 章'), '调整章数弹窗应提供减章快捷预设');
});

test('establishing or evolving an epic respects custom targetChapters and existing total instead of global default', async () => {
    const f = fixture();
    f.run('settings().chaptersPerEpic=4;');

    // 1) 新建篇章支持单次自定义章数（如 6 章），不改动全局默认
    let capturedEstablish = null;
    f.c.window.StoryOracleAPI.run = async (messages) => {
        capturedEstablish = messages;
        return block(['一', '二', '三', '四', '五', '六']);
    };
    assert.equal(await f.run("generateEpic({quiet:true,force:true,mode:'establish',entry:0,targetChapters:6})"), true);
    assert.equal(f.run('epicChapters(epicOf(rootOf())).length'), 6);
    assert.equal(f.run('settings().chaptersPerEpic'), 4);
    assert.ok(capturedEstablish[0].content.includes('共 6 章'));
    assert.ok(capturedEstablish[0].content.includes('"chaptersPerEpic":6'));

    // 2) 已有 6 章篇章，未传 targetChapters 做校准时，应保持 6 章而非回退成全局默认 4 章
    f.run("settings().story.史诗['更新到第几章']=2;");
    let capturedEvolveKeep = null;
    f.c.window.StoryOracleAPI.run = async (messages) => {
        capturedEvolveKeep = messages;
        return block(['一', '二', '三改', '四改', '五改', '六改']);
    };
    assert.equal(await f.run("generateEpic({quiet:true,force:true,mode:'evolve',entry:2})"), true);
    assert.ok(capturedEvolveKeep[0].content.includes('共 6 章'));
    assert.ok(capturedEvolveKeep[0].content.includes('"chaptersPerEpic":6'));

    // 3) 校准时手动指定减章（6 -> 3 章），前 2 章锁定不动，第 3 章收官
    let capturedEvolveShrink = null;
    f.c.window.StoryOracleAPI.run = async (messages) => {
        capturedEvolveShrink = messages;
        return block(['被改一', '被改二', '三·精简收官']);
    };
    assert.equal(await f.run("generateEpic({quiet:true,force:true,mode:'evolve',entry:2,targetChapters:3})"), true);
    assert.deepEqual(f.run('epicChapters(epicOf(rootOf()))'), ['一', '二', '三·精简收官']);
    assert.equal(f.run("settings().story.史诗['更新到第几章']"), 2);
    assert.ok(capturedEvolveShrink[0].content.includes('共 3 章'));
    assert.ok(capturedEvolveShrink[0].content.includes('"chaptersPerEpic":3'));
});

test('saveEpicFromForm clamps written progress when user manually deletes chapters', async () => {
    const f = fixture();
    seedEpic(f.run, {written: 4});
    f.run(`
        const vals = {
            'epic-title': '篇章A',
            'epic-line': '手改后的概述',
            'epic-chapters': '1. 精简一\\n2. 精简二',
            'epic-climax': '第 2 章',
            'epic-hooks': '伏笔甲',
            'epic-ledger': '既成事实',
        };
        panel = {
            hidden: true,
            querySelectorAll: () => [],
            querySelector: (sel) => sel === '.sd-epic-tab'
                ? { querySelector: (s) => { const m = s.match(/name="([^"]+)"/); return m ? { value: vals[m[1]] || '' } : null; } }
                : null,
        };
    `);
    await f.run('saveEpicFromForm()');
    assert.deepEqual(f.run('epicChapters(epicOf(rootOf()))'), ['精简一', '精简二']);
    assert.equal(f.run("settings().story.史诗['更新到第几章']"), 2, '手删章节后已写章数不能超过总章数');
});
