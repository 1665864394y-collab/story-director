// 核对：细分提示词里哪些句子是上游原文（逐字），哪些是改写。
import fs from 'node:fs';
import path from 'node:path';

const up = fs.readFileSync(path.resolve('..', 'story-director-src', 'index.js'), 'utf8');
const cur = fs.readFileSync(path.resolve('index.js'), 'utf8');

const start = cur.indexOf('function buildSubdivSystemPrompt(');
const end = cur.indexOf('\nfunction buildChapterSystemPrompt(', start);
const body = cur.slice(start, end);

// 抽该函数里的单引号字面量（含模板串），忽略纯空串
const strings = [...body.matchAll(/'([^'\\\n]{15,})'/g)].map((m) => m[1]);
const tpl = [...body.matchAll(/`([^`\\\n]{15,})`/g)].map((m) => m[1]);
const all = [...new Set([...strings, ...tpl])];

let verbatim = 0;
let adapted = 0;
for (const s of all) {
    const inUp = up.includes(s);
    if (inUp) { verbatim += 1; console.log('逐字  ' + s.slice(0, 70)); }
    else { adapted += 1; console.log('改写  ' + s.slice(0, 70)); }
}
console.log(`\n合计：逐字 ${verbatim} 句 / 改写 ${adapted} 句`);
