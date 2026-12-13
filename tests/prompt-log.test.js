// ★ 0.63.0（用户提的）：「👁 提示词」—— 能看最终真正发给设计模型的那两条消息。
// 这里验三件事：请求原文确实被记下来、只留最近 6 条、按聊天分开（不串味）。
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
    return {host, c, run};
}

test('askOracle records the exact system and user messages it sends', () => {
    assert.ok(/rememberOracleRequest\(\{ task, system, user \}\);/.test(source), 'askOracle 里要真的记下来');
    const f = fixture();
    f.run("rememberOracleRequest({task:'epic',system:'系统提示词全文',user:'用户消息全文'})");
    const log = f.run('oracleRequests');
    assert.equal(log.length, 1);
    assert.equal(log[0].task, 'epic');
    assert.equal(log[0].system, '系统提示词全文');
    assert.equal(log[0].user, '用户消息全文');
});

test('only the latest six requests are kept', () => {
    const f = fixture();
    for (let i = 0; i < 9; i += 1) {
        f.run(`rememberOracleRequest({task:'chapter',system:'S${i}',user:'U${i}'})`);
    }
    const log = f.run('oracleRequests');
    assert.equal(log.length, 6);
    assert.equal(log[5].system, 'S8', '最新的在最后');
});

test('requests are kept per chat so another story cannot leak in', () => {
    const f = fixture();
    f.run("rememberOracleRequest({task:'chapter',system:'A 的系统',user:'A 的用户'})");
    f.host.name = 'chat-b';
    f.run("rememberOracleRequest({task:'chapter',system:'B 的系统',user:'B 的用户'})");
    const sameChat = f.run("oracleRequests.filter((item) => item.chat === chatKey()).map((item) => item.system)");
    assert.deepEqual(JSON.parse(JSON.stringify(sameChat)), ['B 的系统']);
    f.host.name = 'chat-a';
    const back = f.run("oracleRequests.filter((item) => item.chat === chatKey()).map((item) => item.system)");
    assert.deepEqual(JSON.parse(JSON.stringify(back)), ['A 的系统']);
});

test('the viewer labels each request with time, task name and size', () => {
    const f = fixture();
    f.run("rememberOracleRequest({task:'subdiv',system:'12345',user:'678'})");
    const label = f.run("promptLogLabel(oracleRequests[0])");
    assert.match(label, /^\d{2}:\d{2}:\d{2} · 细分 · 8 字$/);
});
