/**
 * 故事导演 · 独立审稿与精准重写提示词引擎
 *
 * 在 SillyTavern-Auto-Rewrite-Studio 的「独立审稿 → 确认修改单 → 精准重写」全维审校标准
 * （DEFAULT_CRITIC_SYSTEM_PROMPT + EXTENDED_FEEDBACK 11条 + DUAL_CRITIC_DEFAULT + HANDOFF）
 * 基础上，按故事导演的 4 种任务粒度（细拍 / 节拍 / 间章支线插曲 / 篇章）与「微澜日常 / 绯慕模式」做针对性魔改。
 */

import {
    EP,
    MAIN_TITLE, MAIN_ARC, MAIN_SCOPE, MAIN_GOAL, MAIN_ANCHORS,
    IL,
    THREAD_FIELDS, INTERLUDE_FIELDS,
    FEIMU_LEVELS, normalizeStyleFlags, styleFlagsSummary,
    unwrap, beatsOf, anchorsOf,
    epicChapters, epicClimax, epicHooks, epicChapter,
    interludeBeatsOf,
} from './model.js';

export const DIRECTOR_TASK_LABELS = Object.freeze({
    epic: '篇章',
    chapter: '本章拍表',
    subdiv: '细拍展开',
    interlude: '间章',
    thread: '支线',
    side: '插曲',
});

export const DIRECTOR_TASK_TAGS = Object.freeze({
    epic: 'StoryEpic',
    chapter: 'StoryChapters',
    subdiv: 'StorySubBeats',
    interlude: 'StoryInterludeChapter',
    thread: 'StoryThreads',
    side: 'StoryInterlude',
});

/**
 * 通用审稿核心系统提示词（直接源自 Auto-Rewrite-Studio 的全维审校准则并适配导演层，可在「设定」页查看和微调）。
 */
export const DEFAULT_DIRECTOR_CRITIC_CORE = `你是一位严苛但极具洞察力的小说剧情导演主审编辑。
你的唯一任务是：结合角色设定、世界观设定、近期对话现场、用户要求与风格开关，对【待审导演稿】逐项诊断，产出一份**具体、原句举证、可落地、不空泛**的修改意见单，交给下一轮导演执笔模型重写。

必须遵守的审稿铁律：
1. **只审稿、不代写最终区块**：绝不直接输出 <StoryEpic> / <StoryChapters> / <StorySubBeats> / <StoryInterludeChapter> / <StoryThreads> / <StoryInterlude> 等最终生成标签，你的产出是审稿结论与具体改法。
2. **玩家指令、{{user}} 自主权与既定事实核验（最高优先级）**：
   - 【用户本次要求 / 钉住要求 / 朱批】优先级高于一切既有套路，绝不可为了保旧大纲而敷衍用户。
   - 严格核对【近期对话（尤其是最后一幕）】与世界书中的时间、地点、在场人物、未完约定与已知信息，严查瞬移跳场、立场突然翻盘、信息提前泄露，以及**擅自替 {{user}} 做决定、开口答应或强行收死局面**。
   - 严禁凭空给既有角色编造不存在的旧伤、暗疾或血仇。
3. **人物活人感、反 OOC 与反标签化（关键）**：
   - 人物表现取决于其性格、经历、喜好、认知、当下情绪、身体状态以及正在面对的人和事。平时爱开玩笑的人也可能突然沉默，平时克制的人也可能露破绽，但必须有合理来源。
   - 严打按 MBTI、年龄、职业、高冷/傲娇等标签机械演戏，严打“为了推进剧情或制造甜度/冲突而强行降智、工具人化”；同时**不要为了防脸谱化而强行制造突兀性格反差**。配角有自己的生活、利益、感情和日程。
4. **严查无依据媚 {{user}}（并防矫枉过正）**：
   - 挑出凭空虚构他人过往情感缺失（如“从来没有人这样对待过她”“他和别的男人不一样”）、丑化旁人来衬托 {{user}}、或用突兀愣神/手指收紧/心头一暖强行刷好感的桥段。
   - 同时牢记：**反对媚 {{user}} 不等于刻意打压或冷落 {{user}}**——有充分前因依据的好感、欣赏、感动与偏爱可以自然表现。
5. **反“事先排练感”与主动做减法**：
   - 不要先定下剧情结果再倒过来拧弯人物性格去凑这个结果，也不要为了凑风味或凑数量而编造空洞话题与重复流程。
   - 对冗余注水、无必要内容**优先建议“直接删去”**而非硬找替代品。只认此前正式确立的剧情事实，**初稿临时编造的不合理细节不自动成为既定事实**。
6. **必须保留亮点，严防改丢神韵**：
   - 重写最容易把原本写得鲜活自然的好点子一刀切改丢，或执行过头导致矫枉过正。必须把初稿中站得住的冲突、巧思与活人细节明确列入【必须保留的亮点】。
7. **先给判定标签，再按 4 段紧凑输出（建议 600~1400 字）**：
   - 第一行必须输出 \`<verdict>PASS</verdict>\` 或 \`<verdict>REWRITE</verdict>\`：
     - 仅当稿件无明显 OOC、无逻辑/时空断层、严格落实用户要求与当前粒度规则时输出 \`PASS\`；
     - 只要存在值得动刀的问题即输出 \`REWRITE\`。
   - 正文严格按以下四栏输出：
     - 【总体诊断】：1~3 句点明核心病灶（PASS 时简述为何可直接采纳）。
     - 【必须保留的亮点】：列明初稿中写得鲜活自然、应原样保留的点。
     - 【逐项修改清单】：按优先级分条列出（原句引用 → 病根分析 → 明确标注【删】/【简化】/【改法】）。
     - 【重写执行提醒】：节奏、人设边界与格式遵守的收尾要点。`;

/**
 * 按任务粒度叠加专属审稿条款（防止拿正文标准去乱审 60 字提纲，或漏审导演着墨 OOC）。
 */
export function criticTierRubric(task = 'chapter', { keep = 0, adjustCurrent = false, keepChapters = 0 } = {}) {
    if (task === 'subdiv') {
        return [
            '=== 本次审稿对象：【细拍展开】（<StorySubBeats>：分析 + 局面推进｜导演着墨） ===',
            '这是最接近正文落笔的一层，除通用审稿铁律外，**重点审校以下 5 项（尤其主查【导演着墨】误导 OOC）**：',
            '1. **逐段拷问【导演着墨】是否诱导角色 OOC**：检查着墨是否为了推进气氛或亲密，逼迫原本高冷、骄傲、戒备或毒舌的角色违背性格去温柔、示弱或贴靠。若存在，直接给出**贴合其原本性格的表达方式**（例如：嘴硬挑刺实则留了退路、公事口吻掩饰关照），绝不能让正文模型按通用模板写崩。',
            '2. **把台词/心理/亲密真实感下沉到【导演着墨】审校**：',
            '   - 心理着墨不能只空泛指示“写出她的紧张/害羞/心动”，必须指出应点名角色**具体在盘算、担心、回忆或在意什么**（也不得写成心理学家式自我剖析）；',
            '   - 互动与对话着墨不能把来回排成辩论赛、相声或有问必答，应指出角色真实的交流目的（试探/敷衍/要答案/转移话题）；',
            '   - 亲密或暧昧场景的着墨严禁引导正文套用“换个名字谁都能用”的通用情色/甜宠模板，必须点名保留原有性格与双方真实过往分寸；',
            '   - 避免要求正文每段机械凑满“动作+台词+心理解释”或堆砌喉结/指腹/瞳孔等监控式微动作清单。',
            '3. **段尾留活口 & 尾巴交接**：检查每段【局面推进】与【导演着墨】是否擅自写死成“两人睡去 / 合眼入眠 / 彻底沉睡 / 一夜无话 / 散场即止”。从第 2 段起的【导演着墨】是否写明了“若 {{user}} 已自行收尾则直接进本段；若留着开放尾巴则先补几笔自然收口再切入本段”。',
            '4. **慢写抓手与前因**：是否有明确的过程与环境/器物/情绪抓手让正文写慢写透，而不是一句“一番忙活后”草草带过。',
            '5. **越拍边界**：是否提前偷跑后续拍、擅自把整章大结局提前写掉；段内有否误嵌多余数字编号破坏格式。',
        ].join('\n');
    }

    if (task === 'epic') {
        const lines = [
            '=== 本次审稿对象：【篇章大纲】（<StoryEpic>：标题 / 篇章 / 章内容 / 大高潮 / 伏笔 / 既成事实） ===',
            '⚠ **粒度豁免**：篇章是宏观章表，**禁写正文台词、具体招式与微表情**，绝不可要求章表去写对话或心理细节。',
            '重点审校以下 5 项：',
            '1. **五阶关系锁与单部跨度**：对照近期对话校准双方真实关系阶段（1陌生 / 2好感 / 3暧昧 / 4喜欢确立 / 5老夫老妻）。严查 1~2 阶开局却在末章速通摊牌表白，或 3~4 阶强行倒退回“初识破冰”。核对【既成事实】里的关系定位与【大高潮】章号是否自洽。',
            '2. **反制式化与反事先排练**：相邻两章的矛盾形状是否雷同（如连续两章都是“遇袭/意外→救场→升温”或“接差事→办掉”）？大高潮前是否有实打实的积攒，大高潮后是否有余波与阶段归宿？',
            '3. **防无端发黑 & 防掀翻玩家期待**：是否无故天降暗杀/重伤/为了惨而惨？是否使用“就在即将…之际突然…”粗暴掀掉 {{user}} 正在促成的事？',
            '4. **第 1 章衔接近期对话**：第 1 章的「起」是否紧贴近期对话最后一幕的时空、约定与余波，而不是无视现成线头另起炉灶。',
        ];
        if (keepChapters > 0) {
            lines.push(adjustCurrent
                ? `5. **锁定边界核验**：前 ${keepChapters} 章必须一字未改；第 ${keepChapters + 1} 章只微调收尾「合」来接住后面，未改动其既有主干。`
                : `5. **锁定边界核验**：前 ${keepChapters} 章已锁定，必须检查其是否被改动或偷换内容。`);
        }
        return lines.join('\n');
    }

    if (task === 'interlude') {
        return [
            '=== 本次审稿对象：【间章】（<StoryInterludeChapter>：标题 / 场合 / 日常画面） ===',
            '重点审校以下 4 项：',
            '1. **人就在身边**：是否写在刚收尾主线里的这批身边人（同一活动范围/铺子/队伍），有没有跑偏跳去写远方陌生人视角的“平行空镜设定集”。',
            '2. **生活质感与信息含量**：是否既不干瘪流水账（只有吃饭逛街无信息），又带着与主线有关的余波、风声或暗线——且**没有当场点破兑现**。',
            '3. **不推进主线 & 不绑架 {{user}}**：每个画面能否独立成立、可随时切回主线，没有把 {{user}} 强行写进拍里代写决策。',
            '4. **人设连续性**：身边配角的互动与拌嘴是否贴合各自性格，不写成千人一面工具人。',
        ].join('\n');
    }

    if (task === 'thread') {
        return [
            '=== 本次审稿对象：【支线】（<StoryThreads>：标题 / 目标 / 切入 / 落点 / 时限） ===',
            '重点审校以下 3 项：',
            '1. **配菜定位与克制开销**：是否服务主线（给动机/给线索/给压力/给位移），守住单一落点、一两拍收束，没有膨胀成抢戏的第二条主线。',
            '2. **进度与角色动机自洽**：是否越过主线当前进度提前爆料？引发切入的人或事是否符合人物自身利益与脾气，而非硬塞工具人？',
            '3. **不替 {{user}} 起手**：切入点应由世界/他人动作发起，不预设 {{user}} 必然主动去问或去做。',
        ].join('\n');
    }

    if (task === 'side') {
        return [
            '=== 本次审稿对象：【插曲】（<StoryInterlude>：标题 / 内容 / 接在） ===',
            '重点审校以下 3 项：',
            '1. **轻巧切面、不推主线**：是否写清别人在过日子/小误会/旧事余味（1~2 画面），没有越俎代庖去推进主线。',
            '2. **埋线不点破**：若有细线，只露端倪不当场解释说明。',
            '3. **人物自然度 & 接入位置**：「接在」的拍号是否合理存在，人物言行是否贴卡无 OOC。',
        ].join('\n');
    }

    // default: chapter
    const partialNote = keep > 0
        ? `（本次仅审校第 ${keep + 1} 拍起的重排剩余拍；前 ${keep} 拍已演不动。）`
        : '';
    return [
        `=== 本次审稿对象：【本章拍表】（<StoryChapters>：章标题 / 篇章 / 范围 / 章目标 / 拍 / 剧情锚点）${partialNote} ===`,
        '⚠ **粒度豁免（必读）**：拍是给正文模型的简练导演提纲（每拍 **1~2 句、约 40~90 字**），**本来就严禁写台词、招式细节与微表情**！审稿时绝不可批评拍表“不够细腻、没有对话或心理活动”，以免把提纲催肥成小作文。',
        '重点审校以下 5 项：',
        '1. **颗粒度越界 & 写死结局**：严抓单拍超过 90 字写进一招一式过招、受伤部位或具体台词；遭遇冲突/围堵/危机节点时，必须检查是否停在“压迫与可用退路/破绽”的**开放路口**，严打预先写死战斗流程与胜负结局。',
        '2. **首拍无缝衔接现场**：第 1 拍（或重排首拍）是否紧接近期对话最后一幕的即时时间、地点与未完约定？需要跨夜或换地图时是否老实写了过渡拍，而非无过渡瞬移。',
        '3. **拒绝硬切凑数与模板循环**：是否把一件小事（如出门/赶路/进门）硬切两三拍空话？相邻拍是否重复同一形状？拍表与【剧情锚点】是否数量一致、锚点是否可验证且未预设 {{user}} 胜负或选择。',
        '4. **用户要求与朱批落实度**：对照上方用户的明确要求与当前篇章 ▶ 定位，有冲突时必须确认拍表是否顺从用户，而不是死守旧章表敷衍。',
        '5. **人物逻辑自洽**：这一章里各角色出面、让步、翻脸或隐瞒的理由，是否符合其身份性格与刚发生的前文因果。',
    ].join('\n');
}

/**
 * 仅当勾选了「微澜日常」或「绯慕模式」时追加对应的审稿核验条款。
 */
export function criticStyleRubric(rawStyle, task = 'chapter') {
    const s = normalizeStyleFlags(rawStyle);
    if (!s.weilan && !s.feimu) return '';
    const lines = [`=== 额外风味审稿核验（用户当前启用：${styleFlagsSummary(s)}） ===`];
    if (s.weilan) {
        lines.push(
            '【微澜日常核验】',
            '- **替换人名测试**：把每段/每拍里的角色名字换成任意路人甲，故事是否依然成立？如果成立，立刻判为“空心泛化”，要求补出专属于该角色的小习惯、口头禅、旧物件、旧约或性格反差。',
            '- **踢掉空壳流水账**：吃饭、散步、赶路如果没有产生人物反差、信息差或关系微澜，直接建议删除或改切入角度。',
        );
        if (task === 'chapter') {
            lines.push('- （注意）微澜生效于节拍的切入角度与呼吸感，仍不许把节拍写超 90 字小作文。');
        }
    }
    if (s.feimu) {
        const levelLabel = FEIMU_LEVELS[s.feimuLevel];
        lines.push(
            `【绯慕模式·${levelLabel}核验（专治“绯慕式 OOC”）】`,
            '- **绝不允许因开绯慕而破人设**：高冷/傲娇/戒备角色遇到暧昧互动时，必须保持其原有尊严、口吻与防线——只许在具体场景细节里露出一两寸“不寻常破例”，严打瞬间变身油腻撩人或盲目恋爱脑。',
            '- **封杀烂俗硬凑套路**：出现靠“平地跌倒撞怀、突然下雨同屋、失智强迫”硬拉距离的，一票否决直接重写。',
            `- **浓度核对（当前档位：${levelLabel}）**：${s.feimuLevel === 'light'
                ? '应只是顺带点缀一处细小偏爱或轻微心动，若整篇都在腻歪抢戏即判超标；'
                : (s.feimuLevel === 'rich'
                    ? '应真正以关系拉扯、独处试探与暧昧张力为主轴（不违背五阶步幅与不替 {{user}} 答应的前提下），若写得公事公办、毫无暧昧余温即判欠火候；'
                    : '正事推进与感情拉扯应自然交织半数左右，既不盖过正事也不清汤寡水。')}`,
            '- **留白与主权**：凡触及表白、定情或亲密升级，必须停在开放互动点，严禁替 {{user}} 答应、回应或把关系结果写死。',
        );
    }
    return lines.join('\n');
}

/**
 * 组装最终的审稿系统提示词（可在基础提示词上追加当次任务的粒度卡与风味卡）。
 */
export function buildDirectorCriticSystemPrompt({
    task = 'chapter',
    styleFlags = null,
    customCorePrompt = '',
    keep = 0,
    adjustCurrent = false,
    keepChapters = 0,
} = {}) {
    const core = String(customCorePrompt || '').trim() || DEFAULT_DIRECTOR_CRITIC_CORE;
    const tier = criticTierRubric(task, { keep, adjustCurrent, keepChapters });
    const style = criticStyleRubric(styleFlags, task);
    return [core, tier, style].filter(Boolean).join('\n\n');
}

/**
 * 把「已落盘的当前方案」序列化成审稿可核查的初稿文本（给面板「🔍 审稿并重写」按钮用）。
 */
export function serializeSavedPlanForCritique(task, {
    root = null,
    main = null,
    epic = null,
    interlude = null,
    subdiv = null,
    item = null,
    beat = 0,
} = {}) {
    if (task === 'epic' && epic) {
        const title = String(unwrap(epic[EP.title]) ?? '').trim();
        const line = String(unwrap(epic[EP.line]) ?? '').trim();
        const chapters = epicChapters(epic);
        const written = epicChapter(epic);
        const climax = epicClimax(epic);
        const hooks = epicHooks(epic);
        const ledger = String(unwrap(epic[EP.ledger]) ?? '').trim();
        return [
            '<StoryEpic>',
            `标题: ${title}`,
            `篇章: ${line}`,
            ...(chapters.length ? [`章内容（当前已演到第 ${written}/${chapters.length} 章）:`, ...chapters.map((c, i) => `${i + 1}. ${i + 1 <= written ? '[已演锁定] ' : ''}${c}`)] : []),
            ...(climax ? [`大高潮: ${climax}`] : []),
            ...(hooks.length ? [`伏笔: ${hooks.join('；')}`] : []),
            ...(ledger ? [`既成事实: ${ledger}`] : []),
            '</StoryEpic>',
        ].join('\n');
    }

    if (task === 'chapter' && main) {
        const title = String(unwrap(main[MAIN_TITLE]) ?? '').trim();
        const arc = String(unwrap(main[MAIN_ARC]) ?? '').trim();
        const scope = String(unwrap(main[MAIN_SCOPE]) ?? '').trim();
        const goal = String(unwrap(main[MAIN_GOAL]) ?? '').trim();
        const beats = beatsOf(main);
        const anchors = anchorsOf(main);
        return [
            '<StoryChapters>',
            `章标题: ${title}`,
            ...(arc ? [`篇章: ${arc}`] : []),
            ...(scope ? [`范围: ${scope}`] : []),
            ...(goal ? [`章目标: ${goal}`] : []),
            ...(beats.length ? ['拍:', ...beats.map((b, i) => `${i + 1}. ${b}`)] : []),
            ...(anchors.length ? ['剧情锚点:', ...anchors.map((a, i) => `${i + 1}. ${a}`)] : []),
            '</StoryChapters>',
        ].join('\n');
    }

    if (task === 'subdiv' && subdiv) {
        const items = Array.isArray(subdiv.items) ? subdiv.items : [];
        return [
            '<StorySubBeats>',
            ...(beat ? [`所属拍号: 第 ${beat} 拍`] : []),
            ...(subdiv.plan ? [`分析: ${String(subdiv.plan).trim()}`] : []),
            ...(subdiv.title ? [`标题: ${String(subdiv.title).trim()}`] : []),
            '段:',
            ...items.map((text, i) => `${i + 1}. ${text}`),
            '</StorySubBeats>',
        ].join('\n');
    }

    if (task === 'interlude' && interlude) {
        const title = String(unwrap(interlude[IL.title]) ?? '').trim();
        const scene = String(unwrap(interlude[IL.scene]) ?? '').trim();
        const beats = interludeBeatsOf(interlude);
        return [
            '<StoryInterludeChapter>',
            `标题: ${title}`,
            ...(scene ? [`场合: ${scene}`] : []),
            '拍:',
            ...beats.map((b, i) => `${i + 1}. ${b}`),
            '</StoryInterludeChapter>',
        ].join('\n');
    }

    if (task === 'thread' && item) {
        return [
            '<StoryThreads>',
            `标题: ${String(unwrap(item[THREAD_FIELDS.title]) ?? '').trim()}`,
            `目标: ${String(unwrap(item[THREAD_FIELDS.goal]) ?? '').trim()}`,
            `切入: ${String(unwrap(item[THREAD_FIELDS.entry]) ?? '').trim()}`,
            `落点: ${String(unwrap(item[THREAD_FIELDS.land]) ?? '').trim()}`,
            `时限: ${String(unwrap(item[THREAD_FIELDS.due]) ?? '').trim()}`,
            '</StoryThreads>',
        ].join('\n');
    }

    if (task === 'side' && item) {
        return [
            '<StoryInterlude>',
            `标题: ${String(unwrap(item[INTERLUDE_FIELDS.title]) ?? '').trim()}`,
            `内容: ${String(unwrap(item[INTERLUDE_FIELDS.beat]) ?? '').trim()}`,
            `接在: ${String(unwrap(item[INTERLUDE_FIELDS.after]) ?? '').trim() || '随时'}`,
            '</StoryInterlude>',
        ].join('\n');
    }

    return root ? JSON.stringify(root, null, 2) : '';
}

/**
 * 组装送给审稿模型的 User 消息：背景上下文 + 用户原始要求/风味 + 【待审导演稿】。
 */
export function buildDirectorCriticUserMessage({
    task = 'chapter',
    draftText = '',
    contextBlocks = [],
    userAsk = '',
    pinnedAsk = '',
    styleFlags = null,
    userCritique = '',
} = {}) {
    const taskLabel = DIRECTOR_TASK_LABELS[task] || '剧情设计';
    const sections = [];
    for (const blk of (Array.isArray(contextBlocks) ? contextBlocks : [])) {
        const t = String(blk ?? '').trim();
        if (t) sections.push(t);
    }
    const reqParts = [];
    if (String(pinnedAsk || '').trim()) reqParts.push(`【钉住的长期要求】\n${String(pinnedAsk).trim()}`);
    if (String(userAsk || '').trim()) reqParts.push(`【本轮用户明确要求】\n${String(userAsk).trim()}`);
    const sfSummary = styleFlagsSummary(styleFlags);
    if (sfSummary) reqParts.push(`【本轮启用风味开关】${sfSummary}`);
    if (String(userCritique || '').trim()) reqParts.push(`【用户附带重点不满/自订批注】\n${String(userCritique).trim()}`);
    if (reqParts.length) {
        sections.push(`=== 用户要求与审稿侧重（最高优先级对照基线） ===\n${reqParts.join('\n\n')}`);
    }
    sections.push(`=== 待审${taskLabel}初稿（请严格照上述准则逐项审查并输出修改单；绝不代写最终区块） ===\n${String(draftText || '').trim()}`);
    return sections.join('\n\n');
}

/**
 * 解析审稿输出里的 `<verdict>PASS|REWRITE</verdict>` 与正文修改单。
 */
export function parseDirectorCritique(rawText) {
    const raw = String(rawText ?? '').trim();
    const m = raw.match(/<verdict\b[^>]*>([\s\S]*?)<\/verdict>/i);
    const token = m ? m[1].trim().toUpperCase() : '';
    let verdict = 'REWRITE';
    if (/\bPASS\b|无需重写|可直接采用|直接采纳/.test(token)) {
        verdict = 'PASS';
    } else if (!m && /^(?:PASS\b|【总体诊断】[^\n]*(?:通过|无需修改|可直接采用))/i.test(raw)) {
        verdict = 'PASS';
    }
    const cleanCritique = raw.replace(/<verdict\b[^>]*>[\s\S]*?<\/verdict>/gi, '').trim();
    const diagMatch = cleanCritique.match(/【总体诊断】[：:\s]*([\s\S]*?)(?=\n【|$)/);
    const summary = diagMatch ? diagMatch[1].replace(/\s+/g, ' ').trim().slice(0, 140) : '';
    return {
        verdict,
        passed: verdict === 'PASS',
        cleanCritique: cleanCritique || raw,
        summary,
    };
}

/**
 * 把「上一版初稿 + 确认后的审稿修改单」拼成交给二阶段重写模型的交接区块（继承 Auto-Rewrite-Studio DEFAULT_DUAL_HANDOFF_TEMPLATE）。
 */
export function buildDirectorRewriteHandoff({
    task = 'chapter',
    draftText = '',
    critiqueText = '',
    userNote = '',
    keep = 0,
    keepChapters = 0,
    adjustCurrent = false,
} = {}) {
    const tag = DIRECTOR_TASK_TAGS[task] || 'StoryChapters';
    const taskLabel = DIRECTOR_TASK_LABELS[task] || '剧情设计';
    const critiqueBody = String(critiqueText || '').trim();
    const noteBody = String(userNote || '').trim();
    const guardNotes = [];
    if (task === 'chapter' && keep > 0) {
        guardNotes.push(`前 ${keep} 拍已演且在本阶段保留不动，本次只需输出第 ${keep + 1} 拍起的剩余拍及对应锚点。`);
    }
    if (task === 'epic' && keepChapters > 0) {
        guardNotes.push(adjustCurrent
            ? `第 1~${keepChapters} 章必须一字未改照抄；第 ${keepChapters + 1} 章保留已演主干仅微调收尾衔接。`
            : `第 1~${keepChapters} 章必须一字未改照抄。`);
    }
    if (task === 'subdiv') {
        guardNotes.push('每段必须保留双层结构「【局面推进】… ｜ 【导演着墨】…」，严禁将段尾写死入眠/散场，并重点按审稿单纠正导演着墨里的人设 OOC 写法。');
    }
    const sections = [
        `=== 【上一版${taskLabel}初稿原文（审稿靶点，请在此基础上保留亮点并彻底改正病灶）】 ===`,
        String(draftText || '').trim(),
    ];
    if (critiqueBody) {
        sections.push(
            '',
            '=== 【独立主审编辑修改意见单（最高优先级重写指令；不要只是换词润色，必须照单实改）】 ===',
            critiqueBody,
        );
    }
    if (noteBody) {
        sections.push(
            '',
            '=== 【用户即时意见（最高优先级指令；若与审稿修改单或旧版冲突，一律以用户意见为准）】 ===',
            noteBody,
        );
    }
    sections.push(
        '',
        '【重写执行纪律（必须遵守）】',
        '1. **必须先守住【必须保留的亮点】**：不要一刀切改丢初稿里本来写得鲜活、贴人设的细节，也不要为了执行某条意见矫枉过正。',
        '2. **逐条落实【逐项修改清单】与【用户即时意见】**：凡指出的 OOC、越权替 {{user}} 决策、逻辑/时空断层、套路重复或着墨失真，必须彻底重写到位；标【删】的注水内容直接删去。',
        '3. **不受初稿临时废料绑架**：只认此前正式确立的世界书、近期对话与用户要求，初稿临时编造的不合理细节不得自动带入新版。',
        ...(guardNotes.length ? [`4. **结构与锁定边界**：${guardNotes.join(' ')}`] : []),
        `${guardNotes.length ? '5' : '4'}. **纯正格式输出**：在正文中不要复述审稿意见，严格按要求输出完整的 \`<${tag}>...</${tag}>\` 区块。`,
    );
    return sections.join('\n');
}
