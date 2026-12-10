// 打印「拍内细分」实际会发给模型的文本（改提示词后用来核对口径）。
// 用法：node tools/dump-subdiv-prompt.mjs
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
  [model.KEY_BEAT]: 2,
};
const s = { subdivCount: Number(process.argv[2]) || 2, intensity: 'normal', beatTarget: 6 };
const root = { [model.NS]: { 主线: main } };

const ctx = vm.createContext({
  ...model,
  console,
  settings: () => s,
  rootOf: () => root,
  mainState: () => model.mainOf(root),
  currentAnchor: () => '',
  INTENSITIES: { normal: { label: '自然推进' } },
  toNumber: model.toNumber,
});
vm.runInContext(
  sliceArr('COMMON_RULES') + '\n' + sliceArr('DESIGN_BOTH') + '\n' + sliceFn('buildSubdivSystemPrompt') +
  '\n\nglobalThis.__out = buildSubdivSystemPrompt({});\nglobalThis.__outRejected = buildSubdivSystemPrompt({ rejected: { note: "缺铺垫：她为什么会主动问起这笔账" } });',
  ctx,
);
console.log('===== 系统提示词（默认，subdivCount=2）=====');
console.log(ctx.__out);
console.log('\n\n===== 带 rejected.note 时多出来的那段 =====');
const a = ctx.__out.split('\n');
const b = ctx.__outRejected.split('\n');
console.log(b.filter(l => !a.includes(l)).join('\n'));

console.log('\n\n===== 用户消息里追加的「要求 / 朱批」原文 =====');
console.log(model.userAskText('先试探再摊牌，别一次掀底牌', 'subdiv'));
console.log('---');
console.log(model.critiqueText('三格都在原地打转，没有往前推', 'subdiv'));

console.log('\n\n===== 正文注入块（细分生效时替换主线块）=====');
const sd = { beat: 2, title: '试探与旧账', items: ['她把茶推过来，先问闲话', '他提起旧账，她手指顿了一下'], current: 1 };
console.log(model.renderSubdivSection(main, sd, { banUserAction: true }).lines.join('\n'));
