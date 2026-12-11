// 打印「间章」实际会发给模型的文本（改提示词 / 改画面数后用来核对口径）。
// 用法：node tools/dump-interlude-prompt.mjs [画面数]
// 依赖仓库里的 index.js / model.js，不需要酒馆运行。
import fs from 'node:fs';
import vm from 'node:vm';
import * as model from '../model.js';

const source = fs.readFileSync(new URL('../index.js', import.meta.url), 'utf8');
function sliceFn(name) {
  const start = source.search(new RegExp(`(?:async )?function ${name}\\(`));
  if (start < 0) throw new Error('missing ' + name);
  return source.slice(start, source.indexOf('\n}\n', start) + 2);
}
function sliceArr(name) {
  const start = source.indexOf(`const ${name} = [`);
  const end = source.indexOf('\n];', start) + 3;
  return source.slice(start, end);
}

const main = {
  ...model.emptyMain(),
  [model.MAIN_TITLE]: '夜谈',
  [model.MAIN_ARC]: '第二卷',
  [model.MAIN_GOAL]: '把账本的事挑明',
  [model.MAIN_BEATS]: ['一·相遇', '二·试探', '三·摊牌'],
  [model.KEY_BEAT]: 3,
};
const count = Number(process.argv[2]) || 0;
const s = { interludeBeats: 3, intensity: 'normal', run: { lastInterlude: '雨后修船' } };
const root = { [model.NS]: { 主线: main } };

const ctx = vm.createContext({
  ...model,
  console,
  settings: () => s,
  rootOf: () => root,
  INTENSITIES: { normal: { label: '自然推进' } },
  BEAT_MAX: 8,
  toNumber: model.toNumber,
});
vm.runInContext(
  sliceArr('COMMON_RULES') + '\n' + sliceArr('DESIGN_BOTH') + '\n' + sliceFn('buildInterludeChapterSystemPrompt') +
  '\n\nglobalThis.__out = buildInterludeChapterSystemPrompt({ count: ' + count + ' });',
  ctx,
);
console.log(`===== 间章系统提示词（count=${count || '默认(取设定 interludeBeats=3)'}）=====`);
console.log(ctx.__out);

console.log('\n\n===== 用户消息里追加的「要求 / 朱批」原文 =====');
console.log(model.userAskText('这次换个场合，别又在铺子里吃饭', 'interlude'));
console.log('---');
console.log(model.critiqueText('抢戏了，把主线该演的事提前演掉了', 'interlude'));

console.log('\n\n===== 正文注入块（间章生效时）=====');
const il = { title: '雨后修船', scene: '船坞的檐下', beats: ['她分好食物', '有人送来了坏掉的东西'], current: 1 };
console.log(model.renderInterludeChapterSection(il, { banUserAction: true }).lines.join('\n'));
