// 每日一图（v5，2026-11-26 用户拍板，见 docs\多人与排行.md）：全服同一张图（种子 = UTC 日期）、比过关用时、不能用道具 / 续时；
// 每天前 3 次算成绩，看广告 +1 次；按当天最好成绩排名；次日结算金币。纯逻辑，Node 能跑。
// v6：真榜（Cloudflare，Net.ts）。12-01 起机器人 = 服务器上固定的一批玩家，合并在服务器做（mergeBoard 只显示）；这里的 bots() 只给离线降级用。
/** 和 SortSim.rng 同一个算法（mulberry32）；不 import，Node 测试不带扩展名解析不了 */
function rng(seed: number) {
  let a = seed >>> 0;
  return () => { a = (a + 0x6D2B79F5) >>> 0; let t = a; t = Math.imul(t ^ (t >>> 15), t | 1); t ^= t + Math.imul(t ^ (t >>> 7), t | 61); return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
}

export const DAILY_FREE = 3, DAILY_AD = 1;
export const DAILY_BOTS = 49;   /* 离线降级的本地机器人：49 + 我 = 50（12-14 机器人只补到 50） */
export const dayOf = (ms: number) => Math.floor(ms / 864e5);
export const dayStr = (day: number) => new Date(day * 864e5).toISOString().slice(0, 10);
/** 离下一张图（UTC 0 点）还有几秒 */
export const secsToNext = (ms: number) => Math.max(0, Math.ceil(((dayOf(ms) + 1) * 864e5 - ms) / 1000));
/** 时间上限：超过就算这次没完成（防止挂着不动）。按参考步数给得很宽 */
export const capFor = (steps: number) => Math.max(240, Math.ceil(steps * 5 / 30) * 30);

export interface Bot { name: string; face: number; secs: number }
const NA = ['Mia', 'Leo', 'Kai', 'Luna', 'Zoe', 'Max', 'Ava', 'Finn', 'Ivy', 'Noah', 'Ella', 'Sam', 'Nora', 'Jay', 'Lily', 'Owen', 'Ruby', 'Theo', 'Aria', 'Ben',
  'Yuki', 'Hana', 'Mei', 'Rin', 'Sora', 'Lea', 'Tom', 'Emi', 'Ana', 'Dani', 'Lucas', 'Sofia', 'Omar', 'Lina', 'Ravi', 'Maya', 'Ezra', 'Nina', 'Ali', 'Tara',
  'Jake', 'Chloe', 'Mateo', 'Grace', 'Elif', 'Pablo', 'Anya', 'Lars', 'Ines', 'Diego', 'Kenji', 'Amara', 'Felix', 'Julia', 'Hugo', 'Zara', 'Ethan', 'Bella', 'Yusuf', 'Clara'];
// 12-01 用户：机器人要看着像真人（总目标，细节自己定）。原来一半是「Rin_76」同一格式，比头像更露馅 → 照真实平台用户名的几种常见样子混着出：
//   ① CrazyGames 默认用户名「形容词名词.4 位码」（新玩家多数不改，例 RustyCake.ZU9H） ② 只写名字（大小写随意、偶尔重复字母） ③ 名字 + 年份 / 随意数字
//   ④ 爱好 / 物件类小写 id（带或不带下划线） ⑤ 名字 + 姓首字母
const ADJ = ['Rusty', 'Silly', 'Happy', 'Sleepy', 'Lucky', 'Fuzzy', 'Brave', 'Shiny', 'Sneaky', 'Jolly', 'Tiny', 'Witty', 'Cozy', 'Swift', 'Gentle', 'Bouncy', 'Clever', 'Mighty', 'Quiet', 'Crispy'];
const NOUN = ['Cake', 'Muffin', 'Otter', 'Pickle', 'Comet', 'Waffle', 'Panda', 'Taco', 'Bean', 'Noodle', 'Badger', 'Pebble', 'Cookie', 'Falcon', 'Donut', 'Mango', 'Turtle', 'Biscuit', 'Rocket', 'Kiwi'];
const HOB = ['cookie', 'kitty', 'gamer', 'bunny', 'boba', 'pixel', 'mochi', 'dino', 'potato', 'starry', 'sunny', 'froggy', 'panda', 'bubble', 'peach', 'shadow', 'cupcake', 'llama', 'sushi', 'ninja'];
const HOB2 = ['lover', 'queen', 'king', 'fan', 'girl', 'boy', 'master', 'world', 'time', 'cat', 'pro', 'life'];
const B32 = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
function genName(r: () => number): string {
  const pk = <T>(a: T[]) => a[Math.floor(r() * a.length)], k = r(), a = pk(NA);
  if (k < 0.34) { let c = ''; for (let i = 0; i < 4; i++) c += B32[Math.floor(r() * B32.length)]; return pk(ADJ) + pk(NOUN) + '.' + c; }
  if (k < 0.56) { const q = r(); const s = q < 0.3 ? a.toLowerCase() : q < 0.42 ? a + a[a.length - 1] + a[a.length - 1] : q < 0.5 ? a.toUpperCase() : a; return s; }
  if (k < 0.74) { const q = r(), lo = r() < 0.5; const n = q < 0.4 ? '' + (1990 + Math.floor(r() * 24)) : q < 0.7 ? '' + Math.floor(r() * 10) + Math.floor(r() * 10) : '' + (1 + Math.floor(r() * 999)); return (lo ? a.toLowerCase() : a) + (r() < 0.25 ? '_' : '') + n; }
  if (k < 0.9) { const h = pk(HOB), t = pk(HOB2), q = r(); return q < 0.4 ? h + t : q < 0.7 ? h + '_' + t : h + t + Math.floor(r() * 100); }
  return a + B32[Math.floor(r() * 24)] + (r() < 0.5 ? '_' : '') + Math.floor(r() * 100);
}
/** CrazyGames 用户名规则：6–20 位、只有字母数字 . _（真人默认用平台名，机器人得长得一样）→ 不够 6 位补数字 */
function cgName(r: () => number): string { let s = genName(r).replace(/[^A-Za-z0-9._]/g, ''); while (s.length < 6) s += Math.floor(r() * 10); return s.slice(0, 20); }
/** 当天全部机器人（同一天永远一样）：用时按「参考步数 × 1.75 秒」为中位数的对数正态分布，最快约中位数的 6 成 */
export function bots(day: number, steps: number): Bot[] {
  const r = rng(day * 977 + 3); const med = Math.max(25, steps * 1.75); const out: Bot[] = []; const used = new Set<string>();
  for (let i = 0; i < DAILY_BOTS; i++) {
    let name = '';
    for (let g = 0; g < 20; g++) {
      name = cgName(r);
      if (!used.has(name)) break;
    }
    used.add(name);
    const u = Math.max(1e-6, r()), v = r(); let z = Math.sqrt(-2 * Math.log(u)) * Math.cos(2 * Math.PI * v);
    if (z < -2.1) z = -2.1 + r() * 0.9;   // 最快的几个不压在同一个下限上（v5 初版前 3 名同一个成绩，一看就是假的）
    const secs = Math.round(med * Math.exp(z * 0.28) * 10) / 10;
    out.push({ name, face: Math.floor(r() * 8), secs });
  }
  // 成绩不重复（榜上两个人用时一模一样看着假）：按快慢排好，和前一名一样的往后挪 0.1–0.3 秒
  const byT = out.slice().sort((a, b) => a.secs - b.secs);
  for (let i = 1; i < byT.length; i++) if (byT[i].secs <= byT[i - 1].secs) byT[i].secs = Math.round((byT[i - 1].secs + 0.1 + Math.floor(r() * 3) / 10) * 10) / 10;
  return out;
}
/** 现在已经「打过」的机器人：UTC 0 点有 35%，一天里越来越多，到 24 点全部（看着像有人陆续在玩） */
export function visibleBots(day: number, steps: number, ms: number): Bot[] {
  const all = bots(day, steps); const f = Math.min(1, Math.max(0, ms / 864e5 - day));
  return all.slice(0, Math.round(all.length * (0.35 + 0.65 * f)));
}
/** 由 uid 定的默认昵称 / 头像（和机器人同一套名字，混在榜上不突兀） */
export function nameFor(seed: number) {
  const r = rng(seed); return { name: cgName(r), face: Math.floor(r() * 8) };
}
/** 名次：比我快的人数 + 1（同成绩算我在前） */
export const rankOf = (secs: number, list: Bot[]) => 1 + list.filter(b => b.secs < secs).length;
/** 次日结算金币 */
export function rewardOf(rank: number, total: number) { return rank === 1 ? 300 : rank <= 3 ? 200 : rank <= 10 ? 120 : rank <= Math.ceil(total * 0.3) ? 60 : 30; }

export interface DailyRec { day: number; tries: number; ad: boolean; best: number; steps: number; pend: { day: number; best: number; steps: number } | null; carry: number; look?: number }   // look = 最后一次点开每日挑战是哪天（主页红点）
/** 本机记录（localStorage）：今天打了几次、看没看广告加次数、最好成绩；换天时把昨天的成绩挂到 pend 等结算 */
export class DailyStore {
  d: DailyRec = { day: 0, tries: 0, ad: false, best: 0, steps: 0, pend: null, carry: 0 };
  private key: string;
  constructor(key: string) { this.key = key; try { const s = typeof localStorage !== 'undefined' ? localStorage.getItem(key) : null; if (s) this.d = Object.assign(this.d, JSON.parse(s)); } catch (e) { } }
  save() { try { if (typeof localStorage !== 'undefined') localStorage.setItem(this.key, JSON.stringify(this.d)); } catch (e) { } }
  /** 换天：返回 true = 有昨天（或更早）的成绩待结算 */
  roll(today: number) {
    if (this.d.day >= today) return !!this.d.pend;   // 时钟往回调：不重置（否则来回调时间就能无限刷次数）
    if (this.d.day && this.d.best > 0) {
      const p = this.d.pend; if (p) this.d.carry = (this.d.carry || 0) + rewardOf(rankOf(p.best, bots(p.day, p.steps)), DAILY_BOTS + 1);   // 上一笔没领就又换天：先折成金币存着，不丢
      this.d.pend = { day: this.d.day, best: this.d.best, steps: this.d.steps };
    }
    this.d.day = today; this.d.tries = 0; this.d.ad = false; this.d.best = 0; this.d.steps = 0; this.save();
    return !!this.d.pend;
  }
  get total() { return DAILY_FREE + (this.d.ad ? DAILY_AD : 0); }
  get left() { return Math.max(0, this.total - this.d.tries); }
  get canAd() { return !this.d.ad && this.d.tries >= DAILY_FREE; }
  /** 记一次成绩；返回是否刷新了最好成绩 */
  finish(secs: number) { const nb = !this.d.best || secs < this.d.best; if (nb) this.d.best = secs; this.save(); return nb; }
}

// ---------------- v6：真榜 + 机器人合并 ----------------
export interface SrvRow { name: string; face: number; secs: number; you?: boolean }
export interface SrvBoard { day: number; total: number; top: SrvRow[]; me: { rank: number; secs: number } | null; faster?: { secs: number; n: number }; mg?: MgDaily }
/** 服务器合并好的每日榜（机器人 = 服务器上固定的一批玩家，docs\多人与排行.md【定】12-01 21:50；server/Bots.ts mergeDailySrv）：
 *  top = 除我以外前 50；others / ahead = 现在（已上线的机器人）；full = 全天（预计奖励 / 次日结算）；q = ahead 是按哪个用时算的 */
export interface MgDaily { top: { name: string; face: number; secs: number; av?: string; fr?: string }[]; others: number; q: number; ahead: number; full: { others: number; ahead: number } }
export interface MRow { name: string; face: number; secs: number; me: boolean; rank: number }
/** 榜上列几名（用户 2026-11-29 02:33 能滑动；12-14 前 100 → 前 50，真人不够 50 时机器人只补到 50）；服务器 worker.ts 也传前 50（Bots.BOARD_CAP） */
export const BOARD_N = 50;
/** 每日榜：联网 = 只显示服务器合并好的（客户端不再生成机器人、不混排）；srv = null 或没有 mg（离线 / 老服务器）= 只有本地机器人 + 我（降级，和 v5 一样）。
 *  ms = null：全天（预计奖励 / 次日结算），否则 = 现在 */
export function mergeBoard(day: number, steps: number, myBest: number, me: { name: string; face: number }, srv: SrvBoard | null, ms: number | null): { top: MRow[]; rank: number; total: number } {
  type R = { name: string; face: number; secs: number; me: boolean };
  const mg = srv && srv.mg; let rows: R[], rank: number, total: number;
  if (mg) {
    rows = mg.top.map(r => ({ name: r.name, face: r.face, secs: r.secs, me: false }));
    let ahead = 0;
    if (myBest && mg.q === myBest) ahead = ms === null ? mg.full.ahead : mg.ahead;
    else if (myBest) {   // 拉榜之后成绩又变了（还没重新拉）：前 100 里数；按旧用时的名次往前挪掉「新旧用时之间」的人
      const inTop = rows.filter(r => r.secs < myBest).length;
      ahead = mg.q > myBest ? Math.max(inTop, (ms === null ? mg.full.ahead : mg.ahead) - rows.filter(r => r.secs >= myBest && r.secs < mg.q).length) : inTop;
    }
    rank = myBest ? 1 + ahead : 0;
    total = (ms === null ? mg.full.others : mg.others) + (myBest ? 1 : 0);
  } else {
    const bl = ms === null ? bots(day, steps) : visibleBots(day, steps, ms);
    rows = bl.map(b => ({ name: b.name, face: b.face, secs: b.secs, me: false })); rows.sort((a, b) => a.secs - b.secs);
    rank = myBest ? 1 + bl.filter(b => b.secs < myBest).length : 0;
    total = bl.length + (myBest ? 1 : 0);
  }
  if (myBest && rank <= BOARD_N) rows.splice(rank - 1, 0, { name: me.name, face: me.face, secs: myBest, me: true });   // 我按算出的名次插进去
  const top: MRow[] = rows.slice(0, BOARD_N).map((r, i) => ({ ...r, rank: i + 1 }));
  return { top, rank, total };
}
