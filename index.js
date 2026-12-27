/**
 * 故事导演 · Story Director
 *
 * 一个挂在**任意 MVU 角色卡**上的剧情推进插件：把「接下来该演什么」交给
 * **故事神谕（story-oracle）**去设计，插件负责调度与落拍。
 *
 * 三条线，各有节奏：
 *   · 主线 —— 一条按章推进的长线。神谕定章（4~6 拍），正文一拍一拍演；
 *             拍真的落进正文后正文模型写变量回报，插件自动换拍、换章，
 *             章目标达成后请神谕按**当前情况**设计下一章（弧线可以跨很多章）。
 *   · 支线 —— 并行的短支线：进入点 + 落点，一两拍就收，插件按「每 N 轮」续上新的。
 *   · 插曲 —— 幕间小段（日常 / 误会 / 闲话 / 旧事）：不推主线，只做呼吸感与埋线，
 *             接在某一拍之后才出现，演完即走。
 *
 * 全部状态写在 `stat_data.故事导演` 命名空间下，不碰角色卡自己的变量；
 * 字段写法在插件自带的世界书「故事导演」里（缺失时自动安装）；其他任务与进度规则由代码提供。
 */

import { createCoopSystem } from './coop/bootstrap.js';
import { mvuApiFor } from './coop/mvu.js';
import { designTemplates, preserveDesignTemplates } from './coop/design-worldbook.js';
import { setPromptEntries, FIELD_PROMPTS, fieldPromptName, FIELD_PROMPT_DEFAULT_NOTE } from './prompt-worldbook.js';
import { createMessageRefreshQueue } from './message-render.js';
import { createUpdateReloader } from './update-reload.js';
import {
    CRITIC_API_MODES, normalizeCriticApiConfig, listConnectionProfiles,
    describeCriticApiConfig, fetchCriticCustomModels, requestCriticCompletion, testCriticConnection,
} from './critic-api.js';
import {
    DIRECTOR_TASK_LABELS, DEFAULT_DIRECTOR_CRITIC_CORE,
    buildDirectorCriticSystemPrompt, buildDirectorCriticUserMessage,
    serializeSavedPlanForCritique, parseDirectorCritique, buildDirectorRewriteHandoff,
} from './critic.js';
import { extension_settings } from '../../../extensions.js';
import {
    eventSource, event_types, saveSettingsDebounced, saveSettings,
    setExtensionPrompt, extension_prompt_types, extension_prompt_roles,
    chat, updateMessageBlock, saveChatDebounced, isGenerating, isChatSaving,
} from '../../../../script.js';
import {
    world_names, selected_world_info, world_info, onWorldInfoChange, updateWorldInfoList, loadWorldInfo, saveWorldInfo,
} from '../../../world-info.js';
import {
    NS, PATH, THREAD_FIELDS, INTERLUDE_FIELDS, MAIN_TITLE, MAIN_ARC, MAIN_SCOPE, MAIN_GOAL, MAIN_BEATS, MAIN_ANCHORS, MAIN_STARTED, MAIN_ENDED, MAIN_CLOSED,
    INTERLUDE, IL, emptyInterlude, interludeChapterOf, interludeActive, interludeBeatsOf, interludeBeat,
    EPIC, EP, emptyEpic, epicOf, epicStarted, migrateEpicKeys, epicChapters, epicMovements, epicClimax,
    epicChapterCount, epicFinished, epicHooks, epicChapter, renderEpicSection, epicFromBlock, epicAskText, userAskText,
    critiqueText,
    FEIMU_LEVELS, normalizeStyleFlags, hasStyleFlags, styleFlagsSummary, styleFlavorHint, styleDirectiveBlock,
    TONES, toneOf, toneOptions, toneDirective,
    KEY_BEAT, KEY_BEAT_DONE, KEY_CHAPTER_DONE, KEY_READY, KEY_REVIEW, KEY_REVIEW_NOTE,
    REVIEW_PASS, REVIEW_STATES, REVIEW_MAX_RETRY, REVIEW_TAG, REVIEW_NOTE_TAG, SELF_CHECK_TAG,
    STATUS_PENDING, STATUS_ACTIVE, STATUS_DONE, STATUS_SKIPPED, STATUS_STALLED,
    isPlainObject, unwrap, unwrapDeep, display, toNumber, truthy,
    reviewLadder, STRIKES_BEFORE_EPIC, nsHasState, beatRollbackTarget, reviewAction, REVIEW_SETUP,
    capText, capTextTail, splitBeats, beatsOf, parseBlocks, storyAuditVerdict,
    emptyMain, mainOf, listOf, currentBeat, currentAnchor, anchorsOf, reviewStateOf, reviewNoteOf,
    isLiveThread, threadLanded, interludePending, interludeAfter,
    nextId, takenTitles, completedMainTitles,
    renderMainSection, renderThreadsSection, renderInterludeSection, renderContractSection, renderInjectionHeader,
    renderInterludeChapterSection, renderStoryLog, stripScriptChunks, transportErrorOf,
    // ★ 0.51.0：一拍写不完就细分（见 model.js 里 SUBDIV 那段说明）
    SUBDIV, SD, subdivOf, subdivActive, subdivAdvance, subdivFromBlock, subdivBatchFromRaw, parseSubdivSegment, renderSubdivSection,
    // ★ 0.52.0：可以提前把后面几拍也排好（按拍号存，到那一拍自动生效）
    SUBDIV_TABLE, subdivTable, subdivAt,
    chapterFromBlock, threadFromBlock, interludeFromBlock, interludeChapterFromBlock,
    applyNsCommands, extractNsCommands, landingOpsInReply, storyBlockFailure, recognizedFieldNames,
    worldbookDigest, setInterludeWritesAllowed, beatOrderSkipsRead,
    mergeBeats, remainingBeatBudget, worldbookUpdateDecision, setCoopScene, configureDesignPrompt,
    outlineAnchorIssue, parseOutlineReceipt,
} from './model.js';

const ID = 'story-director-self';
/**
 * ★ 0.63.3：上游原版用的设置键。
 *
 * 以前我们的 ID 也是 `'story-director'` —— 和上游一模一样。后果不是"看起来像"：
 * `extension_settings` 是**按 ID 共用**的，两个实例会互相补默认值、互相覆盖字段；
 * 更要命的是两边都监听同一条回复、各自 `evaluateDirector()` 推一次拍，
 * 于是**一拍常常只演一小段就被推进了**（用户报的「每一拍内容变少了」）。
 * 现在自用版用独立的键，老键只在第一次升级时被搬一次（见 store()）。
 */
const LEGACY_ID = 'story-director';
const PLUGIN_WORLD = '故事导演';
const SCHEMA_VERSION = 1;
/**
 * 插件版本 —— **只用于显示**（真正的版本号在 `manifest.json`，酒馆按它判断有没有更新）。
 * ⚠ 改 manifest 的版本号时这里也要跟着改：`probe-about` 钉住了两者一致。
 */
const VERSION = '0.74.3';
let coop = null;

/** 我们自己的四个注入槽。故事神谕的引导用 'story_oracle_plan'，别的扩展也用各自的名字，互不占用。 */
const SLOT = {
    main: 'story-director-main',
    threads: 'story-director-threads',
    interludes: 'story-director-interludes',
    contract: 'story-director-contract',
    coop: 'story-director-coop',
};
/**
 * 与原版「故事神谕」的**能力探测**结果（只探测它真的提供了什么，不看版本号）。
 * 为什么需要：SO_API_VERSION 只在**破坏性**改动时才 +1，所以「版本号够」不代表「这些方法都在」——
 * 神谕各版本是逐个长出来的（context / guidance / registerMode）。缺哪个就说缺哪个，
 * 否则用户只会看到「剧情不生成 / 设定没读到」这种无头案。
 */
const oracleCaps = {
    present: false,      // 有没有挂出 window.StoryOracleAPI
    run: false,          // 裸模型调用（必需）
    context: false,      // 上下文构建器
    worldInfo: null,     // 取世界书设定（null = 还没试过）
    transcript: false,   // 取近期对话（必需）
    guidance: false,     // 读神谕自己的引导（可选，只有它才需要）
    registerMode: false, // 在神谕窗口里注册「故事导演」模式（可选）
    addMessageAction: false, // 给神谕回复挂按钮（可选）
    // ⚠ 这里**刻意不探测 appendReply**：本插件绝不往神谕窗口（对话）里写任何东西 —— 见 askOracle 里的事故注释。
    //   把它列成「能力」会被误读成「缺了什么」，而它其实是主动不用的东西。
};

function probeOracleCaps() {
    const api = window.StoryOracleAPI;
    oracleCaps.present = !!api;
    oracleCaps.run = typeof api?.run === 'function';
    oracleCaps.context = !!api?.context;
    oracleCaps.transcript = typeof api?.context?.buildTranscript === 'function';
    oracleCaps.guidance = typeof api?.guidance?.getActive === 'function';
    oracleCaps.registerMode = typeof api?.registerMode === 'function';
    oracleCaps.addMessageAction = typeof api?.addMessageAction === 'function';
    // 不探测 appendReply：我们不用它（绝不往神谕窗口写东西）。
    if (typeof api?.context?.buildWorldInfo !== 'function') oracleCaps.worldInfo = false;
    return oracleCaps;
}

/** 兼容性结论：缺了什么、会怎样、怎么办。 */
function oracleCompatReport() {
    probeOracleCaps();
    const missing = [];
    if (!oracleCaps.present) missing.push('整个接口都没挂出来（window.StoryOracleAPI）——故事神谕没装、没启用，或版本太老（Hook API 是 1.21 起才有的）');
    else if (!oracleCaps.run) missing.push('run()：拿不到模型连接，插件无法生成任何剧情');
    if (oracleCaps.present && !oracleCaps.transcript) missing.push('context.buildTranscript()：读不到最近对话，生成会瞎编');
    if (oracleCaps.present && oracleCaps.worldInfo === false) missing.push('context.buildWorldInfo()：读不到角色卡/世界书设定（版本太老），生成时少一层依据');
    if (oracleCaps.present && !oracleCaps.guidance) missing.push('guidance.getActive()：读不到神谕自己的剧情引导（1.78 起才有）——只用它来避免两边顶牛，缺了不影响主流程');
    if (oracleCaps.present && !oracleCaps.registerMode) missing.push('registerMode()：无法在神谕窗口里加「故事导演」模式（1.21 起才有）');
    if (oracleCaps.present && !oracleCaps.addMessageAction) missing.push('addMessageAction()：神谕回复下方不会有「采用为本故事的下一章」按钮');
    const fatal = !oracleCaps.present || !oracleCaps.run;
    return { caps: { ...oracleCaps }, missing, ok: !missing.length, fatal };
}

const ORACLE_MODE_ID = 'story-director';
const ORACLE_ACTION_ID = 'story-director-adopt';

/** MVU 每轮更新完变量后，先等它自己把这一楼写回，再让我们去读改写。 */
const AFTER_MVU_DELAY = 1500;
/** MVU 的 MESSAGE_RECEIVED 入口有 3s throttle，兜底路径必须晚于它。 */
const AFTER_MESSAGE_DELAY = 4000;
/**
 * 一章/一条支线的拍数上限（防止模型把整本书塞进一章）。
 * ★ 0.27.12：6 → **8**。因为这一版把「一拍」改小了（一拍只写**一个来回**），
 *   一章需要更多拍才撑得住原来的篇幅。
 */
const BEAT_MAX = 8;
const BEAT_MIN = 3;
/**
 * ★ 同一拍连着注入几轮之后，就往注入里加一句「别再重复同一场景 / 同一句台词」。
 *
 * 为什么需要：推进到下一拍的唯一依据是**正文模型回报 `本拍已落 = true`**。
 * 它忘了写（很常见：注意力在正文上），`当前拍` 就停在原地，于是下一轮的注入块
 * 和上一轮几乎**一字不差** —— 提示词如此相似，模型写出高度相似的话是可预期的。
 * 这条是给那种情形兜底的；真正治本的是正文模型按契约回报。
 */
const FOCUS_STALE_REPLIES = 2;

/**
 * ★ 合理性审查的升级梯（见 handleBeatReview / model.js 的 `reviewLadder`）。
 *
 * 原则是用户定的（原话）：
 *   「如果正文合理性审查，返回当前主线提示词不合适，则重新生成拍；
 *     若三次在同一章节的主线收到不合适信号，才重整篇章。」
 *
 * 所以只有两级、只改两种东西：
 *   · 第 1、2 次 → **重排还没演的拍**（已演的一字不动，篇章一个字不动）；
 *   · 第 3 次（同一章累计）→ **改篇章还没写的章** + 重排剩下的拍；
 *     并且**同一章最多改一次篇章**（否则会「改完又报、报了又改」，无限改大纲）。
 *
 * ⚠ 次数**不做成设置**：3 次是原则本身。以前那个 `redesignMax` 旋钮已删，
 *   因为它能让人把梯子调成「报一次就改大纲」（太敏感）或「永远不改」。
 */

/** 注入的状态块标签：被模型抄进正文时按它做确定性剥离。 */
const STATUS_TAG = 'story_director_status';

/** 主线那一节的键名（`故事导演.主线`）。 */
const MAIN_SECTION = '主线';

/**
 * ★ MVU 里到底留哪几个字段 —— 这是**唯一**要跟世界书对齐的清单。
 *
 * 分工见 `storyNs` 上方那段说明：MVU 只放「模型要写/要看」的 token，计划住在插件里。
 *   · `TOKEN_PULL` —— **模型写**的那些（进度信号），每轮从 MVU 抄进剧情状态；
 *   · `TOKEN_PUSH` —— 我们往 MVU 写的那些（比 PULL 多两个：当前拍、幕开关、已收尾）。
 * 名字都取自 model.js 的常量，免得两处各写一遍中文字符串。
 */
const TOKEN_PULL = [
    `${MAIN_SECTION}.${KEY_BEAT_DONE}`,
    `${MAIN_SECTION}.${KEY_CHAPTER_DONE}`,
    `${MAIN_SECTION}.${KEY_READY}`,
    `${MAIN_SECTION}.${KEY_REVIEW}`,
    `${MAIN_SECTION}.${KEY_REVIEW_NOTE}`,
    `${INTERLUDE}.${IL.beatDone}`,
    `${INTERLUDE}.${IL.done}`,
    `${INTERLUDE}.${IL.ready}`,
];
// ⚠ `当前拍` **只推不拉**：换拍节奏归插件（受 minReplies 控制）。模型自己把拍号加一
//   就等于绕过刹车 —— 用户报的「推得太快」有一半是这条路（见 CHANGELOG 0.26.1）。
const TOKEN_PUSH = [
    ...TOKEN_PULL,
    `${MAIN_SECTION}.${KEY_BEAT}`,
    `${MAIN_SECTION}.${MAIN_CLOSED}`,
    `${INTERLUDE}.${IL.active}`,
    // ★ 0.27.10：间章的**画面号也要推**。这一条漏了整整一版 ——
    //   于是「插件推的数字」在变量里根本不存在，模型看到的永远是它自己写的那份，
    //   而插件又从不读它 → 面板永远停在第 1 个画面（用户报的正是这个）。
    `${INTERLUDE}.${IL.beat}`,
];

/** 按 `a.b.c` 取值 / 写值（token 清单用点号路径，短且好读）。 */
function getPath(node, path) {
    let cur = node;
    for (const key of String(path).split('.')) {
        if (!isPlainObject(cur)) return undefined;
        cur = cur[key];
    }
    return cur === undefined ? undefined : unwrap(cur);
}
function setPath(node, path, value) {
    const keys = String(path).split('.');
    let cur = node;
    for (const key of keys.slice(0, -1)) {
        if (!isPlainObject(cur[key])) cur[key] = {};
        cur = cur[key];
    }
    cur[keys[keys.length - 1]] = value;
}

const INTENSITIES = {
    seed: {
        label: '只铺垫',
        caption: '只埋伏笔与暗示，本拍的事件暂不正面发生',
        directive: '只埋伏笔与暗示（异样的细节、巧合、欲言又止），本拍的事件暂不正面发生。',
    },
    normal: {
        label: '自然推进',
        caption: '每个场景让事态朝本拍目标靠近一小步',
        directive: '每个场景让事态朝本拍的目标靠近一小步，铺垫成熟时自然引发。',
    },
    push: {
        label: '尽快引爆',
        caption: '接下来一两个场景内让本拍事件正面发生',
        directive: '在接下来一至两个场景内让本拍的事件正面发生；仍须立足于已有铺垫。',
    },
};

const BOOK_MODES = {
    full: { label: '全部（规则 + 变量 + 写作纪律）' },
    lite: { label: '精简（只留规则 + 变量契约）' },
    vars: { label: '只有变量契约' },
};

const ORACLE_WORLDINFO_MODES = {
    char: { label: '角色卡 / 对话绑定的世界书（默认）', forceMode: 'char' },
    st: { label: '所有已挂载的世界书', forceMode: 'st' },
    off: { label: '不带世界书设定', forceMode: 'off' },
};

// 阶段一：设置

const DEFAULT = {
    enabled: true,
    onlyCoop: false,
    schema: SCHEMA_VERSION,
    tab: 'now',
    bubbleX: null,
    bubbleY: null,
    winX: null,
    winY: null,
    bubbleIcon: '',
    bubbleSize: 52,
    showBubble: true,

    /** 自动化总闸。关掉＝只手动生成与采用，插件不自己推进也不自己开新线。 */
    autoDirector: true,
    /** 换拍：当前拍落了就自动进入下一拍。 */
    autoBeat: true,
    /** 换章：章目标达成且场景收尾后自动请神谕开下一章。 */
    autoChapter: true,
    /** 只强化当前拍已保存的锚点；生成章表时始终生成锚点。 */
    strengthenOutline: false,
    /** 自动续支线：每 threadEvery 轮给一条新的短支线。 */
    autoThread: true,
    /** 自动插曲：那些不占「幕」的随机小段（与「间章」是两回事）。 */
    autoInterlude: true,
    /**
     * 主线的间隙交给「间章」：一章收尾 + 余波之后，自动开一段间章，而不是让场子空着。
     * 间章是日常的、**不必跑完**的幕 —— 演够了就随时回主线。
     */
    autoInterludeChapter: true,
    /** 开间章前还要等几轮（一般是「余波」已经写完）。 */
    interludeGap: 3,
    /** 一段间章最多几拍（日常用不着多）。 */
    interludeBeats: 3,
    /** 每次自动生成都可用的人工审校开关。 */
    /** 拍重新设计的开关（正文模型报「调整 / 驳回」时）。 */
    autoRedesign: true,

    threadEvery: 10,
    interludeEvery: 10,
    /**
     * 三道「别让玩家应接不暇」的闸门（都按 AI 回复数记账，不看墙钟）：
     *   · autoCooldown —— 任意两次自动生成之间至少要隔几轮（跨线生效，防止支线+插曲同一轮一起冒出来）；
     *   · chapterGap   —— 上一章收尾之后，至少过几轮才允许开下一章（留出「余波」的时间）；
     *   · threadWarmup —— 新章开头这几轮先只推主线，别急着往里面插支线。
     */
    autoCooldown: 3,
    chapterGap: 4,
    threadWarmup: 3,
    /**
     * 一拍至少演多少轮才允许换拍。
     *
     * ★ 0.26.1：默认 1 → **2**（当时以为「1 = 一拍一轮，推得太快」）。
     * ★ 0.27.2：2 → **3**。
     * ★ 0.27.12：**回到 1** —— 用户报的「第一拍一回合演完了，还要硬等三回合才跳拍」。
     *
     *   复盘：那个刹车是在治**症状**。真正的病根是**拍太大** —— 神谕被要求把拍写成
     *   「一件能被叙述完的结果」（见主线 · 拍的字段写法），于是一拍一条回复就能落地；
     *   插件只好用「硬等 N 轮」压速度，而那几轮是**纯空转**：拍已经演完了，
     *   注入却还把它当「当前拍」催模型推进（甚至挂一句「你还没回报落地」的假提示）。
     *
     *   现在改从粒度上治：一拍 = **一个来回的一次交锋**（拍更多、每条更小），
     *   落地就**立刻**进下一拍。物理上也不会失控 —— 一次心跳最多进一拍，
     *   所以「一拍 ≤ 一条回复」是天然下限，一章再快也要 N 条回复。
     *
     *   想慢还是可以调大（这就是留着这个设置项的理由：某些模型会乱报落拍）。
     */
    minReplies: 1,
    /** 两次「重排剩下的拍」之间至少隔几轮（防连着重生成，烧 token 也把剧情搅乱）。 */
    redesignGap: 3,

    /** 注入开关。 */
    injectMain: true,
    injectThreads: true,
    injectInterludes: true,
    injectContract: true,
    /**
     * 强制「不安排 {{user}} 的行为」。**默认必须开着**：
     * 剧情该由「世界里发生了什么 + 别人的行动 + 伏笔」推动，而不是替玩家安排他要去做什么。
     * 关掉之后注入里关于这条的硬约束全部消失（只留「不许无中生有」那些），代价自负。
     */
    banUserAction: true,
    injectDepth: 4,
    maxThreads: 2,
    maxInterludes: 1,

    /** 生成用的上下文。 */
    intensity: 'normal',
    /**
     * 请神谕排一章时「大约几拍」。
     * ★ 0.27.12：4 → **6**。一拍改小成「一个来回」之后，一章要多几拍才撑得住原来的篇幅
     *   （一章 ≈ 拍数条回复；以前 4 拍 × 硬等 3 轮 = 12 条，其中大半是白等）。
     */
    beatTarget: 6,
    /**
     * ★ 0.51.0：一拍一层楼写不细时，**先分析它、再把它展开成几段**（细分）。
     *
     * 用户提的：「一般一个节拍一层楼，但某个节拍一层楼写不完、或者写不细 ——
     * 想给某个节拍再做一个细分，拓展它，细分走完还能接上原本的节拍。」
     * 这里是「默认几段」（2）；弹窗里可以每次另选 **1~6** —— 一段也是合法选择（只想补一层楼）。
     */
    subdivCount: 2,
    /**
     * 一个**篇章**（一部完整的大故事）由几章组成。
     * 篇章的章表就是这个长度；写满这些章，这一部就收尾、换新的一部。
     */
    chaptersPerEpic: 4,
    /**
     * 篇章：先定一部**围绕 {{user}}** 的大故事（由若干章组成，每章自己闭环），
     * 再由主线把每一章细化成拍 —— 主线不平淡的关键。
     * autoEpic=true 时会在开第一章之前自动定篇章。
     *
     * ⚠ **篇章只由两件事动**（0.25.0 起的硬规矩，见 CHANGELOG 0.25.0）：
     *   · 正文模型在同一章里**累计三次**报「当前主线不合适」→ 改掉还没写的章（`reviewLadder`）；
     *   · 用户自己点「重新定篇章（换一部）」「按现在的情况重新校准」。
     * 原来还有一个「每开新章前自动校准」的开关（`evolveEpic`）—— 它的触发条件自相矛盾，
     * **从来没生效过**；而一旦按字面修好，就会变成「每换一章就改一次大纲」，
     * 正是「推了一下剧情篇章大纲就自己变了」。所以直接删掉，不给第三种改法。
     */
    autoEpic: true,
    /**
     * ★ **每章演完后检查一次篇章**（0.27.0，用户提的）。
     *
     * 「一章完美结束了之后，是不是应该加一个篇章检查任务呢？不像之前的任务是重新生成篇章 ——
     *   已经有完成的章节了，只是检测，看看事情现在的发展，适当调整之后的发展。」
     *
     * 所以它和「重新定篇章」「重新校准」都不一样：**先判断，默认不动**；只有真的走不通的那几章才改。
     * 时机利用**间章**那几轮（旧章刚完、新章还不该立刻衔接），不占主线的等待；不走间章时在开下一章前做。
     * 成本：**一部一次/章**。
     */
    auditEpic: true,
    /** 基调：由用户在下拉里选（冒险 / 日常 / 悬疑……），决定这条长线是什么型的故事。 */
    tone: 'auto',
    storyTranscript: true,
    oracleWorldInfo: 'char',
    /**
     * ★ 0.60.4：三个上下文上限 —— **0 / 留空 = 不限**（窗口够大就一点不砍）。
     * 只有填了正数才裁：对话砍最早的楼层（`capTextTail`），世界书保留首尾挖中间（`capText`）。
     */
    transcriptLimit: 0,
    worldInfoLimit: 0,
    ownBookLimit: 0,
    /** 一次性迁移标记：老存档那套默认上限（12000 / 40000）已经改成「不限」（见 store()）。 */
    transcriptLimitBoost: 0,

    /** 世界书。 */
    bookMode: 'full',
    autoInstallBook: true,
    /**
     * ★ 自带世界书的**内容**更新时自动重装。
     *
     * 为什么需要：插件原来只在「世界书缺失」时才安装 —— 我们自己改了世界书（加纪律、改变量契约），
     * 已经装过的人**永远拿不到新内容**，只能靠人手动点「安装／重装」。
     * 开这个之后会拿带版本标记的那份比对，发现旧了就自动更新（★ 0.37.0 起**不再留本地备份**：
 * 旧版本在仓库里有 tag，要回退就装那一版的扩展包 —— 见「关于」页的「版本与回退」）。
     */
    autoUpdateBook: true,
    autoMountBook: true,
    /**
     * ★ 总开关关掉时，**顺手把自带世界书从全局挂载里摘掉**（0.27.7，用户提的）。
     *
     * 为什么：关掉总开关的意思是「别再影响我的聊天了」—— 但世界书是**酒馆**在注入，
     * 不归插件管：插件停了，那本契约还在每一轮往上下文里塞「你会收到幕后演出计划」。
     * 于是关掉之后聊天反而更别扭（模型在等一个永远不来的计划）。
     *
     * `bookMountedBySwitch` 记的是**「是这次关开关把它摘掉的」** ——
     * 只有这一种情况才在开回来时自动挂回去：你本来就没挂，或者你自己摘的，都不动它。
     */
    bookUnmountOnOff: true,
    /** 内部记账：上次关总开关时，是我们把世界书摘下来的吗？（见 bookUnmountOnOff） */
    bookMountedBySwitch: false,

    /**
     * ★ 0.71.0：是否启用「全局共享剧情状态」（所有角色卡 / 聊天共用同一份篇章、主线、细分、支线、插曲与章节史）。
     * 默认 false（按聊天各自独立，防不同卡串台）；开启后换卡 / 角色卡更新可直接无缝接续同一份故事计划。
     */
    globalStory: false,
    /** 各聊天切片的简要来源信息（角色名 / 聊天名 / 更新时间），供跨卡导入弹窗展示。 */
    chatMeta: {},

    /** ★ 0.74.0：全部要求弹窗是否默认勾选「生成后先由审稿编辑审一遍再落盘」。 */
    reviewAfterGenerateDefault: false,
    /** ★ 0.74.0：独立审稿连接配置（oracle 复用神谕 / connection_profile 酒馆连接配置 / custom_openai 独立 API）。 */
    criticApi: {
        mode: 'oracle',
        profileId: '',
        customApi: { url: '', key: '', model: '', stream: true, reasoningEffort: '' },
        temperature: '',
        maxTokens: 4096,
        timeoutSec: 120,
        customSystemPrompt: '',
    },

    /** 运行游标（每个聊天一份切片，随聊天切换）。 */
    run: {
        chatId: '',
        rebasedForChat: '',
        replyClockVersion: 1,
        /**
         * ★ **就位基准**：插件开始管这个聊天时的 AI 回复数。
         *
         * 为什么非要有它（0.24.0 的真事故）：所有「聊满 N 轮才动手」的判断原来都直接拿
         * `aiMessageCount()` 去比 —— 那是**整个聊天的历史**。于是切进任何一个老聊天
         * （几百楼），「聊满 2 轮」立刻成立 → 先烧一次神谕定篇章，再烧一次开第一章。
         * 用户报的正是这个：「一切到别的聊天先生了个总纲，造成不必要的浪费」。
         *
         * 现在一律算 `count - armedAt`：**从插件接管这个聊天的那一刻起**才数轮数。
         * 什么时候（重新）就位 —— `armedAt = 当时的回复数`：
         *   · 插件第一次见到这个聊天（切片新建，见 ensureChatSlice）；
         *   · 老存档 / 老切片还没播过基准（见 evaluateDirector）；
         *   · 用户把总开关从关拨到开（见 toggleMaster）。
         */
        armedAt: null,
        /**
         * 当前是哪种「幕」：'main' = 主线章，'interlude' = 间章。
         * ⚠ 真正的判据是 MVU 里的 `间章.进行中`（见 currentMode()，切换聊天天然正确）；
         * 这里这份只是给人看的 / 老存档兼容，不参与判断。
         */
        mode: 'main',
        /**
         * 插件**上一次聚焦**的拍号。
         * 每次采用一章新主线时重置为 1；拍号只由插件推进，模型不再自己改。
         */
        focusBeat: 0,
        /** 间章独立的拍号基准；每次采用新间章时重置为 1。 */
        focusInterlude: 0,
        /**
         * ★ 0.38.3：**这套宿主里，模型的 `故事导演.*` 回报会不会落进回复正文**。
         *
         * 见过的第一次就记下来（见 landingReportedByReply）。记住它是为了让「落拍只认原文」这条路
         * **只在本机成立时才启用**：有的宿主会把 `<UpdateVariable>` 块从正文里摘掉，
         * 那种机器上读原文永远读不到回报 —— 不记住就会把整局剧情卡在「模型报了、插件不认」。
         */
        opSeen: false,
        /**
         * ★ 当前这一拍是**从第几轮开始**连续注入的（AI 回复数）。
         * 换拍时重置。用来判断「同一拍是不是已经连着演了好几轮而没落地」——
         * 那种情况下注入块会和上一轮几乎一样，模型很容易复读（见 buildInjection 里的叮嘱）。
         */
        focusBeatSince: 0,
        /** ★ 上面那种「同一拍卡住」时给注入用的一句话；换拍 / 正常时为空串。 */
        focusStale: '',
        /**
         * ★ 0.27.12：「**这一拍已经落了**，只是按刹车还在等换拍」时给注入用的一句话（例：`第 3 拍`）。
         * 存在的理由：那段等待是给**余波**留的，不是给「重演这一拍」留的 ——
         * 注入必须说清，否则模型会以为还没演完（见 evaluateDirector 里那段说明）。
         */
        landedHold: '',
        /** 强化模式最近一轮的结构化锚点自检；只在当前聊天、当前章、当前拍、当前回复内有效。 */
        outlineReceipt: null,
        /** 强化模式拒绝了“已完成”声明后，下一轮要求模型重新核验的原因。 */
        outlineHold: '',
        /**
         * ★ 用户钉住的要求（「记住它，每轮都带上」）。
         *
         * 为什么要钉：用户手动生成时填的要求，**原来在插件自己触发的任何重生成里都会消失** ——
         * 审查重排（keep=played 那条）、②/③级废章重建、自动换章，全都没带 userText。
         * 于是「审查把它打回重写」= 用户白写一遍。钉住之后，这些路径自动带上同一份要求。
         *
         * 生命周期：
         *   · epicPin  —— 跟**这一部篇章**走；换一部（重新定篇章）或手动清掉才失效；
         *   · chapterPin —— 跟**这一章**走；章名一变就自动清（下一章不该继承上一章的要求）。
         */
        epicPin: '',
        epicStylePin: null,
        chapterPin: '',
        chapterStylePin: null,
        chapterPinFor: '',
        // ★ 0.33.0：支线 / 插曲也有自己的钉住要求（以前它们会错拿章节那份 —— 串味）。
        threadPin: '',
        threadStylePin: null,
        interludePin: '',
        interludeStylePin: null,
        /**
         * ★ 0.50.0：「间章」（与主线互斥的那一幕）也有自己的钉住要求。
         *
         * 以前它和「插曲」共用 interludePin —— 在间章弹窗里写的「这一段别赶路」会串到
         * 不占幕的小插曲上，反过来也一样。两者是不同的东西，钉子也该分开放。
         * 生命周期同 chapterPin：跟**这一段间章**走，间章标题一变就自动清（见 syncGapPin）。
         */
        gapPin: '',
        gapStylePin: null,
        gapPinFor: '',
        /**
         * ★ 0.50.0：刚在弹窗里钉了间章要求、还没生成出那一段 → true。
         * 生成成功后把 `gapPinFor` 改成**新那一段**的标题（见 applyInterludeChapter），
         * 这样「记住它」不会在重生成换标题的那一瞬间被当成「换了一段」自动清掉。
         */
        gapPinPending: false,
        /** 上一次换拍时的 AI 回复数。 */
        beatAt: 0,
        /** 该轮的回报已使用；与 beatAt 分开，真实删楼时可以单独放开最短间隔。 */
        lastLandedTurn: null,
        /** 本章开始时的 AI 回复数（只在真的开出一章时写）。 */
        chapterOpenedAt: 0,
        /**
         * 上一次「这一幕收尾」的时刻（主线章或间章收掉时写）。
         * ⚠ 与 chapterOpenedAt 是**两个时钟**：余波窗 / 开间章都从这一刻起算。
         * 以前两者共用一个字段，导致「篇章校准」会把余波窗口重新计时 —— 那正是「拍演完了却不换章」的元凶。
         */
        aftermathAt: 0,
        /** 上一次生成支线时的回复数。 */
        threadAt: 0,
        /** 上一次生成插曲时的回复数。 */
        interludeAt: 0,
        /** 上一次生成 / 校准篇章时的回复数。 */
        epicAt: 0,
        /** 本聊天里「定篇章 / 校准」已经试过几次：超过上限就放行开章，不让它把整个插件卡住。 */
        epicTries: 0,
        /**
         * 已经很旧的篇章名单 —— 一个数组，两种条目，**用途完全不同**：
         *   · `why: 'finished'`  —— **演义完了**。这是**归档**：长期保留，在「篇章」页可见
         *     （用户提的「只归档正常演绎完的」）；
         *   · `why: 'replaced'`  —— 被换掉/废弃的（重新生成、手动换一部）。
         *     **不进归档**，而且只在「防重复」里短命留几轮就自动删掉
         *     （用户提的「如果是重新生成的废弃篇章，不要入归档，甚至在一段时间内也应该自动删掉」）。
         *
         * 两者都会作为**要避开的东西**喂给神谕去定新的一部 ——
         * 补一次真事故：重新生成章纲出来的四章和上一版几乎一字不差。
         * @type {Array<{title: string, chapters: string[], why: string, at: string, atCount: number}>}
         */
        retiredEpics: [],
        /**
         * ★ 0.62.0（用户提的）：**篇章的历史版本**——每次被覆盖之前先留一份快照。
         *
         * 为什么要有它：重新校准/重定篇章之后常常"还不如上一版"，可那时旧版已经没了，
         * 用户想「在旧版基础上再改一次」也无从下手。现在每一版都能翻回来，还能"以某一版为基础再校准"。
         *
         * 一条 = { id, at, atCount, why, title, 篇章, 章内容, 大高潮, 伏笔, 既成事实, 更新到第几章 }
         * `why`：evolve（重新校准）/ audit（篇章检查）/ establish（换一部）/ manual（手改保存）/ restore（被恢复覆盖的那一版）
         * @type {Array<object>}
         */
        epicHistory: [],
        /**
         * 废弃篇章（`why: 'replaced'`）在名单里**留几轮**就自动删掉。
         * 默认 5：够下一次「定新的一部」时起防重复作用，又不至于长期占着名额与注入。
         */
        discardedEpicKeepRounds: 5,
        /**
         * ★ **当前这一章的身份**：真开出一章时播下（= 开章那一轮的回复数），重排剩下的拍**不动它**。
         *
         * 为什么不能拿章名当身份（0.25.0 修的真事故）：审查升级梯原来用「章名」判断「是不是同一章」——
         *   章名一变就清零（额度永远攒不满）、两章重名就**跨章累积**（不同章的各报一次也会去改篇章）。
         *   而且①级重排本来就会重新生成整章，章名随时可能被改。
         */
        chapterId: '',
        /**
         * ★ 合理性审查升级梯的记账（见 handleBeatReview 与 reviewLadder）：
         *   reviewStrikes    —— 这一章**累计**收到过几次「当前主线不合适」（攒够 3 次才允许动篇章）；
         *   reviewStrikesFor —— 上面那个计数是**哪一章**的（换章 / 用户整章重写就归零）；
         *   epicRewroteFor   —— 这一章已经动过篇章了 → 之后只重排，**同一章最多动一次篇章**；
         *   redesignAt       —— 上一次重排的轮数（节流用；回退聊天后由 repairRunCursors 兜住）。
         */
        reviewStrikes: 0,
        reviewStrikesFor: '',
        /** ★ 0.36.0：正文模型在消息里报的那一档（优先于 MVU 里的值；处理完就清掉）。 */
        reviewFromReply: null,
        /**
         * ★ 0.38.4：正文模型**最近一次自检的原文**（`<故事导演自检>…`）。
         * 留着只为一件小事：面板上能看见「它到底判断了没、判断成什么样」——
         * 这是「让它把推理输出出来」这套机制唯一的可查凭据（用户点名的做法）。
         */
        reviewThinking: '',
        /**
         * ★ 0.38.8（别人报的「没解析到 <StoryEpic> 区块」）：**上一次生成失败时神谕的原始回复**。
         * 以前只 `console.info` —— 普通用户根本不会打开控制台，于是只能来问我「这是什么」。
         * 存一份（截断 4000 字）在 `__storyDirector.state().上次原始回复` 里，谁都能贴出来。
         */
        lastRawReply: null,
        epicRewroteFor: '',
        redesignAt: 0,
        /** 上一段间章的标题（防重复用；间章本身不留在注入里）。 */
        lastInterlude: '',
        /**
         * 已经为「哪一幕」记过账的标记：值 = 已收尾的主线章标题，或 `间章:<标题>`。
         * 用它而不是布尔 latch：一旦新章开出来值就对不上了，自动放行；
         * 而且**在冷却检查通过之前绝不写它**（否则卡在冷却里就永远不再尝试）。
         */
        closedChapter: '',
        /** 上一次**任何**自动生成发生在第几条 AI 回复（跨线节流用；0 = 还没生成过）。 */
        lastGenerateAt: 0,
        /**
         * 上一次心跳时的 AI 回复数 —— 用来检测**回退**（删楼 / 回退一层）。
         * 只有「回复数变少」才可能把这一拍的进度退回去（见 syncBeatBackOnRollback）。
         */
        lastCount: 0,
        /**
         * ★ 一次性的注入备注（0.27.0，用户提的「缓插 / 先铺垫再插」）：
         *   · `setupNote` —— 正文模型报了 `缺铺垫`，它说缺哪一步；这一拍**按住**，直到补完（换拍/换章时清掉）；
         *   · `beatNote`  —— 正文模型报了 `调整`（自己按趋势改了执行方式）；回它一句边界，下一轮就清掉。
         * 两者都**不花神谕**：模型自己能消化的事，不该为它烧一次调用。
         */
        setupNote: '',
        beatNote: '',
        /** 已经为哪一章做过「篇章检查」（键 = closedChapter，换章即失效）。 */
        auditedFor: '',
        /** 上一次篇章检查的结论（面板上留个可见的记录）。 */
        lastAudit: null,
    },
    chapters: {},
    /** 已经报过一次的信息性提示（见 toastOnce）—— 免得每次刷新都弹同一句。 */
    toldOnce: {},
    /**
     * ★ **这一局的剧情状态**（每聊天一份）：`故事导演` 整棵树 —— 篇章 / 章表 / 大高潮 /
     * 主线（标题·篇章·范围·章目标·拍）/ 支线 / 插曲 / 章节史。
     *
     * 0.26.0 起**计划住在插件里**（用户定的分工）：MVU 只留「第几拍 + 各标记 + 审查结论」
     * 那几个 token，因为那些要**模型自己写**。这样换卡 / `[InitVar]` 重跑 / 某些卡每楼重置
     * 变量，最多丢一次进度信号，**不可能再弄丢一部篇章** —— 也就不存在
     * 「MVU 空了要不要恢复进去」这个问题了。
     *
     * 老存档（计划整棵住在 MVU 里）会在第一次读的时候被**搬进来**（见 importStoryFromMvu）。
     */
    story: {},
};

function defaults() {
    return JSON.parse(JSON.stringify(DEFAULT));
}

// 阶段二：持久化 / 聊天切片

function store() {
    if (!isPlainObject(extension_settings[ID])) {
        // ★ 0.63.3：自用版**不再与上游原版共用一份设置**（以前 ID 都是 'story-director'，
        //   两份扩展同时启用时，谁后写谁赢，新字段还会被对方的 schema 补默认值冲掉）。
        //   第一次升级到这里：老键里真有东西就整份搬过来，只搬一次。
        const legacy = extension_settings.LEGACY_ID;
        if (isPlainObject(legacy) && Object.keys(legacy).length) {
            extension_settings[ID] = JSON.parse(JSON.stringify(legacy));
            console.info('[故事导演] 设置已从上游同名键（story-director）搬到自用版自己的键（story-director-self）——只搬这一次。');
        } else {
            extension_settings[ID] = defaults();
        }
    }
    const box = extension_settings[ID];
    for (const [key, value] of Object.entries(DEFAULT)) {
        if (!(key in box)) box[key] = JSON.parse(JSON.stringify(value));
    }
    if (!isPlainObject(box.run)) box.run = JSON.parse(JSON.stringify(DEFAULT.run));
    if (!isPlainObject(box.chapters)) box.chapters = {};
    if (!isPlainObject(box.chatMeta)) box.chatMeta = {};
    if (typeof normalizeCriticApiConfig === 'function') {
        box.criticApi = normalizeCriticApiConfig(box.criticApi);
    }
    // ★ 0.60.4：上限默认改成「不限」。老存档里那几个数值（12000 = 0.60.2 的默认、40000 = 0.60.3 的默认）
    //   一次性清成 0；**自己改过别的数**（≠这两个）原样不动 —— 那是他有意设的。
    if (Math.round(toNumber(box.transcriptLimitBoost, 0)) < 3) {
        const legacyDefaults = [12000, 40000];
        for (const key of ['transcriptLimit', 'worldInfoLimit', 'ownBookLimit']) {
            const now = Math.round(toNumber(box[key], 0));
            if (legacyDefaults.includes(now)) box[key] = 0;
        }
        box.transcriptLimitBoost = 3;
    }
    box.schema = SCHEMA_VERSION;
    return box;
}

const GLOBAL_SLICE_KEY = '__global__';

/** 当前生效的存储槽位键：开启全局共享时统一用 GLOBAL_SLICE_KEY，否则按聊天独立隔离。 */
function activeSliceKey(s = store()) {
    return s?.globalStory ? GLOBAL_SLICE_KEY : chatKey();
}

/** 剧情状态是否非空（供全局切换与跨卡导入列表判断）。 */
function sliceHasContent(slice) {
    if (!isPlainObject(slice)) return false;
    if (nsHasState(slice.story)) return true;
    const chs = isPlainObject(slice.chapters) ? Object.keys(slice.chapters).filter((k) => /^\d+$/.test(k)) : [];
    return chs.length > 0;
}

/** 记录切片来源标签与更新时间（供跨卡导入界面显示）。 */
function recordSliceMeta(s, sliceKey) {
    if (!s || !sliceKey) return;
    if (!isPlainObject(s.chatMeta)) s.chatMeta = {};
    const label = sliceKey === GLOBAL_SLICE_KEY
        ? '全局共享槽位'
        : (chatLabel() || s.chatMeta[sliceKey]?.label || '');
    s.chatMeta[sliceKey] = {
        label,
        chatId: chatKey() || s.chatMeta[sliceKey]?.chatId || '',
        updatedAt: new Date().toISOString(),
    };
}

/**
 * 跨卡 / 跨聊天迁移或全局共享切换聊天时：
 * 保留所有剧情内容类字段（进度、钉住要求、篇章历史、归档等），
 * 把绑定在旧聊天楼层号上的计时游标平滑对齐到当前新聊天，
 * 防止切到新卡后被误判成「删楼回退」或把整份 `run` 清空。
 */
const PORTABLE_RUN_KEYS = [
    'mode', 'focusBeat', 'focusInterlude',
    'epicPin', 'epicStylePin', 'chapterPin', 'chapterStylePin', 'chapterPinFor',
    'threadPin', 'threadStylePin', 'interludePin', 'interludeStylePin',
    'gapPin', 'gapStylePin', 'gapPinFor', 'gapPinPending',
    'retiredEpics', 'epicHistory', 'discardedEpicKeepRounds',
    'chapterId', 'reviewStrikes', 'reviewStrikesFor', 'epicRewroteFor',
    'lastInterlude', 'closedChapter', 'auditedFor', 'lastAudit',
    'setupNote', 'beatNote',
];

/** 把顶层实时剧情状态同步挂回当前切片槽位，防止页面刷新反序列化或局部重赋值后顶层与 s.chats[key] 断链。 */
function syncActiveSlice(s = store()) {
    if (!isPlainObject(s)) return false;
    const key = s.chatSliceKey || activeSliceKey(s);
    if (!key) return false;
    if (!isPlainObject(s.chats)) s.chats = {};
    s.chats[key] = { run: s.run, chapters: s.chapters, story: s.story };
    return true;
}

/** 双向合并 s.chapters 与 story.章节史，避免跨卡迁移 / 导出导入时丢失任一侧的章节史。 */
function reconcileChapterHistory(story, chapters) {
    const merged = {};
    const collect = (box) => {
        if (!isPlainObject(box)) return;
        for (const [k, v] of Object.entries(box)) {
            if (/^\d+$/.test(k) && isPlainObject(v)) merged[k] = JSON.parse(JSON.stringify(v));
        }
    };
    collect(chapters);
    collect(story?.章节史);
    const keys = Object.keys(merged).map(Number).filter(Number.isFinite).sort((a, b) => a - b);
    while (keys.length > 8) delete merged[String(keys.shift())];
    const nextChapters = JSON.parse(JSON.stringify(merged));
    if (isPlainObject(story)) {
        const prevMeta = isPlainObject(story.章节史?.$meta) ? story.章节史.$meta : { extensible: true };
        story.章节史 = { $meta: { ...prevMeta, extensible: true }, ...JSON.parse(JSON.stringify(merged)) };
    }
    return nextChapters;
}

/** 跨卡 / 跨聊天切换时，把未完结支线的数字楼层游标对齐到新聊天当前回复数，防止被误判超期自动收尾。 */
function rebaseStoryForCurrentChat(story, count = aiMessageCount()) {
    if (!isPlainObject(story) || !isPlainObject(story.支线)) return false;
    let changed = false;
    const target = String(Math.max(0, Math.round(Number(count) || 0)));
    for (const [id, entry] of Object.entries(story.支线)) {
        if (id.startsWith('$') || !isPlainObject(entry)) continue;
        const status = String(display(entry[THREAD_FIELDS.status] ?? '')).trim();
        if (status === STATUS_DONE || status === STATUS_STALLED || status === STATUS_SKIPPED) continue;
        const started = entry[THREAD_FIELDS.started];
        const raw = String(unwrap(started) ?? '').trim();
        if (!/^\d+$/.test(raw) || raw === target) continue;
        if (isPlainObject(started)) started.value = target;
        else entry[THREAD_FIELDS.started] = target;
        changed = true;
    }
    return changed;
}

function rebaseRunForCurrentChat(rt, { key = chatKey(), count = aiMessageCount(), main = null, interlude = null } = {}) {
    if (!isPlainObject(rt)) return rt;
    rt.chatId = key || '';
    rt.rebasedForChat = key || '';
    rt.replyClockVersion = 1;
    rt.armedAt = count;
    rt.lastCount = count;
    rt.beatAt = 0;
    rt.lastLandedTurn = count;
    rt.focusBeatSince = count;
    rt.focusStale = '';
    rt.landedHold = '';
    rt.outlineReceipt = null;
    rt.outlineHold = '';
    rt.reviewFromReply = null;
    rt.chapterOpenedAt = count;
    rt.aftermathAt = 0;
    rt.threadAt = count;
    rt.interludeAt = count;
    rt.epicAt = count;
    rt.redesignAt = 0;
    rt.lastGenerateAt = 0;
    rt.opSeen = false;
    if (main) rt.focusBeat = currentBeat(main);
    if (interlude) rt.focusInterlude = interludeBeat(interlude);
    return rt;
}

function settings() {
    const box = store();
    ensureChatSlice(box);
    if (box.run.replyClockVersion !== 1 && box.chatSliceKey && box.chatSliceKey === activeSliceKey(box)) {
        migrateReplyClock(box, window.SillyTavern?.getContext?.()?.chat);
    }
    return box;
}

const save = () => {
    try {
        const box = typeof extension_settings === 'object' && extension_settings ? extension_settings[ID] : null;
        if (isPlainObject(box) && box.chatSliceKey) {
            if (!isPlainObject(box.chats)) box.chats = {};
            box.chats[box.chatSliceKey] = { run: box.run, chapters: box.chapters, story: box.story };
        }
    } catch { /* ignore */ }
    saveSettingsDebounced();
};

function chatKey({ legacy = false } = {}) {
    try {
        const ctx = window.SillyTavern?.getContext?.();
        if (!ctx) return '';
        const id = (typeof ctx.getCurrentChatId === 'function' && ctx.getCurrentChatId()) || ctx.chatId || '';
        if (!id) return '';
        const avatar = ctx.characters?.[ctx.characterId ?? ctx.chid]?.avatar;
        const owner = ctx.groupId || (legacy ? '' : `character:${encodeURIComponent(avatar || (ctx.characterId ?? ctx.chid ?? ''))}`);
        return `${owner}::${id}`;
    } catch { return ''; }
}

/** 这一场的名字（群聊名 / 角色名）—— 导出记录时写在文件头，日后好对上是哪一场。 */
function chatLabel() {
    try {
        const ctx = window.SillyTavern?.getContext?.();
        if (!ctx) return '';
        const group = Array.isArray(ctx.groups) ? ctx.groups.find((item) => String(item?.id) === String(ctx.groupId)) : null;
        if (group?.name) return String(group.name).trim();
        const name = ctx.characters?.[ctx.characterId ?? ctx.chid]?.name || ctx.name2 || '';
        return String(name).trim();
    } catch { return ''; }
}

// 酒馆的 system_message_types。其他扩展也能给正常角色回复写自定义 extra.type。
const DIRECTOR_SYSTEM_TYPES = new Set([
    'help', 'welcome', 'empty', 'generic', 'narrator', 'comment', 'slash_commands', 'formatting',
    'hotkeys', 'macros', 'welcome_prompt', 'assistant_note', 'assistant_message',
]);

// 酒馆 /hide 只翻转 is_system。系统消息、旁白、注释和工具调用有独立的身份标志。
function isDirectorReply(message) {
    if (!message || message.is_user || DIRECTOR_SYSTEM_TYPES.has(message.extra?.type) || message.extra?.tool_invocations
        || message.extra?.uses_system_ui || message.name === 'SillyTavern System') return false;
    // 开场白和旧聊天可以没有生成时间或 swipes。无作者、无角色也无生成记录的隐藏行不作回复。
    return !message.is_system || message.is_user === false || !!message.original_avatar
        || Array.isArray(message.swipes) || message.gen_started != null;
}

function aiMessageCount() {
    try {
        const ctx = window.SillyTavern?.getContext?.();
        return (ctx?.chat || []).filter(isDirectorReply).length;
    } catch { return 0; }
}

const COUNT_CURSORS = ['beatAt', 'chapterOpenedAt', 'aftermathAt', 'threadAt', 'interludeAt', 'epicAt', 'redesignAt'];

function migrateReplyClock(s, messages) {
    const rt = s.run;
    // 切聊天/刷新时宿主可能先给出聊天 ID，随后才填充历史。不能用临时空列表覆盖旧基准。
    if (!Array.isArray(messages) || !messages.length) {
        if (rt.armedAt > 0 || rt.lastCount > 0 || COUNT_CURSORS.some(key => rt[key] > 0)) rt.replyClockVersion = 0;
        return;
    }
    const oldCount = messages.filter(m => m && !m.is_user && !m.is_system).length;
    const count = messages.filter(isDirectorReply).length;
    // 即使把当前所有非用户楼都算上仍少于旧游标，升级前确有删楼，保留这次回退信号。
    const removed = Number(rt.lastCount) - messages.filter(m => m && !m.is_user).length;
    // 保留已经过的轮数。旧游标可能被滚动隐藏甩在未来，此时从现在继续等。
    const rebase = value => Math.max(0, count - Math.max(0, oldCount - Number(value)));
    for (const key of [...COUNT_CURSORS, 'lastGenerateAt', 'lastCount', 'focusBeatSince']) {
        if (rt[key] > 0) rt[key] = rebase(rt[key]);   // 这些字段的 0 意为尚无基准
    }
    for (const key of ['armedAt', 'coopPausedAt']) {
        if (rt[key] != null && rt[key] !== '' && Number.isFinite(Number(rt[key]))) rt[key] = rebase(rt[key]);
    }
    if (removed > 0) rt.lastCount = count + removed;
    // 旧版可能在全部 AI 楼隐藏后把 beatAt 夹成 0。加载旧历史不能再消费里面最后一条回报。
    if (oldCount === 0 && count > 0) rt.lastLandedTurn = count;
    else if (rt.beatAt > 0) rt.lastLandedTurn = rt.beatAt;
    if (Array.isArray(rt.retiredEpics)) {
        for (const entry of rt.retiredEpics) {
            if (Number.isFinite(entry?.atCount)) entry.atCount = rebase(entry.atCount);
        }
    }
    for (const thread of Object.values(s.story?.支线 || {})) {
        const started = thread?.[THREAD_FIELDS.started];
        const raw = unwrap(started);
        if (!/^\d+$/.test(String(raw))) continue;    // ISO 时间保留原样
        const next = String(rebase(raw));
        if (isPlainObject(started)) started.value = next;
        else thread[THREAD_FIELDS.started] = next;
    }
    rt.replyClockVersion = 1;
    save();
}

/** 这份切片还没播过就位基准？（老存档 / 老版本留下的切片） */
function needsArming(rt = settings().run) {
    const at = rt?.armedAt;
    return at === null || at === undefined || at === '' || !Number.isFinite(Number(at));
}

/**
 * ★ 「这个聊天从插件接管算起，聊了几轮」（见 `run.armedAt`）。
 *
 * 所有**自动开篇类**的判断都必须用它，不许直接拿 `aiMessageCount()` ——
 * 后者是整个聊天的历史，切进一个几百楼的老聊天时「聊满 2 轮」会立刻成立，
 * 于是白烧一次定篇章 + 一次开章。
 *
 * 还没播过基准（老存档）→ 回 0：等于「刚刚就位」，先别动手；
 * evaluateDirector 会顺手把基准补上，所以最多只多等一两轮。
 */
function roundsSinceArmed(rt = settings().run) {
    if (needsArming(rt)) return 0;
    return Math.max(0, aiMessageCount() - Math.round(Number(rt.armedAt)));
}

/** 播下 / 重播「就位基准」—— 等于宣布「从现在起重新数轮数」（见 `run.armedAt`）。 */
function armNow(rt = settings().run) {
    if (!isPlainObject(rt)) return;
    rt.armedAt = aiMessageCount();
}

/**
 * 每份「随聊天走」的插件状态：运行游标 + 章节史 + **命名空间镜像**（跨刷新不丢、绝不串台）。
 * 模型侧的剧情状态住在 MVU 里，这里只放插件自己的记账与备份。
 */
const CHAT_SLICE_KEYS = ['run', 'chapters', 'story'];

function sliceFromSettings(s) {
    const out = {};
    for (const key of CHAT_SLICE_KEYS) out[key] = s[key];
    return JSON.parse(JSON.stringify(out));
}

function applySliceToSettings(s, slice) {
    const fresh = JSON.parse(JSON.stringify(DEFAULT));
    for (const key of CHAT_SLICE_KEYS) {
        s[key] = isPlainObject(slice?.[key]) ? slice[key] : fresh[key];
    }
    if (!isPlainObject(s.run)) s.run = JSON.parse(JSON.stringify(DEFAULT.run));
    if (!isPlainObject(s.chapters)) s.chapters = {};
    if (!isPlainObject(s.story)) s.story = {};
}

function ensureChatSlice(s) {
    const currentChat = chatKey();
    const key = s.globalStory ? GLOBAL_SLICE_KEY : currentChat;
    if (!key) return false;
    if (!isPlainObject(s.chats)) s.chats = {};
    if (s.chatSliceKey === key) {
        // 刷新页面反序列化后，顶层对象与 s.chats[key] 会断开引用：若顶层为空而槽位有内容则补回，否则重新把实时顶层对象接回槽位。
        const slot = s.chats[key];
        const liveHas = sliceHasContent({ story: s.story, chapters: s.chapters });
        if (!liveHas && sliceHasContent(slot)) {
            applySliceToSettings(s, slot);
        }
        s.chats[key] = { run: s.run, chapters: s.chapters, story: s.story };
        // 全局共享模式下切到另一张卡 / 另一个聊天时：保留全部剧情与进度，只对齐当前聊天的楼层游标
        if (s.globalStory && currentChat && s.run?.chatId !== currentChat) {
            const count = aiMessageCount();
            s.chapters = reconcileChapterHistory(s.story, s.chapters);
            rebaseStoryForCurrentChat(s.story, count);
            const root = { [NS]: isPlainObject(s.story) ? s.story : {} };
            rebaseRunForCurrentChat(s.run, {
                key: currentChat,
                count,
                main: mainOf(root),
                interlude: interludeChapterOf(root),
            });
            s.chats[key] = { run: s.run, chapters: s.chapters, story: s.story };
            save();
            return true;
        }
        return false;
    }
    if (s.chatSliceKey) {
        s.chats[s.chatSliceKey] = sliceFromSettings(s);
        if (sliceHasContent(s.chats[s.chatSliceKey])) recordSliceMeta(s, s.chatSliceKey);
    }
    // 旧键没有角色身份：仅在按聊天隔离模式下迁移并移除旧键，避免另一张同名聊天的卡再次领走它。
    if (!s.globalStory) {
        const legacyKey = chatKey({ legacy: true });
        if (key !== legacyKey && !isPlainObject(s.chats[key]) && isPlainObject(s.chats[legacyKey])) {
            s.chats[key] = s.chats[legacyKey];
            delete s.chats[legacyKey];
            if (s.chats[key].run?.chatId === legacyKey) s.chats[key].run.chatId = key;
        }
    }
    if (!isPlainObject(s.chats[key])) {
        s.chats[key] = JSON.parse(JSON.stringify({ run: DEFAULT.run, chapters: {}, story: {} }));
        // ★ 第一次见到这个聊天 → 立刻播下「就位基准」（见 run.armedAt）：
        //   所有「聊满 N 轮才动手」都从这一刻算起，而不是拿整个聊天的历史条数。
        armNow(s.chats[key].run);
        if (currentChat) s.chats[key].run.chatId = currentChat;
    }
    applySliceToSettings(s, s.chats[key]);
    if (s.globalStory && currentChat && s.run.chatId !== currentChat) {
        const count = aiMessageCount();
        s.chapters = reconcileChapterHistory(s.story, s.chapters);
        rebaseStoryForCurrentChat(s.story, count);
        const root = { [NS]: isPlainObject(s.story) ? s.story : {} };
        rebaseRunForCurrentChat(s.run, {
            key: currentChat,
            count,
            main: mainOf(root),
            interlude: interludeChapterOf(root),
        });
        s.chats[key] = { run: s.run, chapters: s.chapters, story: s.story };
    }
    s.chatSliceKey = key;
    // 这里保存的是每局唯一的计划，不能按缓存数量淘汰。
    save();
    return true;
}

function persistChatSlice() {
    const s = settings();
    if (!s.chatSliceKey) return false;
    s.chats[s.chatSliceKey] = sliceFromSettings(s);
    if (sliceHasContent(s.chats[s.chatSliceKey])) recordSliceMeta(s, s.chatSliceKey);
    save();
    return true;
}

// 阶段三：MVU 数据访问

let mvuApi = null;
const mvu = () => mvuApiFor() || mvuApi;

/** 优先用酒馆助手提供的 waitGlobalInitialized 等 Mvu 就绪，避免插件加载早于 MVU。 */
async function resolveMvu() {
    if (mvu()) { mvuApi = mvu(); return mvuApi; }
    const helper = window.TavernHelper;
    const wait = helper?.waitGlobalInitialized || helper?._bind?._waitGlobalInitialized;
    if (typeof wait === 'function') {
        try {
            mvuApi = await Promise.race([
                Promise.resolve(wait.call(helper, 'Mvu')),
                new Promise((_, reject) => setTimeout(() => reject(new Error('timeout')), 8000)),
            ]);
        } catch { /* MVU 未在超时内就绪，下面再兜一次 */ }
    }
    mvuApi = mvuApi || window.Mvu || null;
    return mvuApi;
}

/**
 * ★ MVU 里那棵小树（**只放模型自己要写的那几个 token**）。
 *
 * 用户定的分工（原话）：「mvu 里面有执行到第几拍的数字不就行了，我一开始的设计
 * 不就是只负责让正文变量模型返回当前拍是否执行的 token」—— 对。剧情计划（篇章 / 章表 /
 * 拍 / 支线 / 插曲 / 章节史）**住在插件里**（见 `storyNs`），MVU 只是模型回报进度的通道。
 *
 * 这个读法仍然会「当前楼层读不到就退回聊天级」：有的卡每开一楼就从聊天级基准重起变量。
 */
function mvuData() {
    const api = mvu();
    if (!api?.getMvuData) return null;
    let here = null;
    try { here = api.getMvuData({ type: 'message', message_id: 'latest' }) || null; } catch { /* ignore */ }
    if (isPlainObject(here?.stat_data?.[NS])) return here;
    let whole = null;
    try { whole = api.getMvuData({ type: 'chat' }) || null; } catch { /* ignore */ }
    if (isPlainObject(whole?.stat_data?.[NS])) {
        console.debug('[故事导演] 当前楼层的变量还是空的 —— 退回聊天级那份（见 mvuData 的说明）。');
        return whole;
    }
    return here || whole;
}

// ───────────────── 剧情状态：住在插件里 ─────────────────
//
// 0.26.0 的分工（用户定的）：
//   · **计划**（史诗 / 主线的标题·篇章·范围·章目标·拍 / 支线 / 插曲 / 章节史）→ 插件设置，
//     每聊天一份（`story`，见 CHAT_SLICE_KEYS），跨刷新不丢；
//   · **MVU**：只留「第几拍 + 各标记 + 审查结论」这几个 token，因为那些要**模型自己写**。
// 于是换卡 / InitVar 重跑 / 某些卡每楼重置变量，最多丢一次「拍落到没落」的信号，
// **不可能再弄丢一部篇章** —— 也就不存在「MVU 空了要不要恢复进去」这个问题。

/** 这一局的剧情状态（插件的，不是 MVU 的）。 */
function storyNs() {
    const s = settings();
    if (!isPlainObject(s.story)) s.story = {};
    return s.story;
}

function saveStory() {
    const s = settings();
    migrateEpicKeys(s.story);
    syncActiveSlice(s);
    if (s.chatSliceKey && sliceHasContent({ story: s.story, chapters: s.chapters })) recordSliceMeta(s, s.chatSliceKey);
    save();
}

/**
 * MVU 里只该剩 token —— 把计划字段清掉。
 * 老存档把计划搬进插件之后跑一次：否则变量面板与模型快照里还挂着一份**再也不更新**的旧计划。
 */
async function pruneMvuToTokens() {
    const api = mvu();
    if (!api?.replaceMvuData) return false;
    const d = mvuData();
    if (!isPlainObject(d?.stat_data)) return false;
    const ns = d.stat_data[NS];
    if (!isPlainObject(ns)) return false;
    const kept = {};
    if (isPlainObject(ns.Coop)) kept.Coop = ns.Coop;
    for (const path of TOKEN_PUSH) {
        const value = getPath(ns, path);
        if (value !== undefined) setPath(kept, path, value);
    }
    if (stableJson(kept) === stableJson(ns)) return false;
    d.stat_data[NS] = kept;
    console.info('[故事导演] MVU 里那份计划已清掉（0.26.0 起它住在插件里，MVU 只留回报 token）。');
    return writeMvu(d);
}

/**
 * 老存档 / 首次升级：剧情状态原来整棵住在 MVU 里 → **搬进插件**（只搬一次）。
 * 之后 MVU 里那些计划字段不再维护（顺手清掉），插件只往 MVU 写 token。
 */
function importStoryFromMvu() {
    if (nsHasState(storyNs())) return false;
    const ns = mvuData()?.stat_data?.[NS];
    if (!nsHasState(ns)) return false;
    try {
        const s = settings();
        s.story = JSON.parse(JSON.stringify(ns));
        migrateEpicKeys(s.story);
        save();
        console.info('[故事导演] 已把这局的剧情状态从 MVU 搬进插件（0.26.0 起计划由插件保管，MVU 只留回报 token）。');
        void pruneMvuToTokens();
        return true;
    } catch (error) {
        console.debug('[故事导演] 从 MVU 搬迁剧情状态失败', error);
        return false;
    }
}

/**
 * 支线 / 插曲：**计划归插件，但「落了没」是模型回报的**。
 *
 * 所以这两个动态集合不走 TOKEN_PULL 的点号路径，单独抄一下「已落 / 状态」——
 * 标题、目标、落点那些**不抄**（那是插件与神谕定的，模型改了也不算）。
 */
function pullEntryFlags(live = null) {
    const src = (live && isPlainObject(live.stat_data) ? live.stat_data : mvuData()?.stat_data)?.[NS];
    if (!isPlainObject(src)) return false;
    const story = storyNs();
    let changed = false;
    for (const kind of ['支线', '插曲']) {
        const from = isPlainObject(src[kind]) ? src[kind] : null;
        if (!from) continue;
        const to = isPlainObject(story[kind]) ? story[kind] : (story[kind] = {});
        for (const [id, box] of Object.entries(from)) {
            if (id.startsWith('$') || !isPlainObject(box)) continue;
            if (!isPlainObject(to[id])) continue;          // 插件里没有这条 → 不管（计划归插件）
            for (const key of ['已落', '状态']) {
                if (box[key] === undefined) continue;
                if (stableJson(to[id][key]) === stableJson(box[key])) continue;
                to[id][key] = box[key];
                changed = true;
            }
        }
    }
    return changed;
}

/** 把 MVU 里模型写的 token 抄进剧情状态（模型刚回报的进度信号）。 */
function pullTokens(live = null) {
    const root = live && isPlainObject(live.stat_data) ? live.stat_data : mvuData()?.stat_data;
    const ns = root?.[NS];
    if (!isPlainObject(ns)) return false;
    const story = storyNs();
    let changed = false;
    for (const path of TOKEN_PULL) {
        const value = getPath(ns, path);
        if (value === undefined) continue;
        if (stableJson(getPath(story, path)) === stableJson(value)) continue;
        setPath(story, path, value);
        changed = true;
    }
    if (pullEntryFlags(live)) changed = true;
    if (changed) save();
    return changed;
}

/**
 * ★ 0.27.10：把**间章的「当前画面」号**从变量里收回来（用户报的「明明演到后面了、面板还停在第 1 个」）。
 *
 * 为什么不像主线那样「只推不拉」：主线有换拍刹车，必须由插件独占；
 * 间章是「演够了就收」，没有刹车语义，模型顺手写个号码是常态，收了才跟得上。
 *
 * 但**一次最多让它推一格**，而且不超过收尾哨兵（素材数 + 1）——
 * 模型顺手写个 5 不能把中间几个画面悄悄跳过去（用户要的就是「一个一个来」）。
 *
 * ⚠ **必须在任何写 MVU 之前调用**（见 evaluateDirector 里的位置）：
 *   否则 pushTokens 会先把插件里的旧号码写回去，把模型刚写的值覆盖掉。
 */
function adoptInterludeBeatFromMvu() {
    const ns = mvuData()?.stat_data?.[NS];
    if (!isPlainObject(ns)) return false;
    const story = storyNs();
    const box = interludeChapterOf({ [NS]: story });
    // 不在间章时段就别动它：主线时段模型写 `间章.*` 一律忽略（见 syncInterludeWrites）。
    if (!truthy(box[IL.active])) return false;
    const mine = interludeBeat(box);
    const total = interludeBeatsOf(box).length;
    const asked = Math.round(toNumber(getPath(ns, `${INTERLUDE}.${IL.beat}`), NaN));
    if (!Number.isFinite(asked)) return false;
    const cap = total > 0 ? total + 1 : mine + 1;
    const want = Math.max(mine, Math.min(asked, mine + 1, cap));
    if (want === mine) return false;
    setPath(story, `${INTERLUDE}.${IL.beat}`, want);
    console.debug(`[故事导演] 间章画面号从变量收回来：${mine} → ${want}（模型想写 ${asked}，一次只进一格）。`);
    return true;
}

/**
 * 把剧情状态里的 token 写进 MVU（模型下一轮看得到第几拍，也看得到被复位过的标记）。
 *
 * ⚠ **一样就不写**。这不是省事：我们写 MVU 会让 MVU 发一次「变量更新完」，
 * 那个事件又回头调 `ensureNamespace` —— 无条件写就变成「写 → 事件 → 又写」的回声。
 * 比较一下再写，回声在第一圈就断掉了。
 */
async function pushTokens() {
    const api = mvu();
    if (!api?.replaceMvuData) return false;
    const d = mvuData();
    if (!isPlainObject(d?.stat_data)) return false;
    if (!isPlainObject(d.stat_data[NS])) d.stat_data[NS] = {};
    const ns = d.stat_data[NS];
    const story = storyNs();
    let changed = false;
    for (const path of TOKEN_PUSH) {
        const want = getPath(story, path);
        if (want === undefined) continue;
        if (stableJson(getPath(ns, path)) === stableJson(want)) continue;
        setPath(ns, path, isPlainObject(want) || Array.isArray(want) ? JSON.parse(JSON.stringify(want)) : want);
        changed = true;
    }
    for (const kind of ['支线', '插曲']) {
        for (const [id, entry] of Object.entries(story[kind] || {})) {
            if (id.startsWith('$') || !isPlainObject(entry)) continue;
            for (const key of ['已落', '状态']) {
                const want = entry[key], path = `${kind}.${id}.${key}`;
                if (want === undefined || stableJson(getPath(ns, path)) === stableJson(want)) continue;
                setPath(ns, path, want);
                changed = true;
            }
        }
    }
    if (!changed) return false;
    return writeMvu(d);
}

/**
 * ★ 写 MVU：**两个存放位置都写**（当前楼层 + 聊天级）。
 *
 * 只写当前楼层时，这个 token 能不能活到下一楼全看 MVU 会不会把这一楼合并回聊天级 ——
 * 有的卡不会（见 `mvuData` 的说明）。两处同写之后，下一楼从哪一份起都读得到。
 * `d` 就是 `mvuData()` 给的那份（含 `stat_data`）。
 */
async function writeMvu(d) {
    namespaceOperations++;
    try { return await writeMvuImpl(d); } finally { namespaceOperations--; }
}

async function writeMvuImpl(d) {
    const api = mvu();
    if (!api?.replaceMvuData || !isPlainObject(d?.stat_data)) return false;
    coop?.syncMvu?.updateLive(d);
    let ok = false;
    try {
        await api.replaceMvuData(d, { type: 'message', message_id: 'latest' });
        ok = true;
    } catch (error) { console.debug('[故事导演] 写入当前楼层失败', error); }
    try {
        const whole = api.getMvuData ? api.getMvuData({ type: 'chat' }) : null;
        if (isPlainObject(whole)) {
            if (!isPlainObject(whole.stat_data)) whole.stat_data = {};
            whole.stat_data[NS] = d.stat_data[NS];
            coop?.syncMvu?.updateLive(whole);
            await api.replaceMvuData(whole, { type: 'chat' });
            ok = true;
        }
    } catch (error) { console.debug('[故事导演] 写入聊天级失败', error); }
    return ok;
}

/**
 * 取这一局的**根**（形状与 MVU 的 `stat_data` 一样：`root[NS]` 才是我们的命名空间）。
 *
 * `live` 传 MVU 事件回调里那份**刚被模型改过**的 token —— 顺手抄进剧情状态。
 * ⚠ 计划不再从 MVU 读 —— MVU 只提供 token（见文件上方那一大段分工说明）。
 */
function rootOf(live = null) {
    if (!settings().onlyCoop) {
        importStoryFromMvu();
        if (live && isPlainObject(live.stat_data)) pullTokens(live);
    }
    return { [NS]: storyNs() };
}

function namespaceOf(root = null) {
    const data = root || rootOf();
    const ns = data && isPlainObject(data[NS]) ? data[NS] : null;
    return ns;
}

/** 主线对象（永远返回一份带默认值的副本）。 */
function mainState(live = null) {
    return mainOf(rootOf(live));
}

function threadsState(live = null) {
    return listOf(rootOf(live), '支线');
}

function interludesState(live = null) {
    return listOf(rootOf(live), '插曲');
}

function liveThreads(live = null) {
    return threadsState(live).filter(isLiveThread);
}

// ---- 间章（与主线互斥的另一幕）----

/** 当前是哪种幕：'main' 主线章 / 'interlude' 间章。以 MVU 里的状态为准，run 只是镜像。 */
function currentMode(live = null) {
    if (coop?.occupies()) return 'coop';
    return interludeActive(rootOf(live)) ? 'interlude' : 'main';
}

function runOf() {
    return settings().run;
}

/** 切换幕。切走时把上一幕的脏状态清掉，免得下一段间章 / 下一章继承旧值。 */
async function switchMode(next, { live = null, quiet = false } = {}) {
    const s = settings();
    const want = next === 'interlude' ? 'interlude' : 'main';
    s.run.mode = want;
    save();

    if (want === 'main') {
        // 回主线：把上一段间章收掉、清干净；主线那边允许开新章
        const cleared = emptyInterlude();
        cleared[IL.active] = false;
        await patchInterlude(cleared, { live });
        await patchMain({ [MAIN_CLOSED]: false }, { live });
    } else {
        // 进间章：主线这一章已经在章节史里了，这里只把「已收尾」立起来（注入据此知道主线收着）
        await patchMain({ [MAIN_CLOSED]: true, [KEY_READY]: false }, { live });
    }
    syncMainInjection();
    if (!panel?.hidden) render();
    if (!quiet) toast(want === 'interlude' ? '主线的间隙交给「间章」：这一段演日常。' : '回到主线。', 'success');
    return true;
}

/**
 * ★ 写剧情状态：计划住在插件里 —— 改 `story` → 存盘 → 把 token 推给 MVU。
 * 所有 `patchX` 都走它，「计划写哪、token 怎么写」只有这一处定义。
 */
async function writeStory(apply) {
    const root = { [NS]: storyNs() };
    apply(root);
    saveStory();
    await pushTokens();
    return true;
}

/** 写 `故事导演.间章.*`。⚠ `_opts` 只是兼容几十个老调用点：计划不再写 MVU（见 writeStory）。 */
async function patchInterlude(fields, _opts = {}) {
    return writeStory((root) => {
        if (!isPlainObject(root[NS])) root[NS] = {};
        if (!isPlainObject(root[NS][INTERLUDE])) root[NS][INTERLUDE] = emptyInterlude();
        Object.assign(root[NS][INTERLUDE], fields);
        if (Array.isArray(fields[IL.beats])) root[NS][INTERLUDE][IL.beats] = fields[IL.beats].slice();
    });
}

/** 同步「间章时段之外不许写间章变量」这个开关（模型只能在自己那段幕里动它）。 */
function syncInterludeWrites() {
    setCoopScene(settings().onlyCoop || currentMode() === 'coop');
    setInterludeWritesAllowed(currentMode() === 'interlude');
}

// ---- 史诗 / 篇章（围绕 {{user}} 的那条长线）----

/** 写 `故事导演.史诗.*`（计划住在插件里，见 writeStory）。 */
async function patchEpic(fields, _opts = {}) {
    return writeStory((root) => {
        if (!isPlainObject(root[NS])) root[NS] = {};
        if (!isPlainObject(root[NS][EPIC])) root[NS][EPIC] = emptyEpic();
        Object.assign(root[NS][EPIC], fields);
        for (const key of [EP.chapters, EP.hooks]) {
            if (Array.isArray(fields[key])) root[NS][EPIC][key] = fields[key].slice();
        }
    });
}

/** 一个篇章排几章（用户可在「设定」里改；1~12 之间夹一下，默认 4）。 */
function chaptersPerEpic() {
    const s = settings();
    return Math.max(1, Math.min(12, Math.round(toNumber(s.chaptersPerEpic, 4))));
}

/** 采用一份篇章。 */
/** 采用一份篇章。`entry` 传数字才会改「这一册写到第几章」（null = 不动，校准走这条）。 */
async function applyEpic(epic, { live = null, quiet = false, entry = null, keepProgress = null, keepCount = null, adjustCurrent = false, mode = 'establish' } = {}) {
    const fields = { ...epic };
    if (entry !== null && entry !== undefined) fields[EP.chapter] = Math.max(0, Math.round(Number(entry) || 0));
    else if (keepProgress !== null && keepProgress !== undefined) fields[EP.chapter] = Math.max(0, Math.round(Number(keepProgress) || 0));
    else delete fields[EP.chapter];      // 进度由「写完一章就 +1」维护，不要被回复里的旧数字覆盖
    // ★ 0.62.0：覆盖之前先把**上一版**留进历史（用户想回退 / 想以旧版为基础再改）。
    rememberEpicVersion(epicOf(rootOf()), { why: mode });
    await patchEpic(fields, { live });
    const s = settings();
    // ★ 0.27.8：**换新的一部时，把上一部留下的那一章从主线那一栏清掉**。
    //   为什么非清不可：主线栏里永远躺着「当前这一章」（收尾不会清掉它的拍），
    //   而「开第一章」的闸门是 `!beats.length` —— 不清的话新篇章的第一章**永远开不出来**，
    //   屏幕上还挂着上一部最后一章的标题与拍列表。
    if (entry !== null && entry !== undefined) {
        await patchMain({ ...emptyMain(), [MAIN_CLOSED]: false }, { live });
        console.info('[故事导演] 换了新的一部：主线那一栏已清空，下一次心跳会开这一部的第 1 章。');
    }
    s.run.epicAt = aiMessageCount();
    // 冷却基准**只在生成成功之后**才写：失败不该消耗节流名额（否则后面开章会被挡住）
    markGenerated(s.run, s.run.epicAt);
    s.run.epicTries = 0;                 // 成功即清零：下次还需要校准就重新给机会
    clearPending(`epic:${chatKey()}`);
    save();
    syncMainInjection();
    if (!panel?.hidden) render();
    if (!quiet) {
        const title = String(unwrap(fields[EP.title]) ?? '未命名');
        const total = epicChapterCount(fields);
        const writtenNow = epicChapter(epicOf(rootOf()));
        // ⚠ 提示里**不许带大高潮**（用户提的：那是剧透）。想知道/想改就去「篇章」页点开看。
        // ★ 0.61.1：三种任务的口气要分清 —— 校准/检查**都不是从第 1 章重来**，提示里得把这句说白，
        //   否则用户会以为「校准完进度又回到第一章」。
        const keptNow = Math.max(writtenNow, Math.round(Number(keepCount ?? writtenNow) || 0));
        toast(mode === 'establish'
            ? `篇章已定：《${title}》（共 ${total} 章）—— 从第 1 章开始。`
            : (mode === 'audit'
                ? `篇章检查完毕：《${title}》（共 ${total} 章，仍在第 ${writtenNow + 1} 章）。`
                : (mode === 'extend'
                    ? (adjustCurrent
                        ? `篇章《${title}》已重排扩充（保留前 ${keptNow} 章、微调第 ${keptNow + 1} 章收尾衔接，现共 ${total} 章，已写 ${writtenNow} 章进度不变）。`
                        : `篇章《${title}》已重排扩充（保留前 ${keptNow} 章不动，现共 ${total} 章，已写 ${writtenNow} 章进度不变）。`)
                    : `篇章《${title}》已重新校准（共 ${total} 章，已写 ${writtenNow} 章不变）。`)), 'success');
    }
    return true;
}

/** 命名空间字段体检（面板用）。 */
function namespaceReport(ns) {
    if (!ns) return '未初始化';
    const missing = [];
    if (!isPlainObject(ns.主线)) missing.push('主线');
    if (isPlainObject(ns.主线)) {
        if (!beatsOf(ns.主线).length) missing.push('主线.拍');
        if (typeof unwrap(ns.主线[KEY_BEAT]) !== 'number') missing.push('主线.当前拍');
        if (typeof unwrap(ns.主线[KEY_CHAPTER_DONE]) !== 'boolean') missing.push('主线.章目标达成');
        if (typeof unwrap(ns.主线[KEY_READY]) !== 'boolean') missing.push('主线.可进下一章');
    }
    if (!isPlainObject(ns.支线)) missing.push('支线');
    if (!isPlainObject(ns.插曲)) missing.push('插曲');
    return missing.length ? `缺 ${missing.join('、')}` : '就绪';
}

// 阶段四：MVU 写入 + 命令拦截

/**
 * 抢在角色卡自己的 mvu_zod schema 之前，把 `故事导演.*` 的命令自己套用掉。
 *
 * MVU 的顺序是：普通 `COMMAND_PARSED` → `COMMAND_PARSED_for_zod`（卡注册的 mvu_zod 在这里用卡
 * 自己的 zod schema 整份校验；schema 里没有 `故事导演` 这个根键，未知根键会被 strip，于是「只改到
 * 故事导演的命令」在它眼里等于「什么都没变」，被静默丢弃）→ `COMMAND_PARSED_ended_for_zod`
 * （整个命令表清空）。所以我们在第一步就把命令吃掉并摘除，剩下的照旧交给卡处理。
 */
function bindVariableInterception() {
    const handler = (variables, commands) => {
        try {
            if (!variables || !Array.isArray(commands) || !commands.length) return;
            if (!isPlainObject(variables.stat_data)) return;
            const { owned, applied } = applyNsCommands(variables.stat_data, commands);
            if (!owned) return;
            console.info(`[故事导演] 自管变量命令 ${owned} 条（实际改变 ${applied} 条），已从 MVU 命令表摘除`);
            if (applied && panel && !panel.hidden) window.setTimeout(() => render(), 0);
        } catch (error) {
            console.debug('[故事导演] 变量命令拦截失败', error);
        }
    };
    let bound = false;
    try { eventSource?.on?.('mag_command_parsed', handler); bound = true; } catch { /* ignore */ }
    const helper = window.TavernHelper;
    for (const fn of [helper?.eventOn, helper?._bind?._eventOn]) {
        if (typeof fn !== 'function') continue;
        try { fn.call(helper, 'mag_command_parsed', handler); bound = true; } catch { /* ignore */ }
    }
    // 兜底：万一宿主的普通事件没送达（老版本 MVU 只发 _for_zod），也接一次；幂等。
    try { eventSource?.on?.('mag_command_parsed_for_zod', handler); } catch { /* ignore */ }
    interceptionReady = bound;
    return bound;
}

/** ST 的消息事件带楼号；MVU 的结束事件只带变量。两条路径都跟踪同一条回复和 swipe。 */
function captureDirectorReply(id = chat.findLastIndex(isDirectorReply)) {
    const message = chat[id];
    return { scope: chatKey(), id, message, swipe: message?.swipe_id ?? 0 };
}

function isSameReplyVersion(reply) {
    return reply.scope === chatKey() && chat[reply.id] === reply.message && (reply.message?.swipe_id ?? 0) === reply.swipe;
}

function isCurrentDirectorReply(reply) {
    return isSameReplyVersion(reply) && reply.id === chat.findLastIndex(isDirectorReply);
}

/** MVU 命令事件没送达时，从本次回复补写活变量。跳过增量命令，避免重放时翻倍。 */
function reconcileFromLatestMessage(live, reply = captureDirectorReply()) {
    if (settings().onlyCoop) return false;
    try {
        const root = live && isPlainObject(live.stat_data) ? live.stat_data : rootOf();
        if (!isPlainObject(root) || typeof reply.message?.mes !== 'string') return false;
        const commands = extractNsCommands(reply.message.mes).filter((command) => command.type !== 'add');
        if (!commands.length) return false;
        const before = JSON.stringify(root[NS] ?? null);
        applyNsCommands(root, commands);
        const changed = JSON.stringify(root[NS] ?? null) !== before;
        if (changed) console.debug(`[故事导演] 兜底：从第 ${reply.id} 楼正文补写了变量（命令事件没送到）`);
        return changed;
    } catch (error) {
        console.debug('[故事导演] 兜底补写失败', error);
        return false;
    }
}

/**
 * ★ 0.38.3：**落拍只认「这一轮回复里模型自己写下的那条命令」**（用户报的「怎么又第一拍已落地了」）。
 *
 * 原来这里读的是**常驻变量**（`pullTokens` 抄进来的 `本拍已落`）。可那一格
 * 「上一拍 / 上一章留下的 true」和「模型这一轮刚报的 true」在插件眼里完全一样 ——
 * 只要宿主按旧基准把它盖回来，插件就会把**旧值当新回报**消费掉：
 *
 *   真发现场（方舟那个聊天，读的是 llm-api 日志）：
 *     · 额外模型那一轮的原始响应里 `故事导演.*` **一个字段都没有**（它只写了时间 / 精力 / NPC）；
 *     · 可下一轮的注入快照已经是「当前拍 2 / 本拍已落 false」—— 说明这次换拍**不是模型报的**，
 *       是插件把上一章留下的那个 true 当成新回报吃了。
 *   用户看到的就是「新的一章刚开，第 1 拍自己就落地了」。
 *
 * 所以改成**读回复原文**（`landingOpsInReply`）：这一楼写了才算。三态返回：
 * `true` 落了 / `false` 这一楼没报 / `null` **判定不了**（见下）。
 *
 * ⚠ 什么时候退回旧行为（`null`）：这套宿主里**从没见过**任何 `故事导演.*` 命令落进正文
 *   （有的版本会把变量块从正文里摘掉）。那说明「读原文」这条路在这台机器上不成立，
 *   只能继续信变量 —— 否则所有聊天都会卡在「模型报了、插件不认」。
 *   一旦见过一次（`run.opSeen`），以后一律只认原文：**这一楼没写 = 没落**。
 */
function landingReportedByReply(kind, reply = captureDirectorReply(), count = aiMessageCount()) {
    // MVU、消息兜底和刷新都可能再次读到同一楼；一条回复最多推进一拍。
    if (!reply.message || settings().run.lastLandedTurn === count) return false;
    const text = reply.message?.mes;
    if (typeof text !== 'string') return null;
    const flags = landingOpsInReply(text);
    const want = kind === 'interlude' ? flags.interlude : flags.main;
    if (flags.hasAnyOp) {
        const s = settings();
        if (!s.run.opSeen) { s.run.opSeen = true; save(); }
        return want;
    }
    // ★ 0.71.0：在「额外模型解析」模式下，变量命令由独立模型直接写入 MVU 而通常不落进正文 `mes`；
    //   若历史上因偶发正文输出留下 `opSeen = true`，不能据此把额外模型写进 MVU 的 `本拍已落 = true` 误判为 false 并静默抹掉。
    if (landingByExtraModel()) return null;
    return settings().run.opSeen ? want : null;
}

/** 键顺序无关的序列化（用来判断两份命名空间是否真的一样）。 */
function stableJson(value) {
    return JSON.stringify(value, (key, item) => (isPlainObject(item)
        ? Object.fromEntries(Object.keys(item).sort().map((k) => [k, item[k]]))
        : item));
}

/**
 * ★ 把「手上这一份」变量**对齐到聊天级**（内容不一样才写）。
 *
 * 为什么要对齐（0.25.1 修的真事故）：有的卡不会把当前楼层的变量更新合并回聊天级基准，
 * 而插件原来只写当前楼层 —— 聊天级基准一直是空的。于是下一楼从基准起一份空变量，
 * 插件又「读不到篇章」→ 再定一部 → 再丢…… 用户看到的就是
 * 「刚生成好一个篇章，推进一步又重新生成了」。
 *
 * `writeMvu` 负责让每次写入都落两处；这个函数负责在**读**的时候把已经偏掉的对齐回来
 * （老聊天只要开一次插件就修好了）。两边一样时不写。
 */
async function syncNsToChat(live = null) {
    namespaceOperations++;
    try { return await syncNsToChatImpl(live); } finally { namespaceOperations--; }
}

async function syncNsToChatImpl(live = null) {
    const api = mvu();
    if (!api?.getMvuData || !api?.replaceMvuData) return false;
    try {
        const source = (live && isPlainObject(live.stat_data)) ? live.stat_data : mvuData()?.stat_data;
        const ns = source?.[NS];
        if (!isPlainObject(ns)) return false;
        const whole = api.getMvuData({ type: 'chat' });
        if (!isPlainObject(whole)) return false;
        if (stableJson(whole.stat_data?.[NS]) === stableJson(ns)) return false;
        if (!isPlainObject(whole.stat_data)) whole.stat_data = {};
        whole.stat_data[NS] = ns;
        await api.replaceMvuData(whole, { type: 'chat' });
        console.debug('[故事导演] 聊天级变量已对齐（有的卡不会自己把楼层更新合并回去）。');
        return true;
    } catch (error) {
        console.debug('[故事导演] 对齐聊天级变量失败', error);
        return false;
    }
}

/**
 * 剧情状态自愈：保证 `story` 这棵树的结构完整（老存档缺字段就补齐）。
 *
 * ⚠ 0.26.0 起这里**不再往 MVU 写计划** —— 计划住在插件里（见 story 的说明），
 *   MVU 只拿 token。所以这个函数只做两件事：
 *   · 第一次读时把老存档（计划整棵在 MVU 里）**搬进来**；
 *   · 补齐结构，然后把 token 推给 MVU（模型那一轮才知道第几拍、以及我们复位过的标记）。
 */
let namespaceOperations = 0;
async function ensureNamespace(options = {}) {
    if (settings().onlyCoop) return false;
    namespaceOperations++;
    try { return await ensureNamespaceImpl(options); } finally { namespaceOperations--; }
}

async function ensureNamespaceImpl({ notify = false, live = null } = {}) {
    const s = settings();
    if (s.onlyCoop || s.run.replyClockVersion === 0) return false;
    const api = mvu();
    // ★ **先看有没有回退**（删楼 / 回退一层），而且必须在**任何写 MVU 之前**：
    //   否则我们会先把手里的旧进度推回去，把「快照里那个更早的进度」覆盖掉，就再也退不回来了
    //   （真踩过：先 pushTokens 再检查，快照已经被我们改成新值）。
    syncBeatBackOnRollback(aiMessageCount());
    // ★ 0.27.10：间章的**画面号**也要收 —— 同样必须在**任何写 MVU 之前**。
    //   踩过的坑：这一读原来放在 pullTokens 里，而 pushTokens 排在它前面 ——
    //   我们自己先把插件里的旧号码（1）推回 MVU、把模型刚写的号码盖掉，再去读就只能读到 1
    //   （与上面那个「回退快照被自己覆盖」是同一类错误）。
    adoptInterludeBeatFromMvu();
    if (!live && !api?.replaceMvuData && !api?.getMvuData) {
        if (notify) toast('MVU 未加载，无法初始化变量。', 'warning');
        return false;
    }
    // ★ 顺手把聊天级那一份对齐（见 syncNsToChat）：有的卡不会自己把楼层更新合并回去。
    void syncNsToChat(live);
    importStoryFromMvu();
    if (live) pullTokens(live);
    const ns = storyNs();
    let changed = false;

    if (!isPlainObject(ns[MAIN_SECTION])) { ns[MAIN_SECTION] = emptyMain(); changed = true; }
    else {
        const main = ns[MAIN_SECTION];
        for (const [key, value] of Object.entries(emptyMain())) {
            if (!(key in main)) { main[key] = value; changed = true; }
        }
        if (!Array.isArray(main[MAIN_BEATS])) {
            const beats = splitBeats(main[MAIN_BEATS]).slice(0, BEAT_MAX);
            main[MAIN_BEATS] = beats;
            changed = true;
        } else if (main[MAIN_BEATS].length > BEAT_MAX) {
            // 拍数上限与注入/状态机同源：超过就裁掉，免得三处各说各的
            main[MAIN_BEATS] = main[MAIN_BEATS].slice(0, BEAT_MAX);
            changed = true;
        }
        if (!Number.isInteger(toNumber(main[KEY_BEAT], NaN)) || toNumber(main[KEY_BEAT], 1) < 1) {
            main[KEY_BEAT] = 1;
            changed = true;
        }
        for (const key of [KEY_BEAT_DONE, KEY_CHAPTER_DONE, KEY_READY]) {
            if (typeof unwrap(main[key]) !== 'boolean') { main[key] = truthy(main[key]); changed = true; }
        }
        if (!REVIEW_STATES.includes(String(display(main[KEY_REVIEW])).trim())) {
            main[KEY_REVIEW] = REVIEW_PASS;
            changed = true;
        }
    }
    for (const kind of ['支线', '插曲']) {
        if (!isPlainObject(ns[kind])) { ns[kind] = {}; changed = true; continue; }
        const box = ns[kind];
        // MVU 用 $meta.extensible 决定「这个对象能不能加新键」；补一份，否则 AI 的 _.set 新支线会被丢弃。
        const meta = isPlainObject(box.$meta) ? box.$meta : {};
        if (meta.extensible !== true) { box.$meta = { ...meta, extensible: true }; changed = true; }
    }
    if (!isPlainObject(ns.章节史)) { ns.章节史 = {}; changed = true; }
    else {
        const meta = isPlainObject(ns.章节史.$meta) ? ns.章节史.$meta : {};
        if (meta.extensible !== true) { ns.章节史.$meta = { ...meta, extensible: true }; changed = true; }
    }
    // 篇章：一部完整的大故事（由章表里的若干章组成）。老存档里没有就补齐。
    if (!isPlainObject(ns[EPIC])) { ns[EPIC] = emptyEpic(); changed = true; }
    else {
        const box = ns[EPIC];
        // ① 先把**旧键名**真的改掉（总纲→篇章、走向→章内容、清掉已废弃的当前进程/赌注）。
        //    ⚠ 必须排在「补空字段」之前：先补出来的空 `章内容: []` 会让迁移误判成"已经有内容"。
        //    也不能只在读取时兼容 —— 否则变量面板上一直写着旧名字，而变量快照又把它喂回模型（自己喂自己）。
        const migration = migrateEpicKeys(ns);
        if (migration.changed) {
            changed = true;
            const bits = [];
            if (migration.renamedWhat?.length) bits.push(migration.renamedWhat.join('、'));
            if (migration.dropped.length) bits.push(`清掉已废弃的 ${migration.dropped.join('、')}`);
            if (bits.length) console.info(`[故事导演] 老存档的字段名已迁移：${bits.join('；')}`);
        }
        // ② 再补缺、再归一化
        for (const [key, value] of Object.entries(emptyEpic())) {
            if (!(key in box)) { box[key] = value; changed = true; }
        }
        for (const key of [EP.chapters, EP.hooks]) {
            if (!Array.isArray(box[key])) { box[key] = splitBeats(box[key]).slice(0, 24); changed = true; }
        }
        if (!Number.isInteger(toNumber(box[EP.chapter], NaN))) { box[EP.chapter] = 0; changed = true; }
    }
    // 间章：与主线互斥的另一幕（日常）。老存档里没有这个键就补齐。
    if (!isPlainObject(ns[INTERLUDE])) { ns[INTERLUDE] = emptyInterlude(); changed = true; }
    else {
        const box = ns[INTERLUDE];
        for (const [key, value] of Object.entries(emptyInterlude())) {
            if (!(key in box)) { box[key] = value; changed = true; }
        }
        if (!Array.isArray(box[IL.beats])) {
            box[IL.beats] = splitBeats(box[IL.beats]).slice(0, BEAT_MAX + 2);
            changed = true;
        }
        if (!Number.isInteger(toNumber(box[IL.beat], NaN)) || toNumber(box[IL.beat], 1) < 1) {
            box[IL.beat] = 1;
            changed = true;
        }
        for (const key of [IL.active, IL.beatDone, IL.done, IL.ready]) {
            if (typeof unwrap(box[key]) !== 'boolean') { box[key] = truthy(box[key]); changed = true; }
        }
    }

    if (!changed) { void pushTokens(); return true; }
    void pushTokens();          // 结构补齐后，token 也要让 MVU 那边跟上
    if (notify) toast('故事导演 的剧情状态已就绪。', 'success');
    render();
    return true;
}

/** 写 `故事导演.主线.*`（计划住在插件里，见 writeStory）。 */
async function patchMain(fields, _opts = {}) {
    return writeStory((root) => {
        if (!isPlainObject(root[NS])) root[NS] = {};
        if (!isPlainObject(root[NS][MAIN_SECTION])) root[NS][MAIN_SECTION] = emptyMain();
        Object.assign(root[NS][MAIN_SECTION], fields);
        for (const key of [MAIN_BEATS, MAIN_ANCHORS]) {
            if (Array.isArray(fields[key])) root[NS][MAIN_SECTION][key] = fields[key].slice();
        }
    });
}

/** 写 `故事导演.<kind>.<id>`（整份对象合并）。 */
async function patchEntry(kind, id, fields, _opts = {}) {
    return writeStory((root) => {
        if (!isPlainObject(root[NS])) root[NS] = {};
        if (!isPlainObject(root[NS][kind])) root[NS][kind] = {};
        const box = root[NS][kind];
        box[id] = isPlainObject(box[id]) ? { ...box[id], ...fields } : { ...fields };
    });
}

/** 直接删一条支线/插曲（AI 不写命令时插件自己收尾用）。 */
async function dropEntry(kind, id, _opts = {}) {
    return writeStory((root) => {
        const box = isPlainObject(root[NS]) && isPlainObject(root[NS][kind]) ? root[NS][kind] : null;
        if (box) delete box[id];
    });
}

/** 把「已走完的章」记进章节史（注入时用来提醒模型不要重演）。 */
async function rememberChapter(main, { live = null } = {}) {
    const title = String(unwrap(main?.[MAIN_TITLE]) ?? '').trim();
    if (!title) return false;
    const s = settings();
    const arc = String(unwrap(main?.[MAIN_ARC]) ?? '').trim();
    const goal = String(unwrap(main?.[MAIN_GOAL]) ?? '').trim();
    const record = { [MAIN_TITLE]: title, [MAIN_ARC]: arc, [MAIN_GOAL]: goal };

    // 章节史直接以 MVU 里的那份为准（插件设置只做镜像，免得两份各剪各的、对不上）
    const root = rootOf(live);
    const fromMvu = isPlainObject(root?.[NS]?.章节史) ? { ...root[NS].章节史 } : {};
    const fromSettings = isPlainObject(s.chapters) ? s.chapters : {};
    const box = { ...(Object.keys(fromMvu).length ? fromMvu : fromSettings) };
    delete box.$meta;
    for (const key of Object.keys(box)) if (!/^\d+$/.test(key)) delete box[key];

    // 去重：章节路径的调用带着 force，换章分支又可能被下一次心跳再走一遍 —— 同标题同目标的
    // 记录只要已经在史里就不重复追加（否则防重复注入会被同一个章名刷屏，8 条上限还会把真章挤掉）。
    const duplicate = Object.values(box).some((item) => {
        if (!isPlainObject(item)) return false;
        return String(unwrap(item[MAIN_TITLE]) ?? '').trim() === title
            && String(unwrap(item[MAIN_GOAL]) ?? '').trim() === goal;
    });
    if (duplicate) return true;

    const next = Math.max(0, ...Object.keys(box).map(Number)) + 1;
    box[String(next)] = record;

    // 只留最近 8 章
    const keys = Object.keys(box).map(Number).filter(Number.isFinite).sort((a, b) => a - b);
    while (keys.length > 8) delete box[String(keys.shift())];

    s.chapters = box;
    save();

    const apply = (target) => {
        if (!isPlainObject(target[NS])) target[NS] = {};
        if (!isPlainObject(target[NS].章节史)) target[NS].章节史 = {};
        const history = target[NS].章节史;
        // 只清数字以外的键，$meta 要留着（不然每记一章都得等下一次心跳才补回 extensible）
        for (const key of Object.keys(history)) {
            if (!/^\d+$/.test(key) && key !== '$meta') delete history[key];
        }
        history[String(next)] = { ...record };
        const ids = Object.keys(history).map(Number).filter(Number.isFinite).sort((a, b) => a - b);
        while (ids.length > 8) delete history[String(ids.shift())];

        // ★ 这一章写完了 → **篇章进度 +1**（只算主线章；间章走另一个函数，不计入）。
        //   进度是**这一册自己的**：写满章表长度，这一部就收尾、换新的一部。
        const epicBox = isPlainObject(target[NS][EPIC]) ? target[NS][EPIC] : null;
        if (epicBox) {
            const done = Math.max(0, Math.round(toNumber(epicBox[EP.chapter], 0))) + 1;
            epicBox[EP.chapter] = done;
        }
    };
    await writeStory(apply);
    return true;
}

/** 当前主线章是否已经演完（所有拍已走完，或已标记章目标达成 / 已收尾）。 */
function isMainChapterFinished(main = mainState()) {
    const beats = beatsOf(main);
    if (!beats.length) return false;
    return currentBeat(main) > beats.length || truthy(main[KEY_CHAPTER_DONE]) || truthy(main[MAIN_CLOSED]);
}

/** 如果当前主线章已经演完且尚未记入章节史，先补记并推进篇章进度（幂等，不重复 +1）。 */
async function settleFinishedChapterIfNeeded(main = mainState(), { live = null } = {}) {
    if (!isMainChapterFinished(main)) return false;
    const ok = await rememberChapter(main, { live });
    if (ok) archiveFinishedEpic(live);
    return ok;
}

// 阶段五：世界书

const bundledWorldbookUrl = () => new URL('worldbook/story-director.json', import.meta.url).href;
const bundledIconUrl = () => new URL('icon.svg', import.meta.url).href;
/** 作者头像（256×256 的方形小图，见「关于」页）。原图 4 MB，仓库里放的是裁好的小图。 */
const bundledAvatarUrl = () => new URL('avatar.jpg', import.meta.url).href;

function isGlobalBookEnabled(name) {
    return Array.isArray(selected_world_info) && selected_world_info.includes(name);
}

function syncGlobalDom(name, selected) {
    const select = document.getElementById('world_info');
    if (!select) return;
    for (const option of select.options) {
        if (option.textContent === name) option.selected = selected;
    }
}

function persistGlobalBooks() {
    try { Object.assign(world_info, { globalSelect: selected_world_info.slice() }); } catch { /* ignore */ }
    try { saveSettings(); } catch (error) { console.debug('[故事导演] 保存全局世界书失败', error); }
    try { eventSource?.emit?.(event_types.WORLDINFO_SETTINGS_UPDATED); } catch { /* optional */ }
}

function setGlobalBook(name, enabled) {
    const want = !!enabled;
    try {
        // silent 必须是字符串 "true"：ST 内部会对它调 .trim()
        onWorldInfoChange({ state: want ? 'on' : 'off', silent: 'true' }, name);
    } catch (error) {
        console.debug('[故事导演] onWorldInfoChange 不可用，改用直接写入', error);
    }
    if (isGlobalBookEnabled(name) !== want) {
        if (Array.isArray(selected_world_info)) {
            const index = selected_world_info.indexOf(name);
            if (want && index === -1) selected_world_info.push(name);
            if (!want && index !== -1) selected_world_info.splice(index, 1);
        }
        syncGlobalDom(name, want);
    }
    persistGlobalBooks();
}

async function ensureWorldListLoaded() {
    if (Array.isArray(world_names) && world_names.length) return true;
    try { await updateWorldInfoList(); } catch (error) { console.debug('[故事导演] 刷新世界书列表失败', error); }
    return Array.isArray(world_names) && world_names.length > 0;
}

/** 自带世界书里那个版本标记（第一次读到就记住，给诊断行用）。 */
let BUNDLED_WORLD_VERSION = '';

/**
 * 酒馆里那本「故事导演」的版本标记（没有标记 = 老版本，需要更新）。
 * 直接 loadWorldInfo 读它自己，不依赖它有没有被挂载。
 */async function installedWorldbookVersion() {
    try {
        const helperGet = window.TavernHelper?.getWorldbook;
        if (typeof helperGet === 'function') {
            const entries = await helperGet(PLUGIN_WORLD);
            const meta = entries?.['0']?.srVersion ?? entries?.[0]?.srVersion;
            if (meta) return String(meta);
        }
    } catch { /* 往下试别的读法 */ }
    try {
        const load = window.SillyTavern?.getContext?.()?.loadWorldInfo;
        if (typeof load === 'function') {
            const book = await load(PLUGIN_WORLD);
            if (book?.srVersion) return String(book.srVersion);
        }
    } catch { /* 读不到就当老版本 */ }
    return '';
}

/** 把自带世界书拉下来并做基础校验（返回 null 表示失败）。 */
async function fetchBundledWorldbook() {
    try {
        const response = await fetch(bundledWorldbookUrl());
        if (!response.ok) throw new Error(`HTTP ${response.status}`);
        const data = await response.json();
        if (!isPlainObject(data?.entries) || !Object.keys(data.entries).length) throw new Error('没有 entries');
        if (data.srVersion) BUNDLED_WORLD_VERSION = String(data.srVersion);
        for (const entry of Object.values(data.entries)) {
            if (entry && typeof entry === 'object') entry.enabled = entry.disable !== true;
        }
        return data;
    } catch (error) {
        console.debug('[故事导演] 读取自带世界书失败', error);
        return null;
    }
}

// ★ 0.37.0：**不再给世界书留本地备份**（用户提的）。
//   理由：每一次自动更新都会在「世界书」列表里多塞一本「故事导演（更新前备份 x.y.z）」，
//   装十几次就是十几本垃圾；而**存档本来就在仓库里** —— 每个版本都打了 tag，
//   想回到哪一版就下那一版的扩展包重装（那一版自带的世界书就是那一版的）。
/**
 * 把插件自带的 worldbook/story-director.json 装进酒馆。
 *
 * @param {object} opts
 * @param {boolean} opts.notify      要不要弹提示
 * @param {boolean|null} opts.mount  装完要不要挂到全局（null = 跟随设置）
 * @param {boolean} opts.ifMissing   缺失时才装（手动按钮走 false，表示「就是要重装」）
 * @param {boolean} opts.ifOlderVersion 只在自己那本**版本更旧**时才更新（自动路径走这个）
 *
 * 背景：以前这里只有「缺失才装」，于是我们改了世界书内容（加纪律、改变量契约），
 * 已经装过的人永远拿不到 —— 现在按版本标记比对，旧了就自动更新（**先备份**）。
 */
/**
 * ★ **只报一次**的信息性提示（按 key 记在设置里）。
 *
 * 为什么要它（用户提的）：「已装好世界书 / 已挂载到全局世界书」这类提示每刷新一次就弹一次，
 * 但事情只发生过一次 —— 那是噪音，不是新闻。key 里带上版本号之类的标识，
 * 所以「真的变了」时它还会再报一次。
 */
function toastOnce(key, message, type = 'info') {
    const s = settings();
    if (!isPlainObject(s.toldOnce)) s.toldOnce = {};
    if (s.toldOnce[key]) return false;
    s.toldOnce[key] = Date.now();
    save();
    toast(message, type);
    return true;
}

async function installBundledWorldbook({ notify = true, mount = null, ifMissing = true, ifOlderVersion = false } = {}) {
    if (!(await ensureWorldListLoaded())) {
        if (notify) toast('酒馆的世界书列表还没加载出来——稍等一下再试，或点「刷新列表」。', 'warning');
        return 'unknown';
    }
    const exists = world_names.includes(PLUGIN_WORLD);

    if (exists && ifMissing && !ifOlderVersion) {
        if (notify) toastOnce(`book:exists:${PLUGIN_WORLD}`, `酒馆里已经有世界书「${PLUGIN_WORLD}」了，不用重新安装。`, 'info');
        return 'exists';
    }

    // 已经存在、且是「只更新旧的」模式 → 先比版本；一样新就不动
    if (exists && ifOlderVersion) {
        const data0 = await fetchBundledWorldbook();
        if (!data0) {
            if (notify) toast('读不到插件自带的世界书文件（worldbook/ 子目录别漏掉）。', 'error');
            return 'failed';
        }
        const bundled = String(data0.srVersion || '');
        const installed = await installedWorldbookVersion();
        const decision = worldbookUpdateDecision(bundled, installed);
        if (decision === 'up-to-date') return 'up-to-date';
        if (decision === 'no-version') {
            console.debug('[故事导演] 自带世界书没有版本标记，跳过自动更新。');
            return 'no-version';
        }
        try {
            const previous = await loadWorldInfo(PLUGIN_WORLD);
            preserveDesignTemplates(data0, Object.values(previous?.entries || {}));
            await saveWorldInfo(PLUGIN_WORLD, data0, true);
        } catch (error) {
            console.debug('[故事导演] 更新自带世界书失败', error);
            if (notify) toast('更新世界书失败，详见控制台。', 'error');
            return 'failed';
        }
        try { await updateWorldInfoList(); } catch (error) { console.debug('[故事导演] 刷新世界书列表失败', error); }
        if (panel && !panel.hidden) render();
        // ★ 0.37.0：不备份了。旧版本要留档的话，仓库里一版一个 tag（见「关于」页的「版本与回退」）。
        console.info(`[故事导演] 自带世界书已更新：${installed || '(无版本)'} → ${bundled}（未留本地备份；要回退就装 v${installed || '?'} 那一版）`);
        if (notify) {
            toastOnce(
                `book:updated:${bundled}`,
                `自带世界书「${PLUGIN_WORLD}」已更新到 ${bundled}` +
                (installed ? `（没留备份 —— 想回到 v${installed} 就重装那一版的扩展包，见「关于」页）` : '') + '。',
                'success',
            );
        }
        return 'updated';
    }

    const data = await fetchBundledWorldbook();
    if (!data) {
        if (notify) toast('读不到插件自带的世界书文件（worldbook/story-director.json）——手动拷扩展目录时别漏掉 worldbook 子目录。', 'error');
        return 'failed';
    }
    // ★ 0.37.0：重装同样不留备份（旧版本在仓库 tag 里）。
    try {
        await saveWorldInfo(PLUGIN_WORLD, data, true);
    } catch (error) {
        console.debug('[故事导演] 写入自带世界书失败', error);
        if (notify) toast('写入世界书失败，详见控制台。', 'error');
        return 'failed';
    }
    try { await updateWorldInfoList(); } catch (error) { console.debug('[故事导演] 刷新世界书列表失败', error); }
    const shouldMount = mount === null ? !!settings().autoMountBook : !!mount;
    if (shouldMount) setGlobalBook(PLUGIN_WORLD, true);
    if (panel && !panel.hidden) render();
    if (notify) {
        toastOnce(
            `book:installed:${String(data.srVersion || '')}`,
            `已从插件包装好世界书「${PLUGIN_WORLD}」（${Object.keys(data.entries).length} 条）` +
            (shouldMount ? '，并挂载到全局世界书。' : '。到「设定」页可以手动挂载。'),
            'success',
        );
    }
    return 'installed';
}

/** 读我们自己那本世界书（不依赖它有没有被挂载）。 */
async function readOurWorldbookEntries() {
    const name = PLUGIN_WORLD;
    const normalize = (raw) => {
        const list = Array.isArray(raw) ? raw : Object.values(raw ?? {});
        const entries = list.filter((entry) => entry && typeof entry.content === 'string');
        setPromptEntries(entries);
        return entries;
    };
    try {
        const helperGet = window.TavernHelper?.getWorldbook;
        if (typeof helperGet === 'function') {
            const list = normalize(await helperGet(name));
            if (list.length) return list;
        }
    } catch (error) { console.debug('[故事导演] 酒馆助手读世界书失败', error); }
    try {
        const load = window.SillyTavern?.getContext?.()?.loadWorldInfo;
        if (typeof load === 'function') {
            const book = await load(name);
            const list = normalize(book?.entries);
            if (list.length) return list;
        }
    } catch (error) { console.debug('[故事导演] ST 读世界书失败', error); }
    return normalize(world_info?.[name]?.entries);
}

// 阶段六：注入

/** 把 {{user}} / {{char}} 之类的 ST 宏在注入前展开。 */
function substitute(text) {
    const raw = String(text ?? '');
    if (!raw) return '';
    try {
        const ctx = window.SillyTavern?.getContext?.();
        if (typeof ctx?.substituteParams === 'function') return ctx.substituteParams(raw);
    } catch { /* ignore */ }
    return raw;
}

/**
 * 组装本轮注入主聊天的引导。
 *
 * 主线永远注入（没有拍列表时给占位，不让正文模型自己硬编剧情）；
 * 支线/插曲按开关与数量注入，位置都在主线之后 —— 冲突时以主线为准。
 */
function buildInjection(live = null) {
    if (settings().onlyCoop || coop?.occupies()) return '';
    const s = settings();
    const root = rootOf(live);
    const main = mainOf(root);
    const ban = s.banUserAction !== false;
    const intensity = INTENSITIES[s.intensity] || INTENSITIES.normal;
    const chapterToday = String(unwrap(main[MAIN_TITLE]) ?? '').trim();
    const beats = beatsOf(main);
    const hasMain = beats.length > 0 || chapterToday;

    const header = renderInjectionHeader({ banUserAction: ban, mode: currentMode(live) });
    // ⚠ **篇章不进正文**。
    //   篇章是给「故事神谕」看的：它按篇章设计出**这一章**，正文只该拿到这一章本身。
    //   以前把整节篇章塞进正文注入，结果是叙事者一眼看完整条长线的走向与结局 ——
    //   于是急着把剧情往前赶：粗糙、过快、伏笔还没铺就被兑现。这是编排泄漏。
    //   正文只需要三件事：这一类幕现在聚焦什么、本轮写什么、不要安排 {{user}} 的行为。

    let mainLines = [];
    if (s.injectMain) {
        // 主线与间章**互斥**：同一时间只有一种在注入。间章时段主线整块收起（只留一句说明），
        // 这样叙事者不会一边演日常一边惦记着主线的那一拍。
        if (currentMode(live) === 'interlude') {
            const chapter = interludeChapterOf(root);
            mainLines = renderInterludeChapterSection(chapter, { maxBeats: BEAT_MAX, banUserAction: ban }).lines;
        } else if (hasMain) {
            // ★ 0.51.0：这一拍被细分了 → **换成细分块**（不是叠在主线块后面）。
            //   叠着会同时摆出「整拍」和「这一格」两套落拍说明，模型两边都照抄。
            const subdiv = subdivActive(main);
            mainLines = subdiv
                ? renderSubdivSection(main, subdiv, {
                    banUserAction: ban,
                    // 「这一格落了在等下一格」/「这一格连着演了几轮没落」—— 与主线块同一套兜底
                    landedHold: s.run?.landedHold || '',
                    focusStale: s.run.focusStale || '',
                }).lines
                : renderMainSection(main, {
                maxBeats: BEAT_MAX, root, banUserAction: ban, focusStale: s.run.focusStale,
                landedHold: s.run?.landedHold || '',
                strengthenOutline: s.strengthenOutline === true,
                outlineHold: s.run?.outlineHold || '',
                // ★ 0.27.0：模型自己报的「缺铺垫」与「微调」各回它一句（只出现一轮 / 补完为止）。
                setupNote: s.run.setupNote || '',
                beatNote: s.run.beatNote || '',
            }).lines;
        } else {
            // ⚠ 还没开篇 → **一个字节都不注入**。
            //   导演还没有这一章，就不该对正文说任何话：不要「等你准备好」的占位、
            //   不要「不要自己开局」的叮嘱（那本身就是编排话术泄漏给叙事者），更不要把
            //   「原因：…」这种排查信息塞进正文（那是面板和控制台的活儿）。
            //   叙事者这时只需要做它本来该做的事：照当前场景自然叙事。
            mainLines = [];
        }
        if (mainLines.length) {
            mainLines.push(`整体节奏按「${intensity.label}」把握：${intensity.directive}`);
        }
    }

    const threadLines = s.injectThreads
        ? renderThreadsSection(liveThreads(live), { keep: Math.max(0, Math.round(toNumber(s.maxThreads, 2))), banUserAction: ban }).lines
        : [];
    const interludeLines = s.injectInterludes
        ? renderInterludeSection(interludesState(live), currentBeat(main), { keep: Math.max(0, Math.round(toNumber(s.maxInterludes, 1))), banUserAction: ban }).lines
        : [];

    if (threadLines.length || interludeLines.length) {
        threadLines.push('（支线与插曲都是配菜：与主线冲突时，永远先照顾主线当前那一拍。）');
    }

    const body = [...mainLines, ...threadLines, ...interludeLines].filter(Boolean);
    // 没有任何东西要说时，连 header 都不注入（空的「幕后引导」外壳只会占额度）
    if (!body.length) return '';
    return substitute([...header, ...body, '</story_director_status>'].join('\n'));
}

/**
 * ★ 0.35.0：这个聊天里**变量是谁在写**？
 *
 * MVU 的「更新方式」有两档：「模型自己输出」与「**额外模型解析**」（额外模型在正文写完后回填）。
 * 后者是这次用户报的那两个问题的共同前提：我们再教**讲故事的人**写命令，它就会真往正文里写
 * （「本拍已落漏进正文」），而**真正写变量的那个额外模型**根本看不到我们的幕注入 —— 它不知道这一拍是什么，
 * 只能凭"看着像演完了"盖章（「没完成拍内任务也会落拍」）。
 *
 * 读不到就返回 false（保持老行为：让正文模型写）—— 检测失败只会退化成今天的样子，不会更糟。
 */
function landingByExtraModel() {
    try {
        const ctx = window.SillyTavern?.getContext?.();
        const box = ctx?.extensionSettings?.mvu_settings
            || ctx?.extension_settings?.mvu_settings
            || window.extensionSettings?.mvu_settings
            || null;
        const raw = String(box?.['更新方式'] ?? box?.updateMode ?? '').trim();
        return /额外模型/.test(raw);
    } catch { return false; }
}

/**
 * ★ 0.35.0：**这一轮该演的那一拍（或那一个画面）** —— 写进契约槽给变量模型看。
 *
 * 为什么放在契约里：查过日志 —— 变量回填调用里**有契约槽（31/36），几乎没有幕注入（1/36）**。
 * 也就是说契约是唯一能让额外模型知道"这一拍是什么"的通道。没有它，「确认演完了再落拍」无从谈起。
 */
function currentBeatLine() {
    if (coop?.occupies()) return '';
    try {
        const root = rootOf();
        if (currentMode() === 'interlude') {
            const il = interludeChapterOf(root) || {};
            const beats = Array.isArray(il[IL.beats]) ? il[IL.beats] : [];
            const n = Math.max(1, Math.round(toNumber(il[IL.beat], 1)));
            const text = String(unwrap(beats[n - 1]) ?? '').trim();
            return text ? `第 ${n} 个画面：${text}` : '';
        }
        const main = mainOf(root);
        const beats = beatsOf(main);
        // ★ 0.51.0 / 0.71.0：这一拍正在细分时，`<本轮这一拍>` 里**只放当前这一段本身**；
        //   所属整拍（parent）改由 `currentSubdivParent()` 放到标签外部做背景参考，
        //   避免额外变量模型把「父拍里后几段才出场的人物/结果」误当成本段验收条件而永远判 false。
        const subdiv = subdivActive(main);
        if (subdiv) {
            const k = Math.min(subdiv.items.length, Math.max(1, Math.round(toNumber(subdiv.current, 1))));
            const rawItem = String(subdiv.items[k - 1] ?? '').trim();
            const plot = typeof parseSubdivSegment === 'function' ? parseSubdivSegment(rawItem).plot : rawItem;
            return plot ? `第 ${subdiv.beat} 拍 · 第 ${k}/${subdiv.items.length} 段：${plot}` : '';
        }
        const n = Math.max(1, Math.round(toNumber(currentBeat(main), 1)));
        const text = String(unwrap(beats[n - 1]) ?? '').trim();
        return text ? `第 ${n} 拍 / 共 ${beats.length} 拍：${text}` : '';
    } catch { return ''; }
}

/** 细分生效时返回所属父拍原文（供契约放在 `<本轮这一拍>` 之外作只读背景参考）。 */
function currentSubdivParent() {
    if (coop?.occupies() || currentMode() === 'interlude') return '';
    try {
        const main = mainOf(rootOf());
        const subdiv = subdivActive(main);
        if (!subdiv) return '';
        const beats = beatsOf(main);
        return String(unwrap(beats[subdiv.beat - 1]) ?? '').trim();
    } catch { return ''; }
}

/** 注入槽同步：主线/支线/插曲/变量契约各占一个槽，都独立于别的插件。 */
function syncMainInjection() {
    try {
        const s = settings();
        syncInterludeWrites();
        const text = buildInjection();
        const depth = Math.max(0, Math.round(toNumber(s.injectDepth, 4)));
        // text 为空时 setExtensionPrompt 会写入空串 = 这一轮什么都不注入（ST 不会渲染空块）

        // 主线与支线/插曲共用一段文本（内部已按优先级排好），所以放一个槽里保证同深度。
        setExtensionPrompt(SLOT.main, text, extension_prompt_types.IN_CHAT, depth, true, extension_prompt_roles.SYSTEM);
        setExtensionPrompt(SLOT.threads, '', extension_prompt_types.IN_CHAT, 0, false, extension_prompt_roles.SYSTEM);
        setExtensionPrompt(SLOT.interludes, '', extension_prompt_types.IN_CHAT, 0, false, extension_prompt_roles.SYSTEM);

        // ★ 0.27.11：契约**按幕给示例** —— 间章时段不该再把主线那几条命令摆在模型面前。
        // ★ 0.35.0：把「这一轮那一拍」和「谁来写变量」一起交给契约块 ——
        //   契约是唯一到得了**额外变量模型**的通道（见 landingByExtraModel 的注释）。
        const coopTurn = coop?.turnContext();
        const coopContract = coop?.variableContract(coopTurn) || '';
        const coopInjection = coop?.injection(coopTurn) || '';
        const strengthenOutline = s.strengthenOutline === true;
        const root = rootOf();
        const main = mainOf(root);
        const mainBeats = beatsOf(main);
        const mainBeat = currentBeat(main);
        const chapterClosing = strengthenOutline && currentMode() === 'main'
            && mainBeats.length > 0 && mainBeat > mainBeats.length;
        const mainContract = !s.onlyCoop && s.injectContract
            ? substitute(renderContractSection({
                banUserAction: settings().banUserAction !== false,
                mode: currentMode(),
                beat: currentBeatLine(),
                subdivParent: typeof currentSubdivParent === 'function' ? currentSubdivParent() : '',
                landingBy: landingByExtraModel() ? 'extra' : '',
                hasCoop: !!coopContract,
                hasCoopDirectorReport: coopTurn?.requiresDirectorReport,
                strengthenOutline,
                anchor: strengthenOutline ? currentAnchor(main) : '',
                chapterClosing,
            }).join('\n'))
            : '';
        const contract = [mainContract, coopContract].filter(Boolean).join('\n\n');
        setExtensionPrompt(SLOT.contract, contract, extension_prompt_types.IN_CHAT, depth, false, extension_prompt_roles.SYSTEM);

        setExtensionPrompt(SLOT.coop, coopInjection, extension_prompt_types.IN_CHAT, depth, false, extension_prompt_roles.SYSTEM);
        if (panel && !panel.hidden) renderDiagnostics(text, contract);
    } catch (error) {
        console.debug('[故事导演] 主提示词注入失败', error);
    }
}

function renderDiagnostics(text = null, contract = null) {
    const s = settings();
    const root = rootOf();
    const ns = namespaceOf(root);
    const main = mainOf(root);
    const beats = beatsOf(main);
    const beat = currentBeat(main);
    const node = panel?.querySelector('.sd-status');
    if (node) {
        node.textContent = [
            `主线：${String(unwrap(main[MAIN_TITLE]) ?? '').trim() || '未开篇'}${beats.length ? `　第 ${beat}/${beats.length} 拍` : ''}`,
            `支线：${liveThreads().length} 条在演／共 ${threadsState().length} 条`,
            `插曲：${interludesState().filter(interludePending).length} 条待演／共 ${interludesState().length} 条`,
            `MVU：${mvu() ? '可用' : '未加载'}`,
            `变量自管：${interceptionReady ? '已接上' : '未接上'}`,
            `挡下拍号回退：${beatOrderSkipsRead()} 次`,
            `生成闸门：${storyGenerating ? '进行中' : (isPending(`epic:${chatKey()}`) ? '定篇章排队中' : '空闲')}${failedKeys.size ? `　退避中 ${failedKeys.size} 项` : ''}`,
            `命名空间：${namespaceReport(ns)}`,
            `世界书：${isGlobalBookEnabled(PLUGIN_WORLD) ? '已挂载' : '未挂载'}`,
            // 自带世界书的版本状态（这一行是给「要不要手动更新一下」用的）
            (() => {
                // ⚠ 导入的名字是 world_info（下划线）。且它可能还没加载 → 全程可选链。
                const installed = world_info?.[PLUGIN_WORLD]?.srVersion ? String(world_info[PLUGIN_WORLD].srVersion) : '';
                const bundled = String(BUNDLED_WORLD_VERSION || '(未读)');
                if (!installed) return `世界书版本：酒馆里那本没有版本标记（很旧）· 自带 ${bundled}`;
                if (installed === bundled) return `世界书版本：${installed}（最新）`;
                return `世界书版本：酒馆 ${installed} · 自带 ${bundled} ⚠ 需要更新（点「安装／重装」或开着自动更新）`;
            })(),
            `神谕接口：${(() => { const r = oracleCompatReport(); return r.fatal ? `不可用（${r.missing[0] || '未知'}）` : (r.ok ? '齐全' : `缺 ${r.missing.length} 项可选能力`); })()}`,
            `导演：${s.autoDirector ? '自动推进中' : '已暂停'}`,
            `存储模式：${s.globalStory ? '全局共享（跨卡共用）' : '按聊天独立'}`,
            `变量回填：${landingByExtraModel() ? '额外模型解析' : '随正文输出'}`,
            `本聊天切片：${s.chatSliceKey || '未就绪'}`,
        ].join('　');
    }
    const preview = panel?.querySelector('.sd-inject-preview');
    if (preview) preview.textContent = text ?? buildInjection() ?? '（当前没有注入内容）';
    const contractNode = panel?.querySelector('.sd-contract-preview');
    if (contractNode) {
        contractNode.textContent = contract
            ?? (settings().injectContract
                ? renderContractSection({
                    banUserAction: settings().banUserAction !== false,
                    mode: currentMode(),
                    beat: currentBeatLine(),
                    subdivParent: currentSubdivParent(),
                    landingBy: landingByExtraModel() ? 'extra' : '',
                    strengthenOutline: settings().strengthenOutline === true,
                    anchor: settings().strengthenOutline === true ? currentAnchor(main) : '',
                }).join('\n')
                : '（变量契约注入已关）');
    }
}

// 阶段七：状态块剥离

// updateMessageBlock only formats HTML. The helper needs MESSAGE_UPDATED to rebuild HTML-code iframes.
const refreshCleanedMessage = createMessageRefreshQueue({
    getMessages: () => chat,
    getScope: chatKey,
    render: (messageId, message) => updateMessageBlock(messageId, message),
    notify: (messageId) => eventSource.emit(event_types.MESSAGE_UPDATED || 'message_updated', messageId),
    onError: (error) => console.debug('[故事导演] 刷新清理后的消息失败', error),
});

/** 模型有时会把注入的状态块抄进正文：确定性剥离（只动我们自己那个标签）。 */
function stripStatusEcho(messageId, { harvest = true } = {}) {
    try {
        // ★ 0.36.1：**先收割审查标签**（放在「没有状态标签就 return」之前）——
        //   message_received 那两条路是直接调本函数的，挂在外层那条上会漏。
        if (harvest) harvestReviewTag(messageId);
        const msg = chat?.[messageId];
        if (!isDirectorReply(msg) || typeof msg.mes !== 'string') return false;
        const before = msg.mes;
        if (!before.includes(STATUS_TAG)) return false;
        let after = before.replace(new RegExp(`<${STATUS_TAG}>[\\s\\S]*?<\\/${STATUS_TAG}>`, 'gi'), '');
        const stray = after.search(new RegExp(`<${STATUS_TAG}>`, 'i'));
        if (stray >= 0) after = after.slice(0, stray);
        after = after.replace(new RegExp(`<\\/?${STATUS_TAG}>`, 'gi'), '').replace(/\n{3,}/g, '\n\n').trimEnd();
        if (after === before) return false;
        msg.mes = after;
        refreshCleanedMessage(messageId);
        try { saveChatDebounced(); } catch { /* ignore */ }
        console.debug(`[故事导演] 已从第 ${messageId} 楼剥掉被误输出的导演状态块（-${before.length - after.length} 字符）`);
        return true;
    } catch (error) {
        console.debug('[故事导演] 剥离状态块失败', error);
        return false;
    }
}

/**
 * ★ 0.36.0：**从正文里收割「合理性审查」**。
 *
 * 判断类字段（这一拍演不演得出来）**只有写正文的模型判断得了** —— 变量模型只看到成品。
 * 而「额外模型解析」模式下，正文写的 \`_.set\` 会被 MVU 丢掉，所以它改走纯文本标签。
 *
 * ★ 0.38.4（用户点名）：**让它把推理输出出来再给结论** ——
 *   \`<故事导演自检>① 演得出来吗：… ② 有没有该等 {{user}} 自己动的：… ③ 结论：通过</故事导演自检>\`
 *   为什么非这样不可：只让它「心里过一遍」时，它跳没跳过判断、是不是硬演完再补一句结论，
 *   插件都无从知道；写成块之后**先推理、后结论**，顺序摆在那儿，跳不过去，而且面板可查。
 *   旧的两行标签（\`<故事导演审查>\` / \`<故事导演审查说明>\`）照旧认 —— 老 prompt / 老习惯不至于报废。
 *
 * 这一块读进 \`run.reviewFromReply\`（心跳里的 handleBeatReview 优先用它），
 * 并把块从消息里剥掉 —— 读者不该看到它们。
 *
 * @returns {boolean} 这一楼有没有报出一档有效结论
 */
function harvestReviewTag(messageId) {
    try {
        const msg = chat?.[messageId];
        if (!isDirectorReply(msg) || typeof msg.mes !== 'string') return false;
        const before = msg.mes;
        const hasSelfCheck = before.includes(SELF_CHECK_TAG);
        if (!hasSelfCheck && !before.includes(REVIEW_TAG) && !before.includes(REVIEW_NOTE_TAG)) return false;

        // ★ 0.38.6：**两种写法都认**。用户那一楼它写成了 HTML 注释
        //   （`<!-- 故事导演自检 … -->`）—— 旧代码只认 `<故事导演自检>…`，于是那一轮的结论**根本没读到**，
        //   该按住的没按住，而注释还留在正文里被读者看见。模型不听话是常态，插件得两头接住。
        const selfMatch = before.match(new RegExp(
            `<${SELF_CHECK_TAG}>([\\s\\S]*?)<\\/${SELF_CHECK_TAG}>` + `|<!--\\s*${SELF_CHECK_TAG}\\s*([\\s\\S]*?)-->`, 'i'));
        const selfBlock = selfMatch ? (selfMatch[1] ?? selfMatch[2] ?? '') : '';
        const fullThinking = String(selfBlock || '').replace(/\s+/g, ' ').trim();
        const thinking = fullThinking.slice(0, 300);
        // 结论：自检块里最后那行「③ 结论：…」为准；读不出来再退回旧标签。
        let state = '';
        if (fullThinking) {
            const tail = [...fullThinking.matchAll(/结论\s*[:：]/g)].at(-1);
            const where = tail ? fullThinking.slice(tail.index + tail[0].length) : fullThinking;
            state = REVIEW_STATES.find((item) => where.includes(item)) || '';
        }
        const legacyVerdict = (before.match(new RegExp(`<${REVIEW_TAG}>([\\s\\S]*?)<\\/${REVIEW_TAG}>`, 'i')) || [])[1];
        const legacyNote = (before.match(new RegExp(`<${REVIEW_NOTE_TAG}>([\\s\\S]*?)<\\/${REVIEW_NOTE_TAG}>`, 'i')) || [])[1];
        if (!REVIEW_STATES.includes(state)) state = String(legacyVerdict || '').trim();
        const known = REVIEW_STATES.includes(state);

        const s = settings();
        // 自检原文留一份给面板（「它到底判断了没」是这套机制唯一的可查凭据）
        if (thinking && s.run.reviewThinking !== thinking) { s.run.reviewThinking = thinking; save(); }
        if (selfBlock && s.strengthenOutline === true && currentMode() === 'main') {
            const main = mainState();
            const anchor = currentAnchor(main);
            const receipt = parseOutlineReceipt(selfBlock, anchor);
            s.run.outlineReceipt = {
                ...receipt,
                anchor,
                beat: currentBeat(main),
                chapterTitle: String(unwrap(main[MAIN_TITLE]) ?? '').trim(),
                at: aiMessageCount(),
            };
            if (receipt.valid) s.run.outlineHold = '';
            save();
        }
        if (known) {
            // ★ 结论是「通过」是**例行**（现在每轮都会有一份自检）—— 别往控制台刷（0.38.1 的纪律）。
            const note = String(thinking || legacyNote || '').replace(/\s+/g, ' ').trim().slice(0, 200);
            s.run.reviewFromReply = {
                state,
                note,
                thinking,
                chapterId: currentChapterId(),
                at: aiMessageCount(),
            };
            save();
            if (state !== REVIEW_PASS) {
                console.info(`[故事导演] 正文模型自检报了「${state}」${note ? `（${note.slice(0, 40)}…）` : ''}`);
            }
        }

        // 剥掉：整块（含闭合）先削，再从**残留标签**起处理。
        let cleaned = before
            .replace(new RegExp(`<${SELF_CHECK_TAG}>[\\s\\S]*?<\\/${SELF_CHECK_TAG}>`, 'gi'), '')
            // ★ 0.38.6：注释式那一份也要整块削掉。⚠ 只削**我们自己那条** ——
            //   卡片预设里本来就有 `<!-- begin_of_Subtext_think -->` 这类注释，不能一并误伤。
            .replace(new RegExp(`<!--\\s*${SELF_CHECK_TAG}[\\s\\S]*?-->`, 'gi'), '')
            .replace(new RegExp(`<${REVIEW_TAG}>[\\s\\S]*?<\\/${REVIEW_TAG}>`, 'gi'), '')
            .replace(new RegExp(`<${REVIEW_NOTE_TAG}>[\\s\\S]*?<\\/${REVIEW_NOTE_TAG}>`, 'gi'), '');
        // ★ 0.38.5：自检块搬到了**回复最开头**（用户点破的：写在正文后面等于事后补签 ——
        //   正文都生成完了，判断还有什么用）。于是「没闭合就从这儿全砍」这条老纪律**不能照用**：
        //   块在开头时那样会把整篇正文连坐吃掉。改成按位置判断：
        //     · 标签后面还有**正文开头标志**（`### 正文` / `<content>`）→ 砍到那个标志为止（正文留下）；
        //     · 没有标志、但标签在**前半段**（块在开头）→ 砍到第一个空行（块与正文之间那道缝）；
        //     · 其余（块在末尾，或认不出来）→ 照旧全砍：标签之后本来就不该有正文。
        //   ★ 0.38.6：残留检测也认注释式写法（`<!-- 故事导演自检` 没闭合）。
        for (const tag of [SELF_CHECK_TAG, REVIEW_TAG, REVIEW_NOTE_TAG]) {
            const stray = cleaned.search(new RegExp(`<\\/?${tag}|<!--\\s*${tag}`, 'i'));
            if (stray < 0) continue;
            const rest = cleaned.slice(stray);
            const storyAt = rest.search(/###\s*正文|<content>/);
            if (storyAt > 0) cleaned = cleaned.slice(0, stray) + rest.slice(storyAt);
            else if (stray < cleaned.length * 0.5) {
                const gap = rest.search(/\n\s*\n/);
                cleaned = gap >= 0 ? cleaned.slice(0, stray) + rest.slice(gap) : cleaned.slice(0, stray);
            } else cleaned = cleaned.slice(0, stray);
        }
        cleaned = cleaned.replace(/\n{3,}/g, '\n\n').trimEnd();
        if (cleaned !== before) {
            msg.mes = cleaned;
            refreshCleanedMessage(messageId);
            try { saveChatDebounced(); } catch { /* ignore */ }
            console.debug(`[故事导演] 已从第 ${messageId} 楼剥掉审查标签（-${before.length - cleaned.length} 字符）`);
        }
        return known;
    } catch (error) {
        console.debug('[故事导演] 收割审查标签失败', error);
        return false;
    }
}

function cleanupStatusEchoInChat({ notify = true } = {}) {
    let cleaned = 0;
    try {
        for (let i = 0; i < chat.length; i++) {
            const m = chat[i];
            if (!m || m.is_user || m.is_system || typeof m.mes !== 'string') continue;
            if (!m.mes.includes(STATUS_TAG)) continue;
            if (stripStatusEcho(i)) cleaned++;
        }
    } catch (error) {
        console.debug('[故事导演] 清理历史状态块失败', error);
    }
    if (cleaned && notify) toast(`已清理 ${cleaned} 条回复里被误输出的导演状态块。`, 'success');
    return cleaned;
}

// 阶段八：给神谕的上下文与提示词

/** 给神谕的设定：我们自己的世界书（规则）+ 可选的角色卡世界书 + 最近对话 + 当前变量 + 神谕自己的引导。 */
/**
 * 给神谕的「当前剧情状态」。
 *
 * ⚠ 这里以前是 `JSON.stringify(整个 故事导演 命名空间)` —— 设计**一章**却把全部家当发过去：
 *   篇章的全部走向与伏笔、整章的拍列表、章节史、全部支线、全部插曲，全是嵌套 JSON。
 *   浪费上下文，还把模型的注意力摊薄。
 *
 * 现在按任务裁剪：
 *   · `chapter`：只给**当前这一章**（含聚焦到哪一拍、这一章要埋的伏笔）+ 章节史压缩成「章名（目标）」一行；
 *   · 其它（篇章 / 支线 / 插曲 / 间章）：保持原来的口袋，但同样把章节史压成一行。
 */
function focusedStateBlock(task, { replacingEpic = false, regenerate = false, keep = 0, epicMode = '', preserveCurrent = false } = {}) {
    const s = settings();
    const root = rootOf();
    const lines = [];
    const isChapter = task === 'chapter';
    const isSubdiv = task === 'subdiv' || task === 'subdiv_batch';

    // ── 篇章：这一册是什么故事、写了几章、**这一章该是什么**、还没兑现的伏笔 ──
    const epic = epicOf(root);
    if (epicStarted(epic)) {
        const title = String(unwrap(epic[EP.title]) ?? '').trim();
        const line = String(unwrap(epic[EP.line]) ?? '').trim();
        const ledger = String(unwrap(epic[EP.ledger]) ?? '').trim();
        const hooks = epicHooks(epic);
        const chapters = epicChapters(epic);
        const written = epicChapter(epic);
        const climax = epicClimax(epic);

        // ★ 0.27.8（用户提的）：**已归档的篇章不再作为「这一册的章内容」参与组装**。
        //   「归档」的判据是它已经在上一部名单里（演完了就会被记进去，见 archiveFinishedEpic）。
        //   这里只留一句极短的交代 —— 足够让模型知道「上一部收场了、正在定新的一部」，
        //   而不是继续拿那张章表往下推。想避开旧剧情的重复，由 antiRepeatBlock 负责。
        if (!replacingEpic && epicMode !== 'extend' && epicIsArchived(epic)) {
            lines.push(`【篇章】上一部${title ? `《${title}》` : ''}已经**演义完了**（章表已写满）—— 不要照它的章表继续排。`);
            if (ledger) lines.push(`既成事实：${ledger}`);
            lines.push('');
        } else {
        // ★★ 换新的一部时**绝不能把旧章表当"这一册的章内容"发过去**（补事故）：
        //    以前不管什么任务都把整张章表发下去，于是「重新生成章纲」拿到的就是
        //    「这是你这一册的四章」+「再给我排一次」—— 模型最省力的做法就是把它重抄一遍。
        //    真事故：重新生成出来的四章和上一版几乎一字不差。
        //    现在旧章表改由「防重复」块以**要避开的东西**的身份出现（见 antiRepeatBlock）。
        if (replacingEpic) {
            const isUnplayedDraft = written === 0 && !epicIsArchived(epic);
            if (isUnplayedDraft) {
                lines.push(`【篇章】上一版草稿${title ? `《${title}》` : ''}尚未在正文中演过，现已作废重定。`);
                lines.push('请直接以「近期对话」的真实处境和用户要求为起点重新设计；**不要**把废稿当成已发生的历史，也**不要**因为避开废稿而丢弃近期对话里原本真实的约定与人物。');
                lines.push('');
                if (ledger) lines.push(`参考前序事实（注：若其中含废稿对关系阶段的拔高定性，一律以「近期对话」和用户说明的真实阶段为准）：${ledger}`);
                // 关键：未演废稿产出的 hooks 不再注入，避免污染新一版
            } else {
                lines.push(`【篇章】本次是**接续前史开启新的一部**：上一部${title ? `《${title}》` : ''}已翻篇（其旧章表见下方「防重复」，不要重演或换皮）。`);
                lines.push('核心命题 / 章表 / 大高潮请重新规划，但**前文已出场的人物、关系进度与未结余波应当自然承接**。');
                lines.push('');
                if (ledger) lines.push(`既成事实：${ledger}`);
                if (hooks.length) lines.push(`**还没兑现的伏笔**（仅限正文已埋下的线头；顺路优先接住，如与本轮新方向无关可暂缓，不必强塞）：${hooks.join('；')}`);
            }
            lines.push('');
            return `=== 当前 ${NS} 状态（已按本次任务裁剪：只给相关的那些）===\n${lines.join('\n')}`;
        }

        if (isSubdiv) {
            // 细分只需聚焦当下这一拍：仅保留篇章名与既成事实作背景参考，避免整张章表/大高潮把用户的细分要求与朱批压死
            lines.push(`【篇章背景】${title ? `《${title}》` : ''}${line ? `（${line}）` : ''}`);
            if (ledger) lines.push(`既成事实：${ledger}`);
            lines.push('');
        } else {
        lines.push(`【篇章】${title ? `《${title}》` : ''}${chapters.length ? `　共 ${chapters.length} 章，已写到第 ${written} 章` : ''}`);
        if (line) lines.push(`在争什么：${line}`);
        if (climax) lines.push(`大高潮：${climax}`);
        if (chapters.length) {
            // 写章节时**必须标明「这一章」**：神谕要细化的就是 ▶ 那一条，别去写别的章
            lines.push(`章内容（一条一章；内部写法沿用对应字段规则。${isChapter ? '**你要细化的只有 ▶ 那一条**（若用户的要求或朱批另有指定，一律以用户为准，允许偏离原章表）' : '整册的样子'}）：`);
            for (let i = 0; i < chapters.length; i++) {
                const mark = i + 1 <= written ? '✔' : (i + 1 === written + 1 ? '▶' : '·');
                lines.push(`　${mark} 第 ${i + 1} 章：${chapters[i]}`);
            }
            if (isChapter && written + 1 > chapters.length) lines.push('　（章表已经写完了 —— 这一册该收尾了。）');
        }
        if (hooks.length) lines.push(`**还没兑现的伏笔**（要埋就得与它们同源，不要另起炉灶）：${hooks.join('；')}`);
        if (ledger) lines.push(`既成事实：${ledger}`);
        lines.push('');
        }
        }
    }

    // ── 主线：写章节时**只给当前这一章** ──
    const main = mainOf(root);
    const beats = beatsOf(main);
    const title = String(unwrap(main[MAIN_TITLE]) ?? '').trim();
    if (title || beats.length) {
        const current = currentBeat(main);
        const prevFinished = isChapter && beats.length > 0 && current > beats.length;
        const redo = isChapter && !prevFinished && regenerate && !(keep > 0);
        lines.push(prevFinished
            ? '【刚演完的上一章】（已全部演完，不要重演；新的一章必须直接接在它末尾留下的现场之后）'
            : (redo
                ? '【当前这一章】（推倒重设：仅作废旧参考，不可沿用站不住的开场）'
                : '【当前这一章】（只为它设计，不要动别的章）'));
        if (title) lines.push(`章名：${title}`);
        const arc = String(unwrap(main[MAIN_ARC]) ?? '').trim();
        const scope = String(unwrap(main[MAIN_SCOPE]) ?? '').trim();
        const goal = String(unwrap(main[MAIN_GOAL]) ?? '').trim();
        if (arc) lines.push(`分卷：${arc}`);
        if (scope) lines.push(`范围：${scope}`);
        if (goal) lines.push(`章目标：${goal}`);
        if (beats.length) {
            if (prevFinished) {
                lines.push(`拍（已全部演完）：${beats.map((b) => `·${b}`).join('　')}`);
                lines.push('（上一章已经演完；请先对照「近期对话」最后一幕的现场，承接它留下的时空与余波开启新章。）');
            } else if (redo) {
                lines.push(`拍（已作废旧版，仅避坑参考）：${beats.map((b) => `·${b}`).join('　')}`);
            } else {
                lines.push(`拍（▶ = 正在演）：${beats.map((b, i) => `${i + 1 === current ? '▶' : '·'}${b}`).join('　')}`);
                lines.push(preserveCurrent && keep >= current
                    ? `已经演到第 ${current} 拍（前 ${Math.round(keep)} 拍含当前正在演的第 ${current} 拍全部保留不动，只调整第 ${Math.round(keep) + 1} 拍起的后续收尾）。`
                    : `已经演到第 ${current} 拍（**前面的不要再重演**）。`);
            }
        }
        lines.push('');
    }

    // ── 章节史：压缩成「章名（目标）」一行（原来是把每章的嵌套对象全发过去）──
    const history = completedMainTitles(root);
    if (history.length) lines.push(`【走过的章】${history.join(' → ')}`);
    const goals = completedChapterGoals(root);
    if (goals.length) lines.push(`各章目标：${goals.join('；')}`);

    // ── 在演的支线 / 插曲：只列名字与目标，别抢戏即可 ──
    const threads = liveThreads().slice(0, Math.max(0, Math.round(toNumber(s.maxThreads, 2))));
    if (threads.length) {
        lines.push(`【在演的支线】${threads.map((item) => {
            const t = String(unwrap(item[THREAD_FIELDS.title]) ?? item.id).trim();
            const g = String(unwrap(item[THREAD_FIELDS.goal]) ?? '').trim();
            return g ? `${t}（${g}）` : t;
        }).join('；')}`);
    }
    const sides = interludesState().filter(interludePending).slice(0, Math.max(0, Math.round(toNumber(s.maxInterludes, 1))));
    if (sides.length) {
        lines.push(`【待演的插曲】${sides.map((item) => String(unwrap(item[INTERLUDE_FIELDS.title]) ?? item.id)).join('；')}`);
    }

    return `=== 当前 ${NS} 状态（已按本次任务裁剪：只给相关的那些）===\n${lines.join('\n')}`;
}

/**
 * ★ 0.60.4（用户提的）：按设定里的上限裁一段文本，**上限 0 / 留空 = 一点都不裁**。
 * 「我保证窗口够，那就不用裁」—— 这条就是给它留的开关。
 *
 * @param {string} value 文本
 * @param {number|string} limit 字符上限（≤0 或非数字 = 不限）
 * @param {'head'|'tail'} [kind] head = 保留首尾挖中间（世界书）；tail = 砍最早的（对话，见 capTextTail）
 */
function capped(value, limit, kind = 'head') {
    const n = Math.round(toNumber(limit, 0));
    if (!Number.isFinite(n) || n <= 0) return String(value ?? '');
    return kind === 'tail' ? capTextTail(value, n) : capText(value, n);
}

async function collectContextBlocks(task = 'chapter', taskOpts = {}) {
    const s = settings();
    const blocks = [];

    // ① 我们自己的世界书里**面向剧情**的条目。
    //   ⚠ 0.21.0 起，这本世界书只剩**变量机制**的条目（`[mvu_update]` 变量契约 / 快照 / 输出格式、
    //     `[InitVar]` 初始化）。它们全是**写给叙事者的**（「你不需要自己设计剧情走向，照计划演就行」），
    //     把它当「设计规则来源」喂给篇章设计师，等于一边说「你是设计师」一边说「你不用设计」。
    //     所以这里按标签过滤掉它们：今天过滤完是空的 → 整块不发；以后真加了剧情条目也照样能收到。
    //     固定通则和按任务选取的字段写法由系统提示词提供，不在用户上下文中重复发送。
    try {
        const ours = await readOurWorldbookEntries();
        const plot = ours.filter((entry) => !/\[mvu_update\]|\[InitVar\]|\[coop_(?:design|forms|rank_)|\[sd_(?:prompt_|field_|return_)/i.test(String(entry?.comment ?? entry?.name ?? '')));
        const digest = worldbookDigest(plot);
        if (digest) blocks.push(`=== 本插件自带世界书「${PLUGIN_WORLD}」里面向剧情的条目 ===\n${capped(digest, s.ownBookLimit, 'head')}`);
    } catch (error) {
        console.debug('[故事导演] 读取自己的世界书失败', error);
    }

    // ② 角色卡 / 别的世界书里的设定（交给神谕自己的 buildWorldInfo，按它的扫描规则取激活条目）
    //   ⚠ 接口契约：`context.buildWorldInfo(opts)` 是 **async，返回字符串**（不是对象）。
    //     以前这里按 `picked?.text` 读，于是恒为空 —— 用户的设定被静默漏掉，生成质量莫名其妙变差。
    const mode = ORACLE_WORLDINFO_MODES[s.oracleWorldInfo] ? s.oracleWorldInfo : 'char';
    if (mode !== 'off') {
        try {
            const api = window.StoryOracleAPI?.context;
            if (typeof api?.buildWorldInfo === 'function') {
                const picked = await api.buildWorldInfo({ forceMode: ORACLE_WORLDINFO_MODES[mode].forceMode, excludeBooks: [PLUGIN_WORLD] });
                const text = typeof picked === 'string' ? picked : String(picked ?? '');
                if (text.trim()) {
                    // ★ 0.32.1：40k 的世界书 dump 里混着 MVU 的 EJS 模板 —— 设计师用不上，还白占体积。
                    const cleaned = stripScriptChunks(text);
                    if (cleaned.dropped) {
                        console.debug(`[故事导演] 世界书里有 ${cleaned.dropped} 段是模板 / 脚本（MVU 之类），已从设计提示词里剔掉。`);
                    }
                    const body = cleaned.text.trim() ? cleaned.text : text;
                    const wiNote = task === 'epic'
                        ? '；作为背景事实、人设性格与关系阶梯约束，其中面向单轮正文/战斗骰子/强制绝境的跑团机制不要套用到大纲结构'
                        : task === 'chapter'
                            ? '；作为背景事实、世界规则、日常习俗与人设约束，其中面向单轮正文/战斗骰子/强制绝境的跑团机制不要套用到节拍结构；只含当前真正激活的条目'
                            : '；只含当前真正激活的条目';
                    blocks.push(`=== 世界书 / 设定（${ORACLE_WORLDINFO_MODES[mode].label}${wiNote}）===\n${capped(body, s.worldInfoLimit, 'head')}`);
                }
                else oracleCaps.worldInfo = false;
            } else {
                oracleCaps.worldInfo = false;
            }
        } catch (error) {
            console.debug('[故事导演] 取世界书设定失败', error);
            oracleCaps.worldInfo = false;
        }
    }

    // ③ 最近对话（裸调用通道下唯一的现场信息来源）
    if (s.storyTranscript) {
        try {
            const api = window.StoryOracleAPI?.context;
            const ctx = api?.getContext?.();
            if (ctx && typeof api.buildTranscript === 'function') {
                oracleCaps.transcript = true;
                const transcript = api.buildTranscript(ctx, {});
                // ★ 0.60.3：对话是旧→新接起来的，超了要**砍最早的那几楼**，不能挖中间
                //   （挖中间 = 模型只看到很早的几楼 + 最后一楼，中间发生过什么完全不知道）。
                // ★ 0.60.4：上限填 0 / 留空 = **一点都不砍**（窗口够大的人不用管它）。
                const transcriptTitle = task === 'epic'
                    ? '=== 近期对话（最高优先级的现实起点：请重点锚定最后一幕的时空、在场人物、未完约定、余波线头与当前关系真实阶段，新篇章第 1 章必须直接接在这里之后）==='
                    : task === 'chapter'
                        ? '=== 近期对话（最高优先级的现实起点：请先锚定最后一幕的时间、地点、在场人物、未完约定与余波，新拍第 1 拍必须紧接在这里之后）==='
                        : '=== 近期对话 ===';
                if (transcript) blocks.push(`${transcriptTitle}\n${capped(transcript, s.transcriptLimit, 'tail')}`);
            }
        } catch (error) {
            console.debug('[故事导演] 取近期对话失败', error);
        }
    }

    // ④ 当前剧情状态（**按任务裁剪**：写章节时只给当前这一章，不再整包发命名空间）
    try {
        const focused = focusedStateBlock(task, taskOpts);
        if (focused) blocks.push(focused);
    } catch (error) {
        console.debug('[故事导演] 组装剧情状态失败，退回整包变量', error);
        const ns = namespaceOf();
        if (ns) blocks.push(`=== 当前 ${NS} 变量 ===\n${JSON.stringify(unwrapDeep(ns), null, 2)}`);
    }

    // ⑤ 故事神谕自己的引导（如果有）：新设计要与它兼容，不要互相顶牛
    try {
        const guidance = window.StoryOracleAPI?.guidance?.getActive?.();
        if (guidance?.directive) blocks.push('=== 故事神谕当前的主线引导（你的设计要与它兼容，不要互相顶牛）===\n' + guidance.directive);
    } catch { /* 快照口不可用就算了 */ }
    if (oracleCaps.present && !oracleCaps.guidance) probeOracleCaps();

    return blocks;
}

/**
 * 用户钉住的要求里，该带进**这次任务**的那一份。
 *   · epic  → 钉住的篇章要求
 *   · 其它  → 钉住的章节要求（章节要求只对「设计这一章」有意义）
 *
 * ⚠ 章节要求会在**章名变化时自动清掉**（见 syncChapterPin）：用户写的是「这一章别摊牌」，
 *   下一章不该继续背这个包袱。
 */
function pinnedAskText(task) {
    const s = settings();
    if (task === 'epic') return String(s.run.epicPin || '').trim();
    // ★ 0.33.0：支线 / 插曲各有自己的那份 —— 以前 task='thread' 会掉到下面拿走**章节**的要求。
    if (task === 'thread') return String(s.run.threadPin || '').trim();
    if (task === 'side') return String(s.run.interludePin || '').trim();
    // ★ 0.50.0：间章单独一份钉子（跟这一段间章走，见 syncGapPin）。
    if (task === 'interlude') { syncGapPin(); return String(s.run.gapPin || '').trim(); }
    // ★ 0.51.0：细分是「这一拍」的一次性拆解 —— 没有钉住的要求（钉子按章走，与它无关）。
    if (task === 'subdiv') return '';
    syncChapterPin();
    return String(s.run.chapterPin || '').trim();
}

/** 用户钉住的风味开关（微澜日常 / 绯慕模式），生命周期与对应文本钉完全同步。 */
function pinnedStyleFlags(task) {
    const s = settings();
    if (task === 'epic') return normalizeStyleFlags(s.run.epicStylePin);
    if (task === 'thread') return normalizeStyleFlags(s.run.threadStylePin);
    if (task === 'side') return normalizeStyleFlags(s.run.interludeStylePin);
    if (task === 'interlude') { syncGapPin(); return normalizeStyleFlags(s.run.gapStylePin); }
    if (task === 'subdiv') return normalizeStyleFlags(null);
    syncChapterPin();
    return normalizeStyleFlags(s.run.chapterStylePin);
}

/** 间章换了（标题变了）→ 自动清掉上一段间章钉住的要求与风味开关（并保存）。 */
function syncGapPin() {
    const s = settings();
    if (!s.run.gapPin && !hasStyleFlags(s.run.gapStylePin)) return false;
    // 正等着生成那一段（弹窗刚钉下的）—— 这会儿标题还没变，不该清。
    if (s.run.gapPinPending) return false;
    const title = String(unwrap(interludeChapterOf(rootOf())[IL.title]) ?? '').trim();
    if (s.run.gapPinFor === title) return false;
    s.run.gapPin = '';
    s.run.gapStylePin = null;
    s.run.gapPinFor = '';
    save();
    console.info('[故事导演] 间章换了，已清掉上一段间章钉住的要求。');
    return true;
}

/** 章名变了 → 自动清掉上一章钉住的要求与风味开关（并保存）。 */
function syncChapterPin() {
    const s = settings();
    if (!s.run.chapterPin && !hasStyleFlags(s.run.chapterStylePin)) return false;
    const title = String(unwrap(mainState()[MAIN_TITLE]) ?? '').trim();
    if (s.run.chapterPinFor === title) return false;
    s.run.chapterPin = '';
    s.run.chapterStylePin = null;
    s.run.chapterPinFor = '';
    save();
    console.info('[故事导演] 章名变了，已清掉上一章钉住的要求。');
    return true;
}

/** 这一份要求（文字 + 可选风味开关）该钉到哪一层。 */
function pinAsk({ task = 'chapter', ask = '', style = null } = {}) {
    const s = settings();
    const text = String(ask || '').trim();
    const normStyle = hasStyleFlags(style) ? normalizeStyleFlags(style) : null;
    if (!text && !normStyle) return false;
    if (task === 'epic') {
        s.run.epicPin = text;
        s.run.epicStylePin = normStyle;
    } else if (task === 'thread') {
        s.run.threadPin = text;
        s.run.threadStylePin = normStyle;
    } else if (task === 'side') {
        s.run.interludePin = text;
        s.run.interludeStylePin = normStyle;
    } else if (task === 'interlude') {
        // ★ 0.50.0：间章的钉子跟「这一段间章」走，标题变了自动失效。
        //   pending = 还没生成出那一段；生成成功后由 applyInterludeChapter 把 gapPinFor 换成新标题。
        s.run.gapPin = text;
        s.run.gapStylePin = normStyle;
        s.run.gapPinFor = String(unwrap(interludeChapterOf(rootOf())[IL.title]) ?? '').trim();
        s.run.gapPinPending = true;
    } else {
        s.run.chapterPin = text;
        s.run.chapterStylePin = normStyle;
        s.run.chapterPinFor = String(unwrap(mainState()[MAIN_TITLE]) ?? '').trim();
    }
    save();
    return true;
}

/** 清掉钉住的要求与风味开关。task 不传就全部清掉。 */
function clearPin(task = '') {
    const s = settings();
    let changed = false;
    // ★ 0.33.0：四层各有各的钉子；0.73.0：风味开关随同一层钉子同步清理；不传 task = 全清。
    if (!task || task === 'epic') {
        if (s.run.epicPin || s.run.epicStylePin) { s.run.epicPin = ''; s.run.epicStylePin = null; changed = true; }
    }
    if (!task || task === 'thread') {
        if (s.run.threadPin || s.run.threadStylePin) { s.run.threadPin = ''; s.run.threadStylePin = null; changed = true; }
    }
    if (!task || task === 'side') {
        if (s.run.interludePin || s.run.interludeStylePin) { s.run.interludePin = ''; s.run.interludeStylePin = null; changed = true; }
    }
    if (!task || task === 'interlude') {
        if (s.run.gapPin || s.run.gapStylePin) { s.run.gapPin = ''; s.run.gapStylePin = null; s.run.gapPinFor = ''; changed = true; }
    }
    if (!task || task === 'chapter') {
        if (s.run.chapterPin || s.run.chapterStylePin) { s.run.chapterPin = ''; s.run.chapterStylePin = null; s.run.chapterPinFor = ''; changed = true; }
    }
    if (changed) save();
    return changed;
}

/**
 * 每一章实际达成的目标，形如「章名（目标）」。
 * 给篇章校准用：**这才是长线真正走过的路**（比只看章名强得多）。
 */
function completedChapterGoals(root) {
    const box = isPlainObject(root?.[NS]?.['章节史']) ? root[NS]['章节史'] : null;
    if (!box) return [];
    return Object.keys(box)
        .filter((key) => /^\d+$/.test(key))
        .sort((a, b) => Number(a) - Number(b))
        .map((key) => {
            const item = box[key];
            const title = String(unwrap(isPlainObject(item) ? item[MAIN_TITLE] : item) ?? '').trim();
            const goal = isPlainObject(item) ? String(unwrap(item[MAIN_GOAL]) ?? '').trim() : '';
            if (!title) return '';
            return goal ? `${title}（${goal}）` : title;
        })
        .filter(Boolean);
}

/**
 * 已走过的章 + 已用过的标题：喂给神谕做「不要重复」的硬约束。
 *
 * ★ 换新的一部篇章时（`task === 'epic'`），这里还要带上**上一部讲过的章表** ——
 *   这是补一次真事故：用户点「重新生成章纲」，出来的四章和上一版几乎一字不差。
 *   原因之一就是旧章表被当成「你这一册的章内容」发下去了（模型当然照着抄），
 *   而防重复块里**只有章名标题、没有内容**，模型根本不知道"这套因果已经写过了"。
 *   现在旧章表以「**要避开**的东西」的身份出现在这里。
 */
function antiRepeatBlock(task = '', { replacingEpic = false, epicMode = '' } = {}) {
    const s = settings();
    const root = rootOf();
    const history = completedMainTitles(root);
    const titles = takenTitles(root);
    const lines = [];
    if (history.length) lines.push(`已经走过的章（以下是已演完的历史，新章须接续其后果往下走，不重复演过的情节）：${history.join('、')}`);
    if (titles.length) lines.push(`已经用过的标题（新的标题不要与它们重复或近似）：${titles.join('、')}`);
    if (task === 'epic') {
        const fresh = replacingEpic || epicMode === 'establish';
        let retired = Array.isArray(s.run.retiredEpics) ? s.run.retiredEpics : [];
        if (fresh) {
            const outgoing = epicOf(root);
            const title = String(unwrap(outgoing[EP.title]) ?? '').trim();
            const chapters = epicChapters(outgoing).slice(0, 24);
            const outgoingWritten = epicChapter(outgoing);
            const unplayedDraft = outgoingWritten === 0 && !epicIsArchived(outgoing);
            if (epicStarted(outgoing) && chapters.length) {
                retired = retired.filter((old) => String(old?.title ?? '') !== title
                    || JSON.stringify(old?.chapters) !== JSON.stringify(chapters));
                retired = [...retired, { title, chapters, unplayedDraft }];
            }
            for (const old of retired.slice(-1)) {
                const chapters = Array.isArray(old?.chapters) ? old.chapters : [];
                if (!chapters.length) continue;
                const oldTitle = String(old?.title ?? '').trim() || '（未命名）';
                if (old?.unplayedDraft) {
                    lines.push(`=== 上一版作废草稿《${oldTitle}》（尚未在正文中发生，仅作**避坑参考**）===`);
                    chapters.forEach((text, i) => lines.push(`　第 ${i + 1} 章：${text}`));
                    lines.push('※ 以上草稿未被采用，请结合「朱批」避开它的问题与生硬套路；**切勿**把它当成“已经讲过的历史”，更**不要**因此把近期对话里原本真实的约定、地点与人物一并禁用。');
                } else {
                    // 保留「上一部篇章」字样，兼容现有单测 tests/epic-history.test.js
                    lines.push(`=== 上一部篇章《${oldTitle}》已经讲过的（**新的一部不许重演或换皮**）===`);
                    chapters.forEach((text, i) => lines.push(`　第 ${i + 1} 章：${text}`));
                    lines.push('新的一部**必须换一个核心命题与推进方式**，避免重复上一部的冲突形状与套路；但前文已出场的人物、未了结的余波与既定承诺应当自然沿用，不要刻意切断因果。');
                }
            }
        }
    }
    return lines.length ? `=== 防重复 ===\n${lines.join('\n')}` : '';
}

/**
 * 把一部**已经结束**的篇章记进名单。
 *
 * 两个调用时机，语义不同（`why`）：
 *   · `finished` —— 章表写满了（这一部**演义完了**）。**在最后一章收尾的那一刻就记**，
 *     不再等到「新的一部生成成功」才记 —— 否则新篇章生成失败几次，这一部就永远赖在注入里。
 *     **这是归档**：长期保留，「篇章」页可见。
 *   · `replaced` —— 被换掉 / 废弃的（重新生成章纲、手动换一部）。
 *     **不进归档**，只作为「要避开的东西」短命留几轮（见 pruneDiscardedEpics）。
 *
 * 归档之后：① 它作为「**要避开的东西**」进防重复块；② 在「篇章」页的归档区可见（仅 finished）；
 * ③ 不再作为「这一册的章内容」参与提示词组装（见 focusedStateBlock）。
 *
 * 幂等：同一部（标题 + 章表都一样）只记一次，重试不会把它堆成好几条。只留最近 6 条。
 */
function rememberRetiredEpic(epic, { why = 'replaced' } = {}) {
    const s = settings();
    const chapters = epicChapters(epic).slice(0, 24);
    const entry = {
        title: String(unwrap(epic?.[EP.title]) ?? '').trim(),
        chapters,
        climax: String(unwrap(epic?.[EP.climax]) ?? '').trim(),
        ledger: String(unwrap(epic?.[EP.ledger]) ?? '').trim(),
        hooks: epicHooks(epic).slice(0, 12),
        written: epicChapter(epic),
        why: why === 'finished' ? 'finished' : 'replaced',
        // 未演废稿（被换掉时 written === 0 且还没归档）—— 之后在「防重复」里标成"作废草稿"而不是"已经讲过的"
        ...(why !== 'finished' && epicChapter(epic) === 0 ? { unplayedDraft: true } : {}),
        at: new Date().toISOString(),
        // 废弃条目的寿命按**轮数**算（不看墙钟，与其它节奏同源）；归档的不看它。
        atCount: aiMessageCount(),
    };
    if (!entry.chapters.length) return false;
    const list = Array.isArray(s.run.retiredEpics) ? s.run.retiredEpics : [];
    const same = (a) => JSON.stringify(a?.chapters) === JSON.stringify(entry.chapters) && String(a?.title ?? '') === entry.title;
    const existing = list.find(same);
    // ⚠ 已经记过、但这次是「演义完了」而上次是「被换掉」→ **升级成归档**（保留原时间）。
    if (existing) {
        if (entry.why === 'finished' && existing.why !== 'finished') {
            existing.why = 'finished';
            save();
            console.info(`[故事导演] 篇章《${entry.title || '未命名'}》由「被换掉」升级为「演义完了」—— 已并入归档。`);
            return true;
        }
        return false;
    }
    s.run.retiredEpics = [...list, entry].slice(-6);
    save();
    console.info(`[故事导演] ${entry.why === 'finished' ? '已归档' : '记下废弃的'}篇章《${entry.title || '未命名'}》`
        + `（${entry.why === 'finished' ? '演义完了' : '被换掉'}，共 ${chapters.length} 章）。`);
    return true;
}

/**
 * ★ 只归档正常演绎完的（用户提的）—— 废弃的那些**不进归档**，
 * 而且在「防重复」名单里留 `discardedEpicKeepRounds` 轮就自动删掉。
 *
 * 为什么要自动删：废弃条目只是「给下一次定新篇章提个醒，别写成一个样」，
 * 提醒过了就没用了；长期留着既占名额、又白白多喂一段旧章表给神谕。
 * 老存档里的条目没有 `atCount`（分不清年龄）→ 当作已经过期，直接清掉。
 *
 * @returns {boolean} 有没有真的删掉东西（删了才需要存盘）
 */
function pruneDiscardedEpics() {
    const s = settings();
    const list = Array.isArray(s.run.retiredEpics) ? s.run.retiredEpics : [];
    if (!list.length) return false;
    const keep = Math.max(0, Math.round(toNumber(s.discardedEpicKeepRounds, 5)));
    const count = aiMessageCount();
    const kept = list.filter((item) => {
        if (item?.why === 'finished') return true;                 // 归档：永久保留
        const at = Math.round(toNumber(item?.atCount, NaN));
        if (!Number.isFinite(at)) return false;                    // 老存档：分不清年龄 → 清掉
        return count - at < keep;
    });
    if (kept.length === list.length) return false;
    const gone = list.length - kept.length;
    s.run.retiredEpics = kept;
    console.debug(`[故事导演] 清掉 ${gone} 条过期的废弃篇章记录（只留 ${keep} 轮；归档的不动）。`);
    return true;
}

/**
 * ★ 0.62.0（用户提的）：篇章的**历史版本**。
 *
 * 用户的场景：「让它重新校准，结果还不如上一版；可上一版已经没了 —— 我想在**第一版**的基础上改。」
 * 所以每一版在被覆盖之前先留一份快照，之后可以「恢复这一版」，也可以「以这一版为基础再校准」。
 *
 * 与 `retiredEpics` 的区别（别混）：那份是"演完/废弃的篇章名单"，用途是**防重复**；
 * 这份是同一部的**版本历史**，用途是**回退**。两者互不影响。
 */
const EPIC_HISTORY_MAX = 12;

/** 一版篇章 → 历史快照（键名沿用存档里的中文，恢复时能原样写回）。 */
function epicVersionOf(epic, { why = 'manual' } = {}) {
    return {
        id: `epicv-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`,
        at: new Date().toISOString(),
        atCount: aiMessageCount(),
        why,
        [EP.title]: String(unwrap(epic?.[EP.title]) ?? '').trim(),
        [EP.line]: String(unwrap(epic?.[EP.line]) ?? '').trim(),
        [EP.chapters]: epicChapters(epic).slice(0, 24),
        [EP.climax]: epicClimax(epic),
        [EP.hooks]: epicHooks(epic).slice(0, 8),
        [EP.ledger]: String(unwrap(epic?.[EP.ledger]) ?? '').trim(),
        [EP.chapter]: epicChapter(epic),
    };
}

/** 版本内容的指纹（判断"这一版和上一版一样吗"）。 */
function epicVersionKey(item) {
    return stableJson([
        String(item?.[EP.title] ?? ''), String(item?.[EP.line] ?? ''),
        Array.isArray(item?.[EP.chapters]) ? item[EP.chapters] : [],
        String(item?.[EP.climax] ?? ''), String(item?.[EP.ledger] ?? ''),
        Array.isArray(item?.[EP.hooks]) ? item[EP.hooks] : [],
        Math.round(toNumber(item?.[EP.chapter], 0)),
    ]);
}

/**
 * 把"当前这一版"记进历史。**覆盖之前**调用（applyEpic / 手改保存）。
 * 与最近一条完全一样就不记 —— 连着点两次校准、结果没变时不该刷屏。
 */
function rememberEpicVersion(epic, { why = 'manual' } = {}) {
    if (!epicStarted(epic)) return false;
    const snapshot = epicVersionOf(epic, { why });
    const s = settings();
    const list = Array.isArray(s.run.epicHistory) ? s.run.epicHistory : [];
    if (list.length && epicVersionKey(list[list.length - 1]) === epicVersionKey(snapshot)) return false;
    s.run.epicHistory = [...list, snapshot].slice(-EPIC_HISTORY_MAX);
    save();
    return true;
}

/** 恢复到某一版（当前这版会先记进历史 → 恢复也能反悔）。 */
async function restoreEpicVersion(id) {
    const s = settings();
    const list = Array.isArray(s.run.epicHistory) ? s.run.epicHistory : [];
    const item = list.find((one) => String(one?.id) === String(id));
    if (!item) { toast('找不到这一版了（可能已经被挤出历史）。', 'warning'); return false; }
    rememberEpicVersion(epicOf(rootOf()), { why: 'restore' });
    const chapters = Array.isArray(item[EP.chapters]) ? item[EP.chapters].slice(0, 24) : [];
    const written = Math.max(0, Math.min(chapters.length, Math.round(toNumber(item[EP.chapter], 0))));
    await patchEpic({
        [EP.title]: String(item[EP.title] ?? ''),
        [EP.line]: String(item[EP.line] ?? ''),
        [EP.chapters]: chapters,
        [EP.climax]: String(item[EP.climax] ?? ''),
        [EP.hooks]: Array.isArray(item[EP.hooks]) ? item[EP.hooks].slice(0, 8) : [],
        [EP.ledger]: String(item[EP.ledger] ?? ''),
        [EP.chapter]: written,
        [EP.updated]: new Date().toISOString(),
    });
    syncMainInjection();
    render();
    toast(`已恢复《${item[EP.title] || '未命名'}》那一版（共 ${chapters.length} 章，已写 ${written} 章）。`, 'success');
    return true;
}

/** 历史里有几版（篇章页那颗按钮的角标）。 */
function epicHistoryCount() {
    const list = settings().run.epicHistory;
    return Array.isArray(list) ? list.length : 0;
}

/**
 * 「篇章历史版本」弹窗：列出每一版（新的在上），每条可「恢复这一版」或「以这一版为基础校准」。
 *
 * 「以这一版为基础校准」= 先恢复，再照常打开校准弹窗（要求 + 朱批照写），
 * 这样它就是在**那一版**上改，而不是在"已经改坏的最新版"上再叠一层。
 */
function openEpicHistory() {
    const s = settings();
    const list = Array.isArray(s.run.epicHistory) ? s.run.epicHistory : [];
    if (!list.length) { toast('还没有历史版本 —— 下次重新校准 / 换一部 / 手改保存时会自动留一份。', 'info'); return; }
    const WHY = { evolve: '重新校准前的版本', extend: '重排扩充前的版本', audit: '篇章检查前的版本', establish: '换一部之前的版本', manual: '手改保存前的版本', restore: '被恢复覆盖的版本' };
    const rows = list.slice().reverse().map((item) => {
        const chapters = Array.isArray(item[EP.chapters]) ? item[EP.chapters] : [];
        const written = Math.round(toNumber(item[EP.chapter], 0));
        const when = String(item.at || '').replace('T', ' ').slice(0, 16);
        const preview = chapters.map((text, i) => {
            const mark = i + 1 <= written ? '✔' : (i + 1 === written + 1 ? '▶' : '·');
            return `<li class="sd-epic-item ${i + 1 <= written ? 'is-done' : (i + 1 === written + 1 ? 'is-next' : '')}">`
                + `<span class="sd-epic-mark">${mark}</span><span class="sd-epic-no">第 ${i + 1} 章</span>`
                + `<span class="sd-epic-text">${esc(String(text ?? ''))}</span></li>`;
        }).join('');
        return `<div class="sd-hist-item">
            <div class="sd-hist-head">
                <b>《${esc(String(item[EP.title] ?? '') || '未命名')}》</b>
                <span class="sd-hist-meta">共 ${chapters.length} 章 · 已写 ${written} 章 · ${esc(WHY[item.why] || '旧版本')} · ${esc(when)}</span>
            </div>
            ${chapters.length ? `<ol class="sd-epic-list">${preview}</ol>` : '<p class="sd-hist-meta">（这一版没有章表）</p>'}
            <div class="sd-row">
                <button type="button" class="sd-btn" data-restore="${esc(item.id)}">恢复这一版</button>
                <button type="button" class="sd-btn sd-btn-primary" data-base="${esc(item.id)}">以这一版为基础校准</button>
            </div>
        </div>`;
    }).join('');
    const body = document.createElement('div');
    body.className = 'sd-epic-history';
    body.innerHTML = `<p class="sd-dialog-note">每一次<b>重新校准 / 篇章检查 / 换一部 / 手改保存</b>之前，都会把上一版留在这里（最多 ${EPIC_HISTORY_MAX} 版）。
        「恢复这一版」只换篇章（章表 + 进度 + 伏笔 + 既成事实），<b>当前这一章不动</b>；
        「以这一版为基础校准」＝先恢复，再照常写要求与朱批去改它。</p>
        <div class="sd-row"><button type="button" class="sd-btn sd-btn-danger sd-hist-clear" data-clear="1">清空历史（只清这些旧版，不动当前篇章）</button></div>
        ${rows}`;
    body.addEventListener('click', (event) => {
        if (event.target?.dataset?.clear) {
            const ok = typeof window.confirm === 'function'
                ? window.confirm(`清空这 ${list.length} 个旧版本？当前篇章不受影响，但清掉之后就翻不回去了。`)
                : true;
            if (!ok) return;
            settings().run.epicHistory = [];
            save();
            toast('篇章历史已清空（当前篇章没动）。', 'success');
            try { body.closest('dialog')?.close(); } catch { /* 关不掉就算了 */ }
            render();
            return;
        }
        const restoreId = event.target?.dataset?.restore;
        const baseId = event.target?.dataset?.base;
        if (!restoreId && !baseId) return;
        void (async () => {
            const ok = await restoreEpicVersion(baseId || restoreId);
            if (!ok) return;
            if (baseId) void openEpicDialog({ mode: 'evolve', entry: epicChapter(epicOf(rootOf())) });
        })();
    });
    void storyDialog({ title: `篇章历史版本（${list.length}）`, body, wide: true, actions: [{ label: '关闭', result: null, kind: 'ok' }] });
}

/**
 * ★ 0.27.8：这一部**写完了**就立刻归档。
 *
 * 为什么不等「新的一部生成成功」再归档（用户报的那个 bug 的关键）：
 * 完结的篇章如果一直留在盒子里，它就会一直参与提示词组装；而换新篇章的生成**可能失败**
 * （网络 / 解析不出区块），失败时钉子摘不掉 —— 于是「一部演完之后永远不开下一部」。
 */
function archiveFinishedEpic(live = null) {
    const epic = epicOf(rootOf(live));
    if (!epicStarted(epic) || !epicFinished(epic)) return false;
    return rememberRetiredEpic(epic, { why: 'finished' });
}

/**
 * 这一部**是不是已经演义完了并被归档**（归档了就不再当「这一册的章内容」发下去）。
 * ⚠ 只认 `finished`：被换掉/废弃的那些**不算归档**（用户提的「不要入归档」），
 *   它们本来也不会是「当前这一部」，所以这里严格一点更不容易误导。
 */
function epicIsArchived(epic) {
    const list = Array.isArray(settings().run.retiredEpics) ? settings().run.retiredEpics : [];
    const title = String(unwrap(epic?.[EP.title]) ?? '').trim();
    const chapters = epicChapters(epic);
    return list.some((item) => item?.why === 'finished'
        && String(item?.title ?? '') === title
        && JSON.stringify(item?.chapters) === JSON.stringify(chapters.slice(0, 24)));
}

/** 手动把已完结篇章的进度往回退时，同步撤回对应的「演义完了」归档记录，避免提示词仍把它当已归档处理。 */
function unarchiveEpic(epic) {
    const s = settings();
    const list = Array.isArray(s.run.retiredEpics) ? s.run.retiredEpics : [];
    const title = String(unwrap(epic?.[EP.title]) ?? '').trim();
    const chaptersKey = JSON.stringify(epicChapters(epic).slice(0, 24));
    const kept = list.filter((item) => !(item?.why === 'finished'
        && String(item?.title ?? '') === title
        && JSON.stringify(item?.chapters) === chaptersKey));
    if (kept.length === list.length) return false;
    s.run.retiredEpics = kept;
    save();
    return true;
}

/**
 * 所有产出共用的铁律。
 *
 * ⚠ 第一条是这套东西的**引擎**：剧情由「世界里发生了什么 + 别人做了什么 + 埋下的伏笔」推动，
 * 不是由 {{user}} 去做什么推动。{{user}} 是玩家，他的行为、台词、选择、决定**一个字都不能替他安排** ——
 * 导演只负责把局面摆到他面前，让他自己决定怎么走。
 */
const COMMON_RULES = [
    '铁律（对所有产出都有效）：',
    '- **不许安排 {{user}} 的行为**（最重要）：不写他做什么、说什么、想什么、决定什么，也不写「等他…之后再…」把剧情挂在他身上 ——',
    '  他的行为只由他自己决定；剧情只靠**世界这边**推进：别人做了什么、环境怎么变、什么消息传到了。',
    '- **主语不能是 {{user}}**：写「谁做了什么 → 局面变成什么样」；要让他参与，就把局面摆到他面前，然后停手。',
    '- **不许无中生有**：上下文里出现过的角色、地点、关系、财产、差事都是既成事实 —— 不要凭空增加，也不要改既有角色的属性；',
    '  严禁为了凑剧情凭空给既有角色编造不存在的旧伤、暗疾或血仇；确实需要新元素时，明说它是**新出现**的，并交代它为什么在这里。',
    '  （注：禁止的是凭空编造设定外强敌、秘辛或破局外挂；调用**既有世界观规则、地点、随身器物、既定角色与未完琐事**来补充日常起居、修炼调息、温养器物、行前准备、途中风声与环境细节，属于合理写实填充，应当积极使用。）',
    '- **不许掀掉 {{user}} 正奔向的东西**：他在往某个方向推（期待某场戏、正在促成某件事）时，后面的安排要**沿着它走**；',
    '  不许用突发变故（天降灾变、第三方插手、被人抢先一步）把它当众作废 —— 尤其不许写「**就在…即将…之际，突然…**」，',
    '  那正是取消读者正在等的场面的写法；变局要与它**并存、或在之后**。',
    '- **不许用巧合「救场」**：别为了让角色脱困，就降下一个刚好解围的意外 —— 结果不好也是该有的走向，**不要替角色偷偷改掉它**。',
    '- **以角色卡与世界书为准**，不要替它们另立规则；只设计**走向**，不写台词、不写露骨描写。',
    '- **不要制式化**：相邻两次不许是一个形状（反例：「遇见一个新的人 → 他交代一件事 → 去那个地方办掉」）。',
    '  自问：**这一次和上一次，除了换名字，还有什么不一样？** 答不上来就重想。',
    '',
];

/**
 * ★ 0.34.0：**别往黑里滑** —— 基调调节不了这条，所以它跟着基调一起发。
 *
 * 用户的原话：「三种的提示词都不要导致生成的剧情太过黑暗」。只发**篇章 + 章节**两层
 * （真正决定"这件事怎么写"的两层）：
 *   · 间章本来就不写险境，而且它只剩 41 字余量（放不下）；
 *   · 支线是用户点名不带的；插曲同理。
 *
 * 它与篇章提示词里原来那块「⚠ 基调别往一个方向滑」是**同一件事** —— 所以那一块**被这一块取代**
 * （不重复占体积），顺手把「更黑 ≠ 更强」和「不写为了惨而惨」说清。
 */
const TONE_GUARD = [
    '⚠ **别往黑里滑（基调调节不了这条）**：反派、阴谋、背叛、险境**可以出现**，但**不是默认走向**。',
    '- **「更黑」不等于「更强」**：「一步步积攒 → 稳步变强 → 在大场面兑现」**同样成立** ——',
    '  把事办成、被人认可、赢了，与「失去了什么」一样是高潮；代价不必见血、不必不可逆。',
    '- **威胁与阻力要服务于这条线**，而不是把线本身换成一场围猎；不写「为了惨而惨」，也不拿无差别屠杀当背景板。',
    '',
];

// 字段写法集中在 prompt-fields.js；以下仅保留固定的任务通则。
/** 通用层：只要在设计就成立，篇章与章节都发。 */
const DESIGN_BOTH = [
    '===== 设计通则 =====',
    '## 呼吸感与人物优先',
    '- 一直绷紧会让人麻木：大转折**之前**先给平静的日常留一段，转折**之后**留一段余波。',
    '- **设计与人物冲突时先照顾人物**（可以让设计变形，不要让人物崩掉）；配角也要有连续的动机与生活。',
    '## 与其它模块的关系',
    '- 世界观与人物设定冲突时以**角色卡与世界书**为先，别的模块（数据库状态、日历日程、追踪记录）当作**已有约束**去适配；但不把面向正文战斗/骰子/强制绝境的跑团惩罚规则硬套进大纲结构。',
    '- 玩家明确做过的事永远优先：设计跟着调整，不要逼他回到计划上。',
    '',
];

/** 支线层：**只发给支线设计**。 */
const DESIGN_SIDE = [
    '===== 支线层的设计规则 =====',
    '## 支线干什么用',
    '它存在的意义永远是**服务主线**，一条选一种就够：',
    '① **给动机**（让某个人物愿意）；② **给线索**（让某个秘密先露一点）；',
    '③ **给压力**（让处境变紧）；④ **给位移**（让两个人先熟起来 / 先有嫌隙）。',
    '- **它是配菜**：绝不能盖过主线当前那一拍；与主线冲突时永远先照顾主线。',
    '- **不能越过主线当前的进度**：主线还没到那一步，支线也不能替它发生。',
    '- **开销要小**：只写一个落点，一两拍就收，不要写成第二个主线；接不上了就写「已收尾」，别硬凑。',
    '',
];

/**
 * ★ 0.51.0 / 0.54.0：**先分析某一拍、再把它展开成几段**（细分）的设计提示词。
 *
 * 为什么要它：一拍一层楼时，遇到「这一拍内容多 / 想写细」就只能硬塞在一层里，
 * 结果要么赶、要么糊。细分的任务**不是重写剧情**，而是把「这一拍」撑开成几段，
 * 让叙事者一层写一个回合。所以第一条硬要求就是「这一拍的目标一个字都不许改」。
 */
function buildSubdivSystemPrompt({ beat: wantBeat = 0, rejected = null } = {}) {
    const s = settings();
    const root = rootOf();
    const main = mainOf(root);
    const beats = beatsOf(main);
    const doing = currentBeat(main);
    const beat = Math.max(1, Math.min(Math.max(1, beats.length), Math.round(toNumber(wantBeat, 0)) || doing));
    const target = String(unwrap(beats[beat - 1]) ?? '').trim();
    const title = String(unwrap(main[MAIN_TITLE]) ?? '').trim();
    const goal = String(unwrap(main[MAIN_GOAL]) ?? '').trim();
    const budget = Math.max(1, Math.min(6, Math.round(toNumber(s.subdivCount, 2))));
    const prevSubdiv = subdivAt(main, beat);
    const lines = [
        '你是「故事导演」的剧情设计师，为一个正在进行的角色扮演服务。',
        '你的唯一任务：把**这一拍**展开成几段（一段 = 一层楼、一条数千字正文回复的量），让这一步不仅写得细、不赶，而且每一段都能直接指导正文模型把戏肉写透。',
        '规则优先级：用户在本插件里明确提出的要求与朱批（最高优先，可调整这一拍的展开侧重、节奏甚至微调收口方式）> 近期对话的现实处境与既成事实 > 这一拍的原定目标与当前章定位 > 本提示词里的设计规则 > 角色卡与世界书里的既有设定（只能沿用、不能改写）。',
        '执行用户要求与朱批的铁律：只要用户提了明确要求、倾向或朱批，就必须正面落实到新展开的**每一段**中——即使它与这一拍原话或篇章默认安排不同，也一律以用户为准。若用户要求涉及 {{user}} 想走的路线或想发生的互动（例如多写日常暧昧、互相照顾、慢热对话或心理拉扯），不要只写一句简短事件例句敷衍，而要在世界侧递出契机，并把用户想要的方向写进每段的【导演着墨】，直接点名告诉写正文模型这一段哪里要放慢、哪里要多写。',
        '你不写正文，只交一份给叙事者照做的细化分镜与导演着墨嘱托。',
        '',
        ...COMMON_RULES,
        '⚠ 上述铁律在「细分」里的落地边界（防止写太干）：',
        '- 「只设计走向，不写台词、不写露骨描写」指不替正文代写具体原话台词与露骨文本；**但在每段的【导演着墨】里，必须明确告诉正文模型要多写哪些对话话题、互动拉扯、前因过程与感情变化**。',
        '- 「不许安排 {{user}} 的行为」严格约束【局面推进】（只写世界侧与 NPC 递出的处境、动作、反应与留白）；而在【导演着墨】里，允许并应当点名提醒正文模型“当 {{user}} 顺势回应或靠近时，重点写清角色因何动摇、动作过程如何慢慢展开、氛围如何升温”。',
        '',
    ];

    if (title || goal) lines.push(`当前这一章${title ? `《${title}》` : ''}${goal ? `（章目标：${goal}）` : ''}：共 ${beats.length} 拍。`);
    if (beat === doing) lines.push(`正在演的是**第 ${beat} 拍**。`);
    else if (beat > doing) lines.push(`现在演到第 ${doing} 拍；要展开的是**第 ${beat} 拍（还没演到）** —— 按它将要发生的位置写。`);
    else lines.push(`**第 ${beat} 拍已经演过了** —— 按它当时的位置写。`);
    if (target) lines.push(`这一拍默认要达成的事（若用户要求或朱批另有指定，以用户为准）：${target}`);
    lines.push('');

    if (prevSubdiv && Array.isArray(prevSubdiv.items) && prevSubdiv.items.length) {
        lines.push(
            '【上一版展开（本次重新展开要修改的旧版；请对照用户的「朱批」与新要求直接改掉它的毛病，不要照抄或换汤不换药）】：',
            ...(prevSubdiv.title ? [`旧标题：${prevSubdiv.title}`] : []),
            ...(prevSubdiv.plan ? [`旧分析：${prevSubdiv.plan}`] : []),
            ...prevSubdiv.items.map((text, i) => `　${i + 1}. ${text}`),
            '',
        );
    }

    if (rejected?.note) lines.push('⚠ 正文模型上一轮报了问题：' + rejected.note, '');

    // 样例按这次的段数生成（N 段就摆 N 条）
    const 数字 = ['一', '二', '三', '四', '五', '六'];
    const samples = Array.from({ length: budget }, (_, i) => (
        `${i + 1}. 【局面推进】〔第${数字[i] || i + 1}段要推进的局面：由何契机引起 → 谁做了什么 → 推进到气氛正热、留给 {{user}} 接招或继续互动的开放画面〕｜【导演着墨】〔直接点名正文模型怎么写慢写细：${i > 0 ? '①先看上一段尾巴是否已收（若用户已收尾则直接进入本段；若用户未收尾则先补两笔自然收口过渡再开本段）；' : '①这件事为什么发生与慢写过程（不能一笔带过）；'}②围绕这件事多写哪些日常对话/试探/照料互动；③若属感情升温/关系推进节点请明确点出写透谁的感受与拉扯；④落实用户的具体要求，并把尾巴留在气氛犹温的开放处（不写到两人睡去/散场收死，留给用户继续或交由下一段衔接），不越拍〕`
    ));
    lines.push(
        '这一拍的展开要求（核心：不要只写一句简短事件例子，要能撑起一整层数千字的正文；同时尾巴留活口、不把戏收死）：',
        `- 写成 ${budget} 段（从 1 连续编号），每段必须采用**双层结构**：\`【局面推进】… ｜ 【导演着墨】…\`。`,
        '- **【局面推进】写实且留有交互余地**：写清前因契机、世界侧与 NPC 做了什么、推进到什么具体状态，让开头起势和中段过程自然铺开，末尾停在有实质互动空间的位置等 {{user}} 回应（不替 {{user}} 做决定）。',
        '- **尾巴留活口，收尾交给下一段按需衔接（极其重要）**：',
        '  · **当前段尾巴绝不收死**：开头铺垫与中段互动可以正常放开写透，但**段尾严禁**写死成“写到两人相拥睡去 / 合眼入眠 / 彻底沉睡 / 一夜无话 / 事毕散场即止”！暧昧、亲密或关键互动刚升温时，用户往往想趁热继续往下聊、往下撩或接着推进，必须把尾巴停在**气氛尚热、人还清醒、随时能顺势继续互动**的开放瞬间；',
        '  · **尾巴交给下一段按需收尾**：从第 2 段起，每段的【导演着墨】里都要顺手加一句上文衔接指引——告诉正文模型：如果 {{user}} 已经在前文自己收了上一段的尾（如已歇下/转场），直接顺畅进入本段即可；如果上一段留着开放尾巴且 {{user}} 没有继续展开，就先用几笔自然补完上一段的余波收尾（如温存渐歇、相拥安眠、次日过渡），再顺势切入本段新戏。',
        '- **【导演着墨】直接向正文模型点名发力点（绝不能省略或写成泛泛套话）**：',
        '  · **交代前因与慢写过程**：指明哪件事**为什么会发生**要写清楚，**发生的过程**必须一步一步写详细（环境/伤势/器物/空间限制如何推着人靠近或动手），严禁一句“一番收拾/忙活过后”一笔带过；',
        '  · **加厚日常对话与相互照料**：围绕眼下这件事，点名正文模型可以多写哪些闲聊拌嘴、嘴硬找补、试探试问或彼此照料的来回互动；',
        '  · **点名感情提升与开放停笔处**：凡涉及日常暧昧、心防松动、肢体/气息靠近或心理纠结，必须明确告诉正文模型“**这里是感情提升/关系拉扯的关键过程，要放慢笔触把双方微动作、感官触动与内心反应写详细**”，并标明尾巴停在气氛正温的开放点（留给用户继续或下一段补收，勿越过节拍）；',
        '  · **逐段兑现用户要求与朱批**：若用户明确说了想要什么（例如多一点日常暧昧、不安分小动作、不一定要每天连续等），不要只在开头「分析」里复述一遍，要把具体写法落实到每一段对应的【导演着墨】里。',
        '- **取材与衔接**：前一段的局面变化与情绪余韵是后一段的起点；不要为了凑天数硬排“第一日/第二日”机械流水账，优先挑最能承接用户要求与本拍核心变化的场景慢慢展开；通常在**最后一段**收口本拍的核心推进，但收口同样须留给 {{user}} 回应空间，不无故提前兑现后面的拍。',
        `- **格式防错**：每段以 \`1.\` ~ \`${budget}.\` 起头，**段内不要再使用数字编号（如 \`1.\` / \`2.\` / \`一、\`）或另起编号行**；需要列点时用 \`① ② ③\` 串在同一段内即可。`,
        `- 整体节奏：${(INTENSITIES[s.intensity] || INTENSITIES.normal).label}。`,
        '',
        '按下面格式输出，标签原样照写，且**只输出一个区块**：',
        '',
        '<StorySubBeats>',
        '分析: 〔这一拍要让人看到什么变化 / 如何围绕用户要求拆成几段、各段重点慢写什么〕',
        '标题: 〔展开成哪几段，一句话〕',
        `段: 共 ${budget} 段，从 1 连续编号`,
        ...samples,
        '</StorySubBeats>',
        '',
        ...DESIGN_BOTH,
    );
    return lines.join('\n');
}

/**
 * ★ 0.74.3：整章（或剩余拍）自动规划并批量生成细拍的系统提示词。
 * 与单拍细分（buildSubdivSystemPrompt）的核心区别：
 *   1. 由模型以全局视角自主判断「哪些拍需要细拍、哪些简短过渡拍直接跳过」；
 *   2. 每拍拆成几段（2~6 段）完全按该拍承载的细节密度自由决定，不受设置里固定 subdivCount 限制；
 *   3. 强制逐条核对用户长要求 / 钉住要求 / 朱批，把具体动作、物品描写、台词意图与展开要求
 *      100% 分配到最合适的拍与段里，不丢细节也不在相邻拍间重复写。
 */
function buildAutoSubdivSystemPrompt({ minBeat = 1, maxBeat = 0 } = {}) {
    const s = settings();
    const root = rootOf();
    const main = mainOf(root);
    const beats = beatsOf(main);
    const total = beats.length;
    const lo = Math.max(1, Math.min(Math.max(1, total), Math.round(toNumber(minBeat, 1))));
    const hi = maxBeat > 0
        ? Math.max(lo, Math.min(Math.max(1, total), Math.round(toNumber(maxBeat, total))))
        : Math.max(lo, total);
    const title = String(unwrap(main[MAIN_TITLE]) ?? '').trim();
    const goal = String(unwrap(main[MAIN_GOAL]) ?? '').trim();
    const scope = String(unwrap(main[MAIN_SCOPE]) ?? '').trim();

    const lines = [
        '你是「故事导演」的剧情设计师，为一个正在进行的角色扮演服务。',
        '你的唯一任务：阅读当前这一章已经排好的「主线拍表」以及用户提供的「详细要求 / 朱批 / 风味开关」，**以整章全局视角自主判断哪些拍需要细拍、每拍分别拆成几段（2~6 段）**，把用户长要求中的全部细节与需要放慢展开的内容无遗漏地落进对应拍的细拍分镜里。',
        '规则优先级：用户在本插件里明确提出的要求与朱批（最高优先，凡用户明确写出的细节、动作步骤、物品描写、人物反应、台词意图与要求展开的内容必须全部忠实保留并展开，绝不以“精简/克制”为由删减）> 近期对话的现实处境与既成事实 > 当前章拍表与章目标 > 本提示词里的设计规则 > 角色卡与世界书里的既有设定（只能沿用、不能改写）。',
        '你不写正文，只交一份按拍号分块组织的细拍分镜与导演着墨嘱托。',
        '',
        ...COMMON_RULES,
        '⚠ 上述铁律在「自动细拍」里的落地边界（防止丢细节或写太干）：',
        '- 「只设计走向，不写台词、不写露骨描写」指不替正文模型代写完整正文段落；**但用户原文明确指定的台词关键词/含义、具体动作顺序、独特感官与物品特征，必须完整写进对应段的【局面推进】或【导演着墨】里，点名让正文模型照着展开写透，绝不删减或泛化敷衍**。',
        '- 「不许安排 {{user}} 的行为」约束的是不得替 {{user}} 越权做未交代的新决定；若用户自己在长要求里明确写定了某段互动、查验或反应，请以世界侧契机、外在变化及【导演着墨】的方式如实承接并留出可互动余地，不要把用户明确要演的桥段硬删掉。',
        '',
    ];

    if (title || goal) lines.push(`当前这一章${title ? `《${title}》` : ''}${goal ? `（章目标：${goal}）` : ''}：共 ${total} 拍。`);
    if (scope) lines.push(`本章范围：${scope}`);
    if (total > 0) {
        lines.push(`本次需要评估的拍号范围：**第 ${lo} 拍 ～ 第 ${hi} 拍**（范围外的拍号不要输出）。`);
        lines.push('本章拍表如下：');
        for (let i = 0; i < total; i++) {
            const no = i + 1;
            const mark = no < lo || no > hi ? '（范围外·跳过）' : '（本次评估）';
            lines.push(`　第 ${no} 拍${mark}：${beats[i]}`);
        }
        lines.push('');
    }

    lines.push(
        '===== 一、自主判断是否需要细拍与分段数量（不套死固定段数）=====',
        '1. **哪几拍需要细拍（模型自主裁定）**：',
        '   - **必须细拍的拍**：承载了用户长要求里的具体细节清单、多步动作/互动流程、重要物品外观与特性、人物情绪/关系升温、需要放慢写透或用户要求“展开补充更多细节”的拍，**必须**输出该拍的细拍区块；',
        '   - **直接跳过的拍**：只是简短时空过渡、一句环境余波或本来一两句就能一层写完的留白拍，**不要硬凑细拍**，直接跳过不输出该拍区块；',
        '   - 若整章都非常简练、确实没有任何拍需要细拍，仅输出一个 `<StorySubBeats>` 并在其中写 `无需细分: 〔简短原因〕`。',
        '2. **每拍拆成几段（2~6 段自由裁定）**：',
        '   - 完全由该拍承载的细节密度与动作回合数决定，**可在 2~6 段之间自由选择**（比如细节中等拆 2~3 段，高密度多步骤互动可拆 4~6 段），让每一段恰好撑起一层数千字正文，既不赶也不水。',
        '3. **零遗漏、不重复的全局细节分配**：',
        '   - 动笔前先在脑中把「用户要求 / 钉住要求 / 朱批」拆成逐条细节清单（包括降临/过程、人物反应、动作先后顺序、关键词/话意、物品外观与特性、心理与余波等）；',
        '   - 把每一条细节精准分配到最匹配的那一拍的某一段里，确保**100% 全部落位、无一遗漏**，且同一细节不要在相邻拍里重复写一遍；',
        '   - 若用户明确要求“展开讲完 / 补充更多细节”，在忠实保留原细节的基础上，在每段的【导演着墨】里进一步点名正文模型应从哪些感官、动作过渡、对话反应与氛围细节入手放慢写透。',
        '',
        '===== 二、每段写法规范（双层结构 + 尾巴留活口）=====',
        '- 每拍内从 `1.` 连续编号，每段必须采用**双层结构**：`【局面推进】… ｜ 【导演着墨】…`；',
        '- **【局面推进】**：写清本段的前因契机、世界侧与人物的具体动作顺序、关键器物/环境/状态变化与留给 {{user}} 的画面；',
        '- **【导演着墨】**：直接向写正文模型点名发力点——① 必须落地的具体细节、关键词/话意、物品特征与慢写过程（不可一笔带过）；② 建议放慢展开的感官、微动作、对话试探或氛围拉扯；③ 第 2 段起须注明上文衔接指引（若前文已收尾直接切入；若前文仍在延续先陪演透；若停在开放尾巴先几笔自然补收再进本段）；',
        '- **尾巴留活口**：除用户明确要求某段直接切转/收束外，段尾不要擅自写死成“睡去/散场即止”，留在气氛犹温、方便 {{user}} 回应或顺势续演的开放处；',
        '- **格式防错**：段内不要另起数字编号行（如 `1.` / `2.` / `一、`），需要列点时用 `① ② ③` 串在同一段内；每拍细拍只负责把该拍写透，结局仍落在该拍原定收口，不抢演后续拍。',
        `- 整体节奏：${(INTENSITIES[s.intensity] || INTENSITIES.normal).label}。`,
        '',
        '按下面格式输出：为**每一个需要细拍的拍**各输出一个独立的 `<StorySubBeats>` 区块（不需要细拍的拍直接省略，不必输出），标签原样照写：',
        '',
        '<StorySubBeats>',
        '拍号: 〔阿拉伯数字拍号，例如 2〕',
        '分析: 〔说明本拍承接了用户要求里的哪些具体细节、为何拆成这几段、各段重点慢写什么〕',
        '标题: 〔这一拍细拍的概括标题，一句话〕',
        '段: 共 K 段（2~6 自由决定），从 1 连续编号',
        '1. 【局面推进】〔第 1 段推进的局面与承接的具体细节〕｜【导演着墨】〔点名正文模型如何把这些细节放慢写透，留活口不越拍〕',
        '2. 【局面推进】〔第 2 段推进的局面与承接的具体细节〕｜【导演着墨】〔①先按上文状态自然衔接上一尾巴；②点名本段必须写透的具体细节、动作与氛围；③不越拍〕',
        '</StorySubBeats>',
        '',
        '（若还有其他需要细拍的拍，紧接着再输出下一个 `<StorySubBeats>...</StorySubBeats>` 区块；只需输出需要细拍的拍。）',
        '',
        ...DESIGN_BOTH,
    );
    return lines.join('\n');
}
function buildChapterSystemPrompt({ regenerate = false, rejected = null, remaining = 0, keep = 0, evolution = '', preserveCurrent = false, autoSubdiv = false } = {}) {
    const s = settings();
    const root = rootOf();
    const main = mainOf(root);
    const beats = beatsOf(main);
    const target = Math.max(BEAT_MIN, Math.min(BEAT_MAX, Math.round(toNumber(s.beatTarget, 4))));
    // 局部重排：只给剩下的拍，不要再给一整章
    const partial = keep > 0 && remaining > 0;
    const budget = partial ? Math.max(1, Math.min(target, Math.round(remaining))) : target;
    const minGoal = partial ? Math.max(1, budget - 1) : Math.max(BEAT_MIN, budget - 1);
    const intensity = INTENSITIES[s.intensity] || INTENSITIES.normal;
    const history = completedMainTitles(root);
    const epic = epicOf(root);
    const hasEpic = epicStarted(epic);
    const tone = toneDirective(s.tone);

    const lines = [
        '你是「故事导演」的剧情设计师，为一个正在进行的角色扮演服务。',
        partial
            ? '你的唯一任务：紧贴近期对话最后一幕与已演进度，**按现在的处境重排这一章剩下的拍**（已经演过的部分不许动），让剩余流程顺畅接续、保持简练留白并把关键选择留给玩家。'
            : (regenerate
                ? '你的唯一任务：紧贴近期对话最后一幕与当前篇章定位，**推倒重设这一章主线**，并把它拆成自然衔接、颗粒度克制、把抉择权留给玩家的「拍」。'
                : '你的唯一任务：紧贴近期对话最后一幕与当前篇章定位，设计**下一章主线**，并把它拆成自然衔接、颗粒度克制、把抉择权留给玩家的「拍」。'),
        '规则优先级：用户在本插件里明确提出的要求与朱批（最高优先，可覆盖或微调当前篇章章表的默认安排）> 近期对话最后一幕的现实处境与既成事实 > 当前篇章章表的默认定位 > 本提示词里的设计规则 > 角色卡与世界书里的既有设定（只沿用不改写；其中面向单轮正文/战斗骰子/强制绝境的跑团惩罚规则仅作底层背景，严禁生搬硬套成每拍必遇险境）。',
        '执行用户要求与朱批的铁律：只要用户提了明确要求、倾向或朱批，就必须正面落实到新拍中——即使它与当前篇章 ▶ 那一条的默认走向不同，也一律以用户为准（篇章可事后校准，绝不为了保篇章而敷衍或忽略用户）。若用户要求涉及 {{user}} 想走的路线或想发生的互动，不替他越权演完动作，而是把对应的舞台、人物主动动向、消息或契机摆到他面前，让他的想法能自然接上。',
        '你不写正文，只交一份给叙事者留足演出与互动余地的演出提纲。',
        '',
        ...COMMON_RULES,
        '',
        // ★ 0.34.0：**别往黑里滑**（与基调无关，auto 时也要发）—— 光有基调、没有这一块，
        //   章节照样能一章一章往黑里写。
        //   ⚠ 必须写在**数组字面量**里（不是 lines.push(...)）：render-prompts 与预算探针
        //   只认 `...NAME,` 这种写法，写成 push 会被**静默漏算**（0.34.0 真踩过一次）。
        ...TONE_GUARD,
    ];

    if (tone) lines.push('===== 基调（本故事是这一型，章节设计要贴合它）=====', tone, '===== 基调结束 =====', '');

    // ── 篇章：这是第几章 / 共几章 / **这一章的章内容**（你要细化的就是它）──
    if (hasEpic) {
        const title = String(unwrap(epic[EP.title]) ?? '').trim();
        const line = String(unwrap(epic[EP.line]) ?? '').trim();
        const ledger = String(unwrap(epic[EP.ledger]) ?? '').trim();
        const chapters = epicChapters(epic);
        const written = epicChapter(epic);
        const slot = written + 1;                       // 这一章是章表里的第几条
        const mine = chapters[slot - 1] ?? '';
        const climax = epicClimax(epic);
        const hooks = epicHooks(epic);
        lines.push(
            `你要设计的是**这一部篇章里的第 ${slot} 章**${chapters.length ? `（共 ${chapters.length} 章）` : ''}：`,
            `${title ? `《${title}》` : ''}${line ? `　在争什么：${line}` : ''}`,
        );
        if (chapters.length) {
            lines.push(`这部篇章的**章内容**（一条一行 —— 你只管 ▶ 那一条，别的章不要动）：`);
            for (let i = 0; i < chapters.length; i++) {
                const mark = i + 1 <= written ? '✔' : (i + 1 === slot ? '▶' : '·');
                lines.push(`　${mark} 第 ${i + 1} 章：${chapters[i]}`);
            }
        }
        if (climax) lines.push(`这部篇章的**大高潮**：${climax}`);
        if (hooks.length) lines.push(`还没兑现的伏笔（这一章最多兑现一个，也可以只是继续吊着）：${hooks.join('；')}`);
        if (ledger) lines.push(`既成事实（**不可撤销**）：${ledger}`);
        lines.push(
            '',
            mine
                ? `⚠ **▶ 那一条是这一章的默认定位** —— 通常把它细化成拍（不是另起一章，也不是把整册排一遍）；**但若本次用户的「要求 / 倾向」或「朱批」要求修改方向、删改桥段或另走节奏，一律以用户为准，允许偏离原章表**：`
                : '⚠ 章表里没有对应的那一条（可能刚被换过）—— 顺着上一条的收尾自然接出这一章：',
            mine ? `　「${mine}」` : '',
            '章表提供当前章的默认定位与已定事实；无用户特别指示时按对应字段写法细化，不另排整册。',
            '本章是否承担大高潮通常由当前章表决定，不要无故提前消耗后章内容；若用户要求或朱批明确调整了节奏或内容，则以用户为准。',
            '具体的小标题、叙事结构与拍的内部组织，按主线各字段规则执行。',
        );
    }

    if (partial) {
        const keptCount = Math.round(keep);
        lines.push(
            preserveCurrent
                ? `⚠ 这是**局部重排（保留已演及当前拍，仅微调后续收尾）**：这一章的前 ${keptCount} 拍（含已演完与当前正在演的第 ${keptCount} 拍）保持原样不动，你只需要重写**第 ${keptCount + 1} 拍起**的剩余收尾拍（目标为剩余的 ${budget} 拍${budget > 1 ? `，确不宜续排时最多允许少 1 拍即 ${minGoal}~${budget} 拍` : ''}）。`
                : `⚠ 这是**局部重排**：这一章已经演完了前 ${keptCount} 拍，你只需要设计**第 ${keptCount + 1} 拍起**的剩余内容（目标为剩余的 ${budget} 拍${budget > 1 ? `，确不宜续排时最多允许少 1 拍即 ${minGoal}~${budget} 拍` : ''}）。`,
            preserveCurrent
                ? `前 ${keptCount} 拍是已演或正在演的既定安排：不要重演或改动第 ${keptCount} 拍，紧接着第 ${keptCount} 拍之后自然往收尾接。`
                : '已经演过的拍是既成事实：不要重演它们，也不要推翻它们造成的结果；但要接着它们往下走。',
            '标题 / 分卷 / 范围 / 章目标 通常照原样给回（可以微调措辞；若用户要求或朱批明确调整了本章走向，也可随之调整）。',
            '',
        );
    } else if (history.length) {
        lines.push(
            `这个故事的章已经走过 ${history.length} 章：${history.join(' → ')}。`,
            '新的一章要**接着**它们往下走（上一章的后果已经成立），不要重演、不要倒回去补一段。',
            '',
        );
    } else {
        lines.push(
            '这是故事的第一章：承接开局与最近对话里已经发生的状况，不要一上来就把最大的冲突引爆。',
            '',
        );
    }

    if (!partial) {
        const bridgeLine =
            '   - 必须把**第 1 拍**（必要时含第 2 拍）留在前一楼的现场之后：简要写明眼前收尾、当夜休整/修炼/守夜与同时段外院动态，再把时间推到次晨整装与新局面，搭稳时空桥梁后进入核心场面。';
        lines.push(
            '===== 一、无缝承接前一楼（第 1 拍必须落在「现在之后」）=====',
            '动笔拆拍前，先读取「近期对话」的**最后一幕**，锚定四件事作为第 1 拍的起点：',
            '1. **当下时空与现场**：最后一楼停在什么时间（白天/入夜/几更）、什么地点、谁在场/谁刚离开、手头还留着什么未收的物件、余温或话头。',
            '2. **已表达的意图与约定**：{{user}} 刚答应了什么、准备接下来干什么（比如歇息、调息修炼、整备行装、或与人约好明日几时动身），世界侧必须先接住这份当前状态。',
            '3. **跨时/跨地必须演实过渡（禁止瞬移第 1 拍）**：',
            '   - 若章节大纲的「起」定在**次日或另一处地点**，而最后一楼停在**当晚或旧地点**，**绝不许第 1 拍直接切到第二天或新地图！**',
            bridgeLine,
            '4. **首拍主语与衔接写法**：当最后一楼结束时现场只剩 {{user}} 独处（他人刚退场），第 1 拍允许以**环境/时间流转 + 承接他当下的既定常态**（如按世界观规律入定调息、静候天明）结合**他人/外院在同时段的真实动静**开场，再把次日或下一步的新局面递到他面前；不越权替他做新决定，也不硬把刚走的人扯回屋里。',
            '',
            '===== 二、拍数弹性与有机丰满（紧贴目标拍数，短拍留白不堆正文）=====',
            '1. **用户设定的拍数是本次的「目标拍数」（不是随手砍半的松散上限）**：',
            `   - 用户本次设定的目标拍数为 **${budget} 拍**：默认请直接按 **${budget} 拍**完整排布；仅在实在没有合理过渡可补、或必须在重大危机关节路口提前收手时，才允许最多比目标少 1 拍（即 ${minGoal}~${budget} 拍），**严禁无故缩减到远低于目标拍数**。`,
            `   - **严禁把一件小事硬切两半来凑数**（例如把「出门登车 → 路上赶路 → 下车进门」强拆成三拍空话）；当主线核心骨架尚少于 ${budget} 拍时，请通过下面第 3 条「另起短拍填实日常、过渡、途中见闻或配角并行暗流」自然补足到目标拍数，让每一拍都有独立画面与信息量。`,
            '2. **克制颗粒度（严禁把「拍」写成正文小作文）**：',
            '   - 拍是给正文模型的**导演提示，不是正文草稿**。每拍只写 **1~2 句（约 40~90 字）**，点清「时空场合 + 世界侧趋势/关键动作 + 递到 {{user}} 面前的局面或选择空间」即可。',
            '   - **严禁**写进一招一式的战斗过招、招式名称对撞、受伤部位、法器底牌碎裂细节、具体对白、微表情与大段环境修辞 —— 这些统统留给正文模型现场生成！',
            '3. **主线骨架偏短时主动另起短拍填实日常，而不是砍拍或把单拍写臃肿**：',
            '   - 当主线节点之间需要时间推移、气氛缓冲、换场衔接，或主线骨架本身不足目标拍数时，结合世界书与人物当下处境，**主动在节点之间另配简练的日常或过渡短拍**（如世界观日常修炼/温养器物/整备、途中风声与同行暗流、事后余波与配角并行动作），只调用既有角色、地点、器物与世界规则，同样控制在 1~2 句提纲粒度。',
            '',
        );
    } else {
        lines.push(
            '===== 一、无缝承接现场（重排第一拍必须紧贴此刻）=====',
            '动笔前先读取「近期对话」的**最后一幕**与上面列出的「已经演过的拍」：',
            '1. **第一条新拍就是下一秒的延续**：从对话最后一楼此刻停住的时间、地点、在场人员、未收物件与情绪张力直接往下接；**严禁**倒回章开头重演，也**严禁**毫无过渡地瞬移到另一个时间或地点。',
            '2. **跨场必有桥**：若后续目标需要换地点或跨时段，先安排一拍简练的收尾、日常休整/修炼整备、动身或途中缓冲，再进入新场合。',
            '',
            '===== 二、拍数弹性与有机丰满（紧贴目标拍数，短拍留白不堆正文）=====',
            '1. **剩余拍数是本次的「目标拍数」**：',
            `   - 本次目标为填写剩余的 **${budget} 拍**（默认按剩余的 ${budget} 拍排布${budget > 1 ? `；仅在确实不宜再加过渡或需停在重大危机关节路口时最多允许少 1 拍，即 ${minGoal}~${budget} 拍` : ''}，不要超过 ${budget} 拍）。`,
            '   - **严禁把一件事硬切两半来凑满**：若剩余主线节点少于目标拍数，优先用简练的收尾、日常休整、途中缓冲或配角并行暗流把剩余拍补实；若已停在重大危机关节路口且后续不宜再排，最多少 1 拍即可收束。',
            '2. **克制颗粒度（严禁把「拍」写成正文小作文）**：',
            '   - 每拍只写 **1~2 句（约 40~90 字）** 导演提纲，说清时空场合、世界侧动向与留给 {{user}} 的空间即可；**严禁**写进一招一式的战斗过招、伤害部位、底牌碎裂、具体台词与大段环境渲染。',
            '3. **缺缓冲时另起短拍填实日常与余波，不写臃肿单拍**：',
            '   - 若剩余章节需要过渡、消化波折或距离目标拍数尚有余量，另配简练的一拍日常（如闭门调息、温养整理随身器物、处理杂务）、途中风声与配角并行准备，或事后余波；只调用既有角色、地点、器物与世界规则，不新增设定外强敌或突发灾变。',
            '',
        );
    }

    lines.push(
        '===== 三、关节节点停顿与开放式抉择（绝不把战斗与关键选择写死）=====',
        '1. **遇险、开战与重大分岔，必须停在抉择路口**：',
        partial
            ? '   - 若重排正处于冲突、围堵、交锋或重要表态关口，**这一拍只交代当下的压迫局势、敌我状态与现场可用的退路、破绽或牵制条件，到此为止**，让 {{user}} 自由选择逃走、硬拼、周旋或亮底牌。'
            : '   - 只要进入遭遇拦截、爆发冲突、陷入围堵或需要表态的关节节点，**该拍只写到「压迫落地 + 敌我处境 + 现场可用的退路、破绽或牵制条件」为止**，把**逃走、硬拼、周旋、借势反击或亮底牌**等路都留在台面上，停手让 {{user}} 自己选。',
        partial
            ? '   - **严禁把未演战斗的攻防过程与胜负结果连串写死**（绝不预设「硬挡一击 → 底牌碎裂 → 援兵解围 → 被迫带着谁逃离」的固定战报）。'
            : '   - **严禁在同一轮节拍里把战斗过程与胜负结局连串写死**（例如禁止预先排好「先替他硬挡一击 → 底牌碎裂吐血 → 援兵赶来吓退强敌 → 带伤撤离」整套固定剧本）。',
        '2. **后续拍只放外部条件，不预先定型路线**：',
        partial
            ? '   - 若路口之后仍留后续拍，只写世界侧随时间推移的客观变量（如巡防接近、阵法松动、第三方动向），不替 {{user}} 选定「只能战」或「只能逃」，也绝不为了凑拍数强行把战局往后写死。'
            : '   - 若危机关口后确实需要保留后续余地，后续拍只能写**世界侧随时间推进的客观外情或新变量**（如「远处巡防正在朝这边靠近」「阵势维持不久但退路方向尚有动静」），绝不写死谁必然重伤倒地、谁被迫带着谁逃跑或战斗必定按某一方剧本收场。\n   - 即使章纲里概括了某种高潮方向，拍里也只负责把危机与张力推到路口，具体是逃是战、谁承压谁破局，由 {{user}} 临场决定后再走「重排剩下的拍」顺势接续；若因停在危机路口而需收手，最多可比目标拍数少 1 拍（或补 1 拍简短的外部环境/第三方时间变量），绝不替玩家演完战斗与选择。',
        '',
    );

    // ── 演化守则：他的行为与剧本有误差时，以他为准 ──
    lines.push(
        '⚠ 演化守则（比大纲重要）：',
        '{{user}} 是主角，但他**不按剧本走**。设计这一章之前，先读用户的要求/朱批与最近对话，看他想要什么、实际做了什么、去了哪、跟谁翻了脸、跟谁站到了一边：',
        '- **用户在本插件里写的要求与朱批高于原定篇章**：若用户的要求或朱批指示修改本章方向、侧重点、冲突形态或节奏，必须先照用户要求改，绝不因为「原篇章 ▶ 那一条不是这么写的」而拒绝执行；',
        '- **已经发生的，就是现在的前提**：不要假装没发生，也不要设计「让他回到原计划」的一章；',
        '- 如果他的做法让篇章里下一段走向不成立了，**换一条通往同一目标的路**（保留「他要付什么代价」，只改路径）；',
        '- 如果他走出了完全没想到的方向，就**顺着他的方向写下去** —— 那比硬拉回大纲好得多；',
        '- 拍的目标与他已做的事**不能矛盾**：他要是已经跟人撕破脸，就别安排「两人和和气气地谈一次」；',
        '- 但也不要写成「因为他说了 X，所以全世界立刻顺着 X 变」：世界有自己的惯性与别人的目的，反应要有迟滞、有杂音。',
        '',
    );

    // ── ★ 合理性自检：落笔**之前**就把走不通的拍换掉 ──
    //   路线 A：审查不该只靠正文模型写完之后的自觉回报（它经常硬演、不报），设计阶段就该自查一遍。
    //   放在**同一次调用**里，所以不多花一次钱。
    lines.push(
        '⚠ **交稿前的合理性自检（必须做，不是可选）**：',
        partial
            ? '把你想好的每一拍，拿**最近对话里的实际处境**过一遍 —— **重排的第一拍能否紧接最后一楼的最后一秒**、时间（此刻是白天还是深夜、事情进行到哪一步）、'
            : '把你想好的每一拍，拿**最近对话里的实际处境**过一遍 —— **第 1 拍能否紧接最后一楼的最后一秒**、时间（此刻是白天还是深夜、事情进行到哪一步）、',
        '地点（他们现在在哪、能不能在这里发生）、在场的人（谁在场、谁不在、谁现在不可能出现）、',
        '关系与情绪状态（刚翻过脸的人不会并肩坐着喝茶）。再逐拍核对用户要求、篇幅、拍数与开放度：',
        '- 先逐条对照用户的「要求 / 倾向」与「朱批」：若有哪一条未真正落进具体拍里、或为了迁就原篇章而打了折扣 → **立刻改写对应拍，先满足用户**；',
        '- 有**走不通或跳场**的拍 → **现在就换掉、挪个场合或补出过渡拍**（保持那一拍要达成的结果不变），不要原样交出去指望正文模型自己扛；',
        (partial || regenerate)
            ? '- 有**超过 90 字、写进战斗招式细节、或把危机/战斗的逃与战预先写死**的拍 → **立刻删去过招细节，收回到「局势 + 可选出口」并停在关节路口**；'
            : '- 有**超过 90 字、写进战斗招式细节、或把危机/战斗的逃与战预先写死**的拍 → **立刻砍掉多余过招细节，收回到「局面 + 可选出口」并停在关节路口**；',
        '- 换了之后要**重新排一遍顺序**，保证因果仍然接得上（这一拍之所以能发生，是因为上一拍留下了什么）；',
        '- **不许**为了让某一拍成立而硬加新角色 / 新地点 / 新势力 / 新前史；',
        partial
            ? `- 局部重排仅在本次剩余拍数目标（${minGoal}~${budget} 拍）内修正，不补回已演内容，也不为达到整章最少拍数而加拍。`
            : `- 自检之后如果不足 3 拍或低于目标允许下限（${minGoal} 拍），就补出**能从当前处境自然长出来的日常过渡、配角并行暗流或事后余波**来贴近目标 ${budget} 拍，而不是把同一件事硬切两半或把战斗后半截预先写死。`,
        '',
    );

    if (evolution) {
        lines.push('=== 本次的演化说明（优先满足）===', evolution, '');
    }

    if (regenerate && (rejected || beats.length)) {
        if (rejected?.scrap) {
            // ②/③ 级：整章废弃 —— 必须换一个真正立得住的设计，不能只是把原拍换个说法
            lines.push(
                '⚠⚠ 本次是**废弃这一章、重新设计**（不是局部微调）：',
                `原因：${rejected.reason || rejected.note || rejected.state}`,
                '这一章原来的设计**整体不成立** —— 所以：',
                '　· **不要**沿用原来的地点、人物组合、事件顺序；换一个在当前处境下真正立得住的开场与推进方式；',
                '　· 必须另起炉灶，重新设计开场场合、参与人物顺序与推进路径；',
                '　· 但**这一章要服务的长线目标不能丢**：它仍然要是这条长线上往前走的一段。',
                '　· 先读最近对话，看清此刻的时间、地点、在场的人与关系状态，从**能自然发生的事**起手。',
            );
            if (Array.isArray(rejected.badBeats) && rejected.badBeats.length) {
                lines.push(`　· 已被废弃的那一版拍（**仅供避免重复**，不要照着改）：${rejected.badBeats.join('；')}`);
            }
            lines.push('');
        } else if (!partial) {
            lines.push(
                '⚠ 本次是**推倒重新设计**：此前那版拍列表在实际场景中立不住（或用户要求换一版全新推进方式）。',
                '请以**此刻「近期对话最后一幕」的真实时间、地点、在场人物与关系状态**为起跑线，从头推演一条真正立得住、篇幅简练、在关节路口留足抉择余地的新方案。',
            );
            if (rejected?.note) lines.push(`问题说明：${rejected.note}`);
            lines.push('');
        } else {
            lines.push(
                '⚠ 本次是**重新设计**：正文模型在真正落笔时判定当前的拍在这个场景里站不住。',
                '请以**此刻最近对话里的真实时间、地点、在场人物与关系状态**为起点，从头推演一条真正站得住的新因果链。',
            );
            if (rejected?.note) lines.push(`它的原话：${rejected.note}`);
            lines.push('');
        }
    }

    if (partial || regenerate) {
        const curTitle = String(unwrap(main[MAIN_TITLE]) ?? '').trim();
        if (curTitle) lines.push(`当前正在演的章：「${curTitle}」${beats.length ? `（共 ${beats.length} 拍）` : ''}`);
        const curGoal = String(unwrap(main[MAIN_GOAL]) ?? '').trim();
        if (curGoal) lines.push(`当前章目标：${curGoal}`);
        lines.push('');
    }

    lines.push(
        '这一章的要求：',
        partial
            ? `- 只写剩余的 ${budget} 拍（默认按剩余的 ${budget} 拍排布${budget > 1 ? `；确不宜续排或停在重大危机路口时最多允许少 1 拍，即 ${minGoal}~${budget} 拍` : ''}，不要超过 ${budget} 拍）。`
            : `- 目标拍数为 **${budget} 拍**（默认按 ${budget} 拍排布；仅在实在无合理过渡可补或停在重大危机路口时最多允许少 1 拍，即 ${minGoal}~${budget} 拍；主线骨架偏短时用日常/过渡/并行暗流短拍补实，不把一件事硬切凑数）。`,
        '- 每拍只写 1~2 句简练提纲（约 40~90 字），交代局面变化与留给 {{user}} 的行动/抉择空间；遇开战、遇险等关节节点必须停在可选路口，不预先写死战斗流程与胜负。',
        '- 每拍独占一行，用 `1. ` 起头。',
        ...(autoSubdiv ? [
            '- **【自动细拍已开启】**：用户已勾选「自动拆细拍承接细节」——本章主线拍负责稳稳搭齐用户要求里的**所有大阶段与核心环节**（切勿为了压缩而删掉任何关键桥段或阶段），单拍仍保持简练提纲粒度即可；所有长细节、具体过程描写与展开将在本章落盘后自动分配进各拍细拍中，无需强塞进单拍正文。',
        ] : []),
        '',
        `- 整体节奏：${intensity.label} —— ${intensity.directive}`,
        '',
        '',
        '按下面格式输出，标签原样照写，且**只输出一个区块**：',
        '',
        '<StoryChapters>',
        '章标题: 〔章节标题内容〕',
        '篇章: 〔所属篇章内容〕',
        '范围: 〔本章范围内容〕',
        '章目标: 〔本章目标内容〕',
        partial ? `拍: 只填写剩余的 ${budget} 拍（目标 ${budget} 拍${budget > 1 ? `，最多允许少 1 拍即 ${minGoal}~${budget} 拍` : ''}），从 1 连续编号` : `拍: 目标 ${budget} 拍（默认按 ${budget} 拍排，仅必要时最多允许少 1 拍即 ${minGoal}~${budget} 拍），从 1 连续编号`,
        '1. 〔第一拍内容〕',
        '2. 〔第二拍内容；按实际数量继续或删减编号项〕',
        '剧情锚点: 与以上拍逐条对应，数量相同，从 1 连续编号',
        '1. 〔第一拍必须实现的剧情点〕',
        '2. 〔第二拍必须实现的剧情点；按拍数继续或删减编号项〕',
        '</StoryChapters>',
        '',
        ...DESIGN_BOTH,
    );
    return lines.join('\n');
}

/**
 * 「间章」的设计提示词：一段**日常的幕**，与主线互斥。
 * 关键差别（必须在提示词里说透，否则模型会把间章写成第二个主线）：
 *   · 不推进主线，只演生活与人物；
 *   · **不必跑完**：拍只是素材，写到合适的地方就收；
 *   · 顺手埋伏笔，但不兑现、不点破。
 */
function buildInterludeChapterSystemPrompt({ rejected = null, count = 0 } = {}) {
    const s = settings();
    const root = rootOf();
    const main = mainOf(root);
    const budget = Math.max(1, Math.min(BEAT_MAX, Math.round(toNumber(count || s.interludeBeats, 3))));
    const history = completedMainTitles(root);
    const lines = [
        '你是「故事导演」的剧情设计师，为一个正在进行的角色扮演服务。',
        '你的唯一任务：设计一段**间章** —— 夹在两条主线之间的一段日常，负责**润滑、填空**，并把与主线有关的信息递出来。',
        '规则优先级：用户在本插件里明确提出来的要求（优先满足）> 本提示词里的设计规则 > 角色卡自带设定（只作可选参考）；卡与世界书里已有的设定是**既成事实**，只能沿用、不能改写。',
        '你不写正文，只交一份给叙事者照做的演出计划。',
        '',
        ...COMMON_RULES,
        '',
    ];

    const last = String(unwrap(main[MAIN_TITLE]) ?? '').trim();
    const lastGoal = String(unwrap(main[MAIN_GOAL]) ?? '').trim();
    const lastInterlude = String(s.run.lastInterlude || '').trim();
    if (last) lines.push(`刚刚收尾的主线章：「${last}」${lastGoal ? `（章目标：${lastGoal}）` : ''}`);
    if (history.length) lines.push(`这个故事走过的章：${history.join(' → ')}`);
    if (lastInterlude) lines.push(`上一段间章是「${lastInterlude}」——这一次换一个场合与切入点，不要重演。`);
    lines.push('');

    if (rejected?.note) {
        lines.push('⚠ 正文模型上一轮报了问题：' + rejected.note, '');
    }

    lines.push(
        '一段间章的要求（**它是两条主线之间的一条缝**）：',
        '- **人就在身边**：写**刚收尾那一章里的这批人** —— {{user}} 身边的角色、他待的地方、他所属的队伍 / 家 / 铺子。作用是**润滑与填空**：让上一章的余波落地，再平移到下一章的开场。',
        '- **⚠ 不要另开一条世界线**：不跳到与主角团无关的远方城市、不写陌生人视角、不写「世界各地的平行空镜」（远方教授在归档、边境军需官在骂人 —— 那是设定集，不是间章）。',
        '- **一定要带一点与主线有关的信息**（这是它与「随便一段日常」的区别）：至少一个画面递出**真的会往下用**的东西 —— 上一章那件事的余波、一个与主线有关的决定 / 消息 / 察觉，或下一章会用到的一根线。可以含蓄、不必点破，但**不能与主线无关**。',
        '- **它不推进主线**：没有冲突升级、没有关键转折、没有新角色登场。',
        '- **不要当场兑现**那根线：埋下就好，不要解释、不要点破。',
        `- 写成 ${budget} 个**画面**：每个都能独立成一个小场景，顺序只是建议。`,
        '- **它们不是「必须完成的拍」**：叙事者可以只挑其中几个、也可以在任何一个之后收尾 —— 每个画面要自成小段落，不要写成非走完不可的锁链。',
        '- **写的是「别人在过日子」**：谁在忙什么、谁跟谁拌了嘴、谁送来了什么 —— 但都是**身边这批人**。不要把 {{user}} 写进拍里。',
        '- **场合要小**：一间铺子、一顿饭、一场雨、一次赶集 —— 就在他日常走动的范围里。',
        `- 整体节奏：${(INTENSITIES[s.intensity] || INTENSITIES.normal).label}。`,
        '',
        '按下面格式输出，标签原样照写，且**只输出一个区块**：',
        '',
        '<StoryInterludeChapter>',
        '标题: 〔间章标题内容〕',
        '场合: 〔场合内容〕',
        `拍: 共 ${budget} 个，从 1 连续编号`,
        ...Array.from({ length: budget }, (_, i) => `${i + 1}. 〔${i === 0 ? '第一个' : `第 ${i + 1} 个`}画面内容〕`),
        '</StoryInterludeChapter>',
        '',
        ...DESIGN_BOTH,
    );
    return lines.join('\n');
}

/**
 * 「史诗」（篇章）的设计提示词。
 *
 * 这是让主线不平淡的地方：先定一条**围绕 {{user}}** 的长线，章只是它的一拍。
 * 但两件事必须同时守住，否则就会走偏成「安排玩家」或「平铺直叙」：
 *   · 主角是他 —— 大势压在他与他身边的人事上；
 *   · 但不替他行动 —— 篇章写的是世界会怎么压过来，不是他会怎么做。
 */
function buildEpicSystemPrompt({ mode = 'establish', diverged = '', tone = '', chapter = 0, targetChapters = 0, keepChapters = null, adjustCurrent = false } = {}) {
    const root = rootOf();
    const main = mainOf(root);
    const epic = epicOf(root);
    const existingChapters = epicChapters(epic);
    const existingTotal = existingChapters.length;
    const written = epicChapter(epic);
    const isExtend = mode === 'extend';
    const keep = isExtend
        ? Math.max(0, Math.min(existingTotal, Math.round(toNumber(keepChapters, written))))
        : written;
    const adjustingCurrent = isExtend && adjustCurrent && keep < existingTotal;
    const adjustNo = adjustingCurrent ? keep + 1 : 0;
    const minExtendTotal = Math.max(1, keep + (adjustingCurrent ? 2 : (existingTotal > 0 ? 1 : 0)));
    const requestedTotal = Math.round(toNumber(targetChapters, 0));
    const perEpic = isExtend
        ? Math.max(minExtendTotal, Math.min(24, Math.round(toNumber(targetChapters, existingTotal + 1))))
        : (mode === 'establish'
            ? (requestedTotal > 0 ? Math.max(1, Math.min(24, requestedTotal)) : chaptersPerEpic())
            : (mode === 'evolve'
                ? (requestedTotal > 0
                    ? Math.max(Math.max(1, written), Math.min(24, requestedTotal))
                    : (existingTotal > 0 ? existingTotal : chaptersPerEpic()))
                : (existingTotal > 0 ? existingTotal : chaptersPerEpic())));
    const remainingCount = Math.max(0, perEpic - keep);
    const history = completedMainTitles(root);
    const last = String(unwrap(main[MAIN_TITLE]) ?? '').trim();
    // 二、关系阶段校准与单部步幅锁 —— establish 与 evolve 共用（audit 是"检查默认不动"，不需要）
    const paceLines = [
        '===== 二、关系阶段校准与单部步幅锁（不跳级，也不倒退） =====',
        '若本篇章涉及人物关系或感情线推进，动笔排章前**必须先对照以下「五阶关系刻度尺」**，依据近期对话与用户说明判断双方当前真实处于第几阶，并在「既成事实」中明确写出当前阶段：',
        '',
        '1. **第 1 阶 · 陌生 / 疏离期**：素昧平生、敌对戒备或纯公事往来；礼貌客套或暗中提防，无私情流动。',
        '2. **第 2 阶 · 好感期**：彼此印象不错、建立初步合作或友善往来；会有适度照顾、维护或微小细节破例，但**言行依然克制、守着体面与安全距离**，不越雷池、不暧昧撩拨。',
        '3. **第 3 阶 · 暧昧期**：打破了普通朋友 / 盟友的安全线；开始出现**隐晦或半明半暗的试探、主动示好、故意拉近距离、吃味 / 占有欲微露、言语轻撩或带分寸的肢体试探**，彼此心照不宣却**仍未挑破窗户纸、不正式表白**。',
        '4. **第 4 阶 · 喜欢 / 确立期**：借由重要契机**彻底摊开感情、挑明心意或正式表白**，确立恋人 / 道侣 / 伴侣关系，不再掩饰爱意与归属。',
        '5. **第 5 阶 · 老夫老妻 / 深契期**：不止于热恋甜腻，而是彻底互信、生死与共、习惯彼此存在——哪怕知晓对方真实的阴暗面、怪癖或坏品性也**不会厌恶或退缩，反而懂得接纳、包容甚至顺势迎合**。',
        '',
        '**硬性步幅规则（单部最多跨 1 阶，严禁跳级速通）**：',
        '- **前文铺垫尚浅 / 处于第 1～2 阶时**：',
        '  - **1 阶（陌生）→ 本部上限为 2 阶（好感）**：建立交集、改观与初步合作，不准直接暧昧或喜欢。',
        '  - **2 阶（好感）→ 本部上限为 3 阶（暧昧）**：',
        '    - 前 1～2 章先稳住好感期的克制相处、正事协作或认知误会，垫出突破前兆；',
        '    - 即使中间发生**打破好感期的关键事件**（如共历风波、遭袭护短、私下解围），事后感情升温的**最终落点也必须停在「第 3 阶 · 暧昧期」**——表现为克制破裂、眼神与距离变化、主动试探或轻微撩拨、吃味与占有欲流露、留着“就差一层窗户纸没捅破”的拉扯感；',
        `    - **严禁在第 ${perEpic} 章写成「彻底摊开感情 / 挑明表白 / 确立恋人或道侣 / 彼此托付终身」**！把「喜欢 / 摊牌」留到下一部篇章再展开。`,
        '- **处于第 3 阶（暧昧）→ 本部上限为 4 阶（喜欢 / 确立）**：前文试探与张力已攒足时，才允许在本部大高潮或末章挑明心意、摊开感情、确立关系。',
        '- **处于第 4 阶（喜欢 / 确立）→ 本部重点沉淀向 5 阶（老夫老妻 / 深契）**：写长期磨合、共扛风浪、暴露真实脾性甚至坏习惯后的互相接纳与默契迎合。',
        '- **严禁倒退重演**：若双方已处于第 3～4 阶，禁止假装前文没发生、强行回退重演第 1～2 阶的“初识破冰”。',
        '- **与外部风波 / 刺杀请求的协调**：若用户**未主动要求**遇袭/险境，禁止为了升温凭空天降炸炉、刺客或编造暗伤；若用户**明确要求**安排刺杀或风波打破现状，优先从前文既有敌对势力的动机自然长出，不可突兀空降，且**事件后的升温上限仍严格受上面“单部跨 1 阶”锁死**。',
        '',
    ];
    const lines = [
        '你是「故事导演」的**篇章设计师**，为一个正在进行的长篇角色扮演服务。',
        mode === 'establish'
            ? '你的唯一任务：**紧贴当前剧情进度，为这个故事定下接下来的这一部「篇章」**—— 它由若干「章」组成，每一章有清晰的内容与可落定的阶段结果。不写正文、不写台词、不写露骨描写。'
            : (mode === 'audit'
                ? '你的唯一任务：**检查这一部篇章还成不成立** —— 一章刚刚演完，{{user}} 未必按剧本走（可能早就偏离、甚至反着来）。'
                    + '你要判断的是：**往后还没写的那几章，在「已经发生的这些事」之后还走得通吗？**'
                : (isExtend
                    ? (adjustingCurrent
                        ? `你的唯一任务：在**完整保留前 ${keep} 章**（一字不动）、并**保持第 ${adjustNo} 章（当前正在演）主干不变而仅微调其后半段收尾衔接**的基础上，将这一部篇章**重新规划并调整为共 ${perEpic} 章**（重点统筹重排第 ${adjustNo + 1}~${perEpic} 章）。还是同一部，标题不要改。`
                        : `你的唯一任务：在**完整保留前 ${keep} 章**（已发生/已锁定，一字不动）的基础上，将这一部篇章**重新规划并调整为共 ${perEpic} 章**（聚焦统筹重排第 ${keep + 1}~${perEpic} 章，共 ${remainingCount} 章）。还是同一部，标题不要改。`)
                    : '你的唯一任务：**按 {{user}} 实际做了什么，重新校准这一部篇章**（只改**还没写**的那几章）。他不是按剧本走的，你要跟着他改。')),
        '',
        '【规则优先级】',
        '1. 用户在本插件里明确提出的要求与朱批（最高优先）',
        '2. 近期对话中的既成事实、当下处境与人物真实进度（现实起点，不可无视或倒退）',
        '3. 本提示词里的设计规则',
        '4. 角色卡与世界书里的既有设定（世界观、人设性格、势力格局与情感/关系阶梯是硬约束，只能沿用不可改写；但其中面向**单轮正文演出、数值面板、战斗骰子、强制复合绝境或极端死亡惩罚**的跑团规则，**仅作底层背景，严禁照搬成大纲每章必遇绝境、必生死搏杀的模板**）',
        '',
    ];

    if (mode === 'establish') {
        lines.push(
            '===== 一、无缝承接前文（绝不写成重新开局） =====',
            '动笔前先读取「近期对话」的**最后一幕**，锚定四件事作为起跑线：',
            '1. **当下时空与在场状态**：现在是何时何地、谁在场、手头正准备做什么、刚立下什么约定或刚留下什么未散的余波。',
            '2. **现成线头优先**：优先接住前文已经埋下、刚冒头或未收尾的线索、约定与人物关系，让新篇章从当下处境自然长出来；**禁止**无视现成约定、凭空跳时间换地图另起一套与当下无关的新事件。',
            '3. **第 1 章必须直接落地在「现在之后」**：紧接最后一幕的时间、地点与局势展开，让人一眼看出这是刚才那段剧情的自然延续。',
            '4. **正确理解「新的一部 / 防重复」**：',
            '   - 防重复防的是**重演已走过的旧桥段**和**照抄上一部的推进套路**，**不是**切断前文人物与因果。',
            '   - 鼓励沿用前文已出场的角色、未结余波与既定承诺，只是把**这一部要解决的核心命题与推进方式**翻到下一层。',
            '',
            ...paceLines,
        );
    } else if (mode === 'audit') {
        lines.push(
            '⚠ **这是一次「检查」，不是重写。默认什么都不改。**',
            '　· **先判断**：往后那几章，按现在这个局面（{{user}} 实际做了什么、哪些人还在、什么已经不可逆）还走得通吗？',
            '　· **走得通 → 一字不改地照抄回来**（标题、章内容、大高潮、伏笔、既成事实全部原样）。',
            '　· **只有真的走不通的那几章**才动它，而且要**小改**：换成**同一批人、同一处地方能自然发生的等价安排**；',
            '　　**不许引入新的灾变 / 机关 / 更大的事件**，也不许降下一个刚好解围的巧合。',
            '　· **已经写过的章一个字都不许动**（那是既成事实）；**标题也不许改**；能少改就少改，简要说明改了什么、为什么。',
            '　· ⚠ 常见病：{{user}} **已经明确**不按原计划走了，可后面的章还写着「靠他出手才成事」—— 这种才必须改'
                + '（他**只是还没走到**那一步不算，那是还没演）。',
            '',
        );
    } else if (isExtend) {
        const oldClimax = epicClimax(epic);
        const delta = perEpic - existingTotal;
        const mainBeats = beatsOf(main);
        const mainBeatNow = currentBeat(main);
        const mainGoal = String(unwrap(main[MAIN_GOAL]) ?? '').trim();
        const playedMainBeats = mainBeats.slice(0, Math.max(0, Math.min(mainBeats.length, mainBeatNow - 1)));
        lines.push(
            '===== 一、重排后续与扩充加章的协调原则（核心）=====',
            adjustingCurrent
                ? `⚠ **还是同一部，标题不要改**：当前共 ${existingTotal} 章；前 ${keep} 章**已锁定一字不动**，**第 ${adjustNo} 章正在演（只微调收尾「合」来接住后面，不动已演主干）**；本次将整部调整为 **共 ${perEpic} 章**（${delta > 0 ? `新增 ${delta} 章` : delta < 0 ? `精简 ${-delta} 章` : '总章数不变'}，统筹重排第 ${adjustNo + 1}~${perEpic} 章）。`
                : `⚠ **还是同一部，标题不要改**：当前共 ${existingTotal} 章、已锁定前 ${keep} 章；本次将整部调整为 **共 ${perEpic} 章**（${delta > 0 ? `新增 ${delta} 章` : delta < 0 ? `精简 ${-delta} 章` : '总章数不变'}，从第 ${keep + 1} 章起重新规划剩余的 ${remainingCount} 章）。`,
            ...(existingTotal ? [
                '现有章表对照（🔒 = 已锁定必须原样照抄；🔧 = 当前正在演，主干不动仅微调收尾衔接；✎ = 原计划后续章，供统筹重排参考）：',
                ...existingChapters.map((text, i) => {
                    const no = i + 1;
                    const tag = no <= keep ? '🔒' : (no === adjustNo ? '🔧' : '✎');
                    return `　${tag} 第 ${no} 章：${text}`;
                }),
            ] : []),
            ...(oldClimax ? [`原定大高潮：${oldClimax}`] : []),
            ...(adjustingCurrent && (last || mainBeats.length) ? [
                '',
                `【第 ${adjustNo} 章当前主线实况（已演部分为既成事实，绝对不可推翻）】`,
                ...(last ? [`　章名：${last}${mainGoal ? `（章目标：${mainGoal}）` : ''}`] : []),
                ...(mainBeats.length ? [`　当前进度：第 ${Math.min(mainBeatNow, mainBeats.length)}/${mainBeats.length} 拍；${playedMainBeats.length ? `已演拍：${playedMainBeats.map((b, idx) => `${idx + 1}. ${b}`).join('；')}` : '尚未演完第 1 拍'}`] : []),
            ] : []),
            '',
            '**扩充加章怎么协调「每一章的规划」与「高潮落点」（必读）**：',
            ...(adjustingCurrent ? [
                `1. **第 ${adjustNo} 章（🔧）的衔接微调铁律（解决“第 ${adjustNo} 章收尾接向旧结局、与第 ${adjustNo + 1} 章断层”的问题）**：`,
                `   - **不动已演与主干**：保留第 ${adjustNo} 章的原有舞台、开局与已经演出的情节，不改写它的前序内容；`,
                `   - **必须修改收尾「合」与转折钩子**：把第 ${adjustNo} 章原本“收束到旧第 ${adjustNo + 1} 章结局 / 把高潮彻底封死”的结尾（如「合：…」），改写成**自然引出新第 ${adjustNo + 1} 章的未尽余波、伏笔悬念或事态升级入口**，确保第 ${adjustNo} 章末尾与第 ${adjustNo + 1} 章开头无缝咬合。`,
                `2. **前 ${keep} 章原样照抄，第 ${adjustNo + 1}~${perEpic} 章打通重排**：`,
                `   - 绝不能只把原剩余章原封不动抄一遍、再往末尾硬贴一条水章；必须把第 ${adjustNo} 章的新收尾与「原有未演内容 + 本次新加内容/用户要求」打通，重新分配第 ${adjustNo + 1}~${perEpic} 章各自承担的阶段职责、舞台与矛盾，保证相邻两章不重复同一形状。`,
            ] : [
                `1. **前 ${keep} 章原样照抄，第 ${keep + 1}~${perEpic} 章打通重排**：`,
                `   - 绝不能只把原剩余章原封不动抄一遍、再往末尾硬贴一条水章；必须把「原有未演内容 + 本次新加内容/用户要求」打通，重新分配第 ${keep + 1}~${perEpic} 章各自承担的阶段职责、舞台与矛盾，保证相邻两章不重复同一形状。`,
            ]),
            `${adjustingCurrent ? '3' : '2'}. **优先协调「大高潮」的位置，严禁高潮错位、倒流或重复**：`,
            `   - **情况 A（原大高潮尚未在锁定的前 ${keep} 章里发生，且未在当前第 ${adjustNo || keep} 章完全演完）**：绝不把高潮硬挤进重排后的第一条草草甩出！若总章数增加了，优先把新增章节安排成**高潮前的蓄势、线索深挖、关系拉扯或局部交锋**（若第 ${adjustNo || keep} 章正在演，可先把它收在“引爆前夕 / 阶段破局”，把「大高潮」顺延并重标到更靠后的第 ${adjustNo ? Math.max(adjustNo + 1, perEpic - 1) : Math.max(keep + 1, perEpic - 1)} 章或合适章号），并在高潮后尽量留出收束余波与阶段归宿（除非用户另有指定）。`,
            `   - **情况 B（原大高潮已经落在锁定的前 ${keep} 章里，或正是当前第 ${adjustNo || keep} 章已经定型的核心高潮）**：绝不推翻已演主干，也不凭空另起一个与前文割裂的廉价重复高潮。请按用户要求二选一：若用户想在高潮后把余韵、代价清算、伏笔收拢与关系落地写足，就把第 ${(adjustNo || keep) + 1}~${perEpic} 章排成有推进力的**余波深化与阶段归宿**（同时把第 ${adjustNo || keep} 章的「合」改成留有余波与未尽账目）；若用户明确想把冲突再推高一层，则把第 ${(adjustNo || keep) + 1}~${perEpic} 章排成递进后的**二段真高潮与收束**，并在「大高潮」字段同步更新。`,
            `${adjustingCurrent ? '4' : '3'}. **四项字段必须随新章数联动更新**：`,
            `   - **篇章（概述）**：可顺势补充扩充后的阶段主轴；**章内容**：必须输出完整的 1~${perEpic} 条（前 ${keep} 条与原🔒内容完全一致${adjustingCurrent ? `；第 ${adjustNo} 条保持主干一致、仅顺调后半段与收尾衔接` : ''}）；`,
            '   - **大高潮**：章号必须与重排后的章表严格对应；**伏笔**：原定在后章兑现的伏笔需顺延对齐新章号，并可为新加章节补出同源伏笔；',
            '   - **既成事实**：纳入前已发生且不可撤销的事实，关系阶段仍按当前真实进度校准。',
            '',
            ...paceLines,
        );
    } else {
        lines.push(
            '⚠ **还是同一部，标题不要改**：上面给的标题就是这一部的名字，已经写过的章挂在它下面。',
            '',
            ...paceLines,
        );
    }

    lines.push(
        '===== 三、两条核心原则与铁律 =====',
        '1. **主角只有 {{user}}**：每一章都要有与他直接相关、需要他面对或参与的那一层 —— 不把整部演成某个 NPC 的个人独角戏，也不把他写成旁观背景板。',
        '2. **不替 {{user}} 做新决定，但必须承接他已表达的意图**：',
        '   - 禁止替他安排新的主观选择、台词、心理活动或越界行动（❌「他决定暗中调查」「他主动表白」）。',
        '   - **必须承接**他在近期对话中已经明确提出的打算、约定与目标，围绕这些现成轨迹去写**世界、局势与 NPC 会如何运转、回应、露出反应或递出新的互动契机与局面** —— 把局面与空间摆到他面前，然后停手。',
        '   - 不要把“世界推进”窄化为“外部危机压过来”；NPC 的主动安排、利益博弈、态度松动、习惯破例、私下试探、吃味撩拨，都是同等有力的世界动作。',
        '',
        '铁律（对所有产出都有效）：',
        '- **不许无中生有**：上下文与设定里已有的人物、地点、关系、财产、差事都是既成事实 —— 严禁为了凑剧情凭空给既有角色编造不存在的旧伤、暗疾、血仇或隐藏属性；确实需要新元素时，明说它是**新出现**的并交代合理来历。',
        '- **不许掀掉 {{user}} 正奔向的东西**：他在期待或促成某件事时，后面的安排要**沿着它走**；严禁使用「**就在…即将…之际，突然…**」把读者正在等的场面当众作废；变局要与它**并存、或在之后**。',
        '- **不许用巧合「救场」**：不降机械降神式的刚好解围；结果不好也是该有的走向，不要替角色偷偷改掉。',
        '- **不要制式化**：相邻两章不许是一个形状（避免连续出现「出意外/遇袭 → 贴身施救/相撞 → 关系升温」或「遇新人 → 派差事 → 办掉」的模板循环）。',
        '',
        '===== 四、节奏质感、事人双轨与篇章结构 =====',
        '- **不平淡，也不靠发黑硬抬**：',
        '  - 不写无推进的纯流水账，但**有进展即成立** —— 往上走（变强 / 挣到 / 被认可）、往下沉（付了代价 / 被算计）、关系挪了一格、心防松了一寸、悬念揭开一点，任何一种都算「势」；不必每章都出事、不必每章都见血或不可逆。',
        '  - 反派、阴谋、背叛与险境**按剧情自然出现，不是默认走向**；「一步步积攒 → 逐步破防或登高 → 在关键场面兑现」与「遭遇危机」同样有力。',
        '- **非危机型矛盾同样耐看**：',
        '  - 矛盾是「两样不能同时满足的拉扯」，**不等于每章都有人来找麻烦**。例如「公事分寸 vs 私心偏袒」「冷硬戒备 vs 细节失守」「误会吃味 vs 嘴硬不问」「两个都在理的立场碰撞」，往往比生硬遇袭更耐看。',
        '- **事人双轨，以「习惯破例」显情感（叙事不误，同时有人味）**：',
        '  - 推进人物关系（感情、信任、师徒、同盟）不要脱离主线硬插谈情桥段，而是让**同一件当下要办的正事**同时承载「局势推进」与「人心位移」。',
        '  - 写关系或心境推进时，**禁止只贴空泛标签**（如“感情升温”“关系拉近”“内心感动”），而是抓一个**该角色在设定或前文里原本固守的习惯、规矩或分寸**，在事务落定或关键互动后给出一个克制而具体的**小破例或事后余韵**（例：一向事毕即走的人留灯多坐了半个时辰；从不解释的人多递了一句实情；只算银钱的账册记下一笔算不清的私事），用行为细节让人物真正活起来。',
        `- **整部结构（共 ${perEpic} 章，允许阶段性归宿）**：`,
        '  - 先定下贯通整部的核心命题（这一阶段在争什么或推进哪一层关系/局面），各章分别处理它的不同层面，而不是把同一件事原地加码四遍。',
        '  - 大高潮前有实打实的积攒，之后留余波；末章收束到一个具体可落定的**当前阶段归宿**（如从好感跨进暧昧并留下未挑明的张力，而不是为了“收束”强行快进到终局摊牌）。',
        '',
    );

    if (tone) {
        lines.push(
            '===== 基调（用户选的，最高优先级的创作方针）=====',
            tone,
            '===== 基调结束 =====',
            '',
        );
    }

    if (mode === 'establish') {
        if (history.length) lines.push(`这个故事已经走过的章：${history.join(' → ')}（新的一部要接得上它们留下的后果与人物）。`);
        if (last) lines.push(`当前正在演的章：「${last}」——这一部新篇章从它之后（或以它为开场）顺势接续。`);
        if (chapter > 0) lines.push(`这部篇章从**接下来那一章**开始排：**这一次就把 ${perEpic} 章一次排满**（不是只排下一章），第 1 条是马上要发生的事。`);
        lines.push(`请先对齐「近期对话」最后一幕的时空、在场人物、未完约定与真实关系阶段，再排满 ${perEpic} 章。`);
    } else if (isExtend) {
        lines.push(adjustingCurrent
            ? `本次是**保留第 1~${keep} 章不变、微调第 ${adjustNo} 章收尾衔接、并统筹重排第 ${adjustNo + 1}~${perEpic} 章（现共 ${perEpic} 章）**：`
            : `本次是**保留前 ${keep} 章不变、重排并扩充第 ${keep + 1}~${perEpic} 章（现共 ${perEpic} 章）**：`);
        if (last) lines.push(`当前/最近一章：「${last}」`);
        if (history.length) lines.push(`已走过的章：${history.join(' → ')}`);
        const chapterGoals = completedChapterGoals(rootOf());
        if (chapterGoals.length) lines.push(`已完结各章实际达成的目标（不可撤销的事实基石）：${chapterGoals.join('；')}`);
        lines.push(
            '',
            '执行硬要求：',
            `- 第 1~${keep} 章必须**一字不改**原样保留；`,
            ...(adjustingCurrent ? [`- 第 ${adjustNo} 章保持既有舞台与已演主干不变，**必须修改其后半段与收尾「合」**，使其自然引出新第 ${adjustNo + 1} 章；`] : []),
            `- 第 ${adjustingCurrent ? adjustNo + 1 : keep + 1}~${perEpic} 章要**紧紧承接第 ${adjustingCurrent ? adjustNo : keep} 章的新收尾与近期对话真实处境**，按用户要求与朱批重新统筹，并输出完整的 ${perEpic} 条章内容。`,
        );
    } else {
        // `audit`（章末检查）与 `evolve`（重新校准）共用这段事实交代 —— 两者都要看「实际走过的路」。
        lines.push(mode === 'audit'
            ? '这一部已经演完的章、以及**每一章实际达成的目标**（审查这次的判断依据）：'
            : '本次是**重新校准**，请按下面这些事实改写篇章：');
        if (last) lines.push(`最近一章：「${last}」`);
        if (history.length) lines.push(`走过的章：${history.join(' → ')}`);
        const chapterGoals = completedChapterGoals(rootOf());
        if (chapterGoals.length) lines.push(`每一章实际达成的目标（**这是这一部真正走过的路，以它为准**）：${chapterGoals.join('；')}`);
        if (diverged) lines.push(`⚠ 偏离说明（正文模型的回报）：${diverged}`);
        lines.push(
            '',
            '⚠ **先做一次自检，再改**（这一步不能跳过）：',
            '- 拿上面「每一章实际达成的目标」回头看：**这张章表往后还走得通吗？** 如果实际剧情已经把后面某几章架空了',
            '  （该发生的事发生不了了、该出现的人不在了、代价已经被付掉了），就**改掉那几章**，不要硬圆回去。',
            '- 判据只有一条：**下一章还能从当前处境里自然长出来吗？** 长不出来就是章表要改。',
            '- ★ **「他还没做」≠「不成立」**：只看**已经写进正文的事**；他没做、还没出手只是**还没演** —— 不要据此提前作废后面的章。',
            '',
            mode === 'audit' ? '检查的原则（**默认不动，能少改就少改**）：' : '校准的原则（**大故事不丢，路线可以改**）：',
            '- 已经发生的事**不可撤销**：把它们全部并入「既成事实」，后面的一切建立在上面；',
            '- 他做过的事、他表过的态，就是这一部现在的走向 —— 不要假装没发生，也不要拉他回去；',
            mode === 'audit'
                ? '- ★ **走得通就一字不改地照抄**（这是最正常的结果）；只有真的走不通的那几章才动它，**章数不变**；'
                : '- 如果他的做法让原来那几章不成立了，就**换一条通往同一个终局的路**（保留他在乎的东西与要付的代价，改中间的路径）；',
            mode === 'audit'
                ? '- ★ 要改就**小改**：换成**同一批人、同一处地方能自然发生的等价安排**，**不许引入新的灾变 / 机关 / 更大的事件**。'
                : '- 如果他走出了一个完全没想到的方向，就**顺着他的方向重新想这部大故事的去处与终局** —— 那可能比原来的更好；',
            mode === 'evolve' && existingTotal > 0 && perEpic !== existingTotal
                ? `- ★ **只改还没写的那几章**：已经写过的章要**原样保留**（它们已经演掉了），按本次指定的 **共 ${perEpic} 章** 重新排布后续章表（同步对齐大高潮章号与伏笔章号）；`
                : `- ★ **只改还没写的那几章**：已经写过的章要**原样保留**（它们已经演掉了），章表的总章数保持为 ${perEpic} 章不要变；`,
            '- 大高潮如果落在已经写过的章上，就把它往前挪到**还没写的某一章**（一部大故事的高潮不能已经过去）。',
        );
    }

    lines.push(
        '',
        '既成事实只记录已发生、不可撤销的内容；首次设计时依据当前处境填写。',
        '按下面格式输出，标签原样照写，且**只输出一个区块**：',
        '',
        '<StoryEpic>',
        '标题: 〔篇章标题内容〕',
        '篇章: 〔篇章概述内容〕',
        `章内容: 共 ${perEpic} 条编号条目，每条对应一章，从 1 连续编号`,
        '1. 〔第一章内容〕',
        '2. 〔第二章内容；按实际数量继续或删减编号项〕',
        '大高潮: 〔高潮内容〕',
        '伏笔: 〔伏笔内容；多项用分号或换行分隔〕',
        '既成事实: 〔已确认事实内容〕',
        '</StoryEpic>',
        // ★ 检查任务要的结论：写在区块**外面**单独一行，插件只拿它给你一句可见的回执。
        ...(mode === 'audit' ? [
            '',
            '然后在区块**外面**单独写一行结论（插件会把它念给用户听）：',
            '检查: 〔检查结论内容；保持原计划时填写“照旧”〕',
        ] : []),
        '',
        ...DESIGN_BOTH,
    );
    return lines.join('\n');
}

function buildThreadSystemPrompt() {
    const s = settings();
    const root = rootOf();
    const main = mainOf(root);
    const live = liveThreads();
    const lines = [
        '你是「故事导演」的剧情设计师。',
        '你的唯一任务：设计**一条支线**——一个与主线并行、但不会抢戏的短插曲式小线。',
        '',
        ...COMMON_RULES,
        '',
        `当前主线：${String(unwrap(main[MAIN_TITLE]) ?? '').trim() || '（未开篇）'}${String(unwrap(main[MAIN_GOAL]) ?? '').trim() ? ` —— ${String(unwrap(main[MAIN_GOAL])).trim()}` : ''}`,
        `本轮聚焦：第 ${currentBeat(main)} 拍`,
    ];
    if (live.length) {
        lines.push(`已经在演的支线（新支线不要与它们撞车、不要替它们收尾）：${live.map((item) => String(unwrap(item[THREAD_FIELDS.title]) ?? item.id)).join('、')}`);
    }
    lines.push(
        '',
        '一条支线的要求：',
        '- 它必须**服务于主线**：要么给主线提供动机、线索或压力，要么让人物的关系状态发生变化；不许与主线无关地自娱自乐。',
        '- 篇幅极小：**一条支线只写一个落点**（一个画面、一次对话、一个发现），不要写成多拍的长线。',
        '- 切入要轻：从最近对话里已经有的场合、人物、物件长出来，不要凭空开一个新场景。',
        '- 它不能越过主线当前的进度：不要让第三方、秘密或冲突提前发生。',
        '- **触发支线的必须是别人**：某个 NPC 起了念头、做了件事、放了句风，而不是 {{user}} 去问了、去做了。',
        `- 节奏：${(INTENSITIES[s.intensity] || INTENSITIES.normal).label}。`,
        '',
        '按下面格式输出，标签原样照写，且**只输出一个区块**：',
        '',
        '<StoryThreads>',
        '标题: 〔支线标题内容〕',
        '目标: 〔支线目标内容〕',
        '切入: 〔切入内容〕',
        '落点: 〔收束内容〕',
        '时限: 〔建议轮数，填写数字〕',
        '</StoryThreads>',
        '',
        ...DESIGN_BOTH,
        ...DESIGN_SIDE,
    );
    return lines.join('\n');
}

function buildInterludeSystemPrompt() {
    const s = settings();
    const root = rootOf();
    const main = mainOf(root);
    return [
        '你是「故事导演」的剧情设计师。',
        '你的唯一任务：设计**一条插曲**——主线之外的一个幕间小段，用来让故事喘口气。',
        '',
        ...COMMON_RULES,
        '',
        `当前主线：${String(unwrap(main[MAIN_TITLE]) ?? '').trim() || '（未开篇）'}${String(unwrap(main[MAIN_GOAL]) ?? '').trim() ? ` —— ${String(unwrap(main[MAIN_GOAL])).trim()}` : ''}`,
        `本轮聚焦：第 ${currentBeat(main)} 拍`,
        '',
        '一条插曲的要求：',
        '- **它不推进主线**：没有冲突升级、没有关键转折、没有新角色登场。它是日常、误会、闲话、旧事回忆、节庆、赶路、闲聊。',
        '- **它是「别人在过日子」，不是「{{user}} 去做了什么」**：谁在忙什么、谁跟谁拌了嘴、听说了一件旧事、谁送来了什么。',
        '- 它要有**呼吸感**：写出人物的生活质感与性格侧面，让读者觉得这些人真的在过日子。',
        '- 它可以顺手**埋一根线**（一个以后会兑现的细节），但不要当场兑现，也不要点破。',
        `- 节奏：${(INTENSITIES[s.intensity] || INTENSITIES.normal).label}。`,
        '',
        '按下面格式输出，标签原样照写，且**只输出一个区块**：',
        '',
        '<StoryInterlude>',
        '标题: 〔插曲标题内容〕',
        '内容: 〔插曲内容〕',
        '接在: 〔第 N 拍之后或随时，N 填写实际拍号〕',
        '</StoryInterlude>',
        '',
        ...DESIGN_BOTH,
    ].join('\n');
}

async function buildUserPrompt(task, userText = '', taskOpts = {}) {
    const blocks = await collectContextBlocks(task, taskOpts);
    const anti = antiRepeatBlock(task, taskOpts);
    if (anti) blocks.push(anti);
    const ask = String(userText || '').trim();
    // ★ 钉住的用户要求（若已钉）—— 每轮都带上，这样插件自己触发的重生成也不会把它丢掉。
    const pinned = pinnedAskText(task);
    // userAskText() 会给原文加上「用户对...的要求与倾向（...）：\n」前缀，去重前须剥离前缀再比对
    const askBody = ask.replace(/^用户对[^：\n]+的要求与倾向[^\n]*：\s*\n?/, '').trim();
    const isReplanBoilerplateOnly = /^这是一次\*\*局部重排\*\*/.test(ask);
    const hasNewAsk = Boolean(ask && askBody !== pinned && !isReplanBoilerplateOnly);
    if (pinned) {
        const pinnedHint = hasNewAsk
            ? '（长期参考；若与下方「用户本次的明确要求」或「朱批」冲突，一律以下方本次要求与朱批为准）'
            : (task === 'epic'
                ? '（**每一轮都要满足**，与其它规则冲突时以它为准；请先校准当前关系阶段、严守单部最多跨 1 阶的步幅）'
                : '（**每一轮都要满足**，与原篇章/原拍或其它规则冲突时以它为准）');
        blocks.push(`=== 用户钉住的要求${pinnedHint}===\n${pinned}`);
    }
    if (ask && askBody !== pinned) {
        const askTitle = isReplanBoilerplateOnly
            ? '=== 本次局部重排说明 ==='
            : '=== 用户本次的明确要求（最高优先，与原篇章、原拍或旧要求冲突时一律以它为准）===';
        blocks.push(`${askTitle}\n${ask}`);
    }
    // ★ 0.73.0：风味开关（微澜日常 / 绯慕模式）—— 按当前任务层级分档生成专属指导；
    //   手动提交带 taskOpts.style 时以本次勾选为准，插件自动重生成未传 style 时自动继承同层钉住的风味。
    const styleFlags = taskOpts.style !== undefined
        ? (typeof normalizeStyleFlags === 'function' ? normalizeStyleFlags(taskOpts.style) : null)
        : (typeof pinnedStyleFlags === 'function' ? pinnedStyleFlags(task === 'subdiv_batch' ? 'chapter' : task) : null);
    const styleTask = task === 'subdiv_batch' ? 'subdiv' : task;
    const styleBudget = task === 'subdiv'
        ? Math.max(1, Math.min(6, Math.round(toNumber(settings().subdivCount, 2))))
        : task === 'chapter'
            ? Math.max(1, Math.round(toNumber(taskOpts.remaining || settings().beatTarget, 4)))
            : task === 'interlude'
                ? Math.max(1, Math.round(toNumber(taskOpts.count || settings().interludeBeats, 3)))
                : 0;
    const styleBlock = typeof styleDirectiveBlock === 'function' && styleFlags
        ? styleDirectiveBlock(styleFlags, styleTask, { budget: styleBudget })
        : '';
    if (styleBlock) blocks.push(styleBlock);
    // ★ 朱批（用户对上一版的不满）放在用户输入的**最后**、紧贴尾注，模型最容易照它动。
    //   它由弹窗的「对上一版的朱批」那一栏经 taskOpts 传进来（只影响这一次重生成）。
    if (taskOpts.critique) blocks.push(String(taskOpts.critique));
    const tail = {
        chapter: taskOpts.keep > 0
            ? '请先逐条核对上方的「用户要求 / 倾向」与「朱批」（最高优先，与原篇章或原章定位冲突时一律以用户为准）；再对齐「近期对话最后一幕的即时时空与余波」，确保重排第 1 拍紧接当下现场；控制每拍为 1~2 句简练提纲（约 40~90 字，不写招式与小作文），遇冲突或重大抉择停在开放路口不把结果写死；默认按剩余目标拍数排布（确不宜续排或停在重大危机路口时最多允许少 1 拍），再按上面的格式输出一个 <StoryChapters> 区块。'
            : '请先逐条核对上方的「用户要求 / 倾向」与「朱批」（最高优先，与原篇章 ▶ 定位冲突时一律以用户为准）；再对齐「近期对话最后一幕的即时时空与余波」，确保第 1 拍无缝接上最后一楼；控制每拍为 1~2 句简练提纲（约 40~90 字，不写招式与小作文），遇冲突或重大抉择停在开放路口不把结果写死；默认按用户设定的目标拍数排布（仅在无合理过渡可补或停在重大危机路口时最多允许少 1 拍），再按上面的格式输出一个 <StoryChapters> 区块。',
        thread: '请按上面的格式输出一个 <StoryThreads> 区块。',
        interlude: '请按上面的格式输出一个 <StoryInterludeChapter> 区块。',
        side: '请按上面的格式输出一个 <StoryInterlude> 区块。',
        // ★ 0.51.0：一拍细化成几格；0.69.0 / 0.72.0 / 0.72.1：双层「局面推进｜导演着墨」+ 尾巴留活口交由下一段按需衔接
        subdiv: '请先逐条核对上方的「用户要求 / 倾向」与「朱批」（最高优先；若与上一版展开或原拍默认写法冲突，一律照用户要求改），确保每一段都同时写出「【局面推进】」与面向正文模型的「【导演着墨】」（写清前因过程、围绕当前事件多写日常对话互动、点名感情提升与放慢细节）；同时严格注意**段尾留活口（不写到「两人睡去 / 入眠 / 彻底沉睡 / 散场即止」把气氛收死）**，并在第 2 段起的【导演着墨】里注明按上文情况先自然衔接/补收上一段尾巴再进入本段，最后按上面的格式输出一个 <StorySubBeats> 区块。',
        // ★ 0.74.3：整章（或剩余拍）自动规划并批量细拍
        subdiv_batch: '请先逐条核对上方的「用户要求 / 倾向」「钉住要求」与「朱批」（最高优先），把其中每一个具体细节、动作顺序、物品特征、台词意图与要求展开的内容逐一映射到本章最合适的拍与段里，确保零遗漏且不重复；由你自主判断本次评估范围内哪些拍需要细拍、哪些简短过渡拍可以跳过，以及需要细拍的拍各拆成几段（2~6 段自由决定）；每段均须采用「【局面推进】… ｜ 【导演着墨】…」双层结构，最后为每一个需要细拍的拍各输出一个带 `拍号: N` 的 `<StorySubBeats>` 区块。',
        epic: taskOpts.epicMode === 'extend'
            ? (taskOpts.adjustCurrent
                ? `请先逐条落实上方的「用户要求 / 倾向」与「朱批」（最高优先），严格保持第 1~${Math.max(0, Math.round(toNumber(taskOpts.keepChapters, 0)))} 章一字不变；保持第 ${Math.max(0, Math.round(toNumber(taskOpts.keepChapters, 0))) + 1} 章主干不变并微调其收尾「合」以顺畅引出第 ${Math.max(0, Math.round(toNumber(taskOpts.keepChapters, 0))) + 2} 章；按新目标共 ${Math.max(1, Math.round(toNumber(taskOpts.targetChapters, chaptersPerEpic())))} 章统筹重排后续章节（同步协调大高潮章号、起承转合节奏与伏笔兑现，并对齐近期对话现实处境与五阶关系真实阶段），再按上面的格式输出一个 <StoryEpic> 区块。`
                : `请先逐条落实上方的「用户要求 / 倾向」与「朱批」（最高优先），严格保持已锁定的前 ${Math.max(0, Math.round(toNumber(taskOpts.keepChapters, 0)))} 章不变；按新目标共 ${Math.max(1, Math.round(toNumber(taskOpts.targetChapters, chaptersPerEpic())))} 章统筹重排第 ${Math.max(0, Math.round(toNumber(taskOpts.keepChapters, 0))) + 1} 章起的所有后续章节（同步协调大高潮章号、起承转合节奏与伏笔兑现，并对齐近期对话现实处境与五阶关系真实阶段），再按上面的格式输出一个 <StoryEpic> 区块。`)
            : '请先落实上方的「用户要求 / 倾向」与「朱批」（最高优先），并对齐「近期对话最后一幕的现实处境」与「五阶关系真实阶段（严控单部只推 1 阶）」，再按上面的格式输出一个 <StoryEpic> 区块。',
    }[task] || '';
    if (tail) blocks.push(tail);
    return blocks.filter(Boolean).join('\n\n');
}

// 阶段九：神谕联动（生成 / 采用 / 模式注册）

/**
 * 通用对话框：把一段自建内容放进酒馆的标准弹窗里，带自定义按钮。
 *
 * 用**原生 `<dialog>`**（酒馆的弹窗就是它）而不是自己搭浮层，好处是不用处理层级 / 遮罩 / Esc：
 * 我们的面板嵌在酒馆页面里，自己搭的浮层容易被外面的层叠上下文夹住。
 *
 * @param {object} spec
 * @param {string} spec.title 窗口标题
 * @param {string|HTMLElement} spec.body 正文（HTML 字符串或现成节点）
 * @param {Array<{label:string,result:*,kind?:'ok'|'cancel',emit?:boolean}>} spec.actions 按钮
 * @returns {Promise<*>} 点中的按钮 result（emit 时会把 [data-field] 的值挂成 `result.fields`）；
 *                       按 Esc / 点遮罩关闭时回 null
 */
function storyDialog({ title, body, actions = [], wide = false }) {
    return new Promise((resolve) => {
        // 同一时间只允许一个导演弹窗：先清掉可能残留的（Esc / 切页 / 重渲染都可能留下一个开着的）。
        for (const old of document.querySelectorAll('dialog.sd-dialog')) {
            try { old.close(); } catch { /* 已经关了 */ }
            old.remove();
        }

        const dialog = document.createElement('dialog');
        // ★ 0.61.0：wide = 宽体大窗（看整部篇章那种，面板装不下的内容）
        dialog.className = wide ? 'sd-dialog sd-dialog-wide' : 'sd-dialog';
        const box = document.createElement('div');
        box.className = 'sd-dialog-box';

        const head = document.createElement('div');
        head.className = 'sd-dialog-head';
        head.textContent = title;
        box.appendChild(head);

        const content = document.createElement('div');
        content.className = 'sd-dialog-body';
        if (typeof body === 'string') content.innerHTML = body;
        else content.appendChild(body);
        box.appendChild(content);

        let settled = false;
        const finish = (value) => {
            if (settled) return;
            settled = true;
            try { dialog.close(); } catch { /* 已经关了 */ }
            dialog.remove();
            resolve(value);
        };

        const row = document.createElement('div');
        row.className = 'sd-dialog-actions';
        for (const action of actions) {
            const button = document.createElement('button');
            button.type = 'button';
            button.className = action.kind === 'ok' ? 'sd-btn sd-btn-primary' : 'sd-btn';
            button.textContent = action.label;
            button.addEventListener('click', () => {
                // emit：把表单里所有 [data-field] 读出来挂在 result 上（「按这些要求生成」那种）
                const value = action.result;
                if (action.emit && value && typeof value === 'object') value.fields = readDialogFields(content);
                // emitText：把内容里那个输入框的值直接当结果返回（给「只想收一段文字」的调用方用）
                if (action.emitText) {
                    const node = content.querySelector('[data-field="ask"], textarea, input');
                    return finish(node ? node.value : '');
                }
                finish(value);
            });
            row.appendChild(button);
        }
        box.appendChild(row);
        dialog.appendChild(box);

        // Esc 键 → 视为取消（浏览器会自己关；拦截 close 事件以便 resolve）
        dialog.addEventListener('cancel', (event) => { event.preventDefault(); finish(null); });
        // 点遮罩（dialog 本体，不含内部盒子）→ 取消
        dialog.addEventListener('click', (event) => { if (event.target === dialog) finish(null); });
        dialog.addEventListener('close', () => finish(null));

        document.body.appendChild(dialog);
        dialog.showModal();
        const first = content.querySelector('textarea, input, select');
        if (first) setTimeout(() => first.focus(), 30);
    });
}

/** 从对话框内容里读出所有 [data-field] 控件的值。 */
function readDialogFields(container) {
    const out = {};
    container.querySelectorAll('[data-field]').forEach((node) => {
        out[node.dataset.field] = node.type === 'checkbox' ? node.checked : node.value;
    });
    return out;
}

let storyGenerating = false;
/** 上一次开始生成的时间戳：用来兜住「模型请求挂死」——否则 storyGenerating 永远是 true，整个插件不动。 */
let storyGeneratingSince = 0;
/** 一次生成最多允许挂多久（毫秒）。超过就当成死了，放开闸门重试。 */
const GENERATE_WATCHDOG = 4 * 60 * 1000;

/**
 * ★ 中断生成（0.27.6，用户提的「点下这个按钮，可以中断这次请求」）。
 *
 * 怎么做才是**真的**中断：神谕的 `api.run(messages, opts)` 收 `opts.signal`，
 * 一路传给底层的 fetch（见 story-oracle 的 soCallModel）——所以我们持一个 AbortController，
 * abort 掉发出的那个请求，而不是「等它跑完再假装没看见」（那样照样烧 token）。
 *
 * 三道保险，缺一不可：
 *   · `genCtl`      —— 交给 api.run 的 signal（真正掐断网络请求）；
 *   · `genId`       —— 每次生成一个新号；结果回来时号对不上就**作废**（中断后被新的一次顶掉的情形）；
 *   · `genAborted`  —— 用户主动取消的标记：调用方据此**不记失败**（否则会白吃 90 秒退避，还弹一句「生成失败」）。
 */
let genCtl = null;
let genId = 0;
let genAborted = false;
/** 当前在生成什么（给前端那行动画用，例如「章节」「篇章检查」）。 */
let genLabel = '';
/** 这次生成开始的时间戳 + 已收到的字数（流式时能看到它在动）。 */
let genStartedAt = 0;
let genChars = 0;
/** 每秒刷新一次「生成中」那行（秒数得会走，不然看着像卡死）。 */
let genTicker = null;

/** 用户主动中断的结果标记：与「失败（null）」严格分开，免得被当成失败记进退避。 */
const ORACLE_CANCELLED = Symbol('oracle-cancelled');

/**
 * 刚刚是不是**用户主动中断**的？
 *
 * 中断是用户的选择，不是错误 —— 但生成函数只能返回 true/false，调用方看到 false 就会
 * 弹「开章失败」、或者在「当前」页记一条「上一次开章失败」。所以留一个短时间窗，
 * 让那些提示自己让开（窗口外仍按真失败处理，不会把真问题吞掉）。
 */
let genAbortedAt = 0;
function justAborted(ms = 10000) {
    return genAborted && genAbortedAt > 0 && Date.now() - genAbortedAt < ms;
}

/** 正常等待不算生成失败；手动操作需要说明具体占用者，自动检查保持安静。 */
function generationBlockReason(label = '剧情') {
    if (settings().onlyCoop && !String(label).startsWith('Coop')) return '独立 Coop 模式下不能生成剧情导演内容，请先关闭该模式。';
    if (coop?.occupies() && !String(label).startsWith('Coop')) {
        const event = coop.event?.();
        if (event) {
            const name = coop.state?.()?.profiles?.[event.characterId]?.name || '当前角色';
            return `${esc(name)} 的 Rank ${event.targetRank} Coop 事件正在进行。请到“Coop → 当前事件”完成事件，或点击“暂停演出”后再试。`;
        }
        return `Coop 正在${esc(coop.job?.label || '设计事件')}。请等待完成，或到“Coop → 当前事件”点击“中断生成”后再试。`;
    }
    if (storyGenerating && !(storyGeneratingSince && Date.now() - storyGeneratingSince > GENERATE_WATCHDOG)) {
        return `故事导演正在生成：${esc(genLabel || '剧情')}。请等待完成，或点击“中断生成”后再试。`;
    }
    return '';
}

/** 开始一次生成：顺带做看门狗检查（超时就当上一次已经死了）。 */
function beginGenerate(label = '剧情', { quiet = true } = {}) {
    const blocked = generationBlockReason(label);
    if (blocked) {
        if (!quiet) toast(blocked, 'info');
        return false;
    }
    if (storyGenerating) {
        const hung = storyGeneratingSince && Date.now() - storyGeneratingSince > GENERATE_WATCHDOG;
        if (!hung) return false;
        console.warn(`[故事导演] 上一次生成已经挂了 ${Math.round((Date.now() - storyGeneratingSince) / 1000)} 秒，判定为死掉，放开闸门重试。`);
        storyGenerating = false;
        storyGeneratingSince = 0;
    }
    storyGenerating = true;
    storyGeneratingSince = Date.now();
    genId++;
    genAborted = false;
    genLabel = String(label || '剧情');
    genStartedAt = Date.now();
    genChars = 0;
    try { genCtl = new AbortController(); } catch { genCtl = null; }
    if (genTicker) { clearInterval(genTicker); genTicker = null; }
    genTicker = setInterval(() => { renderBusyBar(); }, 1000);
    renderBusyBar();
    return genId;
}

function endGenerate(ownerToken) {
    if (ownerToken !== genId) return;
    storyGenerating = false;
    storyGeneratingSince = 0;
    if (genTicker) { clearInterval(genTicker); genTicker = null; }
    genCtl = null;
    genLabel = '';
    genStartedAt = 0;
    genChars = 0;
    renderBusyBar();
}

/**
 * 用户点了「中断」：掐断请求 + 立刻放开闸门（不等它 reject，用户可以马上重来）。
 * ⚠ 不要在这里推进 genId —— 保留它，让刚才那次回来的结果能被认出「还是它」而作废。
 */
function abortGenerate() {
    if (!storyGenerating) { toast('现在没有正在进行的生成。', 'info'); return; }
    const label = genLabel || '剧情';
    genAborted = true;
    genAbortedAt = Date.now();
    try { genCtl?.abort(); } catch { /* 已经结束 */ }
    // 立刻放开闸门：底层 fetch 的 reject 不一定立刻回来，用户不该干等
    if (genTicker) { clearInterval(genTicker); genTicker = null; }
    storyGenerating = false;
    storyGeneratingSince = 0;
    genCtl = null;
    genLabel = '';
    genStartedAt = 0;
    genChars = 0;
    console.info(`[故事导演] 用户中断了「${label}」这次生成。`);
    toast(`已中断「${label}」这次生成。`, 'info');
    renderBusyBar();
}


/**
 * 生成失败的退避表：key → { at, ms }。
 * ⚠ 以前是个「只加不减」的 Set —— 一次偶发失败（网络抖一下 / 神谕吐不出格式）就把那一路生成
 * **永久**关掉，而且悄无声息。这正是「主线一直不生成」的主因。
 * 现在改成有时间窗的退避：窗口内不重试（省调用），窗口一过自动放行。
 *
 * ★ 0.27.13：**上游报错（容量耗尽 / 限流）退避更久** —— 那种错几十秒内好不了，
 *   而我们每次重试都是一个 100 KB 量级的大请求（真事故：一次 `upstream_capacity_exhausted`
 *   之后每隔 90 秒重烧一次，全是白烧）。
 */
const failedKeys = new Map();
/** ★ 0.32.1：最近一次请求的字数（system + user）—— 失败时一起报出来，能看出是不是请求太肥。 */
let lastRequestChars = 0;
/**
 * ★ 0.63.0（用户提的）：**最近几次真正交出去的设计请求原文**（system + user 两条），
 * 面板上「👁 提示词」直接看，不用开控制台。
 *
 * 只放内存（最多 6 条，按聊天分）—— 里面是世界书 + 对话全文，落盘既没必要也占地方。
 * 记的是 `configuredSystemPrompt()` 处理之后的**最终** system（字段改写、钉住的要求都在里面了），
 * 不是面板上那段模板。
 */
const ORACLE_REQUEST_KEEP = 6;
const oracleRequests = [];
const ORACLE_TASK_LABELS = { epic: '篇章', chapter: '章', interlude: '间章', subdiv: '细分', thread: '支线', side: '插曲' };

function rememberOracleRequest({ task, system, user }) {
    oracleRequests.push({
        at: Date.now(),
        chat: chatKey(),
        task: String(task || ''),
        system: String(system ?? ''),
        user: String(user ?? ''),
    });
    while (oracleRequests.length > ORACLE_REQUEST_KEEP) oracleRequests.shift();
}
const GENERATE_RETRY_BACKOFF = 90 * 1000;
const PROVIDER_RETRY_BACKOFF = 5 * 60 * 1000;
function markFailed(key, ms = GENERATE_RETRY_BACKOFF) { failedKeys.set(key, { at: Date.now(), ms }); }
function clearFailed(key) { failedKeys.delete(key); }
/** 失败时按「是不是上游的锅」挑退避窗口。 */
function markFailedFromError(key, error) {
    // ★ 0.32.1：**传输层**失败（连不上 / 被掐断 / 超时）跟上游报错一样，几十秒内好不了 ——
    //   以前它走 90 秒那一档，于是每 1.5 分钟重烧一次 100 KB 量级的大请求（用户看到的「一直生成失败」）。
    markFailed(key, (error?.providerError || transportErrorOf(error)) ? PROVIDER_RETRY_BACKOFF : GENERATE_RETRY_BACKOFF);
}
/** 正在生成中的标记（异步期间不再重复排队）。与失败退避分开存，语义不混。 */
const pendingGenerates = new Set();
const isPending = (key) => pendingGenerates.has(key);
const markPending = (key) => pendingGenerates.add(key);
const clearPending = (key) => pendingGenerates.delete(key);

/**
 * ★ 0.32.1：把「上一次为什么失败」记下来 —— 面板 / `why()` / 诊断页都要说这一句。
 *
 * 真事故：用户只看到反复的「生成失败：Network request failed.」，既不知道锅在中转，
 * 也不知道插件还会重试几次、等多久。这里把判定结果落进 `run.lastError`。
 */
function noteGenerateFailure(error) {
    const s = settings();
    const transport = transportErrorOf(error);
    const provider = !!error?.providerError;
    const host = (String(error?.message || '').match(/https?:\/\/([^/\s)]+)/) || [])[1] || '';
    s.run.lastError = {
        at: Date.now(),
        atCount: aiMessageCount(),
        task: String(genLabel || ''),
        kind: transport ? 'transport' : (provider ? 'provider' : 'other'),
        message: String(error?.message || error || '').replace(/\s+/g, ' ').slice(0, 200),
        上游: host,
        请求字数: lastRequestChars,
        backoffMs: transport || provider ? PROVIDER_RETRY_BACKOFF : GENERATE_RETRY_BACKOFF,
    };
    save();
    console.warn('[故事导演] 生成失败：', s.run.lastError);
    return s.run.lastError;
}

/**
 * ★ 0.32.1：失败的说法分三种 —— 传输层 / 上游报错 / 其它。
 * 用户原话是「一直生成失败」，而真正该告诉他的是「中转把请求掐了，5 分钟内不再重试」。
 */
function failureToastText(info) {
    const mins = Math.max(1, Math.round(toNumber(info?.backoffMs, GENERATE_RETRY_BACKOFF) / 60000));
    if (info?.kind === 'transport') {
        return `连不上上游${info.上游 ? `（${info.上游}）` : ''}：请求被掐断或超时`
            + `${info.请求字数 ? `（这次请求 ${Math.round(info.请求字数 / 1000)}k 字）` : ''} —— ${mins} 分钟内不再重试。`
            + '也可以先去「故事神谕」换个模型 / 中转，或把它的最大回复长度调小。';
    }
    if (info?.kind === 'provider') return `上游报错：${info.message || '（没说原因）'} —— ${mins} 分钟内不再重试。`;
    return `生成失败：${info?.message || '未知原因'}`;
}

function isBackingOff(key) {
  const hit = failedKeys.get(key);
  if (!hit) return false;
  const ms = Math.max(0, Math.round(toNumber(hit.ms, GENERATE_RETRY_BACKOFF)));
  if (Date.now() - Math.round(toNumber(hit.at, 0)) > ms) { clearFailed(key); return false; }
  return true;
}

function oracleApi() { return window.StoryOracleAPI; }

/**
 *  0.41.10：**设计调用至少给这么多输出预算。**
 *
 * 为什么（查过神谕的实现）：它给 gemini-3 系做过一个「输出地板」—— 思考 token 记在 max_tokens 里，
 * 顶棚小了会被思考吃光，于是 200 空回复 / 被截断（区块没有闭合标签，正是「没解析到区块」的常见真因）。
 * 但那个地板**只在 direct 出口生效**；走「连接配置」的用户拿不到。
 * 我们这一侧兜一层：篇章 / 章表 / 拍那一套结构化输出本来就不短，至少 4096。
 * （神谕认 `run(messages, {maxTokens})`；direct 路径上它自己还会再往上抬，只升不降。）
 */
const DESIGN_MIN_MAX_TOKENS = 4096;
const AUTO_SUBDIV_MIN_MAX_TOKENS = 8192;
function designMaxTokens(minFloor = DESIGN_MIN_MAX_TOKENS) {
    const floor = Math.max(DESIGN_MIN_MAX_TOKENS, Math.round(toNumber(minFloor, DESIGN_MIN_MAX_TOKENS)));
    try {
        const st = oracleApi()?.context?.getSettings?.();
        const want = Number(st?.maxTokens);
        return Math.max(floor, Number.isFinite(want) && want > 0 ? Math.round(want) : 0);
    } catch { return floor; }
}

/**
 *  0.41.10：**这次调用是从哪个出口出去的** —— 失败时写进日志，报障一眼能分诊。
 *
 * 以前我们的报错文案甩锅给「卡片的预设 / 破限」，可这条通道**根本不经过酒馆预设**
 * （`direct` 是裸请求、`profile` 是连接配置，都不跑提示词管理器）。与其猜，不如把出口摊开。
 */
function oracleExitInfo() {
    try {
        const st = oracleApi()?.context?.getSettings?.();
        if (!st) return null;
        const direct = st.mode === 'direct';
        return {
            出口: direct ? 'direct（直连端点，不经过酒馆预设）' : 'profile（连接配置，不经过酒馆预设）',
            模型: direct ? String(st.model || '') : '（见那条连接配置）',
            长度上限: Number.isFinite(Number(st.maxTokens)) ? Number(st.maxTokens) : null,
            实际请求上限: designMaxTokens(),
            温度: st.sendTemperature ? Number(st.temperature) : '（未覆盖）',
        };
    } catch { return null; }
}

/**
 * 从用户在神谕窗口里打的那句话里嗅出任务类型。
 * ⚠ system 提示词与 user 尾注必须用**同一个**判定，否则会出现「system 要插曲格式、user 尾注要
 * <StoryChapters>」这种自相矛盾的要求（模型只能两套格式对撞）。
 */
function taskFromText(userText) {
    const ask = String(userText || '').trim();
    if (/支线|旁支|side/i.test(ask)) return 'thread';
    if (/插曲|幕间|日常/i.test(ask)) return 'interlude';
    return 'chapter';
}

/** onSend（神谕窗口里的「故事导演」模式）只给任务，上下文由神谕自己带。 */
function modeSystemPrompt(userText) {
    const task = taskFromText(userText);
    if (task === 'thread') return buildThreadSystemPrompt();
    if (task === 'interlude') return buildInterludeSystemPrompt();
    return buildChapterSystemPrompt();
}

function configuredSystemPrompt(builtin, options = {}) {
    const s = settings();
    const target = Math.max(BEAT_MIN, Math.min(BEAT_MAX, Math.round(toNumber(s.beatTarget, 4))));
    const epicTotal = options.targetChapters
        ? Math.max(1, Math.min(24, Math.round(toNumber(options.targetChapters, chaptersPerEpic()))))
        : chaptersPerEpic();
    return configureDesignPrompt(builtin, {}, { beatTarget: target, beatBudget: (options.keep > 0 && options.remaining > 0) ? Math.max(1, Math.min(target, Math.round(options.remaining))) : target,
        interludeBeats: Math.max(1, Math.min(BEAT_MAX, Math.round(toNumber(s.interludeBeats, 3)))), chaptersPerEpic: epicTotal,
        intensity: (INTENSITIES[s.intensity] || INTENSITIES.normal).label, tone: toneDirective(s.tone), ...options });
}

/** 借神谕的模型连接裸调用一次（不带任何上下文 → 我们自己把上下文拼进去）。 */
async function askOracle({ task = 'chapter', userText = '', regenerate = false, rejected = null, keep = 0, remaining = 0, quiet = true, ephemeralSystem = '', taskOpts = {} } = {}) {
    const api = oracleApi();
    if (typeof api?.run !== 'function') {
        if (!quiet) toast('没有可用的模型连接——需要启用「故事神谕」扩展。也可以在主线上直接手写。', 'warning');
        return null;
    }
    const myId = genId, ctl = genCtl, origin = chatKey();
    const current = () => !genAborted && !ctl?.signal?.aborted && myId === genId && origin === chatKey();
    const user = await buildUserPrompt(task, userText, taskOpts);
    const builtin = ephemeralSystem || (task === 'thread' ? buildThreadSystemPrompt()
        : task === 'side' ? buildInterludeSystemPrompt()
            : task === 'interlude' ? buildInterludeChapterSystemPrompt({ rejected, count: taskOpts.count })
                // ★ 0.51.0：把某一拍拆成几格（写细一点）
                : task === 'subdiv' ? buildSubdivSystemPrompt({ beat: taskOpts.beat, rejected })
                    // ★ 0.74.3：整章（或剩余拍）自动判断并批量细拍
                    : task === 'subdiv_batch' ? buildAutoSubdivSystemPrompt({ minBeat: taskOpts.minBeat, maxBeat: taskOpts.maxBeat })
                        : buildChapterSystemPrompt({ regenerate, rejected, keep, remaining: Math.max(0, Math.round(toNumber(remaining, 0))), preserveCurrent: Boolean(taskOpts.preserveCurrent), autoSubdiv: Boolean(taskOpts.autoSubdiv) }));
    const system = configuredSystemPrompt(builtin, {
        task, regenerate, rejected, keep, remaining,
        epicMode: taskOpts.epicMode,
        ...(taskOpts.targetChapters ? { targetChapters: taskOpts.targetChapters } : {}),
        ...(taskOpts.keepChapters !== undefined && taskOpts.keepChapters !== null ? { keepChapters: taskOpts.keepChapters } : {}),
        ...(taskOpts.adjustCurrent ? { adjustCurrent: true } : {}),
    });
    if (!current()) return ORACLE_CANCELLED;
    lastRequestChars = String(system).length + String(user).length;
    // ★ 0.63.0：留一份原文给「👁 提示词」看（只放内存，最多 6 条）；
    //   带 typeof 守卫：测试把 askOracle 单独切出来跑时没有这个函数。
    if (typeof rememberOracleRequest === 'function') rememberOracleRequest({ task, system, user });
    // ⚠ **绝不往神谕窗口里写东西**（这一条是补事故）。
    //   这里以前用 api.appendReply() 把「导演请求全文」和「模型原始回复」追加进神谕的对话里 ——
    //   后果有两个，都很难绷：
    //     ① 神谕窗口里会冒出一大段**正文**（模型偶尔不按 <StoryChapters> 输出而写成散文，也会被原样贴进去）；
    //     ② 那两条是 assistant 消息、还会 persistConvo() 存进聊天，等于把导演的提示词污染进神谕自己的历史。
    //   神谕的 api.run() 是**裸调用**（只带我们给的这两条消息、不带它的对话），所以想不留痕根本不用它提供机制 ——
    //   不发 appendReply 就够了。真要排查，看控制台与面板「诊断」页（生成闸门 / 世界书 / 实际注入的引导全文）。
    if (!quiet) console.debug(`[故事导演] 本次生成（${task}）的提示词与原始回复不写入神谕窗口；需要排查见面板「诊断」页。`);
    // ★ 0.27.6：把中断信号交下去（真掐断请求），并顺手接住流式进度让前端那行会动。
    let result;
    try {
        result = await api.run([
            { role: 'system', content: system },
            { role: 'user', content: user },
        ], {
            signal: ctl?.signal,
            onDelta: (full) => { if (current()) genChars = String(full || '').length; },
            //  0.41.10：设计调用至少 4096 输出预算（见 designMaxTokens 的说明）；批量细拍至少 8192 防截断
            maxTokens: designMaxTokens(task === 'subdiv_batch' ? AUTO_SUBDIV_MIN_MAX_TOKENS : DESIGN_MIN_MAX_TOKENS),
        });
    } catch (error) {
        if (!current()) {
            console.info('[故事导演] 这次生成被中断（用户取消），结果不再采用。');
            return ORACLE_CANCELLED;
        }
        throw error;   // 真失败：仍按原来的路子交给调用方（toast + 退避）
    }
    // ⚠ 必须同时判 `genAborted`：万一底层**不理会** signal（老版本神谕 / 非 fetch 路径），
    //   迟到的结果照样会 resolve —— 只比 genId 拦不住它（中断并不推进 genId）。
    if (!current()) {
        console.info('[故事导演] 这次生成的结果已作废（用户中断 / 期间被新的一次生成取代）。');
        return ORACLE_CANCELLED;
    }
    // ★ 0.27.13：**上游把错误塞在 200 的流里**（真事故：`upstream_capacity_exhausted`）。
    //   以前这会一路走到「没解析到 <StoryXxx> 区块」—— 排查方向全错。现在直接说清是谁的锅。
    const text = String(result ?? '');
    const providerErr = providerErrorOf(text);
    if (providerErr) {
        const short = providerErr.replace(/\s+/g, ' ').slice(0, 120);
        //  0.41.10：把这次的出口一并打出来（direct / profile、模型、长度上限）
        console.warn(`[故事导演] 神谕**上游**报错（不是格式问题）：${providerErr}\n出口：${JSON.stringify(oracleExitInfo())}\n原始返回：${text.slice(0, 800)}`);
        const error = new Error(`上游报错 —— ${short}（这不是格式问题；稍后重试，或先换个模型 / 中转）`);
        error.providerError = true;
        throw error;
    }
    if (!text.trim()) {
        console.warn(`[故事导演] 神谕返回了空内容（多半是上游报错 / 被截断）。出口：${JSON.stringify(oracleExitInfo())}`);
        const error = new Error('神谕这次返回了**空内容**（多半是上游报错或被截断）—— 稍后重试，或先换个模型 / 中转');
        error.providerError = true;
        throw error;
    }
    return text;
}

/**
 * ★ 0.27.13：从返回体里认出**上游报错**。
 *
 * 为什么要它（查过一次真事故）：「一直生成失败」—— 但 LLM 调用日志里 `ok: true`、
 * HTTP 200，**错误是塞在 SSE 流里的**：
 *   `{"error":{"message":"...upstream... exhausted its capacity...","code":"upstream_capacity_exhausted"}}`
 * 我们只是把它当字符串收下，然后报成「没解析到 <StoryChapters> 区块」——
 * 于是排查方向全错（看着像插件格式问题，其实是中转的上游挂了）。
 *
 * 判据很保守：**只有当文本里没有正经 `<StoryXxx>` 区块时**才去看 `error` 字段，
 * 免得模型正文里碰巧提到 "error" 就被误判。
 *
 * @returns {string} 上游的错误说明（没有就空串）
 */
function providerErrorOf(text) {
    const s = String(text ?? '');
    if (/<Story[A-Za-z]+>/.test(s)) return '';        // 有正经区块 → 不是报错
    const msg = s.match(/"error"[\s\S]{0,600}?"message"\s*:\s*"([^"]{4,300})"/);
    if (msg) return msg[1];
    const code = s.match(/"error"[\s\S]{0,300}?"code"\s*:\s*"([A-Za-z_][A-Za-z0-9_]{3,60})"/);
    return code ? code[1] : '';
}

/**
 * ★ 0.38.8（别人报的「没解析到 <StoryEpic> 区块，换什么都没用」）：
 * 失败时**说清是哪一种**，并把原文存档 —— 以前四种原因共用一句「没解析到区块」。
 *
 * 收口处（只此一处）：四个生成器（篇章 / 章 / 支线 / 插曲 / 间章）失败时都调它。
 * `extra` 用来补「区块在、但字段对不上」时那句细节（把认出的字段名列给用户看）。
 */
function reportBlockFailure(tag, raw, extra = '') {
    const s = settings();
    //  0.41.10：把「这次从哪个出口出去的」一起存下来（direct/profile、模型、长度上限）——
    //   以前报障只说「没区块」，谁也不知道是截断、还是模型压根没理格式。
    const exit = oracleExitInfo();
    s.run.lastRawReply = { tag, at: aiMessageCount(), text: String(raw ?? '').slice(0, 4000), exit };
    save();
    const info = storyBlockFailure(raw, tag);
    const reason = extra || info.hint || `回复里没有可用的 <${tag}> 区块`;
    console.info(`[故事导演] 没拿到可用的 <${tag}>（${info.kind}）：${reason}\n出口：${JSON.stringify(exit)}\n原始回复：\n${raw}`);
    toast(`没拿到 <${tag}>：${reason}。原文已存进诊断（控制台 / __storyDirector.state().上次原始回复）。`, 'warning');
    return info.kind;
}

/**
 * 解析并采用一条主线。
 *
 * ★ `keep` 的语义（这一条是补事故的）：
 *   · `undefined`（默认）→ **自动**：这一章已经演过几拍就保住几拍，新给的拍接在**后面**。
 *     —— 以前默认是 0，于是任何没显式传 keep 的路径都会把已演的拍全丢掉、拍号回到 1：
 *        用户演到第 2 拍、主线一重生成，就被打回第 1 拍重来。
 *   · `0` → **整章重来**（拍号从 1 开始）。只在「重新生成本章」这种明确说了推倒重写的入口用。
 *   · `>0` → 强制保留前 N 拍（「只重排剩下的拍」用）。
 *
 * `restart: true` 是 `keep: 0` 的显式写法（更不容易被误读），两者都表示整章重来。
 */
async function applyChapter(chapter, { live = null, quiet = false, keep = undefined, restart = false, preserveCurrent = false } = {}) {
    const s = settings();
    const fresh = Array.isArray(chapter?.[MAIN_BEATS]) ? chapter[MAIN_BEATS] : [];
    const previous = mainState(live);
    const old = beatsOf(previous);
    // 已经真的演过几拍：以 MVU 里的「当前拍 - 1」为准（这是唯一的真相来源）
    const activeBeatNow = Math.max(1, Math.min(Math.max(1, old.length), currentBeat(previous)));
    const alreadyPlayed = Math.max(0, Math.min(old.length, activeBeatNow - 1));
    const prevFinished = old.length > 0
        && (currentBeat(previous) > old.length || truthy(previous[KEY_CHAPTER_DONE]) || truthy(previous[MAIN_CLOSED]));
    const adoptNextAfterFinished = !restart && (keep === undefined || keep === null) && prevFinished;
    const played = restart || keep === 0 || adoptNextAfterFinished
        ? 0                                                   // 明确整章重来，或上一章已演完 → 新章从第 1 拍起
        : (keep === undefined || keep === null
            ? alreadyPlayed                                   // 默认：保住已演的，接着往后排
            : Math.max(0, Math.min(old.length, Math.round(toNumber(keep, 0)))));
    const keepActiveCursor = Boolean(preserveCurrent && played > 0 && !prevFinished);
    const nextBeat = keepActiveCursor ? Math.min(played, activeBeatNow) : played + 1;
    if (!fresh.length && played <= 0) {
        if (!quiet) toast('这一章没有拍列表，没有采用。', 'warning');
        return false;
    }
    // ★ 0.70.2：上一章已经演完、直接采用新章时，先把上一章补记进章节史并推进篇章进度（幂等，不重复 +1）。
    if (adoptNextAfterFinished) {
        if (await rememberChapter(previous, { live })) archiveFinishedEpic(live);
    }
    // 先把新给的拍裁到剩下的额度里，再拼接：这样总拍数**永远**不超过 BEAT_MAX，
    // 与注入（renderMainSection 的 maxBeats）和状态机（beats.length）三处同源。
    // 保住已演过的、只换掉后面的 —— 算法在 model.js 里（纯函数，可离线测）。
    const beats = mergeBeats(old, played, fresh, BEAT_MAX);
    const oldAnchors = anchorsOf(previous), freshAnchors = anchorsOf(chapter);
    const anchors = mergeBeats(old.map((beat, i) => oldAnchors[i] || beat), played,
        fresh.map((beat, i) => freshAnchors[i] || beat), BEAT_MAX);
    const fields = {
        [MAIN_TITLE]: played > 0 ? (String(unwrap(previous[MAIN_TITLE]) ?? '').trim() || chapter[MAIN_TITLE]) : chapter[MAIN_TITLE],
        [MAIN_ARC]: played > 0 ? (String(unwrap(previous[MAIN_ARC]) ?? '').trim() || chapter[MAIN_ARC]) : chapter[MAIN_ARC],
        [MAIN_SCOPE]: played > 0 ? (String(unwrap(previous[MAIN_SCOPE]) ?? '').trim() || chapter[MAIN_SCOPE]) : chapter[MAIN_SCOPE],
        [MAIN_GOAL]: played > 0 ? (String(unwrap(previous[MAIN_GOAL]) ?? '').trim() || chapter[MAIN_GOAL]) : chapter[MAIN_GOAL],
        [MAIN_BEATS]: beats,
        [MAIN_ANCHORS]: anchors,
        [KEY_BEAT]: nextBeat,
        [KEY_BEAT_DONE]: false,
        [KEY_CHAPTER_DONE]: false,
        [KEY_READY]: false,
        ...(played === 0 ? { [MAIN_CLOSED]: false } : {}),
        [KEY_REVIEW]: REVIEW_PASS,
        [KEY_REVIEW_NOTE]: '',
        [MAIN_STARTED]: played > 0 ? (String(unwrap(previous[MAIN_STARTED]) ?? '') || new Date().toISOString()) : new Date().toISOString(),
        [MAIN_ENDED]: '',
        // ★ 0.51.0 / 0.52.0：拍表变了 → 细分跟着作废。
        //   只保留**已经演过的那几拍**的细分（它们没被重排）；
        //   第 played+1 拍起是新排的内容，旧分镜对不上了 —— 直接丢掉（用户提的）。
        //   「重新生成本章」= played 0 → 整表清空。
        [SUBDIV]: null,
        [SUBDIV_TABLE]: subdivTableRaw((() => {
            const kept = {};
            const prep = subdivTable(previous);
            for (const [no, entry] of Object.entries(prep)) if (Number(no) <= played) kept[no] = entry;
            return kept;
        })()),
    };
    await patchMain(fields, { live });
    const rt = s.run;
    rt.focusBeat = nextBeat;
    markBeatTurn(rt);
    rt.outlineReceipt = null;
    rt.outlineHold = '';
    // ★ **只有真的开出一章**（played === 0）才播「这一章」的基准：
    //   重排剩下的拍（played > 0）只是改后面的内容，不该把这一章的时钟与审查额度一起重置 ——
    //   以前这里无条件写，于是①级重排会把 `redesigns` 清零（升级梯永远升不上去）、
    //   把 `chapterOpenedAt` 推到当轮（余波 / 支线 warmup 的时钟被重排搅乱）。
    if (played === 0) {
        rt.chapterOpenedAt = rt.beatAt;
        // ★ 0.27.3：整章重来时把「同一拍卡住」的旧提醒也清掉（它指的是上一章那一拍）。
        rt.focusStale = '';
        rt.setupNote = '';
        rt.beatNote = '';
        // 支线／插曲的节奏基准一起播在开章这一刻：这一个间隔之内只推主线，
        // 满了一个间隔才开始考虑往里面插配菜（挂机/狂点都不会提前）。
        rt.threadAt = rt.beatAt;
        rt.interludeAt = rt.beatAt;
        // 新的一章 = 审查额度重新算（见 handleBeatReview：计数按「章」累计）
        rt.chapterId = `c${rt.beatAt}`;
        rt.reviewStrikes = 0;
        rt.reviewStrikesFor = rt.chapterId;
        rt.epicRewroteFor = '';
    }
    if (!rt.chapterId) rt.chapterId = `c${rt.beatAt}`;      // 老存档兜底：至少有个身份
    save();
    syncMainInjection();
    if (!panel?.hidden) render();
    if (!quiet) {
        toast(keepActiveCursor
            ? `已保留前 ${played} 拍（当前仍停在第 ${nextBeat} 拍），仅更新第 ${played + 1} 拍起的后续收尾（共 ${beats.length} 拍）。`
            : (played > 0
                ? `已重排第 ${played + 1} 拍起的内容（共 ${beats.length} 拍，前 ${played} 拍没动）。`
                : `已开新章「${chapter[MAIN_TITLE]}」（${beats.length} 拍），从下一轮开始引导。`), 'success');
    }
    return true;
}

async function applyThread(thread, { live = null, quiet = false } = {}) {
    const id = thread.id || nextId(threadsState().map((item) => item.id), 't');
    await patchEntry('支线', id, thread, { live });
    if (!quiet) toast(`已接入支线「${String(thread[THREAD_FIELDS.title] || id)}」。`, 'success');
    syncMainInjection();
    if (!panel?.hidden) render();
    return true;
}

async function applyInterlude(interlude, { live = null, quiet = false } = {}) {
    const id = interlude.id || nextId(interludesState().map((item) => item.id), 'i');
    await patchEntry('插曲', id, interlude, { live });
    if (!quiet) toast(`已安排插曲「${String(interlude[INTERLUDE_FIELDS.title] || id)}」。`, 'success');
    syncMainInjection();
    if (!panel?.hidden) render();
    return true;
}

/** 采用一段间章：进间章幕、写盘、把节奏基准一起播下。 */
async function applyInterludeChapter(chapter, { live = null, quiet = false } = {}) {
    const s = settings();
    // ★ 0.70.2：用户演完当前主线章的全部拍后，若没点「本章收尾」而是直接「开一段间章」，
    //   在收起主线前先补记本章并推进篇章进度（幂等，已记过不会重复 +1）；章还没演完时不动篇章进度。
    const prevMain = mainState(live);
    const prevBeats = beatsOf(prevMain);
    if (prevBeats.length > 0 && !truthy(prevMain[MAIN_CLOSED])
        && (currentBeat(prevMain) > prevBeats.length || truthy(prevMain[KEY_CHAPTER_DONE]))) {
        if (await rememberChapter(prevMain, { live })) archiveFinishedEpic(live);
    }
    const beats = Array.isArray(chapter?.[IL.beats]) ? chapter[IL.beats] : [];
    const fields = { ...emptyInterlude(), ...chapter, [IL.active]: true, [IL.beat]: 1, [IL.beatDone]: false, [IL.done]: false, [IL.ready]: false };
    await patchInterlude(fields, { live });
    await patchMain({ [MAIN_CLOSED]: true, [KEY_READY]: false }, { live });
    const rt = s.run;
    rt.mode = 'interlude';
    // ★ 0.27.3：每段新间章都从第 1 个画面重新算 —— 绝不允许沿用上一段（或主线）的拍号；
    //   顺手清掉主线留下的那两条一次性备注，免得在间章注入里冒出来。
    rt.focusInterlude = 1;
    rt.focusStale = '';
    rt.setupNote = '';
    rt.beatNote = '';
    markBeatTurn(rt);
    rt.interludeAt = rt.beatAt;
    rt.lastInterlude = String(chapter?.[IL.title] ?? '').trim();
    // ★ 0.50.0：刚在弹窗里钉下的间章要求，绑到**这一段**上（换了标题也不算「换了一段」）。
    if ((s.run.gapPin || hasStyleFlags(s.run.gapStylePin)) && s.run.gapPinPending) {
        s.run.gapPinFor = rt.lastInterlude;
        s.run.gapPinPending = false;
    }
    // ⚠ 不在这里动审查额度：章的身份与额度由 applyChapter 在**真开出下一章**时统一重置
    //   （进间章只是主线收着，回主线时才会开新章）。
    save();
    syncInterludeWrites();
    syncMainInjection();
    if (!panel?.hidden) render();
    if (!quiet) {
        toast(beats.length
            ? `已开间章「${rt.lastInterlude || '日常'}」（${beats.length} 个日常画面，不必全演）。`
            : `已开间章「${rt.lastInterlude || '日常'}」。`, 'success');
    }
    return true;
}

/** 生成一段间章（与主线互斥的那一幕）。 */
async function generateInterludeChapter({ quiet = true, userText = '', force = false, rejected = null, critique = '', count = 0, style = undefined, reviewAfter = false } = {}) {
    if (!mvu()?.getMvuData) {
        if (!quiet) toast('MVU 未加载：先确认酒馆助手与 MVU 装好了、这个聊天有变量。', 'warning');
        return false;
    }
    // ★ 0.60.2（用户提的）：这次要几个画面由弹窗决定（不传就用设定里的默认值）。
    const want = Math.max(1, Math.min(BEAT_MAX, Math.round(toNumber(count || settings().interludeBeats, 3))));
    if (want !== settings().interludeBeats) { settings().interludeBeats = want; save(); }
    const key = `interlude-chapter:${chatKey()}`;
    if (!force && isBackingOff(key)) return false;
    const generateToken = beginGenerate('间章', { quiet });
    if (!generateToken) return false;
    if (quiet) toast('正在请故事神谕设计一段间章…');
    const origin = chatKey();
    try {
        let raw = await askOracle({ task: 'interlude', rejected, quiet, userText, taskOpts: { critique, count: want, ...(style !== undefined ? { style } : {}) } });
        if (raw === ORACLE_CANCELLED) return false;          // 用户中断：不记失败、不弹错
        if (raw === null) { markFailed(key); return false; }
        if (origin && chatKey() !== origin) {
            console.info('[故事导演] 生成期间切换了聊天，这段间章（属于旧聊天）没有落盘。');
            return false;
        }
        let blocks = parseBlocks(raw, 'StoryInterludeChapter');
        let chapter = blocks.length
            ? interludeChapterFromBlock(blocks[blocks.length - 1], { beatBudget: want })
            : null;
        if (!chapter) {
            reportBlockFailure('StoryInterludeChapter', raw);
            markFailed(key);
            return false;
        }
        if (reviewAfter && typeof maybeReviewAndRewriteDraft === 'function') {
            endGenerate(generateToken);
            const reviewed = await maybeReviewAndRewriteDraft({
                task: 'interlude',
                raw,
                draftText: wrapDraftBlock('StoryInterludeChapter', blocks[blocks.length - 1]),
                styleFlags: style !== undefined ? style : pinnedStyleFlags('interlude'),
                userAsk: userText,
                pinnedAsk: pinnedAskText('interlude'),
                userCritique: critique,
                origin,
                regenerateRaw: async (handoff) => {
                    const rwToken = beginGenerate('重写·间章', { quiet: false });
                    if (!rwToken) return null;
                    try {
                        return await askOracle({ task: 'interlude', rejected, quiet: false, userText, taskOpts: { critique: handoff, count: want, ...(style !== undefined ? { style } : {}) } });
                    } finally { endGenerate(rwToken); }
                },
            });
            if (reviewed?.cancelled) return false;
            if (reviewed?.rewriteFailed) { toast('间章重写失败，未改动当前状态。', 'warning'); return false; }
            if (reviewed?.rewritten) {
                raw = reviewed.raw;
                blocks = parseBlocks(raw, 'StoryInterludeChapter');
                chapter = blocks.length ? interludeChapterFromBlock(blocks[blocks.length - 1], { beatBudget: want }) : null;
                if (!chapter) { reportBlockFailure('StoryInterludeChapter', raw); markFailed(key); return false; }
            }
        }
        clearFailed(key);
        await applyInterludeChapter(chapter, { quiet: false });
        return true;
    } catch (error) {
        console.debug('[故事导演] 生成间章失败', error);
        const failure = noteGenerateFailure(error);
        toast(failureToastText(failure), failure.kind === 'other' ? 'error' : 'warning');
        markFailedFromError(key, error);
        return false;
    } finally {
        // ★ 0.50.0：这一次生成结束了（成功时 applyInterludeChapter 已经把 gapPinFor 绑到新标题）。
        //   失败 / 中断时也要落这个旗，否则「等生成」会一直挂着，钉子永远不按标题自动失效。
        if (settings().run.gapPinPending) { settings().run.gapPinPending = false; save(); }
        endGenerate(generateToken);
        if (panel && !panel.hidden) render();
    }
}

/** 细分表里的一条 → 存档形状（中文字段名）。 */
function subdivRaw(entry) {
    return {
        [SD.title]: String(entry?.title ?? '').trim(),
        // ★ 0.53.0：把「分析」也存下来 —— 面板与弹窗会显示它，重排时也知道当初为什么这么拆。
        [SD.plan]: String(entry?.plan ?? '').trim(),
        [SD.items]: Array.isArray(entry?.items) ? entry.items.slice() : [],
        [SD.current]: Math.max(1, Math.round(toNumber(entry?.current, 1))),
    };
}

/** 整张表 → 存档形状；空了就写 null（不留空对象给注入和面板）。 */
function subdivTableRaw(table) {
    const out = {};
    for (const [beat, entry] of Object.entries(table || {})) {
        const items = Array.isArray(entry?.items) ? entry.items.filter(Boolean) : [];
        if (!items.length) continue;
        out[String(beat)] = subdivRaw(entry);
    }
    return Object.keys(out).length ? out : null;
}

/**
 * ★ 0.52.0：写/改**某一拍**的细分 —— 其它拍已经预排好的那份不动。
 * 顺手把 0.51 的老字段 `细分` 清掉（它只认当前拍，留着会两边打架）。
 */
async function writeSubdivEntry(beat, entry) {
    const table = subdivTable(mainState());
    const key = Math.max(1, Math.round(toNumber(beat, 1)));
    table[key] = { ...entry, beat: key };
    await patchMain({ [SUBDIV_TABLE]: subdivTableRaw(table), [SUBDIV]: null });
}

/** 删掉某一拍的细分（演完 / 放弃那一拍时用）。 */
async function dropSubdivEntry(beat) {
    const table = subdivTable(mainState());
    const key = Math.max(1, Math.round(toNumber(beat, 1)));
    if (!table[key]) return false;
    delete table[key];
    await patchMain({ [SUBDIV_TABLE]: subdivTableRaw(table), [SUBDIV]: null });
    return true;
}

/** 清空整张细分表（换章 / 重排拍 / 换篇章时用）。 */
async function clearSubdivTable() {
    await patchMain({ [SUBDIV_TABLE]: null, [SUBDIV]: null });
}

/**
 * ★ 0.51.0 / 0.52.0 / 0.54.0：生成**某一拍**的细分 —— 先分析它，再把它展开成几段。
 *
 * 与其它生成器的区别：它**不动拍表**，只往 `主线.细分表[拍号]` 里塞一份分镜；
 * 可以提前给还没演到的拍排好（到那一拍自动生效，不用停下来生成）；演完最后一段，
 * 这一拍照常算落地，回到原来的拍表（见 landMainBeat）。
 */
async function generateSubdiv({ quiet = true, userText = '', force = false, critique = '', beat: wantBeat = 0, style = undefined, reviewAfter = false } = {}) {
    if (!mvu()?.getMvuData) {
        if (!quiet) toast('MVU 未加载：先确认酒馆助手与 MVU 装好了、这个聊天有变量。', 'warning');
        return false;
    }
    const main = mainState();
    const beats = beatsOf(main);
    const beat = Math.max(1, Math.round(toNumber(wantBeat, 0)) || currentBeat(main));
    if (!beats.length || beat > beats.length) {
        if (!quiet) toast('还没有可细分的拍 —— 先开篇、开章，或者用「设计下一章」。', 'warning');
        return false;
    }
    const key = `subdiv:${chatKey()}`;
    if (!force && isBackingOff(key)) return false;
    const generateToken = beginGenerate('细分', { quiet });
    if (!generateToken) return false;
    if (quiet) toast('正在请故事神谕把这一拍拆细…');
    const origin = chatKey();
    try {
        let raw = await askOracle({ task: 'subdiv', quiet, userText, taskOpts: { critique, beat, ...(style !== undefined ? { style } : {}) } });
        if (raw === ORACLE_CANCELLED) return false;          // 用户中断：不记失败、不弹错
        if (raw === null) { markFailed(key); return false; }
        if (origin && chatKey() !== origin) {
            console.info('[故事导演] 生成期间切换了聊天，这份细分（属于旧聊天）没有落盘。');
            return false;
        }
        let blocks = parseBlocks(raw, 'StorySubBeats');
        const limit = Math.max(1, Math.min(6, Math.round(toNumber(settings().subdivCount, 2))));
        let subdiv = blocks.length ? subdivFromBlock(blocks[blocks.length - 1], { beat, limit }) : null;
        if (!subdiv) {
            reportBlockFailure('StorySubBeats', raw);
            markFailed(key);
            return false;
        }
        if (reviewAfter && typeof maybeReviewAndRewriteDraft === 'function') {
            endGenerate(generateToken);
            const reviewed = await maybeReviewAndRewriteDraft({
                task: 'subdiv',
                raw,
                draftText: wrapDraftBlock('StorySubBeats', blocks[blocks.length - 1]),
                styleFlags: style,
                userAsk: userText,
                userCritique: critique,
                origin,
                regenerateRaw: async (handoff) => {
                    const rwToken = beginGenerate('重写·细分', { quiet: false });
                    if (!rwToken) return null;
                    try {
                        return await askOracle({ task: 'subdiv', quiet: false, userText, taskOpts: { critique: handoff, beat, ...(style !== undefined ? { style } : {}) } });
                    } finally { endGenerate(rwToken); }
                },
            });
            if (reviewed?.cancelled) return false;
            if (reviewed?.rewriteFailed) { toast('细分重写失败，未改动当前状态。', 'warning'); return false; }
            if (reviewed?.rewritten) {
                raw = reviewed.raw;
                blocks = parseBlocks(raw, 'StorySubBeats');
                subdiv = blocks.length ? subdivFromBlock(blocks[blocks.length - 1], { beat, limit }) : null;
                if (!subdiv) { reportBlockFailure('StorySubBeats', raw); markFailed(key); return false; }
            }
        }
        clearFailed(key);
        // ★ 0.52.0：按拍号写进细分表（其它拍的预排不动）；提前排的也是这条路。
        //   注意写入的是**归一化**的那份（table 里读出来就是 normalized，写回去要转成中文字段）。
        await writeSubdivEntry(beat, {
            title: subdiv[SD.title] || '',
            plan: subdiv[SD.plan] || '',
            items: subdiv[SD.items],
            current: 1,
        });
        syncMainInjection();
        if (!panel?.hidden) render();
        const count = Array.isArray(subdiv[SD.items]) ? subdiv[SD.items].length : 0;
        const name = String(subdiv[SD.title] ?? '').trim();
        const ahead = beat > currentBeat(mainState());
        toast(ahead
            ? `第 ${beat} 拍已预排 ${count} 段${name ? `「${name}」` : ''} —— 演到这一拍时自动生效，不用再生成。`
            : `第 ${beat} 拍已展开成 ${count} 段${name ? `「${name}」` : ''} —— 每演完一段照常写回报，走完就回主线。`, 'success');
        return true;
    } catch (error) {
        console.debug('[故事导演] 生成细分失败', error);
        const failure = noteGenerateFailure(error);
        toast(failureToastText(failure), failure.kind === 'other' ? 'error' : 'warning');
        markFailedFromError(key, error);
        return false;
    } finally {
        endGenerate(generateToken);
        if (panel && !panel.hidden) render();
    }
}

/**
 * ★ 0.74.3：批量把自动细拍结果写进 `主线.细分表`。
 * replaceRange=true 时，先清空 [minBeat, maxBeat] 范围内的旧细拍再写入本次结果；
 * 范围外（例如已演完的前 keep 拍）的细分一律原样保留。
 */
async function writeSubdivEntriesBatch(entries, { minBeat = 1, maxBeat = 8, replaceRange = false } = {}) {
    const table = subdivTable(mainState());
    const lo = Math.max(1, Math.round(toNumber(minBeat, 1)));
    const hi = Math.max(lo, Math.round(toNumber(maxBeat, 8)));
    if (replaceRange) {
        for (const rawKey of Object.keys(table)) {
            const no = Math.round(toNumber(rawKey, 0));
            if (no >= lo && no <= hi) delete table[rawKey];
        }
    }
    const writtenBeats = [];
    let totalSegments = 0;
    for (const [rawKey, entry] of Object.entries(entries || {})) {
        const no = Math.round(toNumber(entry?.beat ?? rawKey, 0));
        const items = Array.isArray(entry?.items) ? entry.items.map((x) => String(x ?? '').trim()).filter(Boolean) : [];
        if (!no || no < lo || no > hi || !items.length) continue;
        table[no] = {
            beat: no,
            title: String(entry?.title ?? '').trim(),
            plan: String(entry?.plan ?? '').trim(),
            items,
            current: 1,
        };
        writtenBeats.push(no);
        totalSegments += items.length;
    }
    writtenBeats.sort((a, b) => a - b);
    await patchMain({ [SUBDIV_TABLE]: subdivTableRaw(table), [SUBDIV]: null });
    return { writtenBeats, totalSegments };
}

/**
 * ★ 0.74.3：整章（或剩余拍）自动规划并批量生成细拍。
 * 由模型以全局视角自主判断哪些拍需要细拍、各分几段（2~6 段），
 * 将用户长要求中的全部细节无遗漏落入对应拍的细分表。
 */
async function generateAutoSubdivs({
    quiet = false,
    userText = '',
    critique = '',
    style = undefined,
    minBeat = 1,
    maxBeat = 0,
    replaceRange = false,
    origin = '',
} = {}) {
    if (!mvu()?.getMvuData) {
        if (!quiet) toast('MVU 未加载：先确认酒馆助手与 MVU 装好了、这个聊天有变量。', 'warning');
        return false;
    }
    const main = mainState();
    const beats = beatsOf(main);
    if (!beats.length) {
        if (!quiet) toast('当前还没有主线拍表，无法自动生成细拍。', 'warning');
        return false;
    }
    const lo = Math.max(1, Math.min(beats.length, Math.round(toNumber(minBeat, 1))));
    const hi = maxBeat > 0
        ? Math.max(lo, Math.min(beats.length, Math.round(toNumber(maxBeat, beats.length))))
        : beats.length;
    const chatOrigin = origin || chatKey();
    if (chatOrigin && chatKey() !== chatOrigin) return false;
    const generateToken = beginGenerate('自动细拍', { quiet });
    if (!generateToken) return false;
    toast(`主线已就绪，正在按你的细节要求自动规划第 ${lo}~${hi} 拍的细拍…`, 'info');
    try {
        const raw = await askOracle({
            task: 'subdiv_batch',
            quiet,
            userText,
            taskOpts: {
                critique,
                minBeat: lo,
                maxBeat: hi,
                ...(style !== undefined ? { style } : {}),
            },
        });
        if (raw === ORACLE_CANCELLED) return false;
        if (raw === null) return false;
        if (chatOrigin && chatKey() !== chatOrigin) {
            console.info('[故事导演] 自动细拍期间切换了聊天，本次结果未落盘。');
            return false;
        }
        const parsed = subdivBatchFromRaw(raw, { minBeat: lo, maxBeat: hi, maxItemsPerBeat: 6 });
        if (parsed.skipped) {
            if (replaceRange) await writeSubdivEntriesBatch({}, { minBeat: lo, maxBeat: hi, replaceRange: true });
            syncMainInjection();
            if (panel && !panel.hidden) render();
            toast(`模型评估本次第 ${lo}~${hi} 拍均无需细拍${parsed.reason ? `（${parsed.reason}）` : ''}，已保持主线原貌。`, 'info');
            return true;
        }
        if (!parsed.count) {
            reportBlockFailure('StorySubBeats', raw, '未解析到带有效「拍号: N」的 <StorySubBeats> 区块；主线章已保留，可在「主线 → 细分」里点「一键自动细拍本章」重试。');
            return false;
        }
        const { writtenBeats, totalSegments } = await writeSubdivEntriesBatch(parsed.entries, {
            minBeat: lo,
            maxBeat: hi,
            replaceRange,
        });
        syncMainInjection();
        if (panel && !panel.hidden) render();
        toast(`已自动为第 ${writtenBeats.join('、')} 拍生成细拍（共 ${writtenBeats.length} 拍 / ${totalSegments} 段），演到对应拍时自动生效。`, 'success');
        return true;
    } catch (error) {
        console.debug('[故事导演] 自动细拍生成失败', error);
        const failure = noteGenerateFailure(error);
        toast(`自动细拍未完成（主线章已保留）：${failureToastText(failure)}`, failure.kind === 'other' ? 'error' : 'warning');
        return false;
    } finally {
        endGenerate(generateToken);
        if (panel && !panel.hidden) render();
    }
}

/**
 * 两个生成弹窗**共用**的尾部提示 —— 避免同一句话在两处一字不差地抄一遍。
 *
 * 弹窗是一次只出现一个的，所以它们各自必须自解释；但「这句话本身」只该有一个出处：
 *   · `pinHint(scope)` —— 「记住它」= 钉住这次填的要求，之后**插件自己触发**的重生成也不会丢；
 *     括号里那句是各自的情形（篇章跟到换一部、章节换章就失效），所以由调用方给；
 *   · `CRITIQUE_HINT` —— 朱批是**一次性的**，想长期生效就写进「要求」再按「记住它」。
 */
function pinHint(scope) {
    return `💡 <b>「记住它」</b>= 以后每次重生成（${scope}）都会带上这些要求，不会被覆盖。`;
}
const CRITIQUE_HINT = '✍️ <b>朱批只批这一版</b>：想让某条要求往后一直生效，就写在上面「要求」里再按「记住它」。';

/** ★ 0.73.0：全部要求弹窗共用的「风味开关（微澜日常 / 绯慕模式）」区块。 */
function renderStyleFlavorControls(initial = null, task = 'chapter') {
    const s = normalizeStyleFlags(initial);
    const hint = styleFlavorHint(s, task);
    const levels = Object.entries(FEIMU_LEVELS)
        .map(([val, label]) => `<option value="${esc(val)}" ${s.feimuLevel === val ? 'selected' : ''}>${esc(label)}</option>`)
        .join('');
    return `
        <div class="sd-style-bar">
            <div class="sd-style-bar-title">风味开关<b>（可选，独立于上方手写要求，可单开或叠开；按当前层级自动适配写法）</b></div>
            <div class="sd-style-bar-row">
                <label class="sd-style-toggle">
                    <input type="checkbox" data-field="weilan" ${s.weilan ? 'checked' : ''}>
                    <span>微澜日常</span>
                    <small>人物反差 · 旧事回响</small>
                </label>
                <label class="sd-style-toggle">
                    <input type="checkbox" data-field="feimu" ${s.feimu ? 'checked' : ''}>
                    <span>绯慕模式</span>
                    <small>暧昧升温 · 依关系阶段</small>
                </label>
                <label class="sd-style-level"${s.feimu ? '' : ' hidden'}>
                    <span>浓度</span>
                    <select data-field="feimuLevel">${levels}</select>
                </label>
            </div>
            <p class="sd-style-bar-desc"${hint ? '' : ' hidden'}>${esc(hint)}</p>
        </div>
    `;
}

/** 绑定风味开关的显隐与层级实时说明。 */
function bindStyleFlavorControls(container, task = 'chapter') {
    const weilanEl = container?.querySelector?.('[data-field="weilan"]');
    const feimuEl = container?.querySelector?.('[data-field="feimu"]');
    const levelEl = container?.querySelector?.('[data-field="feimuLevel"]');
    const levelWrap = container?.querySelector?.('.sd-style-level');
    const descEl = container?.querySelector?.('.sd-style-bar-desc');
    if (!weilanEl && !feimuEl) return;
    const sync = () => {
        const cur = normalizeStyleFlags({
            weilan: Boolean(weilanEl?.checked),
            feimu: Boolean(feimuEl?.checked),
            feimuLevel: levelEl?.value || 'balanced',
        });
        if (levelWrap) levelWrap.hidden = !cur.feimu;
        if (descEl) {
            const text = styleFlavorHint(cur, task);
            descEl.textContent = text;
            descEl.hidden = !text;
        }
    };
    weilanEl?.addEventListener('change', sync);
    feimuEl?.addEventListener('change', sync);
    levelEl?.addEventListener('change', sync);
    sync();
}

/** 从弹窗提交的 fields 里读取风味开关（未提交 fields 时返回 undefined）。 */
function readStyleFlagsFromFields(fields) {
    if (!fields || typeof fields !== 'object') return undefined;
    if (fields.weilan === undefined && fields.feimu === undefined && fields.feimuLevel === undefined) return undefined;
    return normalizeStyleFlags({
        weilan: Boolean(fields.weilan),
        feimu: Boolean(fields.feimu),
        feimuLevel: fields.feimuLevel,
    });
}

/** 统一渲染弹窗顶部的「📌 已钉住的要求 / 风味」提示条。 */
function formatPinnedBanner(text, style, scopeNote = '每轮都会带上，不会被重生成覆盖') {
    const ask = String(text || '').trim();
    const summary = styleFlagsSummary(style);
    if (!ask && !summary) return '';
    const parts = [];
    if (summary) parts.push(`【风味：${esc(summary)}】`);
    if (ask) parts.push(esc(ask));
    return `<p class="sd-dialog-pin">📌 <b>已钉住的要求</b>（${scopeNote}）：<br>${parts.join('<br>')}</p>`;
}

/** ★ 0.74.0：全部要求弹窗共用的「生成后先审稿再落盘」开关。 */
function renderReviewOptionControl() {
    const checked = Boolean(settings().reviewAfterGenerateDefault);
    const modelLabel = describeCriticApiConfig(settings().criticApi);
    return `
        <label class="sd-review-toggle">
            <input type="checkbox" data-field="reviewAfter" ${checked ? 'checked' : ''}>
            <span>🔍 生成后先由审稿编辑审一遍（弹出审核确认单，可改完再重写或直接采纳初稿）</span>
            <small>审稿连接：${esc(modelLabel)}</small>
        </label>
    `;
}

/** 从弹窗提交的 fields 里读取 reviewAfter 布尔值。 */
function readReviewFlagFromFields(fields) {
    return Boolean(fields && typeof fields === 'object' && fields.reviewAfter);
}

/** ★ 0.74.3：章节弹窗共用的「自动拆细拍承接长细节」开关。 */
function renderAutoSubdivOptionControl(checked = false) {
    return `
        <label class="sd-review-toggle sd-autosubdiv-toggle">
            <input type="checkbox" data-field="autoSubdiv" ${checked ? 'checked' : ''}>
            <span>🧩 自动拆细拍承接长细节（生成主线后，由模型自主判断哪几拍要细拍、各分 2~6 段）</span>
            <small>适合写了大量剧情细节并要求展开时勾选：主线保持简练骨架，全部细节自动无遗漏落进对应拍的细拍</small>
        </label>
    `;
}

/** 从弹窗提交的 fields 里读取 autoSubdiv 布尔值。 */
function readAutoSubdivFlagFromFields(fields) {
    return Boolean(fields && typeof fields === 'object' && fields.autoSubdiv);
}

/** 构造可供审稿核查的纯净区块文本。 */
function wrapDraftBlock(tag, inner) {
    const body = String(inner ?? '').trim();
    return body ? `<${tag}>\n${body}\n</${tag}>` : '';
}

/** 发起一次独立审稿请求（复用 beginGenerate/abortGenerate 顶部进度条与中断按钮）。 */
async function runCriticReviewCall({
    task = 'chapter',
    draftText = '',
    styleFlags = null,
    userAsk = '',
    pinnedAsk = '',
    userCritique = '',
    keep = 0,
    keepChapters = 0,
    adjustCurrent = false,
    replacingEpic = false,
    epicMode = '',
    preserveCurrent = false,
    quiet = false,
} = {}) {
    const taskLabel = DIRECTOR_TASK_LABELS[task] || '剧情设计';
    const token = beginGenerate(`审稿·${taskLabel}`, { quiet });
    if (!token) return { blocked: true };
    const myCtl = genCtl;
    const myId = genId;
    const origin = chatKey();
    const isAlive = () => !genAborted && !myCtl?.signal?.aborted && myId === genId && origin === chatKey();
    try {
        const cfg = normalizeCriticApiConfig(settings().criticApi);
        const contextBlocks = await collectContextBlocks(task, {
            replacingEpic,
            regenerate: false,
            keep,
            epicMode,
            preserveCurrent,
        });
        if (!isAlive()) return { cancelled: true };
        const systemPrompt = buildDirectorCriticSystemPrompt({
            task,
            styleFlags,
            customCorePrompt: cfg.customSystemPrompt,
            keep,
            adjustCurrent,
            keepChapters,
        });
        const userMessage = buildDirectorCriticUserMessage({
            task,
            draftText,
            contextBlocks,
            userAsk,
            pinnedAsk,
            styleFlags,
            userCritique,
        });
        const startedAt = Date.now();
        const rawCritique = await requestCriticCompletion(
            cfg,
            [
                { role: 'system', content: systemPrompt },
                { role: 'user', content: userMessage },
            ],
            {
                signal: myCtl?.signal,
                onDelta: (full) => { if (isAlive()) genChars = String(full || '').length; },
                label: `审稿·${taskLabel}`,
                oracleApi,
            },
        );
        if (!isAlive()) return { cancelled: true };
        const parsed = parseDirectorCritique(rawCritique);
        return {
            ...parsed,
            rawCritique,
            elapsedMs: Date.now() - startedAt,
            modelLabel: describeCriticApiConfig(cfg),
        };
    } catch (error) {
        if (!isAlive() || error?.cancelled) return { cancelled: true };
        return { error };
    } finally {
        endGenerate(token);
    }
}

/** 事后「🔍 审稿并重写」前的即时意见输入窗（可留空直接全盘体检，或填意见后再审 / 直接按意见重写）。 */
async function openPreReviewDialog({
    task = 'chapter',
    draftText = '',
    initialNote = '',
} = {}) {
    const taskLabel = DIRECTOR_TASK_LABELS[task] || '剧情设计';
    const body = document.createElement('div');
    body.className = 'sd-critic-dialog';
    body.innerHTML = `
        <p class="sd-dialog-note">你可以先写下对当前「${esc(taskLabel)}」的<b>即时意见或修改侧重</b>再开始审稿；如果觉得没必要走独立审稿，也可以填完意见后直接点「⚡ 不审稿直接按意见重写」。</p>
        <details class="sd-fold sd-critic-draft">
            <summary>查看当前已保存的${esc(taskLabel)}</summary>
            <div class="sd-fold-body"><pre class="sd-critic-draft-pre">${esc(draftText)}</pre></div>
        </details>
        <label class="sd-dialog-field">
            <span>你的即时意见 / 重点指示<b>（选填；留空 = 让审稿编辑按默认标准全盘体检）</b></span>
            <textarea data-field="userCritique" rows="4" placeholder="例如：&#10;· 角色这里语气太软了，帮我重点查有没有 OOC / 无依据媚 {{user}}&#10;· 我觉得第 3 拍太拖了，改成私下试探、节奏慢一点&#10;· 保留人物拌嘴细节，只删掉多余的路人冲突">${esc(initialNote)}</textarea>
        </label>
        <p class="sd-dialog-hint">当前审稿来源：<b>${esc(describeCriticApiConfig(settings().criticApi))}</b>。点击「🔍 开始审稿」后仍会弹出修改单确认窗，你可以继续补充意见或再重审一遍。</p>
    `;
    return await storyDialog({
        title: `🔍 审稿与即时意见 · ${taskLabel}`,
        body,
        wide: true,
        actions: [
            { label: '取消', result: null, kind: 'cancel' },
            { label: '⚡ 不审稿直接按意见重写', result: { action: 'directRewrite' }, emit: true },
            { label: '🔍 开始审稿（带以上意见）', result: { action: 'review' }, kind: 'ok', emit: true },
        ],
    });
}

/** 弹出审稿确认弹窗（允许直接删改批注、补充即时意见重审或一起交给重写，或直接采纳初稿）。 */
async function openCriticConfirmDialog({
    task = 'chapter',
    draftText = '',
    critiqueResult = null,
    isPreSave = true,
    initialUserNote = '',
} = {}) {
    const taskLabel = DIRECTOR_TASK_LABELS[task] || '剧情设计';
    const passed = Boolean(critiqueResult?.passed);
    const secs = critiqueResult?.elapsedMs ? `${(critiqueResult.elapsedMs / 1000).toFixed(1)}s` : '';
    const meta = [critiqueResult?.modelLabel || '', secs].filter(Boolean).join(' · ');
    const body = document.createElement('div');
    body.className = 'sd-critic-dialog';
    body.innerHTML = `
        <div class="sd-critic-head">
            <span class="sd-critic-verdict ${passed ? 'is-pass' : 'is-rewrite'}">${passed ? 'PASS · 建议直接采纳' : 'REWRITE · 建议按单重写'}</span>
            ${meta ? `<span class="sd-critic-meta">${esc(meta)}</span>` : ''}
        </div>
        ${critiqueResult?.summary ? `<p class="sd-dialog-note"><b>总评：</b>${esc(critiqueResult.summary)}</p>` : ''}
        <details class="sd-fold sd-critic-draft">
            <summary>查看本次待审${esc(taskLabel)}初稿</summary>
            <div class="sd-fold-body"><pre class="sd-critic-draft-pre">${esc(draftText)}</pre></div>
        </details>
        <label class="sd-dialog-field">
            <span>审稿修改意见单<b>（可直接删掉不想改的条目或补充要求；点「按修改单重写」时按这里的内容执行）</b></span>
            <textarea data-field="critique" rows="10">${esc(critiqueResult?.cleanCritique || '')}</textarea>
        </label>
        <label class="sd-dialog-field">
            <span>你的即时意见 / 补充修改要求<b>（选填：可点「🔄 带意见重审」重新体检，或直接点重写一并最高优先交给执笔模型）</b></span>
            <textarea data-field="userNote" rows="3" placeholder="例如：&#10;· 漏了一点：这段不能这么收尾，人物应该保持嘴硬心软&#10;· 第 2 条不用改，把重点放在压住第 3 拍节奏&#10;· 按这条新意见重新帮我审一遍">${esc(initialUserNote)}</textarea>
        </label>
        <p class="sd-dialog-hint">${isPreSave
            ? '初稿尚未写入存档：你可以<b>直接采纳</b>（不再调模型）、填写即时意见<b>🔄 带意见重审</b>，或<b>按单重写一版再落盘</b>。'
            : '当前方案尚未改动：你可以填写即时意见<b>🔄 带意见重审</b>，或确认修改单后保留【必须保留的亮点】并按单重写覆盖（篇章会自动留历史快照可随时回退）。'}</p>
    `;
    const actions = isPreSave
        ? [
            { label: '取消（不采用）', result: null, kind: 'cancel' },
            { label: '直接采纳这版初稿', result: { action: 'adopt' }, kind: passed ? 'ok' : undefined },
            { label: '🔄 带意见重审', result: { action: 'reReview' }, emit: true },
            { label: '按修改单重写并采用', result: { action: 'rewrite' }, kind: passed ? undefined : 'ok', emit: true },
        ]
        : [
            { label: '取消（保持原样）', result: null, kind: 'cancel' },
            { label: '🔄 带意见重审', result: { action: 'reReview' }, emit: true },
            { label: '按修改单重写', result: { action: 'rewrite' }, kind: 'ok', emit: true },
        ];
    return await storyDialog({
        title: `🔍 审稿确认 · ${taskLabel}`,
        body,
        wide: true,
        actions,
    });
}

/** 合并前后即时意见 / 补充批注，避免重审与重写期间丢失重点。 */
function mergeCriticNotes(...parts) {
    const out = [];
    const seen = new Set();
    for (const part of parts) {
        const clean = String(part || '').trim();
        if (!clean || seen.has(clean)) continue;
        seen.add(clean);
        out.push(clean);
    }
    return out.join('\n\n');
}

/**
 * 事前审稿流程：生成器产出候选 raw 后（落盘前），先跑独立审稿 → 弹确认框（支持即时意见重审）→ 按需带着修改单再调一次重写。
 * 调用前应确保已释放当前 generateToken，避免用户阅读批注期间锁死看门狗。
 */
async function maybeReviewAndRewriteDraft({
    task = 'chapter',
    raw = '',
    draftText = '',
    styleFlags = null,
    userAsk = '',
    pinnedAsk = '',
    userCritique = '',
    keep = 0,
    keepChapters = 0,
    adjustCurrent = false,
    replacingEpic = false,
    epicMode = '',
    preserveCurrent = false,
    origin = '',
    regenerateRaw = null,
} = {}) {
    const taskLabel = DIRECTOR_TASK_LABELS[task] || '剧情设计';
    toast(`初稿已就绪，正在用 ${describeCriticApiConfig(settings().criticApi)} 审稿「${taskLabel}」…`, 'info');
    let currentUserCritique = String(userCritique || '').trim();
    let currentReview = await runCriticReviewCall({
        task,
        draftText,
        styleFlags,
        userAsk,
        pinnedAsk,
        userCritique: currentUserCritique,
        keep,
        keepChapters,
        adjustCurrent,
        replacingEpic,
        epicMode,
        preserveCurrent,
        quiet: false,
    });
    if (currentReview?.cancelled) return { cancelled: true };
    if (currentReview?.blocked) {
        toast('当前有其他生成任务正在进行，先直接采用本版初稿。', 'warning');
        return { raw, adoptedDraft: true };
    }
    if (origin && chatKey() !== origin) return { cancelled: true };
    if (currentReview?.error) {
        const msg = String(currentReview.error?.message || currentReview.error || '未知错误');
        const keepDraft = await storyDialog({
            title: `审稿失败 · ${taskLabel}`,
            body: `<p class="sd-dialog-note">审稿阶段出错：${esc(msg)}</p><p class="sd-dialog-hint">你可以直接采纳刚刚生成好的初稿，或取消放弃本次结果。</p>`,
            actions: [
                { label: '取消（放弃初稿）', result: false, kind: 'cancel' },
                { label: '直接采纳初稿', result: true, kind: 'ok' },
            ],
        });
        return keepDraft ? { raw, adoptedDraft: true } : { cancelled: true };
    }

    let draftUserNote = '';
    let decision = null;
    while (true) {
        decision = await openCriticConfirmDialog({
            task,
            draftText,
            critiqueResult: currentReview,
            isPreSave: true,
            initialUserNote: draftUserNote,
        });
        if (!decision) return { cancelled: true };
        if (decision.action === 'adopt') return { raw, adoptedDraft: true };
        if (decision.action !== 'reReview') break;

        const note = String(decision.fields?.userNote || '').trim();
        const editedCritique = String(decision.fields?.critique || '').trim();
        const focusParts = [currentUserCritique];
        if (note) focusParts.push(note);
        else if (editedCritique && editedCritique !== String(currentReview?.cleanCritique || '').trim()) {
            focusParts.push(`请参考以下调整后的审稿侧重重新审校：\n${editedCritique}`);
        }
        const nextUserCritique = mergeCriticNotes(...focusParts);
        toast(`正在带即时意见重新审稿「${taskLabel}」…`, 'info');
        const nextReview = await runCriticReviewCall({
            task,
            draftText,
            styleFlags,
            userAsk,
            pinnedAsk,
            userCritique: nextUserCritique,
            keep,
            keepChapters,
            adjustCurrent,
            replacingEpic,
            epicMode,
            preserveCurrent,
            quiet: false,
        });
        if (origin && chatKey() !== origin) return { cancelled: true };
        if (nextReview?.cancelled) return { cancelled: true };
        if (nextReview?.blocked) {
            toast('当前有其他生成任务正在进行，暂时保留上一次审稿单。', 'warning');
            draftUserNote = note;
            continue;
        }
        if (nextReview?.error) {
            toast(`重审失败：${String(nextReview.error?.message || nextReview.error || '未知错误')}（已保留上一版审稿单）`, 'error');
            draftUserNote = note;
            continue;
        }
        currentUserCritique = nextUserCritique;
        currentReview = nextReview;
        draftUserNote = '';
    }

    const finalCritique = String(decision.fields?.critique || '').trim();
    const userNote = String(decision.fields?.userNote || '').trim();
    if (!finalCritique && !userNote) {
        toast('修改单与即时意见均为空，已直接采纳初稿。', 'info');
        return { raw, adoptedDraft: true };
    }
    if (origin && chatKey() !== origin) return { cancelled: true };
    if (typeof regenerateRaw !== 'function') return { raw, adoptedDraft: true };

    const handoff = buildDirectorRewriteHandoff({
        task,
        draftText,
        critiqueText: finalCritique,
        userNote,
        keep,
        keepChapters,
        adjustCurrent,
    });
    toast(`正在按审稿修改单重写「${taskLabel}」…`, 'info');
    const rewrittenRaw = await regenerateRaw(handoff);
    if (rewrittenRaw === ORACLE_CANCELLED) return { cancelled: true };
    if (!rewrittenRaw) return { rewriteFailed: true };
    if (origin && chatKey() !== origin) return { cancelled: true };
    return { raw: rewrittenRaw, rewritten: true };
}

/** 把组装好的修改交接单发给对应层级的生成器执行重写覆盖。 */
async function dispatchSavedPlanRewrite(task, { handoff = '', beat = 0, replaceId = '', keep = 0, keepChapters = 0, styleFlags = null } = {}) {
    if (task === 'epic') {
        return await generateEpic({ quiet: false, force: true, mode: 'evolve', entry: keepChapters, critique: handoff, style: styleFlags, reviewAfter: false });
    }
    if (task === 'chapter') {
        return await generateChapter({
            quiet: false,
            regenerate: true,
            force: true,
            keep: keep > 0 ? keep : 0,
            restart: keep === 0,
            critique: handoff,
            style: styleFlags,
            reviewAfter: false,
        });
    }
    if (task === 'subdiv') {
        return await generateSubdiv({ quiet: false, force: true, beat, critique: handoff, reviewAfter: false });
    }
    if (task === 'interlude') {
        return await generateInterludeChapter({ quiet: false, force: true, critique: handoff, style: styleFlags, reviewAfter: false });
    }
    if (task === 'thread') {
        return await generateThread({ quiet: false, force: true, replaceId, critique: handoff, style: styleFlags, reviewAfter: false });
    }
    if (task === 'side') {
        return await generateInterlude({ quiet: false, force: true, replaceId, critique: handoff, style: styleFlags, reviewAfter: false });
    }
    return false;
}

/**
 * 事后入口：对面板上「当前已保存」的篇章 / 本章拍表 / 细拍 / 间章 / 支线 / 插曲执行「审稿并重写」。
 */
async function reviewSavedPlan(task, { beat = 0, replaceId = '' } = {}) {
    const s = settings();
    const root = rootOf();
    const main = mainState();
    const epic = epicOf(root);
    const interlude = interludeChapterOf(root);
    let draftText = '';
    let styleFlags = null;
    let keep = 0;
    let keepChapters = 0;
    let item = null;
    let subdiv = null;

    if (task === 'epic') {
        if (!epicStarted(epic)) { toast('还没有可审稿的篇章。', 'info'); return false; }
        keepChapters = epicChapter(epic);
        styleFlags = pinnedStyleFlags('epic');
        draftText = serializeSavedPlanForCritique('epic', { epic });
    } else if (task === 'chapter') {
        const beats = beatsOf(main);
        if (!beats.length) { toast('还没有可审稿的本章拍表。', 'info'); return false; }
        const cur = currentBeat(main);
        keep = cur > 1 && cur <= beats.length ? cur - 1 : 0;
        styleFlags = pinnedStyleFlags('chapter');
        draftText = serializeSavedPlanForCritique('chapter', { main });
    } else if (task === 'subdiv') {
        const targetBeat = Math.max(1, Math.round(toNumber(beat, 0)) || currentBeat(main));
        const table = subdivTable(main);
        subdiv = table[targetBeat] || (targetBeat === currentBeat(main) ? subdivActive(main) : null);
        if (!subdiv || !Array.isArray(subdiv.items) || !subdiv.items.length) {
            toast('这一拍还没有可审稿的细分。', 'info');
            return false;
        }
        beat = targetBeat;
        draftText = serializeSavedPlanForCritique('subdiv', { subdiv, beat: targetBeat });
    } else if (task === 'interlude') {
        if (!interludeBeatsOf(interlude).length) { toast('当前没有可审稿的间章画面。', 'info'); return false; }
        styleFlags = pinnedStyleFlags('interlude');
        draftText = serializeSavedPlanForCritique('interlude', { interlude });
    } else if (task === 'thread') {
        item = threadsState().find((it) => String(it.id) === String(replaceId)) || null;
        if (!item) { toast('找不到这条支线。', 'warning'); return false; }
        styleFlags = pinnedStyleFlags('thread');
        draftText = serializeSavedPlanForCritique('thread', { item });
    } else if (task === 'side') {
        item = interludesState().find((it) => String(it.id) === String(replaceId)) || null;
        if (!item) { toast('找不到这条插曲。', 'warning'); return false; }
        styleFlags = pinnedStyleFlags('side');
        draftText = serializeSavedPlanForCritique('side', { item });
    } else {
        return false;
    }

    const origin = chatKey();
    const taskLabel = DIRECTOR_TASK_LABELS[task] || '剧情设计';

    // 审前先给一个轻量即时意见入口（留空 = 直接按默认标准全盘审校）
    let initialUserCritique = '';
    while (true) {
        const pre = await openPreReviewDialog({ task, draftText, initialNote: initialUserCritique });
        if (!pre) return false;
        initialUserCritique = String(pre.fields?.userCritique || '').trim();
        if (origin && chatKey() !== origin) return false;
        if (pre.action === 'directRewrite') {
            if (!initialUserCritique) {
                toast('请先写一句即时意见再点直接重写，或点击「🔍 开始审稿」让审稿编辑全盘体检。', 'info');
                continue;
            }
            const directHandoff = buildDirectorRewriteHandoff({
                task,
                draftText,
                critiqueText: '',
                userNote: initialUserCritique,
                keep,
                keepChapters,
            });
            return await dispatchSavedPlanRewrite(task, { handoff: directHandoff, beat, replaceId, keep, keepChapters, styleFlags });
        }
        break;
    }

    toast(`正在用 ${describeCriticApiConfig(s.criticApi)} 审稿当前「${taskLabel}」…`, 'info');
    let currentUserCritique = initialUserCritique;
    let currentReview = await runCriticReviewCall({
        task,
        draftText,
        styleFlags,
        pinnedAsk: pinnedAskText(task),
        userCritique: currentUserCritique,
        keep,
        keepChapters,
        epicMode: task === 'epic' ? 'evolve' : '',
        quiet: false,
    });
    if (currentReview?.cancelled || currentReview?.blocked) {
        if (currentReview?.blocked) toast(generationBlockReason(`审稿·${taskLabel}`) || '当前有其他生成任务正在进行。', 'info');
        return false;
    }
    if (origin && chatKey() !== origin) return false;
    if (currentReview?.error) {
        toast(`审稿失败：${String(currentReview.error?.message || currentReview.error || '未知错误')}`, 'error');
        return false;
    }

    let draftUserNote = '';
    let decision = null;
    while (true) {
        decision = await openCriticConfirmDialog({
            task,
            draftText,
            critiqueResult: currentReview,
            isPreSave: false,
            initialUserNote: draftUserNote,
        });
        if (!decision) return false;
        if (decision.action !== 'reReview') break;

        const note = String(decision.fields?.userNote || '').trim();
        const editedCritique = String(decision.fields?.critique || '').trim();
        const focusParts = [currentUserCritique];
        if (note) focusParts.push(note);
        else if (editedCritique && editedCritique !== String(currentReview?.cleanCritique || '').trim()) {
            focusParts.push(`请参考以下调整后的审稿侧重重新审校：\n${editedCritique}`);
        }
        const nextUserCritique = mergeCriticNotes(...focusParts);
        toast(`正在带即时意见重新审稿当前「${taskLabel}」…`, 'info');
        const nextReview = await runCriticReviewCall({
            task,
            draftText,
            styleFlags,
            pinnedAsk: pinnedAskText(task),
            userCritique: nextUserCritique,
            keep,
            keepChapters,
            epicMode: task === 'epic' ? 'evolve' : '',
            quiet: false,
        });
        if (origin && chatKey() !== origin) return false;
        if (nextReview?.cancelled) return false;
        if (nextReview?.blocked) {
            toast(generationBlockReason(`审稿·${taskLabel}`) || '当前有其他生成任务正在进行，暂时保留上一次审稿单。', 'info');
            draftUserNote = note;
            continue;
        }
        if (nextReview?.error) {
            toast(`重审失败：${String(nextReview.error?.message || nextReview.error || '未知错误')}（已保留上一版审稿单）`, 'error');
            draftUserNote = note;
            continue;
        }
        currentUserCritique = nextUserCritique;
        currentReview = nextReview;
        draftUserNote = '';
    }

    if (decision.action !== 'rewrite') return false;
    const finalCritique = String(decision.fields?.critique || '').trim();
    const userNote = String(decision.fields?.userNote || '').trim();
    if (!finalCritique && !userNote) {
        toast('修改单与即时意见均为空，已保持当前方案不变。', 'info');
        return false;
    }
    const handoff = buildDirectorRewriteHandoff({
        task,
        draftText,
        critiqueText: finalCritique,
        userNote,
        keep,
        keepChapters,
    });
    return await dispatchSavedPlanRewrite(task, { handoff, beat, replaceId, keep, keepChapters, styleFlags });
}

/**
 * 「手动定篇章」弹窗：让用户先说说她想要什么样的篇章，留空就走默认。
 *
 * 返回 true = 已经发起生成；false = 用户取消了。
 */
async function openEpicDialog({ mode = 'establish', entry = 0, diverged = '' } = {}) {
    const s = settings();
    const rebuilding = mode === 'establish';
    const extending = mode === 'extend';
    const currentTone = TONES[toneOf(s.tone)]?.label || '自动';

    const epic = epicOf(rootOf());
    const currentChapters = epicChapters(epic);
    const currentTotal = currentChapters.length;
    const written = Math.min(currentTotal, epicChapter(epic));
    const mainBox = mainOf(rootOf());
    const mainTitle = String(unwrap(mainBox[MAIN_TITLE]) ?? '').trim();
    const mainBeats = beatsOf(mainBox);
    const curBeat = currentBeat(mainBox);
    const mainLive = Boolean(mainTitle || mainBeats.length) && !truthy(mainBox[MAIN_CLOSED]);
    const canKeepCurrent = extending && mainLive && written < currentTotal;
    const canSyncMain = canKeepCurrent && mainBeats.length > 0 && curBeat <= mainBeats.length;
    const canSyncTailOnly = canSyncMain && curBeat < mainBeats.length;
    const playedBeats = Math.max(0, Math.min(mainBeats.length, curBeat - 1));
    const defaultKeepMode = canKeepCurrent ? 'adjust' : 'lock';
    const defaultMinTotal = extending
        ? Math.min(24, written + (canKeepCurrent ? 2 : 1))
        : (rebuilding ? 1 : Math.max(1, written));
    const defaultTotal = extending
        ? Math.min(24, Math.max(defaultMinTotal, currentTotal + 1))
        : (rebuilding
            ? chaptersPerEpic()
            : Math.min(24, Math.max(defaultMinTotal, currentTotal || chaptersPerEpic())));

    const body = document.createElement('div');
    body.className = 'sd-epic-form';
    const pinnedEpic = String(s.run.epicPin || '').trim();
    const pinnedEpicStyle = normalizeStyleFlags(s.run.epicStylePin);
    const hasPinnedEpic = Boolean(pinnedEpic || hasStyleFlags(pinnedEpicStyle));
    // ★ 朱批只在「确实有上一版可批」时出现：没有旧章表时这一栏没有意义，
    //   空摆一栏反而让人以为非填不可。
    const canCritique = epicStarted(epic) && currentTotal > 0;
    const chapterPresetButtons = rebuilding
        ? [3, 4, 5, 6, 8].map((n) => `<button type="button" class="sd-btn sd-extend-preset" data-total="${n}">${n} 章</button>`).join('')
        : [
            ...(currentTotal - 1 >= 1 ? [`<button type="button" class="sd-btn sd-extend-preset" data-total="${currentTotal - 1}">-1 章（共 ${currentTotal - 1} 章）</button>`] : []),
            ...(currentTotal >= 1 ? [`<button type="button" class="sd-btn sd-extend-preset" data-total="${currentTotal}">原 ${currentTotal} 章</button>`] : []),
            ...(currentTotal + 1 <= 24 ? [`<button type="button" class="sd-btn sd-extend-preset" data-total="${currentTotal + 1}">+1 章（共 ${currentTotal + 1} 章）</button>`] : []),
            ...(currentTotal + 2 <= 24 ? [`<button type="button" class="sd-btn sd-extend-preset" data-total="${currentTotal + 2}">+2 章（共 ${currentTotal + 2} 章）</button>`] : []),
        ].join('');
    const chapterCountControl = `
        <label class="sd-dialog-field">
            <span>${rebuilding
                ? `这一部打算排几章（默认 ${chaptersPerEpic()} 章，支持 1~24 章，仅本次生效）`
                : `调整后整部共几章（当前共 ${currentTotal} 章，支持 ${defaultMinTotal}~24 章，可加也可减）`}</span>
            <div class="sd-row">
                <input data-field="total" type="number" min="${defaultMinTotal}" max="24" step="1" value="${defaultTotal}">
                ${chapterPresetButtons}
            </div>
            <span class="sd-note sd-extend-delta"></span>
        </label>
    `;
    const extendControls = extending ? `
        ${canKeepCurrent ? `<label class="sd-dialog-field">
            <span>对当前正在演的第 ${written + 1} 章${mainTitle ? `「${esc(mainTitle)}」` : ''}怎么处理</span>
            <select data-field="keepMode">
                <option value="adjust" selected>微调第 ${written + 1} 章收尾衔接（推荐）：前 ${written} 章不动；第 ${written + 1} 章不动已演主干，只改收尾以顺畅接出新第 ${written + 2} 章</option>
                <option value="lock">完全锁定前 ${written + 1} 章不动：第 1~${written + 1} 章一字不改，只从第 ${written + 2} 章起调整/重排</option>
                <option value="unlock">从第 ${written + 1} 章起整章重排：只保留已完结的前 ${written} 章，第 ${written + 1} 章起整体重新规划</option>
            </select>
        </label>
        ${canSyncMain ? `<label class="sd-dialog-check sd-extend-sync-wrap">
            <input type="checkbox" data-field="syncMain">
            <span class="sd-extend-sync-label"></span>
        </label>
        <p class="sd-note sd-extend-sync-note" hidden></p>` : ''}` : `<p class="sd-dialog-pin">🔒 <b>保留前 ${written} 章</b>（已完结的前 ${written} 章一字不动，从第 ${written + 1} 章起重新规划与调整章数）</p>`}
        ${chapterCountControl}
    ` : chapterCountControl;
    body.innerHTML = `
        <p class="sd-dialog-note">
            ${extending
                ? `<b>重排后续 / 调整章数</b>：在<b>保留已发生章节一字不动</b>的前提下，对后面还没演完的章节打通重排，可自由<b>加章扩写或减章收束</b>。<br>
                   模型会统筹协调<b>高潮落点、各章起承转合与伏笔章号</b>（不会只往结尾硬贴一章水账）。`
                : `<b>篇章 = 一部完整的大故事</b>（有自己的大高潮与终局），由若干「章」组成；
                   <b>每一章自己也是一个完整的小故事</b>，之后再交给主线细化成拍。<br>
                   你可以在上方自定本次<b>总章数（1~24 章）</b>，并在下方说明想要的剧情或各章大致方向；如果想完全手写每一章，也可以回「篇章」页直接手改或点「✏️ 手写自定篇章」。`}
        </p>
        ${extendControls}
        ${formatPinnedBanner(pinnedEpic, pinnedEpicStyle)}
        <label class="sd-dialog-field">
            <span>你对${extending ? '后续重排与章数调整' : '这条篇章'}的要求 / 倾向<b>（留空 = 让它自己按角色卡与当前剧情判断）</b></span>
            <textarea data-field="ask" rows="5" placeholder="${extending
                ? '例如：&#10;· 在高潮前多加一章铺垫，把试探与伏笔做足再进大高潮&#10;· 后半段太散了，精简减掉一章，把冲突收紧到 4 章收官&#10;· 刚刚那章高潮还不够，再加一章写清余波、代价清算和人物态度变化'
                : '例如：&#10;· 我想要一条关于「旧账被人翻出来」的线，别搞世界危机&#10;· 第 1 章先从茶楼试探写起，第 2 章再翻出旧账，第 3 章正面摊牌&#10;· 结局别是简单的胜利，留一点没解决的东西&#10;· 少写打斗，多写人情与试探'}">${esc(pinnedEpic)}</textarea>
        </label>
        ${renderStyleFlavorControls(pinnedEpicStyle, 'epic')}
        ${renderReviewOptionControl()}
        ${canCritique ? `<label class="sd-dialog-field">
            <span>朱批 —— 上一版章表<b>哪里不行</b><b>（只这一次生效；不写 = 没批过）</b></span>
            <textarea data-field="critique" rows="3" placeholder="${extending
                ? '例如：&#10;· 后半段太赶了，刚铺开就直接进高潮&#10;· 大高潮落完就草草结束，缺少余波与交代&#10;· 我要加的是中段缓冲与新冲突，不是把最后一章拆两半'
                : '例如：&#10;· 跟上一版几乎一样，只换了说法&#10;· 太像世界危机了，我要的是人情账&#10;· 大高潮落得太早，后面几章撑不住'}"></textarea>
        </label>` : ''}
        <div class="sd-dialog-row">
            <label class="sd-dialog-field"><span>基调（这条线是什么型的故事）</span>
                <select data-field="tone">
                    ${toneOptions().map((item) => `<option value="${esc(item.value)}" ${toneOf(s.tone) === item.value ? 'selected' : ''}>${esc(item.label)}</option>`).join('')}
                </select>
            </label>
        </div>
        <p class="sd-dialog-hint">当前基调：${esc(currentTone)}　·　${rebuilding
            ? '本次是<b>重新定篇章</b>（换一部，<b>进度从第 1 章开始</b>）'
            : (extending
                ? '本次是<b>重排后续 / 调整章数</b>（同一部不换名，<b>已锁定章节与进度不变</b>）'
                : '本次是<b>按现在的情况重新校准</b>（长线不丢，路线可改；<b>已经演过的章与进度都不动</b>）')}<br>
        ${pinHint('包括审查打回、自动换章')}<br>
        ${CRITIQUE_HINT}</p>
    `;

    {
        const keepModeSelect = body.querySelector('[data-field="keepMode"]');
        const syncWrap = body.querySelector('.sd-extend-sync-wrap');
        const syncCheckbox = body.querySelector('[data-field="syncMain"]');
        const syncLabel = body.querySelector('.sd-extend-sync-label');
        const syncNote = body.querySelector('.sd-extend-sync-note');
        const totalInput = body.querySelector('[data-field="total"]');
        const deltaNote = body.querySelector('.sd-extend-delta');
        const presetBtns = Array.from(body.querySelectorAll('.sd-extend-preset'));
        const syncChapterHints = () => {
            const km = extending && canKeepCurrent ? String(keepModeSelect?.value || defaultKeepMode) : 'lock';
            const k = extending
                ? (km === 'lock' && canKeepCurrent ? Math.min(currentTotal, written + 1) : written)
                : (rebuilding ? 0 : written);
            const minTotal = extending
                ? Math.min(24, km === 'adjust' ? written + 2 : k + 1)
                : (rebuilding ? 1 : Math.max(1, written));
            if (extending && syncWrap) {
                const allowSync = km === 'unlock' ? canSyncMain : (km === 'adjust' && canSyncTailOnly);
                syncWrap.hidden = !allowSync;
                if (syncCheckbox && !allowSync) syncCheckbox.checked = false;
                if (syncLabel) {
                    syncLabel.textContent = km === 'adjust'
                        ? `同时只微调当前「主线」后面的未演拍（默认不改；勾选后保留已演及正在演的第 1~${curBeat} 拍不动，仅调整第 ${curBeat + 1}~${mainBeats.length} 拍收尾对齐新篇章）`
                        : (playedBeats > 0
                            ? `同时按新篇章重排当前「主线」未演完的拍（默认不改；勾选后保留已演完的前 ${playedBeats} 拍，重排第 ${playedBeats + 1}~${mainBeats.length} 拍）`
                            : `同时按新篇章整章重排当前「主线」（默认不改；当前第 1 拍尚未演完，勾选后将按新篇章重写第 1~${mainBeats.length} 拍）`);
                }
            }
            if (extending && syncNote) {
                const showLastBeatNote = km === 'adjust' && canSyncMain && !canSyncTailOnly;
                syncNote.hidden = !showLastBeatNote;
                if (showLastBeatNote) {
                    syncNote.textContent = `🔒 当前「主线」正在演最后一拍（第 ${curBeat}/${mainBeats.length} 拍），不会改动正在演的这一拍；若要重写请去「主线」页手动调整。`;
                }
            }
            if (totalInput) {
                totalInput.min = String(minTotal);
                const curVal = Math.round(toNumber(totalInput.value, defaultTotal));
                if (curVal < minTotal) totalInput.value = String(minTotal);
                if (curVal > 24) totalInput.value = '24';
            }
            presetBtns.forEach((btn) => {
                const v = Math.round(toNumber(btn.dataset.total, 0));
                btn.disabled = v < minTotal || v > 24;
            });
            const t = Math.max(minTotal, Math.min(24, Math.round(toNumber(totalInput?.value, defaultTotal))));
            const diff = t - currentTotal;
            if (deltaNote) {
                if (rebuilding) {
                    deltaNote.textContent = `本次将按共 ${t} 章规划整部章表（仅本次生效，不改「设定」页默认 ${chaptersPerEpic()} 章）。`;
                } else if (extending) {
                    const scopeDesc = km === 'adjust' && canKeepCurrent
                        ? `🔒 第 1~${k} 章不动 · 🔧 第 ${k + 1} 章仅微调收尾衔接 · ✎ 重排第 ${k + 2}~${t} 章`
                        : `🔒 第 1~${k} 章不动 · ✎ 重排第 ${k + 1}~${t} 章`;
                    deltaNote.textContent = `${scopeDesc}（调整后共 ${t} 章；${diff > 0 ? `比原章表多 ${diff} 章` : diff < 0 ? `比原章表少 ${-diff} 章` : '总章数不变'}）。`;
                } else {
                    const scopeDesc = k > 0
                        ? (t > k ? `🔒 第 1~${k} 章不动 · ✎ 校准第 ${k + 1}~${t} 章` : `🔒 已演前 ${k} 章不动（收尾停在第 ${t} 章）`)
                        : `✎ 校准第 1~${t} 章`;
                    deltaNote.textContent = `${scopeDesc}（校准后共 ${t} 章；${diff > 0 ? `比原章表多 ${diff} 章` : diff < 0 ? `比原章表少 ${-diff} 章` : '总章数不变'}）。`;
                }
            }
        };
        keepModeSelect?.addEventListener('change', syncChapterHints);
        totalInput?.addEventListener('input', syncChapterHints);
        presetBtns.forEach((btn) => {
            btn.addEventListener('click', () => {
                if (!totalInput || btn.disabled) return;
                totalInput.value = String(btn.dataset.total || defaultTotal);
                syncChapterHints();
            });
        });
        syncChapterHints();
    }

    bindStyleFlavorControls(body, 'epic');

    const picked = await storyDialog({
        title: rebuilding ? '重新定篇章（换一部）' : (extending ? '重排后续 / 调整章数' : '按现在的情况重新校准'),
        body,
        actions: [
            { label: '取消', result: null, kind: 'cancel' },
            { label: '留空，让它自己判断', result: { go: true, blank: true, ask: '' }, emit: true },
            ...(hasPinnedEpic ? [{ label: '清掉钉住的要求', result: { go: false, clear: true } }] : []),
            { label: extending ? '按此重排 / 调整（只这一次）' : '按这些要求生成（只这一次）', result: { go: true, submit: true }, emit: true },
            { label: '记住它，每轮都带上', result: { go: true, submit: true, pin: true }, kind: 'ok', emit: true },
        ],
    });

    if (!picked) return false;                      // 取消 / Esc / 点遮罩
    if (picked.clear) { clearPin('epic'); toast('已清掉钉住的篇章要求。', 'info'); render(); return false; }
    if (!picked.go) return false;

    const ask = picked.blank ? '' : (String(picked.ask || '').trim() || String(picked.fields?.ask || '').trim());
    const style = picked.blank ? undefined : readStyleFlagsFromFields(picked.fields);
    const reviewAfter = readReviewFlagFromFields(picked.fields);
    // ★ 朱批：只批这一次，**不进钉住**（它是「上一版哪里不行」，不是长期要求）。
    const critique = String(picked.fields?.critique || '').trim();
    const keepMode = extending && canKeepCurrent ? String(picked.fields?.keepMode || defaultKeepMode) : 'lock';
    const adjustCurrent = extending && canKeepCurrent && keepMode === 'adjust';
    const keepChapters = extending
        ? (canKeepCurrent && keepMode === 'lock' ? Math.min(currentTotal, written + 1) : written)
        : null;
    const minPickedTotal = extending
        ? Math.min(24, (keepChapters ?? written) + (adjustCurrent ? 2 : 1))
        : (rebuilding ? 1 : Math.max(1, written));
    const targetChapters = Math.max(minPickedTotal, Math.min(24, Math.round(toNumber(picked.fields?.total, defaultTotal))));
    const syncMain = Boolean(extending && canSyncMain && keepMode !== 'lock' && picked.fields?.syncMain);
    // 弹窗里改过基调就顺手存下来（提示词会按新基调重写）。
    // ⚠ 只有带 fields 的按钮才会更新基调；字段回退默认不改动。
    if (picked.fields && picked.fields.tone !== undefined) {
        const pickedTone = toneOf(picked.fields.tone);
        if (pickedTone !== toneOf(s.tone)) { s.tone = pickedTone; save(); }
    }

    // 钉住（「记住它」）或清掉（填了空且未勾选风味又选了记住）
    if (picked.pin) {
        if (ask || hasStyleFlags(style)) { pinAsk({ task: 'epic', ask, style }); toast('已记住这条要求 —— 以后每次重生成都会带上它。', 'success'); }
        else { clearPin('epic'); }
    }

    const userText = userAskText(ask, 'epic');
    void (async () => {
        const ok = await generateEpic({ quiet: false, force: true, mode, entry, diverged, userText, critique: critiqueText(critique, 'epic'), targetChapters, keepChapters, adjustCurrent, style, reviewAfter });
        if (!ok || !syncMain) return;
        const mainNow = mainState();
        const beatsNow = beatsOf(mainNow);
        const curBeatNow = currentBeat(mainNow);
        if (!beatsNow.length || curBeatNow > beatsNow.length) return;
        // ★ 0.70.3：「微调当前章收尾衔接」只调整正在演那一拍**之后**的未演拍（第 curBeatNow+1 拍起），
        //   绝不改动已演完或当前正在演的 `▶ 第 curBeatNow 拍`（及其细分），也绝不把指针推跳或整章重置。
        if (adjustCurrent && curBeatNow >= beatsNow.length) return;
        const playedNow = Math.max(0, curBeatNow - 1);
        const keepBeats = adjustCurrent ? curBeatNow : playedNow;
        const updatedChapters = epicChapters(epicOf(rootOf()));
        const curChapPlan = updatedChapters[written] || '';
        const nextChapPlan = updatedChapters[written + 1] || '';
        const syncHint = [
            adjustCurrent
                ? '篇章刚刚完成「重排后续 / 调整章数」，并已微调本章收尾与后续章节衔接。'
                : '篇章刚刚完成「重排后续 / 调整章数」，并已重新规划当前章。',
            curChapPlan ? `当前这一章更新后的规划：${curChapPlan}` : '',
            nextChapPlan ? `下一章的规划（本章收尾须自然引出它，不可提前写成大结局）：${nextChapPlan}` : '',
            adjustCurrent
                ? `请严格保留前 ${keepBeats} 拍（含已演完及当前正在演的第 ${curBeatNow} 拍）不动，仅从第 ${keepBeats + 1} 拍起重写后续收尾拍，使结尾顺畅接住下一章。`
                : `请严格保留已演的前 ${keepBeats} 拍事实不动，仅重排剩余未演的拍，使后半段与收尾顺畅接住下一章。`,
        ].filter(Boolean).join('\n');
        await generateChapter({
            quiet: false,
            regenerate: true,
            force: true,
            keep: keepBeats,
            ...(adjustCurrent ? { preserveCurrent: true } : {}),
            userText: syncHint,
        });
    })();
    return true;
}

/**
 * 「设计下一章 / 重新生成本章」弹窗：让用户先说说她想要这一章怎么写，留空就走默认。
 * 返回 true = 已经发起生成；false = 用户取消了。
 */
async function openChapterDialog({ regenerate = false } = {}) {
    const s = settings();
    syncChapterPin();                               // 章名变了就先把上一章的钉清掉
    const pinnedChapter = String(s.run.chapterPin || '').trim();
    const pinnedChapterStyle = normalizeStyleFlags(s.run.chapterStylePin);
    const hasPinnedChapter = Boolean(pinnedChapter || hasStyleFlags(pinnedChapterStyle));
    // ★ 朱批只在「这一章已经有上一版拍列表」时出现 —— 没有旧拍可批时这一栏没有意义。
    const canCritique = beatsOf(mainState()).length > 0;
    const body = document.createElement('div');
    body.className = 'sd-chapter-form';
    body.innerHTML = `
        <p class="sd-dialog-note">
            <b>这是给「这一章」的方向，不是给整部戏的。</b>
            整部戏的大势由篇章管；这里写的只影响<b>接下来这一章</b>的拍列表。
        </p>
        ${formatPinnedBanner(pinnedChapter, pinnedChapterStyle, '每次重生成都会带上，审查打回也不会丢')}
        <label class="sd-dialog-field">
            <span>你对这一章的要求 / 倾向<b>（留空 = 让它自己按当前处境判断）</b></span>
            <textarea data-field="ask" rows="6" placeholder="例如：&#10;· 这一章我想让她先发现自己被跟踪，别直接摊牌&#10;· 少写打斗，多写试探和眼神&#10;· 结尾留个钩子，但别把主线谜底揭开&#10;· 让那个配角这次站在她这边">${esc(pinnedChapter)}</textarea>
        </label>
        ${renderStyleFlavorControls(pinnedChapterStyle, 'chapter')}
        ${renderReviewOptionControl()}
        ${renderAutoSubdivOptionControl(false)}
        ${canCritique ? `<label class="sd-dialog-field">
            <span>朱批 —— 上一版拍列表<b>哪里不行</b><b>（只这一次生效；不写 = 没批过）</b></span>
            <textarea data-field="critique" rows="3" placeholder="例如：&#10;· 跟上一版几乎一样，只换了地点和人名&#10;· 第 2 拍就摊牌了，太快，我要慢慢试&#10;· 全是打斗，我要的是人情和试探"></textarea>
        </label>` : ''}
        <label class="sd-dialog-field"><span>这一章几拍（共 ${BEAT_MIN}~${BEAT_MAX} 拍）</span>
            <input data-field="beats" type="number" min="${BEAT_MIN}" max="${BEAT_MAX}" step="1" value="${esc(String(settings().beatTarget))}">
        </label>
        <p class="sd-dialog-hint">${regenerate ? '本次是<b>重新生成本章</b>（整章推倒重写）' : '本次是<b>设计下一章</b>'}　·　只想改后面几拍就用「主线」页的「只重排剩下的拍」。<br>
        ${pinHint('包括正文模型把这一章打回、重排剩下的拍')}换章后自动失效。<br>
        ${CRITIQUE_HINT}</p>
    `;
    bindStyleFlavorControls(body, 'chapter');

    const picked = await storyDialog({
        title: regenerate ? '重新生成本章' : '设计下一章',
        body,
        actions: [
            { label: '取消', result: null, kind: 'cancel' },
            { label: '留空，让它自己判断', result: { go: true, blank: true }, emit: true },
            ...(hasPinnedChapter ? [{ label: '清掉钉住的要求', result: { go: false, clear: true } }] : []),
            { label: '按这些要求生成（只这一次）', result: { go: true, submit: true }, emit: true },
            { label: '记住它，每轮都带上', result: { go: true, submit: true, pin: true }, kind: 'ok', emit: true },
        ],
    });

    if (!picked) return false;                      // 取消 / Esc / 点遮罩
    if (picked.clear) { clearPin('chapter'); toast('已清掉钉住的章节要求。', 'info'); render(); return false; }
    if (!picked.go) return false;

    const ask = picked.blank ? '' : (String(picked.ask || '').trim() || String(picked.fields?.ask || '').trim());
    const style = readStyleFlagsFromFields(picked.fields);
    const reviewAfter = readReviewFlagFromFields(picked.fields);
    const autoSubdiv = readAutoSubdivFlagFromFields(picked.fields);
    // ★ 朱批：只批这一次，**不进钉住**。
    const critique = String(picked.fields?.critique || '').trim();
    // 拍数顺手存下来（只有带 fields 的那两条路）
    if (picked.fields && picked.fields.beats !== undefined) {
        const beats = Math.max(BEAT_MIN, Math.min(BEAT_MAX, Math.round(toNumber(picked.fields.beats, settings().beatTarget))));
        if (beats !== settings().beatTarget) { settings().beatTarget = beats; save(); }
    }
    // 钉住（「记住它」）或清掉（填了空且未勾选风味又选了记住）
    if (picked.pin) {
        if (ask || hasStyleFlags(style)) { pinAsk({ task: 'chapter', ask, style }); toast('已记住这一章的要求 —— 审查打回重排时也会带上它。', 'success'); }
        else { clearPin('chapter'); }
    }

    // ★「重新生成本章」与「设计下一章」都是开一整章（拍号从第 1 拍起，不继承上一章旧拍）。
    //   只想保留已演拍时走「只重排剩下的拍」（openRemainingReplanDialog）。
    void generateChapter({ quiet: false, regenerate, restart: true, force: true, userText: userAskText(ask, 'chapter'), critique: critiqueText(critique, 'chapter'), style, reviewAfter, autoSubdiv, autoSubdivAsk: userAskText(ask, 'chapter') });
    return true;
}

/**
 * ★ 0.50.0（用户提的）：**间章也有「先说要求 / 朱批」的重生成弹窗** —— 跟篇章、主线、支线同款。
 *
 * 以前「换一段间章」是**直接生成**的：想让它换个场合、别写成第二个主线、别又把吃饭逛街写一遍，
 * 都没地方说；上一版哪里不行更是只能删掉再点一次。现在统一成：
 *   要求（可钉住，跟着这一段间章走）+ 朱批（只批这一次）。
 *
 * @param {{ regenerate?: boolean }} [opts] regenerate=true → 是「换一段间章」（当前这段作废）
 * @returns {Promise<boolean>} true = 已发起生成；false = 取消 / 只是清了钉住
 */
async function openInterludeDialog({ regenerate = true } = {}) {
    const s = settings();
    syncGapPin();                                   // 间章换了就先把上一段的钉子清掉
    const pinnedGap = String(s.run.gapPin || '').trim();
    const pinnedGapStyle = normalizeStyleFlags(s.run.gapStylePin);
    const hasPinnedGap = Boolean(pinnedGap || hasStyleFlags(pinnedGapStyle));
    // ★ 朱批只在「已经有一段间章可批」时出现 —— 没有旧画面可批时这一栏没有意义。
    const canCritique = interludeBeatsOf(interludeChapterOf(rootOf())).length > 0;
    // ★ 0.60.2：这次要几个画面（默认取设定里的「间章素材数」）。
    const wantCount = Math.max(1, Math.min(BEAT_MAX, Math.round(toNumber(s.interludeBeats, 3))));
    const body = document.createElement('div');
    body.className = 'sd-interlude-form';
    body.innerHTML = `
        <p class="sd-dialog-note">
            <b>间章 = 主线收尾之后的那段日常</b>：它与主线<b>互斥</b>，负责润滑、填空，并顺手把主线的信息递出来。
            这里写的只影响<b>这一段间章</b>的日常画面，不会动大局。
        </p>
        ${formatPinnedBanner(pinnedGap, pinnedGapStyle)}
        <label class="sd-dialog-field">
            <span>你对这段间章的要求 / 倾向<b>（留空 = 让它自己按当前处境判断）</b></span>
            <textarea data-field="ask" rows="6" placeholder="例如：&#10;· 这次换个场合，别又是在酒馆里吃饭&#10;· 别写成第二个主线，不要另开一条世界线&#10;· 让那个配角露一面，但别把埋着的线点破&#10;· 少写日常流水账，多写人与人之间的试探">${esc(pinnedGap)}</textarea>
        </label>
        ${renderStyleFlavorControls(pinnedGapStyle, 'interlude')}
        ${renderReviewOptionControl()}
        ${canCritique ? `<label class="sd-dialog-field">
            <span>朱批 —— 上一版日常画面<b>哪里不行</b><b>（只这一次生效；不写 = 没批过）</b></span>
            <textarea data-field="critique" rows="3" placeholder="例如：&#10;· 跟上一段几乎一样，只换了地点和人名&#10;· 抢戏了，把主线该演的事提前演掉了&#10;· 全是吃饭逛街，没有任何信息量"></textarea>
        </label>` : ''}
        <label class="sd-dialog-field"><span>生成几个日常画面（1~${BEAT_MAX}；默认 ${wantCount}）</span>
            <input data-field="count" type="number" min="1" max="${BEAT_MAX}" step="1" value="${esc(String(wantCount))}">
        </label>
        <p class="sd-dialog-hint">${regenerate ? '本次是<b>换一段间章</b>（当前这段作废，重新设计）' : '本次是<b>开一段间章</b>'}　·　只想改某一个画面就在「日常画面」框里直接手改。<br>
        ${pinHint('包括自动开间章、重生成这一段')}间章标题变（换一段）后自动失效。<br>
        ${CRITIQUE_HINT}</p>
    `;
    bindStyleFlavorControls(body, 'interlude');

    const picked = await storyDialog({
        title: regenerate ? '换一段间章' : '开一段间章',
        body,
        actions: [
            { label: '取消', result: null, kind: 'cancel' },
            { label: '留空，让它自己判断', result: { go: true, ask: '' } },
            ...(hasPinnedGap ? [{ label: '清掉钉住的要求', result: { go: false, clear: true } }] : []),
            { label: '按这些要求生成（只这一次）', result: { go: true, submit: true }, emit: true },
            { label: '记住它，每轮都带上', result: { go: true, submit: true, pin: true }, kind: 'ok', emit: true },
        ],
    });

    if (!picked) return false;                      // 取消 / Esc / 点遮罩
    if (picked.clear) { clearPin('interlude'); toast('已清掉钉住的间章要求。', 'info'); render(); return false; }
    if (!picked.go) return false;

    const ask = String(picked.ask || '').trim() || String(picked.fields?.ask || '').trim();
    const style = readStyleFlagsFromFields(picked.fields);
    const reviewAfter = readReviewFlagFromFields(picked.fields);
    // ★ 朱批：只批这一次，**不进钉住**（它是「上一版哪里不行」，不是长期要求）。
    const critique = String(picked.fields?.critique || '').trim();
    // ★ 0.60.2：这次要几个画面（1~8）；填的数会记成以后的默认值。
    const count = Math.max(1, Math.min(BEAT_MAX, Math.round(toNumber(picked.fields?.count, wantCount))));
    if (picked.pin) {
        if (ask || hasStyleFlags(style)) { pinAsk({ task: 'interlude', ask, style }); toast('已记住这段间章的要求 —— 以后每次重生成都会带上它。', 'success'); }
        else { clearPin('interlude'); }
    }

    void generateInterludeChapter({
        quiet: false,
        force: true,
        count,
        userText: userAskText(ask, 'interlude'),
        critique: critiqueText(critique, 'interlude'),
        style,
        reviewAfter,
    });
    return true;
}

/**
 * ★ 0.51.0（用户提的）：「细分这一拍」的弹窗 —— 跟篇章 / 主线 / 支线 / 间章同款：
 * **要求**（这次要怎么写细）+ **朱批**（上一版细分哪里不行）+ **几格**。
 *
 * ★ 0.52.0：多了一个**拍号**选择 —— 可以提前把还没演到的拍排好（沉浸式游玩：不用停下来生成，
 * 演到那一拍自动按这份分镜开场）。默认仍然是当前这一拍。
 *
 * 与其它弹窗的差别：细分没有「钉住」—— 它是一次性的分镜，钉子按「章」走，与它无关。
 *
 * @param {{ regenerate?: boolean, beat?: number }} [opts]
 * @returns {Promise<boolean>} true = 已发起生成；false = 取消
 */
async function openSubdivDialog({ regenerate = false, beat: wantBeat = 0 } = {}) {
    const s = settings();
    const main = mainState();
    const beats = beatsOf(main);
    const cur = currentBeat(main);
    const prep = subdivTable(main);
    const beat = Math.max(1, Math.min(Math.max(1, beats.length), Math.round(toNumber(wantBeat, 0)) || cur));
    const target = beat <= beats.length ? String(unwrap(beats[beat - 1]) ?? '').trim() : '';
    const existing = prep[beat] || null;
    const count = Math.max(1, Math.min(6, Math.round(toNumber(s.subdivCount, 2))));
    const beatOptions = beats.map((text, index) => {
        const no = index + 1;
        const marks = [
            no === cur ? '正在演' : (no > cur ? '还没到' : '已演完'),
            prep[no]
                ? (no < cur ? `已演完 ${prep[no].items.length} 段` : `已预排 ${prep[no].items.length} 段`)
                : '',
        ].filter(Boolean).join(' · ');
        return `<option value="${no}" ${no === beat ? 'selected' : ''}>第 ${no} 拍 · ${esc(text)}（${marks}）</option>`;
    }).join('');
    const body = document.createElement('div');
    body.className = 'sd-subdiv-form';
    body.innerHTML = `
        <p class="sd-dialog-note">
            <b>细分 = 先分析这一拍，再把它展开成几段「局面推进 + 导演着墨」</b>（一段 ≈ 一层数千字正文）——
            不是只写一句干巴巴的事件例子，而是同时告诉正文模型：<b>这一段发生什么、为什么发生、过程要怎么慢慢写细、围绕这件事多写哪些对话与日常暧昧/感情互动</b>；
            并且<b>每段段尾留活口不焊死（不强行写到睡去/散场），把收尾交由用户自由接续或由下一段开头按需自然衔接</b>；
            走完最后一段这一拍照常落地，回到原来的拍表。
            <b>可以提前给还没到的拍排好</b>：演到那一拍会自动按它开场，不用停下来生成。
        </p>
        ${beats.length ? `<label class="sd-dialog-field"><span>细分哪一拍</span>
            <select data-field="beat">${beatOptions}</select>
        </label>` : ''}
        ${target ? `<p class="sd-dialog-pin">🎬 <b>第 ${beat} 拍</b>要达成的事（展开后仍在这里收口）：<br>${esc(target)}</p>` : ''}
        ${existing ? `<p class="sd-dialog-pin">📐 这一拍已经展开成 ${existing.items.length} 段${beat === cur ? `，正在演第 ${Math.min(existing.current, existing.items.length)} 段` : ''}；重新展开会把段号回到 1。${existing.plan ? `<br>上次的分析：${esc(existing.plan)}` : ''}</p>` : ''}
        <label class="sd-dialog-field">
            <span>你对这次展开的要求 / 倾向<b>（留空 = 让它自己分析着展开）</b></span>
            <textarea data-field="ask" rows="5" placeholder="例如：&#10;· 多一点日常暧昧与互相照顾的互动，每一段都要点名正文模型放慢写细&#10;· 这件事为什么发生、发生的过程要逐步写清楚，围绕它多写两人对话与内心拉扯&#10;· 这里是他们感情升温的关键过程，不能一笔带过，也不必每天连续凑流水账&#10;· 写完本段互动就停在留白处，不要抢跑越过这一拍"></textarea>
        </label>
        ${renderStyleFlavorControls(null, 'subdiv')}
        ${renderReviewOptionControl()}
        <label class="sd-dialog-field">
            <span>朱批 —— 上一版展开<b>哪里不行</b><b>（只这一次生效；不写 = 没批过）</b></span>
            <textarea data-field="critique" rows="3" placeholder="例如：&#10;· 每段尾巴收得太紧，直接写到两人睡去/收场，没留给主角继续暧昧互动的空间&#10;· 把段尾留活，收尾交由下一段按上文情况自然衔接过渡&#10;· 不一定要按天连续着写，我要每一段都留足亲密暧昧和对话空间"></textarea>
        </label>
        <label class="sd-dialog-field"><span>展开成几段（1~6；默认 ${count}）</span>
            <input data-field="count" type="number" min="1" max="6" step="1" value="${esc(String(count))}">
        </label>
        <p class="sd-dialog-hint">${regenerate ? '本次是<b>重新展开这一拍</b>' : '本次是<b>把这一拍展开成几段</b>'}　·　提前排好的那一拍，演到时自动生效；不想细了就用面板上的「结束细分（回主线）」。<br>
        ${CRITIQUE_HINT}</p>
    `;
    bindStyleFlavorControls(body, 'subdiv');

    const picked = await storyDialog({
        title: regenerate ? '重新展开这一拍' : '细分一拍',
        body,
        actions: [
            { label: '取消', result: null, kind: 'cancel' },
            { label: '留空，让它自己分析着展开', result: { go: true, ask: '' } },
            { label: '按这些要求展开（只这一次）', result: { go: true, submit: true }, kind: 'ok', emit: true },
        ],
    });

    if (!picked) return false;                      // 取消 / Esc / 点遮罩
    if (!picked.go) return false;

    const ask = String(picked.ask || '').trim() || String(picked.fields?.ask || '').trim();
    const style = readStyleFlagsFromFields(picked.fields);
    const reviewAfter = readReviewFlagFromFields(picked.fields);
    const critique = String(picked.fields?.critique || '').trim();
    if (picked.fields && picked.fields.count !== undefined) {
        const n = Math.max(1, Math.min(6, Math.round(toNumber(picked.fields.count, count))));
        if (n !== s.subdivCount) { s.subdivCount = n; save(); }
    }

    // ★ 0.52.0：细分哪一拍由弹窗里的选择决定（默认当前拍）。
    const chosenBeat = Math.max(1, Math.min(Math.max(1, beats.length), Math.round(toNumber(picked.fields?.beat, beat))));

    void generateSubdiv({
        quiet: false,
        force: true,
        beat: chosenBeat,
        userText: userAskText(ask, 'subdiv'),
        critique: critiqueText(critique, 'subdiv'),
        style,
        reviewAfter,
    });
    return true;
}

/**
 * ★ 0.74.3：查看并手改任意一拍的细拍（标题、分析、各段内容、当前段号）。
 * 批量自动细拍一次落好几拍后，用户可随时点开核对细节有没有落全并微调。
 */
async function openSubdivInspectorDialog(wantBeat = 0) {
    const main = mainState();
    const beats = beatsOf(main);
    const beat = Math.max(1, Math.round(toNumber(wantBeat, 0)) || currentBeat(main));
    const entry = subdivAt(main, beat);
    if (!entry || !Array.isArray(entry.items) || !entry.items.length) {
        toast(`第 ${beat} 拍目前还没有细分。`, 'info');
        return false;
    }
    const parentText = String(unwrap(beats[beat - 1]) ?? '').trim();
    const body = document.createElement('div');
    body.className = 'sd-chapter-form';
    body.innerHTML = `
        ${parentText ? `<p class="sd-dialog-pin">🎬 <b>第 ${beat} 拍原拍</b>：<br>${esc(parentText)}</p>` : ''}
        <label class="sd-dialog-field">
            <span>细分标题</span>
            <input type="text" data-field="title" value="${esc(entry.title || '')}" placeholder="一句话概括这一拍的展开">
        </label>
        <label class="sd-dialog-field">
            <span>拆分分析（记录这一拍承接了哪些细节与分段思路）</span>
            <textarea data-field="plan" rows="3">${esc(entry.plan || '')}</textarea>
        </label>
        <label class="sd-dialog-field">
            <span>各段内容（一行一段，可用 <code>1. 【局面推进】… ｜ 【导演着墨】…</code>；当前共 <b data-role="seg-count">${entry.items.length}</b> 段）</span>
            <textarea data-field="items" rows="10">${esc(entry.items.map((text, idx) => `${idx + 1}. ${text}`).join('\n'))}</textarea>
        </label>
        <label class="sd-dialog-field">
            <span>当前演到第几段（1~<span data-role="seg-max">${entry.items.length}</span>）</span>
            <input type="number" data-field="current" min="1" max="${entry.items.length}" step="1" value="${esc(String(Math.min(entry.items.length, Math.max(1, entry.current || 1))))}">
        </label>
    `;
    const itemsEl = body.querySelector('[data-field="items"]');
    const countEl = body.querySelector('[data-role="seg-count"]');
    const maxEl = body.querySelector('[data-role="seg-max"]');
    const curEl = body.querySelector('[data-field="current"]');
    const syncSegCount = () => {
        const parsed = splitBeats(itemsEl?.value || '');
        const total = Math.max(1, parsed.length);
        if (countEl) countEl.textContent = String(parsed.length);
        if (maxEl) maxEl.textContent = String(total);
        if (curEl) {
            curEl.max = String(total);
            if (Number(curEl.value) > total) curEl.value = String(total);
        }
    };
    itemsEl?.addEventListener('input', syncSegCount);

    const picked = await storyDialog({
        title: `查看 / 编辑第 ${beat} 拍细分`,
        body,
        wide: true,
        actions: [
            { label: '关闭', result: null, kind: 'cancel' },
            { label: '保存修改', result: { save: true }, kind: 'ok', emit: true },
        ],
    });
    if (!picked?.save) return false;
    const nextItems = splitBeats(picked.fields?.items || '');
    if (!nextItems.length) {
        toast('至少保留 1 段内容；如果想删除这一拍细分，请直接点「丢弃」。', 'warning');
        return false;
    }
    const nextCurrent = Math.max(1, Math.min(nextItems.length, Math.round(toNumber(picked.fields?.current, entry.current || 1))));
    await writeSubdivEntry(beat, {
        title: String(picked.fields?.title || '').trim(),
        plan: String(picked.fields?.plan || '').trim(),
        items: nextItems,
        current: nextCurrent,
    });
    syncMainInjection();
    if (panel && !panel.hidden) render();
    toast(`已保存第 ${beat} 拍细分（共 ${nextItems.length} 段，当前第 ${nextCurrent} 段）。`, 'success');
    return true;
}

/**
 * ★ 0.74.3：对当前已有主线章一键运行「自动拆细拍承接长细节」。
 * 适合生成主线时忘了勾选、或手改完拍表后想一次性把长细节分配进细拍。
 */
async function openAutoSubdivDialog() {
    const s = settings();
    syncChapterPin();
    const main = mainState();
    const beats = beatsOf(main);
    if (!beats.length) {
        toast('还没有主线拍表 —— 先设计或生成一章主线。', 'warning');
        return false;
    }
    const cur = Math.max(1, Math.min(beats.length, currentBeat(main)));
    const pinnedChapter = String(s.run.chapterPin || '').trim();
    const pinnedChapterStyle = normalizeStyleFlags(s.run.chapterStylePin);
    const body = document.createElement('div');
    body.className = 'sd-chapter-form';
    body.innerHTML = `
        <p class="sd-dialog-note">
            <b>一键自动细拍本章</b>：把你的长细节要求交给模型，由模型自行判断<b>哪些拍需要细拍、各分几段（2~6 段）</b>，把细节无遗漏落进对应拍的细分表（简短过渡拍会自动跳过）。
        </p>
        ${formatPinnedBanner(pinnedChapter, pinnedChapterStyle, '已自动预填到下方，可直接补充或修改')}
        <label class="sd-dialog-field">
            <span>要落进细拍的详细剧情 / 细节要求<b>（留空 = 按当前拍表与已钉住要求自行判断）</b></span>
            <textarea data-field="ask" rows="7" placeholder="把需要展开、不能漏掉的细节写在这里（人物动作顺序、物品描写、台词意图、感官与情绪拉扯等）…">${esc(pinnedChapter)}</textarea>
        </label>
        <label class="sd-dialog-field">
            <span>评估哪些拍</span>
            <select data-field="scope">
                <option value="remaining" selected>未演与当前拍（第 ${cur}~${beats.length} 拍；不碰已演拍）</option>
                <option value="all">整章全部拍（第 1~${beats.length} 拍）</option>
            </select>
        </label>
        <label class="sd-review-toggle">
            <input type="checkbox" data-field="replaceRange" checked>
            <span>覆盖所选范围内的旧细分（未选中的已演拍不受影响）</span>
        </label>
        ${renderStyleFlavorControls(pinnedChapterStyle, 'subdiv')}
    `;
    bindStyleFlavorControls(body, 'subdiv');

    const picked = await storyDialog({
        title: '🧩 一键自动细拍本章',
        body,
        actions: [
            { label: '取消', result: null, kind: 'cancel' },
            { label: '开始自动规划并生成细拍', result: { go: true }, kind: 'ok', emit: true },
        ],
    });
    if (!picked?.go) return false;
    const ask = String(picked.fields?.ask || '').trim();
    const scope = String(picked.fields?.scope || 'remaining');
    const minBeat = scope === 'all' ? 1 : cur;
    const replaceRange = Boolean(picked.fields?.replaceRange);
    const style = readStyleFlagsFromFields(picked.fields);
    void generateAutoSubdivs({
        quiet: false,
        userText: userAskText(ask, 'chapter'),
        style,
        minBeat,
        maxBeat: beats.length,
        replaceRange,
    });
    return true;
}

/**
 * ★ 0.33.0（用户提的）：**支线 / 插曲也有「先说要求」的弹窗** —— 跟篇章与主线同款。
 *
 * 以前这两颗按钮是**直接生成**的：想说「别写成第二个主线」没地方写，
 * 想重生成也只能先删掉再来一遍（连「上一版哪里不行」都说不出口）。
 * 现在统一成：**要求**（可钉住）+ **朱批**（只批这一次），加新的与重生成共用这一个窗口。
 *
 * @param {'thread'|'side'} task
 * @param {{ replaceId?: string }} [opts] 传 replaceId = 重生成那一条（id 不变，原地替换）
 * @returns {Promise<boolean>} true = 已发起生成；false = 取消 / 只是清了钉住
 */
async function openSideDialog(task, { replaceId = '' } = {}) {
    const s = settings();
    const isThread = task === 'thread';
    const label = isThread ? '支线' : '插曲';
    const list = isThread ? threadsState() : interludesState();
    const old = replaceId ? list.find((item) => String(item.id) === String(replaceId)) : null;
    const pinKey = isThread ? 'threadPin' : 'interludePin';
    const stylePinKey = isThread ? 'threadStylePin' : 'interludeStylePin';
    const pinned = String(s.run[pinKey] || '').trim();
    const pinnedStyle = normalizeStyleFlags(s.run[stylePinKey]);
    const hasPinned = Boolean(pinned || hasStyleFlags(pinnedStyle));

    const body = document.createElement('div');
    body.className = 'sd-epic-form';
    body.innerHTML = `
        <p class="sd-dialog-note">${isThread
            ? '<b>支线是配菜</b>：它永远服务主线（<b>给动机 / 给线索 / 给压力 / 给位移</b>），只写一个落点，一两拍就收。'
            : '<b>插曲是幕间小段</b>：让故事喘口气，<b>不推进主线</b>，一到两个画面就该结束。'}</p>
        ${old ? `<p class="sd-dialog-pin">🔁 <b>正在重生成</b>这一条：<br>${esc(String(unwrap(old[isThread ? THREAD_FIELDS.title : INTERLUDE_FIELDS.title]) ?? ''))}</p>` : ''}
        ${formatPinnedBanner(pinned, pinnedStyle)}
        <label class="sd-dialog-field">
            <span>你对这条${label}的要求 / 倾向<b>（留空 = 让它自己按当前处境判断）</b></span>
            <textarea data-field="ask" rows="5" placeholder="${isThread
                ? '例如：&#10;· 我要一条给主角「动机」的线，别抢主线当前那一拍的戏&#10;· 只写一个落点，一两拍就收，接不上就写「已收尾」'
                : '例如：&#10;· 写一段集市上的日常，带一点旧事的余味&#10;· 别推进主线，也别把埋着的那根线点破'}">${esc(pinned)}</textarea>
        </label>
        ${renderStyleFlavorControls(pinnedStyle, task)}
        ${renderReviewOptionControl()}
        <label class="sd-dialog-field">
            <span>朱批 —— 上一版<b>哪里不行</b><b>（只这一次生效；不写 = 没批过）</b></span>
            <textarea data-field="critique" rows="3" placeholder="例如：&#10;· 写成第二个主线了，抢戏&#10;· 跟上次那条几乎一样，只换了名字&#10;· 落点太大，一两拍收不住"></textarea>
        </label>
        <p class="sd-dialog-hint">${pinHint(isThread ? '重生成这条支线' : '重生成这段插曲')}<br>${CRITIQUE_HINT}</p>`;
    bindStyleFlavorControls(body, task);

    const picked = await storyDialog({
        title: replaceId ? `重新生成这条${label}` : `再加一条${label}`,
        body,
        actions: [
            { label: '取消', result: null, kind: 'cancel' },
            { label: '留空，让它自己判断', result: { go: true, ask: '' } },
            ...(hasPinned ? [{ label: '清掉钉住的要求', result: { go: false, clear: true } }] : []),
            { label: '按这些要求生成（只这一次）', result: { go: true, submit: true }, emit: true },
            { label: '记住它，每轮都带上', result: { go: true, submit: true, pin: true }, kind: 'ok', emit: true },
        ],
    });

    if (!picked) return false;                                  // 取消 / Esc / 点遮罩
    if (picked.clear) { clearPin(task); toast('已清掉钉住的要求。', 'info'); render(); return false; }
    if (!picked.go) return false;

    const ask = String(picked.ask || '').trim() || String(picked.fields?.ask || '').trim();
    const style = readStyleFlagsFromFields(picked.fields);
    const reviewAfter = readReviewFlagFromFields(picked.fields);
    const critique = String(picked.fields?.critique || '').trim();
    if (picked.pin) {
        if (ask || hasStyleFlags(style)) { pinAsk({ task, ask, style }); toast('已记住这条要求 —— 以后每次重生成都会带上它。', 'success'); }
        else { clearPin(task); }
    }

    const common = {
        quiet: false,
        force: true,
        userText: userAskText(ask, task),
        critique: critiqueText(critique, task),
        replaceId,
        style,
        reviewAfter,
    };
    if (isThread) void generateThread(common);
    else void generateInterlude(common);
    return true;
}

/**
 * 生成 / 校准篇章。
 *
 * ⚠ `entry` 的语义在 0.22.0 变了：以前是「这份篇章校准到总第几章」（进度是全局的），
 *   现在**进度是这一册自己的**（`史诗.更新到第几章` = 这一册写到第几章了）：
 *     · `establish`（定一部**新的**）→ 进度**归零**，章表第 1 条就是"接下来马上要发生的事"；
 *     · `evolve`（按玩家实际做的校准）→ **进度不动**，只改还没写的那几章。
 */
async function generateEpic({ quiet = true, userText = '', force = false, mode = 'establish', diverged = '', entry = 0, critique = '', targetChapters = 0, keepChapters = null, adjustCurrent = false, style = undefined, reviewAfter = false } = {}) {
    if (!mvu()?.getMvuData) {
        if (!quiet) toast('MVU 未加载：先确认酒馆助手与 MVU 装好了、这个聊天有变量。', 'warning');
        return false;
    }
    const key = `epic:${chatKey()}`;
    if (!force && isBackingOff(key)) return false;
    const generateToken = beginGenerate(mode === 'audit' ? '篇章检查' : (mode === 'extend' ? '重排扩充篇章' : '篇章'), { quiet });
    if (!generateToken) return false;
    if (quiet) toast(mode === 'establish'
        ? '正在请故事神谕定下一部篇章（一部完整的大故事）…'
        : (mode === 'extend'
            ? '正在保留已锁定章节、重排并扩充后续篇章…'
            : '正在按他实际做的事重新校准篇章…'));
    const origin = chatKey();
    // establish = 换新的一部 → 进度归零；evolve / extend = 不动进度
    const progress = mode === 'establish' ? 0 : null;
    // 先保留旧篇章快照，成功采用新篇章后才淘汰；请求中的防重复由 taskOpts 临时提供。
    const outgoing = mode === 'establish' ? epicOf(rootOf()) : null;
    const beforeEpicSnapshot = epicOf(rootOf());
    const beforeWrittenSnapshot = epicChapter(beforeEpicSnapshot);
    const beforeTotalSnapshot = epicChapterCount(beforeEpicSnapshot);
    const resolvedKeep = mode === 'extend'
        ? Math.max(beforeWrittenSnapshot, Math.min(beforeTotalSnapshot, Math.round(toNumber(keepChapters, beforeWrittenSnapshot))))
        : null;
    const resolvedAdjust = Boolean(mode === 'extend' && adjustCurrent && resolvedKeep < beforeTotalSnapshot);
    const requestedTarget = Math.round(toNumber(targetChapters, 0));
    const resolvedTarget = mode === 'extend'
        ? Math.max(Math.min(24, (resolvedKeep ?? beforeWrittenSnapshot) + (resolvedAdjust ? 2 : (beforeTotalSnapshot > 0 ? 1 : 0))), Math.min(24, Math.round(toNumber(targetChapters, beforeTotalSnapshot + 1))))
        : (mode === 'establish'
            ? (requestedTarget > 0 ? Math.max(1, Math.min(24, requestedTarget)) : 0)
            : (mode === 'evolve'
                ? (requestedTarget > 0
                    ? Math.max(Math.max(1, beforeWrittenSnapshot), Math.min(24, requestedTarget))
                    : (beforeTotalSnapshot > 0 ? beforeTotalSnapshot : 0))
                : (beforeTotalSnapshot > 0 ? beforeTotalSnapshot : 0)));
    const epicSystemPrompt = buildEpicSystemPrompt({
        mode,
        diverged,
        tone: toneDirective(settings().tone),
        chapter: mode === 'establish' ? 0 : Math.max(0, Math.round(toNumber(entry, 0))),
        ...(resolvedTarget > 0 ? { targetChapters: resolvedTarget } : {}),
        ...(mode === 'extend' ? { keepChapters: resolvedKeep, adjustCurrent: resolvedAdjust } : {}),
    });
    const epicTaskOptsBase = {
        replacingEpic: mode === 'establish',
        epicMode: mode,
        ...(style !== undefined ? { style } : {}),
        ...(resolvedTarget > 0 ? { targetChapters: resolvedTarget } : {}),
        ...(mode === 'extend' ? { keepChapters: resolvedKeep, adjustCurrent: resolvedAdjust } : {}),
    };
    try {
        let raw = await askOracle({
            task: 'epic',
            taskOpts: { ...epicTaskOptsBase, critique },
            ephemeralSystem: epicSystemPrompt,
            quiet,
            userText,
        });
        if (raw === ORACLE_CANCELLED) return false;          // 用户中断：不记失败、不弹错
        if (raw === null) { clearFailed(key); return false; }
        if (origin && chatKey() !== origin) {
            clearFailed(key);
            console.info('[故事导演] 生成期间切换了聊天，这份篇章（属于旧聊天）没有落盘。');
            return false;
        }
        let blocks = parseBlocks(raw, 'StoryEpic');
        let epic = blocks.length ? epicFromBlock(blocks[blocks.length - 1], { chapter: progress }) : null;
        if (!epic || !epicStarted(epic)) {
            // ★ 0.38.8：区块在、字段对不上时，把**它实际用的字段名**一并报出来（别只说「没解析到」）。
            const last = blocks.length ? blocks[blocks.length - 1] : '';
            const names = last ? recognizedFieldNames(last) : [];
            reportBlockFailure('StoryEpic', raw, names.length
                ? `区块在，但字段名/内容对不上 —— 我认出的字段是【${names.slice(0, 8).join('、')}】；这次要的是 \`标题:\` \`篇章:\` \`章内容:\``
                : '');
            markFailed(key);
            return false;
        }
        if (reviewAfter && typeof maybeReviewAndRewriteDraft === 'function') {
            endGenerate(generateToken);
            const reviewed = await maybeReviewAndRewriteDraft({
                task: 'epic',
                raw,
                draftText: wrapDraftBlock('StoryEpic', blocks[blocks.length - 1]),
                styleFlags: style !== undefined ? style : pinnedStyleFlags('epic'),
                userAsk: userText,
                pinnedAsk: pinnedAskText('epic'),
                userCritique: critique,
                replacingEpic: mode === 'establish',
                epicMode: mode,
                keepChapters: resolvedKeep ?? (mode !== 'establish' ? beforeWrittenSnapshot : 0),
                adjustCurrent: resolvedAdjust,
                origin,
                regenerateRaw: async (handoff) => {
                    const rwToken = beginGenerate('重写·篇章', { quiet: false });
                    if (!rwToken) return null;
                    try {
                        return await askOracle({
                            task: 'epic',
                            taskOpts: { ...epicTaskOptsBase, critique: handoff },
                            ephemeralSystem: epicSystemPrompt,
                            quiet: false,
                            userText,
                        });
                    } finally { endGenerate(rwToken); }
                },
            });
            if (reviewed?.cancelled) return false;
            if (reviewed?.rewriteFailed) { toast('篇章重写失败，未改动当前状态。', 'warning'); return false; }
            if (reviewed?.rewritten) {
                raw = reviewed.raw;
                blocks = parseBlocks(raw, 'StoryEpic');
                epic = blocks.length ? epicFromBlock(blocks[blocks.length - 1], { chapter: progress }) : null;
                if (!epic || !epicStarted(epic)) {
                    const last = blocks.length ? blocks[blocks.length - 1] : '';
                    const names = last ? recognizedFieldNames(last) : [];
                    reportBlockFailure('StoryEpic', raw, names.length
                        ? `区块在，但字段名/内容对不上 —— 我认出的字段是【${names.slice(0, 8).join('、')}】；这次要的是 \`标题:\` \`篇章:\` \`章内容:\``
                        : '');
                    markFailed(key);
                    return false;
                }
            }
        }
        // ★ 校准（evolve）、检查（audit）与重排扩充（extend）**都不许换名字**：这一部还叫这个名字 —— 已经写过的章挂在
        //   它下面，中途改名就是用户看到的「大纲自己变了」。要换名字只有两条路：
        //   ① 这一部写完了自动开新的一部（establish）；② 用户手动点「重新定篇章（换一部）」。
        if (epic && (mode === 'evolve' || mode === 'audit' || mode === 'extend')) {
            const keepTitle = String(unwrap(epicOf(rootOf())[EP.title]) ?? '').trim();
            if (keepTitle) epic[EP.title] = keepTitle;
        }
        // ★ 0.61.1 / 0.70.0：校准 / 检查 / 重排扩充**绝不许动已锁定章节**，也不许把进度打回去。
        const beforeEpic = epicOf(rootOf());
        const beforeWritten = epicChapter(beforeEpic);
        const beforeChapters = epicChapters(beforeEpic);
        const lockTarget = mode === 'extend'
            ? Math.max(beforeWritten, Math.round(toNumber(keepChapters, beforeWritten)))
            : beforeWritten;
        let keptProgress = null;
        let restoredChapters = 0;
        let pinnedCount = 0;
        if (mode !== 'establish' && lockTarget > 0 && beforeChapters.length) {
            pinnedCount = Math.min(lockTarget, beforeChapters.length);
            const incoming = epicChapters(epic).slice();
            for (let i = 0; i < pinnedCount; i += 1) {
                if (incoming[i] !== beforeChapters[i]) { incoming[i] = beforeChapters[i]; restoredChapters += 1; }
            }
            // 模型交的表太短（比锁定章节还少）时，把旧表补齐，避免已演或锁定章凭空消失
            if (incoming.length < pinnedCount) incoming.push(...beforeChapters.slice(incoming.length, pinnedCount));
            epic[EP.chapters] = incoming;
            keptProgress = Math.min(beforeWritten, Math.max(pinnedCount, incoming.length));
        }
        // ★ 检查（audit）：比对章表，把结论**念给用户听**（默认「照旧」才是正常结果）。
        if (mode === 'audit') {
            const before = epicChapters(epicOf(rootOf()));
            const after = epicChapters(epic);
            const changed = stableJson(before) !== stableJson(after);
            const verdict = storyAuditVerdict(raw);
            const run = settings().run;
            run.lastAudit = {
                at: aiMessageCount(),
                章: String(unwrap(epicOf(rootOf())[EP.chapter]) ?? ''),
                结果: changed ? 'adjusted' : 'unchanged',
                说明: verdict.slice(0, 200),
            };
            save();
            toast(changed
                ? `篇章检查：往后几章已按实际发展调整${verdict ? ` —— ${verdict}` : '。'}`
                : `篇章检查：这一部往后几章还成立，没动它${verdict ? `（${verdict}）` : '。'}`,
                'info');
            console.info(`[故事导演] 篇章检查结果：${changed ? '有调整' : '照旧'}${verdict ? `｜${verdict}` : ''}`);
        }
        if (restoredChapters) {
            console.info(`[故事导演] ${mode === 'extend' ? '重排扩充' : '校准'}结果里改动了 ${restoredChapters} 条已锁定章节，已按原样钉回去（进度仍是第 ${beforeWritten} 章）。`);
        }
        await applyEpic(epic, { quiet: false, mode, entry: progress, keepProgress: keptProgress, keepCount: pinnedCount, adjustCurrent: resolvedAdjust });
        if (origin && chatKey() !== origin) return false;
        if (outgoing && epicStarted(outgoing)) {
            rememberRetiredEpic(outgoing, { why: epicFinished(outgoing) ? 'finished' : 'replaced' });
        }
        return true;
    } catch (error) {
        console.debug('[故事导演] 生成史诗失败', error);
        const failure = noteGenerateFailure(error);
        toast(failureToastText(failure), failure.kind === 'other' ? 'error' : 'warning');
        markFailedFromError(key, error);
        return false;
    } finally {
        endGenerate(generateToken);
        // pending 由本函数独家负责：无论成功、失败还是中途换了聊天，结束就放开
        clearPending(key);
        if (panel && !panel.hidden) render();
    }
}

/**
 * 生成新的一章主线（面板按钮 / 自动开章 / 重排剩余拍共用）。keep>0 时保留前 keep 拍不动。
 */
async function generateChapter({ quiet = true, regenerate = false, rejected = null, userText = '', force = false, keep = undefined, restart = false, preserveCurrent = false, critique = '', onBlocked = null, style = undefined, reviewAfter = false, autoSubdiv = false, autoSubdivAsk = '' } = {}) {
    // ★ 先把 keep 归一成**明确的数字**，后面所有判断与落盘都用它。
    //   undefined = 自动：保住这一章已经演过的拍，新拍接在后面（默认行为，防「重生成把进度打回第 1 拍」）；
    //   0 / restart: true = 整章重来；
    //   >0 = 强制保留前 N 拍。
    let openingNextAfterFinished = false;
    let finishedMainSnapshot = null;
    let currentBeatCount = 0;
    {
        const current = mainState();
        const currentBeats = beatsOf(current);
        currentBeatCount = currentBeats.length;
        const currentFinished = isMainChapterFinished(current);
        const playedNow = Math.max(0, Math.min(currentBeats.length, currentBeat(current) - 1));
        // ★ 0.70.2：当前主线章已经演完（拍全推完 / 已收尾），且本次是「开下一章」而非「重排当前章」：
        //   ① 必须从第 1 拍开新章（不把上一章已演完的拍当成新章前几拍）；
        //   ② 开生成前先补记刚演完的上一章并推进篇章进度（幂等），让神谕拿到更新后的 ▶ 章号。
        openingNextAfterFinished = !regenerate && !(keep > 0) && currentFinished;
        if (openingNextAfterFinished) {
            restart = true;
            finishedMainSnapshot = current;
        }
        keep = (restart || keep === 0)
            ? 0
            : (keep === undefined || keep === null ? playedNow : Math.max(0, Math.round(toNumber(keep, 0))));
    }
    const preserveActive = Boolean(preserveCurrent && keep > 0 && !restart);
    if (!mvu()?.replaceMvuData && !mvu()?.getMvuData) {
        if (!quiet) toast('MVU 未加载：先确认酒馆助手与 MVU 装好了、这个聊天有变量。', 'warning');
        return false;
    }
    const key = `chapter:${chatKey()}:${regenerate ? 're' : 'new'}`;
    if (!force && isBackingOff(key)) return false;
    const generateToken = beginGenerate(regenerate ? '重写这一章' : '下一章', { quiet });
    if (!generateToken) { onBlocked?.(); return false; }
    if (openingNextAfterFinished && finishedMainSnapshot) {
        await settleFinishedChapterIfNeeded(finishedMainSnapshot);
        if (panel && !panel.hidden) render();
    }
    const button = panel?.querySelector('.sd-generate-chapter');
    const label = button?.textContent || '';
    if (button && !quiet) { button.disabled = true; button.textContent = '生成中…'; }
    if (quiet) toast('正在请故事神谕设计下一章…');
    // 身份钉：神谕调用可能跨几十秒，期间用户可能切了聊天。为 A 聊天设计的章绝不能写进 B 聊天。
    const origin = chatKey();
    // ★ 0.74.3：在 applyChapter 改变章名之前拍下本次要求与风味快照，防止新章标题切换清掉 chapterPin 导致自动细拍丢细节。
    const autoSubdivAskSnapshot = String(autoSubdivAsk || '').trim()
        || String(userText || '').trim()
        || (typeof pinnedAskText === 'function' ? pinnedAskText('chapter') : '');
    const autoSubdivStyleSnapshot = style !== undefined
        ? style
        : (typeof pinnedStyleFlags === 'function' ? pinnedStyleFlags('chapter') : undefined);
    const partialTarget = preserveActive ? Math.max(currentBeatCount, settings().beatTarget) : settings().beatTarget;
    try {
        let raw = await askOracle({
            task: 'chapter',
            regenerate,
            rejected,
            keep,
            remaining: keep > 0 ? remainingBeatBudget(keep, partialTarget) : 0,
            quiet,
            userText,
            // ★ 朱批只影响这一次重生成（不进钉住、不落盘）。
            taskOpts: {
                critique, regenerate, keep,
                remaining: keep > 0 ? remainingBeatBudget(keep, partialTarget) : 0,
                ...(preserveActive ? { preserveCurrent: true } : {}),
                ...(style !== undefined ? { style } : {}),
                ...(autoSubdiv ? { autoSubdiv: true } : {}),
            },
        });
        if (raw === ORACLE_CANCELLED) return false;          // 用户中断：不记失败、不弹错
        if (raw === null) { markFailed(key); return false; }
        if (origin && chatKey() !== origin) {
            console.info('[故事导演] 生成期间切换了聊天，这一章（属于旧聊天）没有落盘。');
            return false;
        }
        let blocks = parseBlocks(raw, 'StoryChapters');
        let chapter = blocks.length ? chapterFromBlock(blocks[blocks.length - 1], { index: Object.keys(settings().chapters || {}).length }) : null;
        if (!chapter || (!chapter[MAIN_BEATS].length && keep <= 0)) {
            reportBlockFailure('StoryChapters', raw, chapter && !chapter[MAIN_BEATS].length
                ? '区块在，但**拍列表是空的** —— `拍:` 那一行没写出来（或写得认不出来）'
                : '');
            markFailed(key);
            return false;
        }
        let anchors = anchorsOf(chapter);
        if (anchors.length !== chapter[MAIN_BEATS].length || anchors.some((anchor) => !anchor)) {
            reportBlockFailure('StoryChapters', raw, '剧情锚点缺失或与拍数不一致：每拍必须有一个同编号的非空锚点。本次结果未采用，请补齐后重试。');
            markFailed(key);
            return false;
        }
        if (reviewAfter && typeof maybeReviewAndRewriteDraft === 'function') {
            endGenerate(generateToken);
            const reviewed = await maybeReviewAndRewriteDraft({
                task: 'chapter',
                raw,
                draftText: wrapDraftBlock('StoryChapters', blocks[blocks.length - 1]),
                styleFlags: style !== undefined ? style : pinnedStyleFlags('chapter'),
                userAsk: userText,
                pinnedAsk: pinnedAskText('chapter'),
                userCritique: critique,
                keep,
                preserveCurrent: preserveActive,
                origin,
                regenerateRaw: async (handoff) => {
                    const rwToken = beginGenerate('重写·本章', { quiet: false });
                    if (!rwToken) return null;
                    try {
                        return await askOracle({
                            task: 'chapter',
                            regenerate,
                            rejected,
                            keep,
                            remaining: keep > 0 ? remainingBeatBudget(keep, partialTarget) : 0,
                            quiet: false,
                            userText,
                            taskOpts: {
                                critique: handoff, regenerate, keep,
                                remaining: keep > 0 ? remainingBeatBudget(keep, partialTarget) : 0,
                                ...(preserveActive ? { preserveCurrent: true } : {}),
                                ...(style !== undefined ? { style } : {}),
                                ...(autoSubdiv ? { autoSubdiv: true } : {}),
                            },
                        });
                    } finally { endGenerate(rwToken); }
                },
            });
            if (reviewed?.cancelled) return false;
            if (reviewed?.rewriteFailed) { toast('本章重写失败，未改动当前状态。', 'warning'); return false; }
            if (reviewed?.rewritten) {
                raw = reviewed.raw;
                blocks = parseBlocks(raw, 'StoryChapters');
                chapter = blocks.length ? chapterFromBlock(blocks[blocks.length - 1], { index: Object.keys(settings().chapters || {}).length }) : null;
                if (!chapter || (!chapter[MAIN_BEATS].length && keep <= 0)) {
                    reportBlockFailure('StoryChapters', raw, chapter && !chapter[MAIN_BEATS].length
                        ? '区块在，但**拍列表是空的** —— `拍:` 那一行没写出来（或写得认不出来）'
                        : '');
                    markFailed(key);
                    return false;
                }
                anchors = anchorsOf(chapter);
                if (anchors.length !== chapter[MAIN_BEATS].length || anchors.some((anchor) => !anchor)) {
                    reportBlockFailure('StoryChapters', raw, '剧情锚点缺失或与拍数不一致：每拍必须有一个同编号的非空锚点。本次结果未采用，请补齐后重试。');
                    markFailed(key);
                    return false;
                }
            }
        }
        if (settings().strengthenOutline === true) {
            const issue = anchors.map(outlineAnchorIssue).find(Boolean);
            if (issue) {
                console.info(`[故事导演] 强化模式收到粒度偏宽的剧情锚点：${issue}`);
                if (!quiet) toast(issue, 'warning');
            }
        }
        clearFailed(key);
        await applyChapter(chapter, { quiet: false, keep, preserveCurrent: preserveActive });
        if (autoSubdiv && typeof generateAutoSubdivs === 'function') {
            // 先释放章节生成锁，再进入第 2 步自动细拍（局部重排只评估新排出的第 keep+1..末尾拍）
            endGenerate(generateToken);
            const totalNow = beatsOf(mainState()).length;
            if (totalNow > 0) {
                const minBeat = keep > 0 ? Math.min(totalNow, keep + 1) : 1;
                await generateAutoSubdivs({
                    quiet,
                    userText: autoSubdivAskSnapshot,
                    critique,
                    style: autoSubdivStyleSnapshot,
                    minBeat,
                    maxBeat: totalNow,
                    replaceRange: false,
                    origin,
                });
            }
        }
        return true;
    } catch (error) {
        console.debug('[故事导演] 生成主线失败', error);
        const failure = noteGenerateFailure(error);
        toast(failureToastText(failure), failure.kind === 'other' ? 'error' : 'warning');
        markFailedFromError(key, error);
        return false;
    } finally {
        endGenerate(generateToken);
        if (button && !quiet) { button.disabled = false; button.textContent = label; }
        // 让面板上的「神谕生成中…」及时消失（成功时 applyChapter 已经重画过，这里是失败/静默路径的兜底）
        if (panel && !panel.hidden) render();
    }
}

async function generateThread({ quiet = true, userText = '', force = false, critique = '', replaceId = '', style = undefined, reviewAfter = false } = {}) {
    const key = `thread:${chatKey()}`;
    if (!force && isBackingOff(key)) return false;
    const generateToken = beginGenerate('支线', { quiet });
    if (!generateToken) return false;
    if (quiet) toast('正在请故事神谕设计一条支线…');
    const origin = chatKey();
    try {
        let raw = await askOracle({ task: 'thread', quiet, userText, taskOpts: { critique, ...(style !== undefined ? { style } : {}) } });
        if (raw === ORACLE_CANCELLED) return false;          // 用户中断：不记失败、不弹错
        if (raw === null) { markFailed(key); return false; }
        if (origin && chatKey() !== origin) {
            console.info('[故事导演] 生成期间切换了聊天，这条支线（属于旧聊天）没有落盘。');
            return false;
        }
        let blocks = parseBlocks(raw, 'StoryThreads');
        let thread = blocks.length ? threadFromBlock(blocks[blocks.length - 1], {}) : null;
        if (!thread) { reportBlockFailure('StoryThreads', raw); markFailed(key); return false; }
        if (reviewAfter && typeof maybeReviewAndRewriteDraft === 'function') {
            endGenerate(generateToken);
            const reviewed = await maybeReviewAndRewriteDraft({
                task: 'thread',
                raw,
                draftText: wrapDraftBlock('StoryThreads', blocks[blocks.length - 1]),
                styleFlags: style !== undefined ? style : pinnedStyleFlags('thread'),
                userAsk: userText,
                pinnedAsk: pinnedAskText('thread'),
                userCritique: critique,
                origin,
                regenerateRaw: async (handoff) => {
                    const rwToken = beginGenerate('重写·支线', { quiet: false });
                    if (!rwToken) return null;
                    try {
                        return await askOracle({ task: 'thread', quiet: false, userText, taskOpts: { critique: handoff, ...(style !== undefined ? { style } : {}) } });
                    } finally { endGenerate(rwToken); }
                },
            });
            if (reviewed?.cancelled) return false;
            if (reviewed?.rewriteFailed) { toast('支线重写失败，未改动当前状态。', 'warning'); return false; }
            if (reviewed?.rewritten) {
                raw = reviewed.raw;
                blocks = parseBlocks(raw, 'StoryThreads');
                thread = blocks.length ? threadFromBlock(blocks[blocks.length - 1], {}) : null;
                if (!thread) { reportBlockFailure('StoryThreads', raw); markFailed(key); return false; }
            }
        }
        clearFailed(key);
        // ★ 0.33.0：重生成 = **替换那一条**（同一个 id），不是再挂一条。
        thread.id = replaceId || nextId(threadsState().map((item) => item.id), 't');
        thread[THREAD_FIELDS.status] = STATUS_ACTIVE;
        await applyThread(thread, { quiet: false });
        return true;
    } catch (error) {
        console.debug('[故事导演] 生成支线失败', error);
        const failure = noteGenerateFailure(error);
        toast(failureToastText(failure), failure.kind === 'other' ? 'error' : 'warning');
        markFailedFromError(key, error);
        return false;
    } finally {
        endGenerate(generateToken);
        if (panel && !panel.hidden) render();
    }
}

async function generateInterlude({ quiet = true, userText = '', force = false, critique = '', replaceId = '', style = undefined, reviewAfter = false } = {}) {
    const key = `interlude:${chatKey()}`;
    if (!force && isBackingOff(key)) return false;
    const generateToken = beginGenerate('插曲', { quiet });
    if (!generateToken) return false;
    if (quiet) toast('正在请故事神谕设计一条插曲…');
    const origin = chatKey();
    try {
        // ⚠ 必须用 task:'side'（小插曲）。'interlude' 现在是**间章**那条通道，
        //    用错会让不占幕的小插曲生成出一整章的数据结构。
        let raw = await askOracle({ task: 'side', quiet, userText, taskOpts: { critique, ...(style !== undefined ? { style } : {}) } });
        if (raw === ORACLE_CANCELLED) return false;          // 用户中断：不记失败、不弹错
        if (raw === null) { markFailed(key); return false; }
        if (origin && chatKey() !== origin) {
            console.info('[故事导演] 生成期间切换了聊天，这条插曲（属于旧聊天）没有落盘。');
            return false;
        }
        let blocks = parseBlocks(raw, 'StoryInterlude');
        let interlude = blocks.length ? interludeFromBlock(blocks[blocks.length - 1], {}) : null;
        if (!interlude) { reportBlockFailure('StoryInterlude', raw); markFailed(key); return false; }
        if (reviewAfter && typeof maybeReviewAndRewriteDraft === 'function') {
            endGenerate(generateToken);
            const reviewed = await maybeReviewAndRewriteDraft({
                task: 'side',
                raw,
                draftText: wrapDraftBlock('StoryInterlude', blocks[blocks.length - 1]),
                styleFlags: style !== undefined ? style : pinnedStyleFlags('side'),
                userAsk: userText,
                pinnedAsk: pinnedAskText('side'),
                userCritique: critique,
                origin,
                regenerateRaw: async (handoff) => {
                    const rwToken = beginGenerate('重写·插曲', { quiet: false });
                    if (!rwToken) return null;
                    try {
                        return await askOracle({ task: 'side', quiet: false, userText, taskOpts: { critique: handoff, ...(style !== undefined ? { style } : {}) } });
                    } finally { endGenerate(rwToken); }
                },
            });
            if (reviewed?.cancelled) return false;
            if (reviewed?.rewriteFailed) { toast('插曲重写失败，未改动当前状态。', 'warning'); return false; }
            if (reviewed?.rewritten) {
                raw = reviewed.raw;
                blocks = parseBlocks(raw, 'StoryInterlude');
                interlude = blocks.length ? interludeFromBlock(blocks[blocks.length - 1], {}) : null;
                if (!interlude) { reportBlockFailure('StoryInterlude', raw); markFailed(key); return false; }
            }
        }
        clearFailed(key);
        // ★ 0.33.0：重生成 = **替换那一条**（同一个 id），不是再挂一条。
        interlude.id = replaceId || nextId(interludesState().map((item) => item.id), 'i');
        await applyInterlude(interlude, { quiet: false });
        return true;
    } catch (error) {
        console.debug('[故事导演] 生成插曲失败', error);
        const failure = noteGenerateFailure(error);
        toast(failureToastText(failure), failure.kind === 'other' ? 'error' : 'warning');
        markFailedFromError(key, error);
        return false;
    } finally {
        endGenerate(generateToken);
        if (panel && !panel.hidden) render();
    }
}

// 阶段十：自动导演

let evaluating = false;
let evaluateTimer = 0;
let interceptionReady = false;

/** 主线是否已经开篇。 */
function mainStarted(live = null) {
    const main = mainState(live);
    return beatsOf(main).length > 0 || !!String(unwrap(main[MAIN_TITLE]) ?? '').trim();
}

/**
 * 把「活变量」里那份审查结论也复位。
 *
 * 为什么：同一个 MVU 事件里，`rootOf(live)` 会被读好几次，而 `live` 是**事件带来的快照** ——
 * 我们只写 `story`（与 MVU 存储）的话，后面几次读又会把旧结论（`调整` / `缺铺垫` / `驳回`）
 * 从这份快照里拉回来，本轮就会反复处理同一个信号。抹掉它，两边当轮就一致了。
 */
function clearReviewInLive(live) {
    const ns = live?.stat_data?.[NS];
    if (!isPlainObject(ns) || !isPlainObject(ns[MAIN_SECTION])) return;
    ns[MAIN_SECTION][KEY_REVIEW] = REVIEW_PASS;
    ns[MAIN_SECTION][KEY_REVIEW_NOTE] = '';
}

/**
 * 这一章的身份（审查额度按它统计）。
 * 优先用 `run.chapterId`（真开章时播下、重排不动）；老存档没有就退回章名（只为兼容）。
 */
function currentChapterId(live = null) {
    const rt = settings().run;
    if (rt.chapterId) return String(rt.chapterId);
    const title = String(unwrap(mainState(live)[MAIN_TITLE]) ?? '').trim();
    return `title:${title}`;
}

/**
 * 处理「正文模型说这一拍站不住」的回报。返回 true 表示本轮已经重新设计，自动推进让位。
 *
 * ★ **升级梯就是用户定的那条原则**（见 `reviewLadder`）：
 *   正文说「当前主线不合适」→ **只重新设计还没演的拍**（已演的一字不动，篇章不动）；
 *   **同一章累计第 3 次**仍然不合适 → 才允许**改篇章**（只改还没写的章）+ 重建这一章。
 *
 * 两条容易被写坏的：
 *   · 计数**按章累计**（不要求连续）；只在真开新章 / 用户整章重写时归零（见 applyChapter）；
 *   · **同一章最多动一次篇章**（`epicRewroteFor`）—— 否则会「改篇章 → 又报一次 → 又改篇章」，
 *     也就是用户看到的「大纲自己变了」。
 *
 * 节流：两次重排之间至少隔 `redesignGap` 轮（否则模型连着报两次就把调用全烧在这上面）。
 */
async function handleBeatReview({ live = null } = {}) {
    const s = settings();
    // ★ 总开关关着 = 「只手动生成与采用」（见 DEFAULT.autoDirector 的说明）——
    //   审查上的重排同样是**插件自己调模型**，必须一起停。
    //   ⚠ 以前这里只看 autoRedesign，总闸关了它照样在重排 —— 做总开关时顺手审计出来的漏网之鱼。
    if (!s.autoDirector || !s.autoRedesign) return false;
    const main = mainState(live);
    const chapterId = currentChapterId(live);
    // ★ 0.36.0：**判断类字段以正文模型的回报为准** —— 它在消息里用纯文本标签报（见 harvestReviewTag）；
    //   MVU 里那个值在「额外模型解析」模式下根本收不到正文的判断（_.set 会被丢掉），只当兜底。
    const fromReply = s.run.reviewFromReply;
    const fresh = fromReply && fromReply.chapterId === chapterId && fromReply.state ? fromReply : null;
    const noteFromReply = fresh ? String(fresh.note || '') : '';
    if (fresh) { s.run.reviewFromReply = null; save(); }
    const state = fresh ? fresh.state : reviewStateOf(main);
    // 新的章 → 审查额度重新算（由 chapterId 判定，不看章名 —— 章名会变、也会重名）
    if (s.run.reviewStrikesFor !== chapterId) {
        s.run.reviewStrikesFor = chapterId;
        s.run.reviewStrikes = 0;
        s.run.epicRewroteFor = '';
        s.run.setupNote = '';       // 换章了：上一章按着的那一拍作废
        s.run.beatNote = '';
    }
    if (state === REVIEW_PASS) {
        // ⚠ **不清零审查额度**：原则是「同一章累计三次」，中间夹一次通过不该把前两次抹掉
        //   （以前这里一通过就清零，于是永远攒不满 3 次 —— 梯子形同虚设）。
        //   只把节流基准清掉，让下一次信号不必等。
        // ★ 顺手把「上一轮给过的微调回执」收掉 —— 它只该出现一轮（0.27.0）。
        if (s.run.beatNote) { s.run.beatNote = ''; save(); }
        if (s.run.redesignAt) { s.run.redesignAt = 0; save(); }
        return false;
    }

    // ★ **模型自己能消化的事，不花神谕**（0.27.0：用户给正文模型的自由裁量权）：
    //   `调整`   = 它已经按当前趋势把这一拍的**执行方式**改了（目的不变）→ 回它一句边界，继续推进；
    //   `缺铺垫` = 这一步还缺一个来由 → **把这一拍按住**，并在下一轮注入里要求它先补上（用户提的「缓插」）。
    //   两者都**不动计划、不计入打回阶梯**（阶梯只数 `驳回`）。
    const action = reviewAction(state);
    if (action.kind === 'lite') {
        const note = noteFromReply || reviewNoteOf(main);
        await patchMain({ [KEY_REVIEW]: REVIEW_PASS, [KEY_REVIEW_NOTE]: '' }, { live });
        clearReviewInLive(live);
        if (action.note === 'setup') {
            s.run.setupNote = note || '这一步还缺一个来由（谁为什么会这么做 / 局面为什么会突然变成这样）';
            s.run.beatNote = '';
            save();
            toast('正文模型报「这一拍还缺一步铺垫」—— 先按住它，让它补完再演。', 'info');
            console.info(`[故事导演] 缺铺垫：这一拍按住，要求下一轮先补 —— ${s.run.setupNote}`);
        } else {
            s.run.setupNote = '';
            s.run.beatNote = note ? `你改成了：${note}` : '你按当前趋势调整了这一拍的执行';
            save();
            toast('正文模型按当前趋势微调了这一拍的执行（不重排、不花神谕）。', 'info');
            console.info(`[故事导演] 微调：${s.run.beatNote}`);
        }
        if (!panel?.hidden) render();
        return action.hold;         // 缺铺垫：本轮就停在这儿（把这一拍按住）
    }

    // 节流：两次重设计之间至少隔 redesignGap 轮（否则模型连着报两次就把调用全烧在这上面）
    const gap = Math.max(0, Math.round(toNumber(s.redesignGap, 3)));
    const count = aiMessageCount();
    const lastAt = Math.round(toNumber(s.run.redesignAt, 0));
    if (lastAt && count - lastAt < gap) {
        // 还不够间隔：结论留着不清，下一轮再看（这样不会把信号吃掉）
        return false;
    }

    const note = noteFromReply || reviewNoteOf(main);
    // 复位结论，免得下一轮又照它重设计一次
    await patchMain({ [KEY_REVIEW]: REVIEW_PASS, [KEY_REVIEW_NOTE]: '' }, { live });
    clearReviewInLive(live);

    // ★ 判定交给纯函数（model.js 的 reviewLadder）—— 这条原则必须能被离线测。
    const verdict = reviewLadder({
        strikes: s.run.reviewStrikes,
        epicRewritten: s.run.epicRewroteFor === chapterId,
    });
    const played = Math.max(0, currentBeat(main) - 1);
    const why = `${state}」${note ? `：${note}` : ''}`;
    s.run.reviewStrikes = verdict.nextStrikes;
    s.run.redesignAt = count;
    save();

    if (verdict.action === 'retry') {
        // ★ **只重新设计还没演的拍** —— 已演的一字不动，篇章也一个字不动。
        //   第 2 次起把措辞加硬（换一套推进方式），因为「同一个毛病再来一次」说明上一版换汤不换药。
        const harder = verdict.attempt >= 2;
        toast(`正文模型报「${why}——正按当前情况重排剩下的拍（第 ${verdict.attempt}/${STRIKES_BEFORE_EPIC} 次，已演的 ${played} 拍不动）。`, harder ? 'warning' : 'info');
        console.info(`[故事导演] 审查重排（${verdict.reason}）：重设计《${String(unwrap(main[MAIN_TITLE]) ?? '当前章')}》剩下的拍，保留已演的 ${played} 拍。`
            + (harder ? '第 2 次起要求换一套推进方式。' : ''));
        void generateChapter({
            quiet: true, regenerate: true, force: true, keep: played,
            rejected: {
                state,
                note,
                scrap: harder,
                badBeats: harder ? beatsOf(main).slice(played) : undefined,
                reason: harder
                    ? `这一章的**剩余部分**反复立不住（第 ${verdict.attempt} 次）：${note || state}。`
                        + '请**换一套推进方式**：不要沿用原来剩下的那几拍的地点、人物组合与事件顺序，'
                        + '换一条在当前处境下真正走得通的路 —— 但这一章要服务的长线目标不能丢。'
                    : undefined,
            },
        });
        return true;
    }

    // ★ 第 3 次（同一章累计）仍然不合适 → 才允许**改篇章**：只改还没写的那几章，然后重建这一章。
    //   ⚠ 同一章最多动一次（见 reviewLadder 的 ②）—— 记在 epicRewroteFor 上。
    s.run.epicRewroteFor = chapterId;
    save();
    toast(`同一章第 ${verdict.attempt} 次报「${why}」——判断为**这一部往后几章的方向立不住**，正在请神谕改掉还没写的那几章，然后重排剩下的拍。`, 'warning');
    console.info(`[故事导演] 升级：${verdict.reason} → 改篇章未写的章（只这一次），再重排《${String(unwrap(main[MAIN_TITLE]) ?? '当前章')}》剩下的拍。`);
    void (async () => {
        const ok = await generateEpic({
            quiet: true, force: true, mode: 'evolve', entry: null,
            diverged: `这一部篇章往后那几章在实际演出里**同一章连着 ${verdict.attempt} 次**立不住（正文模型报「${state}」${note ? `：${note}` : ''}）。`
                + '请**只改还没写的那几章**：换一条通往同一个终局、但当前处境下真正走得通的路；'
                + '如果某几章的设定本身不可行，就换掉那几章。**已经写过的章不要动，标题也不要改**（这一部还叫这个名字）。',
        });
        if (!ok) {
            // 篇章没改成也不该把故事卡死：照样重排这一章（带着失败原因）
            toast('篇章没能改成功 —— 仍然会重排这一章剩下的拍（它只是配料）。', 'warning');
        }
        void generateChapter({
            // ★ 同样保留已演过的拍：篇章换了方向，也只是「剩下的怎么走」要重新想。
            quiet: true, regenerate: true, force: true, keep: played,
            rejected: {
                state, note, scrap: true,
                badBeats: beatsOf(main).slice(played),
                reason: '长线往后几章的方向已经被判定立不住，篇章刚刚改过。'
                    + '这一章的**剩余部分**要按**新的长线方向**重新设计，不要沿用原来的设计。',
            },
        });
    })();
    return true;
}

/**
 * 「为什么还没有开篇」——把所有能拦住第一章的条件都查一遍，返回一条**给用户看**的说明。
 * ⚠ 这很要紧：以前未开篇时面板只写「还没有拍列表」，用户完全不知道是等、是坏、还是没配好。
 */
function firstChapterBlocker({ live = null } = {}) {
    const s = settings();
    const rt = s.run;
    const count = aiMessageCount();
    const rounds = roundsSinceArmed(rt);
    if (!s.enabled) return { key: 'plugin-off', text: '插件已停用（扩展列表里重新启用）' };
    if (!mvu()) return { key: 'no-mvu', text: 'MVU 没加载：先确认酒馆助手与 MVU 装好了' };
    // ⚠ 0.26.0 起剧情状态住在插件里，所以「有没有变量」要看 **MVU 那棵树在不在**
    //   （它是模型回报进度、也是插件写 token 的地方），不能拿插件里的 story 判断。
    if (!isPlainObject((live && live.stat_data) || mvuData()?.stat_data)) return { key: 'no-namespace', text: '这个聊天还没有 MVU 变量：先和角色聊一句' };
    if (!s.autoDirector) return { key: 'director-off', text: '「总开关」是关着的 —— 点面板顶上的 ⏻ 打开，或点下面的「设计下一章」手动开' };
    if (typeof oracleApi()?.run !== 'function') {
        return { key: 'no-oracle', text: '读不到「故事神谕」的模型连接 —— 确认故事神谕已安装并启用（版本要 1.21 以上，且它的 Hook API 没被关掉）' };
    }
    // ★ 0.32.1：先回答「上一次为什么失败」—— 不然用户只会看到「正在定篇章」而一直等。
    const lastError = rt.lastError;
    const lastBackoff = Math.round(toNumber(lastError?.backoffMs, 0));
    if (lastError?.at && lastBackoff > 0 && Date.now() - Number(lastError.at) < lastBackoff) {
        const left = Math.max(1, Math.ceil((lastBackoff - (Date.now() - Number(lastError.at))) / 60000));
        const what = lastError.kind === 'transport'
            ? `连不上上游${lastError.上游 ? `（${lastError.上游}）` : ''}`
            : lastError.kind === 'provider' ? '上游报错' : '生成失败';
        return {
            key: 'last-error',
            text: `上一次${lastError.task ? `「${lastError.task}」` : ''}${what} —— ${left} 分钟后再自动重试（也可以先去神谕那边换模型 / 中转）`,
        };
    }
    if (s.autoEpic && !epicStarted(epicOf(rootOf(live))) && Math.round(toNumber(rt.epicTries, 0)) < 3 && rounds >= 2) {
        return { key: 'epic-pending', text: '正在定篇章（定篇章完成或失败 3 次之后就会开第一章）' };
    }
    if (!s.autoChapter) return { key: 'chapter-off', text: '「自动换章」是关着的 —— 打开它，或点下面的「设计下一章」' };
    if (rounds < 3) {
        return {
            key: 'too-few-rounds',
            text: `这个聊天从插件接管算起才 ${rounds} 轮 AI 回复，聊满 3 轮才会自动开第一章（在此之前不会调模型花钱）`,
        };
    }
    const opened = Math.round(toNumber(rt.chapterOpenedAt, 0));
    if (opened && count - opened < 3) return { key: 'epic-gap', text: `再聊 ${3 - (count - opened)} 轮就会开第一章` };
    if (blockedByCooldown(s, count, rt)) return { key: 'cooldown', text: '生成冷却中：再等一两轮就会自己开第一章' };
    return { key: 'none', text: '一切就绪，下一次心跳就会开第一章（也可以点下面的「设计下一章」马上开）' };
}

let lastBlock = { key: 'none', text: '', at: 0 };
function noteBlock(reason) {
    lastBlock = { key: reason.key, text: reason.text, at: aiMessageCount() };
}
/** 原因变化时才值得打一行日志（否则每轮刷屏）。 */
function alsoShowWhy(key) {
    if (key === 'none') return false;
    if (lastBlockLogged === key) return false;
    lastBlockLogged = key;
    return true;
}
let lastBlockLogged = '';

let lastAttempt = { key: 'none', text: '', at: 0 };
function noteAttempt(ok, error) {
    // 用户主动中断的那一次不算「开章失败」（否则「当前」页会留一条误导的记录）。
    if (!ok && justAborted()) return;
    lastAttempt = { key: ok ? 'ok' : 'fail', text: ok ? '上一次开章成功' : `上一次开章失败：${String(error || '').slice(0, 80)}`, at: aiMessageCount() };
}

/**
 * ★ 0.51.0：把「这一拍落地 → 推进到下一拍」抽成一处 —— 普通换拍与「细分演完」共用。
 *
 * 抽出来的理由：细分走完最后一段必须和普通落拍**一模一样**（时钟、focusBeat、清提醒、
 * 写盘、提示、重渲染）。复写一遍早晚会漏一处，而漏哪一处都会变成「拍号不动 / 提醒不消」。
 */
async function landMainBeat({ live = null, count = 0, total = 0, beat = 1 } = {}) {
    const rt = settings().run;
    const focus = Math.max(1, Math.round(toNumber(rt.focusBeat, 0)) || beat);
    const next = Math.min(total + 1, Math.max(beat, focus + 1));
    rt.focusBeat = next;
    markBeatTurn(rt, count);
    rt.focusBeatSince = count;          // 换拍了：同一拍的「连着演了几轮」重新计时
    rt.focusStale = '';
    rt.landedHold = '';                 // 换拍了 → 上一条「已落等换拍」的回执作废
    rt.outlineReceipt = null;
    rt.outlineHold = '';
    rt.setupNote = '';                  // 这一拍落了 → 之前按着它的铺垫要求完成使命
    rt.beatNote = '';
    save();
    // ★ 0.57.0：**不再删掉这一拍的细分**。
    //   它挂的是刚演完的这一拍 —— 但用户常常要「重生成正文 / 删掉最后一楼重来」，
    //   那时拍号会退回这一拍；细分若已经删了，就再也回不到刚才那几段里，只能从头再生成一次。
    //   留着它没有副作用：subdivActive 只认「当前拍」，进了下一拍它就是死的；退回这一拍才复活。
    //   （真正的清理只在「换章 / 改拍表 / 换篇章」时整表作废，以及面板上手动「丢弃」。）
    //   ⚠ 顺手把老的单项 `细分`（0.51 存档）并进表里再清掉 —— 否则落一次拍它就没了。
    await patchMain({
        [KEY_BEAT]: next,
        [KEY_BEAT_DONE]: false,
        [SUBDIV]: null,
        [SUBDIV_TABLE]: subdivTableRaw(subdivTable(mainState())),
    }, { live });
    toast(next > total
        ? `第 ${Math.min(focus, total)} 拍已落地，本章拍已演完。`
        : `第 ${Math.min(focus, next - 1)} 拍已落地，进入第 ${next} 拍。`, 'success');
    syncMainInjection();
    if (!panel?.hidden) render();
    return next;
}

/**
 * 导演心跳：每次「MVU 处理完这一楼」以及每条新回复之后跑一次。
 *
 * 决策顺序（全部满足才动手，宁可少动不要乱动）：
 *   0. 面板开关 / 有 MVU / 有命名空间；
 *   1. 合理性审查（正文模型驳回当前拍）→ 重新设计当前章；
 *   2. 自动换拍：当前拍已经落了 → 拍号 +1（插件自己写 MVU，不等模型）；
 *   3. 自动换章：整章走完（拍演完 + 章目标达成 + 场景收尾）→ 请神谕开新章；
 *   4. 自动续支线 / 插曲：按回复数节奏补充（有并发上限）。
 */
async function evaluateDirector({ live = null, reply } = {}) {
    if (reply && !isCurrentDirectorReply(reply)) return;
    if (settings().onlyCoop) { syncMainInjection(); return; }
    if (coop?.occupies()) { syncMainInjection(); return; }
    if (evaluating) return;
    evaluating = true;
    try {
        const s = settings();
        if (!s.enabled || s.run.replyClockVersion === 0) return;
        if (!mvu()) return;
        // 变量树在不在（剧情状态本身住在插件里，见 ensureNamespace 上方那段说明）
        if (!isPlainObject((live && live.stat_data) || mvuData()?.stat_data)) return;

        const key = chatKey();
        if (s.run.chatId !== key) {
            if (s.globalStory) {
                const countNow = aiMessageCount();
                s.chapters = reconcileChapterHistory(s.story, s.chapters);
                rebaseStoryForCurrentChat(s.story, countNow);
                const rootNow = { [NS]: isPlainObject(s.story) ? s.story : {} };
                rebaseRunForCurrentChat(s.run, {
                    key,
                    count: countNow,
                    main: mainOf(rootNow),
                    interlude: interludeChapterOf(rootNow),
                });
                if (isPlainObject(s.chats)) s.chats[GLOBAL_SLICE_KEY] = { run: s.run, chapters: s.chapters, story: s.story };
            } else {
                s.run = JSON.parse(JSON.stringify(DEFAULT.run));
                s.run.chatId = key;
                // ★ 顺手把引用接回去：`applySliceToSettings` 是**同一个对象**（不是克隆），
                //   上面这行克隆会把切片与前台的联系打断 —— 不接回去，本次会话推进的游标
                //   （beatAt / threadAt / armedAt …）就只活在前台，一刷新被旧切片盖掉。
                //   ⚠ `story` 也要带上（0.38.3 补）：切片键是 `CHAT_SLICE_KEYS` 那三个，
                //     这里少写一个就等于**把这一局的剧情状态从切片里抹掉** —— 下次切回这个聊天，
                //     `applySliceToSettings` 会拿默认空 story 盖上去（计划整个丢）。
                if (isPlainObject(s.chats)) s.chats[key] = { run: s.run, chapters: s.chapters, story: s.story };
            }
            save();
        }

        // ★ 就位基准（见 run.armedAt）：老存档 / 老版本留下的切片还没播过，就**现在**播 ——
        //   等于「从这一刻起开始数轮数」，所以升级后不会因为历史几百楼而立刻开篇。
        //   ⚠ 只在**没播过**时播：每轮都重播的话，`count - armedAt` 永远是 0，插件就再也不动手了。
        if (needsArming(s.run)) { armNow(s.run); save(); }

        // ★ 回退聊天（重新生成 / 删楼 / 换 swipe）会让回复数变少，把「按回复数记账」的游标修回来。
        //   必须放在**任何冷却判断之前** —— 否则冷却会因为差值为负而永久卡死。
        if (repairRunCursors(s.run, aiMessageCount())) save();
        // ★ 0.27.9：废弃篇章的记录只留几轮就清掉（归档的不动）。放在这里 = 每轮顺手过一遍，很便宜。
        if (pruneDiscardedEpics()) save();
        // ★ 回退一层（删楼）时，把这一拍的进度也退回去 —— 见 syncBeatBackOnRollback。
        if (syncBeatBackOnRollback(aiMessageCount())) save();

        if (await handleBeatReview({ live })) return;

        // 支线收尾扫描：落的标完成、超期没动的标「已收尾」（放在前面，这样任何分支都不会漏掉它）
        await sweepThreads({ live });
        if (key !== chatKey() || (reply && !isCurrentDirectorReply(reply))) return;

        // 幕的开关：模型只能在「间章」时段里写 间章.* 的变量
        syncInterludeWrites();

        const main = mainState(live);
        const beats = beatsOf(main);
        const count = aiMessageCount();
        const rt = s.run;
        const minReplies = Math.max(0, Math.round(toNumber(s.minReplies, 1)));
        const threadWarmup = Math.max(0, Math.round(toNumber(s.threadWarmup, 3)));
        const opened = Math.round(toNumber(rt.chapterOpenedAt, 0));

        // ═══ 间章幕：与主线互斥。只推进日常的拍，并把「随时可以收」这件事照顾好 ═══
        if (currentMode(live) === 'interlude') {
            const chapter = interludeChapterOf(rootOf(live));
            const ilBeats = interludeBeatsOf(chapter);
            const ilBeat = interludeBeat(chapter);

            // ★ **篇章检查**（0.27.0，用户提的）：旧章刚演完、新章还不该立刻衔接 —— 正好趁间章这几轮，
            //   静默做一次「往后还没写的那几章，在已经发生的这些事之后还成立吗」。
            //   结果只有两种：照旧（不动）或只改没写的章；下一章回到主线时就已经用上新章表了。
            if (s.autoDirector && s.autoEpic && s.auditEpic && !epicFinished(epicOf(rootOf(live)))
                && epicChapter(epicOf(rootOf(live))) > 0
                && rt.closedChapter && rt.auditedFor !== rt.closedChapter
                && !isPending(`epic:${chatKey()}`) && !blockedByCooldown(s, count, rt)
                && typeof oracleApi()?.run === 'function') {
                rt.auditedFor = rt.closedChapter;
                markPending(`epic:${chatKey()}`);
                markGenerated(rt, count);
                save();
                console.info('[故事导演] 趁间章做一次篇章检查（只判断，默认不改）。');
                void generateEpic({
                    quiet: true, force: true, mode: 'audit', entry: null,
                    diverged: '这一部已经演完的章见上；请判断**往后还没写的那几章**在现在这个局面下还成不成立。'
                        + '注意：他「还没做」的事**不等于不成立**（那只是还没演）—— 不要据此提前作废后面的章；'
                        + '也不要给他正奔向的方向塞一个突发变故（解围的巧合、天降灾变、第三方插手）把它掀掉。',
                });
                return;
            }

            // ★ 0.38.3：换拍的依据从「变量里那个 true」改成「**这一轮回复里模型自己写的**那条命令」。
            //   三态：true 落了 / false 这一楼没报 / null 判定不了（宿主把变量块摘掉了 → 退回旧行为）。
            const ilReport = landingReportedByReply('interlude', reply, count);
            const interludeLanded = ilReport === null ? truthy(chapter[IL.beatDone]) : ilReport;

            // ★ 0.38.2：**插件不认的 `本拍已落` 一律收回来**（与主线 0.38.0 那条同一纪律）。
            //   间章这一支原来没有这一格：画面号涨过最后一个素材之后（`ilBeat > ilBeats.length`），
            //   下面那道闸门再也接不住模型写的 true，可它一直挂着 —— 每轮注入都照着它说
            //   「第 N 个画面真的演到了」，额外模型接着再写一次（自我强化）。
            //   顺手把**老存档里越界太远**的画面号夹回「素材数 + 1」：那是旧版没有天花板时涨出去的
            //   （现场涨到了 5），留着只会让面板显示一个不存在的画面号。静默做 —— 例行自愈，不刷控制台。
            //   ★ 0.38.3：`ilReport === false`（这一楼没写落拍）也算「插件不认的 true」，一起收。
            if ((ilBeats.length === 0 || ilBeat > ilBeats.length || ilReport === false) && truthy(chapter[IL.beatDone])) {
                const fields = { [IL.beatDone]: false };
                if (ilBeat > ilBeats.length) fields[IL.beat] = Math.min(ilBeat, ilBeats.length + 1);
                await patchInterlude(fields, { live });
                save();
                syncMainInjection();
            }

            // 间章里的换拍：与主线同款算法（focusInterlude 是基准，模型可能自己把拍号写成 N+1）
            // ★ 0.38.2：**补上主线早有的那两道限幅**（`beat <= total` 与 `min(total + 1, …)`）。
            //   为什么非补不可（用户报的「才过了一条回复，篇章直接给我过完了？而且明明第二条还没演呢」）：
            //   这里原来只看「本拍已落 = true」，指针**没有天花板** —— 模型每轮写一次 true 它就每轮 +1，
            //   一路涨到 4、5、6…（真实现场的变量快照：2 个素材的前提下 当前拍 3 → 4 → …）。
            //   而面板的 ✔ 判据是 `index + 1 < 当前拍`：指针一越界，剩下的画面全变 ✔、一个 ▶ 都不剩
            //   （看着就是「这段日常已经演完了」），`allPlayed` 又会顺手把间章收掉 —— 没演的素材就此跳过。
            if (s.autoBeat && ilBeat <= ilBeats.length && interludeLanded) {
                const at = Math.round(toNumber(rt.beatAt, 0));
                if (!at || count - at >= minReplies) {
                    const focus = Math.max(1, Math.round(toNumber(rt.focusInterlude, 0)) || ilBeat);
                    const next = Math.min(ilBeats.length + 1, Math.max(ilBeat, focus + 1));
                    rt.focusInterlude = next;
                    markBeatTurn(rt, count);
                    save();
                    await patchInterlude({ [IL.beat]: next, [IL.beatDone]: false }, { live });
                    toast(next > ilBeats.length
                        ? `间章第 ${Math.min(focus, ilBeats.length)} 个日常画面已演过，素材演完了。`
                        : `间章第 ${Math.min(focus, next - 1)} 个日常画面已演过，接着第 ${next} 个。`, 'success');
                    syncMainInjection();
                    if (!panel?.hidden) render();
                }
                return;
            }

            // 收间章：**不要求跑完拍** —— 模型说够了就收，或者素材全演完了也收。
            const allPlayed = ilBeats.length > 0 && ilBeat > ilBeats.length;
            const wantsBack = truthy(chapter[IL.ready]) || allPlayed;
            const ilKey = `间章:${String(unwrap(chapter[IL.title]) ?? '').trim()}`;
            if (wantsBack && rt.closedChapter !== ilKey) {
                if (typeof oracleApi()?.run !== 'function' || !s.autoDirector) return;
                if (blockedByCooldown(s, count, rt)) return;
                rt.aftermathAt = count;
                markBeatTurn(rt, count);
                markGenerated(rt, count);
                save();
                await rememberInterlude(chapter, { live });
                await switchMode('main', { live, quiet: true });
                toast('间章演够了，正在请故事神谕接着开主线的新一章…', 'success');
                // 与章收尾同款：**生成成功才把钉子钉死**，失败就放开让下一轮重试
                if (s.autoChapter) {
                    if (await ensureClosingChapter({ interlude: false })) {
                        rt.closedChapter = ilKey;
                    } else {
                        rt.lastGenerateAt = 0;
                        console.info('[故事导演] 间章之后没能开出新章（生成失败），已放开钉子，下一轮会重试。');
                    }
                    save();
                } else {
                    rt.closedChapter = ilKey;
                    save();
                }
                return;
            }
            return;
        }

        // ═══ 主线幕 ═══
        // ⓪ 不变量：**不是主线就是间章**。既没有拍在演、又不在间章 = 未开篇，这是个**非法状态**，
        //   不应该靠「等条件满足」坐着不动 —— 这里就地把它推回正轨。
        if (!beats.length && !interludeActive(rootOf(live)) && s.autoDirector) {
            const mainNow = mainState(live);
            // ⚠ 关键：如果模型已经报过「本章收尾」，那这一刻本来该由收尾流程接管（间距 / 生成 / 开下一幕）。
            //   只要把新一幕真的做出来，`已收尾` 就是真话；把它清掉，后面整条换章流程就正常了。
            //   这个自愈治的是「收尾那一次失败之后卡在 未开篇」以及「插件是聊到一半才装上的」。
            if (truthy(mainNow[MAIN_CLOSED])) {
                console.info('[故事导演] 发现非法状态：主线已收尾但既没有拍在演、也不在间章 —— 自动放开「已收尾」，交给收尾流程重来一次。');
                await patchMain({ [MAIN_CLOSED]: false }, { live });
                if (!Math.round(toNumber(rt.aftermathAt, 0))) {
                    // 余波基准没记过，就先当它从此刻开始，让间距判断有个正当起点
                    rt.aftermathAt = count;
                }
                rt.closedChapter = '';
                rt.lastGenerateAt = 0;
                save();
            }
        }

        // ⓪′ 史诗（篇章）闸门：定篇章 / 按「他实际做了什么」校准。**在开新章之前**跑 ——
        //   第一章之前先有篇章，之后每开一章之前先按最近对话重新校准（他随时可能偏出剧本）。
        //
        //   ⚠ 三道保险，确保它**永远不会把「开章」卡死**：
        //     ① 定篇章/校准各自一个 pending 标记（异步生成期间不再重复排队）；
        //     ② 冷却基准由生成成功后写（失败不消耗名额）；
        //     ③ **失败次数超限就放行** —— 定篇章只是「让剧情不平淡」的手段，
        //        它自己失败了不该让整个插件停摆（以前正是这样卡在「未开篇」）。
        const EPIC_GIVE_UP = 3;
        if (s.autoDirector && s.autoEpic && typeof oracleApi()?.run === 'function') {
            const epic = epicOf(rootOf(live));
            const pendingEpic = isPending(`epic:${chatKey()}`);
            const tries = Math.round(toNumber(rt.epicTries, 0));
            const canTryEpic = !pendingEpic && tries < EPIC_GIVE_UP;

            // ① **这一册写完了**（章表里的章都写过了）→ 换一部新的篇章。
            //    ⚠ 这是新模型的关键一环：篇章是**有始有终**的一册，不是无限延长的一条线。
            //
            //    ★ 0.27.8 修了用户报的「一部演完之后一直不生成下一部」：
            //     这里原来还要求 `beats.length === 0`（「场子空着」）—— 但那个条件**永远不成立**：
            //     章收尾并不会清掉主线那一栏的拍（`applyChapter` 总是覆盖成「当前这一章」），
            //     所以第一部演完之后，这个闸门**一次都没开过**。
            //     真正该看的只有一件事：**上一章已经收尾**（rt.closedChapter 记着）且章表写满了。
            if (epicFinished(epic) && rt.closedChapter) {
                archiveFinishedEpic(live);          // 先归档（失败也不影响下一轮）
                if (canTryEpic) {
                    rt.epicTries = tries + 1;
                    markPending(`epic:${chatKey()}`);
                    save();
                    toast(`《${String(unwrap(epic[EP.title]) ?? '这一部')}》这一部已经写完 ${epicChapter(epic)} 章 —— 正在请故事神谕定下一部篇章。`, 'info');
                    // 换新的一部：进度归零（entry 由 generateEpic 按 establish 处理）
                    void generateEpic({ quiet: true, force: true, mode: 'establish', entry: 0 });
                    return;
                }
            }
            // ② **这里原来还有一条「每开新章前自动校准篇章」** —— 删了（0.25.0）。
            //   它的条件是 `!epicFinished && !章内容[更新到第几章]`，而 `epicFinished` 就是
            //   `更新到第几章 >= 章表长度` —— 两个条件**自相矛盾，从来没生效过**。
            //   更要紧的是：按字面修好它就等于「每换一章改一次大纲」，正是用户报的
            //   「推了一下剧情篇章大纲就自己变了」。篇章现在只由两件事动：
            //   审查三连击（见 handleBeatReview）与本人在「篇章」页手动点。
            // ③ 还没定篇章：这是万事的前提，**不该被生成冷却卡住**（卡住就等于整个插件不动）
            //   ⚠ 「聊满 2 轮」算的是 `count - armedAt`（就位基准），不是整个聊天的历史条数 ——
            //     否则切进一个几百楼的老聊天时它立刻成立，一进去就烧一次神谕（用户报的就是这个）。
            if (!epicStarted(epic) && canTryEpic && roundsSinceArmed(rt) >= 2) {
                rt.epicTries = tries + 1;
                markPending(`epic:${chatKey()}`);
                save();
                void generateEpic({ quiet: true, force: true, mode: 'establish', entry: 0 });
                return;
            }
        }

        // 还没有开篇：聊过几轮之后再自动开第一章。
        // ⚠ 不要用 `truthy(main[KEY_READY]) || count >= 3`：模型在「本拍已落」之外往往还会把
        // `可进下一章` 写成 true，那样会在正文已经演到第 3 拍时重新开一章，把刚演的内容整章覆盖掉。
        if (!beats.length) {
            // 把「为什么还没开篇」记下来给面板用（这样用户不必猜）
            const why = firstChapterBlocker({ live });
            noteBlock(why);
            if (alsoShowWhy(why.key)) {
                console.info(`[故事导演] 还没开篇：${why.text}`);
            }
            if (why.key !== 'none') {
                if (!panel?.hidden) renderNowTab();
                return;
            }
            rt.chapterOpenedAt = count;
            markGenerated(rt, count);
            save();
            void generateChapter({ quiet: true, force: true, restart: true }).then((ok) => noteAttempt(ok));
            return;
        }
        noteBlock({ key: 'none', text: '' });

        const beat = currentBeat(main);
        const total = beats.length;
        // ★ 0.51.0：细分生效时，「这一拍」在注入里其实指的是**这一格** ——
        //   卡住提醒与「已落等换拍」的措辞都要跟着说格，否则模型对不上号。
        const subdivHere = subdivActive(main);
        const unitLabel = subdivHere
            ? `第 ${beat} 拍第 ${Math.min(subdivHere.current, subdivHere.items.length)} 段`
            : `第 ${beat} 拍`;

        // ★ 同一拍已经连着注入好几轮了吗？（正文模型没回报「本拍已落」时，注入块会和上一轮几乎一模一样 ——
        //   提示词如此相似，模型写出高度相似甚至复读的话是**可预期的**。见 buildInjection 里那段叮嘱。）
        //   「几轮」按回复数算，和别的节奏同源。
        //
        //   ⚠ 0.27.12：**已经落了的那一拍不算「卡住」**。以前这里不看 `本拍已落`，
        //   于是「拍演完了、只是被刹车压着等」的那几轮会挂上一句
        //   「第 N 拍已经连着演了 3 轮**还没落地** —— 说明你还没回报落地」——
        //   那是**假话**（它报了），模型只会去重演或自我矛盾。用户报的「硬等三回合还很诡异」就是它。
        {
            const since = Math.round(toNumber(rt.focusBeatSince, 0));
            const landed = truthy(main[KEY_BEAT_DONE]);
            if (!since || Math.round(toNumber(rt.focusBeat, 0)) !== beat) {
                rt.focusBeatSince = count;              // 换拍（或首次）→ 重新开始计时
                save();
            } else if (!landed && count - since >= FOCUS_STALE_REPLIES) {
                const want = `${unitLabel}已经连着演了 ${count - since} 轮还没落地`;
                if (rt.focusStale !== want) {
                    rt.focusStale = want;
                    if (count - since === FOCUS_STALE_REPLIES) {
                        console.info(`[故事导演] ${want} —— 已在注入里叮嘱不要重复同一场景 / 同一句台词；`
                            + '若正文模型一直没写 `本拍已落`，可以用面板的「手动推进一拍」纠偏。');
                    }
                    save();
                    // ★ 0.27.12：**必须同步一次** —— 不然这句话只写到设置里，注入还是上一轮那份，
                    //   模型永远看不到（原文就是漏了这一句：设了 focusStale 却没 syncMainInjection）。
                    syncMainInjection();
                }
            }
        }

        // ★ 0.38.3：主线的换拍依据也改成「**这一轮回复里模型自己写的**那条命令」——
        //   与间章同一套（见 landingReportedByReply 的长注释：常驻变量分不清「旧值」与「新回报」，
        //   用户报的「新章刚开、第 1 拍自己就落地了」就是旧值被当新回报吃了）。
        const mainReport = landingReportedByReply('main', reply, count);
        let mainLanded = mainReport === null ? truthy(main[KEY_BEAT_DONE]) : mainReport;

        // 大纲遵循强化只负责“写前合理性检查”（handleBeatReview）与当前锚点引导。
        // 正文完成后的落拍事实仍由原有世界状态回报决定；不能让写前自检反过来否决已经发生的正文。
        // 关闭强化时这里没有任何额外分支，因此普通模式的落拍路径保持原样。
        if (s.strengthenOutline === true && rt.outlineHold) {
            rt.outlineHold = '';
            save();
        }

        // ② 自动换拍（手动模式下也照做：写盘不需要调模型）
        if (s.autoBeat && beat <= total && mainLanded) {
            const at = Math.round(toNumber(rt.beatAt, 0));
            if (!at || count - at >= minReplies) {
                // ★ 0.51.0：这一拍正在细分 → 「本拍已落」先记在**格子**上；
                //   最后一格落了才把这一拍算落地（这就是「细分走完还能接上原本的节拍」）。
                const subdiv = subdivActive(main);
                if (subdiv) {
                    const nextSub = subdivAdvance(subdiv);
                    if (nextSub && !nextSub.finished) {
                        markBeatTurn(rt, count);
                        rt.focusBeatSince = count;
                        rt.focusStale = '';
                        rt.landedHold = '';
                        rt.outlineReceipt = null;
                        rt.outlineHold = '';
                        save();
                        await writeSubdivEntry(beat, {
                            title: nextSub.title,
                            items: nextSub.items,
                            current: nextSub.current,
                        });
                        toast(`第 ${beat} 拍：第 ${nextSub.current - 1}/${nextSub.items.length} 段已落 → 第 ${nextSub.current} 段。`, 'success');
                        syncMainInjection();
                        if (!panel?.hidden) render();
                        return;
                    }
                    // 最后一格也落了 → 这一拍照常算落地，细分摘掉（下面 landMainBeat 会一起清）
                    toast(`第 ${beat} 拍展开的 ${subdiv.items.length} 段已演完，回到本章的下一拍。`, 'success');
                }
                await landMainBeat({ live, count, total, beat });
            } else {
                // ★ 0.27.12：这一拍**已经落了**，只是按刹车（minReplies > 1）还在等。
                //   注入必须**说清这件事**：本轮写余波，不要重演；并把那句假的「还没落地」摘掉。
                rt.focusStale = '';
                rt.landedHold = unitLabel;
                save();
                syncMainInjection();
            }
            return;
        }

        // ★ 0.38.0：**插件不认的 `本拍已落` 一律收回来**（用户报的「回复一次之后一直会本拍已落」）。
        //
        //   真事故的现场（方舟那个聊天）：插件还没排拍，模型却写了一次 `本拍已落 = true`；
        //   而这一格**没有任何东西会消费它**（上面那道闸门是 `beat <= total`，total=0 时永不成立），
        //   于是它一直挂着 true —— 每一轮的变量快照都说「本拍已落: true」，
        //   额外模型看到这句又接着写 true（自我强化），用户看到的就是「永远已落」。
        //   纪律：**插件是这些 token 的主人**，收不下来的（没有拍可落 / 本章的拍已演完）就复位。
        //   ⚠ 只在「确实没有下一拍可推」时复位 —— 因为被刹车压着等的那几轮（beat<=total）它还该留着。
        //   ★ 0.38.1：**静默做，不写日志** —— 这是例行自愈、每轮都可能发生；
        //     控制台只留给「需要用户知道 / 需要排查」的事（纪律见文件开头那几条）。
        //   ★ 0.38.3：再加一条 —— **这一轮回复里没写落拍**（`mainReport === false`）时，
        //     变量里那个 true 就不可能是这一轮的回报（是旧值被宿主按基准盖回来的，
        //     用户报的「新章刚开、第 1 拍自己就落地了」就是它被当成了新回报）→ 一样收回来。
        if (truthy(main[KEY_BEAT_DONE]) && (total === 0 || beat > total || mainReport === false)) {
            await patchMain({ [KEY_BEAT_DONE]: false }, { live });
            save();
            // 静默复位：这是例行自愈，每轮都可能发生 —— 别往控制台刷（0.38.1，用户提的）。
            syncMainInjection();
        }

        if (!s.autoDirector) return;
        const chapterGap = Math.max(0, Math.round(toNumber(s.chapterGap, 4)));

        // ③ 主线收尾 → 记账 → **交给间章**（而不是立刻开下一章：间隙由间章填上，主线不会一时半会没内容）
        const allBeatsPlayed = beat > total;
        const chapterDone = allBeatsPlayed && truthy(main[KEY_CHAPTER_DONE]);
        const mainKey = `主线:${String(unwrap(main[MAIN_TITLE]) ?? '').trim()}`;
        if (s.autoChapter && chapterDone && rt.closedChapter !== mainKey) {
            if (!truthy(main[KEY_READY])) return;              // 等正文模型确认场景收尾
            // 余波从「上一幕收尾」那一刻算起（不是本章开始那一刻 —— 那是另一个时钟）
            const after = Math.round(toNumber(rt.aftermathAt, 0));
            const span = after ? count - after : Number.POSITIVE_INFINITY;
            if (span < chapterGap) return;                     // 先留出「余波」
            // ⚠ 这里**不再看 autoCooldown**：收尾是剧情已经发生的事实，不该被「刚生成过支线 / 插曲」
            //   这种无关的节流推迟（以前正是它让「拍演完却不换章」）。冷却要在收尾之后才生效。
            if (typeof oracleApi()?.run !== 'function') return;
            rt.aftermathAt = count;
            markBeatTurn(rt, count);
            markGenerated(rt, count);
            save();
            await rememberChapter(main, { live });
            // ★ 0.27.8：**就在这一刻**判断这一部是不是演完了 —— 演完了就立刻归档。
            //   不等「新篇章生成成功」再归档：生成可能失败，失败时它就会一直赖在注入里
            //   （用户报的「一部演完之后一直不生成下一部」里，有一半是这个原因）。
            if (archiveFinishedEpic(live)) {
                toast(`《${String(unwrap(epicOf(rootOf(live))[EP.title]) ?? '这一部')}》这一部已经演义完了，已归档。`, 'success');
            }
            syncInterludeWrites();
            const useInterlude = s.autoInterludeChapter;
            // ★ 不走间章时（`autoInterludeChapter` 关着）：**开下一章之前**先把篇章检查做掉 ——
            //   否则新章已经按旧计划开出来了，检查就白做了。（走间章时在间章那几轮里静默做，见上面。）
            if (!useInterlude && s.autoEpic && s.auditEpic && epicChapter(epicOf(rootOf(live))) > 0
                && !epicFinished(epicOf(rootOf(live))) && rt.auditedFor !== mainKey) {
                rt.auditedFor = mainKey;
                save();
                console.info('[故事导演] 本章收尾：开下一章之前先做一次篇章检查（只判断，默认不改）。');
                await generateEpic({
                    quiet: true, force: true, mode: 'audit', entry: null,
                    diverged: '这一部已经演完的章见上；请判断**往后还没写的那几章**在现在这个局面下还成不成立。'
                        + '注意：他「还没做」的事**不等于不成立**（那只是还没演）—— 不要据此提前作废后面的章。',
                });
            }
            toast(useInterlude
                ? '本章收尾，间隙交给间章 —— 正在请故事神谕设计一段日常…'
                : '本章目标达成，正在请故事神谕开下一章…', 'success');
            // ⚠ 关键：**先看生成是否真的成功，再决定要不要把「已收尾」钉死**。
            //   以前一进门就写 closedChapter，一旦这一次生成失败（网络 / 解析不出来），
            //   这个钉子就永远摘不掉 —— 表现就是「拍演完了，永远不换章」。
            if (await ensureClosingChapter({ interlude: useInterlude })) {
                rt.closedChapter = mainKey;
            } else {
                rt.closedChapter = '';
                // 失败时把冷却基准回退，让下一次心跳立刻能重试（不要白等 autoCooldown 轮）
                rt.lastGenerateAt = 0;
                console.info('[故事导演] 这一章没能交给神谕（生成失败），已放开「已收尾」钉子，下一轮会重试。');
            }
            save();
            return;
        }

        // ④ 自动续支线与插曲。
        // 三道闸门，缺一不可：
        //   a. 本章至少演够 threadWarmup 轮（刚换章时先把主线立住，别一开章就插支线）；
        //   b. 各自的节奏间隔（threadEvery / interludeEvery）；
        //   c. **跨线冷却 autoCooldown**：任意两次自动生成之间都要隔够几轮 —— 没有它，支线与插曲
        //      会在同一个心跳里各发一次，一轮多烧两次调用，页面上还同时冒出两条新线。
        // 另外支线与插曲在一轮里**最多补一条**（用 generated 互斥），绝不并发。
        if (typeof oracleApi()?.run !== 'function') return;
        const warmFrom = Math.round(toNumber(rt.aftermathAt, 0)) || opened;
        if (warmFrom && count - warmFrom < threadWarmup) return;
        let generated = false;
        if (s.autoThread) {
            const every = Math.max(1, Math.round(toNumber(s.threadEvery, 10)));
            const liveCount = liveThreads(live).length;
            const cap = Math.max(0, Math.round(toNumber(s.maxThreads, 2)));
            if (liveCount < cap && spaced(rt.threadAt, count, every) && !blockedByCooldown(s, count, rt)) {
                markGenerated(rt, count);
                rt.threadAt = count;
                save();
                void generateThread({ quiet: true });
                generated = true;
            }
        }
        if (!generated && s.autoInterlude) {
            const every = Math.max(1, Math.round(toNumber(s.interludeEvery, 10)));
            const pending = interludesState(live).filter(interludePending).length;
            const cap = Math.max(0, Math.round(toNumber(s.maxInterludes, 1)));
            if (pending < cap && spaced(rt.interludeAt, count, every) && !blockedByCooldown(s, count, rt)) {
                markGenerated(rt, count);
                rt.interludeAt = count;
                save();
                void generateInterlude({ quiet: true });
            }
        }
    } finally {
        evaluating = false;
    }
}

/**
 * 把我们注册的模式按钮钉在故事神谕图标栏的**最左**。
 *
 * 为什么不改神谕：那是别人的文件，改了会被它的扩展更新覆盖，也不该让我们的安装去动别人。
 * 为什么需要：神谕自己的按钮里 `#so-*` 的 id 会变（它自己也一直在加模式），依赖某个 id 的定位不稳；
 * 而已有的 `before:advisor` 这类锚点，多个插件一起用时，顺序取决于谁先注册 ——
 * 同一版本在不同机器上按钮顺序会不一样。这里改成「插进第一个子节点之前」，位置确定且不看 id。
 */
function pinModeButtonFirst() {
    try {
        const hdr = document.querySelector('#so-header-btns');
        const btn = document.getElementById(`so-${ORACLE_MODE_ID}-btn`);
        if (!hdr || !btn || !btn.parentNode) return false;
        if (settings().onlyCoop && btn.classList.contains(`so-${ORACLE_MODE_ID}-active`)) btn.click();
        btn.hidden = !!settings().onlyCoop;
        if (hdr.firstChild === btn) return true;          // 已经是最左
        hdr.insertBefore(btn, hdr.firstChild);
        return true;
    } catch (error) {
        console.debug('[故事导演] 调整模式按钮位置失败', error);
        return false;
    }
}

/**
 * 把「这一幕交出去」跑完并返回是否成功（给章收尾用）。
 * 串行化：同一时间只跑一个；已有在跑就等它（返回它的结果），避免重复生成。
 */
let closingChapterTask = null;
async function ensureClosingChapter({ interlude = true, live = null } = {}) {
    if (closingChapterTask) return closingChapterTask;
    closingChapterTask = (async () => {
        if (interlude) {
            return await generateInterludeChapter({ quiet: true, force: true });
        }
        // ★ 0.27.8：**先判断这一部是不是演完了**。
        //   用户报的「一部演完之后一直不生成下一部」有两条路都会走到这里：
        //     ① 章收尾（不走间章时）；
        //     ② **从间章回主线**（默认走的就是这条：章收尾 → 间章 → 回主线 → 开下一章）。
        //   而这里原来**无脑开下一章** —— 于是在一个已经写满章表的篇章底下又开了一章，
        //   换篇章的闸门（在心跳里、要求 epicFinished）虽然成立，却永远轮不到它先执行。
        //   所以这里必须先换新的一部；新篇章的第一章由下一次心跳按常规开出来。
        const outgoing = epicOf(rootOf(live));
        if (epicFinished(outgoing)) {
            archiveFinishedEpic(live);           // 演完了 → 立刻归档（不再参与注入）
            console.info(`[故事导演] 上一部《${String(unwrap(outgoing[EP.title]) ?? '')}》章表已写满 —— 改为请神谕定下一部篇章。`);
            return await generateEpic({ quiet: true, force: true, mode: 'establish', entry: 0 });
        }
        // ★ 0.27.3：这里开的是**新的一章**（上一章已经记进章节史了）→ 必须整章重来（restart）。
        //   以前不传 keep，于是走「保住已演过的拍」那条默认路径：新章会把上一章演过的拍当成自己的，
        //   拍号从 4 续到 5 —— 用户看到的「只生成了三拍，却说第四拍已落地、进入第五拍」就是这么来的。
        return await generateChapter({ quiet: true, force: true, restart: true });
    })().catch((error) => {
        console.debug('[故事导演] 交出新一幕失败', error);
        return false;
    }).finally(() => { closingChapterTask = null; });
    return closingChapterTask;
}

/** 把一段间章记进章节史（与主线章同一本，但标上类型；回主线后它就不再注入）。 */
async function rememberInterlude(chapter, { live = null } = {}) {
    const title = String(unwrap(chapter?.[IL.title]) ?? '').trim();
    if (!title) return false;
    const s = settings();
    const record = { 类型: '间章', [MAIN_TITLE]: title, [MAIN_ARC]: String(unwrap(chapter?.[IL.scene]) ?? '').trim() };
    const root = rootOf(live);
    const fromMvu = isPlainObject(root?.[NS]?.章节史) ? { ...root[NS].章节史 } : {};
    const fromSettings = isPlainObject(s.chapters) ? s.chapters : {};
    const box = { ...(Object.keys(fromMvu).length ? fromMvu : fromSettings) };
    delete box.$meta;
    for (const key of Object.keys(box)) if (!/^\d+$/.test(key)) delete box[key];
    const duplicate = Object.values(box).some((item) => isPlainObject(item)
        && String(unwrap(item[MAIN_TITLE]) ?? '').trim() === title
        && String(unwrap(item[MAIN_ARC]) ?? '').trim() === record[MAIN_ARC]);
    if (duplicate) return true;
    const next = Math.max(0, ...Object.keys(box).map(Number)) + 1;
    box[String(next)] = record;
    const keys = Object.keys(box).map(Number).filter(Number.isFinite).sort((a, b) => a - b);
    while (keys.length > 8) delete box[String(keys.shift())];
    s.chapters = box;
    save();

    const apply = (target) => {
        if (!isPlainObject(target[NS])) target[NS] = {};
        if (!isPlainObject(target[NS].章节史)) target[NS].章节史 = {};
        const history = target[NS].章节史;
        for (const key of Object.keys(history)) {
            if (!/^\d+$/.test(key) && key !== '$meta') delete history[key];
        }
        history[String(next)] = { ...record };
        const ids = Object.keys(history).map(Number).filter(Number.isFinite).sort((a, b) => a - b);
        while (ids.length > 8) delete history[String(ids.shift())];
    };
    await writeStory(apply);
    return true;
}

/**
 * ★ 回退聊天后的记账修复。
 *
 * 所有节奏都按「AI 回复数」记账（见 blockedByCooldown / spaced），这套算法**默认 count 只增不减**。
 * 但用户可以随时回退：
 *   · 酒馆的「重新生成」/ 换 swipe —— 楼数变少
 *   · 删掉几楼、从前面重新续 —— 楼数变少
 *   · 删掉一条 AI 回复 —— 楼数变少
 * 一旦 count 掉到某个游标之下，`count - 游标` 就是负数：
 *   · blockedByCooldown → 永远 < cooldown，**冷却被永久卡死**（这正是「刚生成完就回退，结果一直不生成」）
 *   · spaced           → 永远不满足，支线 / 插曲再也不补
 *
 * 修法：把游标夹到当前 count，并清掉 lastGenerateAt。
 *   · 夹到 count 而不是清零 —— 收紧档位（只增不减）那一类判断的语义得以保留
 *     （夹完 chapterOpenedAt 仍 ≤ count，不会凭空造出「章开了很久」）
 *   · lastGenerateAt 清 0 而不是夹 —— 回退意味着「那一次生成我不要了（或要重来）」，
 *     此时立刻放行是合理的；仍要夹的话用户还得白等一轮，那正是这次要修的毛病
 *
 * 只动「按回复数记账」的游标；focusBeat / 章史这些**表示剧情进度**的字段一概不碰 ——
 * 回退的是聊天记录，不是已经演过的剧情。
 */
function repairRunCursors(rt, count) {
    if (!Number.isFinite(count)) return false;
    let changed = false;
    for (const field of COUNT_CURSORS) {
        const at = Math.round(toNumber(rt[field], 0));
        if (at > count) { rt[field] = count; changed = true; }
    }
    // 上一次自动生成落在「已经不存在的那几楼」里 → 这次节流不该再算数
    const generated = Math.round(toNumber(rt.lastGenerateAt, 0));
    if (generated > count) { rt.lastGenerateAt = 0; changed = true; }
    return changed;
}

/**
 * 跨线节流：上一次自动生成之后至少隔 autoCooldown 轮。
 * 这是「不要一直生成」的总闸门 —— 支线、插曲、换章都走它。
 */
function blockedByCooldown(s, count, rt) {
    const cooldown = Math.max(0, Math.round(toNumber(s.autoCooldown, 3)));
    if (!cooldown) return false;
    const at = Math.round(toNumber(rt.lastGenerateAt, 0));
    if (!at) return false;
    // 回退后 count 可能小于基准：把差值夹到 0，等效「刚生成完」，绝不让它算成负数而永久卡死。
    // （正常路径下 repairRunCursors 已把这种情形修掉了，这里是第二道保险。）
    const since = Math.max(0, count - at);
    return since < cooldown;
}

/** 换拍或采用新计划时记下本轮，后续心跳不能再把同一楼算作新拍的落拍依据。 */
function markBeatTurn(rt, count = aiMessageCount()) {
    rt.beatAt = count;
    rt.lastLandedTurn = count;
}

/** 记下「刚刚生成过一次」（跨线节流用）。 */
function markGenerated(rt, count) {
    rt.lastGenerateAt = count;
}

/**
 * ★ **回退一层时，把这一拍的进度也退回去**（用户提的）。
 *
 * 「把最新回复删掉、回退一层，那这一拍已经落了的标识能回退吗？重新生成的时候，重新注入这一拍。」
 *  — 标识（`本拍已落` 等）**会自动退**：它们住在每楼的变量快照里，删掉那一楼就没了；
 *    但 `当前拍` 是插件自己的数字（只推不拉），不跟着退 → 「标识说没落、数字说已落」，
 *    重新生成就会去注入**下一拍**。所以这里按快照把它退回来，两者才一致。
 *
 * 触发条件只有「回复数变少」；退回目标由纯函数 `beatRollbackTarget` 判定（见它的注释）。
 */
function syncBeatBackOnRollback(count, snapshot = mvuData()?.stat_data?.[NS], { explicitDelete = false } = {}) {
    const rt = settings().run;
    const currentChat = chatKey();
    if (rt.rebasedForChat && rt.rebasedForChat === currentChat) {
        if (explicitDelete || count > Math.round(toNumber(rt.lastCount, 0))) {
            // 新卡上发生真实删楼或已产生新回复后，解除跨卡落地保护，恢复正常回退检测
            rt.rebasedForChat = '';
        } else if (count < Math.round(toNumber(rt.lastCount, 0))) {
            // 跨卡切换 / 导入后，宿主聊天数组刚落稳（楼层数变小）：只对齐楼层游标，绝不把已带过来的当前拍退回 1
            rt.lastCount = count;
            rt.armedAt = count;
            rt.lastLandedTurn = count;
            rt.focusBeatSince = count;
            rt.chapterOpenedAt = count;
            rt.threadAt = count;
            rt.interludeAt = count;
            rt.epicAt = count;
            rebaseStoryForCurrentChat(storyNs(), count);
            save();
            return false;
        }
    }
    const target = beatRollbackTarget({
        count,
        lastCount: rt.lastCount,
        mine: getPath(storyNs(), `${MAIN_SECTION}.${KEY_BEAT}`),
        snapshot: getPath(snapshot, `${MAIN_SECTION}.${KEY_BEAT}`),
    });
    // 删楼后旧证据到此为止；同一楼号重新生成时按新回复计。
    if (rt.lastLandedTurn > count) { rt.lastLandedTurn = count; save(); }
    rt.lastCount = count;
    if (target === null) return false;
    const story = storyNs();
    story[MAIN_SECTION][KEY_BEAT] = target;
    // 聚焦游标也得跟着退：它比 `当前拍` 大一点就会「跳拍」（next = max(beat, focus+1)）。
    if (Math.round(toNumber(rt.focusBeat, 0)) > target) rt.focusBeat = target;
    rt.beatAt = 0;                       // 回退后允许立刻重新落拍 —— 用户就是要重来这一拍
    rt.focusBeatSince = count;
    rt.focusStale = '';
    rt.outlineReceipt = null;
    rt.outlineHold = '';
    save();
    // 聊天级那一份刚才可能还留着「已落」的进度 —— 对齐一下，否则下一楼从它继承，又跳回去了。
    void syncNsToChat();
    console.info(`[故事导演] 检测到回退：这一拍退回第 ${target} 拍（按 MVU 那一楼快照里的进度），`
        + '重新生成会重新注入它。');
    return true;
}

/**
 * 按节奏间隔判断某个线该不该补。
 * 基准（at）在开章时会被播下（= 开章那一轮的回复数），所以不会出现「0 就永远不补」的死锁；
 * 一进新章就补也不行 —— 那正是「应接不暇」的来源，先让本章演满一个间隔。
 */
function spaced(at, count, every) {
    const last = Math.round(toNumber(at, 0));
    if (!last) return false;                       // 没有基准（还没播过种）：先不补
    // 同上：回退后夹到 0，避免「永远差一个负数」导致这支线 / 插曲再也不补
    return Math.max(0, count - last) >= every;
}

/** 支线收尾扫描：落的标完成，长期没动又没落的标「已收尾」。 */
async function sweepThreads({ live = null } = {}) {
    const list = threadsState(live);
    if (!list.length) return;
    // 用 AI 回复数记账（与 threadAt 同源），不要拿墙钟分钟数当「轮」——挂机回来会误伤。
    const count = aiMessageCount();
    const every = Math.max(1, Math.round(toNumber(settings().threadEvery, 8)));
    const budget = every * 3;
    for (const thread of list) {
        const status = String(display(thread[THREAD_FIELDS.status] ?? '')).trim();
        if (status === STATUS_DONE || status === STATUS_STALLED || status === STATUS_SKIPPED) continue;
        if (threadLanded(thread)) {
            await patchEntry('支线', thread.id, { [THREAD_FIELDS.status]: STATUS_DONE, [THREAD_FIELDS.ended]: new Date().toISOString() }, { live });
            continue;
        }
        // 首次看到它时把当前回复数记进「开始」字段（正常是 ISO 时间，认不出数字就是第一次）
        const seen = Number(String(unwrap(thread[THREAD_FIELDS.started]) ?? '').trim());
        if (!Number.isFinite(seen)) {
            await patchEntry('支线', thread.id, { [THREAD_FIELDS.started]: String(count) }, { live });
            continue;
        }
        // 超过 3 个节奏周期还没有进展：让它自然收尾，别永远挂在注入里
        if (count - seen >= budget) {
            await patchEntry('支线', thread.id, {
                [THREAD_FIELDS.status]: STATUS_STALLED,
                [THREAD_FIELDS.note]: `超过 ${budget} 轮没有进展，自动收尾`,
            }, { live });
            console.info(`[故事导演] 支线 ${thread.id} ${budget} 轮没动，已自动收尾`);
        }
    }
}

function scheduleEvaluate(delay, reply) {
    window.clearTimeout(evaluateTimer);
    evaluateTimer = window.setTimeout(() => { void evaluateDirector({ reply }); }, delay);
}

// 阶段十一：事件绑定 / 神谕接口

let modeRegistered = false;
let actionRegistered = false;
let oracleListenerBound = false;

function registerOracleAction(api) {
    if (actionRegistered || typeof api?.addMessageAction !== 'function') return;
    const ok = api.addMessageAction({
        id: ORACLE_ACTION_ID,
        icon: 'fa-solid fa-clapperboard',
        title: '采用为本故事的下一章',
        onClick: (_el, raw) => {
            if (settings().onlyCoop) { toast('独立 Coop 模式下不能采用剧情章节。', 'info'); return; }
            const blocks = parseBlocks(raw, 'StoryChapters');
            if (!blocks.length) {
                toast('这条回复里没有 <StoryChapters> 区块——在「故事导演」模式里让它设计一章。', 'warning');
                return;
            }
            const chapter = chapterFromBlock(blocks[blocks.length - 1], { index: Object.keys(settings().chapters || {}).length });
            if (!chapter[MAIN_BEATS].length) { toast('这个区块里没有可识别的拍列表。', 'warning'); return; }
            // ★ 不传 keep = 自动：本章已经演过的拍会保留，新设计的拍接在后面。
            //   以前这里是裸调用（keep 默认 0），一按就把进度打回第 1 拍 ——
            //   用户演到第 2 拍时点这个按钮，等于把前两拍白演了。
            void applyChapter(chapter, { quiet: false });
        },
    });
    if (ok !== false) actionRegistered = true;
}

function registerOracleMode(api) {
    if (settings().onlyCoop || modeRegistered || typeof api?.registerMode !== 'function') return;
    const ok = api.registerMode({
        id: ORACLE_MODE_ID,
        title: '故事导演',
        icon: 'fa-solid fa-clapperboard',
        // 'first' = 插到神谕图标栏最左。新版神谕认这个值；旧版不认会退回 appendChild，
        // 我们随后用 pinModeButtonFirst() 自己挪 —— 所以**不需要改神谕任何文件**。
        order: 'first',
        accent: '#6a8fc9',
        placeholder: '想给下一章什么方向？（例如「让她先发现自己被跟踪」）',
        onSend: async (userText) => {
            const messages = [{ role: 'user', content: await buildUserPrompt(taskFromText(userText), userText) }];
            return { system: configuredSystemPrompt(modeSystemPrompt(userText), { task: taskFromText(userText) }), messages };
        },
        buildBar: (host) => {
            host.textContent = '';
            const now = document.createElement('div');
            now.className = 'sd-bar-now';
            const row = document.createElement('div');
            row.className = 'sd-bar-row';
            const refresh = () => {
                const main = mainState();
                const beats = beatsOf(main);
                now.textContent = `当前章：${String(unwrap(main[MAIN_TITLE]) ?? '').trim() || '未开篇'}　拍 ${beats.length ? `${currentBeat(main)}/${beats.length}` : '—'}　`
                    + `支线 ${liveThreads().length}　插曲 ${interludesState().filter(interludePending).length}　`
                    + `${settings().autoDirector ? '自动推进中' : '已暂停'}`;
            };
            row.innerHTML = '<button type="button" class="sd-bar-btn" data-act="chapter">设计下一章</button>'
                + '<button type="button" class="sd-bar-btn" data-act="thread">加一条支线</button>'
                + '<button type="button" class="sd-bar-btn" data-act="interlude">加一条插曲</button>';
            row.onclick = (event) => {
                const act = event.target?.dataset?.act;
                if (act === 'chapter') void generateChapter({ quiet: false, userText: '用户希望现在就设计下一章。', force: true });
                if (act === 'thread') void generateThread({ quiet: false, force: true });
                if (act === 'interlude') void generateInterlude({ quiet: false, force: true });
            };
            host.append(now, row);
            refresh();
        },
    });
    if (ok) {
        modeRegistered = true;
        pinModeButtonFirst();
        // 神谕切模式 / 重画窗口时标题栏可能被重建：观察一次，发现我们不在最左就再挪
        try {
            const hdr = document.querySelector('#so-header-btns');
            if (hdr && !hdr.dataset.sdPinned) {
                hdr.dataset.sdPinned = '1';
                const obs = new MutationObserver(() => { pinModeButtonFirst(); });
                obs.observe(hdr, { childList: true });
            }
        } catch { /* 旧浏览器没有 MutationObserver 就算了，位置不影响功能 */ }
    }
}

function oracleReady(api) {
    if (!api) return;
    oracleCaps.present = true;
    probeOracleCaps();
    registerOracleAction(api);
    registerOracleMode(api);
    void ensureNamespace();
    if (!mainStarted() && settings().autoDirector) {
        // 神谕一就绪就顺手把第一章补上（页面加载时神谕常常还没准备好）
        window.setTimeout(() => { void evaluateDirector(); }, 800);
    }
}

function connectOracle() {
    if (window.StoryOracleAPI) { oracleReady(window.StoryOracleAPI); return; }
    if (oracleListenerBound) return;
    oracleListenerBound = true;
    document.addEventListener('story-oracle-ready', () => oracleReady(window.StoryOracleAPI), { once: true });
}

/** 接上所有可能送达「MVU 变量更新完」的信号，外加不依赖事件总线的兜底。 */
function bindDirectorSignals() {
    // ST 重新生成时先删旧回复，再在同一楼号填入新回复；两者之间可能没有 MVU 心跳。
    try {
        eventSource?.on?.('message_deleted', () => {
            const s = settings();
            if (!s.enabled || s.onlyCoop || coop?.occupies() || !chatKey() || s.run.chatId !== chatKey()) return;
            const count = aiMessageCount();
            if (!(s.run.lastCount > count || s.run.lastLandedTurn > count)) return;
            if (repairRunCursors(s.run, count)) save();
            // 回退拍号只认剩余楼层的实际快照；聊天级副本可能仍保存着刚删掉的进度。
            let snapshot = null;
            try {
                if (chat.length) snapshot = mvu()?.getMvuData?.({ type: 'message', message_id: 'latest' })?.stat_data?.[NS];
            } catch { /* 楼层没有变量时只修轮数 */ }
            if (syncBeatBackOnRollback(count, snapshot ?? null, { explicitDelete: true })) syncMainInjection();
        });
    } catch { /* ignore */ }
    const updates = new WeakMap();
    const onStarted = (variables) => {
        if (variables && typeof variables === 'object') {
            updates.set(variables, captureDirectorReply());
        }
    };
    const onEnded = (variables) => {
        if (settings().onlyCoop) return;
        const reply = updates.get(variables) || captureDirectorReply();
        if (!isCurrentDirectorReply(reply)) return;
        window.setTimeout(() => { if (isCurrentDirectorReply(reply)) stripStatusEcho(reply.id); }, 200);
        const live = variables && isPlainObject(variables.stat_data) ? variables : null;
        if (live && settings().enabled) void ensureNamespace({ live });
        if (live) reconcileFromLatestMessage(live, reply);
        if (panel && !panel.hidden) renderDiagnostics();
        if (live) { void evaluateDirector({ live, reply }); return; }
        scheduleEvaluate(AFTER_MVU_DELAY, reply);
    };
    const helper = window.TavernHelper;
    for (const [name, listener] of [['mag_variable_update_started', onStarted], ['mag_variable_update_ended', onEnded]]) {
        try { eventSource?.on?.(name, listener); } catch { /* ignore */ }
        for (const fn of [helper?.eventOn, helper?._bind?._eventOn]) {
            if (typeof fn !== 'function') continue;
            try { fn.call(helper, name, listener); } catch { /* ignore */ }
        }
    }
    for (const name of ['message_received', 'message_edited', 'message_updated', 'message_swiped', 'message_sent']) {
        try {
            eventSource?.on?.(name, (id) => {
                if (settings().onlyCoop) return;
                // 发送用户楼也保留心跳兜底，落拍只能取发出时最近的角色回复。
                const reply = captureDirectorReply(name !== 'message_sent' && Number.isInteger(id) ? id : undefined);
                if (!isCurrentDirectorReply(reply)) {
                    if (name === 'message_edited' && isDirectorReply(reply.message)) {
                        // 编辑历史楼只清它自己的显示标签，旧审查结论不能参与当前剧情。
                        window.setTimeout(() => {
                            if (isSameReplyVersion(reply)) stripStatusEcho(reply.id, { harvest: false });
                        }, 250);
                    }
                    return;
                }
                if (name !== 'message_updated' && name !== 'message_sent') {
                    const clean = () => { if (isCurrentDirectorReply(reply)) stripStatusEcho(reply.id); };
                    window.setTimeout(clean, 250);
                    window.setTimeout(clean, 4000);
                }
                // MVU 的 MESSAGE_RECEIVED 有 3s throttle；迟到的回调只处理触发它的那一楼。
                if (name !== 'message_edited') {
                    window.setTimeout(() => {
                        if (isCurrentDirectorReply(reply)) scheduleEvaluate(0, reply);
                    }, AFTER_MESSAGE_DELAY);
                }
            });
        } catch { /* ignore */ }
    }
    const onInitialized = () => {
        if (settings().onlyCoop) return;
        if (settings().enabled) {
            void ensureNamespace().then(() => {
                syncMainInjection();
                if (panel && !panel.hidden) render();
            });
        }
        scheduleEvaluate(AFTER_MVU_DELAY, captureDirectorReply());
    };
    for (const name of ['mag_variable_initiailized', 'mag_variable_initialized']) {
        try { eventSource?.on?.(name, onInitialized); } catch { /* ignore */ }
        for (const fn of [helper?.eventOn, helper?._bind?._eventOn]) {
            if (typeof fn !== 'function') continue;
            try { fn.call(helper, name, onInitialized); } catch { /* ignore */ }
        }
    }
}

// 阶段十二：面板

let panel = null;
let bubble = null;
let dragging = false;

const TABS = [['now', '当前'], ['epic', '篇章'], ['main', '主线'], ['side', '支线/插曲'], ['coop', 'Coop'], ['set', '设定'], ['about', '关于']];

/**
 * 「关于」页：头像 + 作者 + 版本 + 出处。
 * 刻意做得**简洁**（用户的要求）：不放说明文档（那些在 README 与「设定」页里）。
 */
/** 「关于」页上那一行：当前插件版本 + 自带世界书的版本标记（读不到就说未标记）。 */
function bundledWorldVersionLabel() {
    const world = String(BUNDLED_WORLD_VERSION || '').trim();
    return world ? `插件 v${VERSION} · 世界书 ${world}` : `插件 v${VERSION}`;
}

function renderAboutTab() {
    const host = panel?.querySelector('.sd-about-tab');
    if (!host) return;
    const m = (() => { try { return new URL('manifest.json', import.meta.url).href; } catch { return ''; } })();
    const version = VERSION;
    host.innerHTML = `
        <div class="sd-card sd-about">
            <img class="sd-about-avatar" src="${esc(bundledAvatarUrl())}" alt="喵辉夜" title="喵辉夜">
            <p class="sd-about-name">喵辉夜</p>
            <p class="sd-about-sub">Discord：<b>喵辉夜</b></p>
            <p class="sd-about-note">「故事导演」的作者。有问题、想提要求，Discord 上找我。</p>
        </div>
        <div class="sd-card">
            <div class="sd-card-head"><span class="sd-card-title">这个插件</span><span class="sd-chip">v${esc(version || '?')}</span></div>
            <p class="sd-note">让故事**自己往下走**：自动定篇章、开章、按拍推进，间隙用间章 / 支线 / 插曲填上；设计与提示词全文在仓库 <code>model/</code> 里。</p>
            <div class="sd-row">
                <a class="sd-btn sd-about-link" href="https://github.com/SnowIII/story-director" target="_blank" rel="noreferrer">GitHub 仓库</a>
                <a class="sd-btn sd-about-link" href="${esc(m)}" target="_blank" rel="noreferrer">manifest.json</a>
            </div>
            <p class="sd-note sd-dim">代码部分 <b>100% AI 生成</b>（不成熟，风险自担）。底座与致谢：故事神谕 Story Oracle · 酒馆助手 JS-Slash-Runner · MagVarUpdate（MVU） · ST-Prompt-Template。</p>
        </div>
        <div class="sd-card">
            <div class="sd-card-head"><span class="sd-card-title">版本与回退</span>
                <span class="sd-chip">${esc(bundledWorldVersionLabel())}</span></div>
            <p class="sd-note"><b>不留本地备份</b>：更新世界书不再多塞一本「更新前备份」——
            <b>每一版的扩展包就是那一版世界书的存档</b>。</p>
            <div class="sd-row">
                <a class="sd-btn sd-about-link" href="https://github.com/SnowIII/story-director/tags" target="_blank" rel="noreferrer">版本列表（Tags）</a>
                <a class="sd-btn sd-about-link" href="https://github.com/SnowIII/story-director/releases" target="_blank" rel="noreferrer">发行版</a>
                <a class="sd-btn sd-about-link" href="https://github.com/SnowIII/story-director/commits/main" target="_blank" rel="noreferrer">提交历史</a>
            </div>
            <p class="sd-note sd-dim">不再留本地备份；回退就在 Tags 里选一版重装。</p>
        </div>`;
}


function esc(value) {
    const node = document.createElement('div');
    node.textContent = value === undefined || value === null ? '' : String(value);
    return node.innerHTML;
}

function firstLine(text) {
    return String(text || '').trim().split('\n').map((line) => line.trim()).filter(Boolean)[0] || '';
}

function statusChip(ok, label) {
    return `<span class="sd-chip ${ok ? 'is-ok' : 'is-off'}">${esc(label)}</span>`;
}

/** 后台正在生成时在面板上给个可见的提示（否则自动导演静默跑，用户看不到任何反馈）。 */
function busyChip() {
    return storyGenerating ? '<span class="sd-chip is-busy">神谕生成中…</span>' : '';
}

/**
 * 「下一次会自动生成什么、还要等几轮」——把节奏摊开给用户看，否则自动导演是黑箱。
 * 只描述，不改任何状态。
 */
function pacingHint() {
    const s = settings();
    if (!s.autoDirector) return '总开关是关着的（面板顶上那个 ⏻）：不会自己调模型；注入与手动按钮照常。';
    const rt = s.run;
    const count = aiMessageCount();
    const cooldown = Math.max(0, Math.round(toNumber(s.autoCooldown, 3)));
    const left = (at, need) => Math.max(0, Math.round(toNumber(need, 0)) - (count - Math.round(toNumber(at, 0))));

    const bits = [];
    const last = Math.round(toNumber(rt.lastGenerateAt, 0));
    if (cooldown && last && count - last < cooldown) bits.push(`生成冷却还剩 ${left(last, cooldown)} 轮`);

    const main = mainState();
    const beats = beatsOf(main);
    if (!beats.length) {
        // ★ 这里的「几轮」也要从就位基准算起 —— 用全聊天历史会让提示说「下一次心跳就开第一章」，
        //   而实际上插件刚接管这个聊天、还想再看两轮。
        const rounds = roundsSinceArmed(rt);
        bits.push(rounds < 3 ? `从接管算起再聊 ${3 - rounds} 轮开第一章` : '下一次心跳就开第一章');
    } else if (currentMode() === 'interlude') {
        bits.push('现在在间章：演到你满意就收（模型会报「可回主线」），主线随时可以接上');
    } else if (currentBeat(main) > beats.length && truthy(main[KEY_CHAPTER_DONE])) {
        const gap = Math.max(0, Math.round(toNumber(s.chapterGap, 4)));
        const leftGap = Math.max(0, gap - (count - Math.round(toNumber(rt.aftermathAt, 0))));
        bits.push(leftGap > 0
            ? `本章已收尾，余波再 ${leftGap} 轮后可开下一章`
            : (s.autoInterludeChapter ? '本章已收尾，接着会自动开一段间章' : '本章已收尾，可以开下一章了'));
    } else {
        bits.push(`主角：本章第 ${Math.min(currentBeat(main), beats.length)}/${beats.length} 拍`);
    }

    const warmup = Math.max(0, Math.round(toNumber(s.threadWarmup, 3)));
    if (warmup && count - Math.round(toNumber(rt.chapterOpenedAt, 0)) < warmup) {
        bits.push(`再 ${left(rt.chapterOpenedAt, warmup)} 轮才会补支线／插曲`);
    } else {
        if (s.autoThread) bits.push(`支线：再 ${left(rt.threadAt, s.threadEvery)} 轮可补一条`);
        if (s.autoInterlude) bits.push(`插曲：再 ${left(rt.interludeAt, s.interludeEvery)} 轮可补一条`);
    }
    return `节奏（每 1 轮 = 1 条 AI 回复，不看墙钟）：${bits.join('；')}。`;
}

function renderNowTab() {
    const host = panel?.querySelector('.sd-now-tab');
    if (!host) return;
    const s = settings();
    const main = mainState();
    const beats = beatsOf(main);
    const beat = currentBeat(main);
    const title = String(unwrap(main[MAIN_TITLE]) ?? '').trim();
    const goal = String(unwrap(main[MAIN_GOAL]) ?? '').trim();
    const scope = String(unwrap(main[MAIN_SCOPE]) ?? '').trim();
    const arc = String(unwrap(main[MAIN_ARC]) ?? '').trim();
    const threads = liveThreads();
    const interludes = interludesState().filter(interludePending);
    const history = completedMainTitles(rootOf());
    // 审查升级梯的记账（只在真被报过「不合适」时显示，见 handleBeatReview / reviewLadder）
    const chapterId = currentChapterId();
    const strikes = settings().run.reviewStrikesFor === chapterId ? Math.round(toNumber(settings().run.reviewStrikes, 0)) : 0;
    const epicRewrote = settings().run.epicRewroteFor === chapterId;
    const mode = currentMode();
    const ilChapter = interludeChapterOf(rootOf());
    const ilBeats = interludeBeatsOf(ilChapter);
    const ilBeat = interludeBeat(ilChapter);
    const ilTitle = String(unwrap(ilChapter[IL.title]) ?? '').trim();
    const ilScene = String(unwrap(ilChapter[IL.scene]) ?? '').trim();

    // ★ 0.52.0：提前排好的细分在拍列表上挂个标记 —— 一眼看得出哪几拍已经备好、演到就自动生效。
    const prepTable = subdivTable(main);
    const beatRows = beats.length
        ? beats.map((text, index) => {
            const no = index + 1;
            const mark = no < beat ? '✔' : (no === beat ? '▶' : '·');
            const prepped = prepTable[no];
            // ★ 0.57.0：演完的细分不再删，所以徽标要分清「已演完（可退回重演）」与「已预排（演到自动生效）」。
            const tag = prepped
                ? (no < beat ? `　〔已演完 ${prepped.items.length} 段 · 可退回重演〕`
                    : no === beat ? `　〔已预排 ${prepped.items.length} 段〕`
                        : `　〔已预排 ${prepped.items.length} 段 · 演到自动生效〕`)
                : '';
            return `<li class="sd-beat ${no === beat ? 'is-now' : ''}">${esc(`${mark} ${no}. ${text}${tag}`)}</li>`;
        }).join('')
        : (() => {
            const why = firstChapterBlocker();
            const last = lastAttempt.key === 'fail' ? `<p class="sd-note">${esc(lastAttempt.text)}</p>` : '';
            return `<li class="sd-empty">还没有开篇 —— ${esc(why.text)}</li>`;
        })();

    // ★ 0.51.0：这一拍被细分了 → 在拍列表下面把**格**列出来（面板是给导演看的，可以全列）
    const subdiv = subdivActive(main);
    const subdivNow = subdiv ? Math.min(subdiv.current, subdiv.items.length) : 0;
    const subdivBlock = subdiv ? `
            <p class="sd-sub">第 ${subdiv.beat} 拍已展开成 ${subdiv.items.length} 段${subdiv.title ? ` · ${esc(subdiv.title)}` : ''}</p>
            ${subdiv.plan ? `<p class="sd-note sd-dim">分析：${esc(subdiv.plan)}</p>` : ''}
            <ul class="sd-beats sd-subdiv">${subdiv.items.map((text, index) => {
                const mark = index + 1 < subdivNow ? '✔' : (index + 1 === subdivNow ? '▶' : '·');
                const seg = parseSubdivSegment(text);
                return `<li class="sd-beat ${index + 1 === subdivNow ? 'is-now' : ''}">${esc(`${mark} ${subdiv.beat}.${index + 1} ${seg.plot}`)}${seg.direction ? `<span class="sd-subdiv-dir">导演着墨：${esc(seg.direction)}</span>` : ''}</li>`;
            }).join('')}</ul>` : '';

    const dupWarning = duplicateDirectorNotice();
    const startNext = !title || isMainChapterFinished(main);
    host.innerHTML = `
        ${dupWarning ? `<p class="sd-conflict"><b>⚠ 扩展冲突</b><br>${esc(dupWarning)}</p>` : ''}
        <div class="sd-card sd-card-main">
            <div class="sd-card-head">
                <span class="sd-card-title">${mode === 'interlude' ? `间章 · ${esc(ilTitle || '一段日常')}` : esc(title || '未开篇')}</span>
                <span class="sd-chip ${mode === 'interlude' ? 'is-busy' : ''}">${mode === 'interlude' ? '间章中' : (beats.length ? `第 ${Math.min(beat, beats.length)}/${beats.length} 拍${subdiv ? ` · 细分 ${subdivNow}/${subdiv.items.length}` : ''}` : '无拍')}</span>
            </div>
            ${mode === 'interlude' ? `
            ${ilScene ? `<p class="sd-sub">${esc(ilScene)}</p>` : ''}
            <p class="sd-line sd-dim"><b>主线</b>「${esc(title || '上一章')}」暂时收着（间隙交给间章，主线不会空着）</p>
            <ul class="sd-beats">${ilBeats.length
                ? ilBeats.map((text, index) => {
                    const mark = index + 1 < ilBeat ? '✔' : (index + 1 === ilBeat ? '▶' : '·');
                    return `<li class="sd-beat ${index + 1 === ilBeat ? 'is-now' : ''}">${esc(`${mark} ${index + 1}. ${text}`)}</li>`;
                }).join('')
                : '<li class="sd-empty">这段间章还没有日常画面。</li>'}</ul>
            <div class="sd-row">
                <button type="button" class="sd-btn sd-regen-interlude" title="换一批日常素材（当前这段作废）；点开可以先写要求与朱批，再让神谕重生成">换一段间章</button>
                <button type="button" class="sd-btn sd-review-interlude" title="先由审稿编辑审一遍当前这段间章，确认修改单后再重写">🔍 审稿并重写</button>
                <button type="button" class="sd-btn sd-end-interlude" title="现在收掉间章，接着开主线的新一章">现在回主线</button>
                <button type="button" class="sd-btn sd-next-ilbeat" title="模型忘了写「这个画面演过了」时，手动推进一个">手动推进一个画面</button>
                <button type="button" class="sd-btn sd-prev-ilbeat" title="这个画面演歪了：退回上一个画面重演（画面号 -1，清掉「已落」）">退回一个画面</button>
            </div>` : `
            ${arc ? `<p class="sd-sub">${esc(arc)}</p>` : ''}
            ${goal ? `<p class="sd-line"><b>章目标</b>${esc(goal)}</p>` : ''}
            ${scope ? `<p class="sd-line sd-dim"><b>范围</b>${esc(scope)}</p>` : ''}
            <ul class="sd-beats">${beatRows}</ul>${subdivBlock}
            <div class="sd-row">
                <button type="button" class="sd-btn sd-generate-chapter" title="${startNext ? '将已演完的当前章记入章节史并推进篇章进度，按当前处境设计下一章的拍列表' : '按当前处境重写整章的拍（拍号会回到第 1 拍）'}">${startNext ? '设计下一章' : '重新生成本章'}</button>
                ${beats.length && !startNext ? '<button type="button" class="sd-btn sd-review-chapter" title="先由审稿编辑审一遍当前章拍表（自动锁住已演拍不动），弹出修改单确认后再重写">🔍 审稿并重写本章</button>' : ''}
                <button type="button" class="sd-btn sd-subdiv-beat" title="一拍一层楼写不细 / 写不完：先分析这一拍，再把它展开成几段（一段一层楼，允许补新细节）；也可以提前给还没演到的拍排好，演到时自动生效" ${beat <= beats.length ? '' : 'disabled'}>${subdiv ? '重新细分这一拍' : '细分一拍'}</button>
                ${subdiv ? `<button type="button" class="sd-btn sd-review-subdiv" data-beat="${subdiv.beat}" title="专审当前这一拍的【导演着墨】（严查人设 OOC、段尾写死与空泛心理），弹出修改单确认后再重写">🔍 审稿并重写细分</button>
                <button type="button" class="sd-btn sd-end-subdiv" title="不细了：把这一拍直接算落地，回到本章下一拍">结束细分（回主线）</button>` : ''}
                <button type="button" class="sd-btn sd-force-open" title="跳过等待，现在就定篇章 + 开第一章">立刻开篇</button>
                <button type="button" class="sd-btn sd-next-beat" title="${subdiv ? '正文模型忘了写「本拍已落」时，手动推进一段（最后一段推完，这一拍就落地）' : '正文模型忘了写「本拍已落」时，手动把它推进一拍'}">${subdiv ? '手动推进一段' : '手动推进一拍'}</button>
                <button type="button" class="sd-btn sd-prev-beat" title="${subdiv ? '这一段演歪了 / 演早了：退回上一段重演（段号 -1）；已经在第 1 段就退回上一拍' : '这一拍演歪了 / 演早了：退回上一拍重演（拍号 -1，清掉「已落」）'}">${subdiv ? '退回一段' : '退回一拍'}</button>
                <button type="button" class="sd-btn sd-finish-chapter" title="这一章演够了：标成收尾，之后自动换章或进间章">本章收尾</button>
                <button type="button" class="sd-btn sd-start-interlude" title="主线收尾后的间隙演一段日常（不要求跑完）；点开可以先写要求">开一段间章</button>
            </div>`}
        </div>
        <div class="sd-card">
            <div class="sd-card-head"><span class="sd-card-title">支线</span><span class="sd-chip">${threads.length} 条在演</span></div>
            ${threads.length ? `<ul class="sd-threads">${threads.map((item) => `<li><b>${esc(String(unwrap(item[THREAD_FIELDS.title]) ?? item.id))}</b><span>${esc(firstLine(String(unwrap(item[THREAD_FIELDS.goal]) ?? '')))}</span></li>`).join('')}</ul>` : '<p class="sd-empty">一条支线都没有。</p>'}
            <div class="sd-row">
                <button type="button" class="sd-btn sd-add-thread">加一条支线</button>
                <button type="button" class="sd-btn sd-manage-thread">管理支线</button>
            </div>
        </div>
        <div class="sd-card">
            <div class="sd-card-head"><span class="sd-card-title">插曲</span><span class="sd-chip">${interludes.length} 条待演</span></div>
            ${interludes.length ? `<ul class="sd-threads">${interludes.map((item) => `<li><b>${esc(String(unwrap(item[INTERLUDE_FIELDS.title]) ?? item.id))}</b><span>${esc(firstLine(String(unwrap(item[INTERLUDE_FIELDS.beat]) ?? '')))}</span></li>`).join('')}</ul>` : '<p class="sd-empty">没有待演的插曲。</p>'}
            <div class="sd-row">
                <button type="button" class="sd-btn sd-add-interlude">加一条插曲</button>
                <button type="button" class="sd-btn sd-manage-interlude">管理插曲</button>
            </div>
        </div>
        <div class="sd-card">
            <div class="sd-card-head"><span class="sd-card-title">导演状态</span></div>
            <div class="sd-chips">
                ${busyChip()}
                ${statusChip(!!s.autoDirector, s.autoDirector ? '总开关：开' : '总开关：关')}
                ${statusChip(!!s.globalStory, s.globalStory ? '全局共享' : '按聊天独立')}
                ${statusChip(!!mvu(), mvu() ? 'MVU 就绪' : 'MVU 未加载')}
                ${statusChip(typeof oracleApi()?.run === 'function', typeof oracleApi()?.run === 'function' ? '神谕可用' : '神谕不可用')}
                ${statusChip(isGlobalBookEnabled(PLUGIN_WORLD), isGlobalBookEnabled(PLUGIN_WORLD) ? '世界书已挂载' : '世界书未挂载')}
                ${strikes > 0 ? statusChip(false, `这一章第 ${strikes}/${STRIKES_BEFORE_EPIC} 次被报不合适${epicRewrote ? '（已改过篇章）' : ''}`) : ''}
            </div>
            ${history.length ? `<p class="sd-note">已经走过的章：${esc(history.join(' → '))}</p>` : ''}
            <p class="sd-note sd-pacing">${esc(pacingHint())}</p>
            <div class="sd-row">
                <button type="button" class="sd-btn sd-toggle-director">${s.autoDirector ? '关掉总开关' : '打开总开关'}</button>
                <button type="button" class="sd-btn sd-transfer-story" title="从旧角色卡 / 其他聊天一键导入故事导演数据，或前往「设定」开启全局共享与 JSON 备份">跨卡迁移</button>
                <button type="button" class="sd-btn sd-prompt-log-btn" title="看插件原样交出去的那两条消息（system + user 全文）">👁 提示词</button>
                <button type="button" class="sd-btn sd-clear-story">清空这个故事</button>
            </div>
        </div>
        <details class="sd-fold">
            <summary>诊断</summary>
            <div class="sd-fold-body">
                <p class="sd-status"></p>
                <details class="sd-log"><summary>实际注入的引导全文</summary><pre class="sd-inject-preview"></pre></details>
                <details class="sd-log"><summary>变量契约（注入在主提示词里）</summary><pre class="sd-contract-preview"></pre></details>
            </div>
        </details>`;

    host.querySelector('.sd-generate-chapter')?.addEventListener('click', () => {
        void openChapterDialog({ regenerate: !startNext });
    });
    host.querySelector('.sd-force-open')?.addEventListener('click', () => { void forceOpenStory(); });
    // ★ 0.51.0：细分这一拍（已细分 → 重新细分）
    host.querySelector('.sd-subdiv-beat')?.addEventListener('click', () => {
        void openSubdivDialog({ regenerate: !!subdivActive(mainState()) });
    });
    host.querySelector('.sd-end-subdiv')?.addEventListener('click', () => { void endSubdivNow(); });
    // ★ 0.56.0：细分生效时，「推进一拍 / 退回一拍」这两颗按钮就是推进/退回一段
    host.querySelector('.sd-next-seg')?.addEventListener('click', () => { void manualAdvanceBeat(); });
    host.querySelector('.sd-prev-seg')?.addEventListener('click', () => { void manualRewindBeat(); });
    host.querySelector('.sd-next-beat')?.addEventListener('click', () => {
        void manualAdvanceBeat();
    });
    host.querySelector('.sd-prev-beat')?.addEventListener('click', () => {
        void manualRewindBeat();
    });
    host.querySelector('.sd-finish-chapter')?.addEventListener('click', () => {
        void finishChapter();
    });
    host.querySelector('.sd-add-thread')?.addEventListener('click', () => {
        void generateThread({ quiet: false, force: true });
    });
    host.querySelector('.sd-add-interlude')?.addEventListener('click', () => {
        void generateInterlude({ quiet: false, force: true });
    });
    host.querySelector('.sd-manage-thread')?.addEventListener('click', () => { settings().tab = 'side'; save(); render(); });
    host.querySelector('.sd-manage-interlude')?.addEventListener('click', () => { settings().tab = 'side'; save(); render(); });
    host.querySelector('.sd-toggle-director')?.addEventListener('click', () => { toggleMaster(); });
    host.querySelector('.sd-transfer-story')?.addEventListener('click', () => { void openSliceImportDialog(); });
    // ★ 0.63.0：看原样交出去的那两条消息（system + user）
    host.querySelector('.sd-prompt-log-btn')?.addEventListener('click', () => { openPromptLog(); });
    host.querySelector('.sd-clear-story')?.addEventListener('click', () => { void clearStory(); });
    host.querySelector('.sd-start-interlude')?.addEventListener('click', () => {
        // ★ 0.50.0：开间章也先问一句 —— 想让它换个场合/别写成第二个主线，得有地方说。
        void openInterludeDialog({ regenerate: false });
    });
    host.querySelector('.sd-regen-interlude')?.addEventListener('click', () => {
        // ★ 0.50.0：跟「重新生成本章」「重新定篇章」同款：要求 + 朱批，然后再生成。
        void openInterludeDialog({ regenerate: true });
    });
    host.querySelector('.sd-review-interlude')?.addEventListener('click', () => { void reviewSavedPlan('interlude'); });
    host.querySelector('.sd-review-chapter')?.addEventListener('click', () => { void reviewSavedPlan('chapter'); });
    host.querySelector('.sd-review-subdiv')?.addEventListener('click', (event) => {
        const no = Math.round(toNumber(event.currentTarget?.dataset?.beat, 0));
        void reviewSavedPlan('subdiv', { beat: no });
    });
    host.querySelector('.sd-end-interlude')?.addEventListener('click', () => {
        void endInterludeNow();
    });
    host.querySelector('.sd-next-ilbeat')?.addEventListener('click', () => {
        void manualAdvanceInterludeBeat();
    });
    host.querySelector('.sd-prev-ilbeat')?.addEventListener('click', () => {
        void manualRewindInterludeBeat();
    });

    renderDiagnostics();
}

function fieldPromptHint(key) {
    return `<small class="sd-field-prompt">生成写法：世界书「故事导演」→「${esc(fieldPromptName(key))}」${FIELD_PROMPT_DEFAULT_NOTE}</small>`;
}

function fieldPromptDirectory(task) {
    const fields=Object.entries(FIELD_PROMPTS).filter(([,field])=>field.task===task);
    return `<details class="sd-fold sd-field-directory"><summary>修改这些字段的生成写法</summary><p class="sd-note">条目默认关闭，使用内置写法。编辑并开启对应条目后，下一次生成采用自定义写法。当前框内保存的是剧情结果。</p>${fields.map(([key])=>fieldPromptHint(key)).join('')}</details>`;
}

function renderMainTab() {
    const host = panel?.querySelector('.sd-main-tab');
    if (!host) return;
    if (currentMode() === 'interlude') {
        renderInterludeTab(host);
        return;
    }
    const s = settings();
    const main = mainState();
    const beats = beatsOf(main);
    // ★ 0.52.0：主线页也要能看到/管理细分（不然只有「当前」页看得到）
    const prep = subdivTable(main);
    const prepNos = Object.keys(prep).map(Number).filter((no) => no > 0).sort((a, b) => a - b);
    const activeSubdiv = subdivActive(main);
    const prepRows = prepNos.length
        ? `<ul class="sd-beats sd-subdiv">${prepNos.map((no) => {
            const entry = prep[no];
            const now = currentBeat(main);
            const state = no < now ? '已演完（可退回重演）' : (no === now ? `正在演第 ${Math.min(entry.current, entry.items.length)}/${entry.items.length} 段` : '演到时自动生效');
            return `<li class="sd-beat">${esc(`第 ${no} 拍 · ${entry.title || '（未命名）'} · ${entry.items.length} 段 · ${state}`)}`
                + ` <button type="button" class="sd-btn sd-edit-subdiv-item" data-beat="${no}" title="查看或手改这一拍细分的分析与各段全文">👁 查看/编辑</button>`
                + ` <button type="button" class="sd-btn sd-review-subdiv-item" data-beat="${no}" title="专审这一拍细分的【导演着墨】（严查 OOC 与段尾写死），确认修改单后再重写">🔍 审稿并重写</button>`
                + ` <button type="button" class="sd-btn sd-drop-subdiv" data-beat="${no}" title="丢掉这一拍的细分（不影响拍表）">丢弃</button></li>`;
        }).join('')}</ul>`
        : '<p class="sd-empty">还没有细分。</p>';
    host.innerHTML = `
        <div class="sd-main-progress" aria-label="当前拍进度">
            <span class="sd-main-progress-label">当前拍</span>
            <strong>${beats.length ? Math.min(currentBeat(main), beats.length) : '—'}</strong>
            <span class="sd-main-progress-total">/ ${beats.length || '—'}</span>
        </div>
        <div class="sd-card">
            <div class="sd-card-head"><span class="sd-card-title">主线（一章一拍地演）</span></div>
            <p class="sd-note">下面保存当前章的剧情结果；每个框下方标出了生成写法的世界书条目。</p>
            <label class="sd-field"><span>章标题</span><input name="main-title" value="${esc(String(unwrap(main[MAIN_TITLE]) ?? ''))}">${fieldPromptHint('chapter_title')}</label>
            <label class="sd-field"><span>分卷（这一章属于哪一部）</span><input name="main-arc" value="${esc(String(unwrap(main[MAIN_ARC]) ?? ''))}">${fieldPromptHint('chapter_arc')}</label>
            <label class="sd-field"><span>章目标</span><textarea name="main-goal" rows="2">${esc(String(unwrap(main[MAIN_GOAL]) ?? ''))}</textarea>${fieldPromptHint('chapter_goal')}</label>
            <label class="sd-field"><span>范围</span><textarea name="main-scope" rows="2">${esc(String(unwrap(main[MAIN_SCOPE]) ?? ''))}</textarea>${fieldPromptHint('chapter_scope')}</label>
            <label class="sd-field"><span>拍（一行一拍，<code>1. …</code> 起头）</span><textarea name="main-beats" rows="8">${esc(beats.map((text, index) => `${index + 1}. ${text}`).join('\n'))}</textarea>${fieldPromptHint('chapter_beats')}</label>
            <label class="sd-field"><span>剧情锚点（与拍号逐条对应，每拍写一个可验证的主要结果）</span><textarea name="main-anchors" rows="5">${esc(anchorsOf(main).map((text, index) => `${index + 1}. ${text}`).join('\n'))}</textarea>${fieldPromptHint('chapter_anchors')}</label>
            <p class="sd-note">每拍只写一个可验证的主要结果；分号仅补充同一结果的证据。若出现两个独立局面变化，请拆成后续拍。</p>
            <p class="sd-note">在「设置 → 注入」勾选「大纲遵循强化」后，正文会收到当前拍的结构化因果契约，自检还必须证明锚点结果与证据；普通模式完全沿用原流程。</p>
            <div class="sd-row">
                <button type="button" class="sd-btn sd-save-main">保存这一章</button>
                <button type="button" class="sd-btn sd-generate-chapter" title="按当前处境重写整章的拍 —— 拍号会回到第 1 拍">重新生成本章</button>
                <button type="button" class="sd-btn sd-regen-rest" title="不动已经演过的拍，只把第 ${currentBeat(main)} 拍起的剩余内容重新设计">只重排剩下的拍</button>
                ${beats.length ? '<button type="button" class="sd-btn sd-review-chapter" title="先由审稿编辑审一遍当前拍表（自动锁住已演拍不动），确认修改单后再重写">🔍 审稿并重写</button>' : ''}
            </div>
            <p class="sd-note">⚠ <b>重新生成本章</b>会把拍号退回第 1 拍（整章重演）；只想改后面几拍就用<b>只重排剩下的拍</b>。
            这两种都会**丢掉被重排那几拍上已经排好的细分**（分镜是按旧拍写的，留着只会对不上）。</p>
        </div>
        <div class="sd-card">
            <div class="sd-card-head"><span class="sd-card-title">细分（把一拍展开成几段）</span><span class="sd-chip">${prepNos.length} 拍已排</span></div>
            <p class="sd-note">细分只影响叙事节奏，<b>不改拍表</b>：先分析这一拍，再把它展开成几段（一段一层楼）——<b>允许补进新的细节、反应与小波折</b>，只是结局仍在这一拍收口。几段走完这一拍照常落地；可以提前排还没到的拍，演到时自动生效。</p>
            ${prepRows}
            <div class="sd-row">
                <button type="button" class="sd-btn sd-subdiv-beat" title="选一拍：先分析它，再展开成几段（可以提前排还没到的拍）">细分一拍</button>
                ${beats.length ? '<button type="button" class="sd-btn sd-auto-subdiv-chapter" title="把长细节要求交给模型，由模型自主判断哪些拍要细拍、各分几段并批量写入细分表">🧩 一键自动细拍本章</button>' : ''}
                ${activeSubdiv ? `<button type="button" class="sd-btn sd-next-seg" title="正文模型忘了写「本拍已落」时，手动推进一段（最后一段推完，这一拍就落地）">手动推进一段</button>
                <button type="button" class="sd-btn sd-prev-seg" title="这一段演歪了 / 演早了：退回上一段重演；已经在第 1 段就退回上一拍">退回一段</button>
                <button type="button" class="sd-btn sd-end-subdiv" title="不细了：把这一拍直接算落地，回到本章下一拍">结束当前细分</button>` : ''}
            </div>
        </div>
        <div class="sd-card">
            <div class="sd-card-head"><span class="sd-card-title">节奏</span></div>
            <div class="sd-row sd-intensities">
                ${Object.entries(INTENSITIES).map(([key, item]) => `<button type="button" class="sd-btn sd-intensity ${s.intensity === key ? 'is-active' : ''}" data-key="${key}" title="${esc(item.caption)}">${esc(item.label)}</button>`).join('')}
            </div>
            <label class="sd-field"><span>每章拍数（${BEAT_MIN}~${BEAT_MAX}）</span><input name="beat-target" type="number" min="${BEAT_MIN}" max="${BEAT_MAX}" step="1" value="${esc(s.beatTarget)}"></label>
            <p class="sd-note">节奏影响的是**写作时的发力程度**（埋伏笔 / 慢慢推进 / 快点引爆），不会改变拍的顺序。</p>
        </div>`;

    host.querySelector('.sd-save-main')?.addEventListener('click', () => { void saveMainFromForm(); });
    host.querySelector('.sd-generate-chapter')?.addEventListener('click', () => { void openChapterDialog({ regenerate: true }); });
    host.querySelector('.sd-regen-rest')?.addEventListener('click', () => { void openRemainingReplanDialog(); });
    host.querySelector('.sd-review-chapter')?.addEventListener('click', () => { void reviewSavedPlan('chapter'); });
    host.querySelectorAll('.sd-edit-subdiv-item').forEach((button) => {
        button.addEventListener('click', () => {
            const no = Math.round(toNumber(button.dataset.beat, 0));
            if (no) void openSubdivInspectorDialog(no);
        });
    });
    host.querySelectorAll('.sd-review-subdiv-item').forEach((button) => {
        button.addEventListener('click', () => {
            const no = Math.round(toNumber(button.dataset.beat, 0));
            if (no) void reviewSavedPlan('subdiv', { beat: no });
        });
    });
    // ★ 0.52.0：细分入口也放到主线页（跟「当前」页同一个弹窗、同一份数据）
    host.querySelector('.sd-subdiv-beat')?.addEventListener('click', () => { void openSubdivDialog({ regenerate: false }); });
    host.querySelector('.sd-auto-subdiv-chapter')?.addEventListener('click', () => { void openAutoSubdivDialog(); });
    host.querySelector('.sd-end-subdiv')?.addEventListener('click', () => { void endSubdivNow(); });
    // ★ 0.56.0：细分生效时，「推进一拍 / 退回一拍」这两颗按钮就是推进/退回一段
    host.querySelector('.sd-next-seg')?.addEventListener('click', () => { void manualAdvanceBeat(); });
    host.querySelector('.sd-prev-seg')?.addEventListener('click', () => { void manualRewindBeat(); });
    host.querySelectorAll('.sd-drop-subdiv').forEach((button) => {
        button.addEventListener('click', async () => {
            const no = Math.round(toNumber(button.dataset.beat, 0));
            if (!no) return;
            const done = await dropSubdivEntry(no);
            syncMainInjection();
            render();
            toast(done ? `已丢掉第 ${no} 拍的细分（拍表没动）。` : '这一拍本来就没有细分。', 'info');
        });
    });
    host.querySelectorAll('.sd-intensity').forEach((button) => {
        button.addEventListener('click', () => {
            settings().intensity = button.dataset.key;
            save();
            syncMainInjection();
            render();
        });
    });
    host.querySelector('[name="beat-target"]')?.addEventListener('change', (event) => {
        settings().beatTarget = Math.max(BEAT_MIN, Math.min(BEAT_MAX, Math.round(toNumber(event.target.value, 4))));
        save();
        render();
    });
}

function renderSideTab() {
    const host = panel?.querySelector('.sd-side-tab');
    if (!host) return;
    const threads = threadsState();
    const interludes = interludesState();
    const threadRows = threads.length ? threads.map((item) => {
        const status = String(display(item[THREAD_FIELDS.status] ?? '')).trim() || STATUS_PENDING;
        return `<div class="sd-item">
            <div class="sd-item-head">
                <b>${esc(String(unwrap(item[THREAD_FIELDS.title]) ?? item.id))}</b>
                <span class="sd-chip">${esc(status)}</span>
            </div>
            <p class="sd-line"><b>目标</b>${esc(String(unwrap(item[THREAD_FIELDS.goal]) ?? ''))}</p>
            <p class="sd-line"><b>落点</b>${esc(String(unwrap(item[THREAD_FIELDS.land]) ?? ''))}</p>
            <div class="sd-row">
                <button type="button" class="sd-btn sd-thread-regen" data-id="${esc(item.id)}">重新生成</button>
                <button type="button" class="sd-btn sd-review-thread" data-id="${esc(item.id)}">🔍 审稿并重写</button>
                <button type="button" class="sd-btn sd-thread-done" data-id="${esc(item.id)}">标记完成</button>
                <button type="button" class="sd-btn sd-thread-drop" data-id="${esc(item.id)}">删除</button>
            </div>
        </div>`;
    }).join('') : '<p class="sd-empty">还没有支线。</p>';

    const interludeRows = interludes.length ? interludes.map((item) => {
        const status = String(display(item[INTERLUDE_FIELDS.status] ?? '')).trim() || STATUS_PENDING;
        return `<div class="sd-item">
            <div class="sd-item-head">
                <b>${esc(String(unwrap(item[INTERLUDE_FIELDS.title]) ?? item.id))}</b>
                <span class="sd-chip">${esc(status)}</span>
            </div>
            <p class="sd-line"><b>内容</b>${esc(String(unwrap(item[INTERLUDE_FIELDS.beat]) ?? ''))}</p>
            <p class="sd-line sd-dim"><b>接在</b>${esc(String(unwrap(item[INTERLUDE_FIELDS.after]) ?? ''))}</p>
            <div class="sd-row">
                <button type="button" class="sd-btn sd-interlude-regen" data-id="${esc(item.id)}">重新生成</button>
                <button type="button" class="sd-btn sd-review-side" data-id="${esc(item.id)}">🔍 审稿并重写</button>
                <button type="button" class="sd-btn sd-interlude-done" data-id="${esc(item.id)}">标记已演</button>
                <button type="button" class="sd-btn sd-interlude-drop" data-id="${esc(item.id)}">删除</button>
            </div>
        </div>`;
    }).join('') : '<p class="sd-empty">还没有插曲。</p>';

    host.innerHTML = `
        <div class="sd-card">
            <div class="sd-card-head"><span class="sd-card-title">支线</span><span class="sd-chip">共 ${threads.length} 条</span></div>
            ${fieldPromptDirectory('thread')}
            ${threadRows}
            <div class="sd-row"><button type="button" class="sd-btn sd-add-thread">让神谕再加一条</button></div>
        </div>
        <div class="sd-card">
            <div class="sd-card-head"><span class="sd-card-title">插曲</span><span class="sd-chip">共 ${interludes.length} 条</span></div>
            ${fieldPromptDirectory('interlude')}
            ${interludeRows}
            <div class="sd-row"><button type="button" class="sd-btn sd-add-interlude">让神谕再加一条</button></div>
        </div>`;

    // ★ 0.33.0：加新的也一样 —— 先弹「要求 + 钉住 + 朱批」，跟篇章与主线同款。
    host.querySelector('.sd-add-thread')?.addEventListener('click', () => { void openSideDialog('thread'); });
    host.querySelector('.sd-add-interlude')?.addEventListener('click', () => { void openSideDialog('side'); });
    host.querySelectorAll('.sd-thread-regen').forEach((button) => button.addEventListener('click', () => {
        void openSideDialog('thread', { replaceId: button.dataset.id });
    }));
    host.querySelectorAll('.sd-review-thread').forEach((button) => button.addEventListener('click', () => {
        void reviewSavedPlan('thread', { replaceId: button.dataset.id });
    }));
    host.querySelectorAll('.sd-interlude-regen').forEach((button) => button.addEventListener('click', () => {
        void openSideDialog('side', { replaceId: button.dataset.id });
    }));
    host.querySelectorAll('.sd-review-side').forEach((button) => button.addEventListener('click', () => {
        void reviewSavedPlan('side', { replaceId: button.dataset.id });
    }));
    host.querySelectorAll('.sd-thread-done').forEach((button) => button.addEventListener('click', () => {
        void patchEntry('支线', button.dataset.id, { [THREAD_FIELDS.status]: STATUS_DONE, [THREAD_FIELDS.done]: true, [THREAD_FIELDS.ended]: new Date().toISOString() }).then(() => { syncMainInjection(); render(); });
    }));
    host.querySelectorAll('.sd-thread-drop').forEach((button) => button.addEventListener('click', () => {
        void dropEntry('支线', button.dataset.id).then(() => { syncMainInjection(); render(); });
    }));
    host.querySelectorAll('.sd-interlude-done').forEach((button) => button.addEventListener('click', () => {
        void patchEntry('插曲', button.dataset.id, { [INTERLUDE_FIELDS.status]: STATUS_DONE, [INTERLUDE_FIELDS.done]: true }).then(() => { syncMainInjection(); render(); });
    }));
    host.querySelectorAll('.sd-interlude-drop').forEach((button) => button.addEventListener('click', () => {
        void dropEntry('插曲', button.dataset.id).then(() => { syncMainInjection(); render(); });
    }));
}

function renderSetTab() {
    const host = panel?.querySelector('.sd-set-tab');
    if (!host) return;
    const s = settings();
    const t = (name) => `[name="${name}"]`;
    host.innerHTML = `
        <div class="sd-card">
            <div class="sd-card-head">
                <span class="sd-card-title">全局共享与跨卡迁移</span>
                <span class="sd-chip ${s.globalStory ? 'is-ok' : ''}">${s.globalStory ? '全局共享中' : '按聊天独立'}</span>
            </div>
            <label class="sd-switch"><input name="global-story" type="checkbox"> <b>全局共享剧情状态</b>（跨角色卡 / 跨聊天共用同一份篇章、主线、细分、间章、支线、插曲、章节史与全部进度；不含 Coop）</label>
            <p class="sd-note">适合同一部剧情在<b>角色卡更新 / 换新卡</b>后无缝续玩：开启后切到新卡自动接续完整故事导演内容与进度（含当前拍、细分段号、间章画面、支线/插曲状态与钉住要求），并自动对齐新聊天的楼层游标（不触发误回退）。关闭后恢复按聊天独立隔离，各聊天原有记录不会被删除。</p>
            <div class="sd-row">
                <button type="button" class="sd-btn sd-btn-primary sd-import-slice" title="从旧角色卡或已有聊天里一键复制整套故事导演状态到当前聊天（保留篇章、章表、主线拍与细分、支线、插曲、章节史与钉住要求）">从旧卡 / 其他聊天导入</button>
                <button type="button" class="sd-btn sd-export-json" title="把当前故事导演完整主状态导出为 JSON（可复制或下载备份，支持跨浏览器迁移）">导出状态 JSON</button>
                <button type="button" class="sd-btn sd-import-json" title="从导出的 JSON 文件或文本恢复故事导演状态到当前槽位">导入状态 JSON</button>
            </div>
        </div>
        <div class="sd-card">
            <div class="sd-card-head"><span class="sd-card-title">自动化</span></div>
            <label class="sd-switch"><input name="auto-director" type="checkbox"> <b>总开关</b>（面板顶上的 ⏻，关掉＝只手动生成与采用，插件不再自己调模型）</label>
            <label class="sd-switch"><input name="auto-beat" type="checkbox"> 自动换拍（当前拍落了就进入下一拍）</label>
            <label class="sd-switch"><input name="auto-chapter" type="checkbox"> 自动换章（章目标达成后请神谕开下一章）</label>
            <label class="sd-switch"><input name="auto-thread" type="checkbox"> 自动续支线</label>
            <label class="sd-switch"><input name="auto-interlude" type="checkbox"> 自动加插曲（不占幕的随机小段）</label>
            <label class="sd-switch"><input name="auto-interlude-chapter" type="checkbox"> <b>主线收尾后自动开「间章」</b>（间隙演日常，不让场子空着）</label>
            <label class="sd-switch"><input name="auto-redesign" type="checkbox"> 拍站不住时重新设计（正文模型报「调整 / 驳回」）</label>
            <p class="sd-sub">审查的升级梯：**重排剩下的拍** → 仍然报错就**废掉整章重建** → 再报错就**重设篇章这一段**。</p>
            <div class="sd-row">
                <label class="sd-field"><span>两次自动重排之间至少隔几轮（节流）</span><input name="redesign-gap" type="number" min="0" max="30" step="1"></label>
            </div>
            <div class="sd-row">
                <label class="sd-field"><span>每多少轮加一条支线</span><input name="thread-every" type="number" min="1" max="200" step="1"></label>
                <label class="sd-field"><span>每多少轮加一条插曲</span><input name="interlude-every" type="number" min="1" max="200" step="1"></label>
                <label class="sd-field"><span>一拍至少演几轮才允许换拍（<b>想慢就调大</b>；1 = 不刹车）</span><input name="min-replies" type="number" min="0" max="20" step="1"></label>
            </div>
            <p class="sd-sub">下面这三项是「不要一直生成」的总闸门：</p>
            <div class="sd-row">
                <label class="sd-field"><span>任意两次生成的最小间隔（轮）</span><input name="auto-cooldown" type="number" min="0" max="30" step="1"></label>
                <label class="sd-field"><span>上一章收尾后隔几轮才开下一章</span><input name="chapter-gap" type="number" min="0" max="30" step="1"></label>
                <label class="sd-field"><span>新章开头几轮先不插支线／插曲</span><input name="thread-warmup" type="number" min="0" max="30" step="1"></label>
            </div>
            <div class="sd-row">
                <label class="sd-field"><span>开间章前再等几轮（余波）</span><input name="interlude-gap" type="number" min="0" max="30" step="1"></label>
                <label class="sd-field"><span>一段间章最多几个日常画面</span><input name="interlude-beats" type="number" min="1" max="6" step="1"></label>
            </div>
            <p class="sd-note"><b>总开关</b>关掉后，插件不再自己调模型，但注入与变量回报照常 —— 你可以只在需要时点按钮。
            每次自动生成都是一次真实的模型调用，节奏调太密会费 token。<br>
            一轮 = 一条 AI 回复（不看墙钟）；「任意两次生成的最小间隔」跨线生效。下一次什么时候能生成，看「当前」页的导演状态。</p>
        </div>
        <div class="sd-card">
            <div class="sd-card-head"><span class="sd-card-title">注入</span></div>
            <label class="sd-switch"><input name="inject-main" type="checkbox"> 注入主线引导</label>
            <label class="sd-switch"><input name="strengthen-outline" type="checkbox"> <b>大纲遵循强化</b>（默认关闭：结构化因果约束 + 锚点证据自检）</label>
            <label class="sd-switch"><input name="inject-threads" type="checkbox"> 注入支线</label>
            <label class="sd-switch"><input name="inject-interludes" type="checkbox"> 注入插曲</label>
            <label class="sd-switch"><input name="inject-contract" type="checkbox"> 注入变量契约（落拍回报的写法）</label>
            <label class="sd-switch"><input name="ban-user-action" type="checkbox"> <b>禁止安排 {{user}} 的行为</b>（强烈建议保持开启）</label>
            <p class="sd-note">这条管的是**剧情的引擎**：开着时，注入会硬性要求正文模型把每一拍写成「谁做了什么 → 局面变成什么样」，
            绝不替 {{user}} 说话 / 做事 / 下决定，剧情靠**别人的行动、场里的事件与伏笔**往前推。
            关掉它就等于允许导演替你安排行为 —— 除了「我就想看 AI 也演我」这种玩法，一般不要关。</p>
            <div class="sd-row">
                <label class="sd-field"><span>注入深度（越小离最新一条越近）</span><input name="inject-depth" type="number" min="0" max="30" step="1"></label>
                <label class="sd-field"><span>同时在演的支线上限</span><input name="max-threads" type="number" min="0" max="5" step="1"></label>
                <label class="sd-field"><span>同时在演的插曲上限</span><input name="max-interludes" type="number" min="0" max="3" step="1"></label>
            </div>
        </div>
        <div class="sd-card">
            <div class="sd-card-head"><span class="sd-card-title">生成</span></div>
            <label class="sd-switch"><input name="story-transcript" type="checkbox"> 生成时把最近对话捎给故事神谕</label>
            <label class="sd-field"><span>附带哪一档世界书设定给神谕</span><select name="oracle-worldinfo">
                ${Object.entries(ORACLE_WORLDINFO_MODES).map(([key, item]) => `<option value="${key}">${esc(item.label)}</option>`).join('')}
            </select></label>
            <div class="sd-row">
                <label class="sd-field"><span>近期对话上限（字符；<b>0 或留空 = 不限</b>）</span><input name="transcript-limit" type="number" min="0" max="1000000" step="1000"></label>
                <label class="sd-field"><span>世界书上限（字符；<b>0 = 不限</b>）</span><input name="worldinfo-limit" type="number" min="0" max="1000000" step="1000"></label>
                <label class="sd-field"><span>本插件那本书上限（字符；<b>0 = 不限</b>）</span><input name="ownbook-limit" type="number" min="0" max="1000000" step="1000"></label>
            </div>
            <p class="sd-note">这三栏只管“太长要不要砍”，<b>填 0 或留空就是一点都不砍</b>——模型窗口够大就留着不用管；
            砍的时候对话是<b>砍最早的楼层</b>（最近的几楼永远完整），世界书是保留首尾、挖中间。</p>
            <div class="sd-row"><button type="button" class="sd-btn sd-restore-legacy-caps" title="把这三栏填回 0.60.2 及以前的那套：对话 12000 / 世界书 40000 / 自家书 24000 —— 觉得现在塞进去的东西太多、模型开始啰嗦时用这个">恢复旧版上限（12000 / 40000 / 24000）</button></div>
            <label class="sd-switch"><input name="auto-epic" type="checkbox"> <b>自动定篇章</b>（先有一部完整的大故事，再开第一章）</label>
            <label class="sd-switch"><input name="audit-epic" type="checkbox"> <b>每章演完后检查一次篇章</b>（趁间章做，只判断、默认不改；一部一次/章）</label>
            <label class="sd-field"><span>一个篇章写几章（1~12；写满这一部就收尾、换新的一部）</span><input name="chapters-per-epic" type="number" min="1" max="12" step="1" value="${esc(String(chaptersPerEpic()))}"></label>
            <label class="sd-field" title="废弃篇章=没演完就被换掉的（重新生成章纲、手动换一部）。它们只作为「下一次别写成一样」的提醒留在防重复名单里，过上面这几轮就自动清掉。只有**演义完了**（章表写满）的篇章才会长期归档，在「篇章」页可见。"><span>废弃篇章的防重复记录留几轮（默认 5）</span><input name="discarded-epic-rounds" type="number" min="0" max="30" step="1"></label>
            <p class="sd-note">章数决定这一部多大：4 章左右最稳（太短撑不起大高潮，太长会松散）。定篇章花一次调用。<br>
            <b>篇章不会自己变</b>：只有正文模型**在同一章里累计三次**报「当前主线不合适」，或者你在「篇章」页手动点，才会改到它。</p>
            <label class="sd-field"><span>世界书档位（影响这本世界书在酒馆里的注入）</span><select name="book-mode">
                ${Object.entries(BOOK_MODES).map(([key, item]) => `<option value="${key}">${esc(item.label)}</option>`).join('')}
            </select></label>
            <label class="sd-switch"><input name="auto-install-book" type="checkbox"> 缺失时自动安装自带世界书</label>
            <label class="sd-switch"><input name="auto-update-book" type="checkbox"> <b>内容有更新时自动重装</b>（按版本标记比对；<b>不留本地备份</b>）</label>
            <p class="sd-note">规则与变量契约都在自带世界书里，我们改了它就会升版本号 —— 开着这项就不用每次手点「安装／重装」。
            **不再留备份**：回退见「关于」页。</p>
            <label class="sd-switch"><input name="auto-mount-book" type="checkbox"> 安装后挂到全局世界书</label>
            <label class="sd-switch"><input name="book-unmount-on-off" type="checkbox"> <b>关总开关时顺手摘掉全局挂载</b>（开回来时自动挂回去）</label>
            <p class="sd-note">世界书是**酒馆**在注入的，不归插件管：总开关关掉后，那本契约还会每轮塞「你会收到幕后演出计划」，
            模型于是在等一份不会来的计划。开着这项就在关掉时一并摘掉 —— 只摘**我们挂的那一次**，
            你本来没挂、或你自己摘的，开回来时不会擅自挂上。</p>
            <div class="sd-row">
                <button type="button" class="sd-btn sd-install-book">安装／重装自带世界书</button>
                <button type="button" class="sd-btn sd-mount-book">挂载到全局世界书</button>
                <button type="button" class="sd-btn sd-refresh-book">刷新列表</button>
            </div>
            <p class="sd-note"><b>老存档的字段名</b>：0.21.1 之前长线那一句在变量里叫「总纲」，现在叫「篇章」。
            插件会自动迁移（两个存放位置都过一遍）；要是变量面板上还写着「总纲」，点一下右下角这个按钮。</p>
            <div class="sd-row"><button type="button" class="sd-btn sd-migrate-keys">把老字段名「总纲」改成「篇章」</button></div>
            <div class="sd-card" style="margin-top:8px">
                <div class="sd-card-head"><span class="sd-card-title">故事神谕兼容性</span></div>
                <p class="sd-note sd-oracle-compat"></p>
                <div class="sd-row"><button type="button" class="sd-btn sd-check-oracle">重新探测</button></div>
            </div>
            <p class="sd-note">面板按钮与自动生成走的是 <code>StoryOracleAPI.run()</code>——<b>裸模型调用、不会自带上下文</b>，所以插件自己把世界书、近期对话与当前变量拼给它。要让它自己读设定，就在神谕窗口用「故事导演」模式聊。</p>
        </div>
        <div class="sd-card sd-critic-cfg">
            <div class="sd-card-head">
                <span class="sd-card-title">审稿与重写（独立审稿连接）</span>
                <span class="sd-chip sd-critic-chip">${esc(typeof describeCriticApiConfig === 'function' ? describeCriticApiConfig(s.criticApi) : '复用故事神谕')}</span>
            </div>
            <p class="sd-note">点击面板上的「🔍 审稿并重写」，或在任意要求弹窗里勾选「生成后先审稿」时，先由审稿模型按「通用审校内核 + 层级规则 + 微澜/绯慕专项核验」出具修改意见单并弹出确认框，由你删改确认后再执行重写。留空即复用「故事神谕」，也可换用逻辑更强的独立审稿模型。</p>
            <label class="sd-switch"><input name="review-after-default" type="checkbox"> 所有要求弹窗<b>默认勾选</b>「生成后先审稿再落盘」</label>
            <label class="sd-field"><span>审稿模型来源</span><select name="critic-mode">
                ${Object.entries(typeof CRITIC_API_MODES === 'object' ? CRITIC_API_MODES : { oracle: '复用故事神谕（默认）' }).map(([key, label]) => `<option value="${esc(key)}">${esc(label)}</option>`).join('')}
            </select></label>
            <div class="sd-critic-profile-box"${s.criticApi?.mode === 'connection_profile' ? '' : ' hidden'}>
                <label class="sd-field"><span>选择酒馆连接配置（Connection Profile）</span>
                    <div class="sd-row">
                        <select name="critic-profile"></select>
                        <button type="button" class="sd-btn sd-critic-refresh-profiles">刷新列表</button>
                    </div>
                </label>
            </div>
            <div class="sd-critic-custom-box"${s.criticApi?.mode === 'custom_openai' ? '' : ' hidden'}>
                <label class="sd-field"><span>API Base URL（OpenAI 兼容，例：<code>https://api.example.com/v1</code>）</span><input name="critic-url" placeholder="https://api.example.com/v1"></label>
                <label class="sd-field"><span>API Key</span><input name="critic-key" type="password" autocomplete="off" placeholder="sk-..."></label>
                <label class="sd-field"><span>模型名称</span>
                    <div class="sd-row">
                        <input name="critic-model" list="sd-critic-models" placeholder="gpt-4.1 / claude-sonnet-4 / deepseek-reasoner">
                        <datalist id="sd-critic-models"></datalist>
                        <button type="button" class="sd-btn sd-critic-fetch-models">拉取模型</button>
                    </div>
                </label>
                <div class="sd-row">
                    <label class="sd-field"><span>推理强度（reasoning_effort，可留空）</span><input name="critic-effort" placeholder="low / medium / high"></label>
                    <label class="sd-switch"><input name="critic-stream" type="checkbox"> 启用流式接收</label>
                </div>
            </div>
            <div class="sd-row">
                <label class="sd-field"><span>温度（留空＝默认 0.4）</span><input name="critic-temp" type="number" min="0" max="2" step="0.1" placeholder="默认 0.4"></label>
                <label class="sd-field"><span>最大输出 tokens</span><input name="critic-max-tokens" type="number" min="512" max="32768" step="256"></label>
                <label class="sd-field"><span>超时（秒）</span><input name="critic-timeout" type="number" min="10" max="600" step="10"></label>
            </div>
            <div class="sd-row">
                <button type="button" class="sd-btn sd-critic-test">测试审稿连接</button>
                <span class="sd-note sd-critic-test-out"></span>
            </div>
            <details class="sd-fold">
                <summary>查看 / 微调「通用审稿核心提示词」（留空＝使用内置魔改版）</summary>
                <div class="sd-fold-body">
                    <p class="sd-note">默认内容已融合 <code>Auto-Rewrite-Studio</code> 的全维审校准则（反 OOC / 反标签化 / 反媚主角 / 反事先排练 / 保留亮点与做减法 / 心理与互动真实度）。下方输入框仅控制通用核心；各层级的粒度豁免规则与「微澜/绯慕」动态核验条款会自动叠加。</p>
                    <textarea name="critic-system-prompt" rows="12" placeholder="留空即使用内置默认审稿核心提示词"></textarea>
                    <div class="sd-row">
                        <button type="button" class="sd-btn sd-critic-fill-default">填入内置默认全文以便修改</button>
                        <button type="button" class="sd-btn sd-critic-reset-prompt">恢复默认（清空自定义）</button>
                    </div>
                </div>
            </details>
        </div>
        <div class="sd-card">
            <div class="sd-card-head"><span class="sd-card-title">外观</span></div>
            <label class="sd-switch"><input name="show-bubble" type="checkbox"> 显示悬浮窗入口</label>
            <p class="sd-note">关闭后隐藏悬浮球，仍可从扩展菜单中的「故事导演」打开面板。</p>
            <div class="sd-row">
                <label class="sd-field"><span>悬浮球大小（px）</span><input name="bubble-size" type="number" min="28" max="120" step="1"></label>
                <label class="sd-field"><span>自定义图标（留空＝自带）</span><input name="bubble-icon" placeholder="https://… 或 icon.svg"></label>
            </div>
            <div class="sd-row"><button type="button" class="sd-btn sd-reset-bubble">把悬浮球放回默认位置</button></div>
            <p class="sd-note">球被拖到屏幕外 / 换了窗口大小后看不见了，就点上面这颗。</p>
        </div>`;

    const bind = (name, key, kind = 'check') => {
        const node = host.querySelector(t(name));
        if (!node) return;
        if (kind === 'check') node.checked = !!s[key];
        else node.value = s[key];
        node.addEventListener(kind === 'check' ? 'change' : (node.tagName === 'SELECT' ? 'change' : 'input'), () => {
            // ★ 总开关**只有一条实现**（见 setMaster）：面板顶上的 ⏻ 与这里的勾是同一个开关，
            //   连「顺手摘挂世界书」也必须一起走，否则两条路的行为会不一致。
            if (key === 'autoDirector') { setMaster(node.checked); return; }
            if (kind === 'check') s[key] = node.checked;
            else if (node.type === 'number') s[key] = Number(node.value);
            else s[key] = node.value;
            if (key === 'strengthenOutline' && !node.checked) {
                s.run.outlineReceipt = null;
                s.run.outlineHold = '';
            }
            save();
            syncMainInjection();
            if (key === 'showBubble' || key === 'bubbleSize' || key === 'bubbleIcon') ensureBubble();
        });
    };
    const globalBox = host.querySelector(t('global-story'));
    if (globalBox) {
        globalBox.checked = !!s.globalStory;
        globalBox.addEventListener('change', () => {
            const want = globalBox.checked;
            void setGlobalStoryMode(want).then((ok) => {
                if (!ok) globalBox.checked = !!settings().globalStory;
            });
        });
    }
    host.querySelector('.sd-import-slice')?.addEventListener('click', () => { void openSliceImportDialog(); });
    host.querySelector('.sd-export-json')?.addEventListener('click', () => { void openStoryJsonExportDialog(); });
    host.querySelector('.sd-import-json')?.addEventListener('click', () => { void openStoryJsonImportDialog(); });
    bind('auto-director', 'autoDirector');
    bind('auto-beat', 'autoBeat');
    bind('auto-chapter', 'autoChapter');
    bind('auto-thread', 'autoThread');
    bind('auto-interlude', 'autoInterlude');
    bind('auto-interlude-chapter', 'autoInterludeChapter');
    bind('interlude-gap', 'interludeGap', 'value');
    bind('interlude-beats', 'interludeBeats', 'value');
    bind('auto-redesign', 'autoRedesign');
    bind('redesign-gap', 'redesignGap', 'value');
    bind('thread-every', 'threadEvery', 'value');
    bind('interlude-every', 'interludeEvery', 'value');
    bind('min-replies', 'minReplies', 'value');
    bind('auto-cooldown', 'autoCooldown', 'value');
    bind('chapter-gap', 'chapterGap', 'value');
    bind('thread-warmup', 'threadWarmup', 'value');
    bind('inject-main', 'injectMain');
    bind('strengthen-outline', 'strengthenOutline');
    bind('inject-threads', 'injectThreads');
    bind('inject-interludes', 'injectInterludes');
    bind('inject-contract', 'injectContract');
    bind('ban-user-action', 'banUserAction');
    bind('inject-depth', 'injectDepth', 'value');
    bind('max-threads', 'maxThreads', 'value');
    bind('max-interludes', 'maxInterludes', 'value');
    bind('story-transcript', 'storyTranscript');
    bind('auto-epic', 'autoEpic');
    host.querySelector('[name="chapters-per-epic"]')?.addEventListener('change', (event) => {
        s.chaptersPerEpic = Math.max(1, Math.min(12, Math.round(toNumber(event.target.value, 4))));
        save();
        render();
    });
    bind('discarded-epic-rounds', 'discardedEpicKeepRounds', 'value');
    bind('audit-epic', 'auditEpic');
    bind('transcript-limit', 'transcriptLimit', 'value');
    bind('worldinfo-limit', 'worldInfoLimit', 'value');
    bind('ownbook-limit', 'ownBookLimit', 'value');
    // ★ 0.63.1：一键回到 0.60.2 及以前那套上下文上限（他觉得"塞太多、模型变啰嗦"时用）
    host.querySelector('.sd-restore-legacy-caps')?.addEventListener('click', () => {
        const box = settings();
        box.transcriptLimit = 12000;
        box.worldInfoLimit = 40000;
        box.ownBookLimit = 24000;
        save();
        render();
        toast('已恢复旧版上限：对话 12000 / 世界书 40000 / 自家书 24000 字符。', 'success');
    });
    bind('auto-install-book', 'autoInstallBook');
    bind('auto-update-book', 'autoUpdateBook');
    bind('auto-mount-book', 'autoMountBook');
    bind('book-unmount-on-off', 'bookUnmountOnOff');
    bind('show-bubble', 'showBubble');
    bind('bubble-size', 'bubbleSize', 'value');
    host.querySelector('.sd-reset-bubble')?.addEventListener('click', () => { resetBubblePosition(); });
    bind('bubble-icon', 'bubbleIcon', 'value');

    const wf = host.querySelector(t('oracle-worldinfo'));
    if (wf) {
        wf.value = ORACLE_WORLDINFO_MODES[s.oracleWorldInfo] ? s.oracleWorldInfo : 'char';
        wf.addEventListener('change', () => { s.oracleWorldInfo = wf.value; save(); });
    }
    const bm = host.querySelector(t('book-mode'));
    if (bm) {
        bm.value = BOOK_MODES[s.bookMode] ? s.bookMode : 'full';
        bm.addEventListener('change', () => { s.bookMode = bm.value; save(); void applyBookMode(); });
    }
    host.querySelector('.sd-install-book')?.addEventListener('click', () => {
        // 手动点 = 明确的重装意图：不管版本标记，直接把自带那份写回去（0.37.0 起不留备份）
        void installBundledWorldbook({ notify: true, mount: settings().autoMountBook, ifMissing: false });
    });
    host.querySelector('.sd-mount-book')?.addEventListener('click', () => {
        setGlobalBook(PLUGIN_WORLD, true);
        toast('已把世界书「' + PLUGIN_WORLD + '」挂到全局世界书。', 'success');
        render();
    });
    host.querySelector('.sd-migrate-keys')?.addEventListener('click', () => {
        void migrateLegacyKeysBothScopes({ notify: true });
    });
    const compatNode = host.querySelector('.sd-oracle-compat');
    if (compatNode) {
        const report = oracleCompatReport();
        compatNode.textContent = report.fatal
            ? `⚠ 不能工作：${report.missing.join('；')}`
            : (report.ok ? '✓ 接口齐全（run / context / 全部可选能力都在）' : `可用，但缺：${report.missing.join('；')}`);
    }
    host.querySelector('.sd-check-oracle')?.addEventListener('click', () => {
        const report = oracleCompatReport();
        toast(report.ok ? '故事神谕的接口齐全。' : (report.fatal ? '故事神谕的接口不可用，详见面板说明。' : '可用，但缺少部分可选能力。'), report.fatal ? 'error' : (report.ok ? 'success' : 'warning'));
        render();
    });
    host.querySelector('.sd-refresh-book')?.addEventListener('click', () => { void updateWorldInfoList().then(() => { render(); toast('世界书列表已刷新。', 'info'); }); });

    // ★ 0.74.0：独立审稿连接与通用审稿核心提示词绑定
    bind('review-after-default', 'reviewAfterGenerateDefault');
    if (typeof normalizeCriticApiConfig !== 'function') return;
    const criticCfg = normalizeCriticApiConfig(s.criticApi);
    s.criticApi = criticCfg;
    const criticChip = host.querySelector('.sd-critic-chip');
    const criticModeEl = host.querySelector(t('critic-mode'));
    const criticProfileBox = host.querySelector('.sd-critic-profile-box');
    const criticCustomBox = host.querySelector('.sd-critic-custom-box');
    const criticProfileEl = host.querySelector(t('critic-profile'));
    const criticUrlEl = host.querySelector(t('critic-url'));
    const criticKeyEl = host.querySelector(t('critic-key'));
    const criticModelEl = host.querySelector(t('critic-model'));
    const criticEffortEl = host.querySelector(t('critic-effort'));
    const criticStreamEl = host.querySelector(t('critic-stream'));
    const criticTempEl = host.querySelector(t('critic-temp'));
    const criticMaxTokEl = host.querySelector(t('critic-max-tokens'));
    const criticTimeoutEl = host.querySelector(t('critic-timeout'));
    const criticSysEl = host.querySelector(t('critic-system-prompt'));
    const criticTestOut = host.querySelector('.sd-critic-test-out');
    const syncCriticMeta = () => {
        s.criticApi = normalizeCriticApiConfig(s.criticApi);
        save();
        if (criticChip) criticChip.textContent = describeCriticApiConfig(s.criticApi);
        if (criticProfileBox) criticProfileBox.hidden = s.criticApi.mode !== 'connection_profile';
        if (criticCustomBox) criticCustomBox.hidden = s.criticApi.mode !== 'custom_openai';
    };
    const fillCriticProfiles = () => {
        if (!criticProfileEl) return;
        const profiles = listConnectionProfiles();
        const opts = ['<option value="">（请选择一条连接配置）</option>']
            .concat(profiles.map((p) => `<option value="${esc(p.id)}">${esc(p.name)}${p.model ? ` · ${esc(p.model)}` : ''}</option>`));
        criticProfileEl.innerHTML = opts.join('');
        criticProfileEl.value = s.criticApi.profileId || '';
    };
    fillCriticProfiles();
    if (criticModeEl) {
        criticModeEl.value = criticCfg.mode;
        criticModeEl.addEventListener('change', () => { s.criticApi.mode = criticModeEl.value; syncCriticMeta(); });
    }
    criticProfileEl?.addEventListener('change', () => { s.criticApi.profileId = criticProfileEl.value; syncCriticMeta(); });
    host.querySelector('.sd-critic-refresh-profiles')?.addEventListener('click', () => {
        fillCriticProfiles();
        syncCriticMeta();
        toast('已刷新酒馆连接配置列表。', 'info');
    });
    if (criticUrlEl) {
        criticUrlEl.value = criticCfg.customApi.url;
        criticUrlEl.addEventListener('input', () => { s.criticApi.customApi.url = criticUrlEl.value.trim(); syncCriticMeta(); });
    }
    if (criticKeyEl) {
        criticKeyEl.value = criticCfg.customApi.key;
        criticKeyEl.addEventListener('input', () => { s.criticApi.customApi.key = criticKeyEl.value.trim(); syncCriticMeta(); });
    }
    if (criticModelEl) {
        criticModelEl.value = criticCfg.customApi.model;
        criticModelEl.addEventListener('input', () => { s.criticApi.customApi.model = criticModelEl.value.trim(); syncCriticMeta(); });
    }
    if (criticEffortEl) {
        criticEffortEl.value = criticCfg.customApi.reasoningEffort;
        criticEffortEl.addEventListener('input', () => { s.criticApi.customApi.reasoningEffort = criticEffortEl.value.trim(); syncCriticMeta(); });
    }
    if (criticStreamEl) {
        criticStreamEl.checked = criticCfg.customApi.stream;
        criticStreamEl.addEventListener('change', () => { s.criticApi.customApi.stream = criticStreamEl.checked; syncCriticMeta(); });
    }
    if (criticTempEl) {
        criticTempEl.value = criticCfg.temperature === '' ? '' : String(criticCfg.temperature);
        criticTempEl.addEventListener('input', () => { s.criticApi.temperature = criticTempEl.value; syncCriticMeta(); });
    }
    if (criticMaxTokEl) {
        criticMaxTokEl.value = String(criticCfg.maxTokens);
        criticMaxTokEl.addEventListener('change', () => { s.criticApi.maxTokens = Number(criticMaxTokEl.value); syncCriticMeta(); });
    }
    if (criticTimeoutEl) {
        criticTimeoutEl.value = String(criticCfg.timeoutSec);
        criticTimeoutEl.addEventListener('change', () => { s.criticApi.timeoutSec = Number(criticTimeoutEl.value); syncCriticMeta(); });
    }
    if (criticSysEl) {
        criticSysEl.value = criticCfg.customSystemPrompt;
        criticSysEl.addEventListener('input', () => { s.criticApi.customSystemPrompt = criticSysEl.value; syncCriticMeta(); });
    }
    host.querySelector('.sd-critic-fill-default')?.addEventListener('click', () => {
        if (!criticSysEl) return;
        criticSysEl.value = DEFAULT_DIRECTOR_CRITIC_CORE;
        s.criticApi.customSystemPrompt = DEFAULT_DIRECTOR_CRITIC_CORE;
        syncCriticMeta();
        toast('已填入内置默认审稿核心提示词，可以直接修改。', 'info');
    });
    host.querySelector('.sd-critic-reset-prompt')?.addEventListener('click', () => {
        if (criticSysEl) criticSysEl.value = '';
        s.criticApi.customSystemPrompt = '';
        syncCriticMeta();
        toast('已清空自定义，恢复使用内置默认审稿提示词。', 'success');
    });
    host.querySelector('.sd-critic-fetch-models')?.addEventListener('click', async () => {
        const listEl = host.querySelector('#sd-critic-models');
        if (criticTestOut) criticTestOut.textContent = '正在拉取模型列表…';
        try {
            const models = await fetchCriticCustomModels({
                url: s.criticApi.customApi.url,
                key: s.criticApi.customApi.key,
            });
            if (listEl) listEl.innerHTML = models.map((id) => `<option value="${esc(id)}"></option>`).join('');
            if (criticTestOut) criticTestOut.textContent = `✓ 已拉取 ${models.length} 个模型（在上方输入框下拉选择）`;
            toast(`已拉取 ${models.length} 个可用模型。`, 'success');
        } catch (err) {
            const msg = String(err?.message || err || '未知错误');
            if (criticTestOut) criticTestOut.textContent = `✗ ${msg}`;
            toast(`拉取模型失败：${msg}`, 'warning');
        }
    });
    host.querySelector('.sd-critic-test')?.addEventListener('click', async () => {
        if (criticTestOut) criticTestOut.textContent = '正在测试连接…';
        try {
            const res = await testCriticConnection(s.criticApi, { oracleApi });
            const sec = (res.elapsedMs / 1000).toFixed(1);
            if (criticTestOut) criticTestOut.textContent = `✓ 连通（${sec}s）：${res.preview}`;
            toast(`审稿连接测试成功（${sec}s）。`, 'success');
        } catch (err) {
            const msg = String(err?.message || err || '未知错误');
            if (criticTestOut) criticTestOut.textContent = `✗ ${msg}`;
            toast(`审稿连接测试失败：${msg}`, 'error');
        }
    });
}

/** 世界书档位：full 全开 / lite 关掉写作纪律 / vars 只留变量契约。 */
async function applyBookMode() {
    const s = settings();
    const mode = BOOK_MODES[s.bookMode] ? s.bookMode : 'full';
    try {
        const book = await loadWorldInfo(PLUGIN_WORLD);
        if (!book?.entries) return 'missing';
        let changed = false;
        for (const entry of Object.values(book.entries)) {
            if (!entry || typeof entry !== 'object') continue;
            const comment = String(entry.comment ?? '').trim();
            const want = mode === 'full' ? true
                : mode === 'lite' ? !/纪律|写作/.test(comment)
                    : /变量|契约/.test(comment);
            if (entry.disable === !want) continue;
            entry.disable = !want;
            entry.enabled = want;
            changed = true;
        }
        if (changed) await saveWorldInfo(PLUGIN_WORLD, book, true);
        return 'ok';
    } catch (error) {
        console.debug('[故事导演] 设置世界书档位失败', error);
        return 'failed';
    }
}

function renderTabs() {
    if (!panel) return;
    const s = settings();
    // 0.27.3：旧存档可能还记着已删除的「间章」页签，统一回到主线页；间章内容会在这里替换主线。
    if (s.tab === 'interlude') {
        s.tab = 'main';
        save();
    }
    if (s.onlyCoop && !['coop', 'set', 'about'].includes(s.tab)) s.tab = 'coop';
    panel.querySelectorAll('.sd-tab').forEach((button) => {
        button.hidden = s.onlyCoop && !['coop', 'set', 'about'].includes(button.dataset.tab);
        button.classList.toggle('is-active', button.dataset.tab === s.tab);
    });
    panel.querySelectorAll('.sd-page').forEach((page) => {
        page.hidden = page.dataset.tab !== s.tab;
    });
    if (s.tab === 'now') renderNowTab();
    if (s.tab === 'epic') renderEpicTab();
    if (s.tab === 'main') renderMainTab();
    if (s.tab === 'side') renderSideTab();
    if (s.tab === 'set') renderSetTab();
    if (s.tab === 'about') renderAboutTab();
}

/**
 * ★ **总开关**（0.24.0）：一键让插件停止「自己调模型」。
 *
 * 为什么要有它：插件是**全局**的 —— 切到别的聊天它照样会按自己的判断动手。用户报的
 * 「一切到别的聊天先生了个总纲，造成不必要的浪费」就是这么来的。
 * 「设定」页里其实一直有「自动导演」这个总闸，但它藏在最深处，面板上连个一眼可见的入口都没有，
 * 等发现烧钱了再去翻设置已经晚了。
 *
 * 语义（与 `DEFAULT.autoDirector` 一致）：**关 = 只手动生成与采用**，
 * 插件不自己定篇章 / 开章 / 换拍 / 补支线 / 补插曲 / 审查重排；
 * **注入照常**（那不需要调模型，关掉反而会让正文模型失去引导）。
 *
 * ⚠ 与它配套的是「就位基准」（`run.armedAt`）：从关拨到开时会**重新就位** ——
 *   否则在一个已经聊了几百楼的聊天里打开它，第一轮心跳就会立刻烧一次生成。
 */
function toggleMaster(force) {
    setMaster(force === undefined ? !settings().autoDirector : !!force);
}

/**
 * 总开关的**唯一实现**（面板顶上的 ⏻ 与「设定」页那个勾都走它）：
 * 改字段 → 重新就位 → 顺手摘挂世界书 → 存盘 → 同步注入 → 重画。
 */
function setMaster(want, { notify = true } = {}) {
    const s = settings();
    const next = !!want;
    if (!!s.autoDirector === next) return false;
    s.autoDirector = next;
    // ★ 拨到「开」＝**重新就位**（见 run.armedAt）：否则在一个已经聊了几百轮的聊天里
    //   打开它，第一轮心跳就会立刻烧一次生成。
    if (next && !s.onlyCoop) armNow(s.run);
    // ★ 0.27.7：关掉时顺手把自带世界书从全局挂载里摘掉，开回来时再挂回去（用户提的）。
    const bookNote = syncBookWithMaster(next);
    save();
    syncMainInjection();
    render();
    if (notify) {
        toast(next
            ? (s.onlyCoop ? `总开关已打开：允许自动 Coop，剧情导演仍暂停。${bookNote}` : `总开关已打开：插件会自己推进剧情（定篇章 / 开章 / 换拍 / 支线 / 插曲）。${bookNote}`)
            : `总开关已关闭：不再自己调模型（不再花钱）；注入与手动按钮照常。${bookNote}`,
        next ? 'success' : 'info');
    }
    return true;
}

/**
 * ★ 总开关 ↔ 自带世界书的全局挂载（0.27.7，用户提的）。
 *
 * 用户的原话：「再点那个关插件的总开关后，会自动取消世界书的全局挂载，开启再自动挂回来」。
 *
 * 为什么这件事非做不可：**世界书是酒馆在注入的，不归插件管**。
 * 插件停了，那本契约还挂在全局、每一轮都往上下文里塞「你会收到故事导演的幕后演出计划」——
 * 于是关掉之后聊天反而更别扭：模型在等一份永远不会来的计划。
 *
 * ⚠ 「开回来时挂回去」只做**我们摘掉的那一次**（`bookMountedBySwitch` 记账）：
 *   本来就没挂（用户不需要它）或用户自己摘的，都不该被我们偷偷挂上。
 *
 * @returns {string} 给 toast 补的一句说明（没动世界书时是空串）
 */
function syncBookWithMaster(on) {
    const s = settings();
    if (s.bookUnmountOnOff === false) return '';       // 用户把这条自动行为关了
    try {
        if (!on) {
            if (!isGlobalBookEnabled(PLUGIN_WORLD)) { s.bookMountedBySwitch = false; return ''; }
            setGlobalBook(PLUGIN_WORLD, false);
            s.bookMountedBySwitch = true;
            console.info(`[故事导演] 总开关关闭：顺手把世界书「${PLUGIN_WORLD}」从全局挂载摘掉了（开回来时会挂回）。`);
            return `世界书「${PLUGIN_WORLD}」已从全局挂载摘掉（开回来会自动挂上）。`;
        }
        if (!s.bookMountedBySwitch) return '';          // 不是我们摘的 → 不擅自挂
        setGlobalBook(PLUGIN_WORLD, true);
        s.bookMountedBySwitch = false;
        console.info(`[故事导演] 总开关打开：把世界书「${PLUGIN_WORLD}」挂回全局。`);
        return `世界书「${PLUGIN_WORLD}」已挂回全局。`;
    } catch (error) {
        console.debug('[故事导演] 随总开关摘挂世界书失败', error);
        return '';
    }
}

/**
 * 「正在生成」那一条（0.27.6，用户提的）。
 *
 * 为什么放在**总开关那一条**里：它是 sticky、且切到哪个页签都在 —— 生成可能要几十秒，
 * 用户切到别的页去填个设定，回来还得能一眼看见「它还在跑」，并且随时能掐掉。
 *
 * 显示三件事：**在生成什么**（篇章检查 / 下一章 / 间章…）、**已等了多少秒**（会自己走，
 * 否则静止的文字看着像卡死）、以及流式时**已收到多少字**（真的在动）。
 */
function renderBusyBar() {
    const host = panel?.querySelector('.sd-busybar');
    if (!host) return;
    if (!storyGenerating) {
        host.hidden = true;
        host.innerHTML = '';
        return;
    }
    const secs = Math.max(0, Math.round((Date.now() - (genStartedAt || Date.now())) / 1000));
    const chars = genChars > 0 ? `<span class="sd-busy-meta">· 已收 ${genChars} 字</span>` : '';
    host.hidden = false;
    host.innerHTML = `
        <span class="sd-busy-spin" aria-hidden="true"></span>
        <span class="sd-busy-text">正在生成<b>${esc(genLabel || '剧情')}</b>…</span>
        <span class="sd-busy-meta">${secs}s</span>
        ${chars}
        <button type="button" class="sd-btn sd-busy-stop" title="掐断这次模型请求（已经发出的请求会被中止，不等它跑完）">中断</button>`;
    host.querySelector('.sd-busy-stop')?.addEventListener('click', (event) => {
        event.preventDefault();
        event.stopPropagation();
        abortGenerate();
    });
}

/** 画总开关那一条（在面板最上面，切到哪个页都看得见）。 */
function renderPower() {
    const host = panel?.querySelector('.sd-powerbar');
    if (!host) return;
    const on = !!settings().autoDirector;
    host.classList.toggle('is-off', !on);
    host.innerHTML = `
        <button type="button" class="sd-power" aria-pressed="${on ? 'true' : 'false'}"
            title="${on ? '点一下 = 关掉总开关：插件不再自己调模型' : (settings().onlyCoop ? '点一下 = 允许自动 Coop' : '点一下 = 打开总开关：插件会自己推进剧情')}">
            <span class="sd-power-dot">⏻</span>
            <span class="sd-power-label">总开关 · ${on ? '开' : '关'}</span>
        </button>
        <span class="sd-power-hint">${settings().onlyCoop
            ? (on ? '独立 Coop：允许自动 Coop；剧情导演暂停。' : '独立 Coop：自动调用已暂停，手动 Coop 仍可使用。')
            : (on ? '它正在自己推进：定篇章 / 开章 / 换拍 / 支线 / 插曲。' : '已关：不会自己调模型，注入与手动按钮照常。')}</span>`;
    const coopToggle = panel.querySelector('.sd-only-coop');
    if (coopToggle) coopToggle.checked = !!settings().onlyCoop;
    host.querySelector('.sd-power')?.addEventListener('click', () => { toggleMaster(); });
    renderBusyBar();
}

function render() {
    if (!panel) return;
    renderPower();
    renderTabs();
}

// 阶段十三：面板操作

async function saveMainFromForm() {
    const host = panel?.querySelector('.sd-main-tab');
    if (!host) return;
    const beats = splitBeats(host.querySelector('[name="main-beats"]')?.value || '');
    const anchorText = host.querySelector('[name="main-anchors"]')?.value || '';
    const anchors = anchorsOf({ [MAIN_ANCHORS]: anchorText });
    if (anchorText.trim() && (!anchors.length || anchors.length !== beats.length || anchors.some((anchor) => !anchor))) {
        toast('剧情锚点须与拍逐条对应、数量相同；也可清空锚点，沿用每拍内容。', 'warning');
        return;
    }
    const current = mainState();
    const before = beatsOf(current);
    const beforeAnchors = anchorsOf(current);
    if (settings().strengthenOutline === true) {
        const issue = anchors.map(outlineAnchorIssue).find(Boolean);
        if (issue) toast(issue, 'warning');
    }
    const fields = {
        [MAIN_TITLE]: String(host.querySelector('[name="main-title"]')?.value || '').trim(),
        [MAIN_ARC]: String(host.querySelector('[name="main-arc"]')?.value || '').trim(),
        [MAIN_GOAL]: String(host.querySelector('[name="main-goal"]')?.value || '').trim(),
        [MAIN_SCOPE]: String(host.querySelector('[name="main-scope"]')?.value || '').trim(),
        // 清空输入框也要真的写进去（以前「空文本不写」会让旧拍留在库里，还顺手把游标倒回第 1 拍 → 整章重演）
        [MAIN_BEATS]: beats,
        [MAIN_ANCHORS]: anchors,
    };
    // 拍列表变了（条数或内容）＝换了一份演出计划，拍进度回到第 1 拍
    const changed = beats.length !== before.length || beats.some((text, index) => text !== before[index]);
    const anchorChanged = anchors.length !== beforeAnchors.length
        || anchors.some((text, index) => text !== beforeAnchors[index]);
    if (changed) {
        fields[KEY_BEAT] = 1;
        fields[KEY_BEAT_DONE] = false;
        fields[KEY_CHAPTER_DONE] = false;
        fields[KEY_READY] = false;
        // ★ 0.51.0 / 0.52.0：拍表换了，整张细分表作废（它拆的是旧那几拍）。
        fields[SUBDIV] = null;
        fields[SUBDIV_TABLE] = null;
    }
    await patchMain(fields);
    if (changed) {
        const rt = settings().run;
        rt.focusBeat = 1;
        markBeatTurn(rt);
        rt.closedChapter = '';
    }
    if (changed || anchorChanged) {
        const rt = settings().run;
        rt.outlineReceipt = null;
        rt.outlineHold = '';
        save();
    }
    syncMainInjection();
    render();
    toast(beats.length ? `这一章已保存（${beats.length} 拍${changed ? '，拍进度已回到第 1 拍' : ''}）。` : '这一章的拍列表已清空。', 'success');
}

/** 手动推进一拍（正文模型忘了写回报时的纠偏）。 */
async function manualAdvanceBeat() {
    const main = mainState();
    const beats = beatsOf(main);
    if (!beats.length) { toast('还没有拍列表。', 'warning'); return; }
    const beat = currentBeat(main);
    if (beat > beats.length) { toast('本章的拍已经全部演过了。', 'info'); return; }
    // ★ 0.51.0：在细分里，「推进一拍」= 推进**一格**；最后一格推完，这一拍照常算落地。
    const subdiv = subdivActive(main);
    if (subdiv) {
        const nextSub = subdivAdvance(subdiv);
        if (nextSub && !nextSub.finished) {
            await writeSubdivEntry(beat, {
                title: nextSub.title,
                items: nextSub.items,
                current: nextSub.current,
            });
            const rt0 = settings().run;
            markBeatTurn(rt0);
            rt0.focusBeatSince = aiMessageCount();
            rt0.focusStale = '';
            rt0.landedHold = '';
            save();
            syncMainInjection();
            render();
            toast(`第 ${beat} 拍：已切到第 ${nextSub.current}/${nextSub.items.length} 段。`, 'success');
            return;
        }
        await landMainBeat({ count: aiMessageCount(), total: beats.length, beat });
        return;
    }
    await patchMain({ [KEY_BEAT]: beat + 1, [KEY_BEAT_DONE]: false, [SUBDIV]: null, [SUBDIV_TABLE]: subdivTableRaw((() => { const t = subdivTable(mainState()); delete t[beat]; return t; })()) });
    const rt = settings().run;
    rt.focusBeat = beat + 1;
    markBeatTurn(rt);
    rt.outlineReceipt = null;
    rt.outlineHold = '';
    save();
    syncMainInjection();
    render();
    toast(beat + 1 > beats.length
        ? `第 ${beat} 拍已推进，本章 ${beats.length} 拍已全部演完（可点「设计下一章」或「本章收尾」开启下一章）。`
        : `已切到第 ${beat + 1} 拍（共 ${beats.length} 拍）。`, 'success');
}

/**
 * ★ 0.51.0：结束细分 —— 不细了，把这一拍直接算落地，回本章下一拍。
 * （给「拆了发现不需要 / 想直接过」的情形；剩下的格丢弃。）
 */
async function endSubdivNow() {
    const main = mainState();
    if (!subdivActive(main)) { toast('现在没有在细分。', 'info'); return; }
    const beats = beatsOf(main);
    const beat = currentBeat(main);
    await landMainBeat({ count: aiMessageCount(), total: beats.length, beat });
}

/** 本章收尾：把整章标成演完，等自动换章或手动点「设计下一章」。 */
async function finishChapter() {
    const main = mainState();
    const beats = beatsOf(main);
    await patchMain({ [KEY_BEAT]: beats.length + 1, [KEY_CHAPTER_DONE]: true, [KEY_READY]: true, [SUBDIV]: null, [SUBDIV_TABLE]: null });
    const s = settings();
    s.run.outlineReceipt = null;
    s.run.outlineHold = '';
    // ★ 0.70.2：手动点「本章收尾」时立刻记史并推进篇章进度（rememberChapter 幂等，不会与后续导演心跳重复 +1），
    //   避免 evaluateDirector 因忙锁 / 时钟 / 开关等原因提前返回导致篇章进度不动。
    if (await rememberChapter(main)) archiveFinishedEpic();
    save();
    const advance = s.autoDirector && s.autoChapter;
    if (advance) {
        // 手动收尾立即交给导演，closedChapter 交给正常收尾流程在生成成功后钉死。
        s.run.closedChapter = '';
        s.run.aftermathAt = 0;
    } else {
        s.run.closedChapter = `主线:${String(unwrap(main[MAIN_TITLE]) ?? '').trim()}`;
    }
    save();
    syncMainInjection();
    render();
    toast(advance ? '本章已标记为收尾，正在交给故事神谕衔接下一幕。' : '本章已收尾并记入章节史；可手动设计下一章。', 'success');
    if (advance) await evaluateDirector();
}

/**
 * 「只重排剩下的拍」弹窗：已演过的拍不动，只重写剩下的。
 * 跟「重新生成本章」同款的要求（可钉住）+ 朱批（只这一次）。
 */
async function openRemainingReplanDialog() {
    const s = settings();
    syncChapterPin();
    const main = mainState();
    const beats = beatsOf(main);
    const beat = currentBeat(main);
    if (!beats.length) { void openChapterDialog({ regenerate: false }); return; }
    if (beat > beats.length) {
        toast('这一章的拍已经全部演过了——点「设计下一章」，或先用「重新生成本章」整章重写。', 'info');
        return;
    }
    const played = Math.max(0, beat - 1);
    const remainingTarget = remainingBeatBudget(played, s.beatTarget);
    const pinnedChapter = String(s.run.chapterPin || '').trim();
    const pinnedChapterStyle = normalizeStyleFlags(s.run.chapterStylePin);
    const hasPinnedChapter = Boolean(pinnedChapter || hasStyleFlags(pinnedChapterStyle));
    const body = document.createElement('div');
    body.className = 'sd-chapter-form';
    body.innerHTML = `
        <p class="sd-dialog-note">
            <b>只重排剩下的拍</b>：已经演过的前 ${played} 拍不动，按每章目标 ${s.beatTarget} 拍重排剩余内容（目标剩余 ${remainingTarget} 拍）。这里写的只影响这次重排。
        </p>
        ${formatPinnedBanner(pinnedChapter, pinnedChapterStyle, '每轮都会带上')}
        <label class="sd-dialog-field">
            <span>你对重排剩下的拍的要求 / 倾向<b>（留空 = 让它自己按当前处境判断）</b></span>
            <textarea data-field="ask" rows="6" placeholder="例如：&#10;· 剩下的拍少写打斗，多写试探和人情&#10;· 后半段别一上来就摊牌，慢慢来">${esc(pinnedChapter)}</textarea>
        </label>
        ${renderStyleFlavorControls(pinnedChapterStyle, 'chapter')}
        ${renderReviewOptionControl()}
        ${renderAutoSubdivOptionControl(false)}
        <label class="sd-dialog-field">
            <span>朱批 —— 原计划的剩余拍<b>哪里不行</b><b>（只这一次生效；不写 = 没批过）</b></span>
            <textarea data-field="critique" rows="3" placeholder="例如：&#10;· 剩的拍太快，第 3 拍就摊牌了&#10;· 地点接不上刚才的现场&#10;· 全是打斗，我要的是人情和试探"></textarea>
        </label>
        <p class="sd-dialog-hint">${pinHint('包括只重排剩下的拍、审查打回重排')}换章后自动失效。<br>${CRITIQUE_HINT}</p>
    `;
    bindStyleFlavorControls(body, 'chapter');
    const picked = await storyDialog({
        title: '只重排剩下的拍',
        body,
        actions: [
            { label: '取消', result: null, kind: 'cancel' },
            { label: '留空，让它自己判断', result: { go: true, blank: true }, emit: true },
            ...(hasPinnedChapter ? [{ label: '清掉钉住的要求', result: { go: false, clear: true } }] : []),
            { label: '按这些要求生成（只这一次）', result: { go: true, submit: true }, emit: true },
            { label: '记住它，每轮都带上', result: { go: true, submit: true, pin: true }, kind: 'ok', emit: true },
        ],
    });
    if (!picked) return;
    if (picked.clear) { clearPin('chapter'); toast('已清掉钉住的章节要求。', 'info'); render(); return; }
    if (!picked.go) return;
    const ask = picked.blank ? '' : (String(picked.ask || '').trim() || String(picked.fields?.ask || '').trim());
    const style = readStyleFlagsFromFields(picked.fields);
    const reviewAfter = readReviewFlagFromFields(picked.fields);
    const autoSubdiv = readAutoSubdivFlagFromFields(picked.fields);
    const critique = String(picked.fields?.critique || '').trim();
    if (picked.pin) {
        if (ask || hasStyleFlags(style)) { pinAsk({ task: 'chapter', ask, style }); toast('已记住这一章的要求 —— 以后重生成都会带上它。', 'success'); }
        else { clearPin('chapter'); }
    }
    await regenerateRemainingBeats({ ask, critique, style, reviewAfter, autoSubdiv });
    return;
}

/** 只重排剩下的拍（已演过的不动）。 */
async function regenerateRemainingBeats({ ask = '', critique = '', style = undefined, reviewAfter = false, autoSubdiv = false } = {}) {
    const main = mainState();
    const beats = beatsOf(main);
    const beat = currentBeat(main);
    if (!beats.length) { void generateChapter({ quiet: false, force: true, style, reviewAfter, autoSubdiv }); return; }
    if (beat > beats.length) {
        toast('这一章的拍已经全部演过了——点「设计下一章」，或先用「重新生成本章」整章重写。', 'info');
        return;
    }
    const played = Math.max(0, beat - 1);
    const tail = beats.slice(played);
    const budget = remainingBeatBudget(played, settings().beatTarget);
    const minGoal = Math.max(1, budget - 1);
    const pinned = String(settings().run.chapterPin || '').trim();
    const askText = ask && ask !== pinned ? `用户对这次局部重排的要求（最高优先，与原篇章或原章定位冲突时以它为准）：\n${ask}` : '';
    const userText = [
        askText,
        '这是一次**局部重排**，只重写剩下的拍：',
        `已经演过的 ${played} 拍（不要重演、不要推翻它们造成的既成事实）：${beats.slice(0, played).map((text, index) => `${index + 1}. ${text}`).join('；') || '（无）'}`,
        `需要重排的剩余内容（原计划，仅作参考）：${tail.map((text, index) => `${played + index + 1}. ${text}`).join('；') || '（无）'}`,
        `请按现在的处境与用户要求重新设计，并且**只给剩余的拍**（目标 ${budget} 拍${budget > 1 ? `，确不宜续排或停在重大危机路口时最多允许少 1 拍即 ${minGoal}~${budget} 拍` : ''}，不要超过 ${budget} 拍）。`,
        '章标题 / 分卷 / 范围 / 章目标 通常照原样给回（可以微调措辞；若用户要求或朱批明确调整了本章走向，也可随之调整）。',
    ].filter(Boolean).join('\n');
    await generateChapter({ quiet: false, regenerate: true, userText, force: true, keep: played, critique: critiqueText(critique, 'chapter'), style, reviewAfter, autoSubdiv, autoSubdivAsk: userAskText(ask, 'chapter') });
}

async function clearStory() {
    if (!window.confirm('清空这个故事的主线、支线与插曲？故事状态会被重置（角色卡自己的变量不受影响）。')) return;
    await patchMain({ ...emptyMain() });
    const s = settings();
    s.chapters = {};
    s.story = {};                    // 计划整个清掉（0.26.0 起它住在插件里）
    s.run = JSON.parse(JSON.stringify(DEFAULT.run));
    s.run.chatId = chatKey();
    const slotKey = activeSliceKey(s);
    if (slotKey && isPlainObject(s.chats)) {
        s.chats[slotKey] = { run: s.run, chapters: s.chapters, story: s.story };
    }
    save();
    // MVU 那边只留 token 骨架：把它也复位，免得模型看到上一局留下的「本拍已落」
    const api = mvu();
    const d = mvuData();
    if (api?.replaceMvuData && isPlainObject(d?.stat_data)) {
        d.stat_data[NS] = {};
        try { await writeMvu(d); } catch { /* ignore */ }
    }
    await pushTokens();
    failedKeys.clear();
    syncMainInjection();
    render();
    toast('这个故事已经清空。', 'success');
}

/**
 * 「立刻开篇」：把手动按钮该有的权力给足 —— 清掉退回 / 待办 / 冷却，
 * 需要就当场定篇章，然后开第一章。用于「等不及了」和「调试为什么不开篇」。
 */
async function forceOpenStory() {
    const s = settings();
    const origin = chatKey();
    if (typeof oracleApi()?.run !== 'function') {
        toast('读不到「故事神谕」的模型连接 —— 先确认故事神谕已安装并启用。', 'error');
        return;
    }
    if (!mvu()?.getMvuData) { toast('MVU 没加载。', 'error'); return; }
    const blocked = generationBlockReason('下一章');
    if (blocked) { toast(blocked, 'info'); return; }
    const rt = s.run;
    rt.epicTries = 0;
    rt.lastGenerateAt = 0;
    rt.aftermathAt = 0;
    rt.closedChapter = '';
    clearPending(`epic:${chatKey()}`);
    clearFailed(`epic:${chatKey()}`);
    clearFailed(`chapter:${chatKey()}:new`);
    save();
    const epic = epicOf(rootOf());
    if (s.autoEpic && !epicStarted(epic)) {
        toast('先定篇章…');
        const pending = generateEpic({ quiet: false, force: true, mode: 'establish', entry: completedMainTitles(rootOf()).length });
        const owner = genId;
        const ok = await pending;
        if (chatKey() !== origin || genId !== owner || justAborted()) return;
        // ⚠ `justAborted()` 只用来「压掉失败提示 / 不再往下走」，**绝不能当进门闸** ——
        //   用户掐掉之后立刻再点一次「立刻开篇」是完全正常的操作（探针抓到过这个 bug）。
        if (!ok) {
            if (justAborted()) return;
            toast('篇章没做成 —— 但可以照样开章（它只是配料）。', 'warning');
        }
    }
    if (epicStarted(epicOf(rootOf()))) {
        const owner = genId;
        await patchMain({ [MAIN_CLOSED]: false }, {});
        if (chatKey() !== origin || genId !== owner) return;
    }
    // ★ 0.27.3：「立刻开篇」是**从第一拍开始**的入口，同样必须整章重来（别继承上一章的拍号）。
    let chapterBlocked = false;
    const pending = generateChapter({ quiet: false, force: true, restart: true, onBlocked: () => { chapterBlocked = true; } });
    const owner = genId;
    const opened = await pending;
    if (chatKey() !== origin || genId !== owner) return;
    if (!opened && justAborted()) return;   // 用户中断：不记失败、不弹错
    if (!opened && chapterBlocked) return;  // 等待其他任务：已显示占用原因，不记成开章失败
    noteAttempt(opened, opened ? '' : '请查看前一条具体提示或控制台日志');
    if (!opened) toast('开篇未完成，请查看前一条具体提示。详细原因可在控制台筛选 [故事导演] 查看。', 'error');
    syncMainInjection();
    if (!panel?.hidden) render();
}

/**
 * 把老存档的旧字段名改掉。
 *   · `史诗.总纲`   → `史诗.篇章`    （0.21.1）
 *   · `史诗.走向`   → `史诗.章内容`  （0.22.0：阶段思维 → 章表）
 *   · 清掉已废弃的 `史诗.当前进程` / `史诗.赌注`
 *
 * 0.26.0 起计划住在**插件里**（`story`），所以真正要修的是那一份；
 * MVU 那边顺手也过一遍（老版本留下的计划字段可能还赖在变量里，清干净免得模型看到过期货）。
 *
 * @returns {Promise<{story: object|null, message: object|null, chat: object|null, changed: boolean}>}
 */
async function migrateLegacyKeysBothScopes(options = {}) {
    if (settings().onlyCoop) return;
    namespaceOperations++;
    try { return await migrateLegacyKeysBothScopesImpl(options); } finally { namespaceOperations--; }
}

async function migrateLegacyKeysBothScopesImpl({ notify = false } = {}) {
    const api = mvu();
    const report = { story: null, message: null, chat: null, pace: null, changed: false };
    // ③′ 换拍节奏的迁移，**一个版本标记只做一步**（顺序执行、绝不互相打架）。
    //
    //   历史：0.26.1 默认 1→2、0.27.2 又 2→3，两步都是「把更早的默认值提上去」。
    //   0.27.12 把结论推翻了（硬刹车是治症状，病根是拍太大），默认回到 1 ——
    //   于是**那两步的净效果等于零**，整段作废；这里只留一步「把我们自己设的那个 3 收回来」。
    //
    //   ⚠ 踩过一次（探针抓到的）：把两代迁移都留下、各自更新同一个标记，
    //   结果第一代每次都会把 minReplies 改回 3、第二代再改回 1 ——
    //   `changed` 永远为真、每轮都写盘、日志刷屏。
    {
        const s = settings();
        if (s.paceFixedVersion !== '0.27.12') {
            const from = Math.round(toNumber(s.minReplies, 1));
            // 只回退**我们上次自己设的那个 3**：用户手动调成 4 / 5（想要刹车）的一律不动。
            if (from === 3) {
                s.minReplies = 1;
                report.pace = { from, to: 1 };
                report.changed = true;
                console.info('[故事导演] 换拍不再硬等：最小间隔回到 1 轮（一拍演完就进下一拍；想慢去设定页调大）。');
            }
            s.paceFixed = true;
            s.paceFixedVersion = '0.27.12';
            save();
        }
    }
    // ③″ ★ 0.34.0：基调从两条扩到三条 —— 老的「奇幻 / 异世界 · 冒险史诗」折到「大事件为主」。
    //     `life`（日常）**键名没变**（只改了措辞与 label），所以它不用迁移。
    //     这一步是**幂等**的（改完就不再有 'epic'），所以不需要版本标记。
    {
        const s = settings();
        if (s.tone === 'epic') {
            s.tone = 'event';
            report.tone = { from: 'epic', to: 'event' };
            report.changed = true;
            save();
            console.info('[故事导演] 基调「冒险史诗」已折到新三档里的「大事件为主」。');
        }
    }
    // ① 插件侧的计划（真正在用的那一份）
    try {
        const r = migrateEpicKeys(storyNs());
        report.story = r;
        if (r.changed) { save(); report.changed = true; }
    } catch (error) {
        console.debug('[故事导演] 迁移插件侧字段名失败', error);
    }
    // ② MVU 里可能残留的老字段（0.26.0 之前的存档）
    if (typeof api?.getMvuData === 'function' && typeof api?.replaceMvuData === 'function') {
        for (const [label, opts] of [['message', { type: 'message', message_id: 'latest' }], ['chat', { type: 'chat' }]]) {
            try {
                const d = api.getMvuData(opts);
                const ns = d?.stat_data?.[NS];
                if (!isPlainObject(ns)) continue;
                const r = migrateEpicKeys(ns);
                if (!r.changed) { report[label] = r; continue; }
                await api.replaceMvuData(d, opts);
                report[label] = r;
                report.changed = true;
            } catch (error) {
                console.debug(`[故事导演] 迁移「${label}」作用域的字段名失败`, error);
            }
        }
    }
    if (report.changed) {
        syncMainInjection();
        if (panel && !panel.hidden) render();
    }
    if (notify) {
        const done = Object.entries(report)
            .filter(([k, v]) => !['changed'].includes(k) && v?.changed)
            .map(([k, v]) => `${k === 'message' ? '当前楼层' : k === 'chat' ? '聊天级' : '插件里'}${v.renamed ? '（总纲 → 篇章）' : '（清掉旧键）'}`);
        toast(done.length
            ? `老字段名已迁移：${done.join('；')}。`
            : '没有需要迁移的旧字段 —— 已经是「篇章」了。', done.length ? 'success' : 'info');
        console.info('[故事导演] 字段名迁移结果', report);
    }
    return report;
}

/**
 * 排查用入口：`window.__storyDirector.why()` 会告诉你**现在为什么还没有开篇 / 卡在哪**。
 * 只读，不改任何状态 —— 面版里的说明与它是同一份逻辑。
 * `migrate()` 是唯一的写操作：把老存档的 `总纲` 改成 `篇章`（两个存放位置都过一遍）。
 */
function exposeDiagnostics() {
    try {
        window.__storyDirector = {
            version: () => VERSION,
            why: () => firstChapterBlocker(),
            oracle: () => oracleCompatReport(),
            forceOpen: () => forceOpenStory(),   // 排查用：立刻走一遍「定篇章 + 开章」全路径
            // ★ 0.41.3：手动回退一拍（面板「退回一拍」按钮走的就是它；也方便排查与探针驱动）
            rewindBeat: () => manualRewindBeat(),
            rewindInterlude: () => manualRewindInterludeBeat(),
            migrate: () => migrateLegacyKeysBothScopes({ notify: true }),   // 老存档字段名迁移（见 0.21.1/0.21.2）
            // ★ 0.27.6：中断这次生成（面板上那个「中断」按钮走的就是它）+ 查一下现在在生成什么。
            abort: () => { abortGenerate(); return true; },
            generating: () => ({ 生成中: storyGenerating, 在生成什么: genLabel, 已等秒数: genStartedAt ? Math.round((Date.now() - genStartedAt) / 1000) : 0, 已收字数: genChars, 支持中断: typeof genCtl?.abort === 'function' }),
            // ★ 0.27.7：总开关（面板 ⏻ 与设定页那个勾是同一个）。排查「世界书为什么被摘了」用它。
            master: (want) => setMaster(!!want),
            // ★ 0.27.9：走一遍「重新定篇章（换一部）」那条真实路径（面板按钮调的就是它）。
            //   排查 / 回归用：能看出「旧的这一部是被归档了，还是只当废弃提醒」。
            rebuildEpic: () => generateEpic({ quiet: false, force: true, mode: 'establish', entry: 0 }),
            epics: () => ({
                当前这一部: String(unwrap((settings().story?.[EPIC] || {})[EP.title]) ?? ''),
                演义完了: epicFinished(epicOf(rootOf())),
                名单: (Array.isArray(settings().run.retiredEpics) ? settings().run.retiredEpics : [])
                    .map((x) => ({ 标题: x?.title, 理由: x?.why, 条数: Array.isArray(x?.chapters) ? x.chapters.length : 0, 记于第几轮: x?.atCount })),
            }),
            book: () => ({
                已全局挂载: isGlobalBookEnabled(PLUGIN_WORLD),
                是我们随总开关摘的: !!settings().bookMountedBySwitch,
                随总开关摘挂: settings().bookUnmountOnOff !== false,
            }),
            // ★ 0.32.0：导出文本（不弹窗，直接拿字符串，方便对着看格式）；以及「清空篇章与主线」。
            log: () => storyLogMarkdown(),
            // ★ 0.32.1：上一次为什么失败（kind/上游/退避多久）。
            lastError: () => settings().run.lastError || null,
            clearPlan: () => clearStoryPlan({ quiet: true }),
            epicKeys: () => {
                const box = epicOf(rootOf()) ?? {};
                return { 内存里读到的键: Object.keys(box), 说明: '「篇章」是新名字；「总纲」是旧名字（只读兼容用，不该再出现在变量里）' };
            },
            state: () => {
                const main = mainState();
                const chapter = interludeChapterOf(rootOf());
                return {
                    mode: currentMode(),
                    拍数: beatsOf(main).length,
                    当前拍: currentBeat(main),
                    章名: String(unwrap(main[MAIN_TITLE]) ?? '').trim(),
                    章目标达成: truthy(main[KEY_CHAPTER_DONE]),
                    可进下一章: truthy(main[KEY_READY]),
                    已收尾: truthy(main[MAIN_CLOSED]),
                    间章进行中: truthy(chapter[IL.active]),
                    // ★ 0.27.10：面板上那个「当前画面 N / M」的数字就是从这两个来的
                    //   （排查「明明演到后面了、面板还停在第 1 个」用它）。
                    间章画面: interludeBeat(chapter),
                    间章素材数: interludeBeatsOf(chapter).length,
                    // ⚠ 这两个键改动名之后**不能再叫同一个名字**（同名会互相覆盖）：
                    //   史诗的**名字** vs 史诗**校准到第几章**，分开写清。
                    篇章名: epicStarted(epicOf(rootOf())) ? String(unwrap(epicOf(rootOf())[EP.title]) ?? '') : '',
                    这一部共几章: epicChapterCount(epicOf(rootOf())),
                    这一部已写几章: epicChapter(epicOf(rootOf())),
                    这一部写完没有: epicFinished(epicOf(rootOf())),
                    大高潮: epicClimax(epicOf(rootOf())),
                    // ★ 0.26.0：计划住在插件里（`story`），MVU 只留 token —— 这里把两边都摊开。
                    //   「插件的」出现 有没有:false，说明这一局还没内容（会从 MVU 搬，或重新定）。
                    插件里的剧情状态: {
                        有没有: nsHasState(settings().story),
                        篇章名: String(unwrap((settings().story?.[EPIC] || {})[EP.title]) ?? ''),
                        拍数: beatsOf(mainOf({ [NS]: settings().story || {} })).length,
                    },
                    MVU里的token: Object.fromEntries(TOKEN_PUSH.map((p) => [p, getPath({ [NS]: mvuData()?.stat_data?.[NS] || {} }, `${NS}.${p}`)])),
                    // ★ 0.27.0：给正文模型的自由裁量权 + 篇章检查，都在这儿看得见。
                    待补的铺垫: settings().run.setupNote || '',
                    上一轮的微调回执: settings().run.beatNote || '',
                    // ★ 0.38.4：正文模型最近一次**自检原文**（它到底判断了没，看这格）
                    本轮自检: settings().run.reviewThinking || '',
                    // ★ 0.38.8：上一次生成失败时神谕的原始回复（不需要开控制台就能贴出来）
                    上次原始回复: settings().run.lastRawReply || null,
                    篇章检查: settings().run.lastAudit || null,
                    定篇章已试: Math.round(toNumber(settings().run.epicTries, 0)),
                    // ★ 审查升级梯的记账（用户报「大纲自己变了」时，先看这三个数）：
                    //   同一章累计 3 次「不合适」才会去改篇章，而且**同一章最多改一次**。
                    审查: {
                        这一章的身份: currentChapterId(),
                        这一章收到的不合适次数: Math.round(toNumber(settings().run.reviewStrikes, 0)),
                        这一章已经改过篇章: settings().run.epicRewroteFor === currentChapterId(),
                        需要几次才改篇章: STRIKES_BEFORE_EPIC,
                        两次重排至少隔几轮: Math.round(toNumber(settings().redesignGap, 3)),
                    },
                    AI回复数: aiMessageCount(),
                    生成中: storyGenerating,
                    在跑: [...pendingGenerates],
                    退避中: [...failedKeys.entries()].map(([k, v]) => ({
                        谁: k,
                        还剩秒: Math.max(0, Math.round((Math.round(toNumber(v?.ms, 0)) - (Date.now() - Math.round(toNumber(v?.at, 0)))) / 1000)),
                        窗口秒: Math.round(toNumber(v?.ms, 0) / 1000),
                        上游的锅: Math.round(toNumber(v?.ms, 0)) >= PROVIDER_RETRY_BACKOFF,
                    })),
                    档位: { 自动导演: settings().autoDirector, 自动定篇章: settings().autoEpic, 自动换章: settings().autoChapter, 基调: settings().tone, 全局共享: !!settings().globalStory },
                    存储槽位: settings().chatSliceKey || '',
                    变量回填: landingByExtraModel() ? '额外模型解析' : '随正文输出',
                    opSeen: !!settings().run.opSeen,
                    lastLandedTurn: settings().run.lastLandedTurn ?? null,
                };
            },
        };
    } catch (error) { console.debug('[故事导演] 暴露诊断入口失败', error); }
}

/** 手动推进间章的一个日常画面。 */
/**
 * ★ 0.41.3（用户提的）：**退回一拍**。
 *
 * 什么时候用：这一拍演歪了 / 演早了 / 想重来一遍，但不想整章重写 ——
 * 以前只能「手动推进」（往前走），退回去得靠删楼（`syncBeatBackOnRollback` 走的是那条）。
 * 现在给一个手动入口：拍号 -1，并把「已落 / 章目标达成 / 可进下一章」一起清掉，
 * 让这一拍重新进入「没演」的状态。
 *
 * 三条纪律：
 *   · **不越过第 1 拍**：再往前就是上一章，那是另一台机器（「重新生成本章」/ 篇章页）；
 *   · **刹车重新计时**（`beatAt = 现在`）：不然刚退回去，下一轮心跳又按旧的「已落」推上来；
 *   · **不动`已收尾`**：那一格表示「主线正收着（交给间章了）」，退一拍不该把幕搅乱。
 */
async function manualRewindBeat() {
    const main = mainState();
    const beats = beatsOf(main);
    if (!beats.length) { toast('还没有拍列表。', 'warning'); return; }
    // ★ 0.51.0：在细分里，「退回一拍」= 退回**上一格**；已经在第 1 格就往回退父拍。
    const subdiv = subdivActive(main);
    if (subdiv && subdiv.current > 1) {
        const back = Math.max(1, subdiv.current - 1);
        // ★ 0.56.0：写进**细分表**（以前写的是 0.51 的老字段 `细分`，表里那份不会被覆盖 → 退回一段点了没反应）。
        await writeSubdivEntry(subdiv.beat, {
            title: subdiv.title,
            plan: subdiv.plan,
            items: subdiv.items,
            current: back,
        });
        await patchMain({ [KEY_BEAT_DONE]: false });
        const rt0 = settings().run;
        markBeatTurn(rt0);
        rt0.focusBeatSince = aiMessageCount();
        rt0.focusStale = '';
        rt0.landedHold = '';
        save();
        syncMainInjection();
        render();
        toast(`退回第 ${back} 段（共 ${subdiv.items.length} 段）—— 这一段会重新演。`, 'success');
        return;
    }
    const beat = currentBeat(main);
    const target = Math.max(1, Math.min(beats.length, beat - 1));
    if (target === beat) {
        toast('已经在这一章第 1 拍了 —— 再往前就是上一章；要整章重来请用「重新生成本章」。', 'info');
        return;
    }
    // ★ 0.57.0：退回一拍时**保持那一拍细分的段位置**（不再重置成第 1 段）。
    //   常见场景是「这一段演砸了 / 要重生成正文」：退回来就该接着刚才那一段重演，
    //   而不是从头再来一遍（细分表本来就没删，见 landMainBeat）。
    await patchMain({ [KEY_BEAT]: target, [KEY_BEAT_DONE]: false, [KEY_CHAPTER_DONE]: false, [KEY_READY]: false, [SUBDIV]: null });
    const rt = settings().run;
    rt.focusBeat = target;
    markBeatTurn(rt);          // 退回来之后别急着又推上去
    rt.focusBeatSince = aiMessageCount();
    rt.focusStale = '';
    rt.landedHold = '';
    rt.setupNote = '';
    rt.beatNote = '';
    save();
    syncMainInjection();
    render();
    toast(`退回第 ${target} 拍（共 ${beats.length} 拍）—— 这一拍会重新演。`, 'success');
}

/** ★ 0.41.3：间章的「退回一个日常画面」（与主线那条同源，只是换了字段）。 */
async function manualRewindInterludeBeat() {
    const chapter = interludeChapterOf(rootOf());
    const beats = interludeBeatsOf(chapter);
    const beat = interludeBeat(chapter);
    if (!beats.length) { toast('这段间章还没有日常画面。', 'warning'); return; }
    const target = Math.max(1, Math.min(beats.length, beat - 1));
    if (target === beat) { toast('已经是第 1 个画面了。', 'info'); return; }
    await patchInterlude({ [IL.beat]: target, [IL.beatDone]: false, [IL.ready]: false });
    const rt = settings().run;
    rt.focusInterlude = target;
    markBeatTurn(rt);
    save();
    syncMainInjection();
    render();
    toast(`间章退回第 ${target} 个日常画面（共 ${beats.length} 个）。`, 'success');
}

async function manualAdvanceInterludeBeat() {
    const chapter = interludeChapterOf(rootOf());
    const beats = interludeBeatsOf(chapter);
    const beat = interludeBeat(chapter);
    if (!beats.length) { toast('这段间章还没有日常画面。', 'warning'); return; }
    if (beat > beats.length) { toast('素材里的日常画面都演过了 —— 点「现在回主线」吧。', 'info'); return; }
    await patchInterlude({ [IL.beat]: beat + 1, [IL.beatDone]: false });
    const rt = settings().run;
    rt.focusInterlude = beat + 1;
    markBeatTurn(rt);
    save();
    syncMainInjection();
    render();
    toast(`间章切到第 ${beat + 1} 个日常画面（共 ${beats.length} 个）。`, 'success');
}

/**
 * ★ 0.70.2：手动推进篇章进度（已写章数 +1，当前 ▶ 指向下一章）。
 * 防止手动开新章 / 异常打断导致篇章章表进度没自动跟上时兜底纠偏。
 */
async function manualAdvanceEpicChapter() {
    const epic = epicOf(rootOf());
    const chapters = epicChapters(epic);
    const total = chapters.length;
    if (!epicStarted(epic) || !total) {
        toast('还没有篇章章表，没法推进。', 'warning');
        return false;
    }
    const written = epicChapter(epic);
    if (written >= total) {
        toast(`这一部的 ${total} 章已经全部标为写完 —— 要继续写请点「重排后续 / 调整章数」或「重新定篇章（换一部）」。`, 'info');
        return false;
    }
    const next = Math.min(total, written + 1);
    await patchEpic({ [EP.chapter]: next });
    syncMainInjection();
    render();
    toast(next >= total
        ? `篇章进度已手动推进到 ${next}/${total} 章（这一部章表已全部标为写完）。`
        : `篇章进度已手动推进：已写 ${next}/${total} 章，下一章指向第 ${next + 1} 章。`, 'success');
    return true;
}

/**
 * ★ 0.70.2：手动退回篇章进度（已写章数 -1，当前 ▶ 退回上一章）。
 * 防止误推进、回退楼层或想重演上一章时无法把篇章进度退回来。
 */
async function manualRewindEpicChapter() {
    const epic = epicOf(rootOf());
    const chapters = epicChapters(epic);
    const total = chapters.length;
    if (!epicStarted(epic) || !total) {
        toast('还没有篇章章表，没法退回。', 'warning');
        return false;
    }
    const written = epicChapter(epic);
    if (written <= 0) {
        toast('已经在这一部第 1 章之前了（已写 0 章），不能再往回退。', 'info');
        return false;
    }
    const prev = Math.max(0, Math.min(total, written) - 1);
    await patchEpic({ [EP.chapter]: prev });
    unarchiveEpic(epicOf(rootOf()));
    syncMainInjection();
    render();
    toast(`篇章进度已手动退回：已写 ${prev}/${total} 章，当前指向第 ${prev + 1} 章。`, 'success');
    return true;
}

/** 「现在回主线」：立刻收掉间章；自动换章开启时接着请神谕开新章。 */
async function endInterludeNow() {
    const chapter = interludeChapterOf(rootOf());
    if (!truthy(chapter[IL.active])) { toast('现在不在间章里。', 'info'); return; }
    const s = settings();
    const rt = s.run;
    const origin = chatKey();
    const ilKey = `间章:${String(unwrap(chapter[IL.title]) ?? '').trim()}`;
    // 手动按钮不受自动节奏的冷却限制：用户说了算
    rt.lastGenerateAt = 0;
    rt.aftermathAt = aiMessageCount();
    markBeatTurn(rt, rt.aftermathAt);
    await rememberInterlude(chapter);
    await switchMode('main', { quiet: true });
    if (!s.autoChapter) {
        rt.closedChapter = ilKey;
        save();
        toast('已回到主线；自动换章已关闭，可手动设计下一章。', 'success');
        return;
    }
    toast('已回到主线，正在请故事神谕接上下一章。', 'info');
    const opened = await ensureClosingChapter({ interlude: false });
    if (chatKey() !== origin) return;
    if (opened) rt.closedChapter = ilKey;
    else {
        rt.lastGenerateAt = 0;
        if (!justAborted()) toast('已回到主线，但新章未生成；可手动设计下一章重试。', 'warning');
    }
    save();
}

/**
 * 间章界面 —— 它**住在「主线」页里**（0.27.3）：页签只剩一个「主线」，
 * 进间章时这一页整块换成间章内容，主线编辑区收起来。这样用户只有一个地方要看，
 * 也不会再误以为「间章和主线是两条在同时推进的线」。
 */
function renderInterludeTab(host = panel?.querySelector('.sd-main-tab')) {
    if (!host) return;
    const chapter = interludeChapterOf(rootOf());
    const beats = interludeBeatsOf(chapter);
    const beat = interludeBeat(chapter);
    const history = completedMainTitles(rootOf());
    const title = String(unwrap(chapter[IL.title]) ?? '').trim();
    const scene = String(unwrap(chapter[IL.scene]) ?? '').trim();
    const note = String(unwrap(chapter[IL.note]) ?? '').trim();
    const playedAll = beats.length > 0 && beat > beats.length;

    host.innerHTML = `
        <div class="sd-main-progress" aria-label="当前日常画面进度">
            <span class="sd-main-progress-label">当前画面</span>
            <strong>${beats.length ? Math.min(beat, beats.length) : '—'}</strong>
            <span class="sd-main-progress-total">/ ${beats.length || '—'}</span>
        </div>
        <div class="sd-card sd-card-main">
            <div class="sd-card-head">
                <span class="sd-card-title">间章${title ? ` · ${esc(title)}` : ''}</span>
                <span class="sd-chip is-busy">进行中</span>
            </div>
            <p class="sd-note">间章是**与主线互斥**的另一种幕：主线收尾后的间隙交给它，演日常、顺手埋伏笔。
            与主线最大的区别是**它不要求跑完** —— 下面的日常画面只是素材，谁都可以跳过；写到合适的地方就收，随时回主线。</p>
            ${scene ? `<p class="sd-sub">场合：${esc(scene)}</p>` : ''}
            <label class="sd-field"><span>标题</span><input name="il-title" value="${esc(String(unwrap(chapter[IL.title]) ?? ''))}">${fieldPromptHint('interlude_chapter_title')}</label>
            <label class="sd-field"><span>场合</span><input name="il-scene" value="${esc(String(unwrap(chapter[IL.scene]) ?? ''))}">${fieldPromptHint('interlude_chapter_scene')}</label>
            <label class="sd-field"><span>日常画面（一行一个，可写 <code>1. …</code>）</span><textarea name="il-beats" rows="5">${esc(beats.map((text, index) => `${index + 1}. ${text}`).join('\n'))}</textarea>${fieldPromptHint('interlude_chapter_beats')}</label>
            ${playedAll || note ? `<p class="sd-note">${playedAll ? '素材都演过了，可以回主线了。' : ''}${note ? `${playedAll ? '　' : ''}顺手埋的线：${esc(note)}` : ''}</p>` : ''}
            <div class="sd-row">
                <button type="button" class="sd-btn sd-save-interlude">保存这段间章</button>
                <button type="button" class="sd-btn sd-next-ilbeat">手动推进一个画面</button>
                <button type="button" class="sd-btn sd-end-interlude">现在回主线</button>
                <button type="button" class="sd-btn sd-regen-interlude" title="换一批日常素材（当前这段作废）；点开可以先写要求与朱批，再让神谕重生成">换一段间章</button>
                <button type="button" class="sd-btn sd-review-interlude" title="先由审稿编辑审一遍当前这段间章，确认修改单后再重写">🔍 审稿并重写</button>
            </div>
        </div>
        ${history.length ? `<div class="sd-card"><div class="sd-card-head"><span class="sd-card-title">走过的章</span></div><p class="sd-note">${esc(history.join(' → '))}</p></div>` : ''}`;

    host.querySelector('.sd-save-interlude')?.addEventListener('click', () => { void saveInterludeFromForm(); });
    host.querySelector('.sd-next-ilbeat')?.addEventListener('click', () => { void manualAdvanceInterludeBeat(); });
    host.querySelector('.sd-prev-ilbeat')?.addEventListener('click', () => { void manualRewindInterludeBeat(); });
    host.querySelector('.sd-end-interlude')?.addEventListener('click', () => { void endInterludeNow(); });
    host.querySelector('.sd-regen-interlude')?.addEventListener('click', () => { void openInterludeDialog({ regenerate: true }); });
    host.querySelector('.sd-review-interlude')?.addEventListener('click', () => { void reviewSavedPlan('interlude'); });
}

/** 保存间章手改（标题 / 场合 / 日常画面）。 */
async function saveInterludeFromForm() {
    const host = panel?.querySelector('.sd-main-tab');
    if (!host) return;
    const beats = splitBeats(host.querySelector('[name="il-beats"]')?.value || '');
    const before = interludeBeatsOf(interludeChapterOf(rootOf()));
    const fields = {
        [IL.title]: String(host.querySelector('[name="il-title"]')?.value || '').trim(),
        [IL.scene]: String(host.querySelector('[name="il-scene"]')?.value || '').trim(),
        [IL.beats]: beats,
    };
    const changed = beats.length !== before.length || beats.some((text, index) => text !== before[index]);
    if (changed) { fields[IL.beat] = 1; fields[IL.beatDone] = false; fields[IL.ready] = false; }
    await patchInterlude(fields);
    if (changed) {
        const rt = settings().run;
        rt.focusInterlude = 1;
        markBeatTurn(rt);
        save();
    }
    syncMainInjection();
    render();
    toast('这段间章已保存。', 'success');
}

/**
 * 「已完结的篇章（归档）」折叠块 —— 0.27.8（用户提的：归档的篇章「仅在特定页面显示」）。
 *
 * ⚠ 只列 `why === 'finished'` 的（用户提的「只归档正常演绎完的」）：
 *   被换掉 / 重新生成的废弃篇章**不进这里**，它们只在防重复名单里短命留几轮。
 *
 * 归档的篇章**不再参与提示词注入**（见 focusedStateBlock / antiRepeatBlock），
 * 想看它演过什么、大高潮落在哪、留下了哪些既成事实，就在这里看。
 * ⚠ 大高潮默认折起来并标「会剧透」——与「篇章」页其它地方同一条纪律。
 */
function archivedEpicSection() {
    const all = Array.isArray(settings().run.retiredEpics) ? settings().run.retiredEpics : [];
    const list = all.filter((item) => item?.why === 'finished');
    if (!list.length) return '';
    const items = list.slice().reverse().map((item) => {
        const title = String(item?.title ?? '').trim() || '（未命名）';
        const chapters = Array.isArray(item?.chapters) ? item.chapters : [];
        const hooks = Array.isArray(item?.hooks) ? item.hooks : [];
        const why = item?.why === 'finished' ? '演义完了' : '被换掉';        const when = (() => {
            const t = Date.parse(String(item?.at ?? ''));
            return Number.isFinite(t) ? new Date(t).toLocaleDateString() : '';
        })();
        const climax = String(item?.climax ?? '').trim();
        const ledger = String(item?.ledger ?? '').trim();
        return `<div class="sd-item">
            <div class="sd-item-head">
                <b>《${esc(title)}》</b>
                <span class="sd-chip">${esc(why)}${item?.written ? ` · 写了 ${esc(String(item.written))} 章` : ''}</span>
                ${when ? `<span class="sd-chip">${esc(when)}</span>` : ''}
            </div>
            ${ledger ? `<p class="sd-line"><b>既成事实</b>${esc(ledger)}</p>` : ''}
            ${hooks.length ? `<p class="sd-line sd-dim"><b>伏笔</b>${esc(hooks.join('；'))}</p>` : ''}
            ${(chapters.length || climax) ? `<details class="sd-fold sd-spoiler">
                <summary>章表 / 大高潮（${chapters.length} 章${climax ? ' · 大高潮已定' : ''}）· 点开看内容<b>（会剧透）</b></summary>
                <div class="sd-fold-body">
                    ${climax ? `<p class="sd-line"><b>大高潮</b>${esc(climax)}</p>` : ''}
                    <ol class="sd-beats">${chapters.map((text) => `<li class="sd-beat">${esc(String(text))}</li>`).join('')}</ol>
                </div>
            </details>` : ''}
        </div>`;
    }).join('');
    return `<details class="sd-fold">
        <summary>已完结的篇章（归档 · ${list.length} 部）</summary>
        <div class="sd-fold-body">
            <p class="sd-note">这些篇章**已经收场**，不再参与提示词注入 —— 只在这里留档（也用来让新的篇章避开它们的套路）。</p>
            ${items}
        </div>
    </details>`;
}

/**
 * ★ 0.31.0（用户提的）：**把这一部篇章 + 当前主线一起清掉，然后等它自然重新生成**。
 *
 * 与「重新定篇章（换一部）」的区别：那个会**当场**叫一次神谕，而且当前这一章还挂着；
 * 这个是把整条计划清空，交给正常节奏自己长出来 ——
 * 聊满 2 轮自动定新的一部篇章，再聊几轮自动开第一章（也可以手动点「现在定一部篇章」）。
 *
 * ⚠ 三件事**刻意不动**：
 *   · **章节史**：演过的章是既成事实，新的一部要接着它们走（清掉等于假装那些事没发生）；
 *   · **钉住的要求**（epicPin / chapterPin）：那是用户自己写的方针，替他清掉才是帮倒忙；
 *   · **接管起点 `rt.armedAt`**：重置它会让用户白等 3 轮。
 *   被清掉的那一部会记进**防重复名单**（why=replaced）—— 新的一部要知道避开什么，但**不进归档**。
 */
async function clearStoryPlan({ quiet = false } = {}) {
    const s = settings();
    const rt = s.run;
    const epic = epicOf(rootOf());
    if (epicStarted(epic)) rememberRetiredEpic(epic, { why: 'replaced' });

    await writeStory((root) => {
        if (!isPlainObject(root[NS])) root[NS] = {};
        root[NS][EPIC] = emptyEpic();
        root[NS][MAIN_SECTION] = emptyMain();
        root[NS][INTERLUDE] = emptyInterlude();
    });

    // 幕回到主线（间章已清空，currentMode() 自然就是 main），把「这一章」的运行时钉子全部撤掉
    rt.mode = 'main';
    rt.closedChapter = '';
    rt.reviewStrikes = 0;
    rt.focusBeat = 0;
    rt.focusInterlude = 0;
    rt.focusBeatSince = 0;
    rt.focusStale = false;
    rt.landedHold = false;
    rt.aftermathAt = 0;
    rt.chapterOpenedAt = 0;   // 用户主动要重来：别再按「上一章刚开」的间隔白等那几轮
    rt.epicTries = 0;         // 定篇章失败过 3 次的话，不清零就永远轮不到自动定
    rt.auditedFor = '';
    rt.lastInterlude = '';
    save();

    syncMainInjection();
    if (!panel?.hidden) render();
    console.info('[故事导演] 已清空篇章与主线，等它按正常节奏自然重新生成。');
    if (!quiet) {
        toast(s.autoEpic
            ? '已清空篇章与主线：聊满 2 轮会自动定新的一部篇章，然后再开第一章。'
            : '已清空篇章与主线：自动定篇章关着，去篇章页点「现在定一部篇章」。', 'success');
    }
    return true;
}

/** 「清空篇章与主线」的确认弹窗 —— 破坏性操作，必须问一次，并把「不动什么」写清楚。 */
async function confirmClearStoryPlan() {
    const ok = await storyDialog({
        title: '清空篇章与主线？',
        body: '<p>会删掉：<b>当前这一部的章表 / 大高潮 / 伏笔 / 既成事实</b>，以及<b>当前主线的章目标与所有拍</b>'
            + '（间章若在演，也一并收掉）。</p>'
            + '<p>不会动：<b>聊天记录</b>、<b>章节史</b>（演过的章仍然是既成事实）、<b>你钉住的要求</b>、支线与插曲。</p>'
            + `<p>之后按正常节奏自然重来：${settings().autoEpic ? '聊满 2 轮会自动定新的一部篇章' : '自动定篇章关着，要自己点「现在定一部篇章」'}，`
            + '然后才会开第一章。</p>',
        actions: [
            { label: '清空，让它自己重来', kind: 'ok', result: true },
            { label: '算了', result: false },
        ],
    });
    if (!ok) return;
    await clearStoryPlan();
}

/** ★ 0.32.0（用户提的）：把「篇章 + 主线」整理成 Markdown 记录（导出 / 复制 / 诊断都用它）。 */
function storyLogMarkdown() {
    const s = settings();
    const root = rootOf();
    const ns = isPlainObject(root?.[NS]) ? root[NS] : {};
    const box = isPlainObject(ns.章节史) ? ns.章节史 : {};
    const history = Object.keys(box)
        .filter((key) => /^\d+$/.test(key))
        .sort((a, b) => Number(a) - Number(b))
        .map((key) => box[key]);
    return renderStoryLog({
        epic: epicOf(root),
        main: mainOf(root),
        history,
        archived: Array.isArray(s.run.retiredEpics) ? s.run.retiredEpics : [],
        tone: TONES[toneOf(s.tone)]?.label || '',
        version: VERSION,
        chat: chatLabel(),
        now: new Date(),
    });
}

function sliceSummaryParts(slice) {
    if (!isPlainObject(slice)) return [];
    const story = isPlainObject(slice.story) ? slice.story : {};
    const root = { [NS]: story };
    const epic = epicOf(root);
    const main = mainOf(root);
    const beats = beatsOf(main);
    const beatNow = currentBeat(main);
    const subdiv = subdivActive(main);
    const il = interludeChapterOf(root);
    const ilBeats = interludeBeatsOf(il);
    const chapters = epicChapters(epic);
    const written = epicChapter(epic);
    const epicTitle = String(unwrap(epic[EP.title]) ?? '').trim();
    const mainTitle = String(unwrap(main[MAIN_TITLE]) ?? '').trim();
    const ilTitle = String(unwrap(il[IL.title]) ?? '').trim();
    const threads = listOf(root, '支线').length;
    const interludes = listOf(root, '插曲').length;
    const chKeys = new Set([
        ...Object.keys(isPlainObject(slice.chapters) ? slice.chapters : {}).filter((k) => /^\d+$/.test(k)),
        ...Object.keys(isPlainObject(story.章节史) ? story.章节史 : {}).filter((k) => /^\d+$/.test(k)),
    ]);
    const parts = [];
    parts.push(epicTitle ? `篇章《${epicTitle}》${chapters.length ? `（已写 ${written}/${chapters.length} 章）` : ''}` : '无篇章');
    if (interludeActive(root)) {
        const ilNow = Math.min(interludeBeat(il), Math.max(1, ilBeats.length));
        parts.push(`间章「${ilTitle || '日常'}」${ilBeats.length ? ` · 第 ${ilNow}/${ilBeats.length} 画面` : ''}`);
    } else if (mainTitle || beats.length) {
        const beatText = beats.length ? ` · 第 ${Math.min(beatNow, beats.length)}/${beats.length} 拍` : '';
        const subdivText = subdiv ? `（细分 ${Math.min(subdiv.current, subdiv.items.length)}/${subdiv.items.length} 段）` : '';
        parts.push(`主线「${mainTitle || '未命名'}」${beatText}${subdivText}`);
    } else {
        parts.push('主线未开篇');
    }
    if (threads) parts.push(`支线 ${threads} 条`);
    if (interludes) parts.push(`插曲 ${interludes} 条`);
    if (chKeys.size) parts.push(`章节史 ${chKeys.size} 章`);
    return parts;
}

/** 构造可迁移 / 可备份的故事导演主状态快照（不含绑死旧聊天的楼层计时游标）。 */
function buildStorySnapshot(slice = null, { label = '' } = {}) {
    const s = settings();
    const src = isPlainObject(slice) ? slice : { story: s.story, chapters: s.chapters, run: s.run };
    const storyCopy = isPlainObject(src.story) ? JSON.parse(JSON.stringify(src.story)) : {};
    const chaptersCopy = reconcileChapterHistory(storyCopy, src.chapters);
    const portableRun = {};
    if (isPlainObject(src.run)) {
        for (const key of PORTABLE_RUN_KEYS) {
            if (src.run[key] !== undefined) portableRun[key] = src.run[key];
        }
    }
    return JSON.parse(JSON.stringify({
        format: 'story-director-snapshot',
        schema: 1,
        version: VERSION,
        exportedAt: new Date().toISOString(),
        label: label || (s.globalStory ? '全局共享槽位' : (chatLabel() || chatKey() || '')),
        story: storyCopy,
        chapters: chaptersCopy,
        run: portableRun,
    }));
}

/** 从 JSON 对象解析出可导入的 `{ story, chapters, run }` 载荷（兼容快照格式与直接传入 story 对象）。 */
function extractSnapshotPayload(raw) {
    if (!isPlainObject(raw)) return null;
    if (isPlainObject(raw.story)) {
        return {
            story: JSON.parse(JSON.stringify(raw.story)),
            chapters: isPlainObject(raw.chapters) ? JSON.parse(JSON.stringify(raw.chapters)) : {},
            run: isPlainObject(raw.run) ? JSON.parse(JSON.stringify(raw.run)) : {},
            label: String(raw.label || '').trim(),
        };
    }
    if (isPlainObject(raw[NS])) {
        return {
            story: JSON.parse(JSON.stringify(raw[NS])),
            chapters: isPlainObject(raw[NS].章节史) ? JSON.parse(JSON.stringify(raw[NS].章节史)) : {},
            run: {},
            label: '',
        };
    }
    if (nsHasState(raw)) {
        return {
            story: JSON.parse(JSON.stringify(raw)),
            chapters: isPlainObject(raw.章节史) ? JSON.parse(JSON.stringify(raw.章节史)) : {},
            run: {},
            label: '',
        };
    }
    return null;
}

/**
 * 把一份快照（来自其他聊天 / 旧卡 / JSON 导入）写入当前生效槽位，
 * 并自动将楼层游标对齐到当前聊天，同时立即同步 MVU token 与主注入。
 */
async function applyImportedSlice(raw, { sourceLabel = '', quiet = false } = {}) {
    const payload = extractSnapshotPayload(raw);
    if (!payload) {
        if (!quiet) toast('导入失败：无法识别的故事导演数据格式。', 'error');
        return false;
    }
    const s = settings();
    const nextRun = JSON.parse(JSON.stringify(DEFAULT.run));
    for (const key of PORTABLE_RUN_KEYS) {
        if (payload.run[key] !== undefined) nextRun[key] = JSON.parse(JSON.stringify(payload.run[key]));
    }
    const nextStory = payload.story;
    migrateEpicKeys(nextStory);
    const nextChapters = reconcileChapterHistory(nextStory, payload.chapters);
    const countNow = aiMessageCount();
    rebaseStoryForCurrentChat(nextStory, countNow);
    const root = { [NS]: nextStory };
    const main = mainOf(root);
    const interlude = interludeChapterOf(root);
    rebaseRunForCurrentChat(nextRun, {
        key: chatKey(),
        count: countNow,
        main,
        interlude,
    });
    s.story = nextStory;
    s.chapters = nextChapters;
    s.run = nextRun;
    const slotKey = activeSliceKey(s) || s.chatSliceKey;
    if (slotKey) {
        if (!isPlainObject(s.chats)) s.chats = {};
        s.chats[slotKey] = { run: s.run, chapters: s.chapters, story: s.story };
        s.chatSliceKey = slotKey;
        recordSliceMeta(s, slotKey);
    }
    failedKeys.clear();
    save();
    await pushTokens();
    syncMainInjection();
    if (!panel?.hidden) render();
    if (!quiet) {
        const epicTitle = String(unwrap(epicOf(root)[EP.title]) ?? '').trim();
        const mainTitle = String(unwrap(main[MAIN_TITLE]) ?? '').trim();
        const summary = [epicTitle ? `《${epicTitle}》` : '', mainTitle ? `当前章「${mainTitle}」` : ''].filter(Boolean).join(' · ');
        const fromText = sourceLabel || payload.label;
        toast(`已导入故事导演状态${fromText ? `（来自：${fromText}）` : ''}${summary ? `：${summary}` : ''}，并已对齐当前聊天的楼层游标。`, 'success');
    }
    return true;
}

/** 列出当前已保存、包含剧情内容的全部聊天切片与全局槽位（供跨卡导入弹窗展示）。 */
function listSavedStorySlices() {
    persistChatSlice();
    const s = settings();
    const chats = isPlainObject(s.chats) ? s.chats : {};
    const metaBox = isPlainObject(s.chatMeta) ? s.chatMeta : {};
    const activeKey = activeSliceKey(s);
    const items = [];
    for (const [key, slice] of Object.entries(chats)) {
        if (!sliceHasContent(slice)) continue;
        const root = { [NS]: isPlainObject(slice.story) ? slice.story : {} };
        const epic = epicOf(root);
        const main = mainOf(root);
        const beats = beatsOf(main);
        const beatNow = currentBeat(main);
        const chapters = epicChapters(epic);
        const written = epicChapter(epic);
        const meta = isPlainObject(metaBox[key]) ? metaBox[key] : {};
        const fallbackName = key === GLOBAL_SLICE_KEY
            ? '全局共享槽位'
            : (() => {
                const [owner = '', id = ''] = String(key).split('::');
                const who = owner.startsWith('character:') ? decodeURIComponent(owner.slice('character:'.length)) : owner;
                return [who, id].filter(Boolean).join(' · ') || key;
            })();
        items.push({
            key,
            isGlobal: key === GLOBAL_SLICE_KEY,
            isCurrent: key === activeKey,
            label: meta.label || fallbackName,
            keyHint: key === GLOBAL_SLICE_KEY ? '全局共享槽位' : key,
            epicTitle: String(unwrap(epic[EP.title]) ?? '').trim(),
            epicProgress: chapters.length ? `${written}/${chapters.length} 章` : '',
            chapterTitle: String(unwrap(main[MAIN_TITLE]) ?? '').trim(),
            beatProgress: beats.length ? `第 ${Math.min(beatNow, beats.length)}/${beats.length} 拍` : '',
            threadCount: listOf(root, '支线').length,
            interludeCount: listOf(root, '插曲').length,
            summaryText: sliceSummaryParts(slice).join(' ｜ '),
            updatedAt: String(meta.updatedAt || ''),
        });
    }
    items.sort((a, b) => {
        if (a.isGlobal !== b.isGlobal) return a.isGlobal ? -1 : 1;
        return String(b.updatedAt).localeCompare(String(a.updatedAt));
    });
    return items;
}

/**
 * 切换「全局共享模式」（双模式：按聊天独立 <-> 全局共享）。
 * - 开启时：若全局槽位为空且当前聊天有内容，自动把当前聊天搬进全局槽；若两者皆有内容则询问保留哪一份；
 * - 关闭时：保留全局槽不删，切回当前聊天切片（若本聊天原本为空且全局有内容，可选择顺手复制一份到本聊天）。
 */
async function setGlobalStoryMode(want, { choice = null, quiet = false } = {}) {
    const s = store();
    ensureChatSlice(s);
    const next = !!want;
    if (!!s.globalStory === next) return true;
    const currentChat = chatKey();
    if (!isPlainObject(s.chats)) s.chats = {};
    if (s.chatSliceKey) {
        s.chats[s.chatSliceKey] = sliceFromSettings(s);
        if (sliceHasContent(s.chats[s.chatSliceKey])) recordSliceMeta(s, s.chatSliceKey);
    }

    if (next) {
        const localSlice = currentChat ? s.chats[currentChat] : null;
        const globalSlice = s.chats[GLOBAL_SLICE_KEY];
        const hasLocal = sliceHasContent(localSlice);
        const hasGlobal = sliceHasContent(globalSlice);
        let action = choice;
        if (!action) {
            if (!hasGlobal && hasLocal) {
                action = 'copy-local';
            } else if (hasGlobal && hasLocal && stableJson({ story: localSlice.story, chapters: localSlice.chapters }) !== stableJson({ story: globalSlice.story, chapters: globalSlice.chapters })) {
                const localSummary = sliceSummaryParts(localSlice).join(' ｜ ');
                const globalSummary = sliceSummaryParts(globalSlice).join(' ｜ ');
                action = await storyDialog({
                    title: '开启全局共享模式',
                    body: `<p class="sd-dialog-note">全局共享槽位与当前聊天里<b>各自都有剧情计划</b>，请选择要保留哪一份作为全局共享内容（另一份仍留在原聊天切片里，不会丢失）：</p>
                        <p class="sd-dialog-note"><b>当前聊天：</b>${esc(localSummary)}</p>
                        <p class="sd-dialog-note"><b>已有全局：</b>${esc(globalSummary)}</p>`,
                    actions: [
                        { label: '取消', result: null },
                        { label: '沿用已有的全局内容', result: 'keep-global' },
                        { label: '用当前聊天覆盖全局', kind: 'ok', result: 'copy-local' },
                    ],
                });
                if (!action) return false;
            } else {
                action = 'keep-global';
            }
        }
        if (action === 'copy-local' && hasLocal) {
            s.chats[GLOBAL_SLICE_KEY] = JSON.parse(JSON.stringify(localSlice));
            recordSliceMeta(s, GLOBAL_SLICE_KEY);
        } else if (!isPlainObject(s.chats[GLOBAL_SLICE_KEY])) {
            s.chats[GLOBAL_SLICE_KEY] = JSON.parse(JSON.stringify({ run: DEFAULT.run, chapters: {}, story: {} }));
            armNow(s.chats[GLOBAL_SLICE_KEY].run);
        }
        s.globalStory = true;
        applySliceToSettings(s, s.chats[GLOBAL_SLICE_KEY]);
        const countNow = aiMessageCount();
        s.chapters = reconcileChapterHistory(s.story, s.chapters);
        rebaseStoryForCurrentChat(s.story, countNow);
        const root = { [NS]: isPlainObject(s.story) ? s.story : {} };
        rebaseRunForCurrentChat(s.run, {
            key: currentChat,
            count: countNow,
            main: mainOf(root),
            interlude: interludeChapterOf(root),
        });
        s.chats[GLOBAL_SLICE_KEY] = { run: s.run, chapters: s.chapters, story: s.story };
        s.chatSliceKey = GLOBAL_SLICE_KEY;
        save();
        await pushTokens();
        syncMainInjection();
        if (!panel?.hidden) render();
        if (!quiet) {
            const loadedSummary = sliceSummaryParts({ story: s.story, chapters: s.chapters }).join(' ｜ ');
            toast(action === 'copy-local'
                ? `已开启全局共享，并将当前聊天全部进度设为全局内容（${loadedSummary}）。`
                : `已开启全局共享，当前已载入全局内容（${loadedSummary}）。`, 'success');
        }
        return true;
    }

    // 关闭全局共享：切回当前聊天自己的切片（全局槽位保留不动）
    const globalSlice = s.chats[GLOBAL_SLICE_KEY];
    const localSlice = currentChat ? s.chats[currentChat] : null;
    const hasGlobal = sliceHasContent(globalSlice);
    const hasLocal = sliceHasContent(localSlice);
    let action = choice;
    if (!action && hasGlobal && !hasLocal && currentChat) {
        action = await storyDialog({
            title: '关闭全局共享模式',
            body: '<p class="sd-dialog-note">当前聊天自己还没有独立的故事记录。是否把现在的全局故事状态顺手复制一份到当前聊天？</p>',
            actions: [
                { label: '取消', result: null },
                { label: '不复制（保持空）', result: 'keep-local' },
                { label: '复制一份到本聊天', kind: 'ok', result: 'copy-global' },
            ],
        });
        if (!action) return false;
    }
    s.globalStory = false;
    if (currentChat) {
        if (action === 'copy-global' && hasGlobal) {
            s.chats[currentChat] = JSON.parse(JSON.stringify(globalSlice));
            recordSliceMeta(s, currentChat);
        } else if (!isPlainObject(s.chats[currentChat])) {
            s.chats[currentChat] = JSON.parse(JSON.stringify({ run: DEFAULT.run, chapters: {}, story: {} }));
            armNow(s.chats[currentChat].run);
        }
        applySliceToSettings(s, s.chats[currentChat]);
        const countNow = aiMessageCount();
        s.chapters = reconcileChapterHistory(s.story, s.chapters);
        rebaseStoryForCurrentChat(s.story, countNow);
        const root = { [NS]: isPlainObject(s.story) ? s.story : {} };
        rebaseRunForCurrentChat(s.run, {
            key: currentChat,
            count: countNow,
            main: mainOf(root),
            interlude: interludeChapterOf(root),
        });
        s.chats[currentChat] = { run: s.run, chapters: s.chapters, story: s.story };
        s.chatSliceKey = currentChat;
    }
    save();
    await pushTokens();
    syncMainInjection();
    if (!panel?.hidden) render();
    if (!quiet) toast('已切换回「按聊天独立」模式（全局槽位数据仍保留，随时可再导入或重新开启）。', 'info');
    return true;
}

/** 弹窗：从其他聊天 / 旧角色卡 / 全局槽位一键导入到当前聊天。 */
async function openSliceImportDialog() {
    const items = listSavedStorySlices();
    const candidates = items.filter((item) => !item.isCurrent);
    if (!candidates.length) {
        toast('目前没有其他包含故事导演数据的旧聊天或全局槽位 —— 可以用「导出 / 导入状态 JSON」或先在旧卡上打开一次面板。', 'info');
        return;
    }
    const body = document.createElement('div');
    body.className = 'sd-epic-history';
    const renderList = () => {
        const nowItems = listSavedStorySlices().filter((item) => !item.isCurrent);
        if (!nowItems.length) {
            body.innerHTML = '<p class="sd-dialog-note">没有其他可导入的故事记录了。</p>';
            return;
        }
        const rows = nowItems.map((item) => {
            const when = item.updatedAt ? item.updatedAt.replace('T', ' ').slice(0, 16) : '时间未知';
            const metaParts = item.summaryText || [
                item.epicTitle ? `篇章《${item.epicTitle}》${item.epicProgress ? `（${item.epicProgress}）` : ''}` : '无篇章',
                item.chapterTitle ? `主线「${item.chapterTitle}」${item.beatProgress ? ` · ${item.beatProgress}` : ''}` : '主线未开篇',
                item.threadCount ? `支线 ${item.threadCount} 条` : '',
            ].filter(Boolean).join(' ｜ ');
            return `<div class="sd-hist-item">
                <div class="sd-hist-head">
                    <b>${esc(item.label)}</b>
                    <span class="sd-hist-meta">${esc(when)}</span>
                </div>
                <p class="sd-dialog-note" style="margin:4px 0">${esc(metaParts)}</p>
                <p class="sd-hist-meta" style="margin:0 0 6px;word-break:break-all">${esc(item.keyHint)}</p>
                <div class="sd-row">
                    <button type="button" class="sd-btn sd-btn-primary" data-import-key="${esc(item.key)}">导入到当前</button>
                    <button type="button" class="sd-btn sd-btn-danger" data-drop-key="${esc(item.key)}">删除记录</button>
                </div>
            </div>`;
        }).join('');
        body.innerHTML = `<p class="sd-dialog-note">选择要迁入的来源（会完整复制篇章、章表、大高潮、伏笔、既成事实、主线拍与细分、支线、插曲、章节史与钉住要求，并自动对齐当前聊天的楼层游标；<b>原来源记录不会被删除</b>）：</p>${rows}`;
    };
    renderList();
    body.addEventListener('click', (event) => {
        const importKey = event.target?.dataset?.importKey;
        const dropKey = event.target?.dataset?.dropKey;
        if (importKey) {
            const s = settings();
            const source = s.chats?.[importKey];
            const label = s.chatMeta?.[importKey]?.label || importKey;
            if (!source) { toast('找不到这份记录。', 'warning'); return; }
            void applyImportedSlice(source, { sourceLabel: label }).then((ok) => {
                if (ok) {
                    try { body.closest('dialog')?.close(); } catch { /* ignore */ }
                }
            });
            return;
        }
        if (dropKey) {
            const ok = typeof window.confirm === 'function'
                ? window.confirm('删除这条已保存的故事导演切片记录？删除后无法恢复（不影响当前聊天）。')
                : true;
            if (!ok) return;
            const s = settings();
            if (isPlainObject(s.chats)) delete s.chats[dropKey];
            if (isPlainObject(s.chatMeta)) delete s.chatMeta[dropKey];
            save();
            toast('已删除该条旧切片记录。', 'info');
            renderList();
        }
    });
    await storyDialog({
        title: `从旧卡 / 其他聊天导入（${candidates.length}）`,
        body,
        wide: true,
        actions: [{ label: '关闭', result: null, kind: 'ok' }],
    });
}

/** 弹窗：导出当前故事导演完整主状态为 JSON（可复制 / 下载 .json）。 */
async function openStoryJsonExportDialog() {
    const snap = buildStorySnapshot();
    const jsonText = JSON.stringify(snap, null, 2);
    const now = new Date();
    const pad = (n) => String(n).padStart(2, '0');
    const stamp = `${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}-${pad(now.getHours())}${pad(now.getMinutes())}`;

    const box = document.createElement('div');
    box.className = 'sd-log-box';
    const note = document.createElement('p');
    note.className = 'sd-dialog-note';
    note.textContent = '包含篇章、章表、大高潮、伏笔、既成事实、主线拍与细分、支线、插曲、章节史、篇章历史及钉住要求；可在更新后的角色卡或另一台设备上用「导入状态 JSON」一键恢复。';
    const area = document.createElement('textarea');
    area.className = 'sd-log-text';
    area.readOnly = true;
    area.rows = 14;
    area.spellcheck = false;
    area.value = jsonText;
    const row = document.createElement('div');
    row.className = 'sd-log-actions';

    const copy = document.createElement('button');
    copy.type = 'button';
    copy.className = 'sd-btn';
    copy.textContent = '复制 JSON';
    copy.addEventListener('click', async () => {
        try {
            await navigator.clipboard.writeText(area.value);
            toast('已复制 JSON 到剪贴板。', 'success');
        } catch {
            area.focus();
            area.select();
            toast('浏览器不让写剪贴板 —— 已经帮你选中，按 Ctrl+C 复制。', 'info');
        }
    });

    const download = document.createElement('button');
    download.type = 'button';
    download.className = 'sd-btn sd-btn-primary';
    download.textContent = '下载 .json';
    download.addEventListener('click', () => {
        const blob = new Blob([area.value], { type: 'application/json;charset=utf-8' });
        const url = URL.createObjectURL(blob);
        const link = document.createElement('a');
        link.href = url;
        link.download = `故事导演-状态备份-${stamp}.json`;
        document.body.appendChild(link);
        link.click();
        link.remove();
        setTimeout(() => URL.revokeObjectURL(url), 1000);
        toast('已导出状态 JSON。', 'success');
    });

    row.appendChild(copy);
    row.appendChild(download);
    box.appendChild(note);
    box.appendChild(area);
    box.appendChild(row);

    await storyDialog({
        title: '导出故事导演状态（JSON）',
        body: box,
        wide: true,
        actions: [{ label: '关闭', kind: 'ok', result: true }],
    });
}

/** 弹窗：从 JSON 文件或粘贴文本导入故事导演状态。 */
async function openStoryJsonImportDialog() {
    const box = document.createElement('div');
    box.className = 'sd-log-box';
    box.innerHTML = `<p class="sd-dialog-note">选择之前导出的 <code>.json</code> 备份文件，或直接粘贴 JSON 内容，导入到当前生效的${settings().globalStory ? '<b>全局共享槽位</b>' : '<b>当前聊天</b>'}（会自动对齐当前聊天的楼层游标）：</p>
        <div class="sd-row"><input type="file" class="sd-json-file" accept=".json,application/json"></div>
        <textarea class="sd-log-text" data-field="json" rows="12" spellcheck="false" placeholder="粘贴导出的 JSON 内容…"></textarea>`;
    const fileInput = box.querySelector('.sd-json-file');
    const area = box.querySelector('textarea[data-field="json"]');
    fileInput?.addEventListener('change', () => {
        const file = fileInput.files?.[0];
        if (!file) return;
        const reader = new FileReader();
        reader.onload = () => {
            if (area) area.value = String(reader.result || '');
            toast(`已读取文件「${file.name}」，点击「导入」即可生效。`, 'info');
        };
        reader.readAsText(file, 'utf-8');
    });
    const res = await storyDialog({
        title: '导入故事导演状态（JSON）',
        body: box,
        wide: true,
        actions: [
            { label: '取消', result: null },
            { label: '导入并生效', kind: 'ok', result: 'import' },
        ],
    });
    if (!res || res.action !== 'import') return false;
    const text = String(res.fields?.json ?? area?.value ?? '').trim();
    if (!text) { toast('还没有选择文件或粘贴 JSON 内容。', 'warning'); return false; }
    let parsed = null;
    try {
        parsed = JSON.parse(text);
    } catch (error) {
        toast(`JSON 格式有误：${error?.message || error}`, 'error');
        return false;
    }
    return applyImportedSlice(parsed, { sourceLabel: 'JSON 备份' });
}

/** 导出弹窗：一段只读 Markdown + 「复制 Markdown」/「下载 .md」。 */
async function exportStoryLog() {
    const text = storyLogMarkdown();
    const now = new Date();
    const pad = (n) => String(n).padStart(2, '0');
    const stamp = `${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}-${pad(now.getHours())}${pad(now.getMinutes())}`;

    const box = document.createElement('div');
    box.className = 'sd-log-box';
    const area = document.createElement('textarea');
    area.className = 'sd-log-text';
    area.readOnly = true;
    area.rows = 16;
    area.spellcheck = false;
    area.value = text;
    const row = document.createElement('div');
    row.className = 'sd-log-actions';

    const copy = document.createElement('button');
    copy.type = 'button';
    copy.className = 'sd-btn';
    copy.textContent = '复制 Markdown';
    copy.addEventListener('click', async () => {
        try {
            await navigator.clipboard.writeText(area.value);
            toast('已复制到剪贴板。', 'success');
        } catch {
            area.focus();
            area.select();
            toast('浏览器不让写剪贴板 —— 已经帮你选中，按 Ctrl+C 复制。', 'info');
        }
    });

    const download = document.createElement('button');
    download.type = 'button';
    download.className = 'sd-btn';
    download.textContent = '下载 .md';
    download.addEventListener('click', () => {
        const blob = new Blob([area.value], { type: 'text/markdown;charset=utf-8' });
        const url = URL.createObjectURL(blob);
        const link = document.createElement('a');
        link.href = url;
        link.download = `故事导演-篇章与主线-${stamp}.md`;
        document.body.appendChild(link);
        link.click();
        link.remove();
        setTimeout(() => URL.revokeObjectURL(url), 1000);
        toast('已导出 .md。', 'success');
    });

    row.appendChild(copy);
    row.appendChild(download);
    box.appendChild(area);
    box.appendChild(row);

    await storyDialog({
        title: '导出篇章与主线记录',
        body: box,
        actions: [{ label: '关闭', kind: 'ok', result: true }],
    });
}

function renderEpicTab() {
    const host = panel?.querySelector('.sd-epic-tab');
    if (!host) return;
    const s = settings();
    const epic = epicOf(rootOf());
    const started = epicStarted(epic);
    const chapters = epicChapters(epic);
    const hooks = epicHooks(epic);
    const climax = epicClimax(epic);
    const written = epicChapter(epic);
    const total = chapters.length;
    const done = epicFinished(epic);
    const mainBox = mainOf(rootOf());
    const mainLive = Boolean(String(unwrap(mainBox[MAIN_TITLE]) ?? '').trim() || beatsOf(mainBox).length);

    const marks = chapters.map((text, index) => {
        const no = index + 1;
        const kind = no <= written ? 'is-done' : (no === written + 1 ? 'is-next' : '');
        const mark = no <= written ? '✔' : (no === written + 1 ? '▶' : '·');
        return `<li class="sd-epic-item ${kind}"><span class="sd-epic-mark">${mark}</span>`
            + `<span class="sd-epic-no">第 ${no} 章</span>`
            + `<span class="sd-epic-text">${esc(text)}</span></li>`;
    }).join('');
    const progressNote = done
        ? `这一部的 ${total} 章已经全部写完 —— 下一章开始时会自动定下一部，也可以现在点「重新定篇章（换一部）」。`
        : `已写 ${written} / 共 ${total} 章　·　下一章是第 ${written + 1} 章`;

    host.innerHTML = `
        <div class="sd-card ${started ? 'sd-card-main' : ''}">
            <div class="sd-card-head">
                <span class="sd-card-title">篇章（一部完整的大故事）</span>
                <span class="sd-chip">${started ? (done ? `✔ 这一部 ${total} 章已写完` : `已写 ${written} / 共 ${total} 章`) : '还没有篇章'}</span>
                ${started ? '<button type="button" class="sd-btn sd-epic-overview" title="在一张大窗里看整部（在争什么 / 章表 / 大高潮 / 伏笔 / 既成事实 / 当前这一章）">🔍 看整部</button>' : ''}
                ${started ? `<button type="button" class="sd-btn sd-epic-history" title="每一版篇章都留着 —— 可以翻回上一版，也可以以某一版为基础再校准">🕘 历史${epicHistoryCount() ? `（${epicHistoryCount()}）` : ''}</button>` : ''}
            </div>
            <label class="sd-field"><span>基调（决定这部大故事是什么型的故事；由你选，不由模型判断）</span><select name="tone">
                ${toneOptions().map((item) => `<option value="${esc(item.value)}" ${toneOf(s.tone) === item.value ? 'selected' : ''}>${esc(item.label)}</option>`).join('')}
            </select></label>
            <p class="sd-note"><b>基调</b>是给篇章与每一章的最高优先级创作方针；换完要点一次「重新定篇章（换一部）」才生效。</p>
            ${!started ? fieldPromptDirectory('epic') : `
            <label class="sd-field"><span>标题</span><input name="epic-title" value="${esc(String(unwrap(epic[EP.title]) ?? ''))}">${fieldPromptHint('epic_title')}</label>
            <label class="sd-field"><span>篇章概述（这一部在争什么）</span><textarea name="epic-line" rows="3">${esc(String(unwrap(epic[EP.line]) ?? ''))}</textarea>${fieldPromptHint('epic_line')}</label>`}
        </div>
        ${started ? `
        <div class="sd-card">
            <div class="sd-card-head">
                <span class="sd-card-title">章表</span>
                <span class="sd-chip ${done ? 'is-ok' : ''}">${progressNote}</span>
            </div>
            ${total ? `<ol class="sd-epic-list">${marks}</ol>` : '<p class="sd-note">还没有章 —— 点「重新定篇章」或「按现在的情况重新校准」让它排一次。</p>'}
            ${total ? `<div class="sd-row">
                <button type="button" class="sd-btn sd-next-epic-chapter" title="篇章进度没自动跟上时，手动把已写章数 +1（当前指向下一章）" ${written >= total ? 'disabled' : ''}>手动推进一章</button>
                <button type="button" class="sd-btn sd-prev-epic-chapter" title="篇章进度推多 / 推早了时，手动把已写章数 -1（退回上一章）" ${written <= 0 ? 'disabled' : ''}>退回一章</button>
            </div>` : ''}
            <details class="sd-fold">
                <summary>✏️ 直接改章表（一条一行，可自由增删改章节；编号会自动重排）</summary>
                <div class="sd-fold-body">
                    <textarea name="epic-chapters" rows="${Math.max(4, total + 1)}">${esc(chapters.map((text, i) => `${i + 1}. ${text}`).join('\n'))}</textarea>${fieldPromptHint('epic_chapters')}
                </div>
            </details>
        </div>
        <div class="sd-card">
            <div class="sd-card-head"><span class="sd-card-title">线索与底线</span></div>
            <details class="sd-fold sd-spoiler">
                <summary>大高潮（${climax ? '已定' : '还没定'}）· 点开看内容<b>（会剧透）</b></summary>
                <div class="sd-fold-body">
                    <label class="sd-field"><span>大高潮</span><input name="epic-climax" value="${esc(climax)}" placeholder="例如：第 3 章 · 武道会决赛那场">${fieldPromptHint('epic_climax')}</label>
                </div>
            </details>
            <label class="sd-field"><span>伏笔（用「；」分开）</span><textarea name="epic-hooks" rows="2">${esc(hooks.join('；'))}</textarea>${fieldPromptHint('epic_hooks')}</label>
            <label class="sd-field"><span>既成事实（不可撤销）</span><textarea name="epic-ledger" rows="2">${esc(String(unwrap(epic[EP.ledger]) ?? ''))}</textarea>${fieldPromptHint('epic_ledger')}</label>
        </div>
        <div class="sd-card">
            <div class="sd-row">
                <button type="button" class="sd-btn sd-btn-primary sd-save-epic">保存篇章</button>
                <button type="button" class="sd-btn sd-extend-epic" title="保留前面已演（或当前正在演）的章不动，重排后续章节并可自由加章或减章（自动协调高潮与起伏）">重排后续 / 调整章数</button>
                <button type="button" class="sd-btn sd-evolve-epic" title="剧情走偏时，按当前进度把还没写的几章重新校准回来（可选保持原章数或自定章数）">按现在的情况重新校准</button>
                <button type="button" class="sd-btn sd-review-epic" title="先写即时意见并由审稿编辑审一遍当前篇章（自动锁住已演章不动），确认修改单后再重写">🔍 审稿并重写</button>
                <button type="button" class="sd-btn sd-rebuild-epic">重新定篇章（换一部）</button>
                ${epicHistoryCount() ? `<button type="button" class="sd-btn sd-epic-undo" title="回到上一次被覆盖之前的那一版；当前这版会留进历史，随时能再切回来">↩ 回到上一版</button>` : ''}
                <button type="button" class="sd-btn sd-export-log" title="把篇章与主线导成 Markdown（可复制 / 下载）">导出记录</button>
                <button type="button" class="sd-btn sd-btn-danger sd-clear-plan" title="把这一部与当前这一章整个删掉，等它自然重新生成">清空篇章与主线</button>
            </div>
            ${done ? '<p class="sd-note">✔ 这一部的章表已经全部写完 —— 下一章开始时会自动请神谕<b>定下一部篇章</b>（也可以现在点「重新定篇章」）。</p>' : ''}
        </div>` : `
        <div class="sd-row">
            <button type="button" class="sd-btn sd-btn-primary sd-rebuild-epic">现在定一部篇章</button>
            <button type="button" class="sd-btn sd-manual-epic" title="不调模型，直接手写篇章标题与各章内容（一行一章）">✏️ 手写自定篇章</button>
            ${mainLive ? '<button type="button" class="sd-btn sd-btn-danger sd-clear-plan" title="把当前主线的章目标与所有拍删掉，等它自然重新生成">清空主线</button>' : ''}
            <button type="button" class="sd-btn sd-export-log" title="把篇章与主线导成 Markdown（可复制 / 下载）">导出记录</button>
        </div>
        <p class="sd-note">${s.autoEpic ? '自动：聊满 2 轮、还没有拍列表时，会自动定篇章，然后才开第一章。' : '自动定篇章是关着的：只在「设定」页打开，或点上面的按钮。'}</p>`}
        ${archivedEpicSection()}`;
    host.querySelector('[name="tone"]')?.addEventListener('change', (event) => {
        const picked = toneOf(event.target.value);
        settings().tone = picked;
        save();
        syncMainInjection();
        toast('基调已切到「' + TONES[picked].label + '」——点一次「重新定篇章（换一部）」才会按新基调重写篇章。', 'info');
        render();
    });
    host.querySelector('.sd-save-epic')?.addEventListener('click', () => { void saveEpicFromForm(); });
    host.querySelector('.sd-next-epic-chapter')?.addEventListener('click', () => { void manualAdvanceEpicChapter(); });
    host.querySelector('.sd-prev-epic-chapter')?.addEventListener('click', () => { void manualRewindEpicChapter(); });
    host.querySelector('.sd-extend-epic')?.addEventListener('click', () => {
        void openEpicDialog({ mode: 'extend', entry: written });
    });
    host.querySelector('.sd-evolve-epic')?.addEventListener('click', () => {
        void openEpicDialog({ mode: 'evolve', entry: written });
    });
    host.querySelector('.sd-review-epic')?.addEventListener('click', () => {
        void reviewSavedPlan('epic');
    });
    host.querySelector('.sd-rebuild-epic')?.addEventListener('click', () => {
        void openEpicDialog({ mode: 'establish', entry: 0 });
    });
    host.querySelector('.sd-manual-epic')?.addEventListener('click', () => {
        void openManualEpicDialog();
    });
    host.querySelector('.sd-clear-plan')?.addEventListener('click', () => { void confirmClearStoryPlan(); });
    host.querySelector('.sd-export-log')?.addEventListener('click', () => { void exportStoryLog(); });
    host.querySelector('.sd-epic-overview')?.addEventListener('click', () => { openEpicOverview(); });
    host.querySelector('.sd-epic-history')?.addEventListener('click', () => { openEpicHistory(); });
    host.querySelector('.sd-epic-undo')?.addEventListener('click', () => {
        const list = settings().run.epicHistory;
        const last = Array.isArray(list) ? list[list.length - 1] : null;
        if (last) void restoreEpicVersion(last.id); else toast('还没有历史版本。', 'info');
    });
}

/**
 * ★ 0.61.0（用户提的）：「看整部」大窗 —— 面板只有 460px 宽，篇章内容全挤在一张卡里根本读不下来。
 * 这里把整部摊开在一张大窗里（只读）：在争什么 / 章表 / 大高潮 / 伏笔 / 既成事实 / 当前这一章，
 * 外加一颗「复制全文」。要改还是回面板改（这里不做编辑，避免和保存逻辑两条路）。
 */
function openEpicOverview() {
    const epic = epicOf(rootOf());
    if (!epicStarted(epic)) { toast('还没有篇章 —— 先定一部。', 'info'); return; }
    const title = String(unwrap(epic[EP.title]) ?? '').trim();
    const line = String(unwrap(epic[EP.line]) ?? '').trim();
    const climax = epicClimax(epic);
    const ledger = String(unwrap(epic[EP.ledger]) ?? '').trim();
    const hooks = epicHooks(epic);
    const chapters = epicChapters(epic);
    const written = epicChapter(epic);
    const done = epicFinished(epic);
    const main = mainOf(rootOf());
    const beats = beatsOf(main);
    const cur = currentBeat(main);
    const mainTitle = String(unwrap(main[MAIN_TITLE]) ?? '').trim();
    const mainGoal = String(unwrap(main[MAIN_GOAL]) ?? '').trim();

    const chapterList = chapters.map((text, index) => {
        const no = index + 1;
        const kind = no <= written ? 'is-done' : (no === written + 1 ? 'is-next' : '');
        const mark = no <= written ? '✔' : (no === written + 1 ? '▶' : '·');
        return `<li class="sd-epic-item ${kind}"><span class="sd-epic-mark">${mark}</span>`
            + `<span class="sd-epic-no">第 ${no} 章</span>`
            + `<span class="sd-epic-text">${esc(text)}</span></li>`;
    }).join('');
    const beatList = beats.map((text, index) => {
        const no = index + 1;
        const kind = no < cur ? 'is-done' : (no === cur ? 'is-next' : '');
        return `<li class="sd-epic-item ${kind}"><span class="sd-epic-no">第 ${no} 拍</span>`
            + `<span class="sd-epic-text">${esc(String(unwrap(text) ?? ''))}</span></li>`;
    }).join('');

    const plain = [
        `《${title || '未命名'}》　共 ${chapters.length} 章，已写 ${written} 章${done ? '（已写完）' : ''}`,
        line ? `\n在争什么：${line}` : '',
        chapters.length ? `\n章表：\n${chapters.map((text, i) => `${i + 1 <= written ? '✔' : (i + 1 === written + 1 ? '▶' : '·')} 第 ${i + 1} 章：${text}`).join('\n')}` : '',
        climax ? `\n大高潮：${climax}` : '',
        hooks.length ? `\n伏笔：${hooks.join('；')}` : '',
        ledger ? `\n既成事实：${ledger}` : '',
        mainTitle || beats.length ? `\n当前这一章：${mainTitle}${mainGoal ? `（目标：${mainGoal}）` : ''}`
            + (beats.length ? `\n${beats.map((text, i) => `${i + 1}. ${String(unwrap(text) ?? '')}`).join('\n')}` : '') : '',
    ].filter(Boolean).join('\n');

    const body = document.createElement('div');
    body.className = 'sd-epic-overview';
    body.innerHTML = `
        <h3>《${esc(title || '未命名')}》</h3>
        <p class="sd-ov-meta">共 ${chapters.length} 章 · 已写 ${written} 章${done ? ' · ✔ 这一部写完了' : ''}</p>
        <section><h4>在争什么</h4><p>${line ? esc(line) : '（还没写）'}</p></section>
        <section><h4>章表（✔ 已写 · ▶ 正在写 · · 还没写）</h4>
            ${chapters.length ? `<ol class="sd-epic-list">${chapterList}</ol>` : '<p>（还没有章）</p>'}
        </section>
        <details class="sd-fold sd-spoiler"><summary>大高潮（${climax ? '已定' : '还没定'}）· 点开看<b>（会剧透）</b></summary>
            <p>${climax ? esc(climax) : '（还没定）'}</p></details>
        <section><h4>伏笔</h4><p>${hooks.length ? esc(hooks.join('；')) : '（没有还没兑现的伏笔）'}</p></section>
        <section><h4>既成事实</h4><p>${ledger ? esc(ledger) : '（没记）'}</p></section>
        ${(mainTitle || beats.length) ? `<section><h4>当前这一章${mainTitle ? `：${esc(mainTitle)}` : ''}${mainGoal ? `（目标：${esc(mainGoal)}）` : ''}</h4>
            ${beats.length ? `<ol class="sd-epic-list">${beatList}</ol>` : '<p>（还没有拍）</p>'}</section>` : ''}
        <p class="sd-ov-foot"><button type="button" class="sd-btn sd-ov-copy">复制成纯文本</button></p>
    `;
    body.querySelector('.sd-ov-copy')?.addEventListener('click', () => {
        const write = navigator.clipboard?.writeText?.(plain);
        if (write?.then) write.then(() => toast('整部篇章已复制。', 'success'), () => toast('复制失败 —— 手动选中文字也可以。', 'warning'));
        else toast('这个环境不支持直接复制 —— 手动选中文字也可以。', 'info');
    });
    void storyDialog({ title: '整部篇章', body, wide: true, actions: [{ label: '关闭', result: null, kind: 'ok' }] });
}

/** 「👁 提示词」弹窗里那一行的标签：时间 · 任务 · 字数。 */
function promptLogLabel(item) {
    const when = new Date(Number(item?.at) || Date.now());
    const hh = String(when.getHours()).padStart(2, '0');
    const mm = String(when.getMinutes()).padStart(2, '0');
    const ss = String(when.getSeconds()).padStart(2, '0');
    const task = ORACLE_TASK_LABELS[item?.task] || item?.task || '请求';
    const chars = String(item?.system ?? '').length + String(item?.user ?? '').length;
    return `${hh}:${mm}:${ss} · ${task} · ${chars} 字`;
}

/**
 * ★ 0.63.0（用户提的）：「👁 提示词」—— 看**最终真正发给设计模型的那两条消息**。
 *
 * 面板上的字段模板、诊断页里的「实际注入的引导全文」都不是它：
 * 这份是 `askOracle()` 交给神谕 `api.run([system, user])` 的原文，字段改写、钉住的要求、
 * 朱批、世界书、近期对话、当前剧情状态全都在里面 —— 出了问题先看这里，比猜快得多。
 *
 * 只读；最近 6 次都留着（新的在上），可以切换着对比。
 */
function openPromptLog() {
    const list = oracleRequests.filter((item) => item.chat === chatKey());
    if (!list.length) {
        toast('还没有发出去的请求 —— 先让它生成一次（篇章 / 章 / 间章 / 细分都算）。', 'info');
        return;
    }
    const items = list.slice().reverse();          // 新的在上
    const body = document.createElement('div');
    body.className = 'sd-prompt-log';
    body.innerHTML = `
        <div class="sd-dialog-row">
            <label class="sd-dialog-field"><span>看哪一次（新的在上）</span>
                <select data-field="pick">${items.map((item, i) => `<option value="${i}">${esc(promptLogLabel(item))}</option>`).join('')}</select>
            </label>
        </div>
        <p class="sd-dialog-hint sd-prompt-stat"></p>
        <details class="sd-fold" open><summary>① 系统提示词（system）</summary><pre class="sd-prompt-text"></pre></details>
        <details class="sd-fold" open><summary>② 用户消息（user）</summary><pre class="sd-prompt-text"></pre></details>
        <div class="sd-row"><button type="button" class="sd-btn sd-prompt-copy">复制全文（system + user）</button></div>
        <p class="sd-dialog-hint">这两条就是最终交给模型的消息：神谕的 <code>run()</code> 是裸调用 —— 它<b>不会</b>再套自己内置模式的系统提示词、人格、预设或世界书。传输层只做必要净化：合并相邻同角色消息、替换非法字符（装了柚月记忆时可能给内容插零宽空格）。</p>
    `;
    const pick = body.querySelector('[data-field="pick"]');
    const stat = body.querySelector('.sd-prompt-stat');
    const pres = body.querySelectorAll('.sd-prompt-text');
    const current = () => items[Math.max(0, Math.min(items.length - 1, Math.round(toNumber(pick?.value, 0))))];
    const paint = () => {
        const item = current();
        if (!item) return;
        const task = ORACLE_TASK_LABELS[item.task] || item.task || '请求';
        const sysChars = String(item.system ?? '').length;
        const userChars = String(item.user ?? '').length;
        if (stat) stat.textContent = `任务：${task}　·　system ${sysChars} 字　·　user ${userChars} 字　·　合计 ${sysChars + userChars} 字`;
        if (pres[0]) pres[0].textContent = String(item.system ?? '');
        if (pres[1]) pres[1].textContent = String(item.user ?? '');
    };
    pick?.addEventListener('change', paint);
    body.querySelector('.sd-prompt-copy')?.addEventListener('click', () => {
        const item = current();
        const text = `=== system ===\n${String(item?.system ?? '')}\n\n=== user ===\n${String(item?.user ?? '')}`;
        const write = navigator.clipboard?.writeText?.(text);
        if (write?.then) write.then(() => toast('这两条消息已复制。', 'success'), () => toast('复制失败 —— 手动选中文字也可以。', 'warning'));
        else toast('这个环境不支持直接复制 —— 手动选中文字也可以。', 'info');
    });
    paint();
    void storyDialog({ title: '发给模型的提示词', body, wide: true, actions: [{ label: '关闭', result: null, kind: 'ok' }] });
}

/** ★ 0.74.2：不调 AI，直接手写创建 / 录入一部自定义篇章（自定标题与任意章数章表）。 */
async function openManualEpicDialog() {
    const body = document.createElement('div');
    body.className = 'sd-manual-epic-form';
    body.innerHTML = `
        <p class="sd-dialog-note">不调模型，直接手写一部你想要的篇章：每一行就是一章（不限章数，保存时自动编号）。之后随时可以在「篇章」页直接增删改或让 AI 校准。</p>
        <label class="sd-dialog-field">
            <span>篇章标题</span>
            <input data-field="title" placeholder="例如：北境旧账">
        </label>
        <label class="sd-dialog-field">
            <span>篇章概述（这一部在争什么；选填）</span>
            <textarea data-field="line" rows="2" placeholder="例如：旧案名录重现，各方试探与角力逐渐升温。"></textarea>
        </label>
        <label class="sd-dialog-field">
            <span>章表<b>（每行一章，可自由写任意章数；前缀编号可写可不写）</b></span>
            <textarea data-field="chapters" rows="6" placeholder="1. 起：茶楼旧客带来半份名录，两人试探彼此底线&#10;2. 承：查访旧馆撞见熟人，线索指向城西&#10;3. 转：夜宴暗潮涌动，真相与立场正面碰撞&#10;4. 合：尘埃暂落，留下未尽余波"></textarea>
            <span class="sd-note sd-manual-epic-count">当前已填 0 章</span>
        </label>
        <div class="sd-dialog-row">
            <label class="sd-dialog-field">
                <span>已演完第几章（默认 0，从第 1 章开始）</span>
                <input data-field="written" type="number" min="0" max="24" step="1" value="0">
            </label>
            <label class="sd-dialog-field">
                <span>大高潮（选填）</span>
                <input data-field="climax" placeholder="例如：第 3 章 · 夜宴摊牌">
            </label>
        </div>
        <label class="sd-dialog-field">
            <span>伏笔（选填，用「；」或换行分开）</span>
            <textarea data-field="hooks" rows="2" placeholder="例如：半份残缺名录；失踪账房的下落"></textarea>
        </label>
        <label class="sd-dialog-field">
            <span>既成事实（选填，不可撤销的事实与当前关系阶段）</span>
            <textarea data-field="ledger" rows="2" placeholder="例如：双方目前处于第 2 阶（好感期），已约定同行查账"></textarea>
        </label>
    `;
    const chArea = body.querySelector('[data-field="chapters"]');
    const countNote = body.querySelector('.sd-manual-epic-count');
    const writtenInput = body.querySelector('[data-field="written"]');
    const syncCount = () => {
        const n = splitBeats(chArea?.value || '').length;
        if (countNote) countNote.textContent = `当前已填 ${n} 章`;
        if (writtenInput) {
            writtenInput.max = String(Math.max(0, n));
            const cur = Math.round(toNumber(writtenInput.value, 0));
            if (cur > n) writtenInput.value = String(n);
            if (cur < 0) writtenInput.value = '0';
        }
    };
    chArea?.addEventListener('input', syncCount);
    syncCount();

    const picked = await storyDialog({
        title: '✏️ 手写自定篇章',
        body,
        wide: true,
        actions: [
            { label: '取消', result: null, kind: 'cancel' },
            { label: '保存并启用这部篇章', result: { save: true }, kind: 'ok', emit: true },
        ],
    });
    if (!picked?.save) return false;
    const fields = picked.fields || {};
    const chapters = splitBeats(fields.chapters || '');
    const title = String(fields.title || '').trim();
    const line = String(fields.line || '').trim();
    if (!title && !line && !chapters.length) {
        toast('标题、概述和章表不能全为空。', 'warning');
        return false;
    }
    const hooks = String(fields.hooks || '')
        .split(/[；;\n]/).map((text) => text.trim()).filter(Boolean);
    const written = Math.max(0, Math.min(chapters.length, Math.round(toNumber(fields.written, 0))));
    const prev = epicOf(rootOf());
    if (epicStarted(prev)) rememberEpicVersion(prev, { why: 'manual' });
    await patchEpic({
        [EP.title]: title || '自定篇章',
        [EP.line]: line,
        [EP.chapters]: chapters,
        [EP.chapter]: written,
        [EP.climax]: String(fields.climax || '').trim(),
        [EP.hooks]: hooks,
        [EP.ledger]: String(fields.ledger || '').trim(),
        [EP.updated]: new Date().toISOString(),
    });
    syncMainInjection();
    render();
    toast(`已保存手写篇章《${title || '自定篇章'}》（共 ${chapters.length} 章，已写 ${written} 章）。`, 'success');
    return true;
}

/** 保存篇章手改。 */
async function saveEpicFromForm() {
    const host = panel?.querySelector('.sd-epic-tab');
    if (!host) return;
    const chapters = splitBeats(host.querySelector('[name="epic-chapters"]')?.value || '');
    const hooks = String(host.querySelector('[name="epic-hooks"]')?.value || '')
        .split(/[；;\n]/).map((text) => text.trim()).filter(Boolean);
    const curEpic = epicOf(rootOf());
    const clampedWritten = Math.max(0, Math.min(chapters.length, epicChapter(curEpic)));
    // ★ 0.62.0：手改保存也留一版历史（改坏了能翻回来）
    rememberEpicVersion(curEpic, { why: 'manual' });
    await patchEpic({
        [EP.title]: String(host.querySelector('[name="epic-title"]')?.value || '').trim(),
        [EP.line]: String(host.querySelector('[name="epic-line"]')?.value || '').trim(),
        [EP.chapters]: chapters,
        [EP.chapter]: clampedWritten,
        [EP.climax]: String(host.querySelector('[name="epic-climax"]')?.value || '').trim(),
        [EP.hooks]: hooks,
        [EP.ledger]: String(host.querySelector('[name="epic-ledger"]')?.value || '').trim(),
        [EP.updated]: new Date().toISOString(),
    });
    syncMainInjection();
    render();
    toast(`篇章已保存（章表 ${chapters.length} 章，已写 ${clampedWritten} 章）。`, 'success');
}

// 阶段十四：悬浮窗

function applyBubbleLook(node = bubble) {
    if (!node) return;
    const s = settings();
    node.hidden = s.showBubble === false;
    const size = Math.max(28, Math.min(120, Math.round(Number(s.bubbleSize) || 52)));
    node.style.setProperty('--sd-bubble-size', `${size}px`);
    const custom = String(s.bubbleIcon || '').trim();
    const url = custom || bundledIconUrl();
    let img = node.querySelector('.sd-bubble-img');
    if (!img) {
        node.textContent = '';
        img = document.createElement('img');
        img.className = 'sd-bubble-img';
        img.alt = '';
        img.draggable = false;
        img.addEventListener('error', () => {
            if (img.dataset.fallback === 'bundled') { node.classList.add('is-text'); node.textContent = '导'; return; }
            img.dataset.fallback = 'bundled';
            img.src = bundledIconUrl();
        });
        node.appendChild(img);
    }
    if (img.getAttribute('src') !== url) {
        img.dataset.fallback = url === bundledIconUrl() ? 'bundled' : 'custom';
        img.src = url;
    }
    node.classList.remove('is-text');
    node.classList.add('has-icon');
}

function makeBubble() {
    bubble = document.createElement('button');
    bubble.id = 'story-director-bubble';
    bubble.type = 'button';
    bubble.title = '打开 故事导演';
    bubble.setAttribute('aria-label', '打开 故事导演');
    bubble.textContent = '导';
    applyBubbleLook(bubble);
    const s = settings();
    if (Number.isFinite(s.bubbleX)) bubble.style.left = `${s.bubbleX}px`;
    if (Number.isFinite(s.bubbleY)) bubble.style.top = `${s.bubbleY}px`;
    bubble.addEventListener('click', (event) => {
        if (dragging) return;
        if (panel && !panel.hidden) close(); else open();
        event.stopPropagation();
    });
    bubble.addEventListener('pointerdown', (event) => {
        dragging = false;
        bubble.setPointerCapture(event.pointerId);
        const sx = event.clientX, sy = event.clientY, ox = bubble.offsetLeft, oy = bubble.offsetTop;
        const move = (e) => {
            if (Math.abs(e.clientX - sx) + Math.abs(e.clientY - sy) > 5) dragging = true;
            bubble.style.left = `${Math.max(0, ox + e.clientX - sx)}px`;
            bubble.style.top = `${Math.max(0, oy + e.clientY - sy)}px`;
        };
        const up = () => {
            settings().bubbleX = bubble.offsetLeft;
            settings().bubbleY = bubble.offsetTop;
            save();
            bubble.removeEventListener('pointermove', move);
            bubble.removeEventListener('pointerup', up);
        };
        bubble.addEventListener('pointermove', move);
        bubble.addEventListener('pointerup', up);
    });
    document.body.appendChild(bubble);
}

/**
 * ★ 0.58.0：**悬浮球兜底**。
 *
 * 为什么要有它：那个球是 `init()` 里造一次、挂在 body 上的，但 ST 重绘页面 / 换聊天重建容器 /
 * 用户在手机上把它拖丢了之后，节点会**不在 body 里**；而「显示悬浮窗入口」这个勾以前只对
 * 「还活着的那颗」生效 → 球没了就再也点不出来（用户报的「悬浮球不见了」）。
 * 现在：丢了自己造回来；勾选框也走这条。
 */
function ensureBubble() {
    try {
        if (!document.body) return false;
        if (settings().enabled === false) return false;
        if (bubble && document.body.contains(bubble)) { applyBubbleLook(bubble); return true; }
        const stale = document.getElementById('story-director-bubble');
        if (stale) { try { stale.remove(); } catch { /* 已经没了 */ } }
        bubble = null;
        makeBubble();
        return !!bubble;
    } catch (error) {
        console.debug('[故事导演] 悬浮球自检失败', error);
        return false;
    }
}

let bubbleWatch = null;
function startBubbleWatch() {
    if (bubbleWatch) return;
    // 宿主/测试环境可能没有 window.setInterval —— 缺了就退到全局，再没有就干脆不装（不影响主流程）。
    try {
        const tick = () => { void ensureBubble(); };
        if (typeof window !== 'undefined' && typeof window.setInterval === 'function') bubbleWatch = window.setInterval(tick, 5000);
        else if (typeof setInterval === 'function') bubbleWatch = setInterval(tick, 5000);
    } catch (error) {
        console.debug('[故事导演] 悬浮球自检定时器没装上', error);
        bubbleWatch = null;
    }
}

/** 把悬浮球放回默认位置（拖到屏外 / 拖丢时的救命入口）。 */
function resetBubblePosition() {
    const s = settings();
    s.bubbleX = null;
    s.bubbleY = null;
    save();
    if (bubble) {
        bubble.style.removeProperty('left');
        bubble.style.removeProperty('top');
        try { bubble.remove(); } catch { /* ignore */ }
        bubble = null;
    }
    ensureBubble();
    render();
    toast('悬浮球已放回默认位置。', 'success');
}

function placeWindow() {
    const s = settings();
    const maxX = Math.max(8, window.innerWidth - panel.offsetWidth - 8);
    const maxY = Math.max(8, window.innerHeight - panel.offsetHeight - 8);
    if (!Number.isFinite(s.winX)) s.winX = maxX - 8;
    if (!Number.isFinite(s.winY)) s.winY = 72;
    s.winX = Math.min(Math.max(0, s.winX), maxX);
    s.winY = Math.min(Math.max(0, s.winY), maxY);
    panel.style.left = `${s.winX}px`;
    panel.style.top = `${s.winY}px`;
}

function open() { panel.hidden = false; placeWindow(); render(); }
function close() { panel.hidden = true; persistChatSlice(); }

/**
 * ★ 0.38.7（用户提的）：**魔棒菜单里加一个「故事导演」入口**。
 *
 * 为什么还要这个门：左下角那个悬浮球是能拖的 —— 拖到屏外 / 拖丢了，导演界面就进不去了
 * （手机尤其容易）。魔棒菜单是 ST 常驻的，它才是「永远够得着」的那个入口。
 *
 * 抄的是神谕那套成熟做法（它在真机上踩过坑，这里照抄）：
 *   · 容器是 `#extensionsMenu`，条目用 ST 自己的 `list-group-item flex-container flexGap5 interactable`；
 *   · **点完不要**给菜单加 `.displayNone` —— 那会永久破坏 ST 的淡入，菜单再也打不开；
 *   · 菜单被 ST 重建 / 条目被克隆时，JS 属性**不会**跟着复制 → 用一个私有标记判断
 *     「这颗还是不是活着的那颗」，不活就整颗重建（0 份 = 没了；>1 份 = 被搬动时重复插入，收敛成 1 份）。
 *     不这么判的话，会出现「按钮在、点了没反应」的哑巴（克隆体没有监听器）。
 */
const WAND_ENTRY_ID = 'story-director-wand-entry';
const WAND_LIVE_FLAG = '__sdWandLive';

function injectWandEntry() {
    try {
        const menu = document.getElementById('extensionsMenu');
        if (!menu) return false;
        const found = document.querySelectorAll(`#${WAND_ENTRY_ID}`);
        if (found.length === 1 && found[0][WAND_LIVE_FLAG] && menu.contains?.(found[0])) return true;
        found.forEach((node) => node.remove?.());
        const item = document.createElement('div');
        item.id = WAND_ENTRY_ID;
        item.className = 'list-group-item flex-container flexGap5 interactable';
        item.tabIndex = 0;
        item.title = '打开 故事导演面板';
        item.innerHTML = '<i class="fa-solid fa-clapperboard"></i><span>故事导演</span>';
        // 这里是「进入」，不是开关：面板已经开着的时候再点，不该把它关掉。
        item.addEventListener('click', () => { open(); });
        item[WAND_LIVE_FLAG] = true;
        menu.appendChild(item);
        return true;
    } catch (error) {
        console.debug('[故事导演] 魔棒菜单入口注入失败', error);
        return false;
    }
}

function makePanel() {
    panel = document.createElement('aside');
    panel.id = 'story-director-panel';
    panel.hidden = true;
    panel.innerHTML = `
        <div class="sd-head">
            <span class="sd-title">故事导演</span>
            <button type="button" class="sd-close" title="关闭">✕</button>
        </div>
        <nav class="sd-tabs" aria-label="故事导演页面">
            ${TABS.map(([key, label]) => `<button type="button" class="sd-tab" data-tab="${key}">${esc(label)}</button>`).join('')}
        </nav>
        <div class="sd-body">
            <div class="sd-powerbar"></div>
            <div class="sd-busybar" hidden></div>
            <section class="sd-page sd-now-tab" data-tab="now"></section>
            <section class="sd-page sd-epic-tab" data-tab="epic" hidden></section>
            <section class="sd-page sd-main-tab" data-tab="main" hidden></section>
            <section class="sd-page sd-side-tab" data-tab="side" hidden></section>
            <section class="sd-page sd-coop-tab" data-tab="coop" hidden>
                <label class="sd-coop-only-control"><input type="checkbox" class="sd-only-coop"> <span>Coop 单独启用</span></label>
                <div class="sd-coop-content"></div>
            </section>
            <section class="sd-page sd-set-tab" data-tab="set" hidden></section>
            <section class="sd-page sd-about-tab" data-tab="about" hidden></section>
        </div>`;
    panel.querySelector('.sd-close').onclick = close;
    panel.querySelector('.sd-only-coop')?.addEventListener('change', (event) => {
        if (isGenerating() || storyGenerating || evaluating || namespaceOperations || coop?.job || coop?.store?.pending) {
            event.target.checked = !!settings().onlyCoop;
            toast('正在生成或处理剧情，请等待结束后再切换模式。', 'info');
            return;
        }
        settings().onlyCoop = event.target.checked;
        settings().tab = settings().onlyCoop ? 'coop' : 'now';
        if (!settings().onlyCoop) registerOracleMode(oracleApi());
        pinModeButtonFirst();
        save(); syncMainInjection(); render();
        if (!settings().onlyCoop) { void ensureNamespace(); void evaluateDirector(); }
    });
    panel.querySelectorAll('.sd-tab').forEach((button) => {
        button.addEventListener('click', () => { settings().tab = button.dataset.tab; save(); renderTabs(); });
    });
    const head = panel.querySelector('.sd-head');
    head.addEventListener('pointerdown', (event) => {
        if (event.target.closest('button')) return;
        head.setPointerCapture(event.pointerId);
        const sx = event.clientX, sy = event.clientY, ox = panel.offsetLeft, oy = panel.offsetTop;
        const move = (e) => {
            const x = Math.max(0, ox + e.clientX - sx);
            const y = Math.max(0, oy + e.clientY - sy);
            panel.style.left = `${x}px`;
            panel.style.top = `${y}px`;
            settings().winX = x;
            settings().winY = y;
        };
        const up = () => {
            save();
            head.removeEventListener('pointermove', move);
            head.removeEventListener('pointerup', up);
        };
        head.addEventListener('pointermove', move);
        head.addEventListener('pointerup', up);
    });
    document.body.appendChild(panel);
}

// 阶段十五：提示条

function toast(message, type = 'info') {
    try {
        if (window.toastr?.[type]) { window.toastr[type](String(message), '故事导演', { timeOut: type === 'error' ? 12000 : 6000 }); return; }
        if (window.toastr?.info) { window.toastr.info(String(message), '故事导演'); return; }
    } catch { /* ignore */ }
    console.info(`[故事导演] ${message}`);
}

/** Coop shares the model connection and task gate, with a separate context and cancellation. */
async function askCoop(messages, signal) {
    const owner = beginGenerate('Coop 羁绊事件');
    if (!owner) throw new Error('故事导演正在生成，请稍后开始 Coop');
    const cancel = () => { if (owner === genId) abortGenerate(); };
    signal.addEventListener('abort', cancel, { once: true });
    try {
        if (signal.aborted) throw Object.assign(new Error('CANCELLED'), {code:'CANCELLED'});
        const api = oracleApi();
        if (typeof api?.run !== 'function') throw new Error('请先启用故事神谕并配置模型连接');
        const result = await api.run(messages.map(m => ({...m, content: substitute(m.content)})), {
            signal: genCtl?.signal,
            onDelta: full => { if (owner === genId) genChars = String(full || '').length; },
        });
        if (signal.aborted || owner !== genId || genAborted) throw Object.assign(new Error('CANCELLED'), {code:'CANCELLED'});
        return result;
    } finally {
        signal.removeEventListener('abort', cancel);
        endGenerate(owner);
    }
}
function coopSceneChanged(occupied) {
    if (settings().onlyCoop) return;
    const s = settings(), count = aiMessageCount(), rt = s.run;
    if (occupied) {
        if (!Number.isFinite(rt.coopPausedAt)) rt.coopPausedAt = count;
    } else if (Number.isFinite(rt.coopPausedAt)) {
        const delta = Math.max(0, count - rt.coopPausedAt);
        for (const key of ['beatAt','chapterOpenedAt','threadAt','interludeAt','aftermathAt','lastGenerateAt','armedAt','focusBeatSince','focusInterludeSince']) {
            if (Number.isFinite(rt[key]) && rt[key] > 0) rt[key] += delta;
        }
        rt.lastCount = count;
        delete rt.coopPausedAt;
    }
    save();
}

// 阶段十六：启动

/**
 * ★ 0.63.3（用户报的「每一拍内容都变少了」很可能就是它）：检测
 * **上游原版 `story-director` 与自用版 `story-director-self` 同时启用**。
 *
 * 两份都会监听「回复到了」然后各自 `evaluateDirector()` 推一次拍，
 * 也各自往正文里注入一次「这一拍」的引导 —— 结果就是**一拍只演一小段就被推进**、
 * 注入还互相覆盖。返回空串 = 没冲突。
 */
function duplicateDirectorNotice() {
    try {
        const ctx = window.SillyTavern?.getContext?.() || {};
        const names = Array.isArray(ctx.extensionNames) ? ctx.extensionNames.map(String) : [];
        const disabled = Array.isArray(ctx.disabledExtensions) ? ctx.disabledExtensions.map(String) : [];
        const isOff = (name) => disabled.some((item) => item === name || String(item).endsWith('/' + name));
        const hasUpstream = names.some((item) => item === 'story-director' || /\/story-director$/.test(item));
        const hasSelf = names.some((item) => item === 'story-director-self' || /\/story-director-self$/.test(item));
        if (!hasUpstream || !hasSelf) return '';
        if (isOff('story-director') || isOff('story-director-self')) return '';
        return '酒馆扩展页里**两个故事导演同时开着**：`story-director`（上游原版）和 `story-director-self`（自用版）。'
            + '两份都会各推一次拍、各注入一次引导 —— 一拍往往只演一小段就被推进，注入还会互相覆盖。'
            + '请只留**自用版**，把上游那份（显示名「故事导演（自动推进剧情）」）关掉。';
    } catch { return ''; }
}

function init() {
    if (!settings().enabled) return;
    const dup = duplicateDirectorNotice();
    if (dup) console.warn('[故事导演] ' + dup);
    if (!document.body) { window.setTimeout(init, 500); return; }
    // ★ 0.58.0：以前是「document 里有一颗同名节点就直接 return」—— 那颗若已经不在 body 里
    //   （ST 重建容器留下的孤儿），整个 init 就被跳过：面板与悬浮球都不会重建。
    ensureBubble();
    makePanel();
    coop = createCoopSystem({
        worldInfoSettings: () => ({ charLore: world_info?.charLore, globalSelect: selected_world_info }),
        uiContainer: panel.querySelector('.sd-coop-content'),
        openPanel: () => { settings().tab = 'coop'; save(); open(); },
        ask: askCoop,
        designTemplates: async profile => designTemplates(await readOurWorldbookEntries(), profile),
        refreshPrompts: () => readOurWorldbookEntries(),
        mvu,
        autoAllowed: () => settings().enabled && settings().autoDirector && !storyGenerating,
        sceneChanged: coopSceneChanged,
        syncPrompts: () => syncMainInjection(),
        renderMessage: refreshCleanedMessage,
    });
    void readOurWorldbookEntries().then(() => syncMainInjection());
    // ★ 0.38.7：魔棒菜单入口。ST 可能在扩展之后才把菜单建好，所以几拍重试（幂等，重复调只有一颗）。
    injectWandEntry();
    window.setTimeout(() => injectWandEntry(), 600);
    window.setTimeout(() => injectWandEntry(), 2600);
    startBubbleWatch();          // ★ 0.58.0：球丢了 5 秒内自己长回来
    exposeDiagnostics();
    connectOracle();
    bindVariableInterception();
    bindDirectorSignals();
    syncMainInjection();
    void resolveMvu().then(async () => {
        // 缺失 → 装一份；已经装了但**版本旧了** → 按版本标记自动更新（先备份旧内容）。
        if (settings().autoInstallBook || settings().autoUpdateBook) {
            void installBundledWorldbook({
                notify: true,
                ifMissing: !!settings().autoInstallBook,
                ifOlderVersion: !!settings().autoUpdateBook,
            });
        }
        await ensureNamespace();
        void coop.syncMvu();
        // ★ 老存档的旧字段名（`史诗.总纲`）改掉 —— 两个存放位置都过一遍（见 0.21.1 的事故说明）。
        if (!settings().onlyCoop) void migrateLegacyKeysBothScopes();
        syncMainInjection();
        if (!panel.hidden) render();
        void evaluateDirector();
        window.setTimeout(() => { if (!settings().onlyCoop) cleanupStatusEchoInChat({ notify: true }); }, 2500);
    });
    try {
        eventSource?.on?.(event_types.CHAT_CHANGED, () => {
            // ⚠ 这里**不要**重置 s.run：settings() 内部的 ensureChatSlice 刚刚把本聊天的游标
            //（focusBeat / beatAt / threadAt / interludeAt / redesigns）恢复到顶层，覆盖掉它就等于
            // 每次切聊天都清零节奏，下一次心跳会立刻补发支线 + 插曲（两次真实模型调用）。
            const s = settings();
            if (s.run.chatId !== chatKey()) { s.run.chatId = chatKey(); save(); }
            syncMainInjection();
            void ensureNamespace();
            injectWandEntry();          // 换聊天时菜单可能被 ST 重建过：顺手补一颗（幂等）
            window.setTimeout(() => {
                if (!settings().onlyCoop && settings().enabled) {
                    void pushTokens();
                    syncMainInjection();
                    if (!panel.hidden) render();
                }
            }, 800);
            window.setTimeout(() => { void evaluateDirector(); }, AFTER_MVU_DELAY);
            window.setTimeout(() => { if (!settings().onlyCoop) cleanupStatusEchoInChat({ notify: true }); }, 2500);
            if (!panel.hidden) render();
        });
        eventSource?.on?.(event_types.WORLDINFO_ENTRIES_LOADED, (groups) => {
            if (!settings().onlyCoop) return;
            for (const key of ['globalLore', 'characterLore', 'chatLore', 'personaLore']) {
                const entries = groups?.[key];
                if (!Array.isArray(entries)) continue;
                for (let i = entries.length - 1; i >= 0; i--) {
                    const entry = entries[i];
                    if (entry?.world === PLUGIN_WORLD && /\[(?:mvu_update|InitVar)\]/i.test(String(entry.comment ?? entry.name ?? ''))) entries.splice(i, 1);
                }
            }
        });
        eventSource?.on?.(event_types.WORLDINFO_SETTINGS_UPDATED, async () => {
            await readOurWorldbookEntries(); syncMainInjection();
            if (!panel.hidden) renderDiagnostics();
        });
    } catch (error) { console.debug('[故事导演] event binding unavailable', error); }
    window.setTimeout(() => { if (!document.getElementById('story-director-bubble')) init(); }, 1500);
}

/** 宿主 saveChat 会吞掉保存错误；刷新前回读存档核对，避免丢掉尚未落盘的消息和变量。 */
async function saveChatBeforeReload() {
    const ctx = window.SillyTavern?.getContext?.();
    const id = ctx?.getCurrentChatId?.() || ctx?.chatId;
    if (!id) return;
    if (typeof ctx.saveChat !== 'function' || typeof ctx.getRequestHeaders !== 'function') throw new Error('无法确认聊天保存');
    const origin = chatKey();
    const snapshot = () => stableJson({ metadata: ctx.chatMetadata || {}, messages: ctx.chat || [] });
    const expected = snapshot();
    const character = ctx.characters?.[ctx.characterId ?? ctx.chid];
    const body = ctx.groupId ? { id } : { file_name: id, ch_name: character?.name, avatar_url: character?.avatar };
    await ctx.saveChat();
    if (chatKey() !== origin) throw new Error('保存期间切换了聊天，暂不刷新');
    const response = await fetch(ctx.groupId ? '/api/chats/group/get' : '/api/chats/get', {
        method: 'POST', headers: ctx.getRequestHeaders(), body: JSON.stringify(body), cache: 'no-store',
    });
    if (!response.ok) throw new Error('无法核对聊天存档：HTTP ' + response.status);
    const saved = await response.json();
    if (!Array.isArray(saved) || stableJson({ metadata: saved[0]?.chat_metadata || {}, messages: saved.slice(1) }) !== expected
        || chatKey() !== origin || snapshot() !== expected) throw new Error('聊天尚未完整保存，暂不刷新');
}

let appReady = false;
const updateReloader = createUpdateReloader({
    version: VERSION,
    storage: (() => { try { return window.sessionStorage; } catch { return null; } })(),
    readVersion: async () => {
        const response = await fetch(new URL('./manifest.json', import.meta.url), { cache: 'no-store' });
        if (!response.ok) throw new Error('读取故事导演版本失败：HTTP ' + response.status);
        return (await response.json()).version;
    },
    isBusy: () => !appReady || isGenerating() || isChatSaving || storyGenerating || !!coop?.job || !!coop?.store.pending ||
        !!document.querySelector('#send_textarea')?.value || !!document.querySelector('.edit_textarea,.reasoning_edit_textarea') ||
        !!document.activeElement?.matches('input:not(#send_textarea),textarea:not(#send_textarea),select,[contenteditable="true"]'),
    flush: async () => {
        await coop?.store.queue;
        await coop?.syncMvu();
        let saved = false;
        const onSaved = () => { saved = true; };
        eventSource.on(event_types.SETTINGS_UPDATED, onSaved);
        try {
            await saveSettings();
            if (!saved) throw new Error('设置尚未保存，暂不刷新');
        } finally { eventSource.removeListener(event_types.SETTINGS_UPDATED, onSaved); }
        await saveChatBeforeReload();
    },
    reload: () => window.location.reload(),
    notify: () => toast('故事导演已更新，将在生成和保存完成、输入框清空后自动刷新。'),
    onError: error => console.debug('[故事导演] 自动刷新暂缓，稍后重试', error),
});
export function onStoryDirectorUpdate() { updateReloader.request(); }
eventSource.on(event_types.APP_READY, () => { appReady = true; void updateReloader.check(); });
window.addEventListener('focus', () => { void updateReloader.check(); });
document.addEventListener('visibilitychange', () => { if (!document.hidden) void updateReloader.check(); });

if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init, { once: true });
else init();
