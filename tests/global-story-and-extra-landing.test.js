import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import { EventEmitter } from 'node:events';
import * as model from '../model.js';
import { createMessageRefreshQueue } from '../message-render.js';

const source = fs.readFileSync(new URL('../index.js', import.meta.url), 'utf8');
const code = source.slice(0, source.indexOf('\nlet appReady = false;'))
    .replace(/^import [\s\S]*? from ['"][^'"]+['"];\s*/gm, '')
    .replaceAll('import.meta.url', JSON.stringify(new URL('../index.js', import.meta.url).href));

function fixture({ extraModel = false } = {}) {
    model.setCoopScene(false);
    model.setInterludeWritesAllowed(false);
    const host = {
        name: 'chat-a',
        characterId: 0,
        groupId: null,
        chat: [],
        chatMetadata: {},
        characters: [
            { name: '旧版道渊', avatar: 'daoyuan_v1.png' },
            { name: '新版道渊', avatar: 'daoyuan_v2.png' },
        ],
        extensionSettings: extraModel ? { mvu_settings: { 更新方式: '额外模型解析' } } : {},
    };
    host.getCurrentChatId = () => host.name;
    const data = new Map();
    const signals = new EventEmitter();
    const notices = [];
    const slots = {};
    const noop = () => {};
    const currentData = () => {
        const key = `${host.characterId}:${host.name}`;
        if (!data.has(key)) data.set(key, { stat_data: { [model.NS]: {} } });
        return data.get(key);
    };
    const api = {
        getMvuData: () => structuredClone(currentData()),
        replaceMvuData: async (value) => {
            data.set(`${host.characterId}:${host.name}`, structuredClone(value));
        },
    };
    const c = vm.createContext({
        ...model,
        createMessageRefreshQueue,
        AbortController,
        URL,
        queueMicrotask,
        extension_settings: {},
        chat: host.chat,
        mvuApiFor: () => api,
        console: { info: noop, debug: noop, warn: noop, error: noop },
        saveSettingsDebounced: noop,
        saveChatDebounced: noop,
        updateMessageBlock: noop,
        setExtensionPrompt: (slot, text) => { slots[slot] = text; },
        extension_prompt_types: { IN_CHAT: 1 },
        extension_prompt_roles: { SYSTEM: 0 },
        event_types: {},
        eventSource: signals,
        document: {
            querySelector: () => null,
            getElementById: () => null,
            createElement: () => ({
                textContent: '',
                get innerHTML() {
                    return this.textContent.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');
                },
            }),
        },
        setInterval: () => 1,
        clearInterval: noop,
        setTimeout: () => 1,
        clearTimeout: noop,
        window: {
            SillyTavern: { getContext: () => host },
            Mvu: api,
            toastr: Object.fromEntries(['info', 'warning', 'error', 'success'].map((type) => [type, (message) => notices.push({ type, message })])),
            setTimeout: () => 1,
            clearTimeout: noop,
        },
    });
    vm.runInContext(code, c, { filename: 'index.js' });
    const run = (expr) => vm.runInContext(expr, c);
    run('settings().run.chatId = chatKey(); settings().run.armedAt = 0;');
    const seed = () => run(`
        settings().story.史诗 = {
            ...emptyEpic(),
            标题: '青云暗涌',
            篇章: '从外门试炼到宗门暗线浮现',
            章内容: ['第一章 起风', '第二章 暗流', '第三章 摊牌', '第四章 落幕'],
            大高潮: '第 3 章 · 演武台对质',
            伏笔: ['残缺玉简'],
            既成事实: ['已拜入外门'],
            更新到第几章: 1,
        };
        settings().story.主线 = {
            ...emptyMain(),
            标题: '第二章 暗流',
            章目标: '查明丹房异动',
            拍: ['执事临时抽查丹房，旁人议论纷纷', '夜访药园撞见可疑身影', '长老下令封锁偏院'],
            当前拍: 2,
            [SUBDIV_TABLE]: {
                '2': { [SD.title]: '药园夜巡', [SD.items]: ['巡夜弟子提灯掠过回廊，石阶上留有焦痕', '黑影闪入密林并遗落一枚残破腰牌'], [SD.current]: 1 },
            },
        };
        settings().story.支线 = {
            t1: { 标题: '师姐的旧信', 状态: '进行中', 目标: '追查旧信来源', 已落: false },
        };
        settings().story.间章 = emptyInterlude();
        settings().chapters = { '1': { 标题: '第一章 起风', 篇章: '青云暗涌', 章目标: '通过初试' } };
        settings().run.focusBeat = 2;
        settings().run.epicPin = '保持慢热暧昧节奏';
        settings().run.chapterPin = '本章不要直接开战';
        settings().run.chapterPinFor = '第二章 暗流';
        settings().run.epicHistory = [{ id: 'h1', title: '旧版篇章', 篇章: '旧版', 章内容: ['一'], 更新到第几章: 0 }];
        saveStory();
    `);
    return { host, c, run, seed, currentData, signals, notices, slots };
}

function aiReply(mes) {
    return { name: '角色', is_user: false, is_system: false, mes, swipe_id: 0, swipes: [mes] };
}

test('extra-model MVU landing advances main beat and subdiv even when opSeen was previously true', async () => {
    const f = fixture({ extraModel: true });
    f.seed();
    f.host.chat.push(aiReply('开场'), aiReply('铺垫'));
    f.run(`
        settings().story.主线.当前拍 = 1;
        settings().story.主线[SUBDIV_TABLE] = {
            '2': { [SD.title]: '药园夜巡', [SD.items]: ['巡夜弟子提灯掠过回廊，石阶上留有焦痕', '黑影闪入密林并遗落一枚残破腰牌'], [SD.current]: 1 },
        };
        Object.assign(settings().run, { beatAt: 2, lastCount: 2, focusBeat: 1, opSeen: true, lastLandedTurn: 1 });
        settings().minReplies = 1;
    `);
    // 额外模型解析模式下，正文消息里不含 <UpdateVariable> 命令，只有 MVU live.stat_data 里写了 本拍已落: true
    f.host.chat.push(aiReply('执事推门查验丹炉，众弟子窃窃私语，场面一时紧绷。'));
    f.c.live = { stat_data: { [model.NS]: { 主线: { 本拍已落: true } } } };
    await f.run('evaluateDirector({ live })');
    assert.equal(f.run('currentBeat(mainState())'), 2, 'extra-model MVU flag should advance beat 1 -> 2 despite opSeen=true');

    // 进入第 2 拍（带有 2 段细分）：额外模型再次通过 MVU 报 本拍已落: true，推进细分第 1 段 -> 第 2 段
    f.host.chat.push(aiReply('巡夜弟子提灯掠过回廊，石阶上确实残留着新鲜焦痕。'));
    f.c.live = { stat_data: { [model.NS]: { 主线: { 本拍已落: true } } } };
    await f.run('evaluateDirector({ live })');
    assert.equal(f.run('currentBeat(mainState())'), 2, 'subdiv segment 1 landing keeps parent beat at 2');
    assert.equal(f.run('subdivActive(mainState()).current'), 2, 'subdiv advances from segment 1 to segment 2');

    // 细分第 2 段落地 -> 推进父拍 2 -> 3
    f.host.chat.push(aiReply('黑影闪入密林，草丛间落下一枚刻字残破腰牌。'));
    f.c.live = { stat_data: { [model.NS]: { 主线: { 本拍已落: true } } } };
    await f.run('evaluateDirector({ live })');
    assert.equal(f.run('currentBeat(mainState())'), 3, 'final subdiv segment landing advances parent beat 2 -> 3');
});

test('inline mode keeps opSeen guard against stale MVU true when current reply has no landing op', async () => {
    const f = fixture({ extraModel: false });
    f.seed();
    f.host.chat.push(aiReply('开场'), aiReply('铺垫'));
    f.run(`
        settings().story.主线.当前拍 = 1;
        Object.assign(settings().run, { beatAt: 1, lastCount: 2, focusBeat: 1, opSeen: true, lastLandedTurn: 1 });
        settings().minReplies = 1;
    `);
    f.host.chat.push(aiReply('普通正文，没有落拍命令。'));
    f.c.live = { stat_data: { [model.NS]: { 主线: { 本拍已落: true } } } };
    await f.run('evaluateDirector({ live })');
    assert.equal(f.run('currentBeat(mainState())'), 1, 'inline mode still ignores stale MVU true when reply omitted op');
});

test('landingOpsInReply recognizes JSONPatch insert alongside replace and add', () => {
    const text = '<UpdateVariable><JSONPatch>[{"op":"insert","path":"/故事导演/主线/本拍已落","value":true}]</JSONPatch></UpdateVariable>';
    const flags = model.landingOpsInReply(text);
    assert.equal(flags.hasAnyOp, true);
    assert.equal(flags.main, true);
});

test('subdiv contract separates parent beat from current segment and clarifies extra-model landing criteria', () => {
    const f = fixture({ extraModel: true });
    f.seed();
    const beatLine = f.run('currentBeatLine()');
    const parentLine = f.run('currentSubdivParent()');
    assert.ok(beatLine.includes('巡夜弟子提灯掠过回廊'), 'currentBeatLine contains only active segment');
    assert.ok(!beatLine.includes('夜访药园撞见可疑身影'), 'currentBeatLine must not embed parent beat inside <本轮这一拍>');
    assert.equal(parentLine, '夜访药园撞见可疑身影');

    f.run('syncMainInjection()');
    const contract = f.slots[f.run('SLOT.contract')];
    assert.ok(contract.includes(`<本轮这一拍>${beatLine}</本轮这一拍>`));
    assert.ok(contract.includes('背景参考 · 所属整拍：夜访药园撞见可疑身影'));
    assert.ok(contract.includes('不要把所属整拍的其余段落或后续才出场的人物算进本段要求'));
    assert.ok(contract.includes('无（条件已齐） / NPC / 环境 / {{user}}'));
    assert.ok(contract.includes('不要把自检第 ①~④ 项当成阻止落拍的要求'));
    assert.ok(contract.includes('"/故事导演/主线/本拍已落"'));
});

test('dual-layer subdiv item exposes only plot event in extra-model <本轮这一拍> while keeping direction for story prose', () => {
    const f = fixture({ extraModel: true });
    f.seed();
    f.run(`
        settings().story.主线.细分表[2].格[0] = '【局面推进】巡夜弟子提灯掠过回廊，林师姐示意暂避偏殿。｜【导演着墨】这里要慢慢写详细，交代偏殿狭窄与彼此贴近时的日常斗嘴与心理拉扯，是感情升温关键。';
        syncMainInjection();
    `);
    const beatLine = f.run('currentBeatLine()');
    const contract = f.slots[f.run('SLOT.contract')];
    const mainSlot = f.slots[f.run('SLOT.main')];
    assert.ok(beatLine.includes('巡夜弟子提灯掠过回廊，林师姐示意暂避偏殿'));
    assert.ok(!beatLine.includes('导演着墨'), 'extra-model <本轮这一拍> excludes prose-direction coaching');
    assert.ok(contract.includes(`<本轮这一拍>${beatLine}</本轮这一拍>`));
    assert.ok(mainSlot.includes('【本段导演着墨与篇幅分配'), 'main prose injection includes full director coaching');
    assert.ok(mainSlot.includes('感情升温关键'));
});

test('globalStory mode seamlessly shares state across updated character cards without false rollback', async () => {
    const f = fixture({ extraModel: true });
    f.seed();
    // 旧卡已有 10 条 AI 回复
    for (let i = 0; i < 10; i++) f.host.chat.push(aiReply(`旧卡回复 ${i + 1}`));
    f.run('settings().run.lastCount = 10; settings().run.beatAt = 9; settings().run.armedAt = 0; persistChatSlice();');

    // 在旧卡开启全局共享模式：自动把当前聊天搬入 __global__
    const enabled = await f.run('setGlobalStoryMode(true, { quiet: true })');
    assert.equal(enabled, true);
    assert.equal(f.run('settings().globalStory'), true);
    assert.equal(f.run('settings().chatSliceKey'), '__global__');

    // 切换到更新后的新版角色卡（只有 1 条新对话，楼层数远少于旧卡的 10 楼）
    f.host.characterId = 1;
    f.host.name = 'chat-new-card';
    f.host.chat.splice(0, f.host.chat.length, aiReply('新卡承接第一楼'));
    f.currentData().stat_data[model.NS] = { 主线: { 当前拍: 1, 本拍已落: false } };

    // 切到新卡后读取状态并跑导演心跳：必须保留全部篇章/主线/细分/钉住要求，且不触发误回退、不清空 run
    assert.equal(f.run('epicOf(rootOf())[EP.title]'), '青云暗涌');
    assert.equal(f.run('epicChapter(epicOf(rootOf()))'), 1);
    assert.equal(f.run('mainState()[MAIN_TITLE]'), '第二章 暗流');
    assert.equal(f.run('currentBeat(mainState())'), 2);
    assert.equal(f.run('subdivActive(mainState()).title'), '药园夜巡');
    assert.equal(f.run('settings().run.epicPin'), '保持慢热暧昧节奏');
    assert.equal(f.run('settings().run.lastCount'), 1, 'floor cursor rebased to new card message count');

    await f.run('evaluateDirector()');
    assert.equal(f.run('currentBeat(mainState())'), 2, 'switching to shorter chat must not roll back beat');
    assert.equal(f.run('settings().run.epicPin'), '保持慢热暧昧节奏', 'evaluateDirector must not wipe run pins on global card switch');

    // 关闭全局共享并选择复制一份到新卡独立槽位
    const disabled = await f.run("setGlobalStoryMode(false, { choice: 'copy-global', quiet: true })");
    assert.equal(disabled, true);
    assert.equal(f.run('settings().globalStory'), false);
    assert.equal(f.run('mainState()[MAIN_TITLE]'), '第二章 暗流');
    assert.equal(f.run('epicOf(rootOf())[EP.title]'), '青云暗涌');
    assert.ok(f.run("sliceHasContent(store().chats['__global__'])"), 'global slot remains preserved after turning off');
});

test('isolated mode supports cross-card slice listing, one-click import, and JSON snapshot roundtrip', async () => {
    const f = fixture();
    f.seed();
    f.host.chat.push(aiReply('旧卡第1楼'), aiReply('旧卡第2楼'), aiReply('旧卡第3楼'));
    f.run('settings().run.lastCount = 3; settings().run.beatAt = 3; persistChatSlice();');
    const oldKey = f.run('chatKey()');
    const exportedJson = f.run('JSON.stringify(buildStorySnapshot())');

    // 切到新卡（按聊天独立模式，默认空）
    f.host.characterId = 1;
    f.host.name = 'chat-v2';
    f.host.chat.splice(0, f.host.chat.length, aiReply('新卡开局'));
    assert.equal(f.run('epicStarted(epicOf(rootOf()))'), false, 'new card starts clean in isolated mode');

    // 列出旧切片：应看到旧卡并带摘要
    const slices = f.run('listSavedStorySlices()');
    const oldEntry = slices.find((item) => item.key === oldKey);
    assert.ok(oldEntry, 'saved slice list should include old character card');
    assert.equal(oldEntry.epicTitle, '青云暗涌');
    assert.equal(oldEntry.chapterTitle, '第二章 暗流');
    assert.equal(oldEntry.epicProgress, '1/4 章');

    // 一键从旧卡导入到新卡
    f.c.sourceSlice = f.run(`store().chats[${JSON.stringify(oldKey)}]`);
    const ok = await f.run("applyImportedSlice(sourceSlice, { sourceLabel: '旧版道渊', quiet: true })");
    assert.equal(ok, true);
    assert.equal(f.run('epicOf(rootOf())[EP.title]'), '青云暗涌');
    assert.equal(f.run('mainState()[MAIN_TITLE]'), '第二章 暗流');
    assert.equal(f.run('currentBeat(mainState())'), 2);
    assert.equal(f.run('subdivActive(mainState()).items.length'), 2);
    assert.equal(f.run('settings().run.epicPin'), '保持慢热暧昧节奏');
    assert.equal(f.run('settings().run.lastCount'), 1, 'imported slice rebases floor cursor to current chat');
    assert.equal(f.currentData().stat_data[model.NS].主线.当前拍, 2, 'imported beat pushed to new card MVU tokens');

    // 再切一个新聊天测试 JSON 导入恢复
    f.host.name = 'chat-v2-json';
    f.host.chat.splice(0, f.host.chat.length, aiReply('JSON 导入测试楼'));
    assert.equal(f.run('epicStarted(epicOf(rootOf()))'), false);
    f.c.parsedJson = JSON.parse(exportedJson);
    const jsonOk = await f.run("applyImportedSlice(parsedJson, { sourceLabel: 'JSON 备份', quiet: true })");
    assert.equal(jsonOk, true);
    assert.equal(f.run('epicOf(rootOf())[EP.title]'), '青云暗涌');
    assert.equal(f.run('mainState()[MAIN_TITLE]'), '第二章 暗流');
    assert.equal(f.run('settings().chapters["1"].标题'), '第一章 起风');
    assert.equal(f.run('settings().run.epicHistory.length'), 1);
});

test('reloaded settings keep live story/chapters/run synced to active slice (no stale epic-only snapshot)', async () => {
    const f = fixture();
    // 1) 旧卡早期只有篇章，存盘后“刷新浏览器”（JSON 反序列化使顶层与 s.chats[key] 断开引用）
    f.run(`
        settings().story.史诗 = { ...emptyEpic(), 标题: '长夜微明', 章内容: ['第一章', '第二章'], 更新到第几章: 0 };
        persistChatSlice();
        const raw = JSON.parse(JSON.stringify(extension_settings[ID]));
        extension_settings[ID] = raw;
    `);
    // 2) 刷新后在旧卡继续推进：写主线、细拍、进度、支线、插曲、间章与章节史（不关面板，不手动调 persistChatSlice）
    await f.run(`(async () => {
        await patchMain({
            ...emptyMain(),
            标题: '第一章 雨夜重逢',
            拍: ['雨巷偶遇', '客栈避雨', '旧事重提'],
            当前拍: 2,
            细分表: { 2: { 标题: '客栈夜谈', 分析: '拉近距离', 格: ['卸伞烤火', '试探旧账'], 当前: 2 } },
        });
        await patchEntry('支线', 't1', { 标题: '寻玉佩', 状态: '进行中', 目标: '找回残玉', 落点: '当铺线索', 开始: '12', 已落: false });
        await patchEntry('插曲', 'i1', { 标题: '煮茶闲话', 状态: '待演', 内容: '檐下听雨', 接在: '第 2 拍后', 已落: false });
        settings().story.间章 = { ...emptyInterlude(), 标题: '晨雾茶肆', 进行中: false, 拍: ['买早点'], 当前画面: 1 };
        settings().chapters = { 1: { 标题: '序章 别离', 章目标: '启程' } };
        save();
    })()`);

    // 3) 此时 s.chats[chatSliceKey] 必须已经同步包含全部最新状态，而非停在旧的“仅篇章”副本
    const activeKey = f.run('settings().chatSliceKey');
    const savedSlice = f.run(`store().chats[${JSON.stringify(activeKey)}]`);
    assert.equal(savedSlice.story.史诗.标题, '长夜微明');
    assert.equal(savedSlice.story.主线.标题, '第一章 雨夜重逢');
    assert.equal(savedSlice.story.主线.当前拍, 2);
    assert.equal(savedSlice.story.主线.细分表[2].当前, 2);
    assert.equal(savedSlice.story.支线.t1.标题, '寻玉佩');
    assert.equal(savedSlice.story.插曲.i1.标题, '煮茶闲话');
    assert.equal(savedSlice.chapters['1'].标题, '序章 别离');
});

test('globalStory card switch preserves full progress (beats, subdiv, interlude, threads, interludes, chapters) across chat-load race', async () => {
    const f = fixture({ extraModel: true });
    f.seed();
    // 补充完整状态：主线第 2 拍且细分在第 2 段、活跃支线、待演插曲、章节史（仅在 story.章节史 中）
    f.run(`
        settings().story.主线.当前拍 = 2;
        settings().story.主线.细分表[2].当前 = 2;
        settings().story.支线 = {
            $meta: { extensible: true },
            t_active: { 标题: '药铺暗账', 状态: '进行中', 目标: '查账本', 落点: '抓到内鬼', 开始: '2', 已落: false },
            t_done: { 标题: '已完支线', 状态: '已完成', 目标: '旧事', 落点: '收官', 开始: '1', 已落: true },
        };
        settings().story.插曲 = {
            $meta: { extensible: true },
            i_wait: { 标题: '廊下偶遇', 状态: '待演', 内容: '小段闲聊', 接在: '第 2 拍后', 已落: false },
        };
        settings().story.章节史 = { $meta: { extensible: true }, 1: { 标题: '第一章 起风', 章目标: '立稳脚跟' } };
        settings().chapters = {};
        save();
    `);
    for (let i = 0; i < 12; i++) f.host.chat.push(aiReply(`旧卡楼 ${i + 1}`));
    await f.run('setGlobalStoryMode(true, { quiet: true })');

    // 模拟酒馆切卡竞态：chatId 先切到新卡，但 ctx.chat 一瞬间还留着旧卡的 12 楼；随后才换成新卡的 1 楼与新 MVU（当前拍 = 1）
    f.host.characterId = 1;
    f.host.name = 'chat-new-card-race';
    f.run('settings()'); // 在旧 12 楼上完成了初次 rebase（lastCount = 12, rebasedForChat = 新卡）
    f.host.chat.splice(0, f.host.chat.length, aiReply('新卡开场第一楼'));
    f.currentData().stat_data[model.NS] = { 主线: { 当前拍: 1, 本拍已落: false } };

    // 新卡落地心跳：不得把已带过来的当前拍 2 误退回 1
    await f.run('ensureNamespace()');
    await f.run('evaluateDirector()');

    assert.equal(f.run('epicOf(rootOf())[EP.title]'), '青云暗涌');
    assert.equal(f.run('mainState()[MAIN_TITLE]'), '第二章 暗流');
    assert.equal(f.run('currentBeat(mainState())'), 2, 'chat-load race must not roll transferred beat back to 1');
    assert.equal(f.run('subdivActive(mainState()).current'), 2, 'subdiv segment progress must be preserved');
    assert.equal(f.run('settings().story.支线.t_active.状态'), '进行中', 'active thread must survive card switch');
    assert.equal(f.run('settings().story.支线.t_active.开始'), '1', 'active thread floor cursor rebased to new card count');
    assert.equal(f.run('settings().story.支线.t_done.开始'), '1', 'completed thread untouched');
    assert.equal(f.run('settings().story.插曲.i_wait.状态'), '待演', 'interlude preserved');
    assert.equal(f.run('settings().chapters["1"].标题'), '第一章 起风', 'chapter history reconciled bidirectionally');
    assert.equal(f.currentData().stat_data[model.NS].主线.当前拍, 2, 'transferred beat synced into new card MVU');
});

test('switching from short card to long card rebases active thread cursor so sweepThreads does not auto-stall it', async () => {
    const f = fixture();
    f.seed();
    f.host.chat.push(aiReply('旧卡第 1 楼'), aiReply('旧卡第 2 楼'));
    f.run(`
        settings().story.支线 = {
            $meta: { extensible: true },
            t_short: { 标题: '密信线索', 状态: '进行中', 目标: '截获密信', 落点: '拿到火漆印', 开始: '2', 已落: false },
        };
        save();
    `);
    await f.run('setGlobalStoryMode(true, { quiet: true })');

    // 切到一个已经有 40 楼的新卡（40 - 2 = 38 >= budget 24，如果不重基会被 sweepThreads 秒杀收尾）
    f.host.characterId = 1;
    f.host.name = 'chat-long-target';
    f.host.chat.splice(0, f.host.chat.length);
    for (let i = 0; i < 40; i++) f.host.chat.push(aiReply(`新卡既有楼 ${i + 1}`));
    f.currentData().stat_data[model.NS] = { 主线: { 当前拍: 1, 本拍已落: false } };

    await f.run('evaluateDirector()');
    assert.equal(f.run('settings().story.支线.t_short.开始'), '40');
    assert.equal(f.run('settings().story.支线.t_short.状态'), '进行中');
});

test('nsHasState detects threads, interludes, interlude chapter, and subdivs even without epic/main', () => {
    assert.equal(model.nsHasState({}), false);
    assert.equal(model.nsHasState({ 史诗: model.emptyEpic(), 主线: model.emptyMain(), 间章: model.emptyInterlude(), 支线: { $meta: { extensible: true } }, 插曲: { $meta: { extensible: true } }, 章节史: { $meta: { extensible: true } } }), false);
    assert.equal(model.nsHasState({ 支线: { t1: { 标题: '独行支线' } } }), true);
    assert.equal(model.nsHasState({ 插曲: { i1: { 标题: '小插曲' } } }), true);
    assert.equal(model.nsHasState({ 间章: { ...model.emptyInterlude(), 进行中: true, 标题: '雨夜日常' } }), true);
});
