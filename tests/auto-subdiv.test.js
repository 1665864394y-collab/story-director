// ★ 0.74.3：主线生成勾选「自动拆细拍承接长细节」+ 全局智能规划细拍 + 查看/编辑细分回归测试
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import * as model from '../model.js';
import { directorFixture } from './prompt-fixture.js';

const {
    subdivFromBlock,
    subdivBatchFromRaw,
    subdivTable,
    SD,
    SUBDIV,
    SUBDIV_TABLE,
    MAIN_BEATS,
    MAIN_TITLE,
    MAIN_GOAL,
    KEY_BEAT,
} = model;

const indexSource = fs.readFileSync(new URL('../index.js', import.meta.url), 'utf8');

test('subdivBatchFromRaw：解析多拍 <StorySubBeats>，支持不同拍号写法且不受默认 2 段压死', () => {
    const raw = `
<StorySubBeats>
拍号: 2
分析: 承接降临与仔细打量、抚摸印记的全部细节，拆成 3 段慢写。
标题: 降临审视与初入梦境
段: 共 3 段，从 1 连续编号
1. 【局面推进】高挑轮廓携银铃声与幽香降临识海｜【导演着墨】写透赤身仰卧与感官压迫
2. 【局面推进】神秘存在俯身仔细打量并在「柒」字印记研磨赞许｜【导演着墨】放慢抚触细节与法术蒙眼
3. 【局面推进】直接坐落交合与极致快感席卷｜【导演着墨】写清初入吃力、缓息与小腹微隆起伏
</StorySubBeats>

<StorySubBeats>
拍号: 第 5 拍
分析: 玉器外观、复刻细节与隔空空间门径信息密度高，拆成 4 段。
标题: 复刻玉器与空间连通
段: 共 4 段，从 1 连续编号
1. 【局面推进】取出碗口大小、碗深厚度的精致玉器｜【导演着墨】写清每一处清晰脉络与一比一复刻质感
2. 【局面推进】以玉器套弄纳入却发现内里空间深不可测｜【导演着墨】突出预期与现实空间的反差与快感冲击
3. 【局面推进】隔空空间门径浮现并真实贯穿体内｜【导演着墨】写透元阳盈满的承接与小腹再隆
4. 【局面推进】郑重叮嘱存入识海、一念召出｜【导演着墨】交代比性命更重的份量，光芒骤散留回现实过渡
</StorySubBeats>
`;
    const out = subdivBatchFromRaw(raw, { minBeat: 1, maxBeat: 8, maxItemsPerBeat: 6 });
    assert.equal(out.skipped, false);
    assert.equal(out.count, 2);
    assert.deepEqual(Object.keys(out.entries).map(Number).sort((a, b) => a - b), [2, 5]);
    assert.equal(out.entries[2].items.length, 3);
    assert.equal(out.entries[2].title, '降临审视与初入梦境');
    assert.ok(out.entries[2].plan.includes('拆成 3 段'));
    assert.equal(out.entries[5].items.length, 4);
    assert.ok(out.entries[5].items[0].includes('碗口大小'));
});

test('subdivBatchFromRaw：过滤范围外拍号、同拍取最后一块、支持显式「无需细分」', () => {
    const raw = `
<StorySubBeats>
拍号: 1
标题: 范围外（局部重排应忽略）
1. 第一段
2. 第二段
</StorySubBeats>
<StorySubBeats>
拍: 3
标题: 旧版第3拍
1. 旧段一
2. 旧段二
</StorySubBeats>
<StorySubBeats>
拍号: 3
标题: 新版第3拍
1. 新段一
2. 新段二
3. 新段三
</StorySubBeats>
`;
    const partial = subdivBatchFromRaw(raw, { minBeat: 3, maxBeat: 6, maxItemsPerBeat: 6 });
    assert.equal(partial.count, 1);
    assert.equal(partial.entries[1], undefined, '局部重排不应写入已演拍');
    assert.equal(partial.entries[3].title, '新版第3拍');
    assert.equal(partial.entries[3].items.length, 3);

    const skipped = subdivBatchFromRaw('<StorySubBeats>\n无需细分: 本章均为短过渡，单拍即可演完\n</StorySubBeats>', { minBeat: 1, maxBeat: 4 });
    assert.equal(skipped.count, 0);
    assert.equal(skipped.skipped, true);
    assert.ok(skipped.reason.includes('短过渡'));
});

test('subdivFromBlock：自动忽略「拍号:」元数据行，不污染分段列表', () => {
    const parsed = subdivFromBlock('拍号: 4\n标题: 查验异宝\n分析: 细写醒后查验\n1. 问询玄觞\n2. 查验衣衫与识海玉器', { beat: 4, limit: 6 });
    assert.ok(parsed);
    assert.equal(parsed[SD.beat], 4);
    assert.equal(parsed[SD.items].length, 2);
    assert.ok(!parsed[SD.items][0].includes('拍号'));
});

test('buildChapterSystemPrompt({ autoSubdiv: true }) 与 buildAutoSubdivSystemPrompt 包含协同与零遗漏规则', () => {
    const f = directorFixture();
    f.root[model.NS].主线[MAIN_TITLE] = '识海暗铃';
    f.root[model.NS].主线[MAIN_BEATS] = ['第一拍·静室夜色', '第二拍·梦境降临', '第三拍·体质点破', '第四拍·玉器归实'];
    const chapPrompt = f.build('buildChapterSystemPrompt', { autoSubdiv: true });
    assert.ok(chapPrompt.includes('自动细拍已开启'));
    assert.ok(chapPrompt.includes('自动拆细拍承接细节'));

    const plainChapPrompt = f.build('buildChapterSystemPrompt', { autoSubdiv: false });
    assert.ok(!plainChapPrompt.includes('自动细拍已开启'));

    const autoPrompt = f.build('buildAutoSubdivSystemPrompt', { minBeat: 2, maxBeat: 4 });
    assert.ok(autoPrompt.includes('自主判断哪些拍需要细拍'));
    assert.ok(autoPrompt.includes('2~6 段'));
    assert.ok(autoPrompt.includes('第 2 拍 ～ 第 4 拍'));
    assert.ok(autoPrompt.includes('第 1 拍（范围外·跳过）'));
    assert.ok(autoPrompt.includes('第 2 拍（本次评估）'));
    assert.ok(autoPrompt.includes('拍号:'));
    assert.ok(autoPrompt.includes('100% 全部落位、无一遗漏'));
    assert.ok(autoPrompt.includes('无需细分:'));
});

test('index.js 源码接线：弹窗开关、8 拍上限修复、批量细拍预算、查看编辑与一键自动细拍按钮齐全', () => {
    assert.ok(indexSource.includes('data-field="autoSubdiv"'), '章节弹窗应有自动细拍复选框');
    assert.ok(indexSource.includes('这一章几拍（共 ${BEAT_MIN}~${BEAT_MAX} 拍）'), '章节弹窗拍数上限应使用 BEAT_MAX(8)');
    assert.ok(indexSource.includes('AUTO_SUBDIV_MIN_MAX_TOKENS = 8192'), '批量细拍输出地板应至少 8192');
    assert.ok(indexSource.includes('async function generateAutoSubdivs('), '应存在 generateAutoSubdivs');
    assert.ok(indexSource.includes('async function openSubdivInspectorDialog('), '应存在细分查看/编辑弹窗');
    assert.ok(indexSource.includes('async function openAutoSubdivDialog('), '应存在一键自动细拍本章弹窗');
    assert.ok(indexSource.includes('sd-edit-subdiv-item'), '主线细分列表应有查看/编辑按钮');
    assert.ok(indexSource.includes('sd-auto-subdiv-chapter'), '主线细分卡片应有一键自动细拍按钮');
    assert.ok(indexSource.includes('if (autoSubdiv && typeof generateAutoSubdivs === \'function\')'), 'generateChapter 落盘后应自动串联 generateAutoSubdivs');
});

test('generateAutoSubdivs 端到端写入 SUBDIV_TABLE，局部重排时保留前序已演拍细分不动', async () => {
    const start = indexSource.indexOf('function subdivRaw(');
    const end = indexSource.indexOf('\n/**\n * 两个生成弹窗**共用**的尾部提示', start);
    assert.ok(start > 0 && end > start, '应定位到 subdiv 批量写入与生成代码块');
    const slice = indexSource.slice(start, end);

    const main = {
        [MAIN_TITLE]: '识海暗铃',
        [MAIN_GOAL]: '承接全部梦境细节',
        [MAIN_BEATS]: ['第一拍·初入静室', '第二拍·梦境审视', '第三拍·体质点破', '第四拍·玉器连通'],
        [KEY_BEAT]: 3,
        [SUBDIV_TABLE]: {
            1: { [SD.title]: '已演第一拍细分', [SD.plan]: '保留', [SD.items]: ['旧段一', '旧段二'], [SD.current]: 2 },
        },
        [SUBDIV]: null,
    };
    const toasts = [];
    let synced = 0;
    const oracleCalls = [];
    const ctx = vm.createContext({
        ...model,
        console,
        Math,
        Object,
        Array,
        String,
        Number,
        Boolean,
        ORACLE_CANCELLED: Symbol('cancelled'),
        panel: null,
        mvu: () => ({ getMvuData: () => ({}) }),
        mainState: () => main,
        patchMain: async (fields) => { Object.assign(main, fields); },
        settings: () => ({ subdivCount: 2 }),
        chatKey: () => 'chat-1',
        isBackingOff: () => false,
        beginGenerate: () => 1,
        endGenerate: () => {},
        syncMainInjection: () => { synced++; },
        render: () => {},
        toast: (msg, level) => { toasts.push({ msg, level }); },
        reportBlockFailure: () => {},
        markFailed: () => {},
        clearFailed: () => {},
        noteGenerateFailure: (e) => ({ kind: 'other', detail: String(e) }),
        failureToastText: (f) => String(f?.detail || 'err'),
        markFailedFromError: () => {},
        askOracle: async (opts) => {
            oracleCalls.push(opts);
            return `
<StorySubBeats>
拍号: 1
标题: 不应覆盖已演第1拍
1. 越界段一
2. 越界段二
</StorySubBeats>
<StorySubBeats>
拍号: 3
分析: 承接体质点破
标题: 点破体质法门
1. 【局面推进】道破纯阳体质｜【导演着墨】细写点破语调与感官
2. 【局面推进】传授日常运使法门｜【导演着墨】写清吐纳节奏
3. 【局面推进】收摄元阳｜【导演着墨】保留全部细节与自语
</StorySubBeats>
<StorySubBeats>
拍号: 4
分析: 玉器连通与苏醒查验
标题: 复刻玉器与归实
1. 【局面推进】取出复刻玉器｜【导演着墨】写清碗口大小与脉络质感
2. 【局面推进】空间连通再入｜【导演着墨】写清隔空门径与极致冲击
</StorySubBeats>`;
        },
    });
    vm.runInContext(slice, ctx);

    const ok = await ctx.generateAutoSubdivs({
        quiet: false,
        userText: '长细节要求正文',
        minBeat: 3,
        maxBeat: 4,
        replaceRange: true,
        origin: 'chat-1',
    });
    assert.equal(ok, true);
    assert.equal(oracleCalls.length, 1);
    assert.equal(oracleCalls[0].task, 'subdiv_batch');
    assert.equal(oracleCalls[0].taskOpts.minBeat, 3);
    assert.equal(oracleCalls[0].taskOpts.maxBeat, 4);
    assert.equal(synced, 1);

    const table = subdivTable(main);
    assert.deepEqual(Object.keys(table).map(Number).sort((a, b) => a - b), [1, 3, 4]);
    assert.equal(table[1].title, '已演第一拍细分', '局部重排自动细拍绝不能覆盖已演的第 1 拍细分');
    assert.equal(table[3].items.length, 3, '第 3 拍按模型判断保留 3 段，不受 subdivCount=2 裁剪');
    assert.equal(table[4].items.length, 2);
    assert.ok(toasts.some((t) => t.level === 'success' && t.msg.includes('第 3、4 拍') && t.msg.includes('5 段')));
});
