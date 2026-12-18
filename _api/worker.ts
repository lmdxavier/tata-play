// tata-play 的 Cloudflare Worker：静态文件照旧由 assets 直接给（不经过这里）；只有 /api/ 开头的请求进来。
// 货架整理（huojia）：每日一图真榜（v6）+ 合作好友房（v7，HjRoom：WebSocket 转发，Durable Object 休眠 API）+ 实时扔垃圾对战（v24 草稿：HjRoom mode = 'vs'，快速匹配也用 HjRoom 的 hj-vs-match 实例，不加新绑定 / 迁移）。2026-11-26，源码在 游戏开发\项目\huojia\server\，部署时复制到 tata-play 的 _api\。
// 存储：每天一个 Durable Object（SQLite），免费层可用、不用在后台建数据库。存 昵称 / 头像号 / 用时；2026-12-05 起另收匿名埋点（Events.ts，docs\埋点与数据.md）。
import { DurableObject } from 'cloudflare:workers';
import { verify, verifyRun } from './replay.ts';
import type { DayData } from './replay.ts';
import TABLE from './daily_table.json';
import LEVELS from './level_table.json';
import { nameFor } from './Daily.ts';
import { cgVerify, cgName } from './CgAuth.ts';   // CrazyGames 用户 token 验签（房间里显示平台用户名 / 头像；排行榜显示平台用户名）
// 机器人 = 服务器上固定的一批玩家（docs\多人与排行.md【定】12-01 21:50）：存在 HjLeague 自己的 SQLite（hj_bot* 表，2026-12-02 从 D1 改过来），
// 三个榜合并进响应的 mg 字段（原字段仍只有真人 = 老客户端照旧）。第一批库里没有时服务器自己生成；每天推进 = cron + 请求兜底（HjLeague.botsTick）
import { mergeDailySrv, mergeLevelSrv, mergePowerSrv } from './Bots.ts';
import type { Pools } from './Bots.ts';
import { BotStore } from './BotsDb.ts';
import { evAdd, evQuery, holdPut } from './Events.ts';
import type { HoldIn } from './Events.ts';
import REWARDS from './reward_list.json';   // 奖励总表（tools/gen_reward_list.py 生成）
// 埋点（docs\埋点与数据.md）：存在 HjDaily 类的独立实例 'hj-ev'
import type { EvBatch } from './Events.ts';
import { EV_VIEW, PRIVACY } from './EvView.ts';
import POOLS from './bot_pools.json';   // 机器人外观池（tools/gen_bots.mjs --pools 从客户端 BotLook 生成）
import { ELO0, PVP_FREE, PVP_AD, PVP_REFRESH, PVP_UNLOCK, PASSIVE_CAP, prng, hash2, eloDelta, winLose, dayOfMs, weekOf, dailyPts, gainOf, tierOf, weekStars, pullBack, eligible, botSecs, targets, RANGES } from './Pvp.ts';
import type { LvData, Offer, League, LvBoard } from './Pvp.ts';

interface Env { HJ_DAILY: DurableObjectNamespace<HjDaily>; HJ_ROOM: DurableObjectNamespace<HjRoom>; HJ_LEAGUE: DurableObjectNamespace<HjLeague>; HJ_BOTS_OFF?: string; CG_GAME_ID?: string }   // HJ_BOTS_OFF = '1'（Cloudflare 后台变量）= 关掉机器人，客户端降级本地；CG_GAME_ID = CrazyGames 游戏 id（设了验 token 时核 gameId，没设不核）
const T = TABLE as unknown as { from: number; to: number; days: Record<string, DayData> };

const CORS = { 'Access-Control-Allow-Origin': '*', 'Access-Control-Allow-Methods': 'GET, POST, OPTIONS', 'Access-Control-Allow-Headers': 'content-type', 'Access-Control-Max-Age': '86400' };
const json = (o: unknown, status = 200, extra: Record<string, string> = {}) =>
  new Response(JSON.stringify(o), { status, headers: { 'content-type': 'application/json; charset=utf-8', ...CORS, ...extra } });
const dayNow = () => Math.floor(Date.now() / 864e5);
const UID = /^[0-9a-f]{16,32}$/;
// 昵称 / 头像不收客户端的：服务器按 uid 用同一个 nameFor 算（防止有人改包发脏话 / 广告；以后做改昵称要加审核）
// 例外 = CrazyGames 登录玩家：客户端带平台 JWT（cg），服务器验签（CgAuth.cgName）后用 token 里的平台用户名（平台的名字，不是客户端自己写的），记进 HjLeague 的 cgn 表
const MAX_UID_PER_IP = 8;   // 同一 IP 一天最多几个 uid 上榜（防刷小号；手机运营商共用 IP，给宽一点）

export interface Row { name: string; face: number; secs: number; you?: boolean }
export interface BoardOut { day: number; total: number; top: Row[]; me: { rank: number; secs: number } | null; faster?: { secs: number; n: number } }

export class HjDaily extends DurableObject<Env> {
  sql: SqlStorage;
  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env); this.sql = ctx.storage.sql;
    this.sql.exec('CREATE TABLE IF NOT EXISTS s (uid TEXT PRIMARY KEY, name TEXT, face INTEGER, secs REAL, at INTEGER, n INTEGER)');
    this.sql.exec('CREATE INDEX IF NOT EXISTS s_secs ON s (secs, at)');
    this.sql.exec('CREATE TABLE IF NOT EXISTS ip (ip TEXT, uid TEXT, PRIMARY KEY (ip, uid))');
  }
  submit(day: number, uid: string, name: string, face: number, secs: number, ip: string): BoardOut | { error: string } {
    if (ip) {
      const known = this.sql.exec('SELECT 1 FROM ip WHERE ip = ? AND uid = ?', ip, uid).toArray().length > 0;
      if (!known) {
        const n = (this.sql.exec('SELECT COUNT(*) AS c FROM ip WHERE ip = ?', ip).one() as { c: number }).c;
        if (n >= MAX_UID_PER_IP) return { error: 'ip-limit' };
        this.sql.exec('INSERT INTO ip VALUES (?, ?)', ip, uid);
      }
    }
    const old = this.sql.exec('SELECT secs FROM s WHERE uid = ?', uid).toArray()[0] as { secs: number } | undefined;
    if (!old) this.sql.exec('INSERT INTO s VALUES (?, ?, ?, ?, ?, 1)', uid, name, face, secs, Date.now());
    else if (secs < old.secs) this.sql.exec('UPDATE s SET name = ?, face = ?, secs = ?, at = ?, n = n + 1 WHERE uid = ?', name, face, secs, Date.now(), uid);
    else this.sql.exec('UPDATE s SET name = ?, face = ?, n = n + 1 WHERE uid = ?', name, face, uid);
    return this.board(day, uid);
  }
  /** secs > 0：顺便算「比这个用时快的真人有几个」（服务器还没收到我这次成绩时，客户端靠它算名次，不靠前 5 估） */
  board(day: number, uid: string, secs = 0): BoardOut {
    const total = (this.sql.exec('SELECT COUNT(*) AS c FROM s').one() as { c: number }).c;
    const top = (this.sql.exec('SELECT uid, name, face, secs FROM s ORDER BY secs, at LIMIT 50').toArray() as unknown as (Row & { uid: string })[])
      .map(r => r.uid === uid ? { name: r.name, face: r.face, secs: r.secs, you: true } : { name: r.name, face: r.face, secs: r.secs });
    const mine = uid ? this.sql.exec('SELECT secs, at FROM s WHERE uid = ?', uid).toArray()[0] as { secs: number; at: number } | undefined : undefined;
    const me = mine ? { rank: 1 + (this.sql.exec('SELECT COUNT(*) AS c FROM s WHERE secs < ? OR (secs = ? AND at < ?)', mine.secs, mine.secs, mine.at).one() as { c: number }).c, secs: mine.secs } : null;
    const out: BoardOut = { day, total, top, me };
    if (secs > 0) out.faster = { secs, n: (this.sql.exec('SELECT COUNT(*) AS c FROM s WHERE secs < ? AND uid != ?', secs, uid).one() as { c: number }).c };
    return out;
  }
  /** v9：当天全部真人成绩（联赛 DO 换天时算每日名次分用） */
  // 埋点：只在 'hj-ev' 这个实例里用（每日榜实例不会调到）
  evAdd(b: EvBatch): number { return evAdd(this.sql as any, b); }
  holdPut(b: HoldIn): number { return holdPut(this.sql as any, b); }
  evQuery(k: string, p: Record<string, string>): unknown { return evQuery(this.sql as any, k, p); }
  all(): { uid: string; secs: number; at: number }[] { return this.sql.exec('SELECT uid, secs, at FROM s').toArray() as unknown as { uid: string; secs: number; at: number }[]; }
}

// ---------------- 合作好友房（v7） ----------------
// 一个房间号一个 Durable Object。只做转发 + 记住每人最近一次的盘面快照 / 还没被确认的送货（断线重连用）；不判对错（合作没有成绩，不防作弊）。
// 状态存 SQLite（kv 表）：休眠 API 下对象随时可能被回收，内存里的东西会丢。房间 6 小时没人动就清空（alarm）。
interface Give { id: number; fc: number; fs: number; tc: number; ts: number; kind: number }
interface RoomSt { cg?: (string | null)[]; cgp?: (string | null)[]; created: number; diff: number; host: string; uids: (string | null)[]; left: boolean[]; round: number; seed: number; ended: boolean; snaps: (unknown[] | null)[]; gots: number[][]; cls: number[]; pcls: number[]; gives: Give[][]; time: number; last: number;
  mode?: 'coop' | 'vs'; ver?: string; vsCfg?: { secs: number; drop: number }; vs?: VsSt }
const ROOM_IDLE = 6 * 3600e3, MSG_MAX = 32768;
// ---- 实时扔垃圾对战（docs\多人与排行.md「扔垃圾对战 实现方案」）：服务器只转发 + 记进度 / 快照 / 没确认的垃圾 + 判胜负（先清空 / 爆了 / 时间到比进度 / 断线 30 秒 / 退出）----
interface VsAtk { id: number; n: number }
interface VsProg { rem: number; tot: number; inc: number }
interface VsSt { at: number; prog: (VsProg | null)[]; cs: (unknown | null)[]; atks: VsAtk[][]; off: number[]; win: number | null; why: string }   // atks[i] = 还没被 i 确认的、扔给 i 的垃圾；off[i] = i 掉线时刻（0 = 在线）
const VS_SECS_BY = [240, 270, 300], VS_COUNTDOWN = 5.15, VS_DROP = 30;   // 和客户端 Garbage.ts VS 一致（时长按难度）
export class HjRoom extends DurableObject<Env> {
  sql: SqlStorage; st: RoomSt | null = null;
  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env); this.sql = ctx.storage.sql;
    this.sql.exec('CREATE TABLE IF NOT EXISTS kv (k TEXT PRIMARY KEY, v TEXT)');
    ctx.setWebSocketAutoResponse(new WebSocketRequestResponsePair('ping', 'pong'));   // 心跳不唤醒对象（不计费）
  }
  load(): RoomSt | null { if (this.st) return this.st; const r = this.sql.exec('SELECT v FROM kv WHERE k = ?', 'st').toArray()[0] as { v: string } | undefined; this.st = r ? JSON.parse(r.v) : null; return this.st; }
  save() { if (!this.st) return; this.st.last = Date.now(); this.sql.exec('INSERT OR REPLACE INTO kv VALUES (?, ?)', 'st', JSON.stringify(this.st)); }
  /** 建房：空房（或 6 小时没人动的旧房）才给 */
  async init(uid: string, diff: number, mode: 'coop' | 'vs' = 'coop', guest = '', ver = '', cfg?: { secs: number; drop: number }): Promise<boolean> {
    const st = this.load();
    if (st && Date.now() - st.last < ROOM_IDLE) return false;   // 6 小时内用过的房号不重发（原来的人可能还开着页面在自动重连，会被拉进陌生人的局）
    this.st = { created: Date.now(), diff, host: uid, uids: [uid, guest || null], left: [false, false], round: 0, seed: 0, ended: false, snaps: [null, null], gots: [[], []], cls: [0, 0], pcls: [0, 0], gives: [[], []], time: 0, last: Date.now() };
    if (mode === 'vs') { this.st.mode = 'vs'; this.st.ver = ver.slice(0, 16); if (cfg) this.st.vsCfg = cfg; }   // guest：快速匹配时两个座位都定好，别人进不来
    this.save(); await this.ctx.storage.setAlarm(Date.now() + ROOM_IDLE); return true;
  }
  /** 下一个闹钟：房间 6 小时没人动清空；对战进行中还要在「时间到」和「掉线满 30 秒」时醒来判 */
  async arm() {
    const st = this.st; if (!st) return; let at = st.last + ROOM_IDLE;
    const v = st.vs; if (st.mode === 'vs' && v && !st.ended && st.round > 0) {
      const cfg = this.vsCfg();
      at = Math.min(at, v.at + cfg.secs * 1000 + 500); for (const o of v.off) if (o) at = Math.min(at, o + cfg.drop * 1000 + 200);
    }
    await this.ctx.storage.setAlarm(Math.max(Date.now() + 50, at));
  }
  async alarm() {
    const st = this.load();
    if (st && st.mode === 'vs' && this.vsCheck()) { await this.arm(); if (Date.now() - st.last < ROOM_IDLE) return; }
    if (st && Date.now() - st.last < ROOM_IDLE) { await this.arm(); return; }
    this.sql.exec('DELETE FROM kv'); this.st = null; for (const ws of this.ctx.getWebSockets()) try { ws.close(1000, 'expired'); } catch (e) { }
  }
  // ---------------- 对战 ----------------
  vsCfg() { const st = this.st!; return st.vsCfg || { secs: VS_SECS_BY[st.diff] || 240, drop: VS_DROP }; }
  vsPct(p: VsProg | null) { return p && p.tot > 0 ? 1 - p.rem / p.tot : 0; }
  /** 时间到比剩余物品数（和客户端 Garbage.ts 机器人局同一规则：剩得少的赢，一样多 = 平；docs\多人与排行.md 12-03 定）。一次进度都没报过 = 当作剩无穷多（两边都没报 = 平） */
  vsRem(p: VsProg | null) { return p ? p.rem : Infinity; }
  /** 判一局：win = 赢家座位（−1 平） */
  vsEnd(win: number, why: string) {
    const st = this.st!, v = st.vs!; if (st.ended) return;
    st.ended = true; v.win = win; v.why = why; this.save();
    for (const s of [0, 1]) this.send(s, { t: 'end', round: st.round, win, why });
  }
  /** 时间到 / 掉线满时长：判掉。返回 true = 对局还在进行（还要闹钟） */
  vsCheck(): boolean {
    const st = this.st; if (!st || st.mode !== 'vs' || !st.vs || st.ended || st.round <= 0) return false;
    const v = st.vs, cfg = this.vsCfg(), now = Date.now();
    const gone = [0, 1].map(s => v.off[s] > 0 && now - v.off[s] >= cfg.drop * 1000);
    if (gone[0] && gone[1]) { this.vsEnd(-1, 'drop'); return false; }
    if (gone[0] || gone[1]) { this.vsEnd(gone[0] ? 1 : 0, 'drop'); return false; }
    if (now >= v.at + cfg.secs * 1000) { const a = this.vsRem(v.prog[0]), b = this.vsRem(v.prog[1]); this.vsEnd(a === b ? -1 : a < b ? 0 : 1, 'time'); return false; }
    return true;
  }
  vsResume(seat: number) {
    const st = this.st!, v = st.vs!, cfg = this.vsCfg();
    return { t: 'resume', seed: st.seed, diff: st.diff, round: st.round, at: v.at, now: Date.now(), secs: cfg.secs, ended: st.ended, ...(st.ended ? { win: v.win, why: v.why } : {}),
      me: { snap: st.snaps[seat], cs: v.cs[seat] }, prog: v.prog, atks: v.atks[seat] };
  }
  vsMsg(seat: number, m: any) {
    const st = this.st!, v = st.vs!, peer = 1 - seat; const I = (x: unknown, a: number, b: number) => typeof x === 'number' && Number.isInteger(x) && x >= a && x <= b;
    if (m.t === 'emo') { if (I(m.id, 0, 9)) this.send(peer, { t: 'relay', m: { t: 'emo', id: m.id, r: st.round } }); return; }
    if (st.ended || !this.vsCheck()) return;
    if (Date.now() < v.at - 500) return;   // 倒计时还没完：不收
    if (m.t === 'atk') {
      if (!(typeof m.id === 'number' && isFinite(m.id) && I(m.n, 1, 4))) return;
      const a = { id: m.id, n: m.n }; if (!v.atks[peer].some(x => x.id === a.id)) { v.atks[peer].push(a); if (v.atks[peer].length > 40) v.atks[peer].shift(); }
      this.save(); this.send(peer, { t: 'relay', m: { t: 'atk', id: a.id, n: a.n, r: st.round } });
    } else if (m.t === 'st') {
      if (!(I(m.rem, 0, 2000) && I(m.tot, 1, 2000) && I(m.inc, 0, 200))) return;
      v.prog[seat] = { rem: m.rem, tot: m.tot, inc: m.inc };
      if (Array.isArray(m.got)) { const g = m.got.filter((x: unknown) => typeof x === 'number'); v.atks[seat] = v.atks[seat].filter(a => g.indexOf(a.id) < 0); }   // 我确认处理过的垃圾：不再补发
      if (Array.isArray(m.snap) && m.snap.length <= 24) { st.snaps[seat] = m.snap; v.cs[seat] = m.cs && typeof m.cs === 'object' ? m.cs : null; }
      this.save(); this.send(peer, { t: 'relay', m: { t: 'st', rem: m.rem, tot: m.tot, inc: m.inc, r: st.round } });   // 转发不带快照（对方用不上）
    } else if (m.t === 'done') this.vsEnd(seat, 'clear');   // 先到先赢（好友对战不进榜，不重放校验）
    else if (m.t === 'top') this.vsEnd(peer, 'top');
  }
  // ---------------- 快速匹配（只用 hj-vs-match 这一个实例；kv 里 q = 等待队列 + 已配好的房号）----------------
  async match(uid: string, diff: number, ver: string): Promise<{ code?: string; wait?: boolean; error?: string }> {
    const r = this.sql.exec('SELECT v FROM kv WHERE k = ?', 'q').toArray()[0] as { v: string } | undefined;
    const q = (r ? JSON.parse(r.v) : { w: [], pair: {} }) as { w: { uid: string; diff: number; ver: string; t: number }[]; pair: Record<string, { code: string; t: number }> };
    const now = Date.now(), put = () => this.sql.exec('INSERT OR REPLACE INTO kv VALUES (?, ?)', 'q', JSON.stringify(q));
    for (const k of Object.keys(q.pair)) if (now - q.pair[k].t > 30000) delete q.pair[k];
    if (q.pair[uid]) { const code = q.pair[uid].code; delete q.pair[uid]; put(); return { code }; }
    q.w = q.w.filter(e => now - e.t < 6000 && e.uid !== uid);   // 6 秒没再问 = 走了
    const o = q.w.find(e => e.diff === diff && e.ver === ver);
    if (!o) { q.w.push({ uid, diff, ver, t: now }); if (q.w.length > 200) q.w.shift(); put(); return { wait: true }; }
    q.w = q.w.filter(e => e !== o); put();   // 先从队列里拿掉再去建房（建房要等别的对象，期间可能有别的请求进来）
    for (let i = 0; i < 12; i++) {
      const code = String(1000 + Math.floor(Math.random() * 9000));
      if (await this.env.HJ_ROOM.get(this.env.HJ_ROOM.idFromName('hj-room-' + code)).init(o.uid, diff, 'vs', uid, ver)) {
        const r2 = this.sql.exec('SELECT v FROM kv WHERE k = ?', 'q').toArray()[0] as { v: string } | undefined; const q2 = r2 ? JSON.parse(r2.v) : { w: [], pair: {} };
        q2.pair[o.uid] = { code, t: Date.now() }; this.sql.exec('INSERT OR REPLACE INTO kv VALUES (?, ?)', 'q', JSON.stringify(q2)); return { code };
      }
    }
    return { error: 'busy' };
  }
  async cancel(uid: string) {
    const r = this.sql.exec('SELECT v FROM kv WHERE k = ?', 'q').toArray()[0] as { v: string } | undefined; if (!r) return;
    const q = JSON.parse(r.v); q.w = q.w.filter((e: { uid: string }) => e.uid !== uid); this.sql.exec('INSERT OR REPLACE INTO kv VALUES (?, ?)', 'q', JSON.stringify(q));
  }
  peerInfo(seat: number) { const st = this.st!; const uid = st.uids[seat]; if (!uid) return null; const nf = nameFor(parseInt(uid.slice(0, 8), 16)); const cn = st.cg && st.cg[seat]; return { uid, name: cn || nf.name, face: nf.face, pic: (cn && st.cgp && st.cgp[seat]) || '', on: this.sockOf(seat).length > 0, left: !!(st.left && st.left[seat]) }; }
  sockOf(seat: number) { return this.ctx.getWebSockets().filter(w => { const a = w.deserializeAttachment() as { seat: number } | null; return a && a.seat === seat; }); }
  send(seat: number, o: unknown) { const s = JSON.stringify(o); for (const w of this.sockOf(seat)) try { w.send(s); } catch (e) { } }
  async fetch(req: Request): Promise<Response> {
    const url = new URL(req.url); const uid = url.searchParams.get('uid') || '';
    const cgu = url.searchParams.get('cg') ? await cgVerify(url.searchParams.get('cg') || '', { gameId: this.env.CG_GAME_ID }) : null;   // CrazyGames 登录用户：验签后用平台用户名（不收客户端直接发的名字）；先验再读房间状态（验签要等网络）
    const st = this.load();
    const pair = new WebSocketPair(); const [client, server] = Object.values(pair);
    const fail = (why: string) => { server.accept(); server.send(JSON.stringify({ t: 'err', why })); server.close(1000, why); return new Response(null, { status: 101, webSocket: client }); };
    if (!UID.test(uid)) return fail('uid');
    if (!st || Date.now() - st.last > ROOM_IDLE) return fail('no-room');
    let seat = st.uids.indexOf(uid);
    if (seat < 0) { if (st.uids[1] === null) { st.uids[1] = uid; seat = 1; } else return fail('full'); }
    st.left[seat] = false; if (st.mode === 'vs' && st.vs) st.vs.off[seat] = 0;
    if (cgu) { if (!st.cg) st.cg = [null, null]; if (!st.cgp) st.cgp = [null, null]; st.cg[seat] = cgu.username; st.cgp[seat] = cgu.pic || null; }   // pic 已在 cgVerify 里筛过（https、≤ 512）
    for (const w of this.sockOf(seat)) { try { w.serializeAttachment(null); w.send(JSON.stringify({ t: 'err', why: 'replaced' })); w.close(1000, 'replaced'); } catch (e) { } }   // 同一个人开了新页面：旧的踢掉（发 err 让旧页面别自动重连回来抢）
    this.ctx.acceptWebSocket(server); server.serializeAttachment({ seat, uid });
    this.save();
    server.send(JSON.stringify({ t: 'hello', seat, code: url.searchParams.get('code') || '', diff: st.diff, round: st.round, peers: [this.peerInfo(0), this.peerInfo(1)], ...(st.mode === 'vs' ? { mode: 'vs', ver: st.ver || '' } : {}) }));
    this.send(1 - seat, { t: 'peer', seat, peer: this.peerInfo(seat) });
    if (st.mode === 'vs') {
      if (st.round > 0 && st.vs) { this.vsCheck(); server.send(JSON.stringify(this.vsResume(seat))); await this.arm(); }
      else if (st.uids[0] && st.uids[1] && this.sockOf(0).length && this.sockOf(1).length) await this.start();
    } else if (st.round > 0) server.send(JSON.stringify({ t: 'resume', seed: st.seed, diff: st.diff, round: st.round, snaps: st.snaps, gots: st.gots, cls: st.cls, pcls: st.pcls, gives: st.gives[seat], time: st.time, ended: st.ended }));
    else if (st.uids[0] && st.uids[1] && this.sockOf(0).length && this.sockOf(1).length) await this.start();
    return new Response(null, { status: 101, webSocket: client });
  }
  async start(diff?: number) {
    const st = this.st!; st.round++; st.seed = 1 + Math.floor(Math.random() * 2e9); if (diff !== undefined) st.diff = diff;
    st.snaps = [null, null]; st.gots = [[], []]; st.cls = [0, 0]; st.pcls = [0, 0]; st.gives = [[], []]; st.time = 0; st.ended = false;
    if (st.mode === 'vs') {   // 对战：服务器定开局时刻（3 秒倒计时后），两边按服务器时间同时开始
      const now = Date.now(); st.vs = { at: now + VS_COUNTDOWN * 1000, prog: [null, null], cs: [null, null], atks: [[], []], off: [0, 0], win: null, why: '' }; this.save();
      for (const s of [0, 1]) this.send(s, { t: 'start', seed: st.seed, diff: st.diff, round: st.round, at: st.vs.at, now, secs: this.vsCfg().secs });
      await this.arm(); return;
    }
    this.save();
    for (const s of [0, 1]) this.send(s, { t: 'start', seed: st.seed, diff: st.diff, round: st.round });
  }
  async webSocketMessage(ws: WebSocket, data: string | ArrayBuffer) {
    if (typeof data !== 'string' || data.length > MSG_MAX) return;
    const a = ws.deserializeAttachment() as { seat: number } | null; if (!a) return;
    const st = this.load(); if (!st) return;
    let o: any; try { o = JSON.parse(data); } catch (e) { return; }
    const seat = a.seat, peer = 1 - seat;
    if (st.mode === 'vs' && o.t === 'm' && o.m && typeof o.m.t === 'string') { if (o.m.r === st.round && st.round > 0) { this.vsMsg(seat, o.m); if (st.ended) await this.arm(); } return; }
    if (o.t === 'm' && o.m && typeof o.m.t === 'string') {
      const m = o.m;
      if (m.r !== st.round || st.round <= 0) return;   // 上一局路上的消息：不存不转发
      if (m.t === 'act') {
        if (!Array.isArray(m.snap) || m.snap.length > 24) return;
        st.snaps[seat] = m.snap;
        if (Array.isArray(m.got)) { st.gots[seat] = m.got.filter((x: unknown) => typeof x === 'number').slice(-40); st.gives[seat] = st.gives[seat].filter(g => st.gots[seat].indexOf(g.id) < 0); }   // 我确认收到的送货：从「待我收」里删
        if (typeof m.cl === 'number') st.cls[seat] = m.cl; if (typeof m.pcl === 'number') st.pcls[seat] = m.pcl;
        if (m.give) {
          const g = m.give, I = (x: unknown, a: number, b: number) => typeof x === 'number' && Number.isInteger(x) && x >= a && x <= b;
          if (!(typeof g.id === 'number' && I(g.fc, 0, 63) && I(g.fs, 0, 2) && I(g.tc, 0, 63) && I(g.ts, 0, 2) && I(g.kind, 0, 200))) return;   // 只收 6 个整数，别的字段丢掉
          const clean = { id: g.id, fc: g.fc, fs: g.fs, tc: g.tc, ts: g.ts, kind: g.kind }; m.give = clean;
          if (!st.gives[peer].some(x => x.id === clean.id)) { st.gives[peer].push(clean); if (st.gives[peer].length > 60) st.gives[peer].shift(); }
        }
        if (seat === 0 && typeof m.time === 'number') st.time = m.time;
        this.save();
      } else if (m.t === 'time') { if (seat === 0 && typeof m.v === 'number') { st.time = m.v; this.save(); } }
      else if (m.t === 'end') { st.ended = true; this.save(); }
      if (['act', 'want', 'emo', 'time', 'end'].indexOf(m.t) >= 0) this.send(peer, { t: 'relay', m });
    } else if (o.t === 'again') { if (st.uids[0] && st.uids[1] && (st.ended || st.round === 0)) await this.start(seat === 0 && typeof o.diff === 'number' ? Math.max(0, Math.min(2, o.diff | 0)) : undefined); }   // 这局结束了才开新局（不会把对方正在玩的局重开）
    else if (o.t === 'leave') { if (st.mode === 'vs' && st.vs && !st.ended && st.round > 0) this.vsEnd(peer, 'leave'); st.left[seat] = true; this.save(); ws.serializeAttachment(null); this.send(peer, { t: 'peer', seat, peer: { ...this.peerInfo(seat), on: false, left: true } }); try { ws.close(1000, 'leave'); } catch (e) { } }
  }
  async webSocketClose(ws: WebSocket) { const a = ws.deserializeAttachment() as { seat: number } | null; const st = this.load(); if (!a || !st) return;
    if (st.mode === 'vs' && st.vs && !st.ended && st.round > 0 && !this.sockOf(a.seat).some(w => w !== ws)) { st.vs.off[a.seat] = Date.now(); this.save(); await this.arm(); }   // 对战掉线：30 秒内回来接着打，否则判负
    this.save(); this.send(1 - a.seat, { t: 'peer', seat: a.seat, peer: { ...this.peerInfo(a.seat), on: this.sockOf(a.seat).some(w => w !== ws) } }); }
  async webSocketError(ws: WebSocket) { await this.webSocketClose(ws); }
}

// ---------------- 异步对战 + 战力（v9，2026-11-27） ----------------
// 全服一个 Durable Object（hj-league）：存每人 对战分 / 进度 / 推关成绩（每关最好用时，服务器重放过）/ 对手 / 被挑战记录 / 每日一图名次分 / 周结算。
// 人少时一个对象够用（几千人内）；人多了再按 uid 分片。机器人对手的用时生成时就存进 offer，提交时照存的比。
// 数值全在 Pvp.ts（和客户端同一份）。每次请求先 tick()：换天把昨天（往前最多 7 天）的每日一图名次折成名次分；换周按战力结算、对战分拉回一半。
const LT = LEVELS as unknown as { max: number; lv: Record<string, LvData> };
const PVP_MAX_DAY = PVP_FREE + PVP_AD, PVP_WALL_SLACK = 20;
interface PRow { uid: string; rating: number; best: number; vbest: number; streak: number; lastDay: number; power: number; bwk: number | null; dsum: number; tier: number; week: number; created: number; bestAt: number | null }
interface OffRow { day: number; refresh: number; battles: number; fought: string[]; lvs?: number[]; offers: Offer[]; last?: { key: string; state: string; delta: number } }
export class HjLeague extends DurableObject<Env> {
  sql: SqlStorage;
  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env); this.sql = ctx.storage.sql;
    this.sql.exec('CREATE TABLE IF NOT EXISTS p (uid TEXT PRIMARY KEY, rating INTEGER, best INTEGER, vbest INTEGER, streak INTEGER, lastDay INTEGER, power INTEGER, dsum INTEGER, tier INTEGER, week INTEGER, created INTEGER)');
    this.sql.exec('CREATE INDEX IF NOT EXISTS p_rating ON p (rating)');
    this.sql.exec('CREATE INDEX IF NOT EXISTS p_power ON p (week, power)');
    // v22 关卡进度榜：bestAt = 最高关是什么时候到的（同关先到在前）；老数据没有这列 → 补列，空值按 created 算
    try { this.sql.exec('ALTER TABLE p ADD COLUMN bestAt INTEGER'); } catch (e) { }
    /* 12-18 战力只加不减：power = 这周对战赢来的分，bwk = 这分属于哪一周（本周打过对战才上榜）；老数据没有这列 → 补列 */
    try { this.sql.exec('ALTER TABLE p ADD COLUMN bwk INTEGER'); } catch (e) { }
    this.sql.exec('CREATE INDEX IF NOT EXISTS p_bwk ON p (bwk, power)');
    this.sql.exec('CREATE INDEX IF NOT EXISTS p_best ON p (best)');
    this.sql.exec('CREATE TABLE IF NOT EXISTS rec (uid TEXT, n INTEGER, secs REAL, at INTEGER, PRIMARY KEY (uid, n))');
    this.sql.exec('CREATE TABLE IF NOT EXISTS off (uid TEXT PRIMARY KEY, v TEXT)');
    this.sql.exec('CREATE TABLE IF NOT EXISTS def (uid TEXT, day INTEGER, n INTEGER, loss INTEGER, delta INTEGER, PRIMARY KEY (uid, day))');
    this.sql.exec('CREATE TABLE IF NOT EXISTS dp (uid TEXT, day INTEGER, pts INTEGER, PRIMARY KEY (uid, day))');
    this.sql.exec('CREATE TABLE IF NOT EXISTS st (week INTEGER, uid TEXT, rank INTEGER, total INTEGER, coins INTEGER, tier INTEGER, PRIMARY KEY (week, uid))');
    this.sql.exec('CREATE TABLE IF NOT EXISTS ipu (ip TEXT, day INTEGER, uid TEXT, PRIMARY KEY (ip, day, uid))');
    this.sql.exec('CREATE TABLE IF NOT EXISTS kv (k TEXT PRIMARY KEY, v INTEGER)');
    this.sql.exec('CREATE TABLE IF NOT EXISTS cgn (uid TEXT PRIMARY KEY, name TEXT, at INTEGER)');   // CrazyGames 平台用户名（验过签才写，worker.cgName）：出榜 / 对手单有就用它
    if (env.HJ_BOTS_OFF !== '1') { try { this.bots = new BotStore(this.sql, f => ctx.storage.transactionSync(f), POOLS as unknown as Pools, nameFor); } catch (e) { this.bots = null; } }
  }
  // ---- 固定机器人（hj_bot* 表）：没有就生成第一批，每天推进一次。cron（scheduled）和每个联赛请求都会叫它；今天算过了只比一个内存数字 ----
  bots: BotStore | null = null;
  private botDone = -1; private botRun: Promise<string> | null = null; private botFailAt = 0;
  botsTick(): Promise<string> {
    const b = this.bots; if (!b) return Promise.resolve('off');
    const today = this.today();
    if (this.botDone >= today) return Promise.resolve('skip ' + this.botDone);
    if (this.botRun) return this.botRun;   // 正在跑：等同一个（同一天不会跑两次）
    if (this.botFailAt && Date.now() - this.botFailAt < 600e3) return Promise.resolve('backoff');   // 出错后 10 分钟内不重试（不拖慢每个请求）
    this.botRun = (async () => {
      try {
        const n = b.seed(today, this.now()); const rl = b.relookAll(); let m = await b.run(today, this.botDeps());
        if (rl) m = 'relook ' + rl + ' / ' + m;
        if (n) m = 'seed ' + n + ' day' + today + ' / ' + m;
        this.botDone = b.botDay(); this.botFailAt = 0;
        if (!m.startsWith('skip')) console.log('hj-bots ' + m);
        return m;
      } catch (e) { this.botFailAt = Date.now(); console.log('hj-bots fail ' + String(e).slice(0, 200)); return 'fail ' + String(e).slice(0, 200); }
      finally { this.botRun = null; }
    })();
    return this.botRun;
  }
  botDeps() {
    return {
      realDaily: async (d: number) => { try { return await this.env.HJ_DAILY.get(this.env.HJ_DAILY.idFromName('hj-daily-' + d)).all(); } catch (e) { return null; } },
      realWeekPowers: (w: number) => this.weekPowers(w), realActive: () => this.activeCount(),
      steps: (d: number) => T.days[String(d)] ? T.days[String(d)].steps : null,
    };
  }
  /** RPC：某天打了每日挑战的机器人（worker 合并每日榜用）；null = 没有机器人 / 关了 */
  async botDaily(day: number, real?: number) { try { await this.botsTick(); return this.bots ? this.bots.dailyBots(day, real) : null; } catch (e) { return null; } }
  /** RPC：定时任务入口 */
  async botsCron() { return this.botsTick(); }
  /** RPC：核对用统计（/api/hj/bots/stat） */
  async botStat() { await this.botsTick(); return this.bots ? this.bots.stat(this.now()) : { off: true }; }
  /** RPC（只给本地 wrangler dev 测试）：手动推进到某天 */
  async botsRunDay(day: number) { const b = this.bots; if (!b) return 'off'; await this.botsTick(); const m = await b.run(day, this.botDeps()); this.botDone = b.botDay(); return m; }
  now() { const sh = this.kv('shift'); return Date.now() + (sh > 0 ? sh : 0); }
  today() { return dayOfMs(this.now()); }
  kv(k: string, v?: number): number { if (v !== undefined) { this.sql.exec('INSERT OR REPLACE INTO kv VALUES (?, ?)', k, v); return v; } const r = this.sql.exec('SELECT v FROM kv WHERE k = ?', k).toArray()[0] as { v: number } | undefined; return r ? r.v : -1; }
  /** 测试用：把服务器时间往后拨（只有 wrangler dev 本地才开，见 fetch 里的 hjtest 判断） */
  async testShift(ms: number) { this.kv('shift', (this.kv('shift') > 0 ? this.kv('shift') : 0) + ms); }
  /** RPC：记下 uid 的平台名（name 非空 = 验过签的新名字）并返回这个 uid 现在的平台名（没有 = ''） */
  cgName(uid: string, name = ''): string {
    if (name) { this.sql.exec('INSERT OR REPLACE INTO cgn VALUES (?, ?, ?)', uid, name, Date.now()); return name; }
    const r = this.sql.exec('SELECT name FROM cgn WHERE uid = ?', uid).toArray()[0] as { name: string } | undefined; return r ? r.name : '';
  }
  /** 真人给别人看的名字 / 头像号：有平台名用平台名，没有照旧按 uid 生成（头像号永远按 uid） */
  nameOf(uid: string): { name: string; face: number } { const nf = nameFor(parseInt(uid.slice(0, 8), 16)); const pn = this.cgName(uid); return pn ? { name: pn, face: nf.face } : nf; }
  pRow(uid: string): PRow | null { return (this.sql.exec('SELECT * FROM p WHERE uid = ?', uid).toArray()[0] as unknown as PRow) || null; }
  /** 本周战力（12-18）：上一周的分不算，换周即 0 */
  powerFor(p: PRow, today: number) { return p.bwk === weekOf(today) ? p.power : 0; }
  savePower(p: PRow, today: number) { void today; this.sql.exec('UPDATE p SET rating = ?, best = ?, vbest = ?, streak = ?, lastDay = ?, power = ?, dsum = ?, tier = ?, week = ?, bestAt = ?, bwk = ? WHERE uid = ?', p.rating, p.best, p.vbest, p.streak, p.lastDay, p.power, p.dsum, p.tier, p.week, p.bestAt ?? null, p.bwk ?? null, p.uid); }
  /** 取 / 建玩家；ip 限新号：同一 IP 每天最多 8 个新 uid */
  player(uid: string, ip: string, create: boolean): PRow | 'ip-limit' | null {
    const p = this.pRow(uid); if (p || !create) return p;
    const day = this.today();
    if (ip) { const n = (this.sql.exec('SELECT COUNT(*) AS c FROM ipu WHERE ip = ? AND day = ?', ip, day).one() as { c: number }).c; if (n >= 8) return 'ip-limit'; this.sql.exec('INSERT OR IGNORE INTO ipu VALUES (?, ?, ?)', ip, day, uid); }
    const dsum = this.dsumOf(uid, day);
    this.sql.exec('INSERT INTO p (uid, rating, best, vbest, streak, lastDay, power, dsum, tier, week, created) VALUES (?, ?, 0, 0, 0, -9, 0, ?, 0, ?, ?)', uid, ELO0, dsum, weekOf(day), this.now());   // v22：写明列名（加了 bestAt 列，按位置插会报列数不对）
    const q = this.pRow(uid)!; this.savePower(q, day); return q;
  }
  dsumOf(uid: string, today: number) { return (this.sql.exec('SELECT COALESCE(SUM(pts), 0) AS s FROM dp WHERE uid = ? AND day >= ? AND day < ?', uid, today - 7, today).one() as { s: number }).s; }
  /** 换天 / 换周的维护（懒执行：每个请求先跑一次） */
  async tick() {
    try { await this.botsTick(); } catch (e) { }   // 先推进机器人（今天的每日成绩 / 周快照要先有，下面结算才读得到）
    const today = this.today();
    let done = this.kv('dayDone'); if (done < 0) done = this.kv('dayDone', today - 1);
    if (done < today - 1) {
      let upTo = today - 1;
      for (let d = Math.max(done + 1, today - 7); d <= today - 1; d++) if (!(await this.finalizeDaily(d))) { upTo = d - 1; break; }   // 拉不到那天的榜：下次再算，不跳过
      this.kv('dayDone', Math.max(done, upTo));
      for (const p of this.sql.exec('SELECT * FROM p').toArray() as unknown as PRow[]) { p.dsum = this.dsumOf(p.uid, today); this.savePower(p, today); }
      this.sql.exec('DELETE FROM ipu WHERE day < ?', today - 1); this.sql.exec('DELETE FROM def WHERE day < ?', today - 8); this.sql.exec('DELETE FROM dp WHERE day < ?', today - 9);
    }
    const wk = weekOf(today); let wd = this.kv('weekDone'); if (wd < 0) wd = this.kv('weekDone', wk - 1);
    if (wd < wk - 1 && await this.settleWeek(wk - 1, today)) this.kv('weekDone', wk - 1);   // 拉不到机器人战力：下次再结算，不跳过
  }
  async finalizeDaily(d: number): Promise<boolean> {
    const data = T.days[String(d)]; if (!data) return true;
    let rows: { uid: string; secs: number; at: number }[] = [];
    try { rows = await this.env.HJ_DAILY.get(this.env.HJ_DAILY.idFromName('hj-daily-' + d)).all(); } catch (e) { return false; }
    let bl: { secs: number }[] = [];
    try { bl = this.bots ? this.bots.dailySecs(d, rows.length) : []; } catch (e) { return false; }   // 那天打了每日挑战的固定机器人（全天）
    const total = rows.length + bl.length;
    rows.forEach(r => {
      const faster = rows.filter(o => o.secs < r.secs || (o.secs === r.secs && o.at < r.at)).length;
      const rank = 1 + faster + bl.filter(b => b.secs < r.secs).length;
      this.sql.exec('INSERT OR REPLACE INTO dp VALUES (?, ?, ?)', r.uid, d, dailyPts(rank, total));
    });
    return true;
  }
  async settleWeek(w: number, today: number): Promise<boolean> {
    const ps = (this.sql.exec('SELECT * FROM p WHERE bwk = ? ORDER BY power DESC', w).toArray() as unknown as PRow[]);
    let bl: number[] = [];
    try { bl = this.bots ? this.bots.weekPowers(w, ps.length) : []; } catch (e) { return false; }   // 那周打过对战的固定机器人周末战力
    const total = ps.length + bl.length;
    ps.forEach(p => {
      const rank = 1 + ps.filter(o => o.power > p.power).length + bl.filter(b => b > p.power).length;
      const tier = tierOf(rank, total);
      this.sql.exec('INSERT OR REPLACE INTO st VALUES (?, ?, ?, ?, ?, ?)', w, p.uid, rank, total, weekStars(rank, total), tier);   /* st.coins 列存的是星星数（表结构不动） */
      p.tier = tier;
    });
    for (const p of this.sql.exec('SELECT * FROM p').toArray() as unknown as PRow[]) {
      const s = ps.find(o => o.uid === p.uid); p.tier = s ? s.tier : 0;   // 上周没参加：段位清零
      p.rating = pullBack(p.rating); this.savePower(p, today);
    }
    this.sql.exec('DELETE FROM st WHERE week < ?', w - 4);
    return true;
  }
  claimBest(p: PRow, claim: number) { if (Number.isInteger(claim) && claim > p.best) this.setBest(p, Math.min(claim, p.vbest + 20, 100000)); }
  /** 最高关只升不降；升了记到达时间（关卡榜同关先到在前） */
  setBest(p: PRow, v: number) { if (v > p.best) { p.best = v; p.bestAt = this.now(); } }
  offRow(uid: string, today: number): OffRow {
    const r = this.sql.exec('SELECT v FROM off WHERE uid = ?', uid).toArray()[0] as { v: string } | undefined;
    let o: OffRow = r ? JSON.parse(r.v) : { day: today, refresh: 0, battles: 0, fought: [], offers: [] };
    if (o.day !== today) o = { day: today, refresh: 0, battles: 0, fought: [], offers: o.offers, last: o.last };
    return o;
  }
  saveOff(uid: string, o: OffRow) { this.sql.exec('INSERT OR REPLACE INTO off VALUES (?, ?)', uid, JSON.stringify(o)); }
  /** 刷 3 个对手：略低 / 持平 / 略高（按对战分）；先找真人（有我能打的关），没有就机器人 */
  async genOffers(p: PRow, o: OffRow, today: number) {
    const r = prng(hash2(this.now() & 0x7fffffff, p.rating)); const tg = targets(p.rating, r);
    const myB = Math.max(PVP_UNLOCK, p.best);
    const levels = Object.keys(LT.lv).map(Number).filter(n => eligible(n, LT.lv[n], myB));
    /* 12-18 关卡不重复：今天打过的关不再出（一批 3 张卡打完一张就整批重刷，所以同一批里关卡相同没关系；排除同批会把只有一条记录的真人对手挤掉）；从「我能打的全部关」里挑（原来只挑最近约 14 关，8 场里约 92% 会碰到重复）。全挑完了才允许重复 */
    const usedLv = new Set<number>(o.lvs || []);
    const freshLv = () => { const a = levels.filter(n => !usedLv.has(n)); return a.length ? a : levels; };
    const used = new Set<string>([p.uid, ...o.fought]); const offers: Offer[] = [];
    for (let i = 0; i < 3; i++) {
      let off: Offer | null = null;
      const cands = this.sql.exec('SELECT * FROM p WHERE rating >= ? AND rating <= ? AND uid != ? ORDER BY RANDOM() LIMIT 12', p.rating + RANGES[i][0], p.rating + RANGES[i][1], p.uid).toArray() as unknown as PRow[];
      for (const c of cands) {
        if (used.has(c.uid)) continue;
        let bestN = 0, bestK = 1e9, bestS = 0;
        for (const rr of this.sql.exec('SELECT n, secs FROM rec WHERE uid = ?', c.uid).toArray() as { n: number; secs: number }[]) {
          const d = LT.lv[rr.n]; if (!eligible(rr.n, d, myB) || usedLv.has(rr.n)) continue; const k = rr.secs / d.steps;
          if (k < bestK || (k === bestK && rr.n > bestN)) { bestK = k; bestN = rr.n; bestS = rr.secs; }
        }
        if (!bestN) continue;
        const nf = this.nameOf(c.uid); const wl = winLose(p.rating, c.rating);
        off = { key: Math.floor(r() * 2 ** 31).toString(36), id: c.uid, name: nf.name, face: nf.face, rating: c.rating, power: this.powerFor(c, today), n: bestN, secs: bestS, win: wl.win, lose: wl.lose, bot: false, state: '', at: 0 };
        used.add(c.uid); break;
      }
      if (!off && levels.length) {   // 固定机器人：对战分最接近目标的几个里挑一个；用时按「这个人 × 这一关」固定（同一个人同一关永远同一个成绩）
        let b: ReturnType<BotStore['pickOpp']> = null; try { if (this.bots) b = this.bots.pickOpp(this.now(), tg[i], used, Math.floor(r() * 2 ** 31)); } catch (e) { }
        if (b) {
          const pl = freshLv(), lv2 = pl.filter(n => n <= b!.best), n = (lv2.length ? lv2 : pl)[Math.floor(r() * (lv2.length || pl.length))]; const wl = winLose(p.rating, b.rating);
          off = { key: Math.floor(r() * 2 ** 31).toString(36), id: 'b' + b.id, name: b.name, face: b.face, av: b.av, fr: b.fr, rating: b.rating, power: b.power, n, secs: botSecs(hash2(b.id, n), LT.lv[n].steps, b.rating), win: wl.win, lose: wl.lose, bot: true, state: '', at: 0 };
          used.add(off.id);
        }
      }
      if (!off && levels.length) {   // 没有机器人（关了 / 读失败）：退回旧的种子机器人
        const pl = freshLv(), seed = Math.floor(r() * 2 ** 31), rating = tg[i], n = pl[Math.floor(r() * pl.length)];
        const nf = nameFor(seed); const wl = winLose(p.rating, rating); const br = prng(seed);
        off = { key: Math.floor(r() * 2 ** 31).toString(36), id: 'b' + seed, name: nf.name, face: nf.face, rating, power: Math.round(br() * 200), n, secs: botSecs(seed, LT.lv[n].steps, rating), win: wl.win, lose: wl.lose, bot: true, state: '', at: 0 };
      }
      if (off) offers.push(off);
    }
    o.offers = offers;
  }
  /** 开打后一直没交（关页面 / 断网）：超过对手用时 + 3 分钟算输 */
  expire(p: PRow, o: OffRow, today: number) {
    let ch = false;
    o.offers.forEach((f, i) => { if (f.state === 'go' && this.now() - f.at > (f.secs + 180) * 1000) { this.resolve(p, o, i, 0, today); ch = true; } });
    return ch;
  }
  /** 出结果：score 1 赢 / 0 输 / 0.5 平；返回我这边的加减 */
  resolve(p: PRow, o: OffRow, slot: number, score: number, today: number, counted = false): number {   // counted 原来给连续挑战天数用（12-18 删了加成，留参数不改调用处）
    const f = o.offers[slot];
    const d = score === 1 ? f.win : score === 0 ? f.lose : eloDelta(p.rating, f.rating, 0.5);   /* 隐藏实力分的加减（有加有减，只用来配对手） */
    const gain = gainOf(score, f.win), wk = weekOf(today);   /* 12-18：战力只加不减，赢才加 */
    f.state = score > 0 ? 'win' : 'lose'; f.delta = gain;   // 平局也记 'win'（只表示出过结果；结果看 delta = 加了多少战力）
    o.last = { key: f.key, state: score === 1 ? 'win' : score === 0.5 ? 'draw' : 'lose', delta: gain };
    p.rating = Math.max(100, p.rating + d);
    if (p.bwk !== wk) { p.bwk = wk; p.power = 0; }
    p.power += gain; p.lastDay = today; p.week = wk; void counted;
    this.savePower(p, today);
    if (!f.bot) {
      const q = this.pRow(f.id);
      if (q) {
        const dr = (this.sql.exec('SELECT * FROM def WHERE uid = ? AND day = ?', q.uid, today).toArray()[0] as { n: number; loss: number; delta: number } | undefined) || { n: 0, loss: 0, delta: 0 };
        let od = -d; if (od < 0) od = -Math.min(-od, Math.max(0, PASSIVE_CAP - dr.loss));   // 被动掉分每天最多 50
        q.rating = Math.max(100, q.rating + od); this.savePower(q, today);   /* 被挑战只动隐藏实力分，不动战力（12-18） */
        this.sql.exec('INSERT OR REPLACE INTO def VALUES (?, ?, ?, ?, ?)', q.uid, today, dr.n + 1, dr.loss + (od < 0 ? -od : 0), dr.delta + od);
      }
    }
    o.fought.push(f.id); (o.lvs = o.lvs || []).push(f.n);
    return gain;
  }
  boardOf(p: PRow, today: number): League['board'] {
    const wk = weekOf(today);
    const total = (this.sql.exec('SELECT COUNT(*) AS c FROM p WHERE bwk = ?', wk).one() as { c: number }).c;
    const top = (this.sql.exec('SELECT uid, power, tier FROM p WHERE bwk = ? ORDER BY power DESC LIMIT 50', wk).toArray() as { uid: string; power: number; tier: number }[])
      .map(r => { const nf = this.nameOf(r.uid); return r.uid === p.uid ? { name: nf.name, face: nf.face, power: r.power, tier: r.tier, you: true } : { name: nf.name, face: nf.face, power: r.power, tier: r.tier }; });
    const me = this.powerFor(p, today);
    const ahead = (this.sql.exec('SELECT COUNT(*) AS c FROM p WHERE bwk = ? AND power > ? AND uid != ?', wk, me, p.uid).one() as { c: number }).c;
    const bd: League['board'] = { top, total, ahead, me, youIn: p.bwk === wk };
    try { const b = this.bots && this.bots.powBots(this.now(), total); if (b) bd.mg = mergePowerSrv(bd, b); } catch (e) { }   // 本周战力榜合并机器人（me / refresh / submit / forfeit 都走这里）
    return bd;
  }
  out(p: PRow, o: OffRow, today: number, extra: Record<string, unknown> = {}): League & Record<string, unknown> {
    const wk = weekOf(today);
    const s = this.sql.exec('SELECT * FROM st WHERE week = ? AND uid = ?', wk - 1, p.uid).toArray()[0] as { week: number; rank: number; total: number; coins: number; tier: number } | undefined;
    return { rating: p.rating, best: p.best, power: this.powerFor(p, today), today: o.battles, refreshLeft: Math.max(0, PVP_REFRESH - o.refresh),
      offers: o.offers, board: this.boardOf(p, today),
      settle: s ? { week: s.week, rank: s.rank, total: s.total, stars: s.coins, coins: s.coins, tier: s.tier } as any : null,   /* coins：给还没更新的旧客户端（线上 v41 / CrazyGames v51 读 settle.coins），新旧都上线后可删 */ tier: p.tier, day: today, vbest: p.vbest, ...extra };
  }
  // ---- 接口 ----
  /** v22 关卡进度榜：只读为主，不建玩家行（me 建行会把人算进本周战力榜、占 IP 新号名额）；已有行就顺便按 claimBest 规则更新最高关。
   *  ahead 按「我本机的最高关」算（我看到的名次和我那行显示的关数一致）；别人看到的我 = 服务器认的 best（已验证关 + 20 以内） */
  async lvboard(uid: string, claim: number): Promise<LvBoard> {
    const p = uid ? this.pRow(uid) : null;
    if (p) { const ob = p.best; this.claimBest(p, claim); if (p.best !== ob) this.savePower(p, this.today()); }
    const myB = Math.max(Math.max(0, Math.min(100000, claim | 0)), p ? p.best : 0);
    const myAt = p && p.best === myB ? (p.bestAt ?? p.created) : 1e15;   // 服务器还没记到这关：同关的真人都算先到
    const cnt = (q: string, ...a: unknown[]) => (this.sql.exec(q, ...a).one() as { c: number }).c;
    const total = cnt('SELECT COUNT(*) AS c FROM p WHERE best > 0');
    const others = cnt('SELECT COUNT(*) AS c FROM p WHERE best > 0 AND uid != ?', uid);
    const ahead = myB > 0 ? cnt('SELECT COUNT(*) AS c FROM p WHERE uid != ? AND (best > ? OR (best = ? AND COALESCE(bestAt, created) < ?))', uid, myB, myB, myAt) : others;
    const top = (this.sql.exec('SELECT uid, best, COALESCE(bestAt, created) AS at FROM p WHERE best > 0 ORDER BY best DESC, COALESCE(bestAt, created) ASC, uid LIMIT 50').toArray() as { uid: string; best: number; at: number }[])
      .map(r => { const nf = this.nameOf(r.uid); return r.uid === uid ? { name: nf.name, face: nf.face, best: r.best, at: r.at, you: true } : { name: nf.name, face: nf.face, best: r.best, at: r.at }; });
    const out: LvBoard & { mg?: unknown } = { top, total, others, ahead, me: p ? p.best : 0, myB, myAt };   // myB / myAt / at：服务器合并机器人时算同关先后
    try { await this.botsTick(); const b = this.bots && this.bots.lvBots(this.now(), total); if (b) out.mg = mergeLevelSrv(out, b); } catch (e) { }
    return out;
  }
  /** 定时任务用：某周真人的战力（排机器人段位）、近两周活跃的真人数（真人多了机器人退场） */
  weekPowers(w: number): number[] { return (this.sql.exec('SELECT power FROM p WHERE bwk = ?', w).toArray() as { power: number }[]).map(r => r.power); }
  activeCount(): number { return (this.sql.exec('SELECT COUNT(*) AS c FROM p WHERE week >= ?', weekOf(this.today()) - 1).one() as { c: number }).c; }
  async me(uid: string, claim: number, ip: string) {
    await this.tick(); const today = this.today();
    const p = this.player(uid, ip, true); if (p === 'ip-limit' || !p) return { error: 'ip-limit' };
    this.claimBest(p, claim); p.week = weekOf(today); this.savePower(p, today);
    const o = this.offRow(uid, today); this.expire(p, o, today);
    if (!o.offers.length || o.offers.every(f => f.state === 'win' || f.state === 'lose')) await this.genOffers(p, o, today);
    this.saveOff(uid, o); return this.out(p, o, today);
  }
  async rec(uid: string, n: number, secs: number, moves: unknown, claim: number, ip: string) {
    await this.tick(); const today = this.today();
    const d = LT.lv[n]; if (!d) return { error: 'no-level' };
    const why = verifyRun(d, moves, secs, Math.max(240, d.steps * 6 + 60)); if (why) return { error: 'verify', why };
    const p = this.player(uid, ip, true); if (p === 'ip-limit' || !p) return { error: 'ip-limit' };
    const s = Math.round(secs * 10) / 10;
    const old = this.sql.exec('SELECT secs FROM rec WHERE uid = ? AND n = ?', uid, n).toArray()[0] as { secs: number } | undefined;
    if (!old || s < old.secs) this.sql.exec('INSERT OR REPLACE INTO rec VALUES (?, ?, ?, ?)', uid, n, s, this.now());
    p.vbest = Math.max(p.vbest, n); this.setBest(p, n); this.claimBest(p, claim); p.week = weekOf(today); this.savePower(p, today);
    return { ok: true, best: p.best, power: p.power };
  }
  async refresh(uid: string) {
    await this.tick(); const today = this.today();
    const p = this.pRow(uid); if (!p) return { error: 'no-player' };
    const o = this.offRow(uid, today); if (this.expire(p, o, today)) this.saveOff(uid, o);   // 超时判输已写进分数：提前返回前也要存，否则下次再判一次
    if (o.offers.some(f => f.state === 'go')) return { error: 'busy' };
    if (o.refresh >= PVP_REFRESH) return { error: 'refresh-limit' };
    o.refresh++; await this.genOffers(p, o, today); this.saveOff(uid, o); return this.out(p, o, today);
  }
  async start(uid: string, slot: number, key: string) {
    await this.tick(); const today = this.today();
    const p = this.pRow(uid); if (!p) return { error: 'no-player' };
    const o = this.offRow(uid, today); if (this.expire(p, o, today)) { await this.genOffers(p, o, today); this.saveOff(uid, o); }
    const f = o.offers[slot]; if (!f || f.state || f.key !== key) return { error: 'slot' };   // 客户端的对手单过期了（多标签页 / 校验失败后换了一批）
    if (o.offers.some(x => x.state === 'go')) return { error: 'busy' };
    if (o.battles >= PVP_MAX_DAY) return { error: 'limit' };
    o.battles++; f.state = 'go'; f.at = this.now(); this.saveOff(uid, o);
    return { ok: true, n: f.n, secs: f.secs, key: f.key, today: o.battles };
  }
  /** 打完：用时 < 对手 → 重放验证后算赢；= 平；> 输。forfeit = 主动退出 / 超过对手用时 */
  async submit(uid: string, slot: number, key: string, secs: number, moves: unknown, forfeit: boolean, timeup = false) {   // timeup = 时间到（打完了，算连续天数）；forfeit 且非 timeup = 中途退出
    await this.tick(); const today = this.today();
    const p = this.pRow(uid); if (!p) return { error: 'no-player' };
    const o = this.offRow(uid, today);
    if (o.last && o.last.key === key) return { error: 'done', state: o.last.state, delta: o.last.delta };   // 已出结果（超时判输后才交上来 / 断网重交）
    const f = o.offers[slot]; if (!f || f.key !== key) return { error: 'slot' };
    if (f.state === 'win' || f.state === 'lose') return { error: 'done', state: f.state, delta: f.delta };   // 已出结果（比如超时判输后才交上来）
    if (f.state !== 'go') return { error: 'slot' };
    const oldPower = this.powerFor(p, today); let score = 0;
    if (!forfeit) {
      if (typeof secs !== 'number' || !isFinite(secs) || secs <= 0) return { error: 'secs' };
      const s = Math.round(secs * 10) / 10;
      if (s <= f.secs) {   // 赢 / 平都要重放验证（独立检查 2026-11-27：平局原来不验证，发对手用时就永远不输）
        const wall = (this.now() - f.at) / 1000;
        // 墙钟：用时不能比开打到现在还长；也不能短太多（对战不能暂停：切后台停表想棋 → 拒收。开场横幅 + 网络约 3–5 秒，给 PVP_WALL_SLACK）
        const why = s > wall + 3 ? 'wall' : wall - s > PVP_WALL_SLACK ? 'paused' : verifyRun(LT.lv[f.n], moves, s, f.secs);
        if (why) { const d = this.resolve(p, o, slot, 0, today); await this.genOffers(p, o, today); this.saveOff(uid, o); return this.out(p, o, today, { error: 'verify', why, delta: d }); }
        score = s < f.secs ? 1 : 0.5;
      } else score = 0;
    }
    const d = this.resolve(p, o, slot, score, today, !forfeit || timeup);
    const res = { result: score === 1 ? 'win' : score === 0.5 ? 'draw' : 'lose', delta: d, oldPower, power: this.powerFor(p, today), opp: { name: f.name, face: f.face, av: f.av, fr: f.fr, secs: f.secs, n: f.n } };
    await this.genOffers(p, o, today); this.saveOff(uid, o);
    return this.out(p, o, today, res);
  }
}

const stub = (env: Env, day: number) => env.HJ_DAILY.get(env.HJ_DAILY.idFromName('hj-daily-' + day));
// ---- 机器人合并（三个榜）：机器人库读不到就不加 mg，客户端照旧用本地生成的机器人（降级）----
const evStub = (env: Env) => env.HJ_DAILY.get(env.HJ_DAILY.idFromName('hj-ev'));   // 埋点存储（独立实例，和每日榜互不影响）
const league = (env: Env) => env.HJ_LEAGUE.get(env.HJ_LEAGUE.idFromName('hj-league'));
async function withDailyMg<T extends BoardOut>(env: Env, day: number, dob: T, secs: number): Promise<T> {
  try { const b = await league(env).botDaily(day, dob.total); if (b) (dob as any).mg = mergeDailySrv(dob, b, Date.now(), secs); } catch (e) { }
  return dob;
}

export default {
  async fetch(req: Request, env: Env): Promise<Response> {
    const url = new URL(req.url);
    if (!url.pathname.startsWith('/api/')) return new Response('Not found', { status: 404 });
    if (req.method === 'OPTIONS') return new Response(null, { status: 204, headers: CORS });
    try {
      if (url.pathname === '/api/ping') return json({ ok: true, day: dayNow(), table: [T.from, T.to] });
      if (url.pathname === '/api/hj/daily/board' && req.method === 'GET') {
        const day = +(url.searchParams.get('day') || dayNow()), uid = url.searchParams.get('uid') || '', secs = +(url.searchParams.get('secs') || 0);
        if (!Number.isInteger(day) || day < dayNow() - 7 || day > dayNow()) return json({ error: 'day' }, 400);
        if (uid && !UID.test(uid)) return json({ error: 'uid' }, 400);
        if (!(secs >= 0 && secs < 1e5)) return json({ error: 'secs' }, 400);
        return json(await withDailyMg(env, day, await stub(env, day).board(day, uid, secs), secs), 200, { 'cache-control': 'no-store' });
      }
      if (url.pathname === '/api/hj/daily/submit' && req.method === 'POST') {
        const len = +(req.headers.get('content-length') || 0); if (len > 65536) return json({ error: 'size' }, 413);
        const b = await req.json() as { day: number; uid: string; name: string; face: number; secs: number; moves: unknown; cg?: string };   // name / face 不用（服务器按 uid 或验过签的平台名算）
        const now = Date.now(), today = dayNow();
        // 当天的图；刚过 UTC 0 点 2 分钟内也收昨天的（最后一步和网络延迟）
        if (!(b.day === today || (b.day === today - 1 && now - today * 864e5 < 120e3))) return json({ error: 'day' }, 400);
        if (typeof b.uid !== 'string' || !UID.test(b.uid)) return json({ error: 'uid' }, 400);
        const data = T.days[String(b.day)]; if (!data) return json({ error: 'no-table' }, 503);
        const why = verify(data, b.moves, b.secs); if (why) return json({ error: 'verify', why }, 422);
        const nf = nameFor(parseInt(b.uid.slice(0, 8), 16));
        let pn = ''; try { pn = await league(env).cgName(b.uid, await cgName(b.cg, env.CG_GAME_ID)); } catch (e) { }   // CrazyGames 平台名：这次带了验过的 token 就记下；没带用以前记的（这天的榜存提交时的名字）
        const secs = Math.round(b.secs * 10) / 10;
        const r = await stub(env, b.day).submit(b.day, b.uid, pn || nf.name, nf.face, secs, req.headers.get('CF-Connecting-IP') || '');
        return 'error' in r ? json(r, 429) : json(await withDailyMg(env, b.day, r, 0));
      }
      // ---- 异步对战 + 战力（v9）----
      if (url.pathname.startsWith('/api/hj/pvp/')) {
        const L = env.HJ_LEAGUE.get(env.HJ_LEAGUE.idFromName('hj-league')); const ip = req.headers.get('CF-Connecting-IP') || '';
        const act = url.pathname.slice('/api/hj/pvp/'.length);
        const send0 = (r: any) => r && r.error ? json(r, r.error === 'ip-limit' ? 429 : r.error === 'verify' ? 422 : 400) : json(r, 200, { 'cache-control': 'no-store' });
        const send = async (r: any) => send0(r);   // 战力榜合并机器人在 HjLeague.boardOf 里做（me / refresh / submit / forfeit）
        /** 带了 CrazyGames token：验签后把平台名记进联赛表（只有验过的才记；没带 = 不动） */
        const cgKeep = async (uid: string, tok: unknown) => { const n = await cgName(tok, env.CG_GAME_ID); if (n) await L.cgName(uid, n); };
        if (act === 'me' && req.method === 'GET') {
          const uid = url.searchParams.get('uid') || ''; if (!UID.test(uid)) return json({ error: 'uid' }, 400);
          await cgKeep(uid, url.searchParams.get('cg'));
          return send(await L.me(uid, +(url.searchParams.get('best') || 0) | 0, ip));
        }
        if (act === 'lvboard' && req.method === 'GET') {   // v22 关卡进度榜：uid 可空（只看榜）
          const uid = url.searchParams.get('uid') || ''; if (uid && !UID.test(uid)) return json({ error: 'uid' }, 400);
          if (uid) await cgKeep(uid, url.searchParams.get('cg'));
          return send0(await L.lvboard(uid, +(url.searchParams.get('best') || 0) | 0));   // mg（合并机器人）在 HjLeague.lvboard 里加
        }
        if (req.method !== 'POST') return json({ error: 'method' }, 405);
        const len = +(req.headers.get('content-length') || 0); if (len > 65536) return json({ error: 'size' }, 413);
        const b = await req.json() as { uid: string; n: number; slot: number; key: string; secs: number; moves: unknown; best: number; ms: number; cg?: string };
        if (typeof b.uid !== 'string' || !UID.test(b.uid)) return json({ error: 'uid' }, 400);
        if (act === 'rec') await cgKeep(b.uid, b.cg);
        if (act === 'rec') { if (!Number.isInteger(b.n)) return json({ error: 'n' }, 400); return send(await L.rec(b.uid, b.n, b.secs, b.moves, +b.best | 0, ip)); }
        if (act === 'refresh') return send(await L.refresh(b.uid));
        if (act === 'start') return send(await L.start(b.uid, +b.slot | 0, String(b.key || '')));
        if (act === 'submit') return send(await L.submit(b.uid, +b.slot | 0, String(b.key || ''), b.secs, b.moves, false));
        if (act === 'forfeit') return send(await L.submit(b.uid, +b.slot | 0, String(b.key || ''), 0, null, true, !!b.timeup));
        if (act === 'testshift' && /^(localhost|127\.0\.0\.1)$/.test(url.hostname)) { await L.testShift(+b.ms || 0); return json({ ok: true }); }   // 只在本地 wrangler dev：拨时间测换天 / 换周
        return json({ error: 'not-found' }, 404);
      }
      if (url.pathname === '/api/hj/ev' && req.method === 'POST') {   // 埋点上报：一批最多 100 条、32KB
        const txt = await req.text(); if (txt.length > 32768) return json({ error: 'too-big' }, 413);
        let b: EvBatch; try { b = JSON.parse(txt); } catch (e) { return json({ error: 'bad-json' }, 400); }
        return json({ ok: true, n: await evStub(env).evAdd(b) });
      }
      if (url.pathname === '/api/hj/hold' && req.method === 'POST') {   // 持有清单快照：每人一份，新的盖旧的
        const txt = await req.text(); if (txt.length > 32768) return json({ error: 'too-big' }, 413);
        let b: HoldIn; try { b = JSON.parse(txt); } catch (e) { return json({ error: 'bad-json' }, 400); }
        return json({ ok: true, n: await evStub(env).holdPut(b) });
      }
      if (url.pathname === '/api/hj/ev/rewards' && req.method === 'GET') return json(REWARDS, 200, { 'cache-control': 'no-cache' });
      if (url.pathname === '/api/hj/ev/q' && req.method === 'GET') return json(await evStub(env).evQuery(url.searchParams.get('k') || 'summary', Object.fromEntries(url.searchParams)), 200, { 'cache-control': 'no-store' });
      if (url.pathname === '/api/hj/privacy' && req.method === 'GET') return new Response(PRIVACY, { headers: { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'max-age=3600' } });
      if (url.pathname === '/api/hj/ev/view' && req.method === 'GET') return new Response(EV_VIEW, { headers: { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' } });
      if (url.pathname === '/api/hj/bots/stat' && req.method === 'GET') return json(await league(env).botStat(), 200, { 'cache-control': 'no-store' });   // 核对：机器人数 / 批次 / 第一批生成日和指纹 / 算到哪天
      if (url.pathname === '/api/hj/bots/run' && req.method === 'POST' && /^(localhost|127\.0\.0\.1)$/.test(url.hostname)) {   // 只在本地 wrangler dev：手动跑某天的机器人更新（测试）
        const b = await req.json() as { day?: number }; return json({ msg: await league(env).botsRunDay(b.day || dayNow()) });
      }
      // ---- 合作好友房（v7）----
      if (url.pathname === '/api/hj/room/new' && req.method === 'POST') {
        const b = await req.json() as { uid: string; diff: number; mode?: string; ver?: string; secs?: number; drop?: number };
        if (typeof b.uid !== 'string' || !UID.test(b.uid)) return json({ error: 'uid' }, 400);
        const diff = Math.max(0, Math.min(2, +b.diff | 0)); const vs = b.mode === 'vs';
        const local = /^(localhost|127\.0\.0\.1)$/.test(url.hostname);   // 只在本地 wrangler dev：测试可以把对战时长 / 掉线判负时间调短
        const cfg = vs && local && (b.secs || b.drop) ? { secs: Math.max(3, +b.secs! || VS_SECS_BY[diff]), drop: Math.max(2, +b.drop! || VS_DROP) } : undefined;
        for (let i = 0; i < 12; i++) {
          const code = String(1000 + Math.floor(Math.random() * 9000));
          if (await env.HJ_ROOM.get(env.HJ_ROOM.idFromName('hj-room-' + code)).init(b.uid, diff, vs ? 'vs' : 'coop', '', String(b.ver || ''), cfg)) return json({ code });
        }
        return json({ error: 'busy' }, 503);
      }
      if ((url.pathname === '/api/hj/vs/match' || url.pathname === '/api/hj/vs/cancel') && req.method === 'POST') {   // 对战快速匹配：客户端每 2 秒问一次，8 秒没人就改打机器人
        const b = await req.json() as { uid: string; diff: number; ver: string };
        if (typeof b.uid !== 'string' || !UID.test(b.uid)) return json({ error: 'uid' }, 400);
        const M = env.HJ_ROOM.get(env.HJ_ROOM.idFromName('hj-vs-match'));
        if (url.pathname.endsWith('/cancel')) { await M.cancel(b.uid); return json({ ok: true }); }
        const r = await M.match(b.uid, Math.max(0, Math.min(2, +b.diff | 0)), String(b.ver || '').slice(0, 16));
        return r.error ? json(r, 503) : json(r, 200, { 'cache-control': 'no-store' });
      }
      if (url.pathname === '/api/hj/room/ws') {
        if (req.headers.get('Upgrade') !== 'websocket') return json({ error: 'upgrade' }, 426);
        const code = url.searchParams.get('code') || ''; if (!/^\d{4}$/.test(code)) return json({ error: 'code' }, 400);
        return env.HJ_ROOM.get(env.HJ_ROOM.idFromName('hj-room-' + code)).fetch(req);
      }
      return json({ error: 'not-found' }, 404);
    } catch (e) {
      return json({ error: 'server', msg: String(e).slice(0, 200) }, 500);
    }
  },
  /** 定时任务（wrangler.jsonc triggers.crons，每小时一次）：机器人没有就生成、状态推进到今天；今天算过了直接返回。没配上 cron 也行：联赛请求会兜底推进 */
  async scheduled(_ev: unknown, env: Env, ctx: { waitUntil(p: Promise<unknown>): void }) {
    ctx.waitUntil(league(env).botsCron().then(m => { if (!String(m).startsWith('skip')) console.log('hj-bots cron ' + m); }, e => console.log('hj-bots cron fail ' + String(e).slice(0, 200))));
  },
};
