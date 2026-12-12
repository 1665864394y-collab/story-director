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
