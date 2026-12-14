// 把「故事导演自用版」会注入给正文模型的各块提示词原样打出来（用于核对 / 交付全文）。
// 用法：node tools/dump-injections.mjs > 输出文件.md
// 只调 model.js 里真实的 render 函数，不改任何状态。
import * as M from '../model.js';

const out = [];
const h = (title) => out.push(`\n\n## ${title}\n`);
const code = (text) => out.push('\n```text\n' + String(text).trimEnd() + '\n```\n');

function sampleMain(over = {}) {
  return {
    ...M.emptyMain(),
    [M.MAIN_TITLE]: '名单之后',
    [M.MAIN_ARC]: '旧画册的线索',
    [M.MAIN_SCOPE]: '画室、评奖经办处、导师的办公室',
    [M.MAIN_GOAL]: '弄清名额是怎么被换的',
    [M.MAIN_BEATS]: ['她去经办处问，被挡回来', '她在走廊听见那学生通电话', '她把听到的告诉导师'],
    [M.KEY_BEAT]: 2,
    ...over,
  };
}
const root = {
  [M.NS]: {
    章节史: {
      1: { 标题: '画室通宵', 章目标: '把撕掉的画重新裱起来' },
      2: { 标题: '名单出来', 章目标: '弄清名额是怎么被换的' },
    },
  },
};

h('① 注入头（renderInjectionHeader）—— 主线');
code(M.renderInjectionHeader({ banUserAction: true, mode: 'main' }).join('\n'));
h('① 注入头 —— 间章');
code(M.renderInjectionHeader({ banUserAction: true, mode: 'interlude' }).join('\n'));

h('② 主线块（renderMainSection）—— 正常（当前第 2 拍 / 共 3 拍）');
code(M.renderMainSection(sampleMain(), { maxBeats: 8, root, banUserAction: true }).lines.join('\n'));

h('② 主线块 —— 本章拍已全部演完（当前拍 4 > 3）');
code(M.renderMainSection(sampleMain({ [M.KEY_BEAT]: 4 }), { maxBeats: 8, root, banUserAction: true }).lines.join('\n'));

h('② 主线块 —— 还没有拍列表');
code(M.renderMainSection(sampleMain({ [M.MAIN_BEATS]: [], [M.KEY_BEAT]: 1 }), { maxBeats: 8, root, banUserAction: true }).lines.join('\n'));

h('② 主线块 —— 条件追加段落（这一拍已经落了在等换拍 / 连着几轮没落 / 缺铺垫 / 调整过）');
code(M.renderMainSection(sampleMain(), {
  maxBeats: 8, root, banUserAction: true,
  landedHold: '第 2 拍', focusStale: '第 2 拍已经连着 3 轮了', setupNote: '缺铺垫：她为什么会主动问起这笔账', beatNote: '改成在茶楼被叫住',
}).lines.slice(-40).join('\n'));

h('② 主线块 —— 大纲遵循强化开启（当前拍锚点 + 叙事契约）');
code(M.renderMainSection(sampleMain({ [M.MAIN_ANCHORS]: ['她拿到一份名单复印件', '复印件上少了一个名字', '导师看见她拿着复印件'] }), {
  maxBeats: 8, root, banUserAction: true, strengthenOutline: true,
}).lines.join('\n'));

h('③ 细分块（renderSubdivSection）—— 第 2 拍展开成 3 段，正在演第 2 段');
code(M.renderSubdivSection(sampleMain(), { beat: 2, title: '问她', items: ['她把茶推过去，先问闲话', '她提起名单，对方手指顿了一下', '对方承认是自己换的'], current: 2 }, { banUserAction: true }).lines.join('\n'));

h('③ 细分块 —— landedHold / focusStale');
code(M.renderSubdivSection(sampleMain(), { beat: 2, title: '问她', items: ['甲', '乙'], current: 1 }, { banUserAction: true, landedHold: '第 2 拍第 1 段', focusStale: '这一段已经连着 3 轮了' }).lines.join('\n'));

h('④ 间章块（renderInterludeChapterSection）—— 3 个画面，正在第 2 个');
{
  const ch = {
    ...M.emptyInterlude(),
    [M.IL.active]: true, [M.IL.title]: '雨后修船', [M.IL.scene]: '船坞的檐下',
    [M.IL.beats]: ['她把船里的水舀出来', '有人送来一块碎掉的桨', '工匠说那桨不是这里的木头'],
    [M.IL.beat]: 2,
  };
  code(M.renderInterludeChapterSection(ch, { maxBeats: 8, banUserAction: true }).lines.join('\n'));
}

h('⑤ 支线块（renderThreadsSection）');
{
  const thread = { id: 't1', 标题: '旧名单的出处', 目标: '查清名单是谁定的', 切入: '名单少了一个名字', 落点: '有人说出定名单的人', 状态: '进行中' };
  code(M.renderThreadsSection([thread], { keep: 2, banUserAction: true }).lines.join('\n'));
}

h('⑥ 插曲块（renderInterludeSection）');
{
  const side = { id: 'i1', 标题: '茶馆的闲话', 内容: '两个茶客说起名单的事', 状态: '待演' };
  code(M.renderInterludeSection([side], 2, { keep: 1, banUserAction: true }).lines.join('\n'));
}

h('⑦ 变量契约块（renderContractSection）—— 主线 · 正文模型自己写变量');
code(M.renderContractSection({ banUserAction: true, mode: 'main', beat: '第 2 拍 / 共 3 拍：她在走廊听见那学生通电话' }).join('\n'));

h('⑦ 变量契约块 —— 主线 · 额外变量模型回填（landingBy=extra）');
code(M.renderContractSection({ banUserAction: true, mode: 'main', beat: '第 2 拍 / 共 3 拍：她在走廊听见那学生通电话', landingBy: 'extra' }).join('\n'));

h('⑦ 变量契约块 —— 间章');
code(M.renderContractSection({ banUserAction: true, mode: 'interlude', beat: '第 2 个画面：有人送来一块碎掉的桨' }).join('\n'));

h('⑦ 变量契约块 —— 没有要演的拍');
code(M.renderContractSection({ banUserAction: true, mode: 'main', beat: '' }).join('\n'));

h('⑦ 变量契约块 —— 大纲遵循强化开启');
code(M.renderContractSection({ banUserAction: true, mode: 'main', beat: '第 2 拍 / 共 3 拍：她在走廊听见那学生通电话', strengthenOutline: true, anchor: '她拿到一份名单复印件' }).join('\n'));

h('⑦ 变量契约块 —— 大纲遵循强化 · 本章收尾阶段');
code(M.renderContractSection({ banUserAction: true, mode: 'main', beat: '', strengthenOutline: true, anchor: '她拿到一份名单复印件', chapterClosing: true }).join('\n'));

h('⑦ 变量契约块 —— Coop 时段');
code(M.renderContractSection({ banUserAction: true, mode: 'coop' }).join('\n'));

h('⑧ 节奏行（INTENSITIES，接在主线/间章/细分块后面）');
for (const [key, item] of Object.entries({
  seed: { label: '只铺垫', directive: '只埋伏笔与暗示（异样的细节、巧合、欲言又止），本拍的事件暂不正面发生。' },
  normal: { label: '自然推进', directive: '每个场景让事态朝本拍的目标靠近一小步，铺垫成熟时自然引发。' },
  push: { label: '尽快引爆', directive: '在接下来一至两个场景内让本拍的事件正面发生；仍须立足于已有铺垫。' },
})) {
  out.push(`\n\`${key}\`：\n`);
  code(`整体节奏按「${item.label}」把握：${item.directive}`);
}

h('⑨ 固定拼接的页脚 / 末行');
code('</story_director_status>');
code('（支线与插曲都是配菜：与主线冲突时，永远先照顾主线当前那一拍。）');

process.stdout.write(`# 故事导演（自用版）注入给正文模型的提示词 · 全文\n\n` +
  `> 由 \`tools/dump-injections.mjs\` 调用 model.js 的真实 render 函数生成；不带角色卡/世界书/正文楼层（那些不是本插件注入的）。\n` +
  out.join(''));
