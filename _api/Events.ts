// 埋点事件存储与查询（docs\埋点与数据.md）。存在 HjDaily 类的一个独立实例 'hj-ev' 里（和每日榜同一个类、不同存储；不用新绑定 / 迁移）。
// 只存匿名行为：随机 uid（客户端生成）、会话 id、事件类别 / 名字 / 关号 / 字段。不存 IP、不存昵称。
type Sql = { exec: (q: string, ...a: unknown[]) => { toArray(): unknown[]; one(): unknown } };
export interface EvIn { c: string; e: string; n?: number; d?: Record<string, unknown>; t: number }
export interface EvBatch { uid: string; sid: string; env: string; ver: string; evs: EvIn[] }
const KEEP_DAYS = 120;
// Cloudflare 免费层：整个账号 SQLite 每天写 10 万行（https://developers.cloudflare.com/durable-objects/platform/pricing ，和排行榜 / 对战共用，超了所有写入都失败）。
// 每条事件 = 1 行 + 1 个索引 ≈ 2 行写入；每天最多收 DAY_CAP 条（≈ 4 万行），超了当天不再收，保证排行榜不被埋点挤掉。上 CrazyGames 人多了改抽样或切 GameAnalytics。
const DAY_CAP = 20000;
const ok = (s: unknown, re: RegExp, max: number) => typeof s === 'string' && s.length <= max && re.test(s);

let purged = false;
export function evInit(sql: Sql) {
  sql.exec('CREATE TABLE IF NOT EXISTS ev (id INTEGER PRIMARY KEY AUTOINCREMENT, at INTEGER, ct INTEGER, uid TEXT, sid TEXT, env TEXT, ver TEXT, c TEXT, e TEXT, n INTEGER, d TEXT)');
  sql.exec('CREATE INDEX IF NOT EXISTS ev_uid ON ev (uid, id)');   // 只建一个索引：每多一个索引每条事件多算一行写入（查看页的统计查询数据量小，全表扫可以）
  sql.exec('CREATE TABLE IF NOT EXISTS evday (day INTEGER PRIMARY KEY, n INTEGER)');
  // 用户 12-05 19:36「localhost、局域网 IP 这些全都不要记，之前已经记过的都删掉」：预览（env=dev）和上线核对用的全 0 uid 一律清掉；每个实例醒来清一次（之后表里已没有，只是一次小扫描）
  if (!purged) { purged = true; sql.exec("DELETE FROM ev WHERE env = 'dev' OR (uid GLOB '0*' AND replace(uid, '0', '') = '') OR uid = '72bc5bb974ba5dc461c1'"); }   // 72bc… = 12-05 19:23 我在正式网址带 ?hjtest=1 测引导留下的
}
/** 收一批事件：字段不合格的整条丢掉（不让一条坏事件拖垮整批）。返回收下的条数 */
export function evAdd(sql: Sql, b: EvBatch): number {
  evInit(sql);
  if (!ok(b.uid, /^[0-9a-f]{16,32}$/, 32) || !ok(b.sid, /^[0-9a-z]{4,24}$/, 24)) return 0;
  const env = ok(b.env, /^[a-z]{1,12}$/, 12) ? b.env : '?', ver = ok(b.ver, /^[\w.\-]{1,24}$/, 24) ? b.ver : '?';
  if (env === 'dev') return 0;   // 预览（本机 / 局域网 IP）不收：新客户端已不发，这里挡住旧缓存的客户端
  const now = Date.now(), day = Math.floor(now / 864e5); let n = 0;
  const used = (sql.exec('SELECT n FROM evday WHERE day = ?', day).toArray()[0] as { n: number } | undefined)?.n || 0;
  if (used >= DAY_CAP) return 0;   // 今天收满了（回 ok + n=0，客户端照常清队列，不反复重发）
  for (const v of (Array.isArray(b.evs) ? b.evs : []).slice(0, 100)) {
    if (!v || !ok(v.c, /^(prog|design|ad|res)$/, 8) || !ok(v.e, /^[a-z0-9_:]{1,40}$/, 40)) continue;
    const d = v.d && typeof v.d === 'object' ? JSON.stringify(v.d).slice(0, 1000) : '';
    const lv = Number.isFinite(v.n) ? Math.floor(v.n as number) : null, ct = Number.isFinite(v.t) ? Math.floor(v.t) : now;
    sql.exec('INSERT INTO ev (at, ct, uid, sid, env, ver, c, e, n, d) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)', now, ct, b.uid, b.sid, env, ver, v.c, v.e, lv, d); n++;
  }
  if (n) sql.exec('INSERT INTO evday VALUES (?, ?) ON CONFLICT(day) DO UPDATE SET n = n + excluded.n', day, n);
  if (Math.random() < 0.01) sql.exec('DELETE FROM ev WHERE at < ?', now - KEEP_DAYS * 864e5);   // 偶尔清掉太老的
  return n;
}
/** 持有清单（用户 12-17）：每人一行、新的盖旧的。同一内容同一天不重写；每天最多收 HOLD_CAP 次（和排行榜共用免费写入额度） */
export interface HoldIn { uid: string; env: string; ver: string; have: string[]; use: string[] }
const HOLD_CAP = 8000, HOLD_KEEP = 365, HID = /^(fr|av|dc):[A-Za-z0-9_]{1,24}$/;
function holdInit(sql: Sql) { evInit(sql); sql.exec('CREATE TABLE IF NOT EXISTS hold (uid TEXT PRIMARY KEY, at INTEGER, env TEXT, ver TEXT, have TEXT, use TEXT) WITHOUT ROWID'); }
export function holdPut(sql: Sql, b: HoldIn): number {
  holdInit(sql); if (!ok(b.uid, /^[0-9a-f]{16,32}$/, 32) || !Array.isArray(b.have) || !Array.isArray(b.use)) return 0;
  const env = ok(b.env, /^[a-z]{1,12}$/, 12) ? b.env : '?', ver = ok(b.ver, /^[\w.\-]{1,24}$/, 24) ? b.ver : '?'; if (env === 'dev') return 0;
  const cl = (a: unknown[]) => JSON.stringify(Array.from(new Set(a.slice(0, 1000).filter(x => ok(x, HID, 30)))).sort()), have = cl(b.have), use = cl(b.use), now = Date.now(), day = Math.floor(now / 864e5);
  const old = sql.exec('SELECT at, have, use FROM hold WHERE uid = ?', b.uid).toArray()[0] as { at: number; have: string; use: string } | undefined;
  if (old && Math.floor(old.at / 864e5) === day && old.have === have && old.use === use) return 1;
  const k = -day, used = (sql.exec('SELECT n FROM evday WHERE day = ?', k).toArray()[0] as { n: number } | undefined)?.n || 0; if (used >= HOLD_CAP) return 0;   // evday 里用负的天数记快照次数
  sql.exec('INSERT INTO hold VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT(uid) DO UPDATE SET at = excluded.at, env = excluded.env, ver = excluded.ver, have = excluded.have, use = excluded.use', b.uid, now, env, ver, have, use);
  sql.exec('INSERT INTO evday VALUES (?, 1) ON CONFLICT(day) DO UPDATE SET n = n + 1', k);
  if (Math.random() < 0.01) sql.exec('DELETE FROM hold WHERE at < ?', now - HOLD_KEEP * 864e5);   // 一年没打开过的清掉
  return 1;
}
const rows = (sql: Sql, q: string, ...a: unknown[]) => sql.exec(q, ...a).toArray() as Record<string, unknown>[];
/** 查看页用的查询。envF = 'all' | 'dev' | 'live'…（dev = 本机 / 局域网预览，test = 正式测试网址，live = 外部平台） */
export function evQuery(sql: Sql, k: string, p: Record<string, string>): unknown {
  evInit(sql);
  const envF = p.env && p.env !== 'all' ? p.env : '';
  // ex = 要隐藏的 uid（逗号分隔；查看页「隐藏我的记录」用，用户 12-05 20:40）
  const ex = (p.ex || '').split(',').filter(u => /^[0-9a-f]{16,32}$/.test(u)).slice(0, 20);
  const W = (envF ? ' AND env = ?' : '') + (ex.length ? ' AND uid NOT IN (' + ex.map(() => '?').join(',') + ')' : ''), A: string[] = [...(envF ? [envF] : []), ...ex];
  const since = Date.now() - Math.max(1, Math.min(365, +(p.days || 30) || 30)) * 864e5;
  /* 每次游玩的实际时长：session_end 每切一次后台记一条、secs 是本次累计前台秒数 → 每个会话只取最大的那条（用户 2026-12-15：时长按前台实际时长算，不按首尾时间差，也不能把同一次的几条加起来） */
  const PS = "(SELECT uid, sid, MAX(json_extract(d, '$.secs')) AS secs FROM ev WHERE e = 'session_end' AND at >= ?" + W + ' GROUP BY uid, sid)';
  if (k === 'summary') {
    const tot = rows(sql, 'SELECT COUNT(*) AS evs, COUNT(DISTINCT uid) AS players, COUNT(DISTINCT sid) AS sessions FROM ev WHERE at >= ?' + W, since, ...A)[0];
    const days = rows(sql, "SELECT (at / 86400000) AS day, COUNT(DISTINCT uid) AS players, COUNT(*) AS evs, SUM(e = 'lv_complete') AS wins, SUM(e = 'lv_fail') AS fails FROM ev WHERE at >= ?" + W + ' GROUP BY day ORDER BY day DESC LIMIT 60', since, ...A);
    const byE = rows(sql, 'SELECT c, e, COUNT(*) AS n FROM ev WHERE at >= ?' + W + ' GROUP BY c, e ORDER BY c, n DESC', since, ...A);
    const sess = rows(sql, 'SELECT AVG(secs) AS avgSecs, COUNT(*) AS n FROM ' + PS, since, ...A)[0];
    return { tot, days, byE, sess };
  }
  if (k === 'players') {
    return rows(sql, "SELECT a.*, b.play FROM (SELECT uid, MIN(env) AS env, MIN(at) AS first, MAX(at) AS last, COUNT(*) AS evs, COUNT(DISTINCT sid) AS sessions, MAX(CASE WHEN e = 'lv_complete' AND json_extract(d, '$.type') = 'sort' THEN n END) AS best, SUM(e = 'lv_fail') AS fails, SUM(c = 'ad' AND e LIKE '%_done') AS ads FROM ev WHERE at >= ?" + W + ' GROUP BY uid ORDER BY last DESC LIMIT 300) a LEFT JOIN (SELECT uid, SUM(secs) AS play FROM ' + PS + ' GROUP BY uid) b ON b.uid = a.uid ORDER BY a.last DESC', since, ...A, since, ...A);
  }
  if (k === 'modes') {   // 用户 12-14「几百个玩家逐条看没意义」：模式与时间汇总（查看页默认页）
    const total = (rows(sql, 'SELECT COUNT(DISTINCT uid) AS k FROM ev WHERE at >= ?' + W, since, ...A)[0] || {}).k || 0;
    const modes = rows(sql, "SELECT type, COUNT(*) AS players, SUM(k) AS plays, SUM(k = 1) AS b1, SUM(k BETWEEN 2 AND 5) AS b2, SUM(k >= 6) AS b3, SUM(w) AS wins, SUM(f) AS fails FROM (SELECT uid, json_extract(d, '$.type') AS type, SUM(e = 'lv_start') AS k, SUM(e = 'lv_complete') AS w, SUM(e = 'lv_fail') AS f FROM ev WHERE c = 'prog' AND e IN ('lv_start', 'lv_complete', 'lv_fail') AND at >= ?" + W + ' GROUP BY uid, type) WHERE k > 0 GROUP BY type ORDER BY plays DESC', since, ...A);
    const sess = rows(sql, 'SELECT COUNT(*) AS n, SUM(secs) AS secs FROM ' + PS, since, ...A)[0];
    const lvT = rows(sql, "SELECT json_extract(d, '$.type') AS type, SUM(json_extract(d, '$.secs')) AS secs FROM ev WHERE e IN ('lv_complete', 'lv_fail') AND at >= ?" + W + ' GROUP BY type', since, ...A);
    // 装修时长：同一会话里每条 deco_start 配它后面第一条 deco_end（中间又有 deco_start 的不配）；一段最多算 2 小时（防坏数据）
    const deco = rows(sql, "WITH s AS (SELECT id, uid, sid, ct FROM ev WHERE e = 'deco_start' AND at >= ?" + W + "), p AS (SELECT s.uid AS uid, s.ct AS t0, (SELECT x.id FROM ev x WHERE x.uid = s.uid AND x.sid = s.sid AND x.e = 'deco_end' AND x.id > s.id ORDER BY x.id LIMIT 1) AS eid, (SELECT MIN(y.id) FROM ev y WHERE y.uid = s.uid AND y.sid = s.sid AND y.e = 'deco_start' AND y.id > s.id) AS nid FROM s) SELECT COUNT(*) AS n, COUNT(DISTINCT p.uid) AS players, SUM(MIN(e.ct - p.t0, 7200000)) / 1000.0 AS secs FROM p JOIN ev e ON e.id = p.eid WHERE (p.nid IS NULL OR p.nid > p.eid) AND e.ct >= p.t0", since, ...A)[0];
    const days = rows(sql, "SELECT (at / 86400000) AS day, json_extract(d, '$.type') AS type, COUNT(*) AS k FROM ev WHERE e = 'lv_start' AND at >= ?" + W + ' GROUP BY day, type ORDER BY day DESC LIMIT 600', since, ...A);
    return { total, modes, sess, lvT, deco, days };
  }
  if (k === 'find') {   // 玩家页按 id 搜（前 4 位起）
    const pre = (p.uid || '').toLowerCase(); if (!/^[0-9a-f]{4,32}$/.test(pre)) return [];
    return rows(sql, "SELECT a.*, b.play FROM (SELECT uid, MIN(env) AS env, MIN(at) AS first, MAX(at) AS last, COUNT(*) AS evs, COUNT(DISTINCT sid) AS sessions FROM ev WHERE uid GLOB ? AND at >= ?" + W + ' GROUP BY uid ORDER BY last DESC LIMIT 20) a LEFT JOIN (SELECT uid, SUM(secs) AS play FROM ' + PS + ' GROUP BY uid) b ON b.uid = a.uid ORDER BY a.last DESC', pre + '*', since, ...A, since, ...A);
  }
  if (k === 'player') {
    if (!/^[0-9a-f]{16,32}$/.test(p.uid || '')) return [];
    const before = +(p.before || 0) || 9e15;
    return rows(sql, 'SELECT id, at, ct, sid, env, ver, c, e, n, d FROM ev WHERE uid = ? AND id < ? ORDER BY id DESC LIMIT 500', p.uid, before);
  }
  if (k === 'levels') {   // 每关：开始 / 过关 / 失败人次、失败率、平均用时、续时 / 道具；流失点 = 玩家最后一次出现时停在的关
    const type = /^[a-z]{1,8}$/.test(p.type || '') ? p.type : 'sort';
    const lv = rows(sql, "SELECT n, SUM(e = 'lv_start') AS starts, SUM(e = 'lv_complete') AS wins, SUM(e = 'lv_fail') AS fails, COUNT(DISTINCT uid) AS players, AVG(CASE WHEN e = 'lv_complete' THEN json_extract(d, '$.secs') END) AS winSecs, MAX(json_extract(d, '$.tier')) AS tier FROM ev WHERE c = 'prog' AND json_extract(d, '$.type') = ? AND at >= ?" + W + ' GROUP BY n ORDER BY n LIMIT 1000', type, since, ...A);
    const cont = rows(sql, "SELECT n, json_extract(d, '$.via') AS via, COUNT(*) AS k FROM ev WHERE e = 'cont' AND json_extract(d, '$.type') = ? AND at >= ?" + W + ' GROUP BY n, via', type, since, ...A);
    const quit = rows(sql, "SELECT n, COUNT(*) AS k FROM (SELECT uid, n FROM ev e1 WHERE c = 'prog' AND json_extract(d, '$.type') = ? AND at >= ?" + W + " AND id = (SELECT MAX(id) FROM ev e2 WHERE e2.uid = e1.uid AND e2.c = 'prog' AND json_extract(e2.d, '$.type') = ?)) GROUP BY n", type, since, ...A, type);
    return { lv, cont, quit };
  }
  if (k === 'ads') {
    return rows(sql, "SELECT e, json_extract(d, '$.where') AS wh, COUNT(*) AS k, COUNT(DISTINCT uid) AS players FROM ev WHERE c = 'ad' AND at >= ?" + W + ' GROUP BY e, wh ORDER BY k DESC', since, ...A);
  }
  if (k === 'design') {   // 新手步骤漏斗 + 道具使用
    const tut = rows(sql, "SELECT e, COUNT(DISTINCT uid) AS players FROM ev WHERE c = 'design' AND (e LIKE 'tut_%' OR e LIKE 'first_%') AND at >= ?" + W + ' GROUP BY e ORDER BY players DESC', since, ...A);
    const boost = rows(sql, "SELECT json_extract(d, '$.id') AS id, COUNT(*) AS k, COUNT(DISTINCT uid) AS players FROM ev WHERE e = 'boost_use' AND at >= ?" + W + ' GROUP BY id ORDER BY k DESC', since, ...A);
    return { tut, boost };
  }
  if (k === 'hold') {   // 每件东西：多少人有、多少人正在用、近 30 天打开过的持有者。不看「最近几天」筛选（清单是现状，不是流水）
    holdInit(sql); const act = Date.now() - 30 * 864e5;
    const tot = rows(sql, 'SELECT COUNT(*) AS n, SUM(at >= ?) AS act FROM hold WHERE 1' + W, act, ...A)[0];
    const have = rows(sql, 'SELECT j.value AS id, COUNT(*) AS n, SUM(at >= ?) AS act FROM hold, json_each(hold.have) j WHERE 1' + W + ' GROUP BY j.value', act, ...A), use = rows(sql, 'SELECT j.value AS id, COUNT(*) AS n FROM hold, json_each(hold.use) j WHERE 1' + W + ' GROUP BY j.value', ...A);
    return { tot, have, use };
  }
  if (k === 'reward') {   // 领奖（用户 12-17）：每个来源 + 期 + 档：多少人领到、是开始玩的第几天、累计玩了几分钟；活动另有「从攒到第一个起用了几天」。每人每档只算第一次
    const total = (rows(sql, 'SELECT COUNT(DISTINCT uid) AS k FROM ev WHERE at >= ?' + W, since, ...A)[0] || {}).k || 0;
    const list = rows(sql, "SELECT src, per, i, COUNT(*) AS players, SUM(k) AS times, AVG(day) AS day, MIN(day) AS dayMin, AVG(mn) AS mins, MIN(mn) AS minsMin, AVG(ed) AS ed, MIN(ed) AS edMin, SUM(ed <= 2) AS ed2 FROM (SELECT uid, json_extract(d, '$.src') AS src, COALESCE(json_extract(d, '$.per'), 0) AS per, json_extract(d, '$.i') AS i, COUNT(*) AS k, MIN(json_extract(d, '$.day')) AS day, MIN(json_extract(d, '$.min')) AS mn, MIN(json_extract(d, '$.ed')) AS ed FROM ev WHERE e = 'reward' AND at >= ?" + W + ' GROUP BY uid, src, per, i) GROUP BY src, per, i ORDER BY per DESC, src, i LIMIT 500', since, ...A);
    return { total, list };
  }
  return { error: 'bad-k' };
}
