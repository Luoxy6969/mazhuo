const BASE = 'http://127.0.0.1:8788';
const post = async (p, body) => (await fetch(BASE + p, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body || {}) })).json();
const get = async p => (await fetch(BASE + p)).json();
(async () => {
  const r = await post('/api/rooms', { name: '阿哲', mode: 'online', sb: 2, bb: 5, buyinPer: 500 });
  console.log('CREATE', JSON.stringify(r));
  const j = await post(`/api/rooms/${r.code}/join`, { name: '阿豪' });
  console.log('JOIN', JSON.stringify(j));
  const a = await post(`/api/rooms/${r.code}/act`, { pid: r.playerId, token: r.token, action: { type: 'start_hand' } });
  console.log('START', JSON.stringify(a));
  const s = await get(`/api/rooms/${r.code}/state?pid=${r.playerId}&token=${r.token}`);
  const mine = s.players.find(p => p.id === 1), opp = s.players.find(p => p.id === 2);
  console.log('STATE', JSON.stringify({ handNo: s.handNo, street: s.hand.street, pot: s.hand.pot,
    actor: s.players.find(p => p.id === s.hand.actor).name,
    myHole: mine.hole, oppHoleHidden: !opp.hole }));
  const b = await post(`/api/rooms/${r.code}/act`, { pid: j.playerId, token: j.token, action: { type: 'act', move: 'call' } });
  console.log('OPP-CALL', JSON.stringify(b));
  const s2 = await get(`/api/rooms/${r.code}/state?pid=${r.playerId}&token=${r.token}`);
  console.log('POT-AFTER', s2.hand.pot, 'SEQ', s2.seq);
})().catch(e => console.log('ERR', e.message));
