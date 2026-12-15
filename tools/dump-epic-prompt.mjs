// 打印「生成篇章（建立新的一部 / 重新校准 / 篇章检查）」时真正发给故事神谕的两条消息。
// 用法：node tools/dump-epic-prompt.mjs [establish|evolve|audit]
// 说明：世界书与近期对话不是插件注入的内容 —— 这份脚本里用占位文字代替。
import fs from 'node:fs';
import vm from 'node:vm';
import * as model from '../model.js';
import {createMessageRefreshQueue} from '../message-render.js';

const mode = process.argv[2] || 'establish';
const source = fs.readFileSync(new URL('../index.js', import.meta.url), 'utf8');
const code = source.slice(0, source.indexOf('\nlet appReady = false;'))
    .replace(/^import [\s\S]*? from ['"][^'"]+['"];\s*/gm, '')
    .replaceAll('import.meta.url', JSON.stringify(new URL('../index.js', import.meta.url).href));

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
        StoryOracleAPI: {
            context: {
                getContext: () => host,
                buildWorldInfo: async () => '{此处为正文相关信息（世界书设定）}',
                buildTranscript: () => '{此处为正文相关信息（近期对话）}',
            },
            run: async () => '<StoryChapters>旧结果</StoryChapters>',
        },
        setTimeout: () => 1, clearTimeout: noop}});
vm.runInContext(code, c, {filename: 'index.js'});
const run = (s) => vm.runInContext(s, c);
run('settings().run.chatId=chatKey();settings().run.armedAt=0;');
// 造一套现场：当前主线、当前篇章、章节史、旧篇章名单
run(`settings().story.主线={...emptyMain(),标题:'名单之后',篇章:'旧画册的线索',范围:'画室、评奖经办处、导师的办公室',
       章目标:'弄清名额是怎么被换的',拍:['她去经办处问，被挡回来','她在走廊听见那学生通电话'],当前拍:2};
    settings().story.史诗={...emptyEpic(),标题:'旧画册的线索',
       篇章:'她要在导师与自己的画之间选一个：画室的位置、评奖的名额、那份她不敢承认的天赋。',
       章内容:['她第一次在画室通宵，被导师撞见，两人因为一笔颜色吵起来。','名单出来时，她的名字被换成了导师的另一个学生。','她去找经办人问清楚，撞见那学生正在替导师处理旧事。','决赛那天她把画换了。'],
       大高潮:'第 4 章 · 决赛那场换画',伏笔:['导师桌上那份旧名单'],既成事实:'评奖名额已经被换过一次；导师知道她看过那份名单。','更新到第几章':2};
    settings().story.章末史={};
    settings().story.章节史={'1':{标题:'画室通宵',章目标:'把撕掉的画重新裱起来'},'2':{标题:'名单出来',章目标:'弄清名额是怎么被换的'}};
    settings().story.间章=emptyInterlude();
    settings().run.retiredEpics=[{title:'更早的一部',chapters:['旧甲','旧乙'],why:'finished'}];
    settings().beatTarget=5; settings().chaptersPerEpic=4; settings().intensity='normal'; settings().tone='auto';
    settings().oracleWorldInfo='char'; settings().storyTranscript=true;
    settings().run.epicHistory=[];`);

const out = [];
const titles = {
    establish: '重新定篇章（换一部）',
    evolve: '按现在的情况重新校准',
    audit: '篇章检查',
};
const whenToUse = {
    establish: '上一部篇章翻篇 / 还没有篇章，点「重新定篇章（换一部）」或自动开新的一部时发送：定下接下来这一部并排好章表。',
    evolve: '一章演完、剧情偏离原本走向时点「按现在的情况重新校准」发送：只改还没演的章，已演过的章不动。',
    audit: '一章刚演完时自动发送：检查往后还没演的章在「已发生的事」之后还走不走得通；走得通就原样照抄回来，默认不动。',
};
out.push(`# 生成篇章（mode=${mode}）真正发给故事神谕的两条消息 · 全文\n`);
out.push(`> 什么时候用：${whenToUse[mode]}\n`);
out.push('> 由 `tools/dump-epic-prompt.mjs` 用真实函数生成；世界书/近期对话不是插件注入，用占位文字替代。\n');

const system = run(`configuredSystemPrompt(buildEpicSystemPrompt({mode:'${mode}',tone:toneDirective(settings().tone),chapter:${mode === 'establish' ? 0 : 2}}),{task:'epic',regenerate:false,rejected:null,keep:0,remaining:0,epicMode:'${mode}'})`);
const user = await f_await(run, `buildUserPrompt('epic', '', {replacingEpic:${mode === 'establish'},epicMode:'${mode}'})`);

out.push('\n## ① 系统提示词（system）\n\n```text\n' + system + '\n```\n');
out.push('\n## ② 用户消息（user）\n\n```text\n' + user + '\n```\n');
process.stdout.write(out.join(''));

function f_await(runFn, expr) {
    return runFn(expr);
}
