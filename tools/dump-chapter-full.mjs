// 打印「生成章节 / 拍（task=chapter）」真正发给故事神谕的两条消息（system + user）。
// 用法：node tools/dump-chapter-full.mjs [next|partial|regen]
//   next    = 设计下一章（含拆分拍）
//   partial = 局部重排剩下的拍（已演前 2 拍）
//   regen   = 重新生成本章（整章推倒重写）
// 说明：世界书与近期对话不是插件注入的内容 —— 这份脚本里用占位文字代替。
import fs from 'node:fs';
import vm from 'node:vm';
import * as model from '../model.js';
import {createMessageRefreshQueue} from '../message-render.js';

const mode = process.argv[2] || 'next';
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
// 造一套现场：next = 上一章（名单出来）已全部演完；partial / regen = 当前章（名单之后）演到第 3 拍
const seedTitle = mode === 'next' ? '名单出来' : '名单之后';
const seedBeat = mode === 'next' ? 4 : 3;
run(`settings().story.主线={...emptyMain(),标题:'${seedTitle}',篇章:'旧画册的线索',范围:'画室、评奖经办处、导师的办公室',
       章目标:'弄清名额是怎么被换的',拍:['她去经办处问，被挡回来','她在走廊听见那学生通电话','她直接找上那学生问名单的事'],当前拍:${seedBeat}};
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

const titles = {
    next: '设计下一章（生成整章 + 拍）',
    partial: '只重排剩下的拍（保留已演部分）',
    regen: '重新生成本章（整章推倒重写）',
};
const whenToUse = {
    next: '这章还没开时点「设计下一章」、或自动开章时发送；「立刻开篇」也会用到（先发篇章提示词，再发这一份开第一章）。一次设计出这一章并拆成拍。',
    partial: '在「主线」页点「只重排剩下的拍」时发送（不是「细分一拍」）：这一章已经演了前 2 拍，保留已演的拍，只重新设计还没演的拍。',
    regen: '在「当前」页或「主线」页点「重新生成本章」、或正文模型回报这章走不通需要重设时发送：整章推倒重来，拍从 1 开始。',
};
const keep = mode === 'partial' ? 2 : 0;
const remaining = mode === 'partial' ? 3 : 0;
const regenerate = mode === 'partial' || mode === 'regen';
const rejected = mode === 'regen' ? { note: '正文模型在落笔时判定当前的拍在这个场景里站不住：她此刻不可能单独见到经办人。' } : null;
const userText = mode === 'partial'
    ? [
        '这是一次**局部重排**，只重写剩下的拍：',
        '已经演过的 2 拍（不要重演、不要推翻它们造成的既成事实）：1. 她去经办处问，被挡回来；2. 她在走廊听见那学生通电话',
        '需要重排的剩余内容（原计划）：3. 她直接找上那学生问名单的事',
        '请按现在的处境重新设计，并且**只给剩余的拍**（1~1 拍，不要超过 1 拍，也不用硬拆凑满）。',
        '章标题 / 分卷 / 范围 / 章目标 可以照原样给回，也可以按新的处境微调——但这一章的定位不要变。',
    ].join('\n')
    : '';

const opts = `{ regenerate:${regenerate}, rejected:${JSON.stringify(rejected)}, keep:${keep}, remaining:${remaining} }`;
const args = `{ regenerate:${regenerate}, rejected:${JSON.stringify(rejected)}, keep:${keep}, remaining:${remaining}, epicMode:'' }`;
const builtin = run(`buildChapterSystemPrompt(${opts})`);
const system = run(`configuredSystemPrompt(buildChapterSystemPrompt(${opts}), ${JSON.stringify({ task: 'chapter', regenerate, rejected, keep, remaining } )})`);
const user = await run(`buildUserPrompt('chapter', ${JSON.stringify(userText)}, { critique: '', regenerate:${regenerate}, keep:${keep} })`);

const out = [];
out.push(`# ${titles[mode] || mode} · 真正发给故事神谕的两条消息 · 全文\n`);
out.push(`> 什么时候用：${whenToUse[mode]}\n`);
out.push('> 由 `tools/dump-chapter-full.mjs` 用真实函数生成；世界书/近期对话不是插件注入，用占位文字替代。\n');
out.push('\n## ① 系统提示词（system）\n\n```text\n' + system + '\n```\n');
out.push('\n## ② 用户消息（user）\n\n```text\n' + user + '\n```\n');
process.stdout.write(out.join(''));
