import test from 'node:test';
import assert from 'node:assert/strict';
import {
    subdivOf, subdivActive, subdivAdvance, subdivFromBlock, renderSubdivSection, critiqueText,
    subdivTable, subdivAt,
    SUBDIV, SUBDIV_TABLE, SD, MAIN_BEATS, MAIN_TITLE, MAIN_GOAL, KEY_BEAT,
} from '../model.js';

const mainOf = (over = {}) => ({ [MAIN_BEATS]: ['一·相遇', '二·试探', '三·摊牌'], [KEY_BEAT]: 2, ...over });
/** 存档里那份（中文字段名，见 SD）。 */
const storyOf = (over = {}) => ({
    [SD.beat]: 2,
    [SD.title]: '试探',
    [SD.items]: ['甲·她递茶', '乙·他问起旧账', '丙·她换了话题'],
    [SD.current]: 1,
    ...over,
});
/** subdivOf / subdivActive 归一化之后的样子（renderSubdivSection 也吃这个）。 */
const normOf = (over = {}) => ({ beat: 2, title: '试探', items: ['甲·她递茶', '乙·他问起旧账', '丙·她换了话题'], current: 1, ...over });

test('subdivOf：读得出拍号 / 标题 / 格 / 当前格', () => {
    const sd = subdivOf({ [SUBDIV]: storyOf() });
    assert.equal(sd.beat, 2);
    assert.equal(sd.title, '试探');
    assert.deepEqual(sd.items, ['甲·她递茶', '乙·他问起旧账', '丙·她换了话题']);
    assert.equal(sd.current, 1);
});

test('subdivOf：没有 / 结构不对 / 空格 → null', () => {
    assert.equal(subdivOf({}), null);
    assert.equal(subdivOf({ [SUBDIV]: null }), null);
    assert.equal(subdivOf({ [SUBDIV]: { [SD.beat]: 1, [SD.items]: [] } }), null);
    assert.equal(subdivOf({ [SUBDIV]: { [SD.beat]: 1, [SD.items]: ['  ', ''] } }), null);
});

test('subdivActive：挂的那一拍正好是当前拍才生效（手动换拍后自然失效）', () => {
    assert.ok(subdivActive({ ...mainOf(), [SUBDIV]: storyOf() }), '第 2 拍挂第 2 拍 → 生效');
    assert.equal(subdivActive({ ...mainOf({ [KEY_BEAT]: 3 }), [SUBDIV]: storyOf() }), null, '换成第 3 拍 → 不生效');
    assert.equal(subdivActive({ ...mainOf(), [SUBDIV]: null }), null);
});

test('subdivAdvance：还有下一格就推进，最后一格报 finished', () => {
    const a = subdivAdvance(subdivOf({ [SUBDIV]: storyOf({ [SD.current]: 1 }) }));
    assert.equal(a.finished, false);
    assert.equal(a.current, 2);

    const b = subdivAdvance(subdivOf({ [SUBDIV]: storyOf({ [SD.current]: 3 }) }));
    assert.equal(b.finished, true, '第 3 格是最后一格 → 这一拍该落地了');
    assert.equal(b.current, 3);

    // 越界也按最后一格算
    const c = subdivAdvance(subdivOf({ [SUBDIV]: storyOf({ [SD.current]: 9 }) }));
    assert.equal(c.finished, true);
});

test('subdivFromBlock：解析标题 + 编号条，并夹到上限', () => {
    const block = `标题: 试探与旧账
1. 她把茶推过来，先问了一句闲话
2. 他提起那笔旧账，她的手指顿了一下
3. 她换了话题，但没否认`;
    const out = subdivFromBlock(block, { beat: 4, limit: 6 });
    assert.equal(out[SD.beat], 4);
    assert.equal(out[SD.title], '试探与旧账');
    assert.equal(out[SD.current], 1);
    assert.equal(out[SD.items].length, 3);
    assert.match(out[SD.items][1], /旧账/);

    const capped = subdivFromBlock(block, { beat: 1, limit: 2 });
    assert.equal(capped[SD.items].length, 2);
});

test('subdivFromBlock：没有编号条 / 空 → null', () => {
    assert.equal(subdivFromBlock('', {}), null);
    assert.equal(subdivFromBlock('标题: 只有标题', {}), null);
});

test('renderSubdivSection：只注入当前这一格，不泄漏后面的格', () => {
    const main = { ...mainOf(), [MAIN_TITLE]: '夜谈', [MAIN_GOAL]: '把话挑明' };
    const { lines, current, count } = renderSubdivSection(main, normOf({ current: 1 }));
    const text = lines.join('\n');
    assert.equal(current, 1);
    assert.equal(count, 3);
    assert.match(text, /第 2 拍 \/ 共 3 拍/);
    assert.match(text, /她递茶/);
    assert.doesNotMatch(text, /旧账/, '后面的格不能出现（防编排泄漏）');
    assert.doesNotMatch(text, /换了话题/);
    assert.match(text, /本拍已落/, '落拍回报还是同一个 token');
});

test('renderSubdivSection：也能直接吃存档里那份（中文字段名）', () => {
    const { count, current } = renderSubdivSection(mainOf(), storyOf({ [SD.current]: 2 }));
    assert.equal(count, 3);
    assert.equal(current, 2);
});

test('renderSubdivSection：格号说对，且只有走到最后一格时才报「3/3」', () => {
    const first = renderSubdivSection(mainOf(), normOf({ current: 1 })).lines.join('\n');
    const last = renderSubdivSection(mainOf(), normOf({ current: 3 })).lines.join('\n');
    assert.match(first, /第 1\/3 段/);
    assert.doesNotMatch(first, /第 3\/3 段/);
    assert.match(last, /第 3\/3 段/);
    // 「最后一格落了 → 这一拍算落地」这句每一格都该说（模型提前知道整条路怎么收）
    assert.match(first, /最后一段/);
});

test('renderSubdivSection：把主线那两套兜底（已落等换格 / 连着几轮没落）带进细分块', () => {
    const text = renderSubdivSection(mainOf(), normOf({ current: 2 }), {
        landedHold: '第 2 拍第 2 格',
        focusStale: '第 2 拍第 2 格已经连着演了 3 轮还没落地',
    }).lines.join('\n');
    assert.match(text, /这一段已经落了/);
    assert.match(text, /本轮\*\*不要重演它\*\*/);
    assert.match(text, /必须换个写法/);
});

test('一段也是合法细分：只展开一段时，落了这一拍就算落地', () => {
    const one = { beat: 2, title: '只补一小步', items: ['她把茶推过来，等他自己开口'], current: 1 };
    const text = renderSubdivSection(mainOf(), one).lines.join('\n');
    assert.match(text, /只展开成这一段/);
    assert.doesNotMatch(text, /这是第 1\/1 段/);
    const step = subdivAdvance(one);
    assert.equal(step.finished, true, '只有一段 → 落了就该推进父拍');
});

test('朱批抬头：一句「修改要求」，不重复、不提上一版、不命名失败动作', () => {
    const text = critiqueText('第 2 段改成对方先开口', 'subdiv');
    assert.equal(text.split('\n')[0], '=== 修改要求（据此交一份完整的新版；这些是设计条件，靠选哪些事发生来满足）===');
    assert.match(text, /第 2 段改成对方先开口/, '用户原文原样带上');
    assert.doesNotMatch(text, /换个说法/, '不把失败动作命名进上下文');
    assert.doesNotMatch(text, /上一版/, '不再用「上一版」当框架');
});

test('subdivTable：多拍各自独立，并兼容 0.51 的老单项 `细分`', () => {
    const main = {
        ...mainOf(),
        [SUBDIV_TABLE]: { 3: { [SD.title]: '摊牌', [SD.items]: ['甲', '乙'], [SD.current]: 1 } },
        [SUBDIV]: { [SD.beat]: 2, [SD.items]: ['旧的一份'], [SD.current]: 1 },
    };
    const table = subdivTable(main);
    assert.deepEqual(Object.keys(table).sort(), ['2', '3']);
    assert.equal(table[3].items.length, 2);
    assert.equal(subdivAt(main, 3).title, '摊牌');
    assert.equal(subdivAt(main, 1), null);
});

test('subdivActive 只认当前拍：提前排好的后面几拍，到那一拍才生效', () => {
    const main = { ...mainOf({ [KEY_BEAT]: 1 }), [SUBDIV_TABLE]: { 3: { [SD.items]: ['甲'] } } };
    assert.equal(subdivActive(main), null, '第 1 拍没有细分');
    main[KEY_BEAT] = 3;
    assert.equal(subdivActive(main).items.length, 1, '演到第 3 拍自动生效');
});

test('解析「分析:」：存下来给导演看，但不进正文注入', () => {
    const block = `分析: 这一拍要让账本的事浮出水面；一步写不完，因为得先试探、再回避、最后才摊牌。
标题: 试探与旧账
1. 她把茶推过来，先问闲话
2. 他提起旧账，她手指顿了一下`;
    const out = subdivFromBlock(block, { beat: 2, limit: 6 });
    assert.match(out[SD.plan], /先试探、再回避、最后才摊牌/);
    assert.equal(out[SD.items].length, 2);
    assert.equal(out[SD.title], '试探与旧账');

    const text = renderSubdivSection(mainOf(), { beat: 2, plan: out[SD.plan], items: out[SD.items], current: 1 }).lines.join('\n');
    assert.doesNotMatch(text, /一步写不完，因为得先试探/, '分析只给导演看，不注入正文');
});