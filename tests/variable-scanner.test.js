import test from 'node:test';
import assert from 'node:assert/strict';
import {directorReportBlocks, hasEvidence, innerTagBlocks, stripReport, updateVariableBlocks, visibleBody} from '../coop/body.js';
import {matchesSourceVersion, parseReports, sourceMap} from '../coop/messages.js';
import {detectJsonPatchTag} from '../coop/mvu.js';

const story = '<content>They opened the album.</content>';
const report = {nonce:'album'};
const footer = '<CoopReport>' + JSON.stringify(report) + '</CoopReport>';
const variable = content => '<UpdateVariable>' + content + '</UpdateVariable>';
const patch = '<json_patch>[{"op":"replace","path":"/album/page","value":2}]</json_patch>';

for (const [name, prefix, suffix] of [
    ['unwrapped inter-block note', "Don't change the earlier pages.\n", ''],
    ['line comment', "// Don't change the earlier pages.\r\n", ''],
    ['block comment', "/* Alice's notes\ncontinue here. */", ''],
    ['paired comments', "// Don't change the cover.\n", "\n// Alice's notes.\n"],
    ['backtick in comment', '// A lone ' + String.fromCharCode(96) + ' marks a draft.\n', ''],
]) {
    test(name + ' keeps the patch and following director report readable', () => {
        const block = variable('<Analysis>Checked.</Analysis>\n' + prefix + patch + suffix);
        const raw = story + block + footer;
        assert.deepEqual(updateVariableBlocks(raw), [block]);
        assert.deepEqual(innerTagBlocks(block).blocks.map(item => item.tag), ['json_patch']);
        assert.equal(detectJsonPatchTag(null, [{mes:raw}], [], null), 'json_patch');
        assert.deepEqual(directorReportBlocks(raw), [JSON.stringify(report)]);
        assert.deepEqual(parseReports(raw), [report]);
        assert.equal(stripReport(raw), story + block);
        assert.equal(visibleBody(raw), story);
    });
}

test('commands retain quoted data and ignore JS comments between arguments', () => {
    const value = {nonce:'album', url:'https://example.org/album', label:"Alice's /*draft*/"};
    const raw = variable("// Note: " + String.fromCharCode(96) + "\n"
        + "_.set('故事导演.Coop.回报', /* Don't count ( here. */\n" + JSON.stringify(value) + ');');
    assert.deepEqual(parseReports(raw), [value]);
});

test('single-backtick literals and fenced examples do not supply inner tag blocks', () => {
    const tick = String.fromCharCode(96);
    const example = '<Example>[{"sample":"page"}]</Example>';
    const block = variable('<Analysis>Checked.</Analysis>\n' + tick + example + tick
        + '\n' + tick.repeat(3) + 'xml\n' + example + '\n' + tick.repeat(3) + '\n' + patch);
    assert.deepEqual(innerTagBlocks(block).blocks.map(item => item.tag), ['json_patch']);
});

for (const start of ['<think>Review Alice\'s note.</think>', '<thinking>Checked.</thinking>',
    '<build><build>First pass.</build>Second pass.</build>', '// Notes\n', '/* Notes */']) {
    test('recognizes a variable block starting with ' + start.trim(), () => {
        const value = {nonce:'album', label:'<content>album template</content>'};
        const ops = [{op:'replace', path:'/故事导演/Coop/回报', value}];
        const block = variable(start + '<JSONPatch>' + JSON.stringify(ops) + '</JSONPatch>');
        const raw = story + block;
        assert.deepEqual(updateVariableBlocks(raw), [block]);
        assert.deepEqual(parseReports(raw), [value]);
        assert.equal(visibleBody(raw), story);
        assert.equal(hasEvidence(raw, 'album template'), false);
    });
}

test('truncated clear commands stay out of narrative while earlier text remains visible', () => {
    for (const command of ['remove', 'delete', 'unset']) {
        const raw = story + "<UpdateVariable>_." + command + "('故事导演.临时笔记'";
        assert.deepEqual(updateVariableBlocks(raw), []);
        assert.equal(visibleBody(raw), story);
    }
});

test('old references including a truncated clear command still match the original story only', () => {
    const source = mes => sourceMap([{sd_coop_id:'album', is_user:false, mes}]).get('album');
    const raw = "Archive entry.\n<UpdateVariable>_.remove('故事导演.临时笔记'";
    const oldVersion = 'v2:107ruva'; // Computed on 0.49.3.
    assert.equal(matchesSourceVersion(source(raw), oldVersion), true);
    assert.equal(matchesSourceVersion(source(raw.replace('Archive', 'Revised')), oldVersion), false);
});

test('a 0.49.3 chat mixing a custom patch and a truncated command keeps its story reference', () => {
    const format = [{op:'replace', path:'/album/format', value:'<content>caption</content>'}];
    const raw = 'Archive entry.\n' + variable('<json_patch>' + JSON.stringify(format) + '</json_patch>')
        + "\n<UpdateVariable>_.remove('故事导演.临时笔记'";
    const source = mes => sourceMap([{sd_coop_id:'album', is_user:false, mes}]).get('album');
    const oldVersion = 'v2:107ruva';
    assert.equal(visibleBody(raw), 'Archive entry.');
    assert.equal(matchesSourceVersion(source(raw), oldVersion), true);
    assert.equal(matchesSourceVersion(source(raw.replace('Archive entry.', 'Revised entry.')), oldVersion), false);
});

test('rereading an old hash cannot hide a newly recovered line of story', () => {
    const raw = "Opening.\n" + variable("<Analysis>Ready.</Analysis>\n// Don't close the album.\n" + patch)
        + "\nClosing line.";
    const source = mes => sourceMap([{sd_coop_id:'album', is_user:false, mes}]).get('album');
    const oldVersion = 'v2:1lzoang';
    assert.match(visibleBody(raw), /Closing line\./);
    assert.equal(matchesSourceVersion(source(raw), oldVersion), false);
    assert.equal(matchesSourceVersion(source(raw.replace('Closing line.', 'Edited ending.')), oldVersion), false);
});
