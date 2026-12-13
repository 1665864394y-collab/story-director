// 打印「章（主线）」生成时**实际发给模型的系统提示词**——用来核对某次改动有没有动到它。
// 用法：node tools/dump-chapter-prompt.mjs [某版 index.js 的路径] [all|partial|regen]
//   不给路径 = 用仓库里当前的 index.js；给了就按那份（干净的旧版存档也能跑，用来做逐字节对比）。
import fs from 'node:fs';
import vm from 'node:vm';
import * as model from '../model.js';

const { fileURLToPath } = await import('node:url');
const indexPath = process.argv[2] || fileURLToPath(new URL('../index.js', import.meta.url));
const source = fs.readFileSync(indexPath, 'utf8');

function sliceFn(name) {
    const start = source.search(new RegExp(`(?:async )?function ${name}\\(`));
    if (start < 0) throw new Error('missing function ' + name);
    return source.slice(start, source.indexOf('\n}\n', start) + 2);
}
function sliceArray(name) {
    const start = source.indexOf('const ' + name + ' = [');
    if (start < 0) throw new Error('missing array ' + name);
    return source.slice(start, source.indexOf('\n];', start) + 3);
}
function sliceObject(name) {
    const start = source.indexOf('const ' + name + ' = {');
    if (start < 0) throw new Error('missing object ' + name);
    return source.slice(start, source.indexOf('\n};', start) + 3);
}

const epic = {
    ...model.emptyEpic(),
    [model.EP.title]: '旧画册的线索',
    [model.EP.line]: '她要在导师与自己的画之间选一个：画室的位置、评奖的名额、那份她不敢承认的天赋。',
    [model.EP.chapters]: [
        '她第一次在画室通宵，被导师撞见，两人因为一笔颜色吵起来，画被撕掉一半。',
        '她把撕掉的画重新裱起来，投稿评奖；名单出来时，她的名字被换成了导师的另一个学生。',
        '她去找评奖的经办人问清楚，撞见那学生正在替导师处理一件更麻烦的旧事。',
        '决赛那天她把画换掉了。',
    ],
    [model.EP.climax]: '第 4 章 · 决赛那场换画',
    [model.EP.hooks]: ['导师桌上那份旧名单', '她没交出去的那张素描'],
    [model.EP.ledger]: '评奖名额已经被换过一次；导师知道她看过那份名单。',
    [model.EP.chapter]: 2,
};
const main = {
    ...model.emptyMain(),
    [model.MAIN_TITLE]: '名单之后',
    [model.MAIN_ARC]: '旧画册的线索',
    [model.MAIN_SCOPE]: '画室、评奖经办处、导师的办公室',
    [model.MAIN_GOAL]: '弄清名额是怎么被换的',
    [model.MAIN_BEATS]: ['她去经办处问，被挡回来', '她在走廊听见那学生通电话'],
    [model.KEY_BEAT]: 2,
};
const root = { [model.NS]: { [model.EPIC]: epic, 主线: main } };
const s = { beatTarget: 6, intensity: 'normal', tone: 'auto', chaptersPerEpic: 4 };

const ctx = vm.createContext({
    ...model,
    console,
    settings: () => s,
    rootOf: () => root,
    toneDirective: () => '',           // 两边都空：只比较与基调语料无关的那部分结构
    BEAT_MIN: 3,
    BEAT_MAX: 8,
    toNumber: model.toNumber,
    unwrap: model.unwrap,
});
vm.runInContext([
    sliceObject('INTENSITIES'),
    sliceArray('COMMON_RULES'),
    sliceArray('DESIGN_BOTH'),
    sliceArray('TONE_GUARD'),
    sliceFn('buildChapterSystemPrompt'),
    'globalThis.__new = buildChapterSystemPrompt();',
    'globalThis.__partial = buildChapterSystemPrompt({ remaining: 3, keep: 2 });',
    'globalThis.__regen = buildChapterSystemPrompt({ regenerate: true, rejected: { note: "缺铺垫：她为什么会主动问起这笔账" } });',
].join('\n'), ctx);

const which = process.argv[3] || 'all';
const out = which === 'all' ? ctx.__new : (which === 'partial' ? ctx.__partial : ctx.__regen);
process.stdout.write(String(out) + '\n');
