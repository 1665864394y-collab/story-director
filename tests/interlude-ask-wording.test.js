import test from 'node:test';
import assert from 'node:assert/strict';
import { userAskText, critiqueText } from '../model.js';

/**
 * 0.50.0：间章（task:'interlude'，与主线互斥的那一幕）有了自己的「要求 / 朱批」弹窗。
 * 这两段措辞是直接发给模型的，说错层（把间章说成插曲）模型就会按插曲的体量写。
 */
test('间章的「要求」措辞与上游一致（上游把它与插曲归为一类）', () => {
    const text = userAskText('这次换个场合，别又在酒馆里吃饭', 'interlude');
    assert.equal(text.split('\n')[1], '这次换个场合，别又在酒馆里吃饭');
    assert.match(text, /^用户对.+的要求与倾向/);
});

test('插曲（side）的要求仍按「插曲」说', () => {
    const text = userAskText('只想让故事喘口气', 'side');
    assert.match(text, /这段插曲/);
    assert.doesNotMatch(text, /间章/);
});

test('朱批抬头保持上游原文（含层名），原样带上用户文本', () => {
    const cases = {
        epic: '这一部篇章（章表）',
        chapter: '这一章的主线（拍列表）',
        interlude: '上一段插曲',
        subdiv: '这一拍的细分',
        thread: '上一条支线',
        side: '上一段插曲',
    };
    for (const [kind, label] of Object.entries(cases)) {
        const text = critiqueText('换成雨天的铺子，不在饭桌上', kind);
        assert.equal(text.split('\n')[0], `=== 用户对上一版${label}的**朱批**（新的一版必须照它改，不要只是换个说法）===`, kind);
        assert.match(text, /换成雨天/, kind);
    }
});

test('留空 / 只有空白 → 空串（等于没写要求、没批过）', () => {
    assert.equal(userAskText('   ', 'interlude'), '');
    assert.equal(userAskText('', 'side'), '');
    assert.equal(critiqueText('\n\t ', 'interlude'), '');
    assert.equal(critiqueText('', 'side'), '');
});
