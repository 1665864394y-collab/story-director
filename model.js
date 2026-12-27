import {DESIGN_FIELDS} from './prompt-worldbook.js';
export {configureDesignPrompt} from './prompt-worldbook.js';
let coopScene = false;
export function setCoopScene(value) { coopScene = !!value; }
let coopMvuAuthority = false;
export function setCoopMvuAuthority(value) { coopMvuAuthority = !!value; }
/**
 * 故事导演 · 纯逻辑层
 *
 * 这里只放**不碰 DOM、不碰酒馆 API** 的纯函数：类型判断、拍解析、区块解析、
 * 注入文案渲染、MVU 命令的解析与套用。index.js 负责所有副作用（事件、面板、模型调用）。
 *
 * 结构对应世界书「故事导演」里 [mvu_update] 故事导演变量规则 的定义：
 *   stat_data.故事导演.主线      —— 一条按章推进的线（章 → 拍）
 *   stat_data.故事导演.支线.<id> —— 并行的短支线（一条一拍）
 *   stat_data.故事导演.插曲.<id> —— 幕间小段（一条一拍）
 */

export const NS = '故事导演';

/** MVU 路径前缀。 */
export const PATH = {
  main: `${NS}.主线`,
  /** 与主线互斥的「间章」（一段日常的幕）。 */
  interlude: `${NS}.间章`,
  threads: `${NS}.支线`,
  interludes: `${NS}.插曲`,
};

/** 主线/支线的状态机取值。插曲只有 待演 / 已演。 */
export const STATUS_PENDING = '待演';
export const STATUS_ACTIVE = '进行中';
export const STATUS_DONE = '已完成';
export const STATUS_SKIPPED = '已跳过';
export const STATUS_STALLED = '已收尾';
export const THREAD_STATUSES = [STATUS_PENDING, STATUS_ACTIVE, STATUS_DONE, STATUS_SKIPPED, STATUS_STALLED];

/** 主线里的几个开关字段（AI 写、插件读）。 */
export const KEY_BEAT = '当前拍';
export const KEY_BEAT_DONE = '本拍已落';
export const KEY_CHAPTER_DONE = '章目标达成';
export const KEY_READY = '可进下一章';
export const KEY_REVIEW = '合理性审查';
export const KEY_REVIEW_NOTE = '审查说明';
export const REVIEW_PASS = '通过';
/**
 * ★ 给正文模型的**自由裁量权**（0.27.0，用户定的）：
 * 「如果这一拍的内容已经偏离事实、或缺少铺垫、或有什么错，但**不到需要打回重写的地步**，
 *   可以在保证剧情发展的范围内，按现有趋势调整这一拍。」
 *
 * 所以 `调整` 的语义变了：**模型自己就地改执行方式**（换场合 / 换个人触发 / 补一句因 / 晚一点发生），
 * **目的与结果不变**；插件**不重排拍、不花神谕**，只回它一句边界提醒。
 * （以前 `调整` 会触发一次神谕重排 —— 为一个小问题烧一次调用，模型于是宁愿硬演。）
 */
export const REVIEW_ADJUST = '调整';
/** 真的立不住（要成立就得硬加设定 / 会让人物出戏 / 和已发生的事直接矛盾）→ 才走打回阶梯。 */
export const REVIEW_REJECT = '驳回';
/** ★ 这一拍**能演、但缺一步因**：谁为什么会这么做 / 这个局面为什么会突然变成这样。 */
export const REVIEW_SETUP = '缺铺垫';
export const REVIEW_STATES = [REVIEW_PASS, REVIEW_ADJUST, REVIEW_REJECT, REVIEW_SETUP];
/** 同一个位置连续被退回几次就停手，免得两个模型互相顶牛。 */
export const REVIEW_MAX_RETRY = 3;

/**
 * ★ 0.36.0：写正文的模型报「合理性审查」用的**纯文本标签**。
 *
 * 为什么不走「_.set」：判断类字段（演不演得出来）只有写正文的模型报得了，而 MVU 的
 * 「额外模型解析」模式会把正文写的「_.set」丢掉 —— 于是改走这两行纯文本，由插件读走并剥离。
 */
export const REVIEW_TAG = '故事导演审查';
export const REVIEW_NOTE_TAG = '故事导演审查说明';

/**
 * ★ 0.38.4：**自检块** —— 让正文模型把「合理性检测」的推理**输出出来**，结论写在最后一行。
 *
 * 用户点名的做法（原话：「让她把推理输出出来」）。
 * 上一版（0.38.3）把三档语义注入进去、只让它「心里过一遍」，问题是：
 *   ① 它跳没跳过判断，插件无从知道；
 *   ② 它硬演完再报，插件也看不出来它其实没判断。
 * 输出成块之后：**先写判断、再写结论**，跳不过去；插件读走这块（存进面板）、从消息里剥掉，
 * 读者一个字都看不到。结论沿用原来的三档（`调整` / `缺铺垫` / `驳回`），能演就写「通过」。
 */
export const SELF_CHECK_TAG = '故事导演自检';

/**
 * ★ 0.38.6：**这一拍自己的标签** —— 把它圈起来，它才有名字可指。
 *
 * 用户报的那场真事故：自检块里①②问的是「用户这一轮的指令能不能写出来」（永远成立），
 * 于是结论永远是「通过」，而注入那一拍（博士落座 → 掏卡 → 问他）根本没演，落拍却被算成了 true。
 * 病根是**没有参照物**：注入里那一拍只是叙述里的一行，模型顺手换成了"用户让我写的事"。
 * 圈上标签之后：自检要先**照抄**它、落拍判据也要**对着它**判。
 * 幕注入（`<story_director_status>`）里那一行用同一个标签。
 */
export const CURRENT_BEAT_TAG = '本轮这一拍';

/**
 * 一个审查结论该怎么处理（纯函数 —— 三档处置必须能离线测）。
 *
 *   · `pass`  —— 没意见，什么都不做；
 *   · `lite`  —— **模型自己能消化**（`调整` / `缺铺垫`）：**不花神谕、不动计划**，
 *                只给它一句注入备注；`缺铺垫` 还要把这一拍**按住**（`hold`）等它补完；
 *   · `redo`  —— 真立不住（`驳回`）：才走打回阶梯（重排剩下的拍 / 三次之后改篇章）。
 *
 * ⚠ 这三档的分界线就是用户的原话：「不到需要打回重写的地步」的，都归 `lite`。
 */
export function reviewAction(state) {
  const s = String(state ?? '').trim();
  if (!s || s === REVIEW_PASS) return { kind: 'pass', hold: false };
  if (s === REVIEW_SETUP) return { kind: 'lite', note: 'setup', hold: true };
  if (s === REVIEW_ADJUST) return { kind: 'lite', note: 'adjust', hold: false };
  return { kind: 'redo', hold: false };
}

/** 支线字段名（世界书与插件共享的契约）。 */
export const THREAD_FIELDS = {
  title: '标题',
  status: '状态',
  goal: '目标',
  entry: '切入',
  land: '落点',
  due: '时限',
  started: '开始',
  ended: '结束',
  done: '已落',
  note: '备注',
};

export const MAIN_TITLE = '标题';
/**
 * 这一章属于哪一部。
 *
 * ⚠ 显示标签叫「**分卷**」而不是「篇章」：**「篇章」已经被史诗那一层占用了**
 *   （`史诗.篇章` = 整条长线在争什么）。两者含义不同，同名会让面板与提示词都分不清在说哪一层。
 *   **键名仍然是 `篇章`** —— 改键名会动老存档，得不偿失。
 */
export const MAIN_ARC = '篇章';
export const MAIN_SCOPE = '范围';
export const MAIN_GOAL = '章目标';
export const MAIN_BEATS = '拍';
export const MAIN_ANCHORS = '剧情锚点';
export const MAIN_STARTED = '开始';
export const MAIN_ENDED = '结束';
/** 主线这一章是否已经收尾（收尾后进入「间章」时段）。插件写，正文模型只读。 */
export const MAIN_CLOSED = '已收尾';

/**
 * 「史诗」（篇章）—— 围绕 **{{user}}** 的那条长线，跨越**很多章**。
 *
 * 为什么需要它：只按章续写时，模型只能就着眼前写，很容易写出「跟着商队走来走去」这种平铺直叙。
 * 有了篇章，每一章都是这条长线的一拍：章与章之间有「势」，长度上去了才有史诗感。
 *
 * 两条必须同时成立的原则（缺一条就会走偏）：
 *   · **{{user}} 是主角**：篇章写的是「围绕他发生了什么事、他被卷进什么里面、他身边这些人怎么变」。
 *     与他无关的势力动向只作背景与压力，不要喧宾夺主。
 *   · **但不替他行动**：篇章规划的是**世界这边会怎么压过来**，不是「他会怎么做」。
 *     他中途走出剧本是常态 —— 所以篇章要留出「他会不按套路来」的余地，
 *     并且每一个新章开始之前都要按「他实际做了什么」重新校准。
 */
export const EPIC = '史诗';
export const EP = {
  title: '标题',
  line: '篇章',
  /** 老存档里这个字段叫「总纲」——读取时兼容，避免升级后看起来像丢了总纲。 */
  lineLegacy: '总纲',
  /**
   * ★ **章表**：这个篇章由几章组成、每一章讲什么（一段 = 一章的内容）。
   *
   * 这是篇章那一层的核心。语义变更史（要记住，别再绕回去）：
   *   · 曾是「4~5 段 = 未来 4~5 章的章纲」→ 被判定为「太细」而废弃；
   *   · 改成「3~4 个大阶段（整部戏的骨架）」，还要求「不许写成章纲」；
   *   · **现在改回章表**：因为一个篇章就是「许多同样完整的小故事组成的大轴」——
   *     它当然要说清这一册里每一章是什么。神谕按这张表逐章细化成「拍」。
   * ⚠ 长度 = 这一册一共几章（面板与运行时都按 `章内容.length` 算，不另存一个「共几章」）。
   * 老存档里这个字段叫「走向」（而且经常被写成四段起承转合）——读取时兼容并迁移过来。
   */
  chapters: '章内容',
  chaptersLegacy: '走向',
  /**
   * 这部大故事的**大高潮**落在哪一章、是哪一场（闭环的顶点）。
   * 例：「第 3 章 · 武道会决赛那场」。章表负责"每章是什么"，这一条负责"哪一章是顶点"。
   */
  climax: '大高潮',
  hooks: '伏笔',
  ledger: '既成事实',
  /** 已经写到章表里的第几章（进度）。前端显示成「已写 N / 共 M 章」。 */
  chapter: '更新到第几章',
  updated: '更新',
};
/*
 * ⚠ 「当前进程」（启程 / 试炼 / 至暗 / 转折 / 终局）**已删除**（0.22.0）。
 *   它把一部篇章当成「正在走某条旅程的第几站」，与这个模型直接冲突：
 *   篇章不是一条在推进的线，它是**许多同样完整的小故事组成的大轴** ——
 *   进度只该有「写了几章 / 一共几章」，不需要阶段标签。
 *   老存档里的这个键会被 `migrateEpicKeys()` 清掉（它只是枚举标签，没有信息量）。
 */

/**
 * 基调（tone）：由**用户在下拉里选**，不由模型判断。
 *
 * ★ 0.34.0：从两条扩到**三条**（用户提的）。轴是「**戏从哪儿来**」，**不是「打不打」**——
 *   战斗只是冲突的一件外衣（悬疑 / 权谋 / 竞技 / 谈判都不是战斗，但都能很激烈），
 *   按战斗分会把"激烈"暗示成"打架见血"；而且同一部里战斗占比本来就在变（一章打、一章吃饭）。
 *     · `event` 大事件为主 —— 外部的事推着人走（差事、追捕、对决、远方来的东西）；
 *     · `mixed` 大事件与日常穿插 —— 两种都要有、而且要咬在一起（用户点名要的中间档）；
 *     · `life`  日常为主 —— 矛盾全在人身上（钱、生计、旧账、面子）。
 *   ⚠ 三条都**不许**把「代价」写成每章的硬指标 —— 那正是"总是爱乱写代价"的根源（见 TONE_GUARD）。
 *
 * 每条 tone 会作为**最上位的创作方针**塞进篇章与章节提示词；
 * 「别往黑里滑」那一块跟着它一起发（`TONE_GUARD`，只这两个 builder）。
 * `auto` = 不设基调，沿用世界的自然走向。
 */
export const TONES = {
  auto: {
    label: '自动（按角色卡与当前剧情自己判断）',
    directive: '',
  },
  /**
   * ★ 0.34.0：重心是「**戏从哪儿来**」——轴不是"打不打"，而是"这一档里，一章的戏是什么形状"。
   *   写法刻意跟 `life` 保持一致（落到内容上、给一个具体的坏样子），
   *   因为只讲"世界很大、冲突很大、落点是人"时，模型接不上内容就自己填危机与见血。
   */
  event: {
    label: '大事件为主',
    directive: [
      '本故事的基调是**大事件为主**：一件够大的事横在他面前 —— 要跑一趟、找几个人、过几道坎才能了结。',
      '一章就是去处理**一件具体的事**：把一个人送到、把一样东西弄明白、把一场麻烦从身上摘掉；',
      '所以会有赶路、交涉、对峙、突围 —— 对手是**具体的人或势力**，有自己的目的与手段，会主动出手。',
      '「大」体现在**牵扯到的人多、地方远、时间紧**，不在流血多少。',
      '**允许并欢迎漂亮的解决**：赢一场、把事了结利落、被人服气 —— 不是每件事都得留个疤。',
    ].join('\n'),
  },
  /** 中间档：两种内容都要有、而且要**咬在一起**（不是时间上各占一半）。 */
  mixed: {
    label: '大事件与日常穿插',
    directive: [
      '本故事的基调是**大事件与日常穿插**：一边是要跑一趟、要动手才能了结的事，一边是一日三餐、交接班、熟客与节庆——**两样都要有**。',
      '大事来自外面：差事、追捕、对决、远方来的东西；日常来自身边：吃住、拌嘴、生意、旧识。',
      '**允许并欢迎松下来的段落**：事情办完后的那顿酒、出发前的那顿早饭、等消息的那几个晚上——但松下来不等于停下，身边的事照样在往前走。',
      '**「有大事」不等于「每章都在打」**：也**绝不要写成两块拼起来的东西**——一章打一场、下一章吃饭，两块互不相干。',
      '要的是**一个故事里两样都在**：日常里埋着那件大事的引线，那件事成与不成，都回到日常里（或好或坏）——而且**每一章自己都要是一个讲得完的故事**。',
    ].join('\n'),
  },
  life: {
    label: '日常为主',
    directive: [
      '本故事的基调是**日常为主**：没有拯救世界，但**一样要有真正在推进的矛盾**——',
      '矛盾来自人：钱、生计、差事、住处、家里的事、旧账、面子、谁欠了谁、谁瞒了谁。',
      '**允许并欢迎轻喜剧调味**：误会、错位、逞强、被当场拆穿、越想越乱 —— 但笑点来自局势，不靠谁变蠢。',
      '**「日常」不等于「没有冲突」**：它只是把规模放小、放到人身上。**绝不要写成没有张力的流水账**——',
      '吃饭、采买、当值各写一遍，却没有一件事在往哪儿去。',
    ].join('\n'),
  },
};
export function toneOf(value) {
  const key = String(value ?? '').trim();
  return Object.hasOwn(TONES, key) ? key : 'auto';
}

export function toneOptions() {
  return Object.entries(TONES).map(([value, item]) => ({ value, label: item.label }));
}

/** 基调方针文本（空串 = 不设基调）。 */
export function toneDirective(value) {
  const tone = TONES[toneOf(value)];
  return String(tone?.directive ?? '').trim();
}

export function emptyEpic() {
  return {
    [EP.title]: '',
    [EP.line]: '',
    [EP.chapters]: [],
    [EP.climax]: '',
    [EP.hooks]: [],
    [EP.ledger]: '',
    [EP.chapter]: 0,
    [EP.updated]: '',
  };
}

export function epicOf(root) {
  const ns = isPlainObject(root?.[NS]) ? root[NS] : null;
  const box = ns && isPlainObject(ns[EPIC]) ? ns[EPIC] : null;
  if (!box) return emptyEpic();
  const merged = { ...emptyEpic(), ...box };
  // ⚠ 老存档里这几条字段名不一样，读取时搬过来（**不**回写 MVU，避免每次心跳都动变量）；
  //   真正把键名换掉的是 migrateEpicKeys()（在 ensureNamespace 里跑一次）。
  //     · 「总纲」   → 「篇章」    （更早的改名）
  //     · 「走向」   → 「章内容」  （阶段思维 → 章表）
  if (!String(merged[EP.line] ?? '').trim()) {
    const legacy = String(unwrap(box[EP.lineLegacy]) ?? '').trim();
    if (legacy) merged[EP.line] = legacy;
  }
  if (!epicChapters(box).length) {
    const legacy = epicChapters({ [EP.chapters]: box?.[EP.chaptersLegacy] });
    if (legacy.length) merged[EP.chapters] = legacy;
  }
  return merged;
}

/**
 * 把**老存档里残留的旧键名**真的改掉：`史诗.总纲` → `史诗.篇章`（并清掉已废弃的 `史诗.赌注`）。
 *
 * ★ 为什么不能只在读取时兼容（补事故）：
 *   `epicOf()` 一直把老键搬进**内存里**的对象，值读得出来、面板也显示得对 —— 但 MVU 里那个键
 *   **仍然叫「总纲」**。于是有两处会一直露馅：
 *     · 酒馆的变量面板 / MVU 前端上，字段名就是「总纲」；
 *     · `[mvu_update]` 那张变量快照把 `总纲` 原样喂回模型，模型下一轮很可能照着吐 `总纲:` ——
 *       **自己喂自己**，不真改名就永远改不掉。
 *   所以这里在**变量本身**上改一次名。值不会丢：只有新键为空时才从老键搬。
 *
 * 纯函数（就地改 `ns`，不回写）：返回做了什么，调用方决定要不要落盘。
 *
 * @param {object} ns `stat_data.故事导演`
 * @returns {{changed: boolean, renamed: boolean, dropped: string[]}}
 */
export function migrateEpicKeys(ns) {
  const out = { changed: false, renamed: false, dropped: [] };
  const box = isPlainObject(ns?.[EPIC]) ? ns[EPIC] : null;
  if (!box) return out;
  const note = (what) => { out.renamed = true; out.renamedWhat.push(what); };
  out.renamedWhat = [];

  // ① 「总纲」→「篇章」
  if (Object.prototype.hasOwnProperty.call(box, EP.lineLegacy)) {
    const legacy = unwrap(box[EP.lineLegacy]);
    if (String(legacy ?? '').trim() && !String(unwrap(box[EP.line]) ?? '').trim()) {
      box[EP.line] = legacy;          // 原样搬（保住类型）
      note('总纲 → 篇章');
    }
    delete box[EP.lineLegacy];
    out.changed = true;
  }

  // ② 「走向」（原本是"3~4 个大阶段"，实际常被写成四段起承转合）→「章内容」（章表）
  if (Object.prototype.hasOwnProperty.call(box, EP.chaptersLegacy)) {
    const legacy = unwrap(box[EP.chaptersLegacy]);
    const hasLegacy = Array.isArray(legacy) ? legacy.length > 0 : String(legacy ?? '').trim() !== '';
    // ⚠ 这里必须看**新键本身**是不是空的，不能用 epicChapters()（它会回退读老键，
    //   于是永远"看起来有内容"，迁移就永远不搬 —— 踩过）。
    const rawNew = unwrap(box[EP.chapters]);
    const hasNew = Array.isArray(rawNew) ? rawNew.length > 0 : String(rawNew ?? '').trim() !== '';
    if (hasLegacy && !hasNew) {
      box[EP.chapters] = legacy;      // 原样搬：四段阶段 == 四章的内容，语义正好对上
      note('走向 → 章内容');
    }
    delete box[EP.chaptersLegacy];
    out.changed = true;
  }

  // ③ 清掉已经废弃的键：「赌注」（早已砍掉的一层）、「当前进程」（阶段思维，无信息量）
  for (const dead of ['赌注', '当前进程']) {
    if (Object.prototype.hasOwnProperty.call(box, dead)) {
      delete box[dead];
      out.dropped.push(dead);
      out.changed = true;
    }
  }
  return out;
}

/** 史诗是否已经有内容（决定要不要自动生成篇章）。 */
export function epicStarted(epic) {
  return !!String(unwrap(epic?.[EP.line]) ?? '').trim() || !!String(unwrap(epic?.[EP.title]) ?? '').trim();
}

/**
 * 「手动生成」弹窗里，用户填的要求 → 交给神谕的那段 userText。
 * 抽成纯函数是为了能离线测（弹窗本身要 DOM）。
 * 留空（或只有空白）→ 回空串，等于「不加要求，让它自己判断」。
 *
 * @param {string} raw 用户填的原文
 * @param {'epic'|'chapter'|'thread'|'side'|'interlude'} kind 生成的是哪一层（只影响那句话的措辞）
 */
export function userAskText(raw, kind = 'epic') {
  const ask = String(raw ?? '').trim();
  if (!ask) return '';
  // ★ 0.33.0：支线 / 插曲也有自己的「要求」了 —— 措辞要说对是哪一层。
  const what = kind === 'epic' ? '这条篇章'
    : kind === 'thread' ? '这条支线'
      : (kind === 'side' || kind === 'interlude') ? '这段插曲'
        // 细分是上游没有的任务，只有这一支是新增的（其余照上游原文）
        : kind === 'subdiv' ? '这一拍的细分'
          : '这一章';
  return `用户对${what}的要求与倾向（**优先满足**，与下面其它规则冲突时以它为准）：\n${ask}`;
}

/** 向后兼容的别名（篇章用）。 */
export function epicAskText(raw) {
  return userAskText(raw, 'epic');
}

/**
 * ★ **朱批**：用户对**上一版**的不满（"哪里不行"），与 `userAskText`（"我要什么"）语义不同。
 *
 * 为什么单独一条：只说「我想要什么」时，模型很容易上一版照抄、把新要求贴在旁边；
 * 点出「上一版哪里不行」它才知道要**动**哪里。所以这条措辞是命令式的 ——
 * 「新的一版必须照它改，不要只是换个说法」。
 *
 * 留空（或只有空白）→ 回空串，等于没批过。
 * 抽成纯函数是为了能离线测（弹窗本身要 DOM）。
 *
 * @param {string} raw 用户填的朱批原文
 * @param {'epic'|'chapter'|'thread'|'side'|'interlude'|'subdiv'} kind 批的是哪一层
 */
export function critiqueText(raw, kind = 'epic') {
  const text = String(raw ?? '').trim();
  if (!text) return '';
  const what = kind === 'epic' ? '这一部篇章（章表）'
    : kind === 'thread' ? '上一条支线'
      : (kind === 'side' || kind === 'interlude') ? '上一段插曲'
        // 细分是上游没有的任务，只有这一支是新增的（其余全部照上游原文）
        : kind === 'subdiv' ? '这一拍的细分'
          : '这一章的主线（拍列表）';
  return `=== 用户对上一版${what}的**朱批**（新的一版必须照它改，不要只是换个说法）===\n${text}`;
}

/** 绯慕浓度三档（点缀 / 均衡 / 浓郁）。 */
export const FEIMU_LEVELS = Object.freeze({
  light: '点缀',
  balanced: '均衡',
  rich: '浓郁',
});

/** 归一化风味开关对象（兼容空值、老存档与弹窗字段）。 */
export function normalizeStyleFlags(raw) {
  const src = raw && typeof raw === 'object' ? raw : {};
  const level = typeof src.feimuLevel === 'string' && Object.prototype.hasOwnProperty.call(FEIMU_LEVELS, src.feimuLevel)
    ? src.feimuLevel
    : 'balanced';
  return {
    weilan: Boolean(src.weilan),
    feimu: Boolean(src.feimu),
    feimuLevel: level,
  };
}

/** 是否启用了至少一项风味开关。 */
export function hasStyleFlags(raw) {
  const s = normalizeStyleFlags(raw);
  return s.weilan || s.feimu;
}

/** 风味开关的短摘要（给 UI 提示条与日志展示）。 */
export function styleFlagsSummary(raw) {
  const s = normalizeStyleFlags(raw);
  const parts = [];
  if (s.weilan) parts.push('微澜日常');
  if (s.feimu) parts.push(`绯慕·${FEIMU_LEVELS[s.feimuLevel]}`);
  return parts.join(' + ');
}

/** 弹窗内实时提示：告诉用户在当前层级下，勾选的风味具体怎么发力。 */
export function styleFlavorHint(raw, task = 'chapter') {
  const s = normalizeStyleFlags(raw);
  if (!s.weilan && !s.feimu) return '';
  const levelLabel = FEIMU_LEVELS[s.feimuLevel];
  const hints = [];
  if (s.weilan) {
    if (task === 'subdiv') hints.push('微澜（细拍）：启用人物唯一性检验与 7 维日常取材（反差、旧事回响、私下认真等），并在【导演着墨】里点名用小动作和反差慢写、段尾留可接的话茬');
    else if (task === 'epic') hints.push('微澜（篇章）：不破坏主线起承转合，在过渡、蓄力与余波章里给生活气息、旧诺回响与人物反差留出呼吸空间');
    else if (task === 'interlude') hints.push('微澜（间章）：把两条主线间的喘息写成人物私人生活、共同经历或旧事回响，展示正事之外鲜活的一面');
    else if (task === 'thread') hints.push('微澜（支线）：做成带反差、小秘密或私下努力的生活侧线，仍守住单一落点、一两拍收束');
    else if (task === 'side') hints.push('微澜（插曲）：写成轻巧的人物反差/旧事回响小切片，留有余味不推主线');
    else hints.push('微澜（本章）：守住每拍简练提纲，优先用日常反差、旧事回响、立场互换或小信息差来切入，避免生硬冲突');
  }
  if (s.feimu) {
    if (task === 'subdiv') hints.push(`绯慕·${levelLabel}（细拍）：按当前实际关系阶段自然切入暧昧互动（不靠跌倒/下雨/强行同房），在【导演着墨】里写透距离拉近与嘴硬试探，段尾留活口`);
    else if (task === 'epic') hints.push(`绯慕·${levelLabel}（篇章）：咬合五阶关系节奏，把感情弧光排进各章起承转合（埋偏爱→风波松防→余波跃升），不强行跳级`);
    else if (task === 'interlude') hints.push(`绯慕·${levelLabel}（间章）：围绕心动切片、独处契机、共同生活小习惯或化解误会展开，留足可回应的余温`);
    else if (task === 'thread') hints.push(`绯慕·${levelLabel}（支线）：写成可持续推进的感情羁绊/试探侧线，与主线互相牵引且不抢当前主线拍`);
    else if (task === 'side') hints.push(`绯慕·${levelLabel}（插曲）：聚焦轻巧心动瞬间、细小偏爱或嘴硬反差，保留退让与回应空间`);
    else hints.push(`绯慕·${levelLabel}（本章）：让感情拉扯与本章目标、行动后果或意外邀约交织，不替主角把表白或定情写死`);
  }
  if (s.weilan && s.feimu) hints.push('双开协同：把暧昧心动藏进生活反差、旧事回响与拌嘴照料之中（慢热日常/恋爱喜剧感）。');
  return hints.join('；');
}

/**
 * ★ 0.73.0：按任务层级分档生成「微澜日常」与「绯慕模式」的专属提示词块。
 *
 * 架构原则：共用内核（人物唯一性、反空壳日常、反烂俗亲密套路、边界留白）+ 按 4 种粒度
 * （细拍 / 本章节拍 / 间章支线插曲 / 篇章）分别改写落笔方式，避免大粒度写散、小粒度写空。
 *
 * @param {object|null|undefined} raw `{ weilan, feimu, feimuLevel }`
 * @param {'subdiv'|'chapter'|'interlude'|'thread'|'side'|'epic'} task
 * @param {{ budget?: number }} [opts]
 * @returns {string}
 */
export function styleDirectiveBlock(raw, task = 'chapter', opts = {}) {
  const s = normalizeStyleFlags(raw);
  if (!s.weilan && !s.feimu) return '';
  const summary = styleFlagsSummary(s);
  const budget = Math.max(0, Math.round(Number(opts?.budget) || 0));
  const lines = [
    `=== 额外风味指令（用户勾选：${summary}；与上方手写要求共同生效，若与手写要求或朱批冲突，一律以手写要求与朱批为准）===`,
  ];

  if (s.weilan) {
    lines.push(
      '【微澜日常 · 共用内核】',
      '- 人物唯一性检验：落笔前自查“把角色换成别人，这件事是否依然完全成立？”如果是，必须补上只属于这个人的小习惯、口头禅、被珍惜的物件、随口赌约、嘴硬反差或前文旧约。',
      '- 拒绝空壳日常：吃饭、散步、赶路、休整只有带来具体的人物反差、信息差、关系微澜或互动抓手时才写；删去只有天气、敲门、纯走流程的空壳流水账。',
    );
    if (task === 'subdiv') {
      lines.push(
        '【微澜 · 细拍专属落笔】',
        '- 善用以下 7 类日常切入维度按需组合（不必逐项套用），让每一段都鲜活且值得记住：',
        '  · 反差与立场交换：可靠的人遇上不擅长的小事，平时照顾别人的人忽然成了被照顾的一方（保留人物的能力与尊严）；',
        '  · 巧合与信息差：各自周密的安排刚好撞在一起，或旁人对一句玩笑另有理解（误会有可辨认来由，不靠全员迟钝拖长）；',
        '  · 小小的恶趣味：刚夸下的海口突然要兑现，想捉弄人反先露破绽，两人共同守住无伤大雅的小秘密；',
        '  · 旧事回响：随口提过的喜好被人记住、旧物有了新用处、过去的善意换来别出心裁的回礼（仅回收前文确有其事的细节）；',
        '  · 私人生活：有人为小事认真准备、私下练习、期待认可却不好开口；',
        '  · 共同经历：地方风俗、临时搭档、一起制作或收拾某件小事、分享习惯；',
        '  · 情绪微澜：轻微吃醋、暗自得意、疲惫时获得体谅、寻常动作透露出关系已悄悄改变。',
        '- 写入每段【导演着墨】：明确嘱托正文模型用人物的小动作、说话习惯与反差把过程写慢写细；段尾留一句可接的话或一个可回应的细节，顺接段尾留活口，不强行打断正事。',
      );
    } else if (task === 'epic') {
      lines.push(
        '【微澜 · 篇章专属落笔】',
        '- 绝不破坏整部主线的起承转合与大高潮，而是把控整部篇章的叙事基调与呼吸感：',
        '- 在起承过渡、大高潮前的蓄力以及大高潮后的余波章中，刻意为生活气息、旧物/旧诺回响与同伴反差留出结构位置，避免整部戏从头打到尾、只剩阴谋与危机。',
      );
    } else if (task === 'interlude') {
      lines.push(
        '【微澜 · 间章专属落笔】',
        '- 把两条主线之间的喘息写成人物的私人生活、共同经历、旧事回响或可爱反差，让玩家看到正事之外鲜活的人物切面；',
        '- 轻松温暖为主，顺手递出生活感与人情温度，绝不喧宾夺主或另起沉重主线。',
      );
    } else if (task === 'thread') {
      lines.push(
        '【微澜 · 支线专属落笔】',
        '- 把这条支线的切口做成带人物反差、小秘密、旧事回响、私下努力或地方风俗的生活侧线；',
        '- 仍严格守住支线定位（只给主线一个明确落点、一两拍收束），不要写成第二条苦大仇深的主线。',
      );
    } else if (task === 'side') {
      lines.push(
        '【微澜 · 插曲专属落笔】',
        '- 写成轻巧鲜活的人物反差、旧事回响或意外小巧合切片，一两个画面留足余味与可回应的话茬，不推进主线。',
      );
    } else {
      lines.push(
        '【微澜 · 本章节拍专属落笔】',
        '- 严格守住每拍 1~2 句（约 40~90 字）的简练提纲粒度，不要把节拍写散成碎碎念小作文；',
        '- 改为调整拍的切入角度与调性：优先用日常反差、旧事回响、立场互换、小信息差或共同小事来驱动局面推进，在严肃正事之间留出生活气息与人物温度，不强塞生硬冲突。',
      );
    }
  }

  if (s.feimu) {
    const level = s.feimuLevel;
    const levelLabel = FEIMU_LEVELS[level];
    lines.push(
      `【绯慕模式 · ${levelLabel} · 共用内核】`,
      '- 反烂俗套路：明确禁止动不动靠“跌倒、下雨、强行同房、失智/强迫”硬凑亲密；距离的改变必须有合乎当下场景与人物性格的真实来源。',
      '- 边界与留白：主动接近应有角色自己的理由，允许嘴硬、试探、不同反应与拒绝；尊重人物独立意愿与关系边界，绝不替 {{user}} 答应、回应或承诺，一次心动可以很短，始终保留回应、退让或顺势更进一步的空间。',
      '- 按当前实际关系阶段选切入点（绝不脱离前文越级强推）：',
      '  · 初识：因共同兴趣、临时搭档、错开日程或一项难题相遇，双方各有来意，留一个值得再见的细节；',
      '  · 熟人：打趣、被记住的喜好、刻意留座、旁人误解、分享私人爱好、意外撞上的小惊喜；',
      '  · 有好感：主动邀约、并肩照应、肢体距离借场景自然拉近，允许好胜的人嘴硬、爱调侃的人忽然认真；',
      '  · 暧昧期：借玩笑问出在意的事、因分别/错过/微妙吃醋或旁人打趣重新看待彼此，既有关系也可从共同生活新习惯、修复误会与未来安排继续生长；',
      '  · 对手/张力关系：从欣赏实力、价值碰撞或意外默契起步，保留各自立场。',
    );
    if (task === 'subdiv') {
      const ratio = level === 'light'
        ? (budget > 1 ? `本拍共 ${budget} 段中，仅安排 1 段顺带穿插细小偏爱或无意心动，其余段保持原拍重心` : '本拍仅顺带点缀一笔细小偏爱或无意心动，不改变原拍重心')
        : level === 'rich'
          ? (budget > 1 ? `本拍共 ${budget} 段中，多数或全部段均以感情互动、暧昧拉扯与亲密氛围为核心展开` : '本拍以感情互动、暧昧拉扯与亲密氛围为核心充分写透')
          : (budget > 1 ? `本拍共 ${budget} 段中，约半数段（约 ${Math.max(1, Math.round(budget * 0.5))} 段）明确承载暧昧互动与关系升温，其余段自然推进原拍局面` : '本拍将原拍推进与暧昧互动并重展开');
      lines.push(
        '【绯慕 · 细拍专属落笔】',
        `- 浓度配比（${levelLabel}）：${ratio}（若当下情境或人选确实不适合，以自然剧情补足，不硬塞）。`,
        '- 写入【导演着墨】：明确点名正文模型写透距离因何场景拉近、双方微动作与感官触动、嘴硬找补与心防松动的过程；同时严守段尾留活口，把尾巴停在气氛犹温、人还清醒的开放瞬间，交由 {{user}} 顺势继续或由下一段按需衔接。',
      );
    } else if (task === 'epic') {
      const epicRatio = level === 'light'
        ? '感情线作为主线暗流陪衬：在合适章节埋下偏爱、照应与心动伏笔，不喧宾夺主。'
        : level === 'rich'
          ? '感情升温与关系考验作为整部篇章的核心驱动力之一：多数章节都让情节推进与人物关系拉扯紧密绑定、层层递进。'
          : '剧情主线与感情线双线并进、互相牵引：前段埋下偏爱与试探，中段借共历风波松动心防，后段在余波中落定情感跨越。';
      lines.push(
        '【绯慕 · 篇章专属落笔】',
        `- 浓度定位（${levelLabel}）：${epicRatio}`,
        '- 与五阶关系锁协同：仍尊重当前真实起始关系与「单部最多跨 1 阶」的节奏底线（除非上方用户手写要求明确要快速升温），把原本容易被主线挤到边角的感情弧光正式排进各章的起承转合中，自然生长、不强行降智跳级。',
      );
    } else if (task === 'interlude' || task === 'side') {
      const gapRatio = level === 'light'
        ? '在日常画面中顺带点缀一处细小偏爱、被记住的习惯或短暂心动。'
        : level === 'rich'
          ? '以心动切片、独处契机、亲密照应、共同生活小习惯或化解误会为主轴，把暧昧氛围铺足。'
          : '日常呼吸与情感互动并重，借轻松相处递出自然的独处契机、试探与心防松动。';
      lines.push(
        `【绯慕 · ${task === 'interlude' ? '间章' : '插曲'}专属落笔】`,
        `- 浓度定位（${levelLabel}）：${gapRatio}保留可接续、可退让的余温，不把关系结果写死。`,
      );
    } else if (task === 'thread') {
      const threadRatio = level === 'light'
        ? '在主线服务落点之外顺带添一笔人物私心、偏爱或微妙试探。'
        : level === 'rich'
          ? '直接写成一条围绕关系试探、偏爱护短、旧情/误会化解或双向奔赴的感情羁绊支线，与主线互相牵引。'
          : '让这条支线兼顾主线落点与人物感情拉扯（合作、护短、试探或意外邀约），一两拍收束且留有余韵。';
      lines.push(
        '【绯慕 · 支线专属落笔】',
        `- 浓度定位（${levelLabel}）：${threadRatio}不抢主线当下那一拍的戏。`,
      );
    } else {
      const chapRatio = level === 'light'
        ? (budget > 1 ? `本章 ${budget} 拍中留 1 拍情感点睛，其余拍按常规推进` : '本章顺带留一笔情感点睛，不喧宾夺主')
        : level === 'rich'
          ? '感情互动、试探拉扯与关系变化直接作为本章核心主轴之一，多数拍都与情感推进交织'
          : (budget > 1 ? `本章 ${budget} 拍中约半数拍（约 ${Math.max(1, Math.round(budget * 0.5))} 拍）交织关系升温、意外邀约或立场碰撞下的心防松动` : '本章将正事推进与感情拉扯并重交织');
      lines.push(
        '【绯慕 · 本章节拍专属落笔】',
        `- 浓度配比（${levelLabel}）：${chapRatio}（仍严格守住每拍 1~2 句简练提纲，不写小作文）。`,
        '- 让感情拉扯与本章目标、行动后果、意外邀约或立场碰撞自然交织，遇表白、定情或亲密升级等关键节点一律停在开放路口，绝不替 {{user}} 把关系结果写死。',
      );
    }
  }

  if (s.weilan && s.feimu) {
    lines.push('【微澜 × 绯慕协同】两者同时开启时，把暧昧与心动藏进生活反差、旧事回响与拌嘴照料之中（偏恋爱喜剧 / 慢热日常拉扯感），甜而不腻、自然流动。');
  }
  return lines.join('\n');
}
/**
 * ★ **章表**：这个篇章由几章组成、每一章讲什么。
 *
 * 一段 = 一章的内容。长度就是「这一册一共几章」——不另存一个「共几章」，
 * 免得设置改了、字段和实际条数打架。
 *
 * ⚠ 兼容老键「走向」：老存档里那些「1. 起：… 2. 承：…」四段，**正好就等于四章的内容**，
 *   读取时按它读（真正改名的是 migrateEpicKeys()）。
 *   但**不要**再把新写的内容当"阶段"用：它是章表，不是一条正在推进的线。
 */
export function epicChapters(epic) {
  const raw = unwrap(epic?.[EP.chapters]);
  const pick = (value) => (Array.isArray(value)
    ? value
      .map((item) => (isPlainObject(item) ? String(unwrap(item.value ?? item.内容 ?? item.text ?? '')) : String(unwrap(item) ?? '')))
      .map((text) => text.trim())
      .filter(Boolean)
    : splitBeats(value));
  const mine = pick(raw);
  if (mine.length) return mine;
  return pick(unwrap(epic?.[EP.chaptersLegacy]));
}

/** 老名字，保留给还在用的调用方（语义已改成"章表"）。 */
export const epicMovements = epicChapters;

/** 这部大故事的大高潮落在哪一章 / 是哪一场（空串 = 还没定）。 */
export function epicClimax(epic) {
  return String(unwrap(epic?.[EP.climax]) ?? '').trim();
}

/** 这个篇章一共几章（= 章表条数）。 */
export function epicChapterCount(epic) {
  return epicChapters(epic).length;
}

/** 这个篇章写完了吗（章表排满了）。没有章表时不算写完。 */
export function epicFinished(epic) {
  const total = epicChapterCount(epic);
  return total > 0 && epicChapter(epic) >= total;
}

export function epicHooks(epic) {
  const raw = unwrap(epic?.[EP.hooks]);
  if (Array.isArray(raw)) {
    return raw.map((item) => String(unwrap(isPlainObject(item) ? (item.value ?? item.内容) : item) ?? '').trim()).filter(Boolean);
  }
  return splitBeats(raw);
}

/** 这个篇章已经写到章表里的第几章（用来判断要不要在开新章前重新校准、以及这一册写完没有）。 */
export function epicChapter(epic) {
  return Math.max(0, Math.round(toNumber(epic?.[EP.chapter], 0)));
}

/** 同义名（新代码用这个说法读起来更顺）。 */
export const epicWritten = epicChapter;

/**
 * 把篇章渲染成给**导演层（面板 / 诊断）**看的一节：这是一部什么故事、章表、进度。
 *
 * ⚠ **不要把它注入正文** —— 篇章不进正文注入（见 buildInjection 里的注释）：
 *   叙事者一眼看完整条长线的走向与结局，就会急着把剧情往前赶、伏笔还没铺就被兑现。
 *   这一节只是给人看的；叙事者那边只有「这一章」。
 */
export function renderEpicSection(epic, { chapterCap = 24, banUserAction = true } = {}) {
  const lines = [];
  if (!epicStarted(epic)) return { lines, started: false };
  const title = String(unwrap(epic[EP.title]) ?? '').trim();
  const line = String(unwrap(epic[EP.line]) ?? '').trim();
  const climax = epicClimax(epic);
  const ledger = String(unwrap(epic[EP.ledger]) ?? '').trim();
  const chapters = epicChapters(epic).slice(0, Math.max(1, chapterCap));
  const hooks = epicHooks(epic).slice(0, 6);
  const written = epicWritten(epic);

  lines.push('【篇章 · 导演层视图】');
  if (title) lines.push(`《${title}》`);
  if (line) lines.push(`在争什么：${line}`);
  if (climax) lines.push(`大高潮：${climax}`);
  if (chapters.length) {
    lines.push(`章内容（共 ${epicChapterCount(epic)} 章，已写到第 ${written} 章）：`);
    for (let i = 0; i < chapters.length; i++) {
      const mark = i + 1 <= written ? '✔' : (i + 1 === written + 1 ? '▶' : '·');
      lines.push(`　${mark} 第 ${i + 1} 章：${chapters[i]}`);
    }
  }
  if (hooks.length) lines.push(`埋着的伏笔：${hooks.join('；')}`);
  if (ledger) lines.push(`既成事实：${ledger}`);
  return { lines, started: true };
}

/** 面板上的「采用」按钮要用的东西：把 <StoryEpic> 区块变成可落盘的对象。 */
export function epicFromBlock(raw, { chapter = 0 } = {}) {
  const attrs = parseAttributes(raw, { fields: DESIGN_FIELDS.epic });
  // 章表：新标签「章内容」优先，老标签「走向」也认（模型偶尔还按老格式吐）
  const chapters = splitBeats(attrOf(attrs, '章内容', '章节表', '章', 'chapters', '走向', 'movements') || '');
  const hooks = (attrOf(attrs, '伏笔', 'hooks') || '')
    .split(/[；;\n]/)
    .map((text) => text.trim())
    .filter(Boolean);
  return {
    ...emptyEpic(),
    [EP.title]: sanitize(attrOf(attrs, '标题', 'title'), 60),
    [EP.line]: sanitize(attrOf(attrs, '篇章', '总纲', '纲', 'line'), 1200),
    [EP.chapters]: chapters.map((text) => sanitize(text, 2000)).slice(0, 24),
    [EP.climax]: sanitize(attrOf(attrs, '大高潮', '高潮', 'climax'), 360),
    [EP.hooks]: hooks.map((text) => sanitize(text, 600)).slice(0, 8),
    [EP.ledger]: sanitize(attrOf(attrs, '既成事实', '事实', 'ledger'), 1800),
    [EP.chapter]: Math.max(0, Math.round(Number(chapter) || 0)),
    [EP.updated]: new Date().toISOString(),
  };
}

/**
 * 「间章」——与主线**互斥**的另一种幕。
 *
 * 主线一章收尾后，场子不该空着：这段时间交给间章，演日常、顺手埋伏笔。
 * 与主线最大的不同：**它不要求跑完拍**。节拍列出来是给叙事者参考的日常素材，
 * 什么时候够了由正文模型说了算（写 `可回主线`），到点就回到主线。
 */
export const INTERLUDE = '间章';
export const IL = {
  active: '进行中',
  title: '标题',
  scene: '场合',
  beats: '拍',
  beat: '当前拍',
  beatDone: '本拍已落',
  done: '已演够',
  ready: '可回主线',
  note: '说明',
  started: '开始',
};

export function emptyInterlude() {
  return {
    [IL.active]: false,
    [IL.title]: '',
    [IL.scene]: '',
    [IL.beats]: [],
    [IL.beat]: 1,
    [IL.beatDone]: false,
    [IL.done]: false,
    [IL.ready]: false,
    [IL.note]: '',
    [IL.started]: '',
  };
}

/** 取间章对象（没有就给一份默认形状）。 */
export function interludeChapterOf(root) {
  const ns = isPlainObject(root?.[NS]) ? root[NS] : null;
  const box = ns && isPlainObject(ns[INTERLUDE]) ? ns[INTERLUDE] : null;
  return box ? { ...emptyInterlude(), ...box } : emptyInterlude();
}

export function interludeActive(root) {
  return truthy(interludeChapterOf(root)[IL.active]);
}

export function interludeBeatsOf(chapter) {
  const beats = unwrap(chapter?.[IL.beats]);
  if (Array.isArray(beats)) {
    return beats
      .map((item) => (isPlainObject(item) ? String(unwrap(item.value ?? item.内容 ?? item.text ?? '')) : String(unwrap(item) ?? '')))
      .map((text) => text.trim())
      .filter(Boolean);
  }
  return splitBeats(beats);
}

export function interludeBeat(chapter) {
  return Math.max(1, Math.round(toNumber(chapter?.[IL.beat], 1)));
}

export const INTERLUDE_FIELDS = {
  title: '标题',
  status: '状态',
  after: '接在',
  beat: '内容',
  done: '已落',
};

// ───────────────────────────── 基础工具 ─────────────────────────────

export function isPlainObject(value) {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

/** MVU 的字段值可能是 { value, ... } 包装，取里层的真值。 */
export function unwrap(value) {
  if (isPlainObject(value) && 'value' in value) return value.value;
  return value;
}

/** 递归解包（打印用）。 */
export function unwrapDeep(value, depth = 0) {
  if (depth > 8) return value;
  if (Array.isArray(value)) return value.map((item) => unwrapDeep(item, depth + 1));
  if (isPlainObject(value)) {
    const out = {};
    for (const [key, item] of Object.entries(value)) {
      if (typeof key === 'string' && key.startsWith('$')) continue;
      out[key] = unwrapDeep(item, depth + 1);
    }
    return out;
  }
  return unwrap(value);
}

export function display(value) {
  const raw = unwrap(value);
  if (raw === undefined || raw === null) return '—';
  if (typeof raw === 'object') {
    try { return JSON.stringify(raw); } catch { return String(raw); }
  }
  return String(raw);
}

export function toNumber(value, fallback = 0) {
  const raw = unwrap(value);
  if (typeof raw === 'number' && Number.isFinite(raw)) return raw;
  const text = String(raw ?? '').trim();
  if (!text) return fallback;
  const num = Number(text.replace(/[^\d.+-]/g, ''));
  return Number.isFinite(num) ? num : fallback;
}

export function truthy(value) {
  const raw = unwrap(value);
  if (typeof raw === 'boolean') return raw;
  if (typeof raw === 'number') return raw !== 0;
  const text = String(raw ?? '').trim().toLowerCase();
  return ['true', '1', 'yes', 'y', '是', '真', '已', 'on', 'done'].includes(text);
}

export const isMetaKey = (key) => typeof key === 'string' && key.startsWith('$');

/**
 * 把一段文本裁到 limit 个字符，**保留最近的部分**（砍掉前面的）。
 *
 * 为什么要跟 `capText` 分开：`capText` 保留首尾、挖中间 —— 对世界书那种"条目并列"的文本没问题，
 * 但对话记录是**旧 → 新**接起来的，挖中间会把最近的几楼连着挖掉，模型看到的是"很早的几楼 + 最后一楼"，
 * 中间那段发生了什么它完全不知道。所以对话一律从**末尾**往前装满，前面接一句省略标注。
 * 切点尽量落在一条消息的分界（`\n\n`）上，不要从人名中间切。
 */
export function capTextTail(text, limit) {
  const raw = String(text ?? '');
  if (!Number.isFinite(limit) || limit <= 0 || raw.length <= limit) return raw;
  let cut = raw.length - limit;
  const boundary = raw.indexOf('\n\n', cut);
  if (boundary >= 0 && boundary - cut <= 400) cut = boundary + 2;
  return `…（更早的 ${cut} 字已省略）…\n${raw.slice(cut)}`;
}

/** 把一段文本裁到 limit 个字符（保留首尾，中间打省略标记）。 */
export function capText(text, limit) {
  const raw = String(text ?? '');
  if (!Number.isFinite(limit) || limit <= 0 || raw.length <= limit) return raw;
  const head = Math.max(0, Math.floor(limit * 0.7));
  const tail = Math.max(0, limit - head - 20);
  return `${raw.slice(0, head)}\n…（中间省略 ${raw.length - head - tail} 字）…\n${raw.slice(raw.length - tail)}`;
}

// ───────────────────────────── 拍 ─────────────────────────────

/**
 * 把一段「拍」文本拆成有序列表，两种写法都认：
 *   A. 多行编号：`1. …\n2. …`（每项可以继续换行，直到下一个编号）
 *   B. 单行分号：`一拍：…；二拍：…；`
 * 认不出编号就整段当作一拍返回（宁可少拆也不要拆错）。
 */
export function splitBeats(text) {
  const raw = String(text ?? '').replace(/\r/g, '').trim();
  if (!raw) return [];
  const MARKER = /(?:^|[;；\s])(?:第\s*)?(?:\d{1,2}|[一二三四五六七八九十]{1,3})\s*(?:拍|步|节|幕)?\s*[.、．)）:：]\s*/g;

  // A. 多行编号
  const lines = raw.split('\n');
  const items = [];
  let current = null;
  for (const line of lines) {
    const match = line.match(/^\s*(?:第\s*)?(\d{1,2}|[一二三四五六七八九十]{1,3})\s*(?:拍|步|节|幕)?\s*[.、．)）:：]\s*(.*)$/);
    if (match) {
      if (current) items.push(current);
      current = { no: beatNumber(match[1]), text: String(match[2] ?? '').trim() };
      continue;
    }
    if (current) current.text = `${current.text}\n${line.trim()}`.trim();
  }
  if (current) items.push(current);
  if (items.length >= 1) {
    const ordered = items.slice().sort((a, b) => a.no - b.no);
    // 编号必须从 1 起连续，否则可能把正文里别的编号行误当拍
    if (ordered.every((item, index) => item.no === index + 1) &&
      (items.length > 1 || [...raw.matchAll(MARKER)].length === 1)) {
      return ordered.map((item) => item.text.replace(/\n+/g, ' ').trim()).filter(Boolean);
    }
  }

  // B. 全平铺的编号列表：`1. 甲 2. 乙 3. 丙` / `一拍：甲；二拍：乙`
  //    先按分号切（`一拍：` 这种中文序数写法），不行再按行内的编号标记切。
  const flat = raw.replace(/\n+/g, ' ').trim();

  const bySemicolon = flat
    .split(/[;；]/)
    .map((part) => part.trim())
    .filter(Boolean)
    .map((part) => part.replace(/^(?:第\s*)?(?:\d{1,2}|[一二三四五六七八九十]{1,3})\s*(?:拍|步|节|幕)?\s*[.、．)）:：]\s*/, '').trim())
    .filter(Boolean);
  if (bySemicolon.length >= 2) return bySemicolon;

  const marks = [...flat.matchAll(MARKER)];
  if (marks.length >= 2) {
    const collected = [];
    for (let i = 0; i < marks.length; i++) {
      const start = marks[i].index + marks[i][0].length;
      const end = i + 1 < marks.length ? marks[i + 1].index : flat.length;
      const text = flat.slice(start, end).trim();
      if (text) collected.push(text);
    }
    if (collected.length >= 2) return collected;
  }

  if (items.length >= 1) return items.map((item) => item.text.replace(/\n+/g, ' ').trim()).filter(Boolean);
  return [flat];
}

function beatNumber(token) {
  const text = String(token ?? '').trim();
  if (/^\d+$/.test(text)) return Number(text);
  const digits = '零一二三四五六七八九';
  if (text.length === 1) {
    const index = digits.indexOf(text);
    return index >= 0 ? index : NaN;
  }
  if (text === '十') return 10;
  if (text.startsWith('十')) return 10 + (digits.indexOf(text[1]) || 0);
  if (text.endsWith('十')) return (digits.indexOf(text[0]) || 0) * 10;
  if (text.includes('十')) {
    const [tens, ones] = text.split('十');
    return (digits.indexOf(tens) || 0) * 10 + (digits.indexOf(ones) || 0);
  }
  return NaN;
}

/** 把一条主线里的拍取出来（优先数组，其次字符串）。 */
export function beatsOf(target) {
  const beats = unwrap(target?.[MAIN_BEATS]);
  if (Array.isArray(beats)) {
    return beats
      .map((item) => {
        if (typeof item === 'string') return item.trim();
        if (isPlainObject(item)) return String(unwrap(item.value ?? item.内容 ?? item.text ?? '')).trim();
        return String(unwrap(item) ?? '').trim();
      })
      .filter(Boolean);
  }
  return splitBeats(beats);
}

/** 与拍号一一对应；保留空位，避免后面的锚点错配到前一拍。 */
export function anchorsOf(target) {
  const raw = unwrap(target?.[MAIN_ANCHORS]);
  if (Array.isArray(raw)) return raw.map((item) => String(unwrap(item) ?? '').trim());
  const text = String(raw ?? '').replace(/\r/g, '').trim();
  if (!text) return [];
  const marks = [...text.matchAll(/^[ \t]*(?:第[ \t]*)?(\d{1,2})[ \t]*(?:拍)?[ \t]*[.、．)）:：][ \t]*/gm)];
  if (!marks.length) return [text];
  const anchors = [];
  for (const [i, mark] of marks.entries()) {
    const index = Number(mark[1]) - 1;
    if (index < 0 || Object.hasOwn(anchors, index)) return [];
    anchors[index] = text.slice(mark.index + mark[0].length, marks[i + 1]?.index ?? text.length).replace(/\n+/g, ' ').trim();
  }
  return Array.from(anchors, (anchor) => anchor || '');
}

/** 旧章表未存锚点时沿用当前拍，不为兼容旧存档额外请求模型。 */
export function currentAnchor(main) {
  const index = currentBeat(main) - 1;
  const beat = beatsOf(main)[index];
  return beat ? anchorsOf(main)[index] || beat : '';
}

export const OUTLINE_STAGES = ['前提', '触发', '反应', '结果'];

/** 强化模式使用的软校验：多个独立结果应拆到不同拍，不能靠一个锚点一次包办。 */
export function outlineAnchorIssue(anchor) {
  const text = String(anchor ?? '').trim();
  if (!text) return '';
  const clauses = text.split(/[；;\n]+/).map((part) => part.trim()).filter(Boolean);
  return clauses.length > 1
    ? '剧情锚点包含多个分句。每拍只写一个可验证结果；若这些分句是两个独立局面变化，请拆到后续拍，分号只用于补充同一结果所需的证据。'
    : '';
}

const compactReceiptText = (value) => String(value ?? '')
  .replace(/[「」『』“”"'《》]/g, '')
  .replace(/\s+/g, '')
  .trim();

/**
 * 解析强化模式下正文模型的隐藏自检回执。
 * 只提供最小结构门控，不尝试替代语义判断；字段不完整时不授权落拍。
 */
export function parseOutlineReceipt(raw, anchor) {
  const text = String(raw ?? '').replace(/\r/g, '').trim();
  const read = (label) => {
    for (const line of text.split('\n')) {
      const at = line.indexOf(label);
      if (at >= 0) return line.slice(at + label.length).replace(/^\s*[:：]\s*/, '').trim();
    }
    return '';
  };
  const anchorText = read('当前拍锚点') || read('剧情锚点') || read('锚点');
  const stageText = read('本轮推进层级');
  const completeText = read('本拍完成');
  const evidence = read('完成证据');
  const stage = OUTLINE_STAGES.find((item) => stageText.includes(item)) || '';
  const complete = /^(是|完成|已完成|true|yes)/i.test(completeText);
  const completeDeclared = !/[\/／]/.test(completeText)
    && /^(是|否|完成|未完成|已完成|true|false|yes|no)/i.test(completeText);
  const hasEvidence = Boolean(evidence)
    && !/^(无|没有|暂无|不适用|n\/a|none|…|\.{3}|〔)/i.test(evidence);
  const expected = compactReceiptText(anchor);
  const received = compactReceiptText(anchorText);
  const anchorMatched = Boolean(expected && received && (received === expected || received.includes(expected)));
  const conclusions = [...text.matchAll(/结论\s*[:：]/g)];
  const tail = conclusions.length ? text.slice(conclusions.at(-1).index) : '';
  const state = REVIEW_STATES.find((item) => tail.includes(item)) || '';
  const present = Boolean(anchorText || stageText || completeText || evidence);
  const valid = present && anchorMatched && Boolean(stage) && completeDeclared && Boolean(state);
  return {
    present,
    valid,
    anchorMatched,
    stage,
    complete,
    evidence,
    hasEvidence,
    state,
    landed: valid && stage === '结果' && complete && hasEvidence
      && (state === REVIEW_PASS || state === REVIEW_ADJUST),
  };
}

/** P2 的最小严格门控：只有强化自检明确证明“结果成立且有证据”才放行。 */
export function outlineReceiptAllowsLanding(receipt) {
  return Boolean(receipt?.valid && receipt?.landed
    && (receipt?.state === REVIEW_PASS || receipt?.state === REVIEW_ADJUST));
}

/** 前置补充内容不参与剧情解析；未闭合时也不把其中的示例当作真实结果。 */
export function stripPreThink(text) {
  return String(text ?? '').replace(/<preThink\b[^>]*>[\s\S]*?(?:<\/preThink\s*>|$)/gi, '');
}

export function storyAuditVerdict(text) {
  return String((stripPreThink(text).match(/检查[:：]\s*([^\n]+)/) || [])[1] ?? '').trim();
}

/** 解析模型的 <StoryChapters> / <StoryThreads> / <StoryInterlude> 区块。 */
export function parseBlocks(text, tag) {
  const source = stripPreThink(text);
  const pattern = new RegExp(`<${tag}[^>]*>([\\s\\S]*?)<\\/${tag}>`, 'gi');
  const out = [];
  for (const match of source.matchAll(pattern)) out.push(match[1]);
  return out;
}

/**
 * 逐字段拆一个区块。属性行写法：`标题: xxx` / `标题：xxx` / `标题="xxx"`，
 * 值可以跨行，直到下一个 `字段:` 或 `字段=` 行出现。
 *
 * ★ 0.38.8（别人报的「没解析到 <StoryEpic> 区块，换什么都没用」）：
 *   **字段名上那些 markdown 装饰一律先扒掉再认。** 原来只认「行首就是字段名」，
 *   于是下面这些写法全都解析不出来 —— 而它们在实际模型输出里非常常见：
 *     `**标题**: …`   `- 标题: …`   `### 标题：…`   `> 标题: …`
 *   区块明明在、字段明明在，只是多了层装饰；报出来却是「没解析到区块」，
 *   把排查方向整个带偏（用户换模型、换预设，当然都没用）。
 */
export function parseAttributes(raw, { fields = null } = {}) {
  let text = String(raw ?? '').replace(/\r/g, '');
  // 调用方可能把整块（含 <StoryChapters> 围栏）传进来，也可能只传内层文本（此时结尾会带一个
  // 孤零零的 </StoryChapters>）。两种都先清掉，否则闭合标签会被算进最后一个字段的值里。
  text = text.replace(/<\/?[A-Za-z][A-Za-z0-9_-]{0,30}>/g, ' ').trim();
  // 字段值可以跨行：终止于「下一行的字段名」或「真正的字符串结尾」。
  // ⚠ 这里不能用 `\n*$`——正则带 m 标志时 `$` 会匹配每一个行尾，值会在第一行就被截断
  //（模型把 `拍` 写成多行编号列表时，那样只会留下第一拍）。
  // 行首允许的装饰：列表符 / 引用符 / 标题井号 / 加粗星号（顺序不敏感，叠着写也认）。
  const DECOR = '(?:[-*+][ \\t]+|>+[ \\t]*|#{1,6}[ \\t]*|\\*{1,3}[ \\t]*|[ \\t])*';
  const field = fields?.length ? '(?:'+fields.map(value=>value.replace(/[.*+?^${}()|[\]\\]/g,'\\$&')).join('|')+')' : '[\\p{Script=Han}A-Za-z_]{1,12}';
  const re = new RegExp(`^${DECOR}(${field})\\*{0,3}[ \\t]*[:：=][ \\t]*([\\s\\S]*?)(?=\\n${DECOR}${field}\\*{0,3}[ \\t]*[:：=]|(?![\\s\\S]))`, fields?.length ? 'gmiu' : 'gmu');
  const out = {};
  for (const match of text.matchAll(re)) {
    const key = match[1].trim();
    let value = String(match[2] ?? '').trim();
    // 值上的装饰也扒掉：包裹的引号 / 加粗星号 / 行内反引号。
    value = value.replace(/^["'「『`*]+/, '').replace(/["'」』`*]+$/, '').trim();
    if (!key) continue;
    out[key] = value;
    out[key.toLowerCase()] = value;
  }
  return out;
}

/** 从一个区块里取字段（中英键都认）。 */
export function attrOf(attrs, ...names) {
  for (const name of names) {
    if (attrs && Object.hasOwn(attrs, name)) {
      const value = attrs[name];
      if (value !== undefined && value !== null && String(value).trim() !== '') return String(value).trim();
    }
  }
  return '';
}

// ───────────────────────────── 数据读写 ─────────────────────────────

export function emptyMain() {
  return {
    [MAIN_TITLE]: '',
    [MAIN_ARC]: '',
    [MAIN_SCOPE]: '',
    [MAIN_GOAL]: '',
    [MAIN_BEATS]: [],
    [MAIN_ANCHORS]: [],
    [KEY_BEAT]: 1,
    [KEY_BEAT_DONE]: false,
    [KEY_CHAPTER_DONE]: false,
    [KEY_READY]: false,
    [KEY_REVIEW]: REVIEW_PASS,
    [KEY_REVIEW_NOTE]: '',
    [MAIN_STARTED]: '',
    [MAIN_ENDED]: '',
    // ★ 0.51.0 / 0.52.0：换篇章 / 清空主线时把细分一起带走（它挂的是旧那几拍）。
    [SUBDIV]: null,
    [SUBDIV_TABLE]: null,
  };
}

export function mainOf(root) {
  const ns = isPlainObject(root?.[NS]) ? root[NS] : null;
  const main = ns && isPlainObject(ns.主线) ? ns.主线 : null;
  return main ? { ...emptyMain(), ...main } : emptyMain();
}

export function listOf(root, kind) {
  const ns = isPlainObject(root?.[NS]) ? root[NS] : null;
  const box = ns && isPlainObject(ns[kind]) ? ns[kind] : {};
  const out = [];
  for (const [id, value] of Object.entries(box)) {
    if (isMetaKey(id) || !isPlainObject(value)) continue;
    out.push({ id, ...value });
  }
  return out;
}

/** 主线当前拍（1 起）。 */
export function currentBeat(main) {
  return Math.max(1, Math.round(toNumber(main?.[KEY_BEAT], 1)));
}

export function reviewStateOf(main) {
  const raw = String(display(main?.[KEY_REVIEW] ?? '')).trim();
  return REVIEW_STATES.includes(raw) ? raw : REVIEW_PASS;
}

export function reviewNoteOf(main) {
  const raw = main?.[KEY_REVIEW_NOTE];
  const text = String(unwrap(raw) ?? '').trim();
  return text;
}

/** 一条支线是否还「活着」（可以被注入）。 */
export function isLiveThread(thread) {
  const status = String(display(thread?.[THREAD_FIELDS.status] ?? '')).trim();
  return status === STATUS_ACTIVE || status === STATUS_PENDING;
}

export function threadLanded(thread) {
  return truthy(thread?.[THREAD_FIELDS.done]);
}

export function interludeLanded(interlude) {
  return truthy(interlude?.[INTERLUDE_FIELDS.done]);
}

export function interludePending(interlude) {
  if (interludeLanded(interlude)) return false;
  const status = String(display(interlude?.[INTERLUDE_FIELDS.status] ?? '')).trim();
  // 「已完成 / 已跳过」都算走完了 —— 模型可能只写状态不写「已落」，只认「已落」会让它永远占着配额。
  return status !== STATUS_DONE && status !== STATUS_SKIPPED;
}

/** 取「接在」字段里的主线拍号；认不出返回 0（＝不看位置，随时可演）。 */
export function interludeAfter(interlude) {
  const raw = display(interlude?.[INTERLUDE_FIELDS.after] ?? '');
  const match = String(raw).match(/(\d{1,3})/);
  return match ? Number(match[1]) : 0;
}

/** 生成一个稳定且不撞车的编号（支线 t1、t2…；插曲 i1、i2…）。 */
export function nextId(used, prefix) {
  const set = new Set(Array.isArray(used) ? used.map(String) : []);
  let index = 1;
  while (set.has(`${prefix}${index}`)) index++;
  return `${prefix}${index}`;
}

/** 已有的全部标题（做去重用）。 */
export function takenTitles(root) {
  const titles = [];
  const main = mainOf(root);
  if (String(unwrap(main[MAIN_TITLE]) ?? '').trim()) titles.push(String(unwrap(main[MAIN_TITLE])).trim());
  if (String(unwrap(main[MAIN_ARC]) ?? '').trim()) titles.push(String(unwrap(main[MAIN_ARC])).trim());
  for (const thread of listOf(root, '支线')) titles.push(String(unwrap(thread[THREAD_FIELDS.title]) ?? '').trim());
  for (const interlude of listOf(root, '插曲')) titles.push(String(unwrap(interlude[INTERLUDE_FIELDS.title]) ?? '').trim());
  return titles.filter(Boolean);
}

// ───────────────────────────── 注入渲染 ─────────────────────────────

/**
 * 注入的抬头 + 落地方式。
 * @param {boolean} banUserAction 是否强制「不安排 {{user}} 行为」。
 *   ⚠ 关掉之后导演就可能替玩家写行为 —— 默认必须开着，这是引擎问题不是口味问题。
 * @param {'main'|'interlude'} mode 当前是哪种幕（间章时抬头要说清主线正收着）。
 */
export function renderInjectionHeader({ banUserAction = true, mode = 'main' } = {}) {
  const lines = [
    '<story_director_status>',
    '【故事导演 · 幕后引导】以下内容是导演给你的**演出计划**，不是台词、不要复述、不要写进正文。',
  ];
  if (mode === 'interlude') {
    lines.push('【当前幕：间章】主线暂时收着（它已经在章节史里），这几轮演**日常**：生活质感、人物侧面、顺手埋线。');
    lines.push('⚠ 这段日常**接着刚收尾的那一章往下走**：人、地方、气氛都从那里延续过来 —— **不要跳到别处、不要写与主角团无关的陌生人视角**。');
    lines.push('间章**不推进主线**，也**不要求演完** —— 演够了随时可以收尾回主线（注入里会写怎么写）。');
  } else {
    lines.push('【当前幕：主线】按下面这一章推进。');
  }
  if (banUserAction) {
    lines.push(
      '【落地方式】剧情由**世界里发生了什么 + 别人的行动 + 埋下的伏笔**推动：你要写的是「谁做了什么、于是局面变成什么样」。',
      '**绝不安排 {{user}} 的行为**：不替他说话、不替他做决定、不替他表态，也不要写「等他…之后…」。把局面摆到他面前，怎么走由他自己决定。',
    );
  } else {
    lines.push(
      '【落地方式】剧情由**世界里发生了什么 + 别人的行动 + 埋下的伏笔**推动：你要写的是「谁做了什么、于是局面变成什么样」。',
    );
  }
  return lines;
}

/**
 * 主线区块：整条线的拍列表 + 本轮聚焦哪一拍 + 落拍回报怎么写。
 */
export function renderMainSection(main, { maxBeats = 8, root = null, banUserAction = true, focusStale = '', setupNote = '', beatNote = '', landedHold = '', strengthenOutline = false, outlineHold = '' } = {}) {
  const lines = [];
  const title = String(unwrap(main[MAIN_TITLE]) ?? '').trim();
  const arc = String(unwrap(main[MAIN_ARC]) ?? '').trim();
  const goal = String(unwrap(main[MAIN_GOAL]) ?? '').trim();
  const scope = String(unwrap(main[MAIN_SCOPE]) ?? '').trim();
  const beats = beatsOf(main).slice(0, Math.max(1, maxBeats));
  const total = beats.length;
  const current = currentBeat(main);

  lines.push('【主线 · 按拍推进】');
  if (title || arc) lines.push(`本章：${[arc, title].filter(Boolean).join(' · ')}`);
  if (goal) lines.push(`章目标（整章走完才算，本轮的拍不等于章目标）：${goal}`);
  if (scope) lines.push(`范围：${scope}`);

  // 已经演过的旧标题只报个名字，避免模型把演过的章又写一遍
  const history = completedMainTitles(root);
  if (history.length) lines.push(`已经走过的章（**不要重演、不要换个说法再来一遍**）：${history.join('、')}`);

  if (!total) {
    lines.push('本章还没有拍列表：请按章目标自然推进，把这一章讲完再收束。');
    return { lines, total: 0, current: 0, done: false };
  }

  if (current > total) {
    lines.push(`本章 ${total} 拍已经全部演过。不要再重演其中任何一拍：把笔墨放在**后果**（别人的察觉、关系的位移、留下的痕迹）与下一章的铺垫上。`);
  } else {
    // ★ 0.27.14：**只给当前这一拍**（用户从请求日志里发现的泄漏）。
    //
    //   以前这里把整章连**未来的拍**一起列出来（`✔/▶/·` 全表）。真现场抓到的注入块里，
    //   叙事者一眼看到了 7 拍的全部内容 —— 包括后面的**大转折**（「峡谷底部的裂隙深处突然传出
    //   一阵不属于现世的沉闷低语」「毒骨狼群突然彻底发狂」）。这就是项目早就立过纪律要禁止的
    //   **编排泄漏**（篇章那一层当年正是因此从正文注入里拿掉）：叙事者看完后面的走向，
    //   就会急着往前赶、把还没铺的伏笔提前兑现 —— 用户报的「推得太快」「不像单一拍」正是它。
    //
    //   现在：只给 ▶ 那一条 + 一个「第几拍 / 共几拍」，前面演过的只留一句「不要重演」。
    //   ⚠ 面板上仍然**完整显示**这一章的所有拍 —— 那是导演（用户）该看的，不该省。
    //   ★ 0.38.6：这一行是**这一拍的名字** —— 用 `<本轮这一拍>` 圈起来，自检与落拍判断都对着它
    //     （以前它只是叙述里的一行，模型顺手就换成了"用户让我写的事"，见 CURRENT_BEAT_TAG 的说明）。
    lines.push(`<${CURRENT_BEAT_TAG}>本轮是本章第 ${current} 拍 / 共 ${total} 拍：`);
    lines.push(`　▶ ${current}. ${beats[current - 1]}</${CURRENT_BEAT_TAG}>`);
    if (strengthenOutline) lines.push(...renderAnchorConstraint(currentAnchor(main), { landedHold, strictHold: outlineHold }));
    if (current > 1) lines.push(`前面 ${current - 1} 拍已经演过了（**不要重演**；它们造成的局面是既成事实）。`);
    lines.push('**后面的拍还没到，这一轮不要抢演** —— 抢跑比慢更糟；这一拍演完就照下面写回报。');
    lines.push(
      '　**一拍不是一条回复的任务清单，可以跨多轮展开。** 本轮先承接 {{user}} 最新的言行，只推进当前局面中的一个小步；不要把发起、交锋与结果一次包办。',
      '　**给回应留位置**：NPC 提问、试探、提出条件或向 {{user}} 发起行动时，在有实质回应空间的位置收笔；不要接着替他默认答应、拒绝或沉默，再把后果演完。',
      '　世界可以自主行动，但不等于跳过他的参与；他主动闲聊、追问或改变方向时，就在当前拍里承接，**不要用突发事件把他正奔向的场面掀掉**（天降灾变、第三方插手、被人抢先一步都不许）。没有待回应的交锋、结果已自然落定时，也不必故意拖轮数。',
    );
    // ★ 0.27.12：这一拍**已经落了**、只是按刹车在等换拍（minReplies > 1）。
  //   这段等待是给**余波**留的，不是给「重演这一拍」留的 —— 必须说清，否则模型会以为还没演完。
  if (landedHold) {
    lines.push(
      `✅ **${landedHold}已经落了**（插件按节奏再进下一拍）—— 本轮**不要重演它**：`,
      '　　写它留下的**余波**：别人的反应、被谁看见了、关系挪了一格；或者为下一拍铺一步。',
    );
  }
  // ★ 同一拍连着注入好几轮时点名提醒 —— 否则注入块和上一轮几乎一样，模型极易复读。
    if (focusStale) {
      lines.push(
        `　⚠ **${focusStale}** —— 说明你还没回报「这一拍已经落地」，或者它确实还没发生。`,
        '　　这一轮**必须换个写法**：不要重复上一轮用过的同一句话、同一个动作、同一个场景开头；',
        strengthenOutline
          ? '　　主动构思通往本拍锚点的合理因果推进：路径受阻就另找符合人物动机与既有设定的路径，缺铺垫就把铺垫写出来，不得只重复说明困难或改演无关事件。'
          : '　　要么把这一拍**真正推进下去**（然后照下面写回报），要么写**别处正在发生的事**（别人的动向、外面的变化、被瞒着的那件事的进展）。',
        '　　**绝对不要**把上一轮那段对话换个词再说一遍 —— 那是复读，读者一眼就看得出来。',
      );
    }
    // 这一拍的落地方式：由世界里的事推动，而不是替玩家安排行为
    lines.push('　落地方式：把这一拍写成**场里真的发生了什么** —— 谁做了什么、传了什么话、局面变成了什么样。');
    if (banUserAction) {
      lines.push(
        '　**不要替 {{user}} 说话、做事、下决定**，也不要写「等他…之后再…」把剧情挂在他的反应上；把局面摆到他面前，怎么走由他自己决定。',
      );
    }
    lines.push('　推不动就用**伏笔与事件**推：一个被收起来的物件、一句没说完的话、一个别人做的决定、一次意外、一条传到他耳朵里的消息。');
    // ★ 长期的措辞纪律：状态不动时最容易复读，所以这条一直挂着
    lines.push('　**不要复读**：已经写过的对话、比喻、动作不要换几个词再写一遍。连着两轮用同一个句式开头、说同一类话，就算失败。');
  }

  // ★ 这一拍还缺一步因（模型自己报的 `缺铺垫`）→ 这一轮先补它（用户提的「缓插」）。
  //   ★ 0.38.4：`缺铺垫` 现在也覆盖「这一步本来就该等 {{user}} 自己动」——
  //     那种情况**没有来由可补**，该做的是把球递出去等他，所以这句必须两种都说得通。
  if (setupNote) {
    lines.push(
      `⚠ **这一拍先按住，别硬演**：${setupNote}`,
      '　　**缺来由** → 先把这一步写进正文（谁为什么会这么做 / 这个局面为什么会变成这样）；',
      '　　**该等 {{user}} 自己动**（要他答应 / 给钱 / 出手 / 表态）→ 把条件、问题、局面递到他面前，**停下等他** —— 别替他做；',
      '　　这一轮不报落拍；补到位、或者他真的动了，再照常推进。',
    );
  }
  // ★ 模型自己按趋势改过这一拍的执行（`调整`）→ 回它一句边界：改执行可以，改目的不行。
  if (beatNote) {
    lines.push(
      `✅ **这一拍你调整过**（${beatNote}）—— 照你调整后的演，**不改这一拍要达到的结果**，继续推进。`,
    );
  }

  // ★ 落拍前的三关（0.26.1 加，补用户反馈的「推得太快」）：
  //   以前只写「真的写进正文之后才回报」，但模型会**一句话带过**就把一拍算落了 ——
  //   典型症状：上一轮还在宿舍跟人说话，这一轮已经在列车上了（跳场）。
  //   所以把「演完了没 / 跳场没 / 上一拍收尾没」变成能判定的三条，和「换场要演过渡」一起给。
  if (current <= total) {
    lines.push(
      '⚠ **报「这一拍落了」之前先过三关**（三关都过才算落，否则这一轮先别写回报）：',
      '　1. **演完了吗**：这一拍要的结果**真的落进正文**了 —— 不是一句话带过，更不是预告；',
      '　2. **跳场了吗**：这一轮如果把场面换到别的地方 / 别的时间，**先把「怎么过去的」演出来**（路上的时间、赶车的场面、旁人一句话）。',
      '　　　一句话就从宿舍切到列车，是最典型的糊弄 —— 跳场比慢更伤；',
      '　3. **上一拍收了吗**：它留下的情绪、伤口、被谁看见、许下的话，至少交代一句。',
    );
  }

  if (current <= total) {
    lines.push(
      '落拍回报（写进变量，插件据此换拍、换章；**只在这一拍真的写进正文之后写，不要预告**）：',
      // ⚠ 这里给的是 `本拍已落`，**不是**「自己把 当前拍 加一」—— 换拍节奏由插件按
      //   「一拍至少演几轮」来收（见 minReplies），模型自己改拍号会让节奏失控（用户报的「推得太快」）。
      `　· 第 ${current} 拍真的发生了 → \`_.set('${PATH.main}.${KEY_BEAT_DONE}', true)\``,
      `　　（**不要**自己去改 \`${KEY_BEAT}\`：插件的换拍有自己的节奏，你只要回答「这一拍落了没」）`,
      `　· 整章的章目标真的达成了 → \`_.set('${PATH.main}.${KEY_CHAPTER_DONE}', true)\``,
      `　· 当前场景已经收尾、适合开新的一章 → \`_.set('${PATH.main}.${KEY_READY}', true)\``,
      `　· 这一拍在当前场景里落不下去（要成立就得硬加设定 / 会让人物出戏）→ 这一拍**不要落笔**，写 \`_.set('${PATH.main}.${KEY_REVIEW}', '${REVIEW_REJECT}')\`，并在 \`${KEY_REVIEW_NOTE}\` 里一句话说明原因。`,
      `　· 稍微挪一下场合 / 换个人来触发就能自然发生 → 自己微调执行方式（保持意图与结果不变），写 \`_.set('${PATH.main}.${KEY_REVIEW}', '${REVIEW_ADJUST}')\` 并说明你改了什么。`,
      `　· 插件读到「${REVIEW_ADJUST}」/「${REVIEW_REJECT}」会**按当前情况把剩下的拍重新设计**（下一轮生效），所以不要为了塞进这一拍而硬写。`,
    );
  } else {
    // ★ 0.38.2：**这一章的拍已经全部演完了 —— 别再索要 `本拍已落`**（与契约块那条同一纪律）。
    //   原来这段不分岔，`N` 被夹成最后一拍（`current <= total ? current : total`），
    //   于是每轮注入都递给变量模型一条照抄就能用的「第 N 拍真的发生了 → 写本拍已落」；
    //   它写了、插件每轮再静默收回去（0.38.0 那道复位）—— 两边对着刷。
    //   拍都演完了，该做的是收尾，不是落拍。
    lines.push(
      `落拍回报：**这一章的拍已经全部演完了 —— 不要再写 \`${KEY_BEAT_DONE}\`**（没有下一拍可落，写了插件也会收回去）。`,
      `　· 该收尾了：场景收干净就写 \`_.set('${PATH.main}.${KEY_CHAPTER_DONE}', true)\`（章目标达成了也一起写）；`,
      `　· 已经可以开新的一章 → \`_.set('${PATH.main}.${KEY_READY}', true)\`（插件会接着排下一章，或者先进一段间章）。`,
    );
  }

  const note = reviewNoteOf(main);
  const state = reviewStateOf(main);
  // 审查结论由插件在读到后**立刻复位**为「通过」，所以这里基本不会渲染；留着是为了万一有别的
  // 写入方（例如手改）留下结论时也能把上下文带出来。
  if (state !== REVIEW_PASS) lines.push(`（上一轮对本章提过异议：${state}${note ? `——${note}` : ''}；拍列表已经按它改过一遍了。）`);

  return { lines, total, current, done: current > total };
}

/** 历史章标题（线里只记最近几章，避免注入无限增长）。 */
export function completedMainTitles(root) {
  const ns = isPlainObject(root?.[NS]) ? root[NS] : null;
  const box = ns && isPlainObject(ns.章节史) ? ns.章节史 : {};
  return Object.values(box)
    .map((item) => String(unwrap(isPlainObject(item) ? item[MAIN_TITLE] : item) ?? '').trim())
    .filter(Boolean);
}

/**
 * 支线区块：只给「还在演」的那几条（默认最多 keep 条），每条一拍一个落点。
 */
export function renderThreadsSection(threads, { keep = 2, banUserAction = true } = {}) {
  const live = (Array.isArray(threads) ? threads : []).filter(isLiveThread).slice(0, Math.max(0, keep));
  const lines = [];
  if (!live.length) return { lines, live };
  lines.push('【支线 · 与主线并行但不要抢戏】');
  lines.push('这些线各自独立推进：每轮可以只让其中一条往前走一小步，也可以整轮都不碰；绝不要让支线盖过主线当前那一拍。');
  lines.push(
    banUserAction
      ? '推进方式与主线相同：**写别人做了什么、发生了什么小状况**，不要替 {{user}} 安排行为，也不要把支线的进展挂在他的选择上。'
      : '推进方式与主线相同：**写别人做了什么、发生了什么小状况**。',
  );
  for (const thread of live) {
    const title = String(unwrap(thread[THREAD_FIELDS.title]) ?? '').trim() || thread.id;
    const goal = String(unwrap(thread[THREAD_FIELDS.goal]) ?? '').trim();
    const entry = String(unwrap(thread[THREAD_FIELDS.entry]) ?? '').trim();
    const land = String(unwrap(thread[THREAD_FIELDS.land]) ?? '').trim();
    lines.push(`· ${thread.id}「${title}」${goal ? `：${goal}` : ''}`);
    if (entry) lines.push(`　起始迹象：${entry}`);
    if (land) lines.push(`　收束／落点：${land}`);
    lines.push(`　落点真的在正文里发生之后写 \`_.set('${PATH.threads}.${thread.id}.${THREAD_FIELDS.done}', true)\` 并写 \`_.set('${PATH.threads}.${thread.id}.${THREAD_FIELDS.status}', '${STATUS_DONE}')\`；长期推不动就写 \`'${STATUS_STALLED}'\` 收尾（插件会把它从注入里摘掉）。`);
  }
  return { lines, live };
}

/**
 * 插曲区块：给一条「排在最前面的、位置已到」的插曲。位置没到就不出现。
 */
export function renderInterludeSection(interludes, currentMainBeat, { keep = 1, banUserAction = true } = {}) {
  const due = (Array.isArray(interludes) ? interludes : []).filter((item) => {
    if (!interludePending(item)) return false;
    const after = interludeAfter(item);
    return !after || currentMainBeat >= after;
  }).slice(0, Math.max(0, keep));
  const lines = [];
  if (!due.length) return { lines, due };
  lines.push('【插曲 · 幕间小段】');
  lines.push('插曲是让人物歇一口气的小场景（日常、误会、闲话、旧事），**不是主线的一拍**：它不推进章目标，只负责呼吸感与埋线。');
  lines.push(
    banUserAction
      ? '写的是**别人 / 环境在过日子**（谁在忙什么、听说了一件旧事、谁送来了什么），不是「{{user}} 去做了什么」。'
      : '写的是**别人 / 环境在过日子**（谁在忙什么、听说了一件旧事、谁送来了什么）。',
  );
  for (const item of due) {
    const title = String(unwrap(item[INTERLUDE_FIELDS.title]) ?? '').trim() || item.id;
    const beat = String(unwrap(item[INTERLUDE_FIELDS.beat]) ?? '').trim();
    lines.push(`· ${item.id}「${title}」`);
    if (beat) lines.push(`　内容：${beat}`);
    lines.push(`　真的写进正文之后写 \`_.set('${PATH.interludes}.${item.id}.${INTERLUDE_FIELDS.done}', true)\` 与 \`_.set('${PATH.interludes}.${item.id}.${INTERLUDE_FIELDS.status}', '${STATUS_DONE}')\`；这一条与本轮场景合不来就整轮不写它，不要硬塞。`);
  }
  return { lines, due };
}

/**
 * 间章区块：日常的拍 + 「不必跑完」的说明 + 回主线的回报写法。
 * 与主线区块的区别就是这套「随时可以收」的语义 —— 注入里必须写清楚，否则模型会把日常演成第二个主线。
 */
export function renderInterludeChapterSection(chapter, { maxBeats = 6, banUserAction = true } = {}) {
  const lines = [];
  const title = String(unwrap(chapter?.[IL.title]) ?? '').trim();
  const scene = String(unwrap(chapter?.[IL.scene]) ?? '').trim();
  const beats = interludeBeatsOf(chapter).slice(0, Math.max(1, maxBeats));
  const total = beats.length;
  const current = interludeBeat(chapter);

  lines.push('【间章 · 与主线互斥的另一幕】');
  lines.push('本章是**间章**：主线暂时收着，这几轮演的是**日常**——生活质感、人物侧面、顺手埋线。');
  lines.push('⚠ **人就在身边**：接着刚收尾那一章往下写 —— 同一批角色、同一个地方 / 队伍。'
    + '**不要跳到别处、不要切到与主角团无关的陌生人视角**（远方的教授、边境的军需官那种是设定集，不是间章）。');
  lines.push('⚠ **这一轮要带一点与主线有关的信息**：上一章那件事的余波（谁被牵动、谁在议论、风声怎么传开）、'
    + '一个与主线有关的决定 / 消息 / 察觉，或者下一章会用到的一根线。可以含蓄，但不能与主线无关。');
  lines.push('⚠ 间章**不要求跑完**：每一个画面都是独立的，你觉得日常演够了、或者主线那边该接上了，**随时可以收尾回主线**。');
  lines.push('⚠ 间章**不推进主线**：不升级冲突、不给关键转折、不让新角色登场。埋下的那根线**不要当场兑现**、不要点破。');
  if (title) lines.push(`${title}${scene ? `　（${scene}）` : ''}`);

  if (!total) {
    lines.push('这一段间章还没有拍列表：按上面的要求自然演日常即可，觉得够了就写 `' + IL.ready + '`。');
  } else {
    if (current > total) {
      lines.push(`素材里的 ${total} 个日常画面都已经演完了：接着写日常的余韵，或者在合适的地方收尾回主线。`);
    } else {
      // ★ 0.27.10（用户报的）：**只给当前这一个画面**，后面的不注入。
      //   以前把整份素材连后面的画面一起列出来，模型会自己往后跳（「怎么还是按后面画面走的」），
      //   而且面板上明明还在第 1 个。既然一次只演一个，注入就只该给一个 —— 与主线的 ▶ 纪律一致。
      lines.push(`<${CURRENT_BEAT_TAG}>本轮演第 ${current} 个画面（共 ${total} 个素材）：`);
      lines.push(`　▶ ${current}. ${beats[current - 1]}</${CURRENT_BEAT_TAG}>`);
      lines.push(`**后面还没轮到的画面不要抢演**（那是后面几轮的事）；这一个演完就照下面写回报。`);
    }
  }

  lines.push('　落地方式：把这一拍写成**场里真的发生了什么** —— 谁做了什么、谁说了什么闲话、什么东西出现了。');
  if (banUserAction) {
    lines.push('　**不要替 {{user}} 说话、做事、下决定**，也不要写「等他…之后再…」；把局面摆到他面前，怎么走由他自己决定。');
  }
  if (!total || current > total) {
    // ★ 0.38.2（用户报的「才过了一条回复，篇章直接给我过完了」）：
    //   **没有下一个画面可落的时候，别再摆那条「第 N 个画面真的演到了 → _.set(…本拍已落, true)」。**
    //   这段原来不分岔：素材演完之后（`current > total`）它照样摆着，`N` 还会被夹成最后一个画面 ——
    //   于是每轮注入都递给变量模型一条**照抄就能用**的命令；它照写、插件再收回（0.38.2 那道静默复位），
    //   两边对着刷，`间章.当前拍` 就一轮一轮往上爬（现场：2 个素材的前提下 3 → 4 → 5 …）。
    //   `total === 0`（这一段还没排画面）同理 —— 那时连「第几个画面」都无从说起。
    lines.push(
      '落拍回报（写进变量）：',
      `　· **没有下一个画面可落了 —— 不要再写 \`${PATH.interlude}.${IL.beatDone}\`**（写了插件也会收回去）。`,
      `　· 觉得日常够了、可以回主线了 → \`_.set('${PATH.interlude}.${IL.ready}', true)\``,
      `　· 顺手中了一根线、想记一笔 → \`_.set('${PATH.interlude}.${IL.note}', '一句话')\``,
      `　· 插件读到 \`${IL.ready}\` 就会请故事神谕**接着开主线的新一章**。`,
    );
  } else {
    lines.push(
      '落拍回报（写进变量；**只在这一拍真的写进正文之后写**）：',
      // ⚠ 这里给的是 `本拍已落`，**不是**「自己把 当前拍 加一」：
      //   画面号由插件推进（和主线一样），插件会把它写进变量给你看。模型自己改号码会让两边对不上
      //   —— 用户报的「明明演到后面了、面板还停在第 1 个」就是这条（0.27.10）。
      `　· 第 ${current} 个画面真的演到了 → \`_.set('${PATH.interlude}.${IL.beatDone}', true)\``,
      `　　（**不要**自己去改 \`${IL.beat}\`：插件会推进它，你只要回答「这一个演到了没」）`,
      `　· 日常演够了、可以回主线了（**随时可以**，不必等画面演完）→ \`_.set('${PATH.interlude}.${IL.ready}', true)\``,
      `　· 顺手中了一根线、想记一笔 → \`_.set('${PATH.interlude}.${IL.note}', '一句话')\``,
      `　· 插件读到 \`${IL.ready}\` 就会请故事神谕**接着开主线的新一章**，所以：写到合适的地方就收，不要为了把日常拖长而硬凑。`,
    );
  }
  return { lines, total, current };
}

/**
 * 变量契约：只讲「怎么回报」，字段清单交给世界书（省 token）。
 * 每轮都注入，但正文很短。
 *
 * ★ 0.27.11：**按幕给不同的示例**（用户问「发给正文的变量提示词和间章是分开的吗」时查出来的）。
 *   以前这一段不分幕，示例代码里永远是主线字段 —— 间章时段它照样注入，
 *   模型顺手抄一句 `主线.本拍已落` 就会去动**已经收尾那一章**的进度。
 *   现在：主线时段给主线示例，间章时段给间章示例，并且明说另一种被忽略。
 *   整段「怎么回报」的规矩仍然只有这一处 + 世界书那三条常驻条目（不给两份，免得互相打架）。
 */
function renderAnchorConstraint(anchor, { landedHold = false, strictHold = '' } = {}) {
  if (!anchor) return [];
  return [
    '【大纲遵循强化｜当前拍叙事契约】',
    `<本拍剧情锚点>${anchor}</本拍剧情锚点>`,
    ...(landedHold ? ['本拍已经落地。本轮只承接已发生剧情的余波，不为补齐锚点重演本拍，不推翻既成结果或抢演下一拍。'] : [
      '章目标只用于判断方向，不要求本轮完成。执行优先级：{{user}} 最新言行 > 既成事实 > 人物动机、能力与知情范围 > 当前锚点 > 章节目标 > 文风。',
      '若当前处境允许，本轮必须产生一个与锚点直接相关的可见变化；不能只复述目标、解释困难或空转。',
      '本轮可用“前提 / 触发 / 反应 / 结果”描述主要推进重点；这只是写作检查，不是必须逐层轮转的状态机。正文若自然完成锚点，可以在同一轮落到结果。',
      '锚点结果必须由正文中可见的人物行动与局面变化产生；旁白宣告、口头承诺和计划预告都不算。',
      '缺少动机或前提时，只从既有事实、人物诉求、利害与知情范围建立最小因果桥；不得临时改人设、越权知情、凭空补设定或用巧合跳过阻力。',
      '需要 {{user}} 表态、答应、出手或选择才能继续时，把条件与局面递给他并停笔；本拍未完整成立时不得声称已完成。',
      '锚点成立后收在本段结果与余波，不追加新的目标来延长完成；原锚点要达成的结果不得偷换。',
      ...(strictHold ? [`⚠ ${strictHold}`] : []),
    ]),
  ];
}

export function renderContractSection({ banUserAction = true, mode = 'main', beat = '', subdivParent = '', landingBy = '', hasCoop = false, hasCoopDirectorReport = false, strengthenOutline = false, anchor = '', chapterClosing = false } = {}) {
  if (mode === 'coop') return ['【当前演出为 Coop】只按 Coop 专用契约回报，主线、间章及普通支线均暂停，不写它们的落拍命令。'];
  const inInterlude = mode === 'interlude';
  const strictOutline = !inInterlude && strengthenOutline === true && Boolean(anchor);
  const byExtra = landingBy === 'extra';
  const flag = inInterlude ? `${PATH.interlude}.${IL.beatDone}` : `${PATH.main}.${KEY_BEAT_DONE}`;
  const code = inInterlude ? [
    `// 画面号由插件推进；不要自己写 ${PATH.interlude}.${IL.beat}`,
    `_.set('${PATH.interlude}.${IL.beatDone}', true);`,
    `_.set('${PATH.interlude}.${IL.ready}', true);`,
    `_.set('${PATH.threads}.t1.${THREAD_FIELDS.done}', true);`,
    `_.set('${PATH.interludes}.i1.${INTERLUDE_FIELDS.done}', true);`,
  ] : [
    `// 当前拍号由插件推进；不要自己写 ${PATH.main}.${KEY_BEAT}`,
    `_.set('${PATH.main}.${KEY_BEAT_DONE}', true);`,
    `_.set('${PATH.main}.${KEY_CHAPTER_DONE}', true);`,
    `_.set('${PATH.main}.${KEY_READY}', true);`,
    `_.set('${PATH.threads}.t1.${THREAD_FIELDS.done}', true);`,
    `_.set('${PATH.interludes}.i1.${INTERLUDE_FIELDS.done}', true);`,
  ];

  const lines = [];
  // ★ 0.38.0：**没有排拍时，别让它写任何回报**。
  //   真事故（用户报「回复一次之后一直会本拍已落」，查的是方舟那个聊天）：
  //   新聊天里插件还没排拍（`拍` 列表是空的），可契约块照旧摆着「落拍回报」那套命令 ——
  //   模型照着写了一次 `本拍已落 = true`；而这一格**没有任何东西会消费它**
  //   （推拍的闸门是 `beat <= total`，total=0 时永远不成立），于是它就一直挂着 true：
  //   每一轮的变量快照都说「本拍已落: true」，额外模型看到这句又接着写 true（自我强化）。
  //   所以这里直接告诉它：**现在没有要落的拍，什么都不要写**。
  if (!beat) {
    // 强化模式下，最后一拍推进到 total + 1 之后仍需要给变量写入方一条明确的“收尾契约”。
    // 只在调用方确认 chapterClosing 时开放这两个字段；未开篇 / 普通模式继续走原来的空拍保护逻辑。
    if (!inInterlude && strengthenOutline === true && chapterClosing === true) {
      return [
        '【大纲遵循强化｜本章收尾阶段】',
        '这一章的拍已经全部演完。不要再写 `本拍已落`；现在只判断本章是否真正收束。',
        `　· 章目标已经在正文中实际达成 → \`_.set('${PATH.main}.${KEY_CHAPTER_DONE}', true);\``,
        `　· 当前场景已经自然收尾、适合开新的一章 → \`_.set('${PATH.main}.${KEY_READY}', true);\``,
        byExtra
          ? '　· 这两个收尾字段由额外变量模型根据最终正文回填；讲故事的人不要把命令写进可见正文。'
          : '　· 只在事实成立时写上述收尾字段；不要为了换章而提前盖章。',
        '　· 如果还没收干净，就继续写余波；下一轮仍可补报这两个收尾字段，不会因为“没有下一拍”而失去回报通道。',
      ];
    }
    const instructions = [];
    if (hasCoop || hasCoopDirectorReport) {
      instructions.push('　· 不写主线、间章、支线或插曲的落拍回报。');
      if (hasCoop) instructions.push(byExtra
        ? '　· 好感数值由额外变量模型更新，讲故事的人不写 <UpdateVariable>。'
        : '　· 好感回报合并到回复末尾的 <UpdateVariable>，不写进故事正文。');
      instructions.push(hasCoopDirectorReport
        ? '　· 正文模型按本轮 Coop 指引，在变量块外输出导演事件或场景确认的 <CoopReport>。'
        : '　· 本轮不输出独立报告标签。');
    } else {
      instructions.push('　· **不要写任何 `故事导演.*` 回报** —— 没有要落的拍，写了只会把状态弄脏；',
        '　· 也**不要**把 `_.set` / `<UpdateVariable>` / `<故事导演审查>` 这类东西写进正文；');
    }
    return [
      inInterlude ? '【现在这一轮没有要演的画面】' : '【现在这一轮没有要演的拍】',
      '插件还没有给你这一轮的任务（还没排拍，或者本章的拍已经演完了）。',
      ...instructions,
      '　· 把故事自然地演下去就行：世界照常运转，插件排好拍之后会在注入里告诉你。',
    ];
  }
  // ① 这一轮该演什么 + 落拍判据。
  //   ⚠ 这段是**唯一**能让「额外变量模型」知道"这一拍是什么"的通道（查过日志：变量回填调用里
  //     有契约槽、几乎没有幕内容槽）。所以判据必须写在这里，而且要说给**两个读者**听。
  //   ★ 0.38.6（用户报的「导演的自检居然在检查 user 的输入」）：**把这一拍用标签圈起来** ——
  //     它必须有个明确的名字，自检和落拍判断都得对着这个标签，而不是对着「用户这一轮说了什么」。
  lines.push(
    inInterlude ? '【这一轮该演的画面 —— 演完它才算落拍】' : '【这一轮该演的一拍 —— 演完它才算落拍】',
    beat ? `<${CURRENT_BEAT_TAG}>${beat}</${CURRENT_BEAT_TAG}>` : beat,
    ...(subdivParent ? [
      `（背景参考 · 所属整拍：${subdivParent} —— ⚠ 落拍只判定上面「当前这一段」是否发生，不要把所属整拍的其余段落或后续才出场的人物算进本段要求！）`,
    ] : []),
    ...(strictOutline ? [
      `<当前拍锚点>${anchor}</当前拍锚点>`,
      '锚点是本拍唯一完成条件；上面的拍只说明演出方向。只有正文中该锚点结果确实成立，才能确认本拍完成。',
    ] : []),
    '',
    `【落拍判据：满足这些才把 ${flag} 写成 true】`,
    `　· 正文里 **\`<${CURRENT_BEAT_TAG}>\` 里那件事已经完整发生**了 —— 不是刚要开始、不是只做了一半、不是只被提到或只做了铺垫；`,
    `　· 只要正文里 \`<${CURRENT_BEAT_TAG}>\` 的核心事件与局面变化已经实际发生，即应写 \`${flag} = true\`；合理微调了触发人物/方式、次要配角未全员到场、正文停在留给 {{user}} 回应的路口、或整章目标尚未完成，都不妨碍本拍落地；`,
    '　· 正文是**报错 / 空白 / 明显被截断**时，什么都不要写（保持 false；插件会继续等，这比写错安全）；',
    `　· ⚠ **{{user}} 的指令要是把场面带到别处、这一拍的事没发生**（他做了别的事、把剧情推去了另一边），`
      + `**不要**写 \`${flag} = true\` —— 那一拍还欠着，插件下一轮会接着盯；`,
    '　· ⚠ 只演了一半就写落拍 = 把还没发生的事当成已经发生，后面的章会跟着塌。',
    '',
  );
  // ② ★ 0.36.0：**分工** —— 这两类字段的归属完全不同，别再混成一句「你写变量」。
  //   · 世界状态类（本拍已落…）：描述"世界里发生了什么"，额外模型模式下由**变量模型**回填；
  //   · 判断类（合理性审查 / 审查说明）：**只有写正文的模型判断得了**（变量模型只看到成品），
  //     而且额外模型模式下 `_.set` 会被 MVU 丢掉 —— 所以它走**纯文本标签**，插件读走并剥离。
  if (strictOutline) {
    lines.push(
      '【谁写什么 · 大纲遵循强化】',
      '· **世界状态类**（本拍已落 / 章目标达成 / 可进下一章 / 间章那几个 / 支线·插曲的已落）：描述「世界里发生了什么」。',
      byExtra
        ? '  这个聊天里由**额外的变量模型**在正文写完后回填 —— **讲故事的人什么都不要写**：不要把 `_.set` / `<UpdateVariable>` 写进正文或任何可见输出。'
        : '  由你在回复末尾用 `_.set` 写（写在 `<UpdateVariable>` 区块里，字段见下）。',
      '· **判断类**（`合理性审查`）：**只有写正文的模型判断得了**；每一轮都先交下面的强化自检，再动笔写正文。',
      '  这份自检只负责“写之前检查怎么推进”，**不提前宣判正文写完以后是否已经落拍**。',
      '```',
      `<${SELF_CHECK_TAG}>`,
      `当前拍锚点：${anchor}`,
      '① 本轮推进层级：前提 / 触发 / 反应 / 结果（只描述本轮重点，不是落拍条件）',
      '② 采取行动的 NPC 及其动机：…',
      '③ 使用的既有事实或线索：…',
      '④ 预计产生的可见局面变化：…',
      '⑤ 仍需留给 {{user}} 的决定：…',
      `⑥ 结论：${REVIEW_PASS}</${SELF_CHECK_TAG}>`,
      '```',
      '　· **当前拍锚点必须原样引用**；它用于确认你正在处理正确的拍，不是一张“落拍授权票”。',
      `　· 缺来由、需要 {{user}} 先决定时 → 结论写“${REVIEW_SETUP}”；当前拍在现状下根本站不住时 → 写“${REVIEW_REJECT}”。`,
      `　· 只是需要换一种自然的执行方式、但锚点结果不变 → 可以写“${REVIEW_ADJUST}”。`,
      '　· **正文写完后是否落拍，以最终正文的世界状态回报为准**；前置自检不会因为缺“完成证据”而否决已经发生的事实。',
      '　· **{{user}} 的言行优先**：场面被带到别处时就按实际情况写，不要为了追锚点替 {{user}} 做决定。',
      '　· 结论必须写在自检块最后一行；插件仍会按“通过 / 调整 / 缺铺垫 / 驳回”处理合理性审查。',
      '',
    );
  } else {
    lines.push(
      '【谁写什么】',
      '· **世界状态类**（本拍已落 / 章目标达成 / 可进下一章 / 间章那几个 / 支线·插曲的已落）：描述「世界里发生了什么」。',
      byExtra
        ? '  这个聊天里由**额外的变量模型**在正文写完后回填 —— **讲故事的人什么都不要写**：不要把 `_.set` / `<UpdateVariable>` 写进正文或任何可见输出。'
        : '  由你在回复末尾用 `_.set` 写（写在 `<UpdateVariable>` 区块里，字段见下）。',
      '· **判断类**（`合理性审查`）：**只有写正文的模型判断得了** —— 变量模型只看到成品，它不知道你演不演得出来。',
      ...(byExtra ? [`  （⚠ 下方 \`<${SELF_CHECK_TAG}>\` 仅供写正文的模型写前自检；**额外的变量模型只看上面的【落拍判据】核对最终正文并回填变量，不要把自检第 ①~④ 项当成阻止落拍的要求**。）`] : []),
      '  所以**每一轮都先交一份自检、再动笔写正文**（写在回复**最开头**；插件读走、从消息里剥掉，读者看不到）：',
      '```',
      `<${SELF_CHECK_TAG}>`,
      `① 注入要我演的（把 <${CURRENT_BEAT_TAG}> 里那句抄一遍，别改）：…`,
      '② 我这一轮实际打算写：…',
      '③ 两件事是不是一回事：是 / 不是（不是就写差在哪）',
      '④ 这一拍要成立、还缺的那一步在谁手里：无（条件已齐） / NPC / 环境 / {{user}}（在 {{user}} 手里就别替他做）',
      `⑤ 结论：${REVIEW_PASS}</${SELF_CHECK_TAG}>`,
      '```',
      '　· ★ **{{user}} 的言行优先**：他要是把场面带到别处，就照 ③ 报 —— **不许**「结论写通过、再把这一拍算成落拍」。',
      '　· ★ **结论决定这一轮怎么写**（这就是「先交自检」的意思）：',
      `　　\`${REVIEW_PASS}\` → 照这一拍演；\`${REVIEW_ADJUST}\` → 按你自己调整后的执行方式演（**要的结果不变**）；`,
      `　　\`${REVIEW_SETUP}\` → **只演到缺的那一步之前**：缺来由就先把来由补出来，`
        + '该等 {{user}} 就只把条件 / 问题 / 局面递到他面前 —— **别替他做、别把这一拍演完**（这一轮也不报落拍）；',
      `　　\`${REVIEW_REJECT}\` → **这一拍先不要演**：把场面落在它之前的处境上，让别的部分自然往前走`
        + `（要成立就得硬加设定、或者它已经不可能了，就报这一档 —— 插件会请神谕重排剩下的拍）。`,
      '　· **报档很便宜**（`调整` / `缺铺垫` 不重排、不花一次神谕调用）—— 别为了省事硬演，也别先写完再补一句结论。',
      `　· 结论写在自检块**最后一行**（以 \`结论：\` 开头）；用 \`<${SELF_CHECK_TAG}>\`，`
        + '**不要**写成 `<!-- -->` 注释（插件读不到，而且读者会看到）。',
      '',
    );
  }
  // ③ 世界状态类：谁写、怎么写。
  if (byExtra) {
    lines.push(
      '【落拍回报 · 由**变量模型**回填】',
      '下面这几个字段留给**变量模型**（它按上面的判据回填；讲故事的人不要写）：',
      '```',
      ...code,
      '```',
      '　· 不要碰 `合理性审查` / `审查说明` —— 那是写正文的模型用上面那个自检块报的。',
    );
  } else {
    lines.push(
      '【落拍回报 · 命令写法】',
      `你可以在回复末尾用 MVU 命令写变量（与卡片自己的状态栏变量互不干扰，全部写在 \`${NS}\` 命名空间下）：`,
      '```',
      ...code,
      '```',
    );
  }
  lines.push(
    `　· 若当前角色卡使用 JSONPatch，对应写法为 \`{"op":"replace","path":"/${inInterlude ? '故事导演/间章/本拍已落' : '故事导演/主线/本拍已落'}","value":true}\`（写进同一个 \`<UpdateVariable>\` 即可）。`,
    `　· \`${NS}.${EPIC}.*\`（篇章）是**导演写的，你只读** —— 不要自己改它。`,
    '　· 只有**正文里真的演完了**（见上面的落拍判据）才写这些命令；写不出、拿不准就什么都不写（插件不会因此卡住，下一轮照旧引导）。',
    // 幕的边界要说清：现在在演哪一种幕，就只写那一种的字段。
    inInterlude
      ? `　· 你**现在在间章**：只写上面这些 \`${PATH.interlude}.*\`（与支线 / 插曲）；写 \`${PATH.main}.*\` 会被插件忽略。`
      : `　· 你现在在**主线**：只写上面这些 \`${PATH.main}.*\`（与支线 / 插曲）；\`${PATH.interlude}.*\` 只在间章时段有效，主线时段写它会被忽略。`,
    '　· 不要自己改 `拍` 列表与 `标题`（那是导演的事）；不要写 `故事导演` 之外的新根键。',
  );
  if (banUserAction) {
    lines.push('　· 这些字段只描述**世界里发生了什么**：不要用它们安排 {{user}} 的行为（「他答应了」「她看着他离开」这种把玩家写成被安排的对象）。');
  }
  return lines;
}

// ───────────────────────────── 归一化 / 备份 ─────────────────────────────

const sanitize = (value, limit = 200) => String(value ?? '').trim().replace(/\s*\n\s*/g, ' ').slice(0, limit);

export function normalizeInterludeChapter(source, { beatBudget = 4 } = {}) {
  const beats = (Array.isArray(source?.beats) ? source.beats : splitBeats(source?.beats ?? source?.拍 ?? ''))
    .map((beat) => sanitize(beat, 900))
    .filter(Boolean)
    .slice(0, Math.max(1, beatBudget));
  return {
    [IL.active]: true,
    [IL.title]: sanitize(source?.title ?? source?.[IL.title], 60),
    [IL.scene]: sanitize(source?.scene ?? source?.[IL.scene], 360),
    [IL.beats]: beats,
    [IL.beat]: 1,
    [IL.beatDone]: false,
    [IL.done]: false,
    [IL.ready]: false,
    [IL.note]: '',
    [IL.started]: new Date().toISOString(),
  };
}

/** 面板上的「采用」按钮要用的东西：把 <StoryInterludeChapter> 区块变成可落盘的对象。 */
export function interludeChapterFromBlock(raw, opts = {}) {
  const attrs = parseAttributes(raw, { fields: DESIGN_FIELDS.interlude_chapter });
  return normalizeInterludeChapter({
    title: attrOf(attrs, '标题', 'title') || '一段日常',
    scene: attrOf(attrs, '场合', '地点', 'scene'),
    beats: attrOf(attrs, '拍', 'beats'),
  }, opts);
}

/** 把解析出来的一个「章」对象规整成可落 MVU 的形状。
 * source 来自 <StoryChapters> 区块（解析后的属性对象）。
 */
export function normalizeChapter(source, { index = 0, keepId = '' } = {}) {
  const beats = Array.isArray(source?.beats) ? source.beats : splitBeats(source?.beats ?? source?.拍 ?? '');
  return {
    id: keepId || `c${index + 1}`,
    [MAIN_TITLE]: sanitize(source?.title ?? source?.[MAIN_TITLE], 60),
    [MAIN_ARC]: sanitize(source?.arc ?? source?.[MAIN_ARC], 60),
    [MAIN_SCOPE]: sanitize(source?.scope ?? source?.[MAIN_SCOPE], 720),
    [MAIN_GOAL]: sanitize(source?.goal ?? source?.[MAIN_GOAL], 900),
    [MAIN_BEATS]: beats.map((beat) => sanitize(beat, 900)).filter(Boolean).slice(0, 10),
    [MAIN_ANCHORS]: anchorsOf({ [MAIN_ANCHORS]: source?.anchors ?? source?.[MAIN_ANCHORS] }).map((anchor) => sanitize(anchor, 900)).slice(0, 10),
    [KEY_BEAT]: 1,
    [KEY_BEAT_DONE]: false,
    [KEY_CHAPTER_DONE]: false,
    [KEY_READY]: false,
    [KEY_REVIEW]: REVIEW_PASS,
    [KEY_REVIEW_NOTE]: '',
    [MAIN_STARTED]: new Date().toISOString(),
    [MAIN_ENDED]: '',
  };
}

export function normalizeThread(source, { id = '' } = {}) {
  return {
    id,
    [THREAD_FIELDS.title]: sanitize(source?.title ?? source?.[THREAD_FIELDS.title], 60),
    [THREAD_FIELDS.status]: STATUS_PENDING,
    [THREAD_FIELDS.goal]: sanitize(source?.goal ?? source?.[THREAD_FIELDS.goal], 900),
    [THREAD_FIELDS.entry]: sanitize(source?.entry ?? source?.[THREAD_FIELDS.entry], 720),
    [THREAD_FIELDS.land]: sanitize(source?.land ?? source?.[THREAD_FIELDS.land], 900),
    [THREAD_FIELDS.due]: sanitize(source?.due ?? source?.[THREAD_FIELDS.due], 40),
    [THREAD_FIELDS.started]: new Date().toISOString(),
    [THREAD_FIELDS.ended]: '',
    [THREAD_FIELDS.done]: false,
    [THREAD_FIELDS.note]: '',
  };
}

export function normalizeInterlude(source, { id = '', after = 0 } = {}) {
  // 「接在」三种来源：模型写的原话 > 调用方算出的拍号 > 默认「随时」。
  // 原话要原样留着（面板显示）；同时把里面的数字抠出来给调度用。
  const asked = String(source?.after ?? source?.[INTERLUDE_FIELDS.after] ?? '').trim();
  const askedNumber = Number((asked.match(/(\d{1,3})/) || [])[1] || 0);
  const number = askedNumber > 0 ? askedNumber : Math.max(0, Math.round(Number(after) || 0));
  return {
    id,
    [INTERLUDE_FIELDS.title]: sanitize(source?.title ?? source?.[INTERLUDE_FIELDS.title], 60),
    [INTERLUDE_FIELDS.status]: STATUS_PENDING,
    [INTERLUDE_FIELDS.after]: asked && !/^随时$/.test(asked) && /[^\d\s拍第之后]/.test(asked)
      ? sanitize(asked, 40)
      : (number > 0 ? `第 ${number} 拍之后` : '随时'),
    [INTERLUDE_FIELDS.beat]: sanitize(source?.beat ?? source?.[INTERLUDE_FIELDS.beat], 900),
    [INTERLUDE_FIELDS.done]: false,
  };
}

/** 面板上的「采用」按钮要用的东西：把区块文本变成一个可落盘的对象。 */
export function chapterFromBlock(raw, opts = {}) {
  const attrs = parseAttributes(raw, { fields: DESIGN_FIELDS.chapter });
  return normalizeChapter({
    title: attrOf(attrs, '章标题', '标题', 'title') || '未命名的一章',
    arc: attrOf(attrs, '篇章', '分卷', '弧线', 'arc', 'story'),
    scope: attrOf(attrs, '范围', '边界', 'scope'),
    goal: attrOf(attrs, '章目标', '目标', 'goal'),
    beats: attrOf(attrs, '拍', 'beats', 'beats:'),
    anchors: attrOf(attrs, '剧情锚点', 'anchors'),
  }, opts);
}

export function threadFromBlock(raw, opts = {}) {
  const attrs = parseAttributes(raw, { fields: DESIGN_FIELDS.thread });
  return normalizeThread({
    title: attrOf(attrs, '标题', 'title') || '未命名的支线',
    goal: attrOf(attrs, '目标', 'goal'),
    entry: attrOf(attrs, '切入', '起始迹象', 'entry'),
    land: attrOf(attrs, '落点', '收束', 'land'),
    due: attrOf(attrs, '时限', 'due'),
  }, opts);
}

export function interludeFromBlock(raw, opts = {}) {
  const attrs = parseAttributes(raw, { fields: DESIGN_FIELDS.interlude });
  return normalizeInterlude({
    title: attrOf(attrs, '标题', 'title') || '未命名的插曲',
    beat: attrOf(attrs, '内容', '一拍', 'beat'),
    after: attrOf(attrs, '接在', 'after'),
  }, opts);
}

// ───────────────────────────── MVU 命令 ─────────────────────────────

const UNSAFE_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

/** lodash 风格路径解析：`a.b[0]` / `a["x y"]` 都认。 */
export function toPath(path) {
  const text = String(path ?? '').trim();
  if (!text) return [];
  const out = [];
  for (const match of text.matchAll(/\[([^\]]*)\]|([^.[\]]+)/g)) {
    const fromBracket = match[1] !== undefined;
    let token = String(fromBracket ? match[1] : match[2]).trim();
    if (fromBracket && token.length >= 2) {
      const first = token[0];
      if ((first === '"' || first === "'") && token[token.length - 1] === first) token = token.slice(1, -1);
    }
    if (token !== '' && !UNSAFE_KEYS.has(token)) out.push(token);
  }
  return out;
}

export function getPath(obj, path) {
  return toPath(path).reduce((value, key) => (value == null ? undefined : value[key]), obj);
}

export function setPath(obj, path, value) {
  const parts = toPath(path);
  if (!parts.length || obj == null) return obj;
  let node = obj;
  for (let i = 0; i < parts.length - 1; i++) {
    const key = parts[i];
    if (!isPlainObject(node[key]) && !Array.isArray(node[key])) node[key] = {};
    node = node[key];
  }
  node[parts[parts.length - 1]] = value;
  return obj;
}

export function unsetPath(obj, path) {
  const parts = toPath(path);
  if (parts.length < 2) return obj;
  const parent = getPath(obj, parts.slice(0, -1).join('.'));
  if (parent && typeof parent === 'object') delete parent[parts[parts.length - 1]];
  return obj;
}

/** 把单引号字符串换成双引号，好让 JSON.parse 吃得下模型写的字面量。 */
function requote(text) {
  return text.replace(/'((?:\\.|[^'\\])*)'/g, (_match, inner) => JSON.stringify(String(inner).replace(/\\(['"\\])/g, '$1')));
}

export function parseCommandLiteral(text) {
  if (typeof text !== 'string') return text;
  const raw = text.trim();
  if (!raw) return '';
  if (raw === 'true') return true;
  if (raw === 'false') return false;
  if (raw === 'null') return null;
  if (raw === 'undefined') return undefined;
  if (raw.startsWith('"') && raw.endsWith('"') && raw.length >= 2) {
    try { return JSON.parse(raw); } catch { return raw.slice(1, -1); }
  }
  if (raw.startsWith("'") && raw.endsWith("'") && raw.length >= 2) {
    return raw.slice(1, -1).replace(/\\'/g, "'").replace(/\\\\/g, '\\');
  }
  if (raw.startsWith('{') || raw.startsWith('[')) {
    for (const candidate of [raw, requote(raw)]) {
      if (!candidate) continue;
      try { return JSON.parse(candidate); } catch { /* 换下一种 */ }
    }
  }
  if (/^[+-]?\d+(?:\.\d+)?$/.test(raw)) return Number(raw);
  return raw;
}

/** 命令是否落在我们的命名空间里；是则返回去掉前缀后的路径，否则 null。 */
export function nsPathOfCommand(command) {
  const raw = command?.args?.[0];
  if (typeof raw !== 'string') return null;
  let path = raw.trim();
  if ((path.startsWith('"') && path.endsWith('"')) || (path.startsWith("'") && path.endsWith("'"))) {
    path = path.slice(1, -1);
  }
  path = path.replace(/^(?:stat_data|status_current_variables)\./, '');
  if (path === NS || path.startsWith(`${NS}.`) || path.startsWith(`${NS}[`)) return path;
  return null;
}

/** 只有插件能写的字段（AI 写了也忽略）。`[ ]` 写法与点号写法都要认。 */
const PLUGIN_OWNED = new Set();
for (const key of [MAIN_BEATS, MAIN_ANCHORS, MAIN_TITLE, MAIN_ARC, MAIN_SCOPE, MAIN_GOAL]) PLUGIN_OWNED.add(`${NS}.主线.${key}`);
for (const key of [IL.title, IL.scene, IL.beats]) PLUGIN_OWNED.add(`${NS}.${INTERLUDE}.${key}`);
// ★ 0.27.11：**幕开关只能插件写**（0.27.10 补的洞）。
//   以前 `间章.进行中` 是敞开的：模型在间章时段写一句 `_.set('故事导演.间章.进行中', false)`
//   就能把自己踢出间章（`currentMode()` 就是读它），而且没有任何地方会发现。
PLUGIN_OWNED.add(`${NS}.${INTERLUDE}.${IL.active}`);
// 0.26.0：计划整棵住在插件里，MVU 只留回报 token —— 所以「计划」那一整块谁都不许往变量里写，
// 模型真写了也丢掉（不然变量里会重新长出一份再也不更新的旧计划）。
PLUGIN_OWNED.add(`${NS}.${EPIC}`);
/** 间章时段之外，模型对 `间章.*` 的写入一律忽略（防止它在主线时段乱改间章状态）。 */
let interludeWritesAllowed = false;
export function setInterludeWritesAllowed(flag) {
  interludeWritesAllowed = !!flag;
}

/**
 * ★ 0.27.11：**间章时段内，模型对 `主线.*` 的进度回报一律忽略**。
 *
 * 为什么必须拦（用户问「发给正文的那些变量提示词，和间章是分开的吗」时查出来的洞）：
 * 契约槽是**不分幕**的，它给的示例代码是主线字段（`主线.本拍已落` / `主线.章目标达成` / `主线.可进下一章`）——
 * 间章时段它照样在注入里。模型顺手抄一句，就会：
 *   · 把**已经收尾那一章**的 `本拍已落` 标上（那件事早就演完了）；
 *   · 或写 `合理性审查 = '驳回'` → 于是心跳里的审查梯子在**间章期间**去重排/改篇章。
 * 那一章已经收尾了，它写什么都不该改变局面 —— 一律丢掉。
 */
const MAIN_LOCKED_IN_INTERLUDE = new Set([
  KEY_BEAT, KEY_BEAT_DONE, KEY_CHAPTER_DONE, KEY_READY, KEY_REVIEW, KEY_REVIEW_NOTE, MAIN_CLOSED,
]);

function ownedPathOf(target) {
  return String(target ?? '').replace(/\[(['"])(.*?)\1\]/g, '.$2');
}
function mvuAffinityPath(target) {
  if (!coopMvuAuthority) return false;
  const parts = toPath(target);
  return parts.length === 5 && parts[0] === NS && parts[1] === 'Coop' && parts[2] === '角色'
    && ['好感度', '好感锁定'].includes(parts[4]);
}

/**
 * 诊断计数：模型（或旧消息重放）想写一个**更小**的拍号、被我们按「只增不减」挡掉了几次。
 * 面板「诊断」里会显示它 —— 有人报「拍号回退」时，看这个数就知道是不是这条路径。
 * 读真实值用 model.beatOrderSkips()。
 */
let beatOrderSkips = 0;
export function beatOrderSkipsReset() { beatOrderSkips = 0; }
export function beatOrderSkipsRead() { return beatOrderSkips; }

/**
 * 把一个「拍号」旧值读成数字。
 * ⚠ 不能用 `Number(raw)`：`Number(null)` 是 0、`Number('')` 也是 0 —— 那会让「只增不减」
 * 的守卫把 0 当成合法旧值，表现成「拍号回退到 2」。null / undefined / 空串一律算读不出来。
 */
function beatValueOf(raw) {
  if (typeof raw === 'number') return Number.isFinite(raw) ? raw : NaN;
  if (typeof raw === 'string') {
    const text = raw.trim();
    if (!text) return NaN;
    const num = Number(text);
    return Number.isFinite(num) ? num : NaN;
  }
  return NaN;
}

/** 按字段名规整值：开关转布尔、拍号只增不减且至少 1。 */
export function coerceFieldValue(key, value, previous) {
  const field = String(key ?? '').split('.').pop();
  const oldNumber = beatValueOf(unwrap(previous));
  if ([KEY_BEAT_DONE, KEY_CHAPTER_DONE, KEY_READY, THREAD_FIELDS.done, INTERLUDE_FIELDS.done, IL.beatDone, IL.done, IL.ready].includes(field)) {
    return truthy(value);
  }
  if (field === KEY_BEAT || field === IL.beat) {
    const asked = Math.max(1, Math.round(Number(unwrap(value)) || 1));
    // 库里读不出数（键被删 / 值被写成 null 或不可解析的东西）时**不接受模型写的值**：
    // 宁可退回第 1 拍，也不要让「拍号回退」出现在正文里 —— 那种回退用户一眼就能看出来。
    if (!Number.isFinite(oldNumber)) {
      if (unwrap(previous) !== undefined) beatOrderSkips++;
      console.info(`[故事导演] ${field} 读不出旧值（${JSON.stringify(unwrap(previous))}），按 1 处理，忽略模型写的 ${asked}`);
      return 1;
    }
    const kept = Math.max(Math.round(oldNumber), asked);
    if (asked < Math.round(oldNumber)) {
      beatOrderSkips++;
      console.info(`[故事导演] 挡下一次拍号回退：想写 ${asked}，当前是 ${Math.round(oldNumber)}（拍号只增不减）`);
    }
    return kept;
  }
  if (field === KEY_REVIEW) {
    const text = String(unwrap(value) ?? '').trim();
    return REVIEW_STATES.includes(text) ? text : REVIEW_PASS;
  }
  return value;
}

function mergeDeep(target, source) {
  if (!isPlainObject(target) || !isPlainObject(source)) return source;
  for (const [key, value] of Object.entries(source)) {
    if (UNSAFE_KEYS.has(key)) continue;
    target[key] = isPlainObject(value) && isPlainObject(target[key]) ? mergeDeep(target[key], value) : value;
  }
  return target;
}

/** 套用一条命令；返回 true 表示「这条命令归我们管」。 */
export function applyNsCommand(statData, command, path) {
  const type = String(command?.type || '').toLowerCase();
  const args = Array.isArray(command?.args) ? command.args : [];
  const target = String(path ?? '');
  const owned = ownedPathOf(target);
  if (mvuAffinityPath(target)) return false;
  if (owned === NS) return true;
  if (coopScene && owned !== NS + '.Coop.回报') return true;
  if (owned === NS + '.Coop' || owned.startsWith(NS + '.Coop.')) {
    if (owned !== NS + '.Coop.回报') return true;
  }
  // 间章时段之外，模型写 `间章.*` 一律忽略：那些字段只在这段幕里有效，别让它留下脏状态。
  if (!interludeWritesAllowed && (owned === `${NS}.${INTERLUDE}` || owned.startsWith(`${NS}.${INTERLUDE}.`))) {
    return true;
  }
  // 反方向也要拦：间章时段内，主线那一章已经收尾了，它的进度字段写什么都不算（见上面的说明）。
  if (interludeWritesAllowed && owned.startsWith(`${NS}.主线.`)
    && MAIN_LOCKED_IN_INTERLUDE.has(owned.slice(`${NS}.主线.`.length))) {
    console.debug(`[故事导演] 间章时段忽略 AI 对主线进度的写入：${target}`);
    return true;
  }
  if (PLUGIN_OWNED.has(owned)) {
    console.debug(`[故事导演] 忽略 AI 对导演专有字段的写入：${target}`);
    return true;
  }
  if (type === 'set') {
    if (args.length < 2) return true;
    const previous = getPath(statData, target);
    setPath(statData, target, coerceFieldValue(target, parseCommandLiteral(args[args.length - 1]), previous));
    return true;
  }
  if (type === 'add') {
    if (args.length < 2) return true;
    const previous = Number(unwrap(getPath(statData, target))) || 0;
    const delta = Number(parseCommandLiteral(args[1])) || 0;
    setPath(statData, target, coerceFieldValue(target, previous + delta, previous));
    return true;
  }
  if (type === 'insert' || type === 'assign') {
    if (args.length >= 3) {
      const key = parseCommandLiteral(args[1]);
      const field = String(key);
      if (UNSAFE_KEYS.has(field)) return true;
      const value = parseCommandLiteral(args[2]);
      const collection = getPath(statData, target);
      if (Array.isArray(collection) && (typeof key === 'number' || key === '-')) {
        collection.splice(key === '-' ? collection.length : Number(key), 0, value);
        return true;
      }
      if (!isPlainObject(collection)) setPath(statData, target, {});
      const box = getPath(statData, target);
      const previous = box[field];
      const next = coerceFieldValue(field, value, previous);
      box[field] = isPlainObject(next) && isPlainObject(previous) ? mergeDeep(previous, next) : next;
      return true;
    }
    const value = parseCommandLiteral(args[1]);
    const collection = getPath(statData, target);
    if (Array.isArray(collection)) { collection.push(value); return true; }
    if (isPlainObject(collection) && isPlainObject(value)) { mergeDeep(collection, value); return true; }
    setPath(statData, target, value);
    return true;
  }
  if (type === 'delete' || type === 'remove' || type === 'unset') {
    if (args.length >= 2) {
      const key = parseCommandLiteral(args[1]);
      const collection = getPath(statData, target);
      if (Array.isArray(collection)) {
        const index = Number(key);
        if (Number.isInteger(index) && index >= 0 && index < collection.length) collection.splice(index, 1);
        return true;
      }
      if (isPlainObject(collection) && key !== undefined && key !== null) delete collection[String(key)];
      return true;
    }
    unsetPath(statData, target);
    return true;
  }
  return false;
}

/**
 * 主入口：把属于 `故事导演` 的命令自己套用到 statData，并**原地**把它们从 commands 里摘掉。
 * 返回 { owned, applied }。
 */
export function applyNsCommands(statData, commands) {
  if (!isPlainObject(statData) || !Array.isArray(commands) || !commands.length) return { owned: 0, applied: 0 };
  const mine = [];
  const rest = [];
  for (const command of commands) {
    const path = nsPathOfCommand(command);
    if (path === null || mvuAffinityPath(path)) rest.push(command);
    else mine.push({ command, path });
  }
  if (!mine.length) return { owned: 0, applied: 0 };
  let applied = 0;
  for (const { command, path } of mine) {
    const before = JSON.stringify(statData[NS] ?? null);
    try {
      applyNsCommand(statData, command, path);
    } catch (error) {
      console.debug(`[故事导演] 套用命令失败（已忽略）：${command?.full_match ?? path}`, error);
    }
    if (JSON.stringify(statData[NS] ?? null) !== before) applied++;
  }
  commands.length = 0;
  commands.push(...rest);
  return { owned: mine.length, applied };
}

/** 找到与 startPos 处开括号配对的闭括号（跳过引号内部；找不到返回 -1）。 */
function findMatchingCloseParen(str, startPos) {
  let depth = 1;
  let quote = '';
  for (let i = startPos; i < str.length; i++) {
    const ch = str[i];
    if (quote) {
      if (ch === '\\') { i++; continue; }
      if (ch === quote) quote = '';
      continue;
    }
    if (ch === '"' || ch === "'" || ch === '`') { quote = ch; continue; }
    if (ch === '(') depth++;
    else if (ch === ')') { depth--; if (!depth) return i; }
  }
  return -1;
}

/** 按顶层逗号切参数（引号/括号内的逗号不算）。 */
export function splitTopLevel(text) {
  const parts = [];
  let depth = 0;
  let quote = '';
  let current = '';
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (quote) {
      current += ch;
      if (ch === '\\') { current += text[i + 1] ?? ''; i++; continue; }
      if (ch === quote) quote = '';
      continue;
    }
    if (ch === '"' || ch === "'" || ch === '`') { quote = ch; current += ch; continue; }
    if (ch === '(' || ch === '[' || ch === '{') { depth++; current += ch; continue; }
    if (ch === ')' || ch === ']' || ch === '}') { depth--; current += ch; continue; }
    if (ch === ',' && depth === 0) { parts.push(current.trim()); current = ''; continue; }
    current += ch;
  }
  if (current.trim() !== '') parts.push(current.trim());
  return parts;
}

/**
 * 从正文里抠出属于我们命名空间的 MVU 命令（MVU 事件没送到时的兜底）。
 * 会自动跳过 fenced code block 里的示例，免得把「示例命令」当成真命令。
 */
export function extractNsCommands(text) {
  const source = String(text ?? '');
  const out = [];
  let i = 0;
  while (i < source.length) {
    const match = source.substring(i).match(/_\.(set|insert|assign|add|remove|delete|unset)\(/);
    if (!match || match.index === undefined) break;
    const start = i + match.index;
    const open = start + match[0].length;
    const close = findMatchingCloseParen(source, open);
    if (close === -1) { i = open; continue; }
    if (source[close + 1] !== ';') { i = close + 1; continue; }
    if (insideFence(source, start)) { i = close + 2; continue; }
    const args = splitTopLevel(source.slice(open, close));
    const full_match = source.slice(start, close + 1) + ';';
    i = close + 2;
    if (!args.length || nsPathOfCommand({ args }) === null) continue;
    out.push({ type: match[1], full_match, args, reason: '', index: start });
  }
  return out;
}

/**
 * ★ 0.38.3：**从「这一楼的回复原文」里读模型自己报的落拍**（用户报的「怎么又第一拍已落地了」）。
 *
 * 为什么非读原文不可（真事故）：`本拍已落` 是**常驻变量**，插件每轮从 MVU 抄一遍。
 * 于是「上一拍 / 上一章留下的 true」和「模型这一轮刚报的 true」在插件眼里长得**一模一样** ——
 * 只要那个 true 还在（我们写回 false 之后又会被宿主按旧基准盖回来），插件就会把它当成
 * **新**回报消费掉。用户看到的就是「新的一章刚开，第 1 拍自己就落地了」，
 * 而那一轮的额外模型其实**一个 `故事导演` 字段都没写**。
 *
 * 现场（llm-api-431 的原始响应）：额外模型那一轮只写了时间 / 精力 / NPC，
 * `故事导演.*` 一个都没有；可下一轮注入里的快照已经是 `当前拍 2 / 本拍已落 false`。
 *
 * 所以落拍改成只认**回复原文里那条命令**（模型这一轮到底写了什么）。
 *
 * 返回 `{ hasAnyOp, main, interlude }`：
 *   · `hasAnyOp` —— 这一楼有没有出现**任何** `故事导演.*` 命令
 *     （用来判断这套宿主里「回报会不会落进正文」，见 index.js 的 landingReportedByReply）；
 *   · `main` / `interlude` —— 回复里有没有把对应的 `本拍已落` 写成 `true`。
 * 两种写法都认：`_.set('故事导演.主线.本拍已落', true)`（契约里的写法）与
 * `{"op":"replace","path":"/故事导演/主线/本拍已落","value":true}`（MVU 额外模型的原生输出）。
 * 围栏 / 行内代码里的示例不算（注入块里的示例命令会被模型整段抄回去）。
 */
export function landingOpsInReply(text) {
  const src = String(text ?? '');
  const out = { hasAnyOp: false, main: false, interlude: false };
  if (!src) return out;
  const kindOf = (section) => (section === '间章' ? 'interlude' : (section === '主线' ? 'main' : ''));
  const operations = [];
  const mark = (section, field, value) => {
    const kind = kindOf(section);
    if (!kind) return;
    out.hasAnyOp = true;
    if (field === KEY_BEAT_DONE) out[kind] = value === true;
  };
  // 读取完整参数，三参数 set 的末项才是新值。
  for (const m of src.matchAll(/_\.set\(/g)) {
    if (insideFence(src, m.index)) continue;
    const start = m.index + m[0].length, end = findMatchingCloseParen(src, start);
    if (end < 0) continue;
    const args = splitTopLevel(src.slice(start, end));
    if (args.length < 2) continue;
    const path = /^(?:stat_data\.)?故事导演\.(主线|间章)\.(.+)$/.exec(String(parseCommandLiteral(args[0])));
    if (path) operations.push({ index: m.index, section: path[1], field: path[2], value: parseCommandLiteral(args.at(-1)) });
  }
  // 按 JSON 对象边界读取，不能借用下一条 patch 的 value；跳过字符串内的花括号。
  let start = -1, depth = 0, quoted = false;
  for (let i = 0; i < src.length; i++) {
    const ch = src[i];
    if (start < 0) {
      if (ch !== '{' || insideFence(src, i)) continue;
      start = i; depth = 1; quoted = false;
      continue;
    }
    if (quoted) {
      if (ch === '\\') i++;
      else if (ch === '"') quoted = false;
      continue;
    }
    if (ch === '"') { quoted = true; continue; }
    if (ch === '{') depth++;
    if (ch !== '}' || --depth > 0) continue;
    try {
      const patch = JSON.parse(src.slice(start, i + 1));
      const path = /^\/(?:stat_data\/)?故事导演\/(主线|间章)\/([^/]+)$/.exec(patch.path);
      if (path && ['add', 'replace', 'insert', 'remove'].includes(patch.op)) {
        operations.push({ index: start, section: path[1], field: path[2], value: patch.op === 'remove' ? false : patch.value });
      }
    } catch { /* Malformed JSON cannot report a completed beat. */ }
    start = -1;
  }
  for (const op of operations.sort((a, b) => a.index - b.index)) mark(op.section, op.field, op.value);
  return out;
}

/**
 * ★ 0.38.8（别人报的「没解析到 <StoryEpic> 区块，换什么都没用」）：
 * **说清到底是哪一种失败** —— 这一句报错以前把四种完全不同的原因揉成了一句，
 * 于是用户只会去换模型、换预设（当然都没用）。
 *
 *   ① `truncated` —— 区块**开了头没闭合**：这条回复被截断了（长度上限 / 上游掐断）。
 *      换哪个模型都一样，得把长度上限调大，或让它写短。
 *   ② `wrong-tag` —— 它输出的是**别的区块**（比如要 `<StoryEpic>` 却给了 `<StoryChapters>`）：
 *      入口点错了，或者模型没照这次任务的格式走。
 *   ③ `no-block` —— 回复里**压根没有**我们的区块：模型没照这次任务的格式输出。
 *       0.41.10：**别再说「被预设盖掉」** —— 这条通道（`direct` 裸请求 / `profile` 连接配置）
 *      根本不经过酒馆的提示词管理器预设，也不套神谕自己的破限。报障的人会照着我们这句话去查预设。
 *   ④ `no-fields` —— 区块在，但字段认不出来（名字对不上 / 值是空的）。调用方拿
 *      `recognizedFieldNames()` 把它实际用的字段名列出来。
 *
 * @returns {{kind:'ok'|'truncated'|'wrong-tag'|'no-block'|'no-fields', hint:string, saw:string}}
 */
export function storyBlockFailure(text, tag) {
  const raw = String(text ?? '');
  const s = stripPreThink(raw);
  const name = String(tag ?? '');
  if (parseBlocks(s, name).length) return { kind: 'ok', hint: '', saw: name };
  if (new RegExp(`<${name}[^>]*>`, 'i').test(s)) {
    return { kind: 'truncated', hint: `<${name}> 开了头却没有闭合 —— 这次回复**被截断了**（长度上限不够，或上游掐断）`, saw: name };
  }
  if (/<preThink\b[^>]*>(?:(?!<\/preThink\s*>)[\s\S])*$/i.test(raw)) {
    return { kind: 'truncated', hint: '<preThink> 未闭合，尚未收到可用的剧情结果区块（可能输出被截断）', saw: 'preThink' };
  }
  const other = s.match(/<Story([A-Za-z]+)[\s>]/);
  if (other) {
    return { kind: 'wrong-tag', hint: `它输出的是 <Story${other[1]}>，不是这次要的 <${name}>`, saw: `Story${other[1]}` };
  }
  return { kind: 'no-block', hint: `回复里压根没有 <${name}> 区块 —— 模型没照这次任务的格式输出（这条通道不经过酒馆预设，不用去查预设）`, saw: '' };
}

/** 区块在、但字段认不出来时：把**它实际用的字段名**列出来，方便一眼看出差在哪。 */
export function recognizedFieldNames(blockText) {
  return Object.keys(parseAttributes(blockText || '')).filter((key) => String(key).trim());
}

/**
 * 位置是否落在 ``` 围栏里，或落在一行里未闭合的行内 `code` 里。
 * 注入块把示例命令写成 `` `_.set(...)` ``，模型整段抄回去时不该被当成真命令。
 *
 * ⚠ 早期版本是「数全文反引号奇偶」，正文里随便一个落单的反引号就会把后面所有真命令一起吞掉
 *（而这正是兜底路径存在的意义）。现在按行判定：
 *   · 行内：这一行里、位置之前有奇数个反引号 → 还在行内代码里；
 *   · 围栏：整个文本里 ``` 的个数为奇数 → 还在围栏里。
 */
function insideFence(source, index) {
  const before = source.slice(0, index);
  const fences = before.match(/^\s*```/gm);
  if (fences && fences.length % 2 === 1) return true;
  const line = before.slice(before.lastIndexOf('\n') + 1);
  const inline = line.match(/`/g);
  return !!inline && inline.length % 2 === 1;
}

/** 世界书条目 → 一段纯文本（给神谕当规则来源）。 */
export function worldbookDigest(entries) {
  const list = Array.isArray(entries) ? entries : [];
  return list
    .filter((entry) => entry && typeof entry.content === 'string' && entry.content.trim())
    .map((entry) => {
      const title = String(entry.comment ?? entry.name ?? '').trim();
      return title ? `## ${title}\n${entry.content.trim()}` : entry.content.trim();
    })
    .join('\n\n');
}

/**
 * 把「新设计的拍」并进「已有的拍列表」——**保住已经演过的那些，新拍接在后面**。
 *
 * ★ 补事故：以前 applyChapter 的 keep 默认 0，任何没显式传 keep 的路径都会把已演的拍全丢掉、
 *   拍号回到 1（用户演到第 2 拍、主线一重生成就被打回第 1 拍重来）。
 *   抽成纯函数就是为了能离线测这个行为。
 *
 * @param {string[]} oldBeats 当前拍列表
 * @param {number} played     已经真的演过几拍（以「当前拍 - 1」为准）
 * @param {string[]} fresh    新设计出来的拍
 * @param {number} maxBeats   总拍数上限
 * @returns {string[]} 合并后的拍列表
 */
export function mergeBeats(oldBeats, played, fresh, maxBeats) {
  const old = (Array.isArray(oldBeats) ? oldBeats : []).filter((b) => String(b ?? '').trim());
  const cap = Math.max(1, Math.round(Number(maxBeats) || 1));
  const kept = Math.max(0, Math.min(old.length, Math.round(Number(played) || 0)));
  const room = Math.max(1, cap - kept);
  const added = (Array.isArray(fresh) ? fresh : []).filter((b) => String(b ?? '').trim()).slice(0, room);
  // 只做「保住已演的 + 接上新设计的」。**不**去补回旧的、还没演的拍：
  // 那些正是这次要换掉的（它们已经被判定走不通），捡回来等于把废案重新塞进队列。
  // 最后再夹一次上限：极端情况下（played 已达上限）追加会让总数超一点。
  return [...old.slice(0, kept), ...added].slice(0, cap);
}

/**
 * 给神谕的「只写剩余的 N 拍」：`keep` 为 0 时给一整章，否则给剩下的额度。
 * 与 mergeBeats 配套（否则会多给拍、或者少给拍）。
 */
export function remainingBeatBudget(keep, target) {
  const t = Math.max(1, Math.round(Number(target) || 1));
  const k = Math.max(0, Math.round(Number(keep) || 0));
  return k > 0 ? Math.max(1, t - k) : t;
}

/**
 * 自带世界书要不要更新？—— 抽成纯函数是为了能离线测（真正的更新要酒馆 API）。
 *
 * @param {string} bundled   自带那份的版本标记（世界书 JSON 的 srVersion）
 * @param {string} installed 酒馆里那本的版本标记（空串 = 老版本，没标记）
 * @returns {'update'|'up-to-date'|'no-version'}
 */
export function worldbookUpdateDecision(bundled, installed) {
  const b = String(bundled ?? '').trim();
  const i = String(installed ?? '').trim();
  if (!b) return 'no-version';    // 自带那份没标记 → 不动（宁可不动，也别把用户手里的覆盖掉）
  if (i === b) return 'up-to-date';
  return 'update';                // 没标记（很旧）或版本不同 → 更新
}

/**
 * ★ **这份命名空间里到底有没有我们的东西** —— 用来在两份变量树之间挑出「真实的那一份」。
 *
 * 为什么需要（0.25.1 修的真事故）：MVU 有**两个存放位置** —— 当前楼层（message）与聊天级（chat）。
 * 插件原来只写当前楼层，于是「状态的续命」全靠 MVU 把这一楼的更新合并回聊天级。
 * 有的卡会合并，有的**不会** —— 那种卡上，每一楼都从聊天级基准重新起一份变量，
 * 而基准里没有我们写的东西：用户发一条 → 插件读到「还没有篇章」→ 花一次神谕定一部
 * → 写进这一楼 → 下一条又没了 → 再定一部……表现就是「刚生成好一个篇章，推进一步又重新生成了」。
 *
 * 判据：篇章有名字 / 有章表，或者主线有章名 / 有拍，或者章节史里有章。
 * ⚠ 只看**我们自己的**键，不看别的扩展往 stat_data 里放的东西 —— 否则每份树都算「有内容」。
 */
export function nsHasState(ns) {
  if (!isPlainObject(ns)) return false;
  const epic = isPlainObject(ns[EPIC]) ? ns[EPIC] : null;
  if (epic) {
    if (String(unwrap(epic[EP.title]) ?? '').trim()) return true;
    if (epicChapters(epic).length) return true;
  }
  const main = isPlainObject(ns['主线']) ? ns['主线'] : null;
  if (main) {
    if (String(unwrap(main[MAIN_TITLE]) ?? '').trim()) return true;
    if (beatsOf(main).length) return true;
    if (Object.keys(subdivTable(main)).length) return true;
  }
  const il = isPlainObject(ns[INTERLUDE]) ? ns[INTERLUDE] : null;
  if (il) {
    if (truthy(il[IL.active])) return true;
    if (String(unwrap(il[IL.title]) ?? '').trim()) return true;
    if (interludeBeatsOf(il).length) return true;
  }
  for (const kind of ['支线', '插曲']) {
    const box = isPlainObject(ns[kind]) ? ns[kind] : null;
    if (box && Object.keys(box).some((key) => !key.startsWith('$') && isPlainObject(box[key]))) return true;
  }
  const history = isPlainObject(ns['章节史']) ? ns['章节史'] : null;
  return !!history && Object.keys(history).some((key) => /^\d+$/.test(key));
}

/**
 * ★ **回退一层时，这一拍该退到第几拍？**（纯函数，0.26.2）
 *
 * 用户问的：「把最新回复删掉、回退一层，那这一拍已经落了的标识能回退吗？
 * 然后重新生成的时候，重新注入这一拍。」
 *
 * 事实是：`本拍已落` 这些 token 住在**每一楼的变量快照**里，删掉那一楼它就自然没了 ——
 * 但 `当前拍` 是**插件自己的数字**（只推不拉，见 TOKEN_PULL 的注释），不跟着退。
 * 于是「标识说没落、数字说已落」，重新生成就会去注入**下一拍**（正是用户看到的不对劲）。
 *
 * 所以：检测到**回复数变少**（删楼）时，去读 MVU 当前楼层快照里的 `当前拍` ——
 * 那是「那一楼的时候模型看到的进度」，比手里的数字更接近被撤掉那段剧情的真实状态。
 * 只往回退、不往前追；快照拿不到、或者并不更早 → 什么都不做（宁可不退，也不要乱退）。
 *
 * @param {object} opts
 * @param {number} opts.count 现在的 AI 回复数
 * @param {number} opts.lastCount 上一次心跳时的 AI 回复数（0 = 还没记过）
 * @param {number} opts.mine 插件手里的 `当前拍`
 * @param {number} opts.snapshot MVU 当前楼层快照里的 `当前拍`
 * @returns {number|null} 要退回的拍号；null = 不动
 */
export function beatRollbackTarget({ count = 0, lastCount = 0, mine = 0, snapshot = NaN } = {}) {
  const rawNow = Number(count);
  const rawBefore = Number(lastCount);
  // 回复数只可能是「非负整数」：不是这个形状就什么都不做（比如刚存进来是 undefined）。
  if (!Number.isFinite(rawNow) || rawNow < 0 || !Number.isFinite(rawBefore) || rawBefore < 0) return null;
  const now = Math.round(rawNow);
  const before = Math.round(rawBefore);
  if (!before || now >= before) return null;            // 没有回退（或还没记过基准）
  const snap = Math.round(Number(snapshot));
  const cur = Math.max(1, Math.round(Number(mine) || 1));
  if (!Number.isFinite(snap) || snap < 1 || snap >= cur) return null;   // 快照并不更早 → 不回退
  return snap;
}

/**
 * 同一章里收到几次「当前主线不合适」才允许**动篇章**。
 *
 * 这是用户定的原则，原话：
 *   「如果正文合理性审查，返回当前主线提示词不合适，则重新生成拍；
 *     若三次在同一章节的主线收到不合适信号，才重整篇章。」
 */
export const STRIKES_BEFORE_EPIC = 3;

/**
 * 审查升级梯的**判定**（纯函数 —— 抽出来是为了能离线把这条原则钉住）。
 *
 * 只有两种动作，没有第三种：
 *   · `retry` —— 重新设计**还没演的**拍（已演的一字不动），**不动篇章**；
 *   · `epic`  —— 同一章累计到第 3 次仍然不合适 → 才允许**改篇章**（只改还没写的章）+ 重建这一章。
 *
 * 几条容易被写坏的规矩（都在这里定死，调用方不许自己再算）：
 *   ① 计数是**按章累计**的：同一章里攒够 3 次就升级，**不要求连续**
 *      （以前要求「连续三次」且换一次就清零，结果永远攒不满 → 梯子形同虚设）；
 *   ② **同一章最多动一次篇章**（`epicRewritten`）：否则「改篇章 → 模型又报一次 → 又改篇章」
 *      会变成无限改大纲 —— 那正是用户抱怨的「大纲自己变了」；
 *   ③ 换章 / 用户手动整章重写 = 新的一章 → 调用方把计数清掉（额度重新算）。
 *
 * @param {object} opts
 * @param {number} opts.strikes 这一章**已经**收到过几次「不合适」
 * @param {boolean} [opts.epicRewritten] 这一章是否已经动过篇章
 * @returns {{action:'retry'|'epic', attempt:number, nextStrikes:number, reason:string}}
 */
export function reviewLadder({ strikes = 0, epicRewritten = false } = {}) {
  const n = Math.max(0, Math.round(Number(strikes) || 0));
  // 展示用与累计值都**夹在上限**：同一章动过篇章之后再怎么报，也还是「第 3/3 次」，
  // 不会出现「第 4/3 次」这种一眼就错的提示。
  const attempt = Math.min(STRIKES_BEFORE_EPIC, n + 1);
  const nextStrikes = Math.min(STRIKES_BEFORE_EPIC, n + 1);
  const reason = `同一章第 ${attempt} 次被判「不合适」`;
  if (n >= STRIKES_BEFORE_EPIC - 1 && !epicRewritten) {
    return { action: 'epic', attempt, nextStrikes, reason };
  }
  return { action: 'retry', attempt, nextStrikes, reason };
}

/**
 * ★ 0.32.0（用户提的）：把「篇章 + 主线」的记录导成 **Markdown**。
 *
 * 为什么放在 model.js：它**纯** —— 只吃数据、不碰 DOM / 酒馆 API，
 * 所以探针可以直接喂 fixtures 去验格式（而不是只做源码字符串检查）。
 *
 * 格式上守三条：
 *   · **表格不许被内容破坏**：单元格里的 `|` 转义、换行压成空格；
 *   · **进度一眼看得出来**：章表 `✔ 已写 / ▶ 正在写 / · 还没写`，拍 `✔ 已演 / ▶ 本轮 / · 还没到`；
 *   · **没开篇也要能导出**：那种情况只写一行说明，不吐半张空表。
 */

/** Markdown 表格单元格：转义竖线，把换行与连续空白压成一个空格。 */
function mdCell(text) {
  return String(text ?? '').replace(/\|/g, '\\|').replace(/\s+/g, ' ').trim();
}

/** 本地时间 `YYYY-MM-DD HH:MM`（不用 toISOString：那是 UTC，还会带 T 与 Z）。 */
function mdWhen(date) {
  const d = date instanceof Date ? date : new Date(date);
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
}

export function renderStoryLog({
  epic = null,
  main = null,
  history = [],
  archived = [],
  tone = '',
  version = '',
  chat = '',
  now = new Date(),
} = {}) {
  const out = [];
  const started = epicStarted(epic);
  const mainTitle = String(unwrap(main?.[MAIN_TITLE]) ?? '').trim();
  const beats = beatsOf(main);
  const current = currentBeat(main);
  const past = Array.isArray(history) ? history.filter(Boolean) : [];
  const finished = (Array.isArray(archived) ? archived : []).filter((item) => item && item.why === 'finished');

  out.push('# 故事导演 · 篇章与主线记录', '');
  out.push(`- 导出时间：${mdWhen(now)}`);
  if (version) out.push(`- 插件版本：${version}`);
  if (tone) out.push(`- 基调：${tone}`);
  if (chat) out.push(`- 聊天：${chat}`);
  out.push('');

  if (!started && !mainTitle && !beats.length && !past.length) {
    out.push('（这个聊天还没有开局：既没有篇章，也没有主线。聊两句之后再来看。）', '');
    return out.join('\n');
  }

  out.push('## 一、当前篇章', '');
  if (started) {
    const title = String(unwrap(epic[EP.title]) ?? '').trim();
    const chapters = epicChapters(epic);
    const written = epicChapter(epic);
    const total = chapters.length;
    out.push(`### ${title ? `《${title}》` : '（未命名）'}`, '');
    const line = String(unwrap(epic[EP.line]) ?? '').trim();
    if (line) out.push(`> ${line}`, '');
    out.push(`- **进度**：${epicFinished(epic) ? `已写完（共 ${total} 章）` : `已写 ${written} / 共 ${total} 章`}`);
    const climax = epicClimax(epic);
    if (climax) out.push(`- **大高潮**：${climax}`);
    const hooks = epicHooks(epic);
    if (hooks.length) out.push(`- **伏笔**：${hooks.join('；')}`);
    const ledger = String(unwrap(epic[EP.ledger]) ?? '').trim();
    if (ledger) out.push(`- **既成事实**：${ledger}`);
    out.push('');
    if (chapters.length) {
      out.push('#### 章表', '', '| # | 状态 | 这一章 |', '| --- | --- | --- |');
      chapters.forEach((text, index) => {
        const n = index + 1;
        const mark = n <= written ? '✔ 已写' : (n === written + 1 ? '▶ 正在写' : '· 还没写');
        out.push(`| ${n} | ${mark} | ${mdCell(text)} |`);
      });
      out.push('');
    }
  } else {
    out.push('（还没有篇章。）', '');
  }

  out.push('## 二、主线', '');
  if (mainTitle || beats.length) {
    out.push(`### ${mainTitle || '（未命名）'}`, '');
    const arc = String(unwrap(main?.[MAIN_ARC]) ?? '').trim();
    if (arc) out.push(`- **分卷**：${arc}`);
    const goal = String(unwrap(main?.[MAIN_GOAL]) ?? '').trim();
    if (goal) out.push(`- **章目标**：${goal}`);
    const scope = String(unwrap(main?.[MAIN_SCOPE]) ?? '').trim();
    if (scope) out.push(`- **范围**：${scope}`);
    if (truthy(main?.[MAIN_CLOSED])) out.push('- **状态**：这一章已经收尾');
    out.push('');
    if (beats.length) {
      const at = Math.min(Math.max(Number(current) || 1, 1), beats.length);
      out.push(`#### 拍（本轮第 ${at} 拍 / 共 ${beats.length} 拍）`, '');
      beats.forEach((text, index) => {
        const n = index + 1;
        const mark = n < at ? '✔ 已演' : (n === at ? '▶ 本轮' : '· 还没到');
        out.push(`${n}. ${mark} —— ${text}`);
      });
      out.push('');
    }
  } else {
    out.push('（还没有主线。）', '');
  }

  out.push('## 三、演过的章（章节史）', '');
  if (past.length) {
    out.push('| # | 章标题 | 分卷 | 实际达成的目标 |', '| --- | --- | --- | --- |');
    past.forEach((item, index) => {
      const box = isPlainObject(item) ? item : {};
      out.push(`| ${index + 1} | ${mdCell(box[MAIN_TITLE] ?? item)} | ${mdCell(box[MAIN_ARC])} | ${mdCell(box[MAIN_GOAL])} |`);
    });
    out.push('');
  } else {
    out.push('（还没有演完的章。）', '');
  }

  if (finished.length) {
    out.push(`## 附：已归档的篇章（${finished.length} 部）`, '');
    for (const item of finished) {
      const chapters = Array.isArray(item.chapters) ? item.chapters : [];
      out.push(`### 《${mdCell(item.title) || '（未命名）'}》`, '');
      out.push(`- **章数**：${chapters.length}${item.written ? `（写到第 ${item.written} 章）` : ''}`);
      if (item.climax) out.push(`- **大高潮**：${item.climax}`);
      if (Array.isArray(item.hooks) && item.hooks.length) out.push(`- **伏笔**：${item.hooks.join('；')}`);
      if (item.ledger) out.push(`- **既成事实**：${item.ledger}`);
      out.push('');
      chapters.forEach((text, index) => out.push(`${index + 1}. ${mdCell(text)}`));
      if (chapters.length) out.push('');
    }
  }

  return out.join('\n').replace(/\n{3,}/g, '\n\n').replace(/\s+$/, '') + '\n';
}

/**
 * ★ 0.32.1：把世界书里**给别的管线用的模板 / 脚本**从设计提示词里剔掉。
 *
 * 真事故（用户报「切成日常之后一直生成失败」）：一次请求 60k 字，其中 **40k 是世界书 dump**，
 * 里面混着 MVU 的 EJS 模板（`<%_ … _%>` / `getMessageVar('stat_data…')` / `_.set(` …）。
 * 设计师既用不上这些代码，它们还白占体积、把请求推大。
 *
 * 判据保守：**按空行分段，整段命中模板标记才丢** —— 普通设定文字一个字都不动。
 *
 * @returns {{text:string, dropped:number}} dropped = 丢掉的段数
 */
export function stripScriptChunks(text) {
  const SCRIPT = /<%|%>|getMessageVar|get_message_variable|stat_data|_\s*\.\s*(get|set|insert|assign|remove|delete|push|unset)\s*\(|<UpdateVariable>|<status_current_variables>|\{\{\s*(get|set)var::|\[mvu_update\]|\[InitVar\]/;
  const chunks = String(text ?? '').split(/\n{2,}/);
  const keep = chunks.filter((chunk) => !SCRIPT.test(chunk));
  return { text: keep.join('\n\n'), dropped: chunks.length - keep.length };
}

/**
 * ★ 0.32.1：认出**传输层**的失败（连不上 / 被掐断 / 超时）。
 *
 * 真事故里它只是一句 `Network request failed.`，退避却按 90 秒那一档走 ——
 * 于是每 1.5 分钟重烧一次同样的大请求，用户看到的就是「一直生成失败」。
 * 判据保守：只认传输层字样，不猜 HTTP 语义；**用户主动中断**不算（那条路另有处理）。
 *
 * @returns {string} 命中的字样（没命中就空串）
 */
export function transportErrorOf(error) {
  const text = [
    error?.message,
    error?.cause?.message,
    error?.name,
    typeof error === 'string' ? error : '',
  ].filter(Boolean).join(' | ');
  if (!text) return '';
  const hit = text.match(/network request failed|failed to fetch|fetch failed|networkerror|econn[a-z]*|etimedout|timed?\s*out|socket hang ?up|connection (reset|closed|refused)|broken pipe|dns|undici/i);
  return hit ? hit[0] : '';
}


// ────────────────────────────────────────────────────────────────────────────
// 拍内细分（0.51.0）
// ────────────────────────────────────────────────────────────────────────────

/**
 * ★ 0.51.0（用户提的）：**一拍写不完，就把它细分**。
 *
 * 需求原话：「一般一个节拍一层楼，但有时候某个节拍一层楼写不完、或者那样写不够细腻。
 * 想给某个节拍做一个细分，拓展它、让它写得更细腻，细分走完还能接上原本的节拍。」
 *
 * 所以细分 = **挂在当前这一拍下面的几格**，不是另一条线（也不是间章）：
 *   · 拍表一个字不改 —— 还是那 6 拍，只是第 3 拍内部多了 4 格；
 *   · 插件照旧只注入「本轮这一格」，模型照旧回报 `本拍已落`；
 *   · 插件把「落了」记在**格子**上：还有下一格就推进格号，最后一格落了才把这一拍算落地、
 *     回到本章的下一拍 —— 这就是「细分走完还能接上原本的节拍」。
 */
export const SUBDIV = '细分';
/**
 * ★ 0.52.0（用户提的）：**可以提前把还没演到的拍也细分好**，到那一拍自动生效。
 *
 * 形状：`{ "3": { 标题, 格[], 当前 }, "5": {…} }` —— 按拍号存，一拍一份。
 * 老存档里只有一份 `细分`（0.51.x 的形状，挂在当前拍上），读取时兼容（见 subdivTable）。
 */
export const SUBDIV_TABLE = '细分表';
export const SD = {
  /** 挂在第几拍（只有等于 `主线.当前拍` 时才生效）。 */
  beat: '拍',
  title: '标题',
  /** 细分成几段：一条 = 一段 = 一层楼（是这一拍的展开，不是新加的拍）。 */
  items: '格',
  /** 正在演第几段（1 起）。 */
  current: '当前',
  /**
   * ★ 0.53.0（用户提的）：**先把这一拍分析一遍，再把它改写成几步** ——
   * 这一行就是那次分析（「它要让人看到什么变化 / 为什么一步写不完 / 切成几步各交什么」）。
   * 只给导演看（面板），不进正文注入；改写的依据留个底，后续想重排也知道当初怎么想的。
   */
  plan: '分析',
};

/** 把存档里的一份细分（老的单份 / 表里的一格）归一化；结构不对 → null。 */
function normalizeSubdiv(raw, fallbackBeat = 1) {
  if (!isPlainObject(raw)) return null;
  const itemsRaw = Array.isArray(raw[SD.items]) ? raw[SD.items] : [];
  const items = itemsRaw.map((item) => String(unwrap(item) ?? '').trim()).filter(Boolean);
  if (!items.length) return null;
  return {
    beat: Math.max(1, Math.round(toNumber(raw[SD.beat] ?? fallbackBeat, 1))),
    title: String(unwrap(raw[SD.title]) ?? '').trim(),
    plan: String(unwrap(raw[SD.plan]) ?? '').trim(),
    items,
    current: Math.max(1, Math.round(toNumber(raw[SD.current], 1))),
  };
}

/** 读这一章的细分（**老的**单份形状；新的按拍存见 subdivTable）。 */
export function subdivOf(main) {
  return normalizeSubdiv(main?.[SUBDIV]);
}

/**
 * 整张「细分表」：拍号 → 归一化后的那一条。
 * 兼容 0.51.x 的老存档（只有一份 `细分`）—— 它只对它自己记的那一拍生效。
 */
export function subdivTable(main) {
  const out = {};
  const table = main?.[SUBDIV_TABLE];
  if (isPlainObject(table)) {
    for (const [key, raw] of Object.entries(table)) {
      const beat = Math.round(toNumber(key, 0));
      if (!beat || beat < 1) continue;
      const norm = normalizeSubdiv(raw, beat);
      if (norm) out[beat] = norm;
    }
  }
  const legacy = normalizeSubdiv(main?.[SUBDIV], 1);
  if (legacy && !out[legacy.beat]) out[legacy.beat] = legacy;
  return out;
}

/** 某一拍排好的细分（没排过 → null）。 */
export function subdivAt(main, beat) {
  const table = subdivTable(main);
  return table[Math.max(1, Math.round(toNumber(beat, 1)))] || null;
}

/**
 * 细分**此刻是否生效**：当前这一拍排过，才算生效。
 * 提前排好的后面几拍就躺在表里不动 —— 等拍到那一拍，它自然就成了 active（沉浸式游玩靠这个）。
 */
export function subdivActive(main) {
  return subdivAt(main, currentBeat(main));
}

/** 这一格落了之后的下一步：还有下一格 → 推进；已经是最后一格 → `finished: true`。 */
export function subdivAdvance(sd) {
  if (!sd || !Array.isArray(sd.items) || !sd.items.length) return null;
  const k = Math.min(sd.items.length, Math.max(1, Math.round(toNumber(sd.current, 1))));
  if (k < sd.items.length) return { ...sd, current: k + 1, finished: false };
  return { ...sd, current: sd.items.length, finished: true };
}

/**
 * 拆开单条细分里的「局面推进（可验证事件）」与「导演着墨（给正文模型的写法/节奏/感情嘱托）」。
 * - 兼容 0.72.0 新双层格式（`【局面推进】… ｜ 【导演着墨】…`）与老格式纯文本；
 * - 这样 `<本轮这一拍>` 与额外模型只盯「局面推进」是否发生，而写正文模型能单独看到完整着墨要求。
 */
export function parseSubdivSegment(raw) {
  const full = String(unwrap(raw) ?? '').trim();
  if (!full) return { plot: '', direction: '', full: '' };
  const dirMatch = full.match(/(?:\s*[｜|]\s*|\s+|^)(?:【(?:导演着墨|导演嘱托|着墨要求|着墨与节奏|写作指导)[：:]?】|(?<=^|\n|\s*[｜|]\s*)(?:导演着墨|导演嘱托|着墨要求|着墨与节奏)[：:])\s*([\s\S]*)$/);
  const stripPlotTag = (text) => String(text ?? '')
    .replace(/^\s*【(?:局面推进|局面与推进|场景推进|场景与推进|本段推进)[：:]?】\s*/, '')
    .replace(/\s*[｜|]\s*$/, '')
    .trim();
  if (!dirMatch) {
    return { plot: stripPlotTag(full) || full, direction: '', full };
  }
  const before = full.slice(0, dirMatch.index);
  const plot = stripPlotTag(before) || full;
  const direction = String(dirMatch[1] ?? '').replace(/^[：:]\s*/, '').trim();
  return { plot, direction, full };
}

/**
 * 解析神谕给的 `<StorySubBeats>` 区块。
 *
 * 格式（与其它设计任务一致：标题 + 编号条）：
 * ```
 * <StorySubBeats>
 * 标题: 〔这一拍的细分标题〕
 * 1. 〔第一段：一层楼能演完的一个回合〕
 * 2. 〔第二格〕
 * </StorySubBeats>
 * ```
 */
export function subdivFromBlock(block, { beat = 1, limit = 6 } = {}) {
  const text = String(block ?? '').replace(/\r/g, '').trim();
  if (!text) return null;
  const pick = (name) => {
    const hit = text.match(new RegExp(`^\\s*${name}\\s*[:：]\\s*(.+)$`, 'm'));
    return hit ? String(hit[1]).trim() : '';
  };
  const title = pick('标题');
  const plan = pick('分析');
  // 去掉「拍号 / 标题 / 分析 / 段」那几行再拆编号条（留着它们 splitBeats 也可能当成一条）
  const body = text
    .split('\n')
    .filter((line) => !/^\s*(?:拍号|对应拍号|所属拍|拍|标题|分析|段)\s*[:：]/.test(line)
      && !/^\s*第\s*\d+\s*拍\s*$/.test(line))
    .join('\n');
  const cap = Math.max(1, Math.min(8, Math.round(toNumber(limit, 6))));
  const items = splitBeats(body).slice(0, cap);
  if (!items.length) return null;
  return {
    [SD.beat]: Math.max(1, Math.round(toNumber(beat, 1))),
    [SD.title]: title,
    [SD.plan]: plan,
    [SD.items]: items,
    [SD.current]: 1,
  };
}

/**
 * 解析批量自动细拍回复中的多个 `<StorySubBeats>` 区块。
 * 每个区块通过 `拍号: N`（也兼容 `拍: N` / `第 N 拍`）指明归属拍号，
 * 由模型自主决定哪些拍需要细拍、各拆成几段（默认上限 6 段，不受全局 subdivCount 压死）。
 * 若模型显式输出 `无需细分:`（或 `无需细拍:`）且无有效拍块，返回 `{ entries: {}, skipped: true, reason }`。
 */
export function subdivBatchFromRaw(raw, { minBeat = 1, maxBeat = 8, maxItemsPerBeat = 6 } = {}) {
  const blocks = parseBlocks(raw, 'StorySubBeats');
  const lo = Math.max(1, Math.round(toNumber(minBeat, 1)));
  const hi = Math.max(lo, Math.round(toNumber(maxBeat, 8)));
  const cap = Math.max(1, Math.min(8, Math.round(toNumber(maxItemsPerBeat, 6))));
  const entries = {};
  let skipped = false;
  let reason = '';
  for (const block of blocks) {
    const text = String(block ?? '').replace(/\r/g, '').trim();
    if (!text) continue;
    const skipMatch = text.match(/^\s*(?:无需细分|无需细拍|不需细分|跳过细分)\s*[:：]?\s*(.*)$/m);
    if (skipMatch && !/^\s*(?:拍号|拍)\s*[:：]/m.test(text)) {
      skipped = true;
      reason = String(skipMatch[1] || '').trim();
      continue;
    }
    const beatLine = text.match(/^\s*(?:拍号|对应拍号|所属拍|拍)\s*[:：]\s*(.+)$/m);
    let beatNo = 0;
    if (beatLine) {
      const m = String(beatLine[1]).match(/(\d+)/);
      if (m) beatNo = Math.round(toNumber(m[1], 0));
    } else {
      const headMatch = text.match(/^\s*第\s*(\d+)\s*拍/m);
      if (headMatch) beatNo = Math.round(toNumber(headMatch[1], 0));
    }
    if (!beatNo || beatNo < lo || beatNo > hi) continue;
    const parsed = subdivFromBlock(text, { beat: beatNo, limit: cap });
    if (!parsed || !Array.isArray(parsed[SD.items]) || !parsed[SD.items].length) continue;
    entries[beatNo] = {
      beat: beatNo,
      title: parsed[SD.title] || '',
      plan: parsed[SD.plan] || '',
      items: parsed[SD.items],
      current: 1,
    };
  }
  const count = Object.keys(entries).length;
  return { entries, count, skipped: count === 0 && skipped, reason, blockCount: blocks.length };
}

/**
 * 细分时给正文的注入块（**替换** renderMainSection，而不是叠在它后面）：
 * 后面没轮到的步一律不注入 —— 与主线「只给 ▶ 那一拍」同一条纪律（防编排泄漏）。
 *
 * ★ 0.53.0 → 0.54.0（用户反馈「感觉像在节拍下面又加了一个节拍」「强行把一层弄成两三层不对」）：
 *   措辞改成「**段**」，并且说清它是**同一拍的展开**（可以补新细节，但结局不变）—— 走完最后一段这一拍就落地。
 */
export function renderSubdivSection(main, rawSd, { banUserAction = true, maxItems = 8, landedHold = '', focusStale = '' } = {}) {
  // 两种形状都接：`subdivOf` / `subdivActive` 给的是归一化对象（beat/title/items/current），
  // 存档里那份用的是中文字段名（见 SD）。这里统一成前者，调用方不用记两套键。
  const sd = rawSd && Array.isArray(rawSd.items) ? rawSd : subdivOf({ [SUBDIV]: rawSd });
  if (!sd) return { lines: [], beat: 0, total: 0, count: 0, current: 0 };
  const lines = [];
  const title = String(unwrap(main?.[MAIN_TITLE]) ?? '').trim();
  const arc = String(unwrap(main?.[MAIN_ARC]) ?? '').trim();
  const goal = String(unwrap(main?.[MAIN_GOAL]) ?? '').trim();
  const beats = beatsOf(main);
  const total = beats.length;
  const beatNo = Math.max(1, Math.round(toNumber(sd.beat, 1)));
  const parent = String(beats[beatNo - 1] ?? '').trim();
  const items = (Array.isArray(sd.items) ? sd.items : []).slice(0, Math.max(1, maxItems));
  const count = items.length;
  const current = Math.min(count, Math.max(1, Math.round(toNumber(sd.current, 1))));
  const seg = parseSubdivSegment(items[current - 1]);

  lines.push(`【主线 · 第 ${beatNo} 拍（展开成 ${count} 段）】`);
  if (title || arc) lines.push(`本章：${[arc, title].filter(Boolean).join(' · ')}　（第 ${beatNo} 拍 / 共 ${total} 拍）`);
  if (goal) lines.push(`章目标（整章走完才算，本段不等于章目标）：${goal}`);
  if (parent) lines.push(`这一拍要达成的事（本段仍朝它走，最后一段收口）：${parent}`);
  lines.push('这几段是**同一拍的展开**：把这一拍写细、写够 —— 不是新增的拍，也不是另一条线。为此**可以补进新的细节、日常互动、别人的反应与小波折**，但结局不能变、也不许越过这一拍。走完最后一段，这一拍照常算落地，接着才是本章的下一拍。');
  lines.push(`<${CURRENT_BEAT_TAG}>本轮是第 ${beatNo} 拍的第 ${current}/${count} 段：`);
  lines.push(`　▶ ${beatNo}.${current} ${seg.plot}</${CURRENT_BEAT_TAG}>`);
  if (seg.direction) {
    lines.push(
      '【本段导演着墨与篇幅分配（给写正文模型 —— 务必照此放慢写细，不可一笔带过）】',
      `　${seg.direction}`,
      '　⚠ 请把上面点出的前因缘由、具体过程、人物对话与情绪/感情拉扯一笔一笔写透，同时**尾巴留活口、不要把场子收死**：写到气氛正温、适合 {{user}} 接话或顺势继续互动的位置即可收笔（除非 {{user}} 本轮明确主动要求歇下/入睡/跳时间，不要擅自写到「两人睡去 / 彻底沉睡 / 各自安歇 / 事毕散场」），也不越过本段去抢演后面的段或下一拍。',
    );
  }
  if (current > 1) {
    lines.push(
      `前面 ${current - 1} 段已经演过了（**不要重演**；它们造成的局面是既成事实）。`,
      '【衔接上一段尾巴（按前文实际状态处理）】：① 若 {{user}} 已在前文自行替上一段收尾（如已入睡、结束互动或转场），无需重复，直接自然切入本段；② 若 {{user}} 最新发言仍在顺着上一段继续刚才的暧昧、对话或动作，**先陪他把眼前这一幕演透、演尽兴**，暂不急着跳转本段（本轮先不报 `本拍已落 = true`）；③ 若上一段停在开放尾巴且本轮已适合推进到新场景，先用几笔自然补完上一段的余波收尾（如温存渐歇、相拥安眠或时辰过渡），再顺畅展开本段。',
    );
  }
  if (count > current) lines.push(`⚠ **后面那 ${count - current} 段还没到，不要抢演** —— 一段演完就照下面写回报。`);
  else lines.push('⚠ 这是这一拍的最后一段：**把这一拍收在它要达成的结果上**（不是只写个开头），写进正文之后再回报。');
  lines.push(
    '　**一段不是一条回复的任务清单，可以跨多轮展开。** 本轮先承接 {{user}} 最新的言行，只推进这一段里的一小步；不要把交锋与结果一次包办。',
    '　**段尾留活口（给玩家留体验感）**：开头与中段过程放开写细，但段尾不强行写到闭眼入眠/散场收死；NPC 提问、试探、靠近或情绪刚好升温时，停在方便 {{user}} 接手继续的开放画面，把「继续互动还是就此歇下」的主动权留给 {{user}}（若用户不继续，下一段开头会自然接过尾巴收口）。',
    '　落地方式：把这一段写成**场里真的发生了什么** —— 谁做了什么、谁说了什么、局面变成了什么样。',
    '　**不要复读**：上一段用过的对话、比喻、动作不要换个词再写一遍；这一段要有新的局面变化。',
  );
  if (banUserAction) {
    lines.push('　**不要替 {{user}} 说话、做事、下决定**，也不要写「等他…之后再…」把剧情挂在他的反应上；把局面摆到他面前。');
  }
  // ★ 与主线同款的两条兜底：这一段落了但按刹车在等 / 这段连着演了好几轮还没落。
  if (landedHold) {
    lines.push(
      `✅ **这一段已经落了**（插件按节奏再进下一段）—— 本轮**不要重演它**：`,
      '　　写它留下的**余波**：别人的反应、被谁看见了、关系挪了一格；或者为下一段铺一步。',
    );
  }
  if (focusStale) {
    lines.push(
      `　⚠ **${focusStale}** —— 说明你还没回报「这一段已经落地」，或者它确实还没发生。`,
      '　　这一轮**必须换个写法**：不要重复上一轮用过的同一句话、同一个动作、同一个场景开头。',
      '　　**绝对不要**把上一轮那段对话换个词再说一遍 —— 那是复读，读者一眼就看得出来。',
    );
  }
  lines.push('落拍回报（写进变量；**只在这一次真的写进正文之后写**）：');
  lines.push(`　· 这一段真的发生了 → \`_.set('${PATH.main}.${KEY_BEAT_DONE}', true)\``);
  lines.push(`　　（**不要**自己去改 \`${KEY_BEAT}\`，也**不要**写「${SUBDIV}」里的任何字段：段号由插件推进）`);
  if (count > 1) lines.push(`　· 这是第 ${current}/${count} 段：**最后一段**落了之后，这一拍照常算落地，插件会接着推进本章的下一拍。`);
  else lines.push('　· 这一拍只展开成这一段：它落了，这一拍就算落地，插件会接着推进本章的下一拍。');
  return { lines, beat: beatNo, total, count, current };
}
