// 机器人 = 服务器上存的一批固定「玩家」（docs\多人与排行.md【定】用户 2026-12-01 21:47–21:50）。
// 纯逻辑（不碰数据库）：生成脚本 tools/gen_bots.mjs、Worker 每天的定时任务（BotsDb.ts）、Node 测试 server/test_bots.mjs 共用。
// 规则：
//  - 一批机器人生成一次写进联赛 DO 的 SQLite（hj_bot = 不变的档案 / hj_bot_st = 每天的状态；2026-12-02 从 D1 改过来，见 BotsDb.ts），之后改这里的代码不会让已有的人「变样」：
//    档案（名字 / 头像 / 习惯 / 实力 / 何时开始玩 / 何时流失）只在库里；状态每天在昨天的基础上往前走一天（simDay），不从种子重算。
//  - 每人每天最多一个「上线时段」t1（UTC 毫秒）：这一刻起，他今天的推关、对战、每日挑战成绩一起出现在榜上（看着像有人陆续在玩）。
//  - 三个榜（关卡进度 / 本周战力 / 今日每日挑战）都在服务器合并（merge*Srv），客户端只显示。
import { prng, hash2, eloDelta, expectOf, pullBack, powerOf, liveStreak, nextStreak, weekOf, ELO0, PVP_UNLOCK } from './Pvp.ts';

export type Habit = 'daily' | 'allround' | 'pusher' | 'weekend' | 'casual';
/** 档案（hj_bot 表一行）：生成后不随代码变；av / fr 隔几周会被定时任务换（relook），quit 会被「真人多了退场」改 */
export interface BotProf { id: number; batch: number; name: string; face: number; av: string; fr: string; habit: Habit; spt: number; rate: number; born: number; quit: number; rk: number; lookDay: number }
/** 每天的状态（hj_bot_st 表一行）。*0 = 当天 0 点、*1 = 当天上线（t1）之后；t1 = 0 表示今天不上线 */
export interface BotSt { id: number; day: number; best0: number; at0: number; best1: number; t1: number; r0: number; r1: number; wk0: number; wk1: number; pw0: number; pw1: number; streak: number; lastPvp: number; dsum: number; tier: number }
/** 框的获得方式（tools/gen_bots.mjs --pools 从客户端 Meta 算）：start 开局送 / ck 签到第 n 天 / shop 星星 n / lv 打过第 n 个整理关（小店等级、大宝箱）；live = 动态 */
export interface FrameSrc { id: string; src: 'start' | 'ck' | 'shop' | 'lv'; n: number; live: boolean }
export interface Pools { photo: string[]; cartoon: [string[], number][]; def: [string, number][]; kindW: [string, number][]; frames: FrameSrc[] }

export const LV_CAP = 390;           // 关卡表到第 400 关（同 Pvp.LV_CAP）
export const DAY_MS = 864e5;
/** 活跃习惯（【定】里举的：天天打每日 / 只推关 / 周末打对战 / 玩一阵流失（= quit，任何习惯都可能）…）。p* = 某天做这件事的概率；rate = 刚开始每个推关日涨几关 */
export const HABITS: Record<Habit, { w: number; pDaily: number; pLv: number; pPvp: number; pPvpWkd: number; rate: [number, number] }> = {
  daily: { w: 25, pDaily: 0.97, pLv: 0.45, pPvp: 0.3, pPvpWkd: 0.35, rate: [1.5, 5] },      // 天天打每日挑战
  allround: { w: 20, pDaily: 0.9, pLv: 0.7, pPvp: 0.55, pPvpWkd: 0.6, rate: [3, 9] },      // 什么都玩
  pusher: { w: 20, pDaily: 0.65, pLv: 0.85, pPvp: 0.05, pPvpWkd: 0.08, rate: [5, 13] },     // 主要推关
  weekend: { w: 15, pDaily: 0.75, pLv: 0.35, pPvp: 0.12, pPvpWkd: 0.9, rate: [2, 6] },     // 周末打对战
  casual: { w: 20, pDaily: 0.75, pLv: 0.35, pPvp: 0.15, pPvpWkd: 0.2, rate: [1, 4] },       // 偶尔玩（12-18：50 人固定圈子，每日榜每天约 40 人 → 打每日的概率整体调高）
};
export const BOT_N = 50;               // 12-18 用户：榜上只放 50 人 → 机器人就是固定 50 个「老玩家圈子」，全部在玩、不流失（新人 / 中段 / 老玩家分层，genBatch）
/** 每日挑战解锁：打过第 6 个整理关（= 客户端 SortSim.DAILY_MAX_INTRO，主页第 10 关开） */
export const DAILY_UNLOCK = 6;
/** 每天打每日的人里有这么多在 UTC 0 点刚换天就打了（0 点打开榜就有十几个人，其余一天里陆续出现） */
export const EARLY_P = 0.45;
/** 换批：改了这批人的生成规则（人数 / 分层 / 外观算法）要整批重来时加一（上线前可以：用户 12-08「上线前不考虑老存档」） */
export const BOTS_V = '50b';   // 12-18 名字去掉长串 → 换批
/** 三个榜上最多列几人 = 机器人只补到几人（12-14 用户：前 100 → 前 50，真人不够 50 时机器人只补到 50）；客户端 Daily.BOARD_N / Pvp.POWER_N / LV_N 同值 */
export const BOARD_CAP = 50;
export const BOT_POP = 50;             // 同时在玩的总人数目标：在玩的机器人 > BOT_POP − 活跃真人数 时，多出来的退场（真人多了机器人逐步减少）

const gauss = (r: () => number) => { let u = 0, v = 0; while (u === 0) u = r(); while (v === 0) v = r(); return Math.sqrt(-2 * Math.log(u)) * Math.cos(2 * Math.PI * v); };
export function pickW<T>(r: () => number, list: [T, number][]): T { const tot = list.reduce((s, x) => s + x[1], 0); let v = r() * tot; for (const [x, w] of list) { if ((v -= w) < 0) return x; } return list[list.length - 1][0]; }
const pick = <T>(r: () => number, a: T[]) => a[Math.floor(r() * a.length)];
export const dow = (day: number) => (day + 4) % 7;                 // 0 = 周日（1970-01-01 是周四）
/** 对战真实实力（Elo 期望值用）：每参考步秒数 1.75 ≈ 1000 分，快一倍 +600（和 Pvp.botSpt 同一条换算） */
export const muOf = (spt: number) => Math.round(ELO0 + 600 * Math.log2(1.75 / spt));
/** 上线时刻：全球玩家，UTC 几个高峰（亚洲晚上 / 欧洲午后 / 美洲晚上）+ 平时零散 */
function sessionMs(r: () => number, day: number) {
  const h = r() < 0.2 ? r() * 24 : pickW(r, [[12, 25], [19, 30], [1.5, 30], [8, 15]] as [number, number][]) + gauss(r) * 2.2;
  const hh = ((h % 24) + 24) % 24;
  return Math.floor(day * DAY_MS + hh * 3600e3);
}
export const powerAt = (best: number, dsum: number, rating: number, streak: number, lastPvp: number, day: number) => powerOf(best, dsum, rating, liveStreak(streak, lastPvp, day));

/** 往前走一天：s = 昨天的状态（day = 昨天），返回今天的状态 + 今天的每日挑战成绩（打了的话）+ 要不要换外观。
 *  steps = 今天每日一图的参考步数（null = 不算每日，例如生成时回放历史）；dsum = 截至今天的近 7 天每日名次分（定时任务从 hj_bot_dp 算好传进来）。
 *  同一个 (id, day, 昨天状态) 结果永远一样：定时任务重复跑、两个实例同时跑都安全。 */
export function simDay(p: BotProf, s: BotSt, day: number, steps: number | null, dsum: number): { st: BotSt; daily: { secs: number; at: number } | null; relook: boolean } {
  const r = prng(hash2(p.id * 7919 + 13, day));
  const reached = s.t1 > 0 && s.best1 > s.best0;
  const n: BotSt = { ...s, day, best0: s.best1, at0: reached ? s.t1 : s.at0, r0: s.r1, wk0: s.wk1, t1: 0, dsum };
  if (weekOf(day) !== weekOf(day - 1)) n.r0 = pullBack(n.r0);          // 换周：对战分往 1000 拉回一半（和真人 settleWeek 一样）
  n.best1 = n.best0; n.r1 = n.r0; n.wk1 = n.wk0;
  n.pw0 = powerAt(n.best0, dsum, n.r0, s.streak, s.lastPvp, day);
  let daily: { secs: number; at: number } | null = null, relook = false;
  const live = day >= p.born && !(p.quit && day >= p.quit);
  if (live) {
    const H = HABITS[p.habit], wkd = dow(day) === 0 || dow(day) === 6, first = n.best0 === 0;
    const doLv = first || r() < H.pLv, doPvp = n.best0 >= PVP_UNLOCK && r() < (wkd ? H.pPvpWkd : H.pPvp), doDaily = !!steps && n.best0 >= DAILY_UNLOCK && r() < H.pDaily;
    if (doLv || doPvp || doDaily) {
      n.t1 = doDaily && r() < EARLY_P ? day * DAY_MS + Math.floor(r() * 600e3) : sessionMs(r, day);   // 12-18：每日榜换天后不能空着 → 一部分人一换天就打
      if (doLv && n.best0 < LV_CAP) {
        const g = first ? 3 + r() * 6 : p.rate * Math.exp(-n.best0 / 160) * (0.4 + 1.2 * r());   // 越往后越难、推得越慢；第一天新手关一口气打几关
        n.best1 = Math.min(LV_CAP, n.best0 + Math.floor(g + r()));
      }
      if (doPvp) {
        const mu = muOf(p.spt), k = 1 + Math.floor(r() * r() * 5);
        for (let i = 0; i < k; i++) { const opp = n.r1 + gauss(r) * 100, sc = r() < expectOf(mu, opp) ? 1 : 0; n.r1 = Math.max(100, n.r1 + eloDelta(n.r1, opp, sc)); }
        n.wk1 = weekOf(day); const ns = nextStreak(s.streak, s.lastPvp, day, true); n.streak = ns.streak; n.lastPvp = ns.lastDay;
      }
      if (doDaily) {
        const tries = 1 + Math.floor(r() * 3); let best = 1e9;
        for (let i = 0; i < tries; i++) best = Math.min(best, steps! * p.spt * Math.exp(gauss(r) * 0.15));
        daily = { secs: Math.max(8, Math.round(best * 10) / 10), at: n.t1 };
      }
      relook = r() < 1 / 5 && day - p.lookDay >= 3;                    // 隔几天看一次：新拿到 / 新买的框换上，偶尔换头像（relook 算出来没变 = 不换）
    }
  }
  n.pw1 = powerAt(n.best1, dsum, n.r1, n.streak, n.lastPvp, day);
  return { st: n, daily, relook };
}

// ---------------- 外观（12-18 用户：按进度推算「他拿得到什么」再挑一个戴；开局就送灰猫 → 没有不戴框的人） ----------------
const kindsOf = (P: Pools): [string, number][] => P.photo.length ? P.kindW : P.kindW.filter(([k]) => k !== 'photo').map(([k, w]) => [k, k === 'cartoon' ? w + (P.kindW.find(x => x[0] === 'photo')?.[1] || 0) : w]);   // 照片没补齐：份额给卡通（同 BotLook）
function avOf(r: () => number, P: Pools, kind: string) { return kind === 'photo' ? pick(r, P.photo) : pick(r, pickW(r, P.cartoon.filter(c => c[0].length > 0))); }
/** 星星收入模型（经营循环设计稿-外观定价.md「每关 25」+ 星星盆 + 每日看广告领星星）：粗估，只用来决定谁买得起什么 */
export const STAR_PER_LV = 25, STAR_POT_DAY = 90, STAR_AD_DAY = 320;
/** 整理关号 → 主页关号（同客户端 Shop.showSort：整理第 2、3、5、7、9… 关后各插一个营业关） */
export const showOf = (n: number) => n <= 2 ? n : n + 1 + Math.floor((n - 2) / 2);
/** 每人固定的性格（从档案 rk 取，不加表字段）：花钱 show 炫耀（攒钱直奔最贵的动态框）/ collect 收集（静态框挑几个买）/ save 省钱（几乎不买）；ads 看广告领星星；fav 少数人戴自己喜欢的旧款 */
export function traitsOf(p: { rk: number }) {
  const a = p.rk % 100, b = Math.floor(p.rk / 100) % 100, c = Math.floor(p.rk / 10000) % 100;
  return { spend: a < 25 ? 'show' : a < 60 ? 'collect' : 'save', ads: b < 30, fav: c < 20, k: c };
}
const SPEND_SHARE: Record<string, number> = { show: 0.8, collect: 0.4, save: 0.1 };   // 星星里花在头像框上的份额（其余买装饰 / 头像）
/** 这个人此刻拥有的框（id 列表）。best = 已过整理关，day = 今天，签到天数按「玩了几天 × 活跃度」估 */
export function ownedFrames(p: BotProf, best: number, day: number, P: Pools): string[] {
  const H = HABITS[p.habit], played = Math.max(0, day - p.born + 1) * Math.max(H.pLv, H.pDaily), T = traitsOf(p);
  const own = P.frames.filter(f => f.src === 'start' || (f.src === 'ck' && played >= f.n) || (f.src === 'lv' && best >= f.n)).map(f => f.id);
  let money = (STAR_PER_LV * showOf(best) + played * (STAR_POT_DAY + (T.ads ? STAR_AD_DAY : 0))) * SPEND_SHARE[T.spend];
  const shop = P.frames.filter(f => f.src === 'shop').sort((a, b) => a.n - b.n);
  const taste = (l: FrameSrc[]) => l.map((f, i) => ({ f, o: (i * 37 + T.k * 11) % 97 })).sort((a, b) => a.o - b.o).map(x => x.f);   // 每人自己的喜好顺序（不是人人都冲最贵那款）
  const live = taste(shop.filter(f => f.live)), stat = taste(shop.filter(f => !f.live)).filter((_, i) => i % 5 !== T.k % 5);   // 静态款约 8 成合口味
  const buy = (l: FrameSrc[]) => { for (const f of l) if (f.n <= money) { own.push(f.id); money -= f.n; } };
  if (T.spend === 'show') { buy(live.slice(0, 1)); buy(live.slice(1, 2)); buy(stat.slice(0, 2)); }   // 炫耀：先攒最喜欢的那款动态，钱够再买第二款，零钱买两款静态
  else buy(stat);   // 收集 / 省钱：只买静态，按口味买得起就买
  return own;
}
/** 拥有的里面戴哪个：花星星买的最想戴（买就是为了给人看；买了动态的一定戴动态，静态的几款按口味）；白送的（签到 / 等级 / 宝箱）按各人口味挑，动态的稍占便宜；fav 的人戴固定一款自己喜欢的 */
export function wearOf(p: BotProf, own: string[], P: Pools): string {
  const T = traitsOf(p), like = (id: string) => { let h = p.rk >>> 0; for (let i = 0; i < id.length; i++) h = Math.imul(h ^ id.charCodeAt(i), 0x01000193) >>> 0; return h % 900; };
  const val = (id: string) => { const f = P.frames.find(x => x.id === id)!; return f.src === 'shop' ? (f.live ? 4000 : 2000) + like(id) : f.src === 'start' ? 0 : (f.live ? 300 : 0) + like(id); };
  const s = own.slice().sort((a, b) => val(b) - val(a));
  const boughtLive = s.some(id => { const f = P.frames.find(x => x.id === id)!; return f.src === 'shop' && f.live; });   // 花大价钱买了动态框的人一定戴它
  return T.fav && !boughtLive && s.length > 1 ? s[T.k % s.length] : s[0];
}
/** 生成时的外观：头像按种类比例抽；默认头像的人（没改过外观）戴开局送的灰猫，其余戴自己拥有里挑的那个 */
export function lookNew(r: () => number, P: Pools, p: BotProf, best: number, day: number): { av: string; fr: string } {
  const kind = r() < (best < 10 ? 0.6 : best < 60 ? 0.05 : 0) ? 'default' : pickW(r, kindsOf(P).filter(([k]) => k !== 'default'));   // 新人多半还没改头像；中段少数懒得改；打到 60 个整理关以上的都换过
  if (kind === 'default') return { av: pickW(r, P.def), fr: 'plain' };
  return { av: avOf(r, P, kind), fr: wearOf(p, ownedFrames(p, best, day, P), P) };
}
/** 换外观（每隔几天看一次）：默认头像的人过了第 10 关一半会第一次换头像；其余偶尔换头像；框 = 现在拥有里该戴的那个（新买 / 新拿到就换上） */
export function relook(p: BotProf, best: number, P: Pools, day: number): { av: string; fr: string } {
  const r = prng(hash2(p.id * 31 + 5, day));
  const isDef = P.def.some(([a]) => a === p.av);
  if (isDef && (best < 10 || r() < 0.5)) return { av: p.av, fr: p.fr };
  const av = isDef || r() < 0.15 ? avOf(r, P, pickW(r, kindsOf(P).filter(([k]) => k !== 'default'))) : p.av;
  return { av, fr: wearOf(p, ownedFrames(p, best, day, P), P) };
}

// ---------------- 生成一批 ----------------
/** 生成一批：n 个人，genDay = 生成那天（状态回放到 genDay − 1，定时任务从 genDay 接着走）。nameFor = Daily.nameFor（和真人默认名同一套）。 */
export function genBatch(o: { n: number; batch: number; startId: number; genDay: number; pools: Pools; nameFor: (seed: number) => { name: string; face: number }; taken?: Set<string> }): { profs: BotProf[]; sts: BotSt[] } {
  const r = prng(hash2(o.batch * 1000003 + 17, o.genDay)); const used = o.taken || new Set<string>(); const profs: BotProf[] = [], sts: BotSt[] = [];
  const habits = Object.keys(HABITS).map(h => [h, HABITS[h as Habit].w] as [Habit, number]);
  for (let i = 0; i < o.n; i++) {
    const id = o.startId + i; let nf = o.nameFor(Math.floor(r() * 2 ** 31));
    for (let g = 0; g < 50 && used.has(nf.name.toLowerCase()); g++) nf = o.nameFor(Math.floor(r() * 2 ** 31));
    used.add(nf.name.toLowerCase());
    const habit = pickW(r, habits), H = HABITS[habit];
    const t = i / o.n;                                                       // 12-18：50 人分层（全部在玩、不流失）：约 1/4 新人（刚玩 1–6 天）/ 4 成中段（10–35 天）/ 其余老玩家（40–100 天）
    const born = o.genDay - 1 - (t < 0.24 ? Math.floor(r() * 6) : t < 0.64 ? 10 + Math.floor(r() * 26) : 40 + Math.floor(r() * 61));
    const quit = 0;
    const spt = Math.min(3.6, Math.max(0.95, 1.75 * Math.exp(gauss(r) * 0.28)));   // 实力：每参考步秒数，中位 1.75（同旧每日机器人）
    const rate = H.rate[0] + (H.rate[1] - H.rate[0]) * r();
    const p: BotProf = { id, batch: o.batch, name: nf.name, face: nf.face, av: '', fr: '', habit, spt: Math.round(spt * 1000) / 1000, rate: Math.round(rate * 100) / 100, born, quit, rk: Math.floor(r() * 1e6), lookDay: Math.min(born, o.genDay) };
    let s: BotSt = { id, day: born - 1, best0: 0, at0: 0, best1: 0, t1: 0, r0: ELO0, r1: ELO0, wk0: 0, wk1: 0, pw0: 0, pw1: 0, streak: 0, lastPvp: -9, dsum: 0, tier: 0 };
    for (let d = born; d <= o.genDay - 1; d++) s = simDay(p, s, d, null, 0).st;   // 回放历史（只推关 / 对战；每日名次分从上线后开始累计）
    s = { ...s, day: o.genDay - 1 };   // 还没入坑的人也停在生成日前一天（到 born 那天才开始动）
    const lk = lookNew(r, o.pools, p, s.best1, o.genDay - 1); p.av = lk.av; p.fr = lk.fr;
    profs.push(p); sts.push(s);
  }
  return { profs, sts };
}

/** 一批人的指纹（FNV-1a over id / 名字 / 外观 / 习惯 / 实力 / 入坑 / 流失）：服务器生成后存进 meta.genSig，和 tools/gen_bots.mjs 同一天算出的对比 = 核对是不是同一批 */
export function batchSig(profs: BotProf[]): string {
  let h = 0x811c9dc5;
  for (const p of profs) for (const c of [p.id, p.name, p.face, p.av, p.fr, p.habit, p.spt, p.rate, p.born, p.quit, p.rk].join('|') + ';') { h ^= c.charCodeAt(0); h = Math.imul(h, 0x01000193) >>> 0; }
  return h.toString(16).padStart(8, '0');
}

// ---------------- 读：某一刻的有效值（t1 之前看 *0，之后看 *1） ----------------
export const effLv = (s: BotSt, now: number) => s.t1 && now >= s.t1 ? { best: s.best1, at: s.best1 > s.best0 ? s.t1 : s.at0 } : { best: s.best0, at: s.at0 };
export const effPw = (s: BotSt, now: number) => s.t1 && now >= s.t1 ? { wk: s.wk1, power: s.pw1, rating: s.r1 } : { wk: s.wk0, power: s.pw0, rating: s.r0 };

// ---------------- 三个榜在服务器合并 ----------------
// 返回放在原响应的 mg 字段里（原字段保持「只有真人」不变 = 老客户端照旧工作；新客户端只看 mg）。
export interface Look { name: string; face: number; av: string; fr: string }
export interface MgDaily { top: { name: string; face: number; secs: number; av?: string; fr?: string }[]; others: number; q: number; ahead: number; full: { others: number; ahead: number } }
/** 每日挑战：dob = HjDaily.board 的结果（真人前 100 + 总数 + 我的名次 / faster）；bots = 当天打了的机器人（含还没到上线时刻的）。
 *  q = 用哪个用时算名次（客户端传的 secs，没传就用服务器记的我的成绩）。ahead / others = 现在（只算已上线的机器人）；full = 全天（预计奖励 / 次日结算） */
export function mergeDailySrv(dob: { total: number; top: { name: string; face: number; secs: number; you?: boolean }[]; me: { rank: number; secs: number } | null; faster?: { secs: number; n: number } }, bots: (Look & { secs: number; at: number })[], now: number, qIn: number, N = BOARD_CAP): MgDaily {
  const q = qIn > 0 ? qIn : dob.me ? dob.me.secs : 0;
  const realOthers = Math.max(0, dob.total - (dob.me ? 1 : 0));
  const realAhead = !q ? 0 : dob.me && dob.me.secs === q ? dob.me.rank - 1 : dob.faster && dob.faster.secs === q ? dob.faster.n : dob.top.filter(r => !r.you && r.secs < q).length;
  const vis = bots.filter(b => b.at <= now);
  type R = MgDaily['top'][number] & { k: number };
  const rows: R[] = dob.top.filter(r => !r.you).map(r => ({ name: r.name, face: r.face, secs: r.secs, k: 0 }));
  for (const b of vis) rows.push({ name: b.name, face: b.face, secs: b.secs, av: b.av, fr: b.fr, k: b.at });
  rows.sort((a, b) => a.secs - b.secs || a.k - b.k);
  return { top: rows.slice(0, N).map(({ k, ...x }) => x), others: realOthers + vis.length, q, ahead: q ? realAhead + vis.filter(b => b.secs < q).length : 0,
    full: { others: realOthers + bots.length, ahead: q ? realAhead + bots.filter(b => b.secs < q).length : 0 } };
}
export interface MgLevel { top: { name: string; face: number; best: number; av?: string; fr?: string }[]; others: number; ahead: number }
/** 关卡进度：lv = HjLeague.lvboard（真人前 100 带到达时刻 at、others、ahead、myB / myAt）；bots = 已经开始玩（best > 0）的机器人的有效值。同关先到在前 */
export function mergeLevelSrv(lv: { top: { name: string; face: number; best: number; at?: number; you?: boolean }[]; others: number; ahead: number; myB: number; myAt: number }, bots: (Look & { best: number; at: number })[], N = BOARD_CAP): MgLevel {
  const bs = bots.filter(b => b.best > 0);
  type R = MgLevel['top'][number] & { at: number };
  const rows: R[] = lv.top.filter(r => !r.you).map(r => ({ name: r.name, face: r.face, best: r.best, at: r.at ?? 0 }));
  for (const b of bs) rows.push({ name: b.name, face: b.face, best: b.best, av: b.av, fr: b.fr, at: b.at });
  rows.sort((a, b) => b.best - a.best || a.at - b.at);
  const ahead = lv.myB > 0 ? lv.ahead + bs.filter(b => b.best > lv.myB || (b.best === lv.myB && b.at < lv.myAt)).length : lv.others + bs.length;
  return { top: rows.slice(0, N).map(({ at, ...x }) => x), others: lv.others + bs.length, ahead };
}
export interface MgPower { top: { name: string; face: number; power: number; tier?: number; av?: string; fr?: string }[]; others: number; ahead: number }
/** 本周战力：board = HjLeague.boardOf（真人前 100、本周真人总数 total、比我高的真人数 ahead、我的战力 me、我在不在本周 youIn）；bots = 本周打过对战的机器人 */
export function mergePowerSrv(board: { top: { name: string; face: number; power: number; tier?: number; you?: boolean }[]; total: number; ahead: number; me: number; youIn?: boolean }, bots: (Look & { power: number; tier: number })[], N = BOARD_CAP): MgPower {
  const rows: MgPower['top'] = board.top.filter(r => !r.you).map(r => ({ name: r.name, face: r.face, power: r.power, tier: r.tier }));
  for (const b of bots) rows.push({ name: b.name, face: b.face, power: b.power, tier: b.tier, av: b.av, fr: b.fr });
  rows.sort((a, b) => b.power - a.power);
  return { top: rows.slice(0, N), others: Math.max(0, board.total - (board.youIn ? 1 : 0)) + bots.length, ahead: board.ahead + bots.filter(b => b.power > board.me).length };
}

// ---------------- 定时任务用的小算法 ----------------
/** 退场：在玩的（含还没入坑的）机器人比 BOT_POP − 活跃真人数 多 → 先让还没入坑的永远不来（rk 大的先），再让在玩的流失。返回要退场的 id */
export function retireIds(profs: BotProf[], day: number, realActive: number): number[] {
  const cap = Math.max(0, BOT_POP - realActive);
  const alive = profs.filter(p => !(p.quit && p.quit <= day));
  const extra = alive.length - cap; if (extra <= 0) return [];
  const unborn = alive.filter(p => p.born > day).sort((a, b) => b.rk - a.rk), playing = alive.filter(p => p.born <= day).sort((a, b) => b.rk - a.rk);
  return [...unborn, ...playing].slice(0, extra).map(p => p.id);
}
/** 昨天每日挑战的名次分：真人 + 机器人一起排（和 HjLeague.finalizeDaily 同一套 dailyPts） */
export function rankAll(real: { secs: number; at: number }[], bots: { id: number; secs: number; at: number }[]) {
  const all = [...real.map(x => ({ id: -1, secs: x.secs, at: x.at })), ...bots].sort((a, b) => a.secs - b.secs || a.at - b.at);
  const rankOf = new Map<number, number>(); all.forEach((x, i) => { if (x.id >= 0) rankOf.set(x.id, i + 1); });
  return { total: all.length, rankOf };
}
