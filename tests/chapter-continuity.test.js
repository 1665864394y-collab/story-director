// ★ 0.66.0（按《故事导演-节拍提示词DSH替换修改指南》）：章节/拍提示词的衔接与弹性规则回归
import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import * as model from '../model.js';
import { directorFixture } from './prompt-fixture.js';

const functionSource = (source, name) => {
    const start = source.indexOf('function ' + name + '(');
    assert.ok(start >= 0, name);
    return source.slice(start, source.indexOf('\n}\n', start) + 2);
};

test('remaining>0 with keep===0 is not treated as a partial replan', () => {
    const f = directorFixture();
    const prompt = f.build('buildChapterSystemPrompt', { remaining: 6, keep: 0 });
    assert.ok(!prompt.includes('局部重排'), '开新章不该进局部重排');
    assert.ok(!prompt.includes('剩余的 6 拍'));
    assert.ok(prompt.includes('无缝承接前一楼'));
    assert.ok(prompt.includes('拍数弹性与有机丰满'));
});

test('keep>0 && remaining>0 enters partial replan and keeps its minimum-beat guard', () => {
    const f = directorFixture();
    const prompt = f.build('buildChapterSystemPrompt', { remaining: 3, keep: 2 });
    assert.ok(prompt.includes('局部重排'));
    assert.ok(prompt.includes('剩余的 3 拍'));
    assert.ok(prompt.includes('不为达到整章最少拍数而加拍'));
    assert.ok(!prompt.includes('自检之后如果不足 3 拍'));
});

test('a finished previous chapter is labelled as just-finished, not as the current chapter', () => {
    const f = directorFixture();
    Object.assign(f.root[model.NS][model.EPIC], {
        [model.EP.title]: '修船',
        [model.EP.line]: '共同合作',
        [model.EP.chapters]: ['行动：备料；收获：找到分工', '行动：试航'],
    });
    Object.assign(f.root[model.NS].主线, {
        标题: '上一章',
        拍: ['第一拍', '第二拍'],
        当前拍: 3,
    });
    Object.assign(f.context, { threadsState: () => [], interludesState: () => [], epicIsArchived: () => false });
    vm.runInContext(functionSource(f.source, 'focusedStateBlock'), f.context);
    const result = f.context.focusedStateBlock('chapter');
    assert.ok(result.includes('刚演完的上一章'));
    assert.ok(result.includes('你要细化的只有 ▶ 那一条'));
    assert.ok(!result.includes('【当前这一章】'));
});

test('regenerate prompts do not carry the old "换个说法" negative echo', () => {
    const f = directorFixture();
    const regen = f.build('buildChapterSystemPrompt', { regenerate: true, keep: 0 });
    assert.ok(!regen.includes('换个说法'));
    const scrap = f.build('buildChapterSystemPrompt', { regenerate: true, keep: 0, rejected: { scrap: true } });
    assert.ok(!scrap.includes('换个说法'));
});

test('chapter prompts enforce concise director-cue length and pause at open decision crossroads', () => {
    const f = directorFixture();
    const nextPrompt = f.build('buildChapterSystemPrompt', { remaining: 6, keep: 0 });
    assert.ok(nextPrompt.includes('40~90 字'));
    assert.ok(nextPrompt.includes('关节节点停顿与开放式抉择'));
    assert.ok(!nextPrompt.includes('每拍必须能在正文里演出一整层楼的丰富画面与细节'));

    const partialPrompt = f.build('buildChapterSystemPrompt', { remaining: 3, keep: 2 });
    assert.ok(partialPrompt.includes('40~90 字'));
    assert.ok(partialPrompt.includes('关节节点停顿与开放式抉择'));
    assert.ok(!partialPrompt.includes('每拍必须能在正文里演出一整层楼的丰富画面与细节'));
});
