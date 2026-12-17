// v9（2026-11-27）异步对战 + 战力：客户端、服务器（_api/Pvp.ts 副本）、Node 测试共用的纯逻辑。数值见 huojia\docs\多人与排行.md「对战 / 战力具体数值」。
// 不 import 别的文件（Node strip-types 解析不了不带扩展名的 import）；名字 / 头像由调用方用 Daily.nameFor(seed) 算。
export const ELO0 = 1000, ELO_K = 32, PASSIVE_CAP = 50;      // 开局 1000；K = 32；每人每天被动掉分上限 50
export const PVP_FREE = 5, PVP_AD = 3, PVP_REFRESH = 3;      // 每天免费 5 场 + 看广告最多 3 场；「换一批」每天 3 次
export const COOP_UNLOCK = 9;                                // 好友合作：打过第 9 关（内部关号）才开（用户 12-13 21:30 定第 9 关：对战第 12 关要先学会的机制多，合作放它前面；21:13「第 2 关就进一个不知道怎么玩的复杂关，太早」；原来打过第 2 关）
export const PVP_UNLOCK = 12;                                // 打过第 12 关才开（和每日挑战一样）
export const PVP_AHEAD = 5;                                  // 比的关最多比我的进度高 5 关（且用到的机制我都学过）
export const POWER_BOTS = 49;   /* 离线降级的战力榜机器人：49 − 真人数，加我 = 50（12-14 机器人只补到 50） */
export const DAILY_PTS_MAX = 350;

export function prng(seed: number) {   // mulberry32（和 SortSim / Daily 的 rng 同一种）
  let a = seed >>> 0;
  return () => { a = (a + 0x6d2b79f5) >>> 0; let t = a; t = Math.imul(t ^ (t >>> 15), t | 1); t ^= t + Math.imul(t ^ (t >>> 7), t | 61); return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
}
const gauss = (r: () => number) => { let u = 0, v = 0; while (u === 0) u = r(); while (v === 0) v = r(); return Math.sqrt(-2 * Math.log(u)) * Math.cos(2 * Math.PI * v); };
export const hash2 = (a: number, b: number) => (Math.imul(a ^ 0x9e3779b9, 2654435761) ^ Math.imul(b + 0x7f4a7c15, 40503)) >>> 0;

// ---- Elo ----
export const expectOf = (me: number, opp: number) => 1 / (1 + Math.pow(10, (opp - me) / 400));
/** score：1 赢 / 0 输 / 0.5 平；返回我这边加减（对手同步反向） */
export const eloDelta = (me: number, opp: number, score: number) => Math.round(ELO_K * (score - expectOf(me, opp)));
export const winLose = (me: number, opp: number) => ({ win: eloDelta(me, opp, 1), lose: eloDelta(me, opp, 0) });

// ---- 时间 ----
export const dayOfMs = (ms: number) => Math.floor(ms / 864e5);
export const weekOf = (day: number) => Math.floor((day + 3) / 7);       // UTC 周一 0 点换周（1970-01-01 是周四）
export const weekStart = (week: number) => week * 7 - 3;                 // 这周第一天（UTC 天数）
export const weekFrac = (ms: number) => Math.min(1, Math.max(0, (ms / 864e5 - weekStart(weekOf(dayOfMs(ms)))) / 7));

// ---- 战力 ----
/** 每日一图名次分：第 1 名 50 / 前 3 名 40 / 前 10 名 30 / 前 30% 20 / 参加 10 */
export const dailyPts = (rank: number, total: number) => rank === 1 ? 50 : rank <= 3 ? 40 : rank <= 10 ? 30 : rank <= Math.ceil(total * 0.3) ? 20 : 10;
/** 连续挑战加成（%）：连续每天至少打 1 场 → 每天 +2%，最多 +10%；streak = 截至今天连续的天数（昨天打了今天还没打也算，断一天清零） */
export const streakBonus = (streak: number) => Math.min(10, 2 * Math.max(0, streak));
export const liveStreak = (streak: number, lastDay: number, today: number) => lastDay >= today - 1 ? streak : 0;
/** 打完一场后的连续天数（多人与排行.md【定】用户 21:02）：只有打完的一场（清空 / 时间到）才算这天打过；中途退出 / 超时没交 / 校验没过 = counted false → 不变 */
export function nextStreak(streak: number, lastDay: number, today: number, counted: boolean): { streak: number; lastDay: number } {
  if (!counted) return { streak, lastDay };
  return { streak: lastDay === today ? streak : lastDay === today - 1 ? streak + 1 : 1, lastDay: today };
}
export function powerOf(best: number, dsum: number, rating: number, streak: number) {
  return Math.round((Math.max(0, best) * 10 + Math.min(DAILY_PTS_MAX, dsum) + rating) * (1 + streakBonus(streak) / 100));
}
export interface PowerParts { lv: number; daily: number; rating: number; bonus: number; power: number }
export const powerParts = (best: number, dsum: number, rating: number, streak: number): PowerParts =>
  ({ lv: Math.max(0, best) * 10, daily: Math.min(DAILY_PTS_MAX, dsum), rating, bonus: streakBonus(streak), power: powerOf(best, dsum, rating, streak) });

// ---- 周结算：金币 + 段位（我定，2026-11-27） ----
export type Tier = 0 | 1 | 2 | 3;   // 0 铜牌 / 1 银牌 / 2 金牌 / 3 王冠
export const tierOf = (rank: number, total: number): Tier => rank <= 3 ? 3 : rank <= Math.ceil(total * 0.1) ? 2 : rank <= Math.ceil(total * 0.4) ? 1 : 0;
export const weekCoins = (rank: number, total: number) => rank === 1 ? 500 : rank <= 3 ? 300 : rank <= Math.ceil(total * 0.1) ? 200 : rank <= Math.ceil(total * 0.4) ? 100 : 50;
export const TIER_ICON = ['ic_medal_b', 'ic_medal_s', 'ic_medal_g', 'ic_crown'];
export const TIER_NAME: [string, string][] = [['铜牌', 'Bronze'], ['银牌', 'Silver'], ['金牌', 'Gold'], ['王冠', 'Crown']];
/** 结算后对战分往 1000 拉回一半 */
export const pullBack = (r: number) => Math.round(ELO0 + (r - ELO0) / 2);

// ---- 战力榜机器人（冷启动；每周一套，周内慢慢涨到底） ----
export interface PBot { seed: number; power: number }
export function powerBots(week: number, realOthers: number, ms: number | null): PBot[] {
  const r = prng(hash2(week, 77001)); const out: PBot[] = [];
  const frac = ms === null ? 1 : weekFrac(ms);
  for (let i = 0; i < POWER_BOTS; i++) {
    const best = Math.round(14 + 150 * Math.pow(r(), 1.7)), rating = Math.round(ELO0 + gauss(r) * 110), dsum = Math.round(r() * r() * 300), st = Math.floor(r() * 6);
    const full = powerOf(best, dsum, rating, st);
    out.push({ seed: hash2(week, 91000 + i), power: Math.round(full * (0.86 + 0.14 * frac)) });
  }
  out.sort((a, b) => b.power - a.power);
  return out.slice(0, Math.max(0, POWER_BOTS - realOthers));
}

// ---- 对手 ----
/** 关卡表里每关：初始盘面 + 参考步数 + intro（用到的机制里最晚教的那关；普通关 = 0） */
export interface LvData { cells: unknown[]; pos: number[][]; steps: number; intro: number }
export const eligible = (n: number, d: { intro: number } | undefined, myBest: number) => !!d && n >= 3 && n <= myBest + PVP_AHEAD && d.intro <= myBest;
/** 机器人每参考步秒数：对战分越高越快（1000 分约 1.5 秒；+300 约 1.06 秒；−300 约 2.1 秒） */
export const botSpt = (rating: number) => 1.5 * Math.pow(2, (ELO0 - rating) / 600);
export function botSecs(seed: number, steps: number, rating: number) {
  const r = prng(hash2(seed, 31337)); const f = Math.exp(gauss(r) * 0.15);
  return Math.max(steps * 0.55, Math.round(steps * botSpt(rating) * f * 10) / 10);
}
/** 3 个对手的目标分：略低 / 持平 / 略高 */
export function targets(me: number, r: () => number) {
  return [me - 90 - Math.round(r() * 120), me - 40 + Math.round(r() * 80), me + 90 + Math.round(r() * 120)];
}
export const RANGES: [number, number][] = [[-260, -60], [-60, 60], [60, 260]];

export interface Offer { key: string; id: string; name: string; face: number; av?: string; fr?: string; rating: number; power: number; n: number; secs: number; win: number; lose: number; bot: boolean; state: '' | 'go' | 'win' | 'lose'; at: number; delta?: number }
export interface League { rating: number; best: number; power: number; parts: PowerParts; streak: number; today: number; refreshLeft: number; offers: Offer[];
  board: { top: { name: string; face: number; power: number; you?: boolean; tier?: number }[]; total: number; ahead: number; me: number; youIn?: boolean; mg?: MgPower };
  defense: { n: number; delta: number } | null; settle: { week: number; rank: number; total: number; coins: number; tier: number } | null; tier: number; day: number }
/** 战力榜列几名（用户 2026-11-29 02:33 能滑动；12-14 改前 50）；服务器 worker.ts 也传前 50 */
export const POWER_N = 50;
/** 服务器合并好的榜（机器人 = 服务器上固定的一批玩家，docs\多人与排行.md【定】12-01 21:50；合并在服务器 server/Bots.ts merge*Srv）：
 *  top = 除我以外前 100（真人 + 机器人，已排好）；others = 除我以外的总人数；ahead = 排在我前面的人数（按服务器认的我的成绩算） */
export interface MgPower { top: { name: string; face: number; power: number; tier?: number; av?: string; fr?: string }[]; others: number; ahead: number }
export interface MgLevel { top: { name: string; face: number; best: number; av?: string; fr?: string }[]; others: number; ahead: number }
/** 战力榜：联网 = 只显示服务器合并好的（客户端不再生成机器人、不混排）；拉不到服务器（离线 / 老服务器没有 mg）= 只有本地机器人 + 我（降级，和以前离线一样） */
export function mergePower(week: number, myPower: number, me: { name: string; face: number }, srv: League['board'] | null, ms: number | null) {
  type R = { name: string; face: number; power: number; me: boolean; seed: number; tier?: number };
  const mg = srv && srv.mg; let rows: R[], rank: number, total: number;
  if (mg) {
    rows = mg.top.map(t => ({ name: t.name, face: t.face, power: t.power, me: false, seed: -1, tier: t.tier }));
    rank = 1 + (srv!.me === myPower ? mg.ahead : rows.filter(r => r.power > myPower).length);   // 我的战力和服务器算的不一样（锁着传 -1 等）：只能数前 100
    total = mg.others + 1;
  } else {
    const bl = powerBots(week, 0, ms);
    rows = bl.map(b => ({ name: '', face: 0, power: b.power, me: false, seed: b.seed }));
    rank = 1 + bl.filter(b => b.power > myPower).length; total = bl.length + 1;
  }
  if (rank <= POWER_N) rows.splice(rank - 1, 0, { name: me.name, face: me.face, power: myPower, me: true, seed: -1 });
  return { top: rows.slice(0, POWER_N).map((r, i) => ({ ...r, rank: i + 1 })), rank, total };
}

// ---- 关卡进度榜（v22 补，用户 2026-11-29 03:22：排行榜默认就是推图的关卡进度榜）----
// 死榜：按最高关（内部关号，显示用 Shop.showSort）降序；同关先到达的在前。机器人 = LV_BOTS − 真人数（和战力榜同一量级、同一补位做法）。
export const LV_BOTS = 49;   /* 离线降级：49 − 真人数，加我 = 50（12-14） */
export const LV_EPOCH = 20780;   // 2026-11-23：机器人从这天起「开始玩」，之后每天慢慢涨
export const LV_CAP = 390;       // 关卡表到第 400 关
export const LV_N = 50;          /* 榜上列前 50（12-14 用户：前 100 → 前 50） */
export interface LBot { seed: number; best: number }
/** 第 i 个机器人在 day 那天的最高关：起点（大多数 4–60 关，少数高手 150–260 关）+ 增长（先快后慢，约 1/4 已经不玩了，停在起点） */
export function lvBotBest(i: number, day: number) {
  const r = prng(hash2(i, 55001));
  const start = 4 + Math.round(256 * Math.pow(r(), 3));   // 12-01 去掉前 8 名特例（断层 69 / 57），整体一个分布
  const quit = r() < 0.25, rate = quit ? 0 : 0.4 + 2.6 * Math.pow(r(), 1.5);   // 每天几关（刚开始的速度）
  const d = Math.max(0, day - LV_EPOCH);
  return Math.max(1, Math.min(LV_CAP, Math.floor(start + rate * 40 * Math.log(1 + d / 40))));
}
/** 关卡榜机器人（按种子固定，随日期涨）：按最高关降序，真人多一个少一个（去掉最低的） */
export function levelBots(day: number, realOthers: number): LBot[] {
  const out: LBot[] = [];
  for (let i = 0; i < LV_BOTS; i++) out.push({ seed: hash2(i, 61001), best: lvBotBest(i, day) });
  out.sort((a, b) => b.best - a.best);
  return out.slice(0, Math.max(0, LV_BOTS - realOthers));
}
/** 服务器 /api/hj/pvp/lvboard：真人前 100（同关先到达在前）+ 真人总数 + 除我以外的真人数 + 排在我前面的真人数 + 服务器认的我的最高关 */
export interface LvBoard { top: { name: string; face: number; best: number; you?: boolean }[]; total: number; others: number; ahead: number; me: number; myB?: number; mg?: MgLevel }
/** 关卡榜（myBest = 本机最高关；0 = 还没过关，不上榜）：联网 = 服务器合并好的（同关先到在前）；拉不到 = 本地机器人 + 我（同关机器人算先到） */
export function mergeLevel(day: number, myBest: number, me: { name: string; face: number }, srv: LvBoard | null) {
  type R = { name: string; face: number; best: number; me: boolean; seed: number };
  const mg = srv && srv.mg, has = myBest > 0; let rows: R[], rank: number, total: number;
  if (mg) {
    rows = mg.top.map(t => ({ name: t.name, face: t.face, best: t.best, me: false, seed: -1 }));
    rank = !has ? 0 : 1 + (srv!.myB === myBest ? mg.ahead : rows.filter(r => r.best >= myBest).length);   // 拉榜之后又过了关：只能数前 100（下次拉榜就准了）
    total = mg.others + (has ? 1 : 0);
  } else {
    const bl = levelBots(day, 0);
    rows = bl.map(b => ({ name: '', face: 0, best: b.best, me: false, seed: b.seed }));
    rank = has ? 1 + bl.filter(b => b.best >= myBest).length : 0; total = bl.length + (has ? 1 : 0);
  }
  if (has && rank <= LV_N) rows.splice(rank - 1, 0, { name: me.name, face: me.face, best: myBest, me: true, seed: -1 });
  return { top: rows.slice(0, LV_N).map((r, i) => ({ ...r, rank: i + 1 })), rank, total };
}
// ---- 主页排行入口的名次显示：动态选（docs\多人与排行.md【定·机制】16:33 + 【定】16:40 阈值）----
// 候选（按顺序）：rank = #r（r ≤ 100）；top = 前 X%（X = ⌈r/N·100⌉ ≤ 10）；beat = 超过 X%（X = ⌊(N−r)/N·100⌋ ≥ 50）；beatN = 超过 K 人（K = N−r，总能用）。
// 选法：上次那种这次还能用、且显示的数变了 → 继续用它；否则按顺序取第一个「能用且数变了」的；都没变 → 上次那种（能用的话），再不然第一个能用的。
export type RankKind = 'rank' | 'top' | 'beat' | 'beatN';
export const RANK_KINDS: RankKind[] = ['rank', 'top', 'beat', 'beatN'];
/** 某种显示在 (N, r) 下的数；不能用返回 -1 */
export function rankVal(kind: RankKind, N: number, r: number): number {
  if (N <= 0 || r <= 0 || r > N) return -1;
  if (kind === 'rank') return r <= 100 ? r : -1;
  if (kind === 'top') { const x = Math.max(1, Math.ceil(r / N * 100)); return x <= 10 ? x : -1; }
  if (kind === 'beat') { const x = Math.floor((N - r) / N * 100); return x >= 50 ? x : -1; }
  return N - r > 0 ? N - r : -1;   // 质量审查 P1 2.1：超过 0 人（最后一名）不能用，否则写成「Beat 0」
}
/** r0 / prev = 上次显示时的名次和种类（没有 = 0 / null）。r ≤ 0（没上榜）返回 null */
export function rankShow(N: number, r: number, r0: number, prev: RankKind | null): { kind: RankKind; n: number } | null {
  if (r <= 0 || N <= 0 || r > N) return null;
  const ok = (k: RankKind) => rankVal(k, N, r) >= 0;
  const changed = (k: RankKind) => r0 > 0 && rankVal(k, N, r) !== rankVal(k, N, Math.min(r0, N));
  if (prev && ok(prev) && changed(prev)) return { kind: prev, n: rankVal(prev, N, r) };
  for (const k of RANK_KINDS) if (ok(k) && changed(k)) return { kind: k, n: rankVal(k, N, r) };
  const k = prev && ok(prev) ? prev : RANK_KINDS.find(ok);
  if (!k) return { kind: 'rank', n: r };   // 一种都不能用（排在最后且 > 100 名）：直接写名次 #r
  return { kind: k, n: rankVal(k, N, r) };
}
