// 埋点查看页（/api/hj/ev/view）：朋友试玩时看情况、核对埋点有没有触发、字段对不对。纯前端，数据从 /api/hj/ev/q 拉。
export const EV_VIEW = `<!doctype html><html lang="zh"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>货架整理 · 埋点查看</title><style>
body{font:14px/1.5 system-ui,"Microsoft YaHei",sans-serif;margin:0;background:#f6f4ef;color:#222}
header{position:sticky;top:0;background:#2d3b45;color:#fff;padding:10px 16px;display:flex;gap:12px;align-items:center;flex-wrap:wrap;z-index:2}
header b{font-size:16px;margin-right:8px}button,select{font:inherit;padding:4px 10px;border-radius:6px;border:1px solid #bbb;background:#fff;cursor:pointer}
nav button.on{background:#f0b84a;border-color:#d79a2a}main{padding:16px;max-width:1200px;margin:auto}
table{border-collapse:collapse;width:100%;background:#fff;margin:8px 0 20px}th,td{border:1px solid #e2ddd2;padding:4px 8px;text-align:left;vertical-align:top}
th{background:#efe9dc;position:sticky;top:52px}td.num{text-align:right;font-variant-numeric:tabular-nums}.bad{color:#c0392b;font-weight:600}
.cards{display:flex;gap:12px;flex-wrap:wrap}.card{background:#fff;border-radius:10px;padding:12px 16px;min-width:140px;box-shadow:0 1px 3px #0001}.card i{display:block;font-style:normal;color:#777;font-size:12px}.card b{font-size:22px}
a{color:#1f6fb2;cursor:pointer}code{font-size:12px;color:#555;word-break:break-all}.muted{color:#888}h3{margin:18px 0 4px}
</style></head><body><header><b>货架整理 · 埋点</b><nav>
<button data-t="md" class="on">模式与时间</button><button data-t="sum">概览</button><button data-t="lv">关卡</button><button data-t="pl">玩家</button><button data-t="ad">广告</button><button data-t="ds">新手与道具</button><button data-t="rw">领奖</button><button data-t="hd">持有清单</button></nav>
环境 <select id="env"><option value="all">全部</option><option value="dev">dev 预览</option><option value="test">正式网址</option><option value="live">外部平台</option></select>
最近 <select id="days"><option>1</option><option>7</option><option selected>30</option><option>120</option></select> 天
<span id="lvT" style="display:none">类型 <select id="type"><option value="sort">整理</option><option value="cook">营业</option><option value="daily">每日</option><option value="pvp">排行对战</option><option value="vs">娱乐对战</option><option value="coop">合作</option></select></span>
<label title="用户自己的手机（docs\\埋点与数据.md）"><input type="checkbox" id="hideMe"> 隐藏我的记录</label><button id="re">刷新</button></header><main id="m">加载中…</main><script>
const $=s=>document.querySelector(s),m=$('#m');let tab='md',uidSel='';const ME='c0714e37bb7c99a4cd2b';try{$('#hideMe').checked=localStorage.getItem('hjHideMe')==='1'}catch(e){}
const NAME={lv_start:'关卡开始',lv_complete:'过关',lv_fail:'失败',cont:'续时',boost_use:'用道具',session_start:'开始游玩',session_end:'结束游玩',first_home:'首次进主页',first_cook:'首个营业关',rw_show:'激励开始',rw_done:'激励看完',rw_fail:'激励没看完',mid_show:'插屏',deco_start:'进装修',deco_end:'出装修',reward:'领奖'};const SRC={xmas:'圣诞收集季',quest:'每日任务（当天第几条）',quest_box:'任务宝箱',checkin:'签到（第几天）',streak:'连胜',level:'小店升级（几级）'};
const TYPE={sort:'整理',cook:'营业',daily:'每日',pvp:'排行对战',vs:'娱乐对战',coop:'合作'},VIA={ad:'广告',coin:'金币',free:'免费'};
const nm=e=>NAME[e]||(e.startsWith('tut_')?'新手·'+e.slice(4):e);
const t=ms=>{const d=new Date(ms);return (d.getMonth()+1)+'/'+d.getDate()+' '+String(d.getHours()).padStart(2,'0')+':'+String(d.getMinutes()).padStart(2,'0')+':'+String(d.getSeconds()).padStart(2,'0')};
const pct=(a,b)=>b?Math.round(a*100/b)+'%':'-',f1=v=>v==null?'-':(+v).toFixed(1),esc=s=>String(s??'').replace(/[&<>]/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;'})[c]);
async function q(k,x={}){const p=new URLSearchParams({k,env:$('#env').value,days:$('#days').value,...x});if($('#hideMe').checked)p.set('ex',ME);const r=await fetch('q?'+p);return r.json()}
function tb(h,rows){return '<table><tr>'+h.map(x=>'<th>'+x+'</th>').join('')+'</tr>'+rows.map(r=>'<tr>'+r.map(c=>typeof c==='number'?'<td class="num">'+c+'</td>':'<td>'+c+'</td>').join('')+'</tr>').join('')+'</table>'}
async function sum(){const j=await q('summary');const T=j.tot||{};
 m.innerHTML='<div class="cards"><div class="card"><i>玩家</i><b>'+(T.players||0)+'</b></div><div class="card"><i>游玩次数</i><b>'+(T.sessions||0)+'</b></div><div class="card"><i>事件</i><b>'+(T.evs||0)+'</b></div><div class="card"><i>平均每次游玩</i><b>'+(j.sess&&j.sess.avgSecs?Math.round(j.sess.avgSecs/60*10)/10+' 分':'-')+'</b></div></div>'
 +'<h3>按天</h3>'+tb(['日期','玩家','过关','失败','事件'],j.days.map(d=>[new Date(d.day*864e5).toISOString().slice(5,10),d.players,d.wins,d.fails,d.evs]))
 +'<h3>每种事件条数（核对埋点有没有触发）</h3>'+tb(['类别','事件','条数'],j.byE.map(r=>[r.c,nm(r.e)+' <code>'+r.e+'</code>',r.n]))}
async function lv(){const j=await q('levels',{type:$('#type').value});const C={},Q={};j.cont.forEach(r=>{(C[r.n]=C[r.n]||{})[r.via]=r.k});j.quit.forEach(r=>Q[r.n]=r.k);
 m.innerHTML='<p class="muted">失败率 = 失败 ÷ (过关 + 失败)。停在这关 = 玩家最后一条关卡事件在这关（流失点；还在玩的人也会算在他当前那关）。</p>'+tb(['关','档位','人数','开始','过关','失败','失败率','过关平均秒','续时 广告/金币/免费','停在这关'],
 j.lv.map(r=>{const c=C[r.n]||{},fr=r.fails/((r.wins+r.fails)||1);return[r.n??'-',r.tier||'',r.players,r.starts,r.wins,r.fails,'<span class="'+(fr>0.5?'bad':'')+'">'+pct(r.fails,r.wins+r.fails)+'</span>',f1(r.winSecs),(c.ad||0)+' / '+(c.coin||0)+' / '+(c.free||0),Q[r.n]||0]}))}
async function pl(){if(uidSel)return one(uidSel);
 m.innerHTML='<p>按玩家 id 查（输入前 4 位以上）：<input id="uq" size="24" style="font:inherit;padding:4px"> <button id="ug">查</button> <button id="um">我的记录</button></p><p class="muted">只在查具体问题时用（比如核对某个玩家说的情况）；整体情况看「模式与时间」和其他汇总页。</p><div id="ur"></div>';
 const run=async()=>{const v=$('#uq').value.trim().toLowerCase();if(!/^[0-9a-f]{4,32}$/.test(v)){$('#ur').innerHTML='<p class="muted">输入 id 的前 4 位以上（0–9、a–f）</p>';return}
  const j=await q('find',{uid:v});$('#ur').innerHTML=j.length?tb(['玩家','环境','第一次来','最近来','游玩次数','实际游玩（切后台不算）','事件'],j.map(r=>['<a data-u="'+r.uid+'">'+r.uid+'</a>'+(r.uid===ME?' <b>（我）</b>':''),r.env,t(r.first),t(r.last),r.sessions,mn(r.play),r.evs])):'<p class="muted">没找到</p>';
  $('#ur').querySelectorAll('a[data-u]').forEach(a=>a.onclick=()=>{uidSel=a.dataset.u;one(uidSel)})};
 $('#ug').onclick=run;$('#uq').onkeydown=e=>{if(e.key==='Enter')run()};$('#um').onclick=()=>{uidSel=ME;one(ME)}}
async function one(u){const j=await q('player',{uid:u});const PM={};j.forEach(r=>{if(r.e==='session_end'){let x=0;try{x=+JSON.parse(r.d||'{}').secs||0}catch(e){}PM[r.sid]=Math.max(PM[r.sid]||0,x)}});const pS=Object.values(PM).reduce((a,b)=>a+b,0),pN=Object.keys(PM).length;
 m.innerHTML='<p><a id="back">← 返回搜索</a>　玩家 <code>'+u+'</code>（最近 500 条，新的在上）　实际游玩 <b>'+mn(pS)+'</b>（'+pN+' 次，切后台不算；每次取最后一条「结束游玩」的累计秒数）</p>'+tb(['时间','会话','事件','关','字段'],j.map(r=>{let d={};try{d=JSON.parse(r.d||'{}')}catch(e){}
 const s=Object.entries(d).map(([k,v])=>k+'='+(k==='type'?TYPE[v]||v:k==='via'?VIA[v]||v:v)).join(' · ');return[t(r.ct),'<code>'+r.sid.slice(0,6)+'</code>',nm(r.e),r.n??'',esc(s)]}));
 $('#back').onclick=()=>{uidSel='';pl()}}
async function ad(){const j=await q('ads');m.innerHTML='<p class="muted">位置：cont 续时 · boost 补道具 · win_x2 结算×2 · cook_x2 营业×2 · daily 每日再来 · store 商店 · vs 对战次数 · mid 插屏</p>'+tb(['事件','位置','次数','人数'],j.map(r=>[nm(r.e),r.wh||'-',r.k,r.players]))}
async function ds(){const j=await q('design');m.innerHTML='<h3>新手流程（到达这一步的玩家数）</h3>'+tb(['步骤','玩家'],j.tut.map(r=>[nm(r.e)+' <code>'+r.e+'</code>',r.players]))+'<h3>道具使用</h3>'+tb(['道具','次数','人数'],j.boost.map(r=>[r.id,r.k,r.players]))}
const card=(a,b)=>'<div class="card"><i>'+a+'</i><b>'+b+'</b></div>',mn=s=>s==null?'-':s<90?Math.round(s)+' 秒':s<5400?(s/60).toFixed(1)+' 分':(s/3600).toFixed(1)+' 小时';
async function md(){const j=await q('modes');const N=j.total||0,S=j.sess||{},sn=S.n||0,ss=S.secs||0,D=j.deco||{},dS=D.secs||0,lvS={};(j.lvT||[]).forEach(r=>lvS[r.type]=r.secs||0);
 const tr=Object.keys(lvS).sort((a,b)=>lvS[b]-lvS[a]).map(k=>['打关 · '+(TYPE[k]||k),lvS[k]]);tr.push(['装修',dS]);const used=tr.reduce((a,r)=>a+r[1],0);tr.push(['其他（主页、菜单、商店、结算等）',Math.max(0,ss-used)]);const tot=Math.max(ss,used);
 const ORD=['sort','cook','daily','pvp','vs','coop'],byD={};(j.days||[]).forEach(r=>{(byD[r.day]=byD[r.day]||{})[r.type]=r.k});
 m.innerHTML='<div class="cards">'+card('玩家',N)+card('游玩次数',sn)+card('平均每次游玩',sn?mn(ss/sn):'-')+card('进过装修的人',(D.players||0)+'（'+pct(D.players||0,N)+'）')+'</div>'
 +'<h3>每种模式</h3><p class="muted">占比 = 玩过这个模式的人 ÷ 这段时间所有玩家。局数分档：只玩 1 局 = 试一下就走，6 局以上 = 反复玩。</p>'
 +tb(['模式','玩过的人','占比','局数','人均局数','只玩 1 局','2–5 局','6 局以上','过关率'],(j.modes||[]).map(r=>[TYPE[r.type]||r.type,r.players,pct(r.players,N),r.plays,f1(r.plays/(r.players||1)),r.b1+'（'+pct(r.b1,r.players)+'）',r.b2+'（'+pct(r.b2,r.players)+'）',r.b3+'（'+pct(r.b3,r.players)+'）',pct(r.wins,r.wins+r.fails)]))
 +'<h3>时间去哪了</h3><p class="muted">总时长 = 所有玩家的游玩时间加起来（切到后台不算）。打关 = 每局用时；装修 = 点「装修」到点「完成」；其他 = 剩下的。</p>'
 +tb(['','总时长','占比','平均每次游玩'],tr.map(r=>[r[0],mn(r[1]),pct(r[1],tot),sn?mn(r[1]/sn):'-']))
 +'<p class="muted">装修共 '+(D.n||0)+' 次，平均每次 '+(D.n?mn(dS/D.n):'-')+'。</p>'
 +'<h3>按天：各模式局数</h3>'+tb(['日期（UTC，悉尼是当天上午 11 点起）'].concat(ORD.map(k=>TYPE[k])),Object.keys(byD).sort((a,b)=>b-a).map(d=>[new Date(d*864e5).toISOString().slice(5,10)].concat(ORD.map(k=>byD[d][k]||0))))}
async function rw(){const j=await q('reward'),N=j.total||0,G={};(j.list||[]).forEach(r=>{const k=r.src+'|'+r.per;(G[k]=G[k]||[]).push(r)});
 m.innerHTML='<p class="muted">占比 = 领到这一档的人 ÷ 这段时间所有玩家（'+N+' 人）。第几天 = 从第一次打开游戏算起。每人每档只算第一次。新活动会自己多出一栏。</p>'+(Object.keys(G).map(k=>{const L=G[k],a=L[0],act=L.some(r=>r.ed!=null);
 return '<h3>'+esc(SRC[a.src]||a.src)+(a.per?' · '+a.per+' 期':'')+'</h3>'+tb(['第几档','领到的人','占比'].concat(act?['活动里平均用几天','最快几天','2 天内就领到的人']:[],['平均是第几天','最早第几天','平均累计玩了','最快累计玩了']),L.map(r=>[r.i,r.players,pct(r.players,N)].concat(act?[f1(r.ed),r.edMin??'-',(r.ed2||0)+'（'+pct(r.ed2||0,r.players)+'）']:[],[f1(r.day),r.dayMin??'-',mn((r.mins||0)*60),mn((r.minsMin||0)*60)])))}).join('')||'<p class="muted">还没有领奖记录</p>')}
let RL=null,hS='n',hK='';
async function hd(){const [j,L]=await Promise.all([q('hold'),RL||fetch('rewards').then(r=>r.json())]);RL=L;const N=(j.tot||{}).n||0,H={},U={};j.have.forEach(r=>H[r.id]=r);j.use.forEach(r=>U[r.id]=r.n);
 const all=L.list.map((x,i)=>({...x,i}));const ids=new Set(all.map(x=>x.id));j.have.forEach(r=>{if(!ids.has(r.id))all.push({id:r.id,zh:r.id,how:'',off:1,i:-1})});
 const KN={fr:'头像框',av:'头像',dc:'装饰'},R=all.filter(x=>!hK||x.id.slice(0,2)===hK).map(x=>({...x,n:(H[x.id]||{}).n||0,act:(H[x.id]||{}).act||0,u:U[x.id]||0})).sort((a,b)=>(hS==='asc'?a.n-b.n:hS==='u'?b.u-a.u:b.n-a.n)||a.i-b.i);
 m.innerHTML='<style>.rp{display:inline-block;width:'+L.cell+'px;height:'+L.cell+'px;background-image:url(data:image/webp;base64,'+L.sheet+')}</style><p>类型 '+[['','全部'],['fr','头像框'],['av','头像'],['dc','装饰']].map(a=>'<button data-k="'+a[0]+'"'+(hK===a[0]?' style="background:#f0b84a"':'')+'>'+a[1]+'</button>').join(' ')+'　排序 '+[['n','持有多的在前'],['asc','持有少的在前'],['u','正在用的多在前']].map(a=>'<button data-s="'+a[0]+'"'+(hS===a[0]?' style="background:#f0b84a"':'')+'>'+a[1]+'</button>').join(' ')+'</p>'
 +'<p class="muted">共 '+N+' 个玩家报过清单，其中近 30 天打开过的 '+((j.tot||{}).act||0)+' 个。每人只算最新一份，最多晚一天；不受上面「最近几天」影响。正在用 = 戴着的框 / 头像、摆在店里的装饰。</p>'
 +tb(['','奖励','类型','怎么获得','持有人数','占比','正在用','近 30 天还在玩的持有者'],R.map(x=>[x.i<0?'':'<span class="rp" style="background-position:-'+(x.i%L.cols*L.cell)+'px -'+((x.i/L.cols|0)*L.cell)+'px"></span>',esc(x.zh)+' <code>'+esc(x.id.slice(3))+'</code>',KN[x.id.slice(0,2)]||'',x.off?'<span class="bad">已下架</span>':x.how?esc(x.how):'<span class="muted">现在没有获得途径</span>',x.n,pct(x.n,N),x.u,x.act]));
 m.querySelectorAll('[data-k]').forEach(b=>b.onclick=()=>{hK=b.dataset.k;hd()});m.querySelectorAll('[data-s]').forEach(b=>b.onclick=()=>{hS=b.dataset.s;hd()})}
const F={md,sum,lv,pl,ad,ds,rw,hd};async function go(){$('#lvT').style.display=tab==='lv'?'':'none';m.textContent='加载中…';try{await F[tab]()}catch(e){m.textContent='出错：'+e}}
document.querySelectorAll('nav button').forEach(b=>b.onclick=()=>{document.querySelectorAll('nav button').forEach(x=>x.classList.remove('on'));b.classList.add('on');tab=b.dataset.t;go()});
['#env','#days','#type'].forEach(s=>$(s).onchange=go);$('#hideMe').onchange=()=>{try{localStorage.setItem('hjHideMe',$('#hideMe').checked?'1':'0')}catch(e){}go()};$('#re').onclick=go;go();
</script></body></html>`;

// 隐私说明页（/api/hj/privacy）：游戏里隐私小提示和设置里的「隐私说明」链到这里。CrazyGames 要求收 SDK 以外数据时给新玩家说明（docs\埋点与数据.md 第 5 条）。
export const PRIVACY = `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Privacy · 隐私说明</title>
<style>body{font:15px/1.65 system-ui,"Microsoft YaHei",sans-serif;max-width:720px;margin:24px auto;padding:0 18px;color:#333;background:#fbf8f2}h1{font-size:22px}h2{font-size:17px;margin-top:26px}</style></head><body>
<h1>Privacy Notice</h1>
<p>To improve the game, we collect <b>anonymous gameplay data</b>: which levels you start, finish or fail, how long they take, which boosts and continues you use, when ads are shown, tutorial steps, rewards you claim, which avatars, frames and decorations you own and use, and how long you play.</p>
<p>This data is linked only to a random ID created on your device. We do <b>not</b> collect your name, email, contacts, location or any other personal information, and we do not sell or share the data.</p>
<p>Leaderboards and battles store the in-game nickname, your scores and the moves of each run (to check results are genuine). To stop fake accounts, the leaderboard server also records the IP address a score was sent from; it is used only for that check.</p>
<p>Ads and platform features are provided by the platform you play on (for example CrazyGames), which has its own privacy policy.</p>
<p>Clearing your browser data removes the random ID. Gameplay data is kept for up to 120 days. The list of items you own is replaced each time it is updated, and is deleted after a year without playing.</p>
<h2>隐私说明</h2>
<p>为了改进游戏，我们会收集<b>匿名游玩数据</b>：开始、通过或失败了哪些关卡、每关用时、用了哪些道具和续时、广告的展示、新手引导的步骤、领了哪些奖励、拥有和正在使用哪些头像、头像框、装饰，以及每次玩了多久。</p>
<p>这些数据只关联一个在你设备上随机生成的 ID，<b>不</b>收集名字、邮箱、通讯录、位置等任何个人信息，也不出售或分享给他人。</p>
<p>排行榜和对战会保存游戏里显示的昵称、成绩和每局的操作步骤（用来核对成绩是真的）。为了防止刷小号，排行榜服务器还会记录提交成绩时的 IP 地址，只用于这项检查。</p>
<p>广告和平台功能由你所在的游戏平台（例如 CrazyGames）提供，适用该平台自己的隐私政策。</p>
<p>清除浏览器数据会删除这个随机 ID。游玩数据最多保留 120 天。拥有的物品清单只留最新一份，一年没打开过游戏就删除。</p>
</body></html>`;
