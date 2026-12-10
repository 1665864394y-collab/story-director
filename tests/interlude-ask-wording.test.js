import test from 'node:test';
import assert from 'node:assert/strict';
import { userAskText, critiqueText } from '../model.js';

/**
 * 0.50.0：间章（task:'interlude'，与主线互斥的那一幕）有了自己的「要求 / 朱批」弹窗。
 * 这两段措辞是直接发给模型的，说错层（把间章说成插曲）模型就会按插曲的体量写。
 */
test('间章的要求按「间章」说，不再被说成插曲', () => {
    const text = userAskText('这次换个场合，别又在酒馆里吃饭', 'interlude');
    assert.match(text, /这段间章/);
    assert.doesNotMatch(text, /插曲/);
    assert.match(text, /这次换个场合/);
});

test('插曲（side）的要求仍按「插曲」说', () => {
    const text = userAskText('只想让故事喘口气', 'side');
    assert.match(text, /这段插曲/);
    assert.doesNotMatch(text, /间章/);
});

test('间章的朱批抬头说「这一段间章」', () => {
    const text = critiqueText('换成雨天的铺子，不在饭桌上', 'interlude');
    assert.match(text, /这一段间章/);
    assert.doesNotMatch(text, /插曲/);
    assert.match(text, /换成雨天/);
});

test('插曲（side）的朱批抬头说「这段插曲」', () => {
    const text = critiqueText('写得太满，不够轻', 'side');
    assert.match(text, /这段插曲/);
    assert.doesNotMatch(text, /间章/);
});

test('留空 / 只有空白 → 空串（等于没写要求、没批过）', () => {
    assert.equal(userAskText('   ', 'interlude'), '');
    assert.equal(userAskText('', 'side'), '');
    assert.equal(critiqueText('\n\t ', 'interlude'), '');
    assert.equal(critiqueText('', 'side'), '');
});
