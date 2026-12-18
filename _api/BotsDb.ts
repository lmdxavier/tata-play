// 机器人（固定一批玩家）的存储 + 每天推进。纯逻辑在 Bots.ts。
// 2026-12-02 改方案（用户 10:04 同意）：原来存 Cloudflare D1（要用户账号建库 / 灌数据）→ 改存联赛 DO（HjLeague「hj-league」）自己的 SQLite，
//   单独几张 hj_bot* 表（和真人的 p / rec / dp … 表分开）。部署只靠推 tata-play 自动构建：表 CREATE TABLE IF NOT EXISTS 自建，
//   第一批库里没有时服务器自己生成（seed），每天推进由 cron + 请求兜底触发（HjLeague.botsTick）。
// 为什么放进 HjLeague 而不是新开一个 DO：① wrangler.jsonc 不用加新绑定 / 新迁移（只加 cron），部署出错面最小；
//   ② 关卡榜 / 战力榜 / 对手卡 / 周结算 / 每日名次分都在 HjLeague 里，读机器人变成本地同步读，不多一次跨 DO 调用；
//   ③ DO 每次请求 CPU 上限 30 秒（Worker 免费层只有 10ms），生成 450 人（Node 实测约 30ms）放在 DO 里做才稳。
// 规则（照旧）：同一个人同一天结果由 (id, 日期, 昨天状态) 决定（simDay），重跑结果一样；生成同一天 = 同一批（genBatch 确定性）。
import type { BotProf, BotSt, Pools, Look } from './Bots.ts';
import { simDay, relook, lookNew, retireIds, rankAll, effLv, effPw, genBatch, batchSig, BOT_N, BOARD_CAP, BOTS_V } from './Bots.ts';
import { weekOf, tierOf, dailyPts, prng } from './Pvp.ts';

/** DO 的 ctx.storage.sql（只用到 exec）；Node 测试用 node:sqlite 包一个同样的接口 */
export interface Sql { exec(q: string, ...b: unknown[]): { toArray(): any[]; one(): any } }
export interface BotDeps { realDaily(d: number): Promise<{ secs: number; at: number }[] | null>; realWeekPowers(w: number): number[] | Promise<number[]>; realActive(): number | Promise<number>; steps(d: number): number | null }
const DAY = 864e5;
/** 外观池版本：改了 bot_pools.json 的比例、要已有机器人跟着重抽时加一 */
export const LOOK_V = '3';
const P_COLS = ['id', 'batch', 'name', 'face', 'av', 'fr', 'habit', 'spt', 'rate', 'born', 'quit', 'rk', 'lookDay'] as const;
const ST_COLS = ['id', 'day', 'best0', 'at0', 'best1', 't1', 'r0', 'r1', 'wk0', 'wk1', 'pw0', 'pw1', 'streak', 'lastPvp', 'dsum', 'tier'] as const;
const SCHEMA = [
  // 档案：生成一次，之后代码改动不动它；av / fr / lookDay 偶尔换外观时改，quit 真人多了退场时改
  'CREATE TABLE IF NOT EXISTS hj_bot (id INTEGER PRIMARY KEY, batch INTEGER NOT NULL, name TEXT NOT NULL UNIQUE, face INTEGER NOT NULL, av TEXT NOT NULL, fr TEXT NOT NULL, habit TEXT NOT NULL, spt REAL NOT NULL, rate REAL NOT NULL, born INTEGER NOT NULL, quit INTEGER NOT NULL DEFAULT 0, rk INTEGER NOT NULL, lookDay INTEGER NOT NULL)',
  // 每天的状态（*0 = 当天 0 点，*1 = 当天上线 t1 之后）
  'CREATE TABLE IF NOT EXISTS hj_bot_st (id INTEGER PRIMARY KEY, day INTEGER NOT NULL, best0 INTEGER NOT NULL, at0 INTEGER NOT NULL, best1 INTEGER NOT NULL, t1 INTEGER NOT NULL, r0 INTEGER NOT NULL, r1 INTEGER NOT NULL, wk0 INTEGER NOT NULL, wk1 INTEGER NOT NULL, pw0 INTEGER NOT NULL, pw1 INTEGER NOT NULL, streak INTEGER NOT NULL, lastPvp INTEGER NOT NULL, dsum INTEGER NOT NULL, tier INTEGER NOT NULL)',
  'CREATE TABLE IF NOT EXISTS hj_bot_daily (day INTEGER NOT NULL, id INTEGER NOT NULL, secs REAL NOT NULL, at INTEGER NOT NULL, PRIMARY KEY (day, id))',   // 打了每日挑战的机器人成绩，留 10 天
  'CREATE TABLE IF NOT EXISTS hj_bot_dp (day INTEGER NOT NULL, id INTEGER NOT NULL, pts INTEGER NOT NULL, PRIMARY KEY (day, id))',             // 每日挑战名次分，留 10 天
  'CREATE TABLE IF NOT EXISTS hj_bot_week (week INTEGER NOT NULL, id INTEGER NOT NULL, power INTEGER NOT NULL, PRIMARY KEY (week, id))',       // 每周结束时战力快照，留 6 周
  'CREATE TABLE IF NOT EXISTS hj_bot_meta (k TEXT PRIMARY KEY, v TEXT NOT NULL)',   // botDay 状态算到哪天 / genDay 第一批生成日 / genSig 第一批指纹 / genAt 生成时刻 / pools 外观池
];
type DRow = { id: number; secs: number; at: number };

export class BotStore {
  private C: { profs: BotProf[]; byId: Map<number, BotProf>; sts: Map<number, BotSt>; daily: Map<number, DRow[]> } | null = null;
  /** tx = DO 的 ctx.storage.transactionSync（一组写要么全成要么全不成） */
  private sql: Sql; private tx: <T>(f: () => T) => T; private pools: Pools; private nameFor: (seed: number) => { name: string; face: number };   // 不用参数属性写法：Node strip-types 测试不支持
  constructor(sql: Sql, tx: <T>(f: () => T) => T, pools: Pools, nameFor: (seed: number) => { name: string; face: number }) {
    this.sql = sql; this.tx = tx; this.pools = pools; this.nameFor = nameFor;
    for (const q of SCHEMA) sql.exec(q);
  }
  meta(k: string): string | null { const r = this.sql.exec('SELECT v FROM hj_bot_meta WHERE k = ?', k).toArray()[0]; return r ? String(r.v) : null; }
  private setMeta(k: string, v: string | number) { this.sql.exec('INSERT OR REPLACE INTO hj_bot_meta (k, v) VALUES (?, ?)', k, String(v)); }
  count(): number { return Number(this.sql.exec('SELECT COUNT(*) AS c FROM hj_bot').one().c); }
  botDay(): number { const v = this.meta('botDay'); return v === null ? -1 : +v; }
  private putSt(s: BotSt) { this.sql.exec('INSERT OR REPLACE INTO hj_bot_st (' + ST_COLS.join(',') + ') VALUES (' + ST_COLS.map(() => '?').join(',') + ')', ...ST_COLS.map(k => s[k])); }
  /** 库里没有机器人 → 生成第一批（genDay = 今天 UTC；状态回放到 genDay − 1）。全程同步 + 事务：DO 单线程，不会并发生成两次；已有就什么都不做。返回生成了几人 */
  seed(genDay: number, now: number): number {
    if (this.count() > 0 && this.meta('botsV') !== BOTS_V) {   // 12-18：换批（Bots.BOTS_V 变了）= 整批删掉重新生成（上线前，用户 12-08「不考虑老存档」）
      this.tx(() => { for (const t of ['hj_bot', 'hj_bot_st', 'hj_bot_daily', 'hj_bot_dp', 'hj_bot_week', 'hj_bot_meta']) this.sql.exec('DELETE FROM ' + t); }); this.C = null;
    }
    if (this.count() > 0) return 0;
    const { profs, sts } = genBatch({ n: BOT_N, batch: 1, startId: 1, genDay, pools: this.pools, nameFor: this.nameFor });
    this.tx(() => {
      for (const p of profs) this.sql.exec('INSERT INTO hj_bot (' + P_COLS.join(',') + ') VALUES (' + P_COLS.map(() => '?').join(',') + ')', ...P_COLS.map(k => p[k]));
      for (const s of sts) this.putSt(s);
      this.setMeta('botDay', genDay - 1); this.setMeta('genDay', genDay); this.setMeta('genSig', batchSig(profs)); this.setMeta('genAt', now); this.setMeta('pools', JSON.stringify(this.pools)); this.setMeta('lookV', LOOK_V); this.setMeta('botsV', BOTS_V);
    });
    this.C = null; return profs.length;
  }

  /** 外观池改了比例（12-14 用户：单一类型不超过约 1/4，docs\多人与排行.md「区分度」）→ 已有机器人按新池重抽一次头像。
   *  框不动（框跟进度走）；抽到默认头像的照默认规则戴 plain 或无框。LOOK_V 和库里 meta lookV 不同才跑，跑完记下，之后不再动。返回改了几人 */
  relookAll(): number {
    if (this.meta('lookV') === LOOK_V) return 0;
    const c = this.load(); if (!c) return 0;
    const ups = c.profs.map(p => {
      const st = c.sts.get(p.id); const lk = lookNew(prng(p.id * 7919 + 1214), this.pools, p, st ? st.best0 : 0, this.botDay());
      const isDef = this.pools.def.some(([a]) => a === lk.av);
      return { id: p.id, av: lk.av, fr: isDef ? lk.fr : p.fr };
    });
    this.tx(() => { for (const u of ups) this.sql.exec('UPDATE hj_bot SET av = ?, fr = ? WHERE id = ?', u.av, u.fr, u.id); this.setMeta('lookV', LOOK_V); });
    this.C = null; return ups.length;
  }

  // ---- 读（DO 内存缓存；任何写之后清掉）----
  private load() {
    if (this.C) return this.C;
    const profs = this.sql.exec('SELECT * FROM hj_bot').toArray() as BotProf[]; if (!profs.length) return null;
    this.C = { profs, byId: new Map(profs.map(p => [p.id, p])), sts: new Map((this.sql.exec('SELECT * FROM hj_bot_st').toArray() as BotSt[]).map(s => [s.id, s])), daily: new Map() };
    return this.C;
  }
  private look = (p: BotProf): Look => ({ name: p.name, face: p.face, av: p.av, fr: p.fr });
  private dailyRows(day: number): DRow[] {
    const c = this.load(); if (!c) return [];
    let rows = c.daily.get(day); if (!rows) { rows = this.sql.exec('SELECT id, secs, at FROM hj_bot_daily WHERE day = ?', day).toArray() as DRow[]; c.daily.set(day, rows); }
    return rows;
  }
  /** 某天打了每日挑战的机器人（含还没到上线时刻的；合并时再按 at 过滤）。null = 还没有机器人 */
  dailyBots(day: number, real?: number): (Look & { secs: number; at: number })[] | null {
    const c = this.load(); if (!c) return null;
    return this.fill(this.dailyRows(day).filter(r => c.byId.has(r.id)), real).map(r => ({ ...this.look(c.byId.get(r.id)!), secs: r.secs, at: r.at }));
  }
  /** 12-14 用户：真人不够 BOARD_CAP（50）时机器人只补到 50，不摆几百个（docs\多人与排行-排行榜.md「前 50」）。
   *  real = 这个榜上的真人数（含我）；从符合条件的机器人里按固定顺序（rk 小的先）取 50 − real 个——同一天 / 同一周取到的是同一批人，
   *  榜面、名次、次日 / 周结算都用这同一批（dailySecs / weekPowers 同样过这一步）。real 不传 = 不限（核对用） */
  private fill<T extends { id: number }>(rows: T[], real?: number): T[] {
    if (real === undefined) return rows;
    const c = this.load(); const rk = (id: number) => c?.byId.get(id)?.rk ?? 1e9;
    return rows.slice().sort((a, b) => rk(a.id) - rk(b.id) || a.id - b.id).slice(0, Math.max(0, BOARD_CAP - real));
  }
  /** 关卡榜：已经开始玩的机器人此刻的最高关 + 到达时刻 */
  lvBots(now: number, real?: number): (Look & { best: number; at: number })[] | null {
    const c = this.load(); if (!c) return null; const today = Math.floor(now / DAY);
    const all = c.profs.filter(p => p.born <= today && c.sts.has(p.id)).map(p => ({ id: p.id, p, e: effLv(c.sts.get(p.id)!, now) }));
    return this.fill(real === undefined ? all : all.filter(x => x.e.best > 0), real).map(x => ({ ...this.look(x.p), ...x.e }));
  }
  /** 战力榜：本周打过对战的机器人此刻的战力 */
  powBots(now: number, real?: number): (Look & { power: number; tier: number })[] | null {
    const c = this.load(); if (!c) return null; const wk = weekOf(Math.floor(now / DAY));
    const out: (Look & { id: number; power: number; tier: number })[] = [];
    for (const p of c.profs) { const s = c.sts.get(p.id); if (!s) continue; const e = effPw(s, now); if (e.wk === wk) out.push({ ...this.look(p), id: p.id, power: e.power, tier: s.tier }); }
    return this.fill(out, real).map(({ id, ...x }) => x);
  }
  /** 对战对手卡没有合适真人时：对战分最接近 target、没打过的 5 个机器人里随机一个 */
  pickOpp(now: number, target: number, used: Set<string>, seed: number): (Look & { id: number; rating: number; power: number; best: number }) | null {
    const c = this.load(); if (!c) return null; const today = Math.floor(now / DAY);
    const cand = c.profs.filter(p => p.born <= today && !used.has('b' + p.id) && c.sts.has(p.id)).map(p => { const s = c.sts.get(p.id)!, e = effPw(s, now); return { p, rating: e.rating, power: e.power, best: effLv(s, now).best }; })
      .filter(x => x.best >= 12).sort((a, b) => Math.abs(a.rating - target) - Math.abs(b.rating - target) || a.p.id - b.p.id).slice(0, 5);
    if (!cand.length) return null;
    const x = cand[Math.floor(prng(seed)() * cand.length)];
    return { ...this.look(x.p), id: x.p.id, rating: x.rating, power: x.power, best: x.best };
  }
  /** 某天全部机器人的每日成绩（联赛结算真人每日名次分用） */
  dailySecs(day: number, real?: number): { secs: number; at: number }[] { return this.fill(this.dailyRows(day), real).map(r => ({ secs: r.secs, at: r.at })); }
  /** 某周结束时机器人的战力（联赛周结算用）：有快照用快照，没有用当前状态里本周打过的 */
  weekPowers(w: number, real?: number): number[] {
    const snap = this.sql.exec('SELECT id, power FROM hj_bot_week WHERE week = ?', w).toArray() as { id: number; power: number }[];
    if (snap.length) return this.fill(snap.map(r => ({ id: Number(r.id), power: Number(r.power) })), real).map(r => r.power);
    return this.fill((this.sql.exec('SELECT id, pw1 FROM hj_bot_st WHERE wk1 = ?', w).toArray() as { id: number; pw1: number }[]).map(r => ({ id: Number(r.id), power: Number(r.pw1) })), real).map(r => r.power);
  }
  /** 核对用（/api/hj/bots/stat）：人数、批次、第一批生成日和指纹、状态算到哪天、今天打每日的人数、关卡榜 / 战力榜上的机器人数 */
  stat(now: number) {
    const today = Math.floor(now / DAY), c = this.load();
    const batches = this.sql.exec('SELECT batch, COUNT(*) AS n FROM hj_bot GROUP BY batch ORDER BY batch').toArray().map((r: any) => ({ batch: Number(r.batch), n: Number(r.n) }));
    return { n: this.count(), batches, genDay: +(this.meta('genDay') ?? -1), genSig: this.meta('genSig'), genAt: +(this.meta('genAt') ?? 0), botDay: this.botDay(), today,
      playing: c ? c.profs.filter(p => p.born <= today && !(p.quit && p.quit <= today)).length : 0,
      dailyToday: this.dailyRows(today).length, lv: (this.lvBots(now) || []).filter(b => b.best > 0).length, pow: (this.powBots(now) || []).length };
  }

  // ---- 每天推进 ----
  /** 把状态推进到 today：今天已经算过 → 'skip'。漏了很多天：一次最多补 maxCatch 天（只推关 / 对战），下次触发接着补。
   *  唯一的 await 是拉真人数据（跨 DO）；之后重新核对 botDay 没被别人改过才写（再加 HjLeague 里的内存锁，不会同一天写两次）。返回一句话结论 */
  async run(today: number, deps: BotDeps, maxCatch = 20): Promise<string> {
    const bd0 = this.botDay();
    if (bd0 < 0 || !this.count()) return 'no-seed';
    if (bd0 >= today) return 'skip ' + bd0;
    const y = today - 1;
    // 先把要的真人数据拉好（await 期间别的请求可能进来；之后用 bd0 核对）
    const ybRaw = this.sql.exec('SELECT id, secs, at FROM hj_bot_daily WHERE day = ?', y).toArray() as DRow[];
    const real = ybRaw.length ? await deps.realDaily(y) : null;
    const w = weekOf(y), newWeek = weekOf(today) !== w;
    const realP = newWeek ? await deps.realWeekPowers(w) : [];
    const realActive = await deps.realActive();
    if (this.botDay() !== bd0) return 'skip(raced) ' + this.botDay();
    const profs = this.sql.exec('SELECT * FROM hj_bot').toArray() as BotProf[];
    const sts = new Map((this.sql.exec('SELECT * FROM hj_bot_st').toArray() as BotSt[]).map(s => [s.id, s]));
    // 1) 补漏掉的天（不出每日成绩）
    const gap = y - bd0;
    if (gap > 0) {
      const upTo = bd0 + Math.min(gap, maxCatch);
      for (const p of profs) { let s = sts.get(p.id)!; for (let d = s.day + 1; d <= upTo; d++) s = simDay(p, s, d, null, s.dsum).st; sts.set(p.id, s); }
      if (upTo < y) { this.tx(() => { for (const s of sts.values()) this.putSt(s); this.setMeta('botDay', upTo); }); this.C = null; return 'catch-up ' + bd0 + '→' + upTo; }
    }
    // 2) 昨天每日挑战的名次分（和真人一起排）→ 近 7 天合计 dsum
    const newDp: [number, number][] = [];
    if (ybRaw.length && real) { const rk = rankAll(real, ybRaw); for (const x of ybRaw) newDp.push([x.id, dailyPts(rk.rankOf.get(x.id)!, rk.total)]); }
    const old = this.sql.exec('SELECT id, SUM(pts) AS s FROM hj_bot_dp WHERE day >= ? AND day < ? GROUP BY id', today - 7, y).toArray() as { id: number; s: number }[];
    const dsum = new Map(old.map(r => [Number(r.id), Number(r.s)])); for (const [id, pts] of newDp) dsum.set(id, (dsum.get(id) || 0) + pts);
    // 3) 换周：上周结束时的战力快照 + 真人 + 机器人一起排出机器人的段位
    const tier = new Map<number, number>(); let weekMsg = ''; let part: BotSt[] = [];
    if (newWeek) {
      part = profs.map(p => sts.get(p.id)!).filter(s => s.wk1 === w);
      const all = [...realP, ...part.map(s => s.pw1)];
      for (const s of part) tier.set(s.id, tierOf(1 + all.filter(x => x > s.pw1).length, all.length));
      weekMsg = ' week' + w + ':' + part.length;
    }
    // 4) 真人多了：多出来的机器人退场
    const ret = retireIds(profs, today, realActive);
    for (const id of ret) profs.find(x => x.id === id)!.quit = today;
    // 5) 今天：每人走一天
    const steps = deps.steps(today); const daily: DRow[] = []; const looks: { id: number; av: string; fr: string }[] = []; let act = 0;
    for (const p of profs) {
      const s0 = sts.get(p.id)!; if (s0.day >= today) continue;
      const res = simDay(p, s0, today, steps, dsum.get(p.id) || 0);
      if (newWeek) res.st.tier = tier.get(p.id) || 0;
      sts.set(p.id, res.st); if (res.st.t1) act++;
      if (res.daily) daily.push({ id: p.id, secs: res.daily.secs, at: res.daily.at });
      if (res.relook && looks.length < 20) { const lk = relook(p, res.st.best0, this.pools, today); looks.push({ id: p.id, ...lk }); }
    }
    this.tx(() => {
      for (const [id, pts] of newDp) this.sql.exec('INSERT OR REPLACE INTO hj_bot_dp (day, id, pts) VALUES (?, ?, ?)', y, id, pts);
      for (const s of part) this.sql.exec('INSERT OR REPLACE INTO hj_bot_week (week, id, power) VALUES (?, ?, ?)', w, s.id, s.pw1);
      for (const id of ret) this.sql.exec('UPDATE hj_bot SET quit = ? WHERE id = ?', today, id);
      for (const l of looks) this.sql.exec('UPDATE hj_bot SET av = ?, fr = ?, lookDay = ? WHERE id = ?', l.av, l.fr, today, l.id);
      for (const s of sts.values()) this.putSt(s);
      for (const d of daily) this.sql.exec('INSERT OR REPLACE INTO hj_bot_daily (day, id, secs, at) VALUES (?, ?, ?, ?)', today, d.id, d.secs, d.at);
      this.sql.exec('DELETE FROM hj_bot_daily WHERE day < ?', today - 10); this.sql.exec('DELETE FROM hj_bot_dp WHERE day < ?', today - 10); this.sql.exec('DELETE FROM hj_bot_week WHERE week < ?', weekOf(today) - 6);
      this.setMeta('botDay', today); this.setMeta('pools', JSON.stringify(this.pools));
    });
    this.C = null;
    return 'ok day' + today + ' active ' + act + ' daily ' + daily.length + ' dp ' + newDp.length + ' looks ' + looks.length + ' retire ' + ret.length + weekMsg + (gap > 0 ? ' caught ' + gap : '');
  }
}
