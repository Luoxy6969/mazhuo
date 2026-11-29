/* 码桌后端 · Node 零依赖单文件
   迁移部署：任意服务器 node server.js （PORT 环境变量可改，默认 8788）
   数据持久化：./data/rooms/<code>.json（内存态 + 防抖落盘）
   接口：
     POST /api/rooms            {name,mode,sb,bb,buyinPer}          -> {code,playerId,token}
     POST /api/rooms/:code/join {name}                              -> {playerId,token}
     GET  /api/rooms/:code/state?pid=                               -> 过滤后的房间快照
     GET  /api/rooms/:code/stream?pid=                              -> SSE 实时推送
     POST /api/rooms/:code/act  {pid,token,action:{type,...}}       -> {ok,seq}
   动作类型（服务端权威）：
     start_hand(房主) | act{move,to} | rebuy{chips} | take{chips} |
     cashout | award{sel}(计分模式) */
'use strict';
const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const PORT = process.env.PORT || 8788;
const DATA = path.join(__dirname, 'data');
fs.mkdirSync(path.join(DATA, 'rooms'), { recursive: true });

const tok = () => crypto.randomBytes(12).toString('hex');
const RANK_TXT = { 11:'J', 12:'Q', 13:'K', 14:'A' };
const rankTxt = r => RANK_TXT[r] || String(r);
const HAND_NAMES = ['高牌','一对','两对','三条','顺子','同花','葫芦','四条','同花顺'];

function newDeck(){
  const d = [];
  for (let r = 2; r <= 14; r++) for (let s = 0; s < 4; s++) d.push({ r, s });
  for (let i = d.length - 1; i > 0; i--){ const j = Math.floor(Math.random() * (i + 1)); [d[i], d[j]] = [d[j], d[i]]; }
  return d;
}
function evalScore(cs){
  const rs = cs.map(c => c.r).sort((a,b) => b - a);
  const cnt = {}; rs.forEach(r => cnt[r] = (cnt[r] || 0) + 1);
  const groups = Object.keys(cnt).map(r => ({ r:+r, c:cnt[r] })).sort((a,b) => b.c - a.c || b.r - a.r);
  const flush = cs.every(c => c.s === cs[0].s);
  const uniq = [...new Set(rs)];
  let sHigh = 0;
  if (uniq.length === 5){
    if (uniq[0] - uniq[4] === 4) sHigh = uniq[0];
    else if (uniq[0] === 14 && uniq[1] === 5) sHigh = 5;
  }
  let cat, kicks;
  if (flush && sHigh){ cat = 8; kicks = [sHigh]; }
  else if (groups[0].c === 4){ cat = 7; kicks = [groups[0].r, groups[1].r]; }
  else if (groups[0].c === 3 && groups[1].c === 2){ cat = 6; kicks = [groups[0].r, groups[1].r]; }
  else if (flush){ cat = 5; kicks = rs; }
  else if (sHigh){ cat = 4; kicks = [sHigh]; }
  else if (groups[0].c === 3){ cat = 3; kicks = [groups[0].r, groups[1].r, groups[2].r]; }
  else if (groups[0].c === 2 && groups[1].c === 2){ cat = 2; kicks = [groups[0].r, groups[1].r, groups[2].r]; }
  else if (groups[0].c === 2){ cat = 1; kicks = [groups[0].r, groups[1].r, groups[2].r, groups[3].r]; }
  else { cat = 0; kicks = rs; }
  let sc = cat; kicks.forEach(k => { sc = sc * 15 + k; });
  return sc;
}
function best5(cs){
  if (cs.length === 5) { const sc = evalScore(cs); return { score: sc, name: HAND_NAME(sc) }; }
  let best = -1;
  for (let a = 0; a < 3; a++) for (let b = a+1; b < 4; b++) for (let c = b+1; c < 5; c++)
  for (let d = c+1; d < 6; d++) for (let e = d+1; e < 7; e++){
    const five = [cs[a],cs[b],cs[c],cs[d],cs[e]];
    const sc = evalScore(five);
    if (sc > best) best = sc;
  }
  return { score: best, name: HAND_NAME(best) };
}
const HAND_NAME = sc => HAND_NAMES[Math.floor(sc / 759375)];

/* ── 房间 ── */
const rooms = new Map();
function roomPath(code){ return path.join(DATA, 'rooms', code + '.json'); }
function loadRoom(code){
  if (rooms.has(code)) return rooms.get(code);
  try {
    const r = JSON.parse(fs.readFileSync(roomPath(code), 'utf8'));
    r.conns = new Set(); r.saveTimer = null;
    rooms.set(code, r);
    return r;
  } catch(e){ return null; }
}
function saveRoom(r){
  clearTimeout(r.saveTimer);
  r.saveTimer = setTimeout(() => {
    const copy = { ...r }; delete copy.conns; delete copy.saveTimer;
    try { fs.writeFileSync(roomPath(r.code), JSON.stringify(copy)); } catch(e){}
  }, 400);
}
function mkRoom(name, mode, sb, bb, buyinPer){
  let code;
  do { code = String(1000 + Math.floor(Math.random() * 9000)); } while (rooms.has(code) || fs.existsSync(roomPath(code)));
  const r = {
    code, mode, sb, bb, buyinPer, diffRule: 'winner',
    seq: 1, handNo: 0, hand: null, button: 1, feed: [], payments: [], lastWinners: null,
    players: [], nextPid: 2, conns: new Set(), saveTimer: null, tokens: {}
  };
  const p = mkPlayer(1, name, buyinPer);
  r.players.push(p);
  r.events = [{ ts: nowHM(), type: 'buyin', pid: 1, chips: buyinPer, confirmedBy: '自查' }];
  rooms.set(code, r);
  saveRoom(r);
  return { room: r, player: p };
}
function mkPlayer(id, name, stack){
  return { id, name, suit: ['spade','heart','diamond','club'][(id - 1) % 4],
    stack, buyin: stack, out: false, folded: false, streetBet: 0, totalBet: 0,
    hasActed: false, allIn: false, lastLabel: '', hole: null, res: null };
}
const nowHM = () => { const d = new Date(); return String(d.getHours()).padStart(2,'0') + ':' + String(d.getMinutes()).padStart(2,'0'); };
const playerOf = (r, id) => r.players.find(p => p.id === id);
const eventsOf = (r, pid, type) => r.events.filter(e => e.pid === pid && (!type || e.type === type));
const leftOf = (r, pid) => eventsOf(r, pid, 'cashout').length > 0;
const alive = r => r.players.filter(p => !p.out && !p.folded && !leftOf(r, p.id));
function feed(r, pid, text, hl){
  r.feed.unshift({ ts: nowHM(), who: pid > 0 ? playerOf(r, pid).name : '', text, hl: !!hl });
  r.feed = r.feed.slice(0, 5);
}

/* ── 牌局引擎（服务端权威） ── */
function startHand(r){
  const order = r.players.filter(p => !p.out && !leftOf(r, p.id)).map(p => p.id);
  if (order.length < 2) return '至少 2 人在座';
  r.handNo++;
  const bi = order.indexOf(r.button);
  const first = order.length === 2 ? bi : (bi + 3) % order.length;
  r.hand = { no: r.handNo, order, street: 0, pot: 0, currentBet: 0, minRaise: r.bb,
    boardN: 0, actor: first, done: false, cards: [], deck: null };
  if (r.mode === 'online') r.hand.deck = newDeck();
  r.players.forEach(p => { p.folded = false; p.streetBet = 0; p.totalBet = 0; p.hasActed = false; p.allIn = false; p.lastLabel = ''; p.hole = null; p.res = null; });
  r.lastWinners = null;
  if (r.mode === 'online'){
    order.forEach(id => { const p = playerOf(r, id); p.hole = [r.hand.deck.pop(), r.hand.deck.pop()]; });
  }
  const sbId = order[(bi + 1) % order.length], bbId = order[(bi + 2) % order.length];
  postBlind(r, sbId, r.sb); postBlind(r, bbId, r.bb);
  r.hand.currentBet = r.bb;
  feed(r, sbId, '小盲 ' + r.sb); feed(r, bbId, '大盲 ' + r.bb);
  return null;
}
function postBlind(r, id, amt){
  const p = playerOf(r, id);
  const pay = Math.min(amt, p.stack);
  p.stack -= pay; p.streetBet = pay; p.totalBet += pay; r.hand.pot += pay;
  if (p.stack === 0){ p.allIn = true; p.lastLabel = '盲注全下'; }
}
function legalFor(r, p){
  const toCall = Math.min(r.hand.currentBet - p.streetBet, p.stack);
  return { canCheck: r.hand.currentBet === p.streetBet, toCall,
    minRaiseTo: r.hand.currentBet + r.hand.minRaise, maxRaiseTo: p.streetBet + p.stack };
}
function nextActorIdx(r){
  const h = r.hand, order = h.order, n = order.length;
  for (let i = 1; i <= n; i++){
    const idx = (h.actor + i) % n;
    const p = playerOf(r, order[idx]);
    if (!p.folded && !p.allIn && (!p.hasActed || p.streetBet < h.currentBet)) return idx;
  }
  return null;
}
function doAct(r, id, move, to){
  const h = r.hand, p = playerOf(r, id);
  const lg = legalFor(r, p);
  if (move === 'fold'){ p.folded = true; p.lastLabel = '弃牌'; feed(r, id, '弃牌', true); }
  else if (move === 'check'){ p.lastLabel = '过牌'; feed(r, id, '过牌'); }
  else if (move === 'call'){
    const pay = lg.toCall;
    p.stack -= pay; p.streetBet += pay; p.totalBet += pay; h.pot += pay;
    if (p.stack === 0){ p.allIn = true; p.lastLabel = '全下跟 ' + p.streetBet; feed(r, id, '全下跟 ' + p.streetBet, true); }
    else { p.lastLabel = h.currentBet > 0 ? '跟 ' + pay : '过牌'; feed(r, id, h.currentBet > 0 ? '跟 ' + pay : '过牌'); }
  } else if (move === 'raise'){
    let target = Math.min(to, p.streetBet + p.stack);
    if (h.currentBet > 0 && target < h.currentBet) target = p.streetBet + p.stack;
    const pay = target - p.streetBet;
    p.stack -= pay; p.streetBet = target; p.totalBet += pay; h.pot += pay;
    const isBet = h.currentBet === 0;
    if (p.stack === 0){ p.allIn = true; p.lastLabel = '全下 ' + p.totalBet; feed(r, id, '全下 ' + p.totalBet, true); }
    else {
      if (target - h.currentBet >= h.minRaise) h.minRaise = target - h.currentBet;
      h.currentBet = target;
      p.lastLabel = (isBet ? '下注 ' : '加注到 ') + target;
      feed(r, id, (isBet ? '下注 ' : '加注到 ') + target, true);
    }
  }
  p.hasActed = true;
  const live = alive(r);
  if (live.length === 1){
    const w = live[0];
    w.stack += h.pot;
    feed(r, w.id, '收下底池 ' + h.pot, true);
    finishHand(r);
    return null;
  }
  const ni = nextActorIdx(r);
  if (ni === null) endStreet(r); else h.actor = ni;
  return null;
}
function endStreet(r){
  const h = r.hand;
  if (h.street >= 3){ openShowdown(r); return; }
  h.street++;
  h.boardN = [0,3,4,5][h.street];
  if (r.mode === 'online'){
    const n = h.street === 1 ? 3 : 1;
    for (let i = 0; i < n; i++) h.cards.push(h.deck.pop());
  }
  h.currentBet = 0; h.minRaise = r.bb;
  r.players.forEach(p => { if (!p.folded){ p.streetBet = 0; p.hasActed = false; } });
  feed(r, -1, '—— ' + ['翻牌前','翻牌','转牌','河牌'][h.street] + ' ——');
  const n = h.order.length;
  for (let i = 1; i <= n; i++){
    const idx = (h.order.indexOf(r.button) + i) % n;
    const p = playerOf(r, h.order[idx]);
    if (!p.folded && !p.allIn){ h.actor = idx; break; }
  }
}
function returnUncalled(r){
  const live = alive(r);
  if (live.length < 2) return;
  const maxLive = Math.max(...live.map(p => p.totalBet));
  const rest = Math.max(0, ...r.players.filter(p => live.indexOf(p) < 0).map(p => p.totalBet),
    ...live.map(p => p.totalBet).filter(v => v < maxLive));
  const excess = maxLive - rest;
  if (excess > 0){
    const b = live.find(p => p.totalBet === maxLive);
    b.stack += excess; b.totalBet -= excess; r.hand.pot -= excess;
    feed(r, b.id, '未被跟注，退回 ' + excess);
  }
}
function buildPots(r){
  const contribs = r.players.filter(p => p.totalBet > 0).map(p => ({ id: p.id, amt: p.totalBet }));
  const levels = [...new Set(contribs.map(c => c.amt))].sort((a,b) => a - b);
  const pots = []; let prev = 0;
  for (const lv of levels){
    const amt = contribs.reduce((s,c) => s + Math.min(c.amt, lv) - Math.min(c.amt, prev), 0);
    const eligible = r.players.filter(p => !p.folded && !p.out && !leftOf(r, p.id) && p.totalBet >= lv).map(p => p.id);
    if (amt > 0) pots.push({ amt, eligible });
    prev = lv;
  }
  if (pots.length > 1){
    const same = pots.every(x => x.eligible.length === pots[0].eligible.length && x.eligible.every(id => pots[0].eligible.indexOf(id) >= 0));
    if (same) return [{ amt: pots.reduce((s,x) => s + x.amt, 0), eligible: pots[0].eligible.slice() }];
  }
  return pots;
}
function award(r, pot, ids){
  const share = Math.floor(pot.amt / ids.length);
  let rest = pot.amt - share * ids.length;
  ids.forEach(id => { const w = playerOf(r, id); w.stack += share + (rest > 0 ? 1 : 0); if (rest > 0) rest--; });
}
function finishHand(r){
  const order = r.players.filter(p => !p.out && !leftOf(r, p.id)).map(p => p.id);
  if (order.length > 1) r.button = order[(order.indexOf(r.button) + 1) % order.length];
  r.hand = null;
}
function openShowdown(r){
  const h = r.hand;
  h.done = true;
  returnUncalled(r);
  const pots = buildPots(r);
  if (r.mode === 'online'){
    const live = alive(r);
    live.forEach(p => { p.res = best5(p.hole.concat(h.cards)); });
    let top = null;
    pots.forEach(pot => {
      const max = Math.max(...pot.eligible.map(id => playerOf(r, id).res.score));
      const winners = pot.eligible.filter(id => playerOf(r, id).res.score === max);
      award(r, pot, winners);
      if (!top) top = winners;
    });
    r.lastWinners = top || [];
    if (top) feed(r, top[0], '赢得 ' + pots.reduce((s,x) => s + x.amt, 0) + ' · ' + playerOf(r, top[0]).res.name, true);
    finishHand(r);
  } else {
    r.pendingAward = pots;
    feed(r, -1, '—— 摊牌 · 现实里亮牌 ——');
  }
}
/* ── 动作分发 ── */
function applyAction(r, pid, action){
  const isHost = r.hostId === pid;
  const me = playerOf(r, pid);
  let err = null;
  switch (action.type){
    case 'start_hand':
      if (r.hand) err = '本手进行中';
      else err = startHand(r);
      break;
    case 'act':
      if (!r.hand || r.hand.done) err = '当前无进行中的手';
      else if (r.hand.order[r.hand.actor] !== pid) err = '还没轮到你';
      else err = doAct(r, pid, action.move, action.to || 0);
      break;
    case 'rebuy':
      me.stack += action.chips;
      r.events.push({ ts: nowHM(), type: 'rebuy', pid, chips: action.chips, confirmedBy: '自查' });
      break;
    case 'take':
      if (action.chips > me.stack) err = '筹码不足';
      else { me.stack -= action.chips; r.events.push({ ts: nowHM(), type: 'take', pid, chips: action.chips, confirmedBy: '自查' }); }
      break;
    case 'cashout':
      if (r.hand && !r.hand.done){ me.folded = true; me.pendingLeave = true; }
      else {
        r.events.push({ ts: nowHM(), type: 'cashout', pid, chips: me.stack, confirmedBy: '自查' });
        me.out = true;
        if (r.hand && alive(r).length === 1){ const w = alive(r)[0]; w.stack += r.hand.pot; r.hand.pot = 0; finishHand(r); }
      }
      break;
    case 'award':
      if (!isHost || !r.pendingAward) err = '无可判定的池';
      else {
        const pot = r.pendingAward[action.potIdx || 0];
        award(r, pot, action.sel);
        r.pendingAward.shift();
        if (!r.pendingAward.length) r.pendingAward = null;
        if (!r.pendingAward) finishHand(r);
      }
      break;
    default: err = '未知动作';
  }
  if (me && me.pendingLeave && r.hand === null && !me.out){
    me.pendingLeave = false;
    r.events.push({ ts: nowHM(), type: 'cashout', pid, chips: me.stack, confirmedBy: '自查' });
    me.out = true;
  }
  return err;
}
/* ── 快照（按玩家过滤底牌）── */
function snapshot(r, pid){
  const pub = p => {
    const o = { id: p.id, name: p.name, suit: p.suit, stack: p.stack, buyin: p.buyin,
      out: p.out, folded: p.folded, streetBet: p.streetBet, totalBet: p.totalBet,
      hasActed: p.hasActed, allIn: p.allIn, lastLabel: p.lastLabel, res: p.res || null };
    if (p.id === pid && p.hole) o.hole = p.hole;
    return o;
  };
  return {
    seq: r.seq, code: r.code, mode: r.mode, sb: r.sb, bb: r.bb, buyinPer: r.buyinPer,
    diffRule: r.diffRule, hostId: r.hostId, button: r.button, handNo: r.handNo,
    players: r.players.map(pub),
    hand: r.hand ? { no: r.hand.no, order: r.hand.order, street: r.hand.street,
      pot: r.hand.pot, currentBet: r.hand.currentBet, minRaise: r.hand.minRaise,
      boardN: r.hand.boardN, cards: (r.mode === 'online' ? r.hand.cards : []),
      actor: r.hand.order[r.hand.actor], done: !!r.hand.done } : null,
    boardCards: r.hand && r.mode === 'online' ? r.hand.cards : [],
    feed: r.feed, events: r.events, payments: r.payments,
    lastWinners: r.lastWinners,
    pendingAward: r.pendingAward ? r.pendingAward.map(x => ({ amt: x.amt, eligible: x.eligible })) : null,
  };
}
function broadcast(r){
  r.seq++;
  saveRoom(r);
  r.conns.forEach(c => {
    try { c.res.write('data: ' + JSON.stringify(snapshot(r, c.pid)) + '\n\n'); } catch(e){}
  });
}

/* ── HTTP ── */
function json(res, code, obj){
  res.writeHead(code, {
    'Content-Type': 'application/json; charset=utf-8',
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Methods': 'GET,POST,OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type'
  });
  res.end(JSON.stringify(obj));
}
function readBody(req){
  return new Promise((resolve) => {
    let d = '';
    req.on('data', c => d += c);
    req.on('end', () => { try { resolve(JSON.parse(d || '{}')); } catch(e){ resolve({}); } });
  });
}
const server = http.createServer(async (req, res) => {
  const u = new URL(req.url, 'http://x');
  const m = u.pathname.match(/^\/api\/rooms\/(\d{4})\/(join|state|stream|act)$/);
  if (req.method === 'GET' && (u.pathname === '/' || u.pathname === '/index.html')){
    try {
      const html = fs.readFileSync(path.join(__dirname, 'index.html'));
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
      res.end(html);
    } catch(e){ res.writeHead(404); res.end('index.html 缺失'); }
    return;
  }
  if (req.method === 'OPTIONS'){ json(res, 204, {}); return; }
  if (req.method === 'POST' && u.pathname === '/api/rooms'){
    const b = await readBody(req);
    const { room, player } = mkRoom(String(b.name || '房主').slice(0,12), b.mode === 'score' ? 'score' : 'online',
      +b.sb || 2, +b.bb || 5, +b.buyinPer || 200);
    room.hostId = player.id;
    const token = tok();
    room.tokens = { [player.id]: token };
    broadcast(room);
    json(res, 200, { code: room.code, playerId: player.id, token });
    return;
  }
  if (m){
    const code = m[1], op = m[2];
    const r = loadRoom(code);
    if (!r){ json(res, 404, { error: '房间不存在' }); return; }
    if (op === 'join'){
      const b = await readBody(req);
      if (r.players.filter(p => !p.out).length >= 9){ json(res, 400, { error: '满座（9人）' }); return; }
      if (r.hand && !r.hand.done){ json(res, 400, { error: '本手进行中，稍后加入' }); return; }
      const p = mkPlayer(r.nextPid++, String(b.name || '玩家').slice(0,12), r.buyinPer);
      r.players.push(p);
      r.events.push({ ts: nowHM(), type: 'buyin', pid: p.id, chips: r.buyinPer, confirmedBy: '自查' });
      const token = tok();
      r.tokens[p.id] = token;
      broadcast(r);
      json(res, 200, { playerId: p.id, token, code });
      return;
    }
    let pid = +u.searchParams.get('pid') || 0;
    let token = u.searchParams.get('token') || '';
    let body = {};
    if (op === 'act'){
      body = await readBody(req);
      pid = pid || +body.pid || 0;
      token = token || body.token || '';
    }
    if (!r.tokens[pid] || r.tokens[pid] !== token){ json(res, 403, { error: '身份校验失败' }); return; }
    if (op === 'state'){ json(res, 200, snapshot(r, pid)); return; }
    if (op === 'stream'){
      res.writeHead(200, {
        'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache',
        'Connection': 'keep-alive', 'Access-Control-Allow-Origin': '*'
      });
      res.write('data: ' + JSON.stringify(snapshot(r, pid)) + '\n\n');
      const conn = { pid, res };
      r.conns.add(conn);
      const hb = setInterval(() => { try { res.write(': hb\n\n'); } catch(e){} }, 15000);
      req.on('close', () => { clearInterval(hb); r.conns.delete(conn); });
      return;
    }
    if (op === 'act'){
      const err = applyAction(r, pid, body.action || {});
      broadcast(r);
      const snap = snapshot(r, pid);
      json(res, err ? 400 : 200, err ? { error: err, state: snap } : { ok: true, seq: r.seq, state: snap });
      return;
    }
  }
  json(res, 404, { error: 'not found' });
});
server.listen(PORT, () => console.log('码桌后端 http://0.0.0.0:' + PORT + '  数据目录 ' + DATA));
