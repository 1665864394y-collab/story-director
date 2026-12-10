// 从上游克隆里抽出「每一个提示词」的原文，拼成一份可读文档。
// 用法：node tools/dump-upstream-prompts.mjs
import fs from 'node:fs';
import path from 'node:path';

const root = path.resolve('..', 'story-director-src');
const out = path.resolve('..', '上游提示词原文.md');

const read = (f) => fs.readFileSync(path.join(root, f), 'utf8').split('\n');

function slice(lines, name, kind) {
    const head = kind === 'fn'
        ? new RegExp(`^(?:export )?(?:async )?function ${name}\\(`)
        : new RegExp(`^const ${name} = [\\[{]`);
    const start = lines.findIndex((line) => head.test(line));
    if (start < 0) return null;
    const closer = lines[start].match(/^const /) ? /^\];?$/ : /^\}$/;
    let end = lines.length - 1;
    for (let i = start + 1; i < lines.length; i += 1) {
        if (closer.test(lines[i])) { end = i; break; }
    }
    return { start, end, text: lines.slice(start, end + 1).join('\n') };
}

const idx = read('index.js');
const mdl = read('model.js');
const pf = read('prompt-fields.js');

const wanted = [
    ['index.js', idx, 'COMMON_RULES', 'const', '所有设计任务共用的铁律'],
    ['index.js', idx, 'TONE_GUARD', 'const', '「别往黑里滑」——跟着基调一起发给篇章/章节'],
    ['index.js', idx, 'DESIGN_BOTH', 'const', '设计通则（作品层面，篇章与章节都发）'],
    ['index.js', idx, 'DESIGN_SIDE', 'const', '支线层规则'],
    ['index.js', idx, 'buildChapterSystemPrompt', 'fn', '章节（主线拍列表）设计师的系统提示词'],
    ['index.js', idx, 'buildEpicSystemPrompt', 'fn', '篇章设计师的系统提示词'],
    ['index.js', idx, 'buildThreadSystemPrompt', 'fn', '支线设计师的系统提示词'],
    ['index.js', idx, 'buildInterludeSystemPrompt', 'fn', '插曲设计师的系统提示词'],
    ['index.js', idx, 'buildInterludeChapterSystemPrompt', 'fn', '间章设计师的系统提示词'],
    ['index.js', idx, 'buildUserPrompt', 'fn', '用户消息怎么拼（上下文块顺序 + 钉住要求 + 朱批的位置）'],
    ['model.js', mdl, 'renderMainSection', 'fn', '注入给正文：主线（只给当前这一拍）'],
    ['model.js', mdl, 'renderInterludeChapterSection', 'fn', '注入给正文：间章'],
    ['model.js', mdl, 'renderThreadsSection', 'fn', '注入给正文：在演的支线'],
    ['model.js', mdl, 'renderInterludeSection', 'fn', '注入给正文：待演的插曲'],
    ['model.js', mdl, 'renderContractSection', 'fn', '注入给正文：变量契约（怎么回报落拍）'],
    ['model.js', mdl, 'userAskText', 'fn', '弹窗「要求」→ 交给模型的那段话'],
    ['model.js', mdl, 'critiqueText', 'fn', '弹窗「朱批」→ 交给模型的那段话'],
];

const parts = [];
parts.push('# 上游提示词原文（SnowIII/story-director v0.49.4，commit 380d3c5）\n');
parts.push('> 这份文件是从上游克隆里**原样抽出来的源码片段**，没有做任何改写。');
parts.push('> `${...}` 是运行时变量；`{{user}}` 是酒馆宏。\n');
parts.push('## 目录\n');
parts.push('| 提示词 | 干什么 | 行数 |');
parts.push('| --- | --- | --- |');
const blocks = [];
for (const [file, lines, name, kind, desc] of wanted) {
    const got = slice(lines, name, kind);
    if (!got) { blocks.push({ name, desc, text: `（没抽到 ${file}:${name}）` }); continue; }
    const count = got.end - got.start + 1;
    parts.push(`| \`${name}\` | ${desc} | ${count} |`);
    blocks.push({ name, file, desc, text: got.text, count });
}
parts.push('');
for (const b of blocks) {
    parts.push(`---\n\n## ${b.name}${b.count ? `（${b.count} 行）` : ''}\n`);
    parts.push(`${b.desc}\n`);
    parts.push('```js\n' + b.text + '\n```\n');
}

// 字段写法（prompt-fields.js 的 FIELD_PROMPTS）
const fieldStart = pf.findIndex((line) => line.startsWith('export const FIELD_PROMPTS='));
if (fieldStart >= 0) {
    let end = pf.length - 1;
    for (let i = fieldStart + 1; i < pf.length; i += 1) {
        if (/^};/.test(pf[i])) { end = i; break; }
    }
    parts.push(`---\n\n## FIELD_PROMPTS（${end - fieldStart + 1} 行）\n`);
    parts.push('字段写法：每条只约束「某个输出字段内部怎么写」，可在面板/世界书里改。\n');
    parts.push('```js\n' + pf.slice(fieldStart, end + 1).join('\n') + '\n```\n');
}

fs.writeFileSync(out, parts.join('\n'), 'utf8');
console.log(out);
console.log('行数：', parts.join('\n').split('\n').length);
