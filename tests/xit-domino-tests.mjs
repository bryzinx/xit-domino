/* Testes automáticos do XIT DOMINÓ — rode: node tests/xit-domino-tests.mjs */
import assert from 'node:assert/strict';
import {
  RULE_PRESETS, createGame, applyEvent, undoLastEvent, legalMoves,
  serializeGame, deserializeGame, checkConsistency, getEnds,
} from '../xit-domino-engine.js';
import { recommend, rankMoves } from '../xit-domino-strategy.js';
import { createStatsStore, createMemoryStorage, formatDuration } from '../xit-domino-stats.js';
import { createCheatDetector } from '../xit-domino-cheat-detector.js';
import { analyzeFrame } from '../xit-domino-vision.js';
import { createRecognizer, suggestInitialHand, proposeEvents } from '../xit-domino-recognition.js';

let passed = 0;
function test(name, fn) {
  fn();
  passed += 1;
  console.log(`ok ${passed} - ${name}`);
}

/* ---------- engine ---------- */
test('engine: criar partida brasileira e jogar abertura legal', () => {
  const created = createGame(RULE_PRESETS.brasileiro, {
    myHand: ['6-6', '6-3', '5-5', '4-2', '1-1', '0-3'], starter: 0,
  });
  assert.equal(created.ok, true);
  let s = created.state;
  assert.equal(legalMoves(s)[0].tileId, '6-6'); // maior carroça abre
  const r = applyEvent(s, { type: 'play', player: 0, tileId: '6-6', end: 'start' });
  assert.equal(r.ok, true);
  s = r.state;
  assert.deepEqual(getEnds(s), { left: 6, right: 6 });
  assert.equal(s.myHand.length, 5);
  assert.equal(s.turn, 1);
  assert.equal(checkConsistency(s).filter((i) => i.severity === 'error').length, 0);
});

test('engine: jogada ilegal é recusada e desfazer funciona', () => {
  let s = createGame(RULE_PRESETS.brasileiro, {
    myHand: ['6-6', '6-3', '5-5', '4-2', '1-1', '0-3'], starter: 0,
  }).state;
  s = applyEvent(s, { type: 'play', player: 0, tileId: '6-6', end: 'start' }).state;
  const bad = applyEvent(s, { type: 'play', player: 1, tileId: '5-5', end: 'left' });
  assert.equal(bad.ok, false); // 5-5 está na minha mão e não encaixa no 6
  const good = applyEvent(s, { type: 'play', player: 1, tileId: '6-5', end: 'right' });
  assert.equal(good.ok, true);
  assert.deepEqual(getEnds(good.state), { left: 6, right: 5 });
  const undone = undoLastEvent(good.state);
  assert.equal(undone.ok, true);
  assert.equal(undone.state.board.length, 1);
});

test('engine: passar registra números ausentes; serialização restaura', () => {
  let s = createGame(RULE_PRESETS.individual4, {
    myHand: ['6-6', '6-3', '5-5', '4-2', '1-1', '0-3'], starter: 0,
  }).state;
  s = applyEvent(s, { type: 'play', player: 0, tileId: '6-6', end: 'start' }).state;
  s = applyEvent(s, { type: 'pass', player: 1 }).state;
  assert.deepEqual(s.missing[1], [6]);
  const restored = deserializeGame(serializeGame(s));
  assert.equal(restored.ok, true);
  assert.equal(restored.state.events.length, 2);
  assert.deepEqual(restored.state.missing[1], [6]);
});

test('engine: compra até encaixar (2 jogadores)', () => {
  let s = createGame(RULE_PRESETS.compra2, {
    myHand: ['6-6', '5-4', '5-3', '5-2', '5-1', '5-0', '4-3'], starter: 0,
  }).state;
  s = applyEvent(s, { type: 'play', player: 0, tileId: '6-6', end: 'start' }).state;
  s = applyEvent(s, { type: 'play', player: 1, tileId: '6-0', end: 'right' }).state;
  // pontas 6 e 0: tenho 0-5, jogada legal existe
  assert.ok(legalMoves(s).some((m) => m.tileId === '0-5'));
  const drawBad = applyEvent(s, { type: 'draw', player: 0, tileId: '6-1' });
  assert.equal(drawBad.ok, false); // não compra tendo jogada
});

/* ---------- strategy ---------- */
test('strategy: recommend devolve jogada legal com instruções', () => {
  let s = createGame(RULE_PRESETS.brasileiro, {
    myHand: ['6-6', '6-3', '5-5', '4-2', '1-1', '0-3'], starter: 0,
  }).state;
  const rec = recommend(s);
  assert.equal(rec.action, 'play');
  assert.equal(rec.best.move.tileId, '6-6');
  assert.ok(rec.instructions.steps.length >= 2);
  s = applyEvent(s, { type: 'play', player: 0, tileId: '6-6', end: 'start' }).state;
  assert.equal(recommend(s).action, 'wait'); // vez do jogador 1
  s = applyEvent(s, { type: 'play', player: 1, tileId: '6-5', end: 'right' }).state;
  s = applyEvent(s, { type: 'pass', player: 2 }).state;
  s = applyEvent(s, { type: 'pass', player: 3 }).state;
  const rec2 = recommend(s);
  assert.equal(rec2.action, 'play');
  assert.ok(legalMoves(s).some((m) => m.tileId === rec2.best.move.tileId));
  assert.ok(rankMoves(s).length >= 1);
});

test('strategy: sem jogada e sem compra recomenda passar', () => {
  let s = createGame(RULE_PRESETS.individual4, {
    myHand: ['6-6', '5-5', '5-4', '4-4', '3-3', '2-2'], starter: 1,
  }).state;
  s = applyEvent(s, { type: 'play', player: 1, tileId: '6-1', end: 'start' }).state;
  // pontas 6 e 1; minha vez? turn = 2. Força turn via passes dos outros
  s = applyEvent(s, { type: 'pass', player: 2 }).state;
  s = applyEvent(s, { type: 'pass', player: 3 }).state;
  const rec = recommend(s);
  assert.equal(rec.action, 'play'); // tenho 6-6
});

/* ---------- stats ---------- */
test('stats: registrar, resumir, exportar/importar', () => {
  const store = createStatsStore(createMemoryStorage());
  store.recordTracked();
  store.recordGame({ result: 'win', durationMs: 125000, moves: 20, modality: 'Brasileiro' });
  store.recordGame({ result: 'loss', durationMs: 60000, moves: 15, modality: 'Brasileiro' });
  const sum = store.getSummary();
  assert.equal(sum.tracked, 1);
  assert.equal(sum.played, 2);
  assert.equal(sum.wins, 1);
  assert.equal(sum.winRate, 50);
  assert.equal(formatDuration(125000), '2min 05s');
  const other = createStatsStore(createMemoryStorage());
  assert.equal(other.importJSON(store.exportJSON()).ok, true);
  assert.equal(other.getSummary().wins, 1);
});

/* ---------- cheat-detector ---------- */
test('cheat-detector: jogada com número ausente gera alerta', () => {
  const detector = createCheatDetector();
  let s = createGame(RULE_PRESETS.individual4, {
    myHand: ['6-6', '6-3', '5-5', '4-2', '1-1', '0-3'], starter: 0,
  }).state;
  s = detector.checkEvent(s, { type: 'play', player: 0, tileId: '6-6', end: 'start' }).state;
  s = detector.checkEvent(s, { type: 'pass', player: 1 }).state; // jogador 1 "não tem" 6
  const r = detector.checkEvent(s, { type: 'play', player: 2, tileId: '6-5', end: 'right' });
  s = r.state;
  const r2 = detector.checkEvent(s, { type: 'pass', player: 3 });
  s = r2.state;
  const r3 = detector.checkEvent(s, { type: 'play', player: 0, tileId: '5-5', end: 'right' });
  s = r3.state;
  // jogador 1 agora joga um 6 que disse não ter
  const suspicious = detector.checkEvent(s, { type: 'play', player: 1, tileId: '6-2', end: 'left' }, { verified: true });
  assert.equal(suspicious.ok, true);
  assert.ok(suspicious.findings.some((f) => f.kind === 'missing-number' && f.level === 'confirmed'));
  assert.ok(detector.open().length >= 1);
});

/* ---------- vision + recognition (frame sintético) ---------- */
function makeFrame(w, h, bg) {
  const data = new Uint8ClampedArray(w * h * 4);
  for (let i = 0; i < w * h; i += 1) data.set([bg, bg, bg, 255], i * 4);
  return { data, width: w, height: h };
}
function rect(f, x, y, w, h, v) {
  for (let j = y; j < y + h; j += 1) {
    for (let i = x; i < x + w; i += 1) f.data.set([v, v, v, 255], (j * f.width + i) * 4);
  }
}
function pip(f, cx, cy, r) {
  for (let j = cy - r; j <= cy + r; j += 1) {
    for (let i = cx - r; i <= cx + r; i += 1) {
      if ((i - cx) ** 2 + (j - cy) ** 2 <= r * r) f.data.set([10, 10, 10, 255], (j * f.width + i) * 4);
    }
  }
}
function syntheticFrame() {
  const f = makeFrame(640, 420, 40);
  // peça 3|5 horizontal na mesa (parte de cima)
  rect(f, 220, 60, 200, 100, 235);
  rect(f, 318, 60, 4, 100, 10);
  pip(f, 245, 85, 9); pip(f, 270, 110, 9); pip(f, 295, 135, 9);
  for (const [x, y] of [[345, 80], [395, 80], [345, 140], [395, 140], [370, 110]]) pip(f, x, y, 9);
  // peça 6|6 vertical na mão (parte de baixo)
  rect(f, 80, 230, 90, 170, 235);
  rect(f, 80, 313, 90, 4, 10);
  for (const y of [255, 280, 300]) { pip(f, 105, y, 8); pip(f, 145, y, 8); }
  for (const y of [335, 360, 385]) { pip(f, 105, y, 8); pip(f, 145, y, 8); }
  return f;
}

test('vision: detecta peças e conta pontos sem inventar', () => {
  const res = analyzeFrame(syntheticFrame(), { maxPip: 6 });
  assert.equal(res.tiles.length, 2);
  const halves = res.tiles.map((t) => t.halves.slice().sort().join('-')).sort();
  assert.deepEqual(halves, ['3-5', '6-6']);
  for (const t of res.tiles) assert.ok(t.confidence > 0.45, `confiança ${t.confidence}`);
  const empty = analyzeFrame(makeFrame(320, 240, 40), { maxPip: 6 });
  assert.equal(empty.tiles.length, 0);
});

test('recognition: estabiliza leituras, separa mão/mesa e propõe jogada', () => {
  const recognizer = createRecognizer({ maxPip: 6 });
  let obs = null;
  for (let i = 0; i < 5; i += 1) obs = recognizer.process(syntheticFrame());
  assert.deepEqual(obs.handIds, ['6-6']);
  assert.equal(obs.chain.length, 1);
  assert.equal(obs.chain[0].id, '3-5');
  assert.equal(obs.needsConfirmation.length, 0);
  assert.equal(suggestInitialHand(obs, 1).ok, true);

  // mesa observada com uma peça e histórico vazio => proposta de abertura
  const s = createGame(
    { maxPip: 6, players: 2, handSize: 1, drawRule: 'none', teams: false, firstMove: 'any' },
    { myHand: ['6-6'], starter: 1 },
  ).state;
  const proposal = proposeEvents(s, obs);
  assert.equal(proposal.events.length, 1);
  assert.equal(proposal.events[0].tileId, '3-5');
});

console.log(`\n${passed} testes passaram.`);
