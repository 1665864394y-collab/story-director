// ★ 0.62.0（用户提的）：篇章要有历史版本 —— 重新校准之后不满意，能翻回上一版，
// 或者"以某一版为基础"再改一次。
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

// vm 里造出来的数组/对象跟测试不在同一个 realm，deepEqual 前先过一遍 JSON
const j = (value) => JSON.parse(JSON.stringify(value));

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
        settings().story.史诗={...emptyEpic(),标题:'第一版',章内容:['甲一','甲二','甲三','甲四'],
            '更新到第几章':${written}};
        settings().story.间章=emptyInterlude();
        settings().run.epicHistory=[];`);
}

const block = (title, chapters) => `<StoryEpic>
标题: ${title}
篇章: 这一部在争一件旧事。
章内容:
${chapters.map((text, i) => `${i + 1}. ${text}`).join('\n')}
大高潮: 第 4 章 · 收场
伏笔: 旧名单
既成事实: 名额被换过一次
</StoryEpic>`;

test('calibrating keeps the previous version in the history list', async () => {
    const f = fixture();
    seedEpic(f.run, {written: 2});
    f.c.window.StoryOracleAPI.run = async () => block('第二版', ['乙一', '乙二', '乙三', '乙四']);
    await f.run("generateEpic({quiet:true,force:true,mode:'evolve',entry:2})");
    const history = j(f.run('settings().run.epicHistory'));
    assert.equal(history.length, 1, '校准前那一版应该被留进历史');
    assert.equal(history[0]['标题'], '第一版');
    assert.deepEqual(history[0]['章内容'], ['甲一', '甲二', '甲三', '甲四']);
    assert.equal(history[0]['更新到第几章'], 2, '历史里要记住当时的进度');
    assert.equal(history[0].why, 'evolve');
    // 0.61.1 的规则：已经演过的两章不许改，所以新一版的前两章被钉回旧的，只换了后两章
    assert.deepEqual(j(f.run('epicChapters(epicOf(rootOf()))')), ['甲一', '甲二', '乙三', '乙四']);
});

test('restoring an old version brings chapters and progress back, and keeps what it replaced', async () => {
    const f = fixture();
    seedEpic(f.run, {written: 2});
    f.c.window.StoryOracleAPI.run = async () => block('第二版', ['乙一', '乙二', '乙三', '乙四']);
    await f.run("generateEpic({quiet:true,force:true,mode:'evolve',entry:2})");
    const id = f.run('settings().run.epicHistory[0].id');
    assert.equal(await f.run(`restoreEpicVersion(${JSON.stringify(id)})`), true);
    assert.equal(f.run("settings().story.史诗['标题']"), '第一版');
    assert.deepEqual(j(f.run('epicChapters(epicOf(rootOf()))')), ['甲一', '甲二', '甲三', '甲四']);
    assert.equal(f.run("settings().story.史诗['更新到第几章']"), 2);
    const history = j(f.run('settings().run.epicHistory'));
    assert.equal(history[history.length - 1].why, 'restore', '被恢复覆盖的那一版也要留一份，能再切回去');
    assert.deepEqual(history[history.length - 1]['章内容'], ['甲一', '甲二', '乙三', '乙四']);
});

test('saving by hand leaves a version, and identical versions are not duplicated', () => {
    const f = fixture();
    seedEpic(f.run, {written: 1});
    assert.equal(f.run("rememberEpicVersion(epicOf(rootOf()),{why:'manual'})"), true);
    assert.equal(f.run("rememberEpicVersion(epicOf(rootOf()),{why:'manual'})"), false, '内容没变就不该重复记');
    assert.equal(f.run('epicHistoryCount()'), 1);
});

test('the history keeps only the latest twelve versions', () => {
    const f = fixture();
    seedEpic(f.run, {written: 1});
    for (let i = 0; i < 20; i += 1) {
        f.run(`settings().story.史诗['章内容']=['版本${i}一','版本${i}二'];`
            + "rememberEpicVersion(epicOf(rootOf()),{why:'manual'})");
    }
    const history = j(f.run('settings().run.epicHistory'));
    assert.equal(history.length, 12);
    assert.equal(history[history.length - 1]['章内容'][0], '版本19一');
});

// ★ 0.63.4：只有在「换新的一部」时才把旧章表当"不许换皮"的参照；
// 在同一部上校准/带朱批改时，旧版是要改的对象，不该再被列成"不许写成一样"。
test('old chapter tables only appear when replacing the whole epic', () => {
    const f = fixture();
    seedEpic(f.run, {written: 2});
    f.run("settings().run.retiredEpics=[{title:'更早的一部',chapters:['旧甲','旧乙'],why:'finished'}]");
    const fresh = f.run("antiRepeatBlock('epic',{replacingEpic:true,epicMode:'establish'})");
    assert.match(fresh, /上一部篇章/);
    assert.equal((fresh.match(/上一部篇章/g) || []).length, 1, '只列最近一部，不堆两部落');
    const evolve = f.run("antiRepeatBlock('epic',{epicMode:'evolve'})");
    assert.equal(evolve.includes('上一部篇章'), false, '校准同一部时不该把旧章表当"不许换皮"的对象');
    const audit = f.run("antiRepeatBlock('epic',{epicMode:'audit'})");
    assert.equal(audit.includes('上一部篇章'), false);
});
// ★ 0.64.0（按替换指南）：用例 A —— 未演废稿不污染伏笔与"已经讲过的"
test('an unplayed draft does not pollute hooks or the already-told list', () => {
    const f = fixture();
    seedEpic(f.run, {written: 0});
    f.run("settings().story.史诗['伏笔']=['废稿伏笔甲','废稿伏笔乙']");
    const focused = f.run("focusedStateBlock('epic',{replacingEpic:true})");
    assert.match(focused, /尚未在正文中演过/);
    assert.equal(focused.includes('还没兑现的伏笔'), false, '未演废稿的 hooks 不该注入');
    const anti = f.run("antiRepeatBlock('epic',{replacingEpic:true,epicMode:'establish'})");
    assert.match(anti, /上一版作废草稿/);
    assert.equal(anti.includes('=== 上一部篇章'), false, '废稿不该被当成已经讲过的');
});

// ★ 0.65.0（按替换指南 v2）：用例 B —— 弹窗包装过的钉住要求与本次要求相同时只注入一遍
test('a wrapped pinned request equal to the extra request appears only once', async () => {
    const f = fixture();
    seedEpic(f.run, {written: 2});
    f.run("settings().run.epicPin='进一步发展感情线'");
    const wrapped = model.userAskText('进一步发展感情线', 'epic');
    const user = await f.run(`buildUserPrompt('epic', ${JSON.stringify(wrapped)}, {replacingEpic:false, epicMode:'evolve'})`);
    const hits = (String(user).match(/进一步发展感情线/g) || []).length;
    assert.equal(hits, 1, '带 userAskText 前缀的同样要求不该发两遍；实际出现 ' + hits + ' 次');
});

// ★ 0.65.0（按替换指南 v2）：未演废稿里的既成事实不能硬拔高关系阶段
test('an unplayed draft ledger is labelled as reference, not as settled fact', () => {
    const f = fixture();
    seedEpic(f.run, {written: 0});
    f.run("settings().story.史诗['既成事实']='两人已进入向松动卸防、纳入私界过渡的关键阶段'");
    const focused = f.run("focusedStateBlock('epic',{replacingEpic:true})");
    assert.match(focused, /参考前序事实/, '未演废稿的事实要标为参考');
    assert.equal(focused.includes('既成事实：'), false, '未演废稿不该用硬断言的 既成事实 标签');
    assert.match(focused, /以「近期对话」和用户说明的真实阶段为准/);
});