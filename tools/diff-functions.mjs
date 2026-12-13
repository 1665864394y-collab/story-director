// 比对两个版本的所有顶层函数（function / async function）与顶层 const 数组，报告哪些变过。
// 用法：node tools/diff-functions.mjs <oldDir> <newDir>
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';

const [oldDir, newDir] = process.argv.slice(2);
const files = ['index.js', 'model.js', 'prompt-fields.js', 'prompt-worldbook.js'];
const hash = (text) => crypto.createHash('sha256').update(text, 'utf8').digest('hex').slice(0, 12);

function collect(source) {
    const out = new Map();
    const lines = source.split('\n');
    const at = (i) => (lines[i] ?? '');
    for (let i = 0; i < lines.length; i += 1) {
        const m = at(i).match(/^(?:export )?(?:async )?function ([A-Za-z0-9_$]+)\s*\(/);
        if (m) {
            // 函数体：从这一行到第一个独占的 '}' 行
            let end = i;
            for (let j = i + 1; j < lines.length; j += 1) {
                if (at(j) === '}') { end = j; break; }
            }
            out.set(m[1], hash(lines.slice(i, end + 1).join('\n')));
            i = end;
        }
    }
    return out;
}

let changed = 0;
for (const file of files) {
    const oldSrc = fs.readFileSync(path.join(oldDir, `old_${file}`), 'utf8');
    const newSrc = fs.readFileSync(path.join(newDir, `new_${file}`), 'utf8');
    if (oldSrc === newSrc) { console.log(`\n=== ${file}：整文件一致 ===`); continue; }
    const a = collect(oldSrc), b = collect(newSrc);
    const names = [...new Set([...a.keys(), ...b.keys()])].sort();
    const diffs = names.filter((name) => a.get(name) !== b.get(name));
    console.log(`\n=== ${file}：${diffs.length} 个函数变了（共 ${names.length} 个）===`);
    for (const name of diffs) {
        console.log(`  ${a.has(name) ? '' : '(新增) '}${b.has(name) ? '' : '(删除) '}${name}`);
        changed += 1;
    }
}
console.log(`\n合计变化函数：${changed}`);
