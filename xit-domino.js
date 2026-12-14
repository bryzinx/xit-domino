/* ==========================================================================
 * XIT DOMINÓ — xit-domino.js (aplicativo principal / orquestrador)
 * Liga a interface (index.html + xit-domino-ui.js) aos motores:
 * engine (regras), strategy (melhor jogada), stats, cheat-detector,
 * camera e recognition/vision. Tudo roda no aparelho; nada é enviado
 * a servidores.
 * ========================================================================== */

import {
  RULE_PRESETS, normalizeConfig, createGame, applyEvent, undoLastEvent,
  serializeGame, deserializeGame, getEnds, boardIds, parseTile, fmtTile,
  pipCount, checkConsistency,
} from './xit-domino-engine.js';
import { recommend } from './xit-domino-strategy.js';
import { createStatsStore } from './xit-domino-stats.js';
import { createCheatDetector } from './xit-domino-cheat-detector.js';
import { createCamera, importImageFile, cameraSupport } from './xit-domino-camera.js';
import {
  createRecognizer, defaultCalibration, suggestInitialHand, proposeEvents,
} from './xit-domino-recognition.js';
import { analyzeFrame } from './xit-domino-vision.js';
import {
  $, el, clear, toast, showModal, openTilePicker, openChoice, setScreen,
  formatClock, renderStats, renderStatsPanel, renderHistory, renderTileList,
  renderChain, renderDashboard, renderBestMove, renderAlerts, drawOverlay,
  playerName, dominoSVG,
} from './xit-domino-ui.js';

const SAVE_KEY = 'xit-domino:game:v1';
const SETTINGS_KEY = 'xit-domino:settings:v1';
const CAL_KEY = 'xit-domino:calibration:v1';

const storage = {
  get(key) { try { return localStorage.getItem(key); } catch (e) { return null; } },
  set(key, value) { try { localStorage.setItem(key, value); } catch (e) { /* sem persistência */ } },
  remove(key) { try { localStorage.removeItem(key); } catch (e) { /* ignora */ } },
};

const stats = createStatsStore();
const detector = createCheatDetector();

const settings = { autoApply: true, snapshots: false, ...JSON.parse(storage.get(SETTINGS_KEY) || '{}') };
detector.setSnapshotAllowed(settings.snapshots === true);

let calibration = { ...defaultCalibration(), ...JSON.parse(storage.get(CAL_KEY) || '{}') };

let config = null;          // configuração da partida em montagem/andamento
let game = null;            // estado do engine (null na fase de distribuição)
let dealHand = [];          // peças escolhidas para a minha mão
let starter = 0;
let recognizer = null;
let observation = null;     // última observação da câmera
let startedAt = 0;          // início da partida (ms)
let elapsedBase = 0;        // tempo acumulado de sessões anteriores
let resultRecorded = false;
let calibrating = null;     // 'hand' | 'table' | null
let ignoredProposalSig = '';
let lastAutoSig = '';
let camera = null;
let timerId = null;

const elapsedMs = () => (startedAt ? elapsedBase + (Date.now() - startedAt) : elapsedBase);

/* ==========================================================================
 * Persistência da partida
 * ========================================================================== */
function saveGame() {
  if (!game || game.status !== 'playing') return;
  storage.set(SAVE_KEY, JSON.stringify({
    game: serializeGame(game), elapsedMs: elapsedMs(), savedAt: Date.now(),
  }));
}

function loadSavedGame() {
  const raw = storage.get(SAVE_KEY);
  if (!raw) return null;
  try {
    const data = JSON.parse(raw);
    const restored = deserializeGame(data.game);
    if (!restored.ok || restored.state.status !== 'playing') return null;
    return { state: restored.state, elapsedMs: data.elapsedMs || 0 };
  } catch (e) {
    return null;
  }
}

function refreshResumeButton() {
  $('btn-resume').classList.toggle('hidden', !loadSavedGame());
}

/* ==========================================================================
 * Tela inicial e estatísticas
 * ========================================================================== */
function refreshHome() {
  const summary = stats.getSummary();
  renderStats(summary);
  renderStatsPanel(summary);
  refreshResumeButton();
}

function download(filename, text, type = 'application/json') {
  const blob = new Blob([text], { type });
  const url = URL.createObjectURL(blob);
  const a = el('a', { href: url, download: filename });
  document.body.append(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 4000);
}

/* ==========================================================================
 * Ajustes
 * ========================================================================== */
function openSettings() {
  const body = el('div');
  const toggle = (label, hint, value, onChange) => {
    const input = el('input', { type: 'checkbox' });
    input.checked = value === true;
    input.addEventListener('change', () => onChange(input.checked));
    return el('div', { class: 'setting-row' },
      el('div', {}, el('div', { text: label }), el('span', { class: 'note', text: hint })),
      el('label', { class: 'switch' }, input, el('span', { class: 'track' })));
  };
  body.append(
    toggle('Aplicar jogadas da câmera automaticamente',
      'Só quando a leitura estiver estável e sem dúvida de quem jogou.',
      settings.autoApply, (v) => { settings.autoApply = v; persistSettings(); }),
    toggle('Guardar captura nos alertas',
      'A imagem fica só neste aparelho, na memória da sessão.',
      settings.snapshots, (v) => {
        settings.snapshots = v; persistSettings(); detector.setSnapshotAllowed(v);
      }),
    toggle('Peças escuras sobre mesa clara',
      'Desligado = peças claras sobre mesa escura (padrão).',
      calibration.tilePolarity === 'dark', (v) => {
        calibration.tilePolarity = v ? 'dark' : 'light';
        persistCalibration();
        if (recognizer) recognizer.setCalibration(calibration);
      }),
  );
  const range = el('input', { type: 'range', min: -40, max: 40, step: 2, value: calibration.thresholdOffset || 0 });
  const rangeLabel = el('span', { class: 'note', text: `Ajuste de contraste da câmera: ${range.value}` });
  range.addEventListener('input', () => {
    calibration.thresholdOffset = Number(range.value);
    rangeLabel.textContent = `Ajuste de contraste da câmera: ${range.value}`;
    persistCalibration();
    if (recognizer) recognizer.setCalibration(calibration);
  });
  body.append(el('div', { class: 'setting-row' }, el('div', {}, rangeLabel, range)));
  showModal({
    title: 'Ajustes',
    body,
    actions: [
      {
        label: 'Apagar partida salva', kind: 'danger',
        onClick: () => { storage.remove(SAVE_KEY); refreshResumeButton(); toast('Partida salva apagada.'); },
      },
      { label: 'Fechar', kind: 'primary' },
    ],
  });
}

function persistSettings() { storage.set(SETTINGS_KEY, JSON.stringify(settings)); }
function persistCalibration() { storage.set(CAL_KEY, JSON.stringify(calibration)); }

/* ==========================================================================
 * Assistente de configuração (7 perguntas)
 * ========================================================================== */
const wizard = { step: 0, answers: null };

function defaultAnswers() {
  const p = RULE_PRESETS.brasileiro;
  return { preset: 'brasileiro', ...p };
}

const WIZARD_STEPS = [
  {
    key: 'preset',
    question: 'Qual é a modalidade da partida?',
    help: 'Escolha uma regra pronta ou monte a sua nas próximas perguntas.',
    options: () => [
      ...Object.values(RULE_PRESETS).map((p) => ({
        value: p.id, label: p.name,
        sub: `Duplo-${p.maxPip} • ${p.players} jogadores • ${p.handSize} peças${p.teams ? ' • duplas' : ''}${p.drawRule === 'none' ? ' • sem compra' : ' • com compra'}`,
      })),
      { value: 'custom', label: 'Personalizada', sub: 'Você define tudo nas próximas perguntas' },
    ],
    apply: (a, v) => {
      a.preset = v;
      if (RULE_PRESETS[v]) Object.assign(a, RULE_PRESETS[v], { preset: v });
    },
  },
  {
    key: 'maxPip',
    question: 'Qual é o conjunto de peças?',
    help: 'Duplo-6 tem 28 peças; duplo-9, 55; duplo-12, 91.',
    options: () => [6, 9, 12].map((n) => ({ value: n, label: `Duplo-${n}` })),
  },
  {
    key: 'players',
    question: 'Quantos jogadores?',
    help: 'Contando com você.',
    options: () => [2, 3, 4].map((n) => ({ value: n, label: `${n} jogadores` })),
  },
  {
    key: 'handSize',
    question: 'Quantas peças cada um recebe?',
    help: 'O restante fica no monte (ou dorme, sem compra).',
    options: (a) => {
      const total = ((a.maxPip + 1) * (a.maxPip + 2)) / 2;
      const max = Math.floor(total / a.players);
      const list = [];
      for (let n = 3; n <= Math.min(max, 15); n += 1) list.push({ value: n, label: `${n} peças` });
      return list;
    },
  },
  {
    key: 'drawRule',
    question: 'Como funciona a compra?',
    help: 'Sem compra: quem não tem peça passa a vez.',
    options: () => [
      { value: 'none', label: 'Sem compra', sub: 'Passa a vez quando não encaixa' },
      { value: 'single', label: 'Compra 1 peça', sub: 'Compra uma; se não encaixar, passa' },
      { value: 'until-playable', label: 'Compra até encaixar', sub: 'Compra do monte até poder jogar' },
    ],
  },
  {
    key: 'teams',
    question: 'É em duplas?',
    help: 'Duplas só com 4 jogadores: seu parceiro fica na frente (posição 3).',
    options: (a) => (a.players === 4
      ? [{ value: true, label: 'Sim, em duplas' }, { value: false, label: 'Não, cada um por si' }]
      : [{ value: false, label: 'Não (duplas exigem 4 jogadores)' }]),
  },
  {
    key: 'firstMove',
    question: 'Quem abre a partida e com qual peça?',
    help: 'Na tela seguinte você informa sua mão e quem começa.',
    options: () => [
      { value: 'highest-double', label: 'Maior carroça', sub: 'Quem tiver a maior carroça abre com ela' },
      { value: 'any', label: 'Qualquer peça', sub: 'Quem começa escolhe a peça de abertura' },
    ],
  },
];

function startWizard() {
  if (camera) camera.stop();
  wizard.step = 0;
  wizard.answers = defaultAnswers();
  setScreen('setup');
  renderWizardStep();
}

function renderWizardStep() {
  const step = WIZARD_STEPS[wizard.step];
  const a = wizard.answers;
  $('setup-step-label').textContent = `${wizard.step + 1}/${WIZARD_STEPS.length}`;
  $('setup-progress-bar').style.width = `${((wizard.step + 1) / WIZARD_STEPS.length) * 100}%`;
  $('setup-question').textContent = step.question;
  $('setup-help').textContent = step.help || '';
  $('setup-error').classList.add('hidden');
  $('setup-next').textContent = wizard.step === WIZARD_STEPS.length - 1 ? 'DEFINIR MINHA MÃO' : 'PRÓXIMO';
  const box = $('setup-options');
  clear(box);
  for (const opt of step.options(a)) {
    const selected = a[step.key] === opt.value;
    const btn = el('button', {
      class: `btn btn-ghost option-btn${selected ? ' selected' : ''}`, type: 'button',
      onclick: () => {
        if (step.apply) step.apply(a, opt.value);
        else a[step.key] = opt.value;
        if (step.key !== 'preset') a.preset = 'custom';
        if (a.players !== 4) a.teams = false;
        renderWizardStep();
      },
    }, opt.label, opt.sub ? el('span', { class: 'opt-sub', text: opt.sub }) : null);
    box.append(btn);
  }
}

function wizardNext() {
  const a = wizard.answers;
  const { preset, ...cfg } = a;
  const norm = normalizeConfig({ ...cfg, id: preset, name: preset === 'custom' ? 'Personalizada' : cfg.name });
  if (!norm.ok) {
    const err = $('setup-error');
    err.textContent = norm.errors[0];
    err.classList.remove('hidden');
    return;
  }
  if (wizard.step < WIZARD_STEPS.length - 1) {
    wizard.step += 1;
    renderWizardStep();
    return;
  }
  beginDeal(norm.config);
}

/* ==========================================================================
 * Fase de distribuição (definir mão e quem começa)
 * ========================================================================== */
function newRecognizer() {
  recognizer = createRecognizer(config, { calibration });
  observation = null;
  ignoredProposalSig = '';
  lastAutoSig = '';
}

function enterGameScreen() {
  setScreen('game');
  ensureCamera();
  startTimer();
  renderGame();
}

function beginDeal(cfg) {
  config = cfg;
  game = null;
  dealHand = [];
  starter = 0;
  resultRecorded = false;
  elapsedBase = 0;
  startedAt = 0;
  detector.reset();
  newRecognizer();
  enterGameScreen();
  toast('Informe suas peças: pela câmera ou manualmente.');
}

function renderDeal() {
  const panel = $('deal-panel');
  panel.classList.remove('hidden');
  $('play-panel').classList.add('hidden');
  $('game-phase').textContent = 'DISTRIBUIÇÃO';
  $('deal-help').textContent =
    `${config.name} • duplo-${config.maxPip} • ${config.players} jogadores • `
    + `sua mão tem ${config.handSize} peças (${dealHand.length}/${config.handSize} escolhidas). `
    + 'Toque numa peça escolhida para removê-la.';
  const handBox = $('deal-hand');
  clear(handBox);
  if (!dealHand.length) handBox.append(el('span', { class: 'note', text: 'Nenhuma peça escolhida ainda.' }));
  for (const id of dealHand.slice().sort()) {
    const t = parseTile(id);
    const btn = el('button', {
      class: 'tile-btn', type: 'button', 'aria-label': `Remover peça ${fmtTile(id)}`,
      onclick: () => { dealHand = dealHand.filter((x) => x !== id); renderDeal(); },
    });
    btn.append(dominoSVG(t.a, t.b, { size: 26, vertical: true }));
    handBox.append(btn);
  }
  const starterBox = $('deal-starter');
  clear(starterBox);
  for (let p = 0; p < config.players; p += 1) {
    starterBox.append(el('button', {
      class: `btn btn-ghost option-btn${starter === p ? ' selected' : ''}`, type: 'button',
      text: p === 0 ? 'Eu começo' : `${playerName(p, config)} começa`,
      onclick: () => { starter = p; renderDeal(); },
    }));
  }
}

function dealFromCamera() {
  const suggestion = suggestInitialHand(observation, config.handSize);
  if (!suggestion.ok) {
    toast(suggestion.message, true);
    return;
  }
  dealHand = suggestion.ids;
  $('deal-error').classList.add('hidden');
  renderDeal();
  toast('Mão reconhecida pela câmera. Confira as peças!');
}

function dealAddManual() {
  openTilePicker({
    title: `Adicionar peça (${dealHand.length}/${config.handSize})`,
    maxPip: config.maxPip,
    disabled: new Set(dealHand),
    onPick: (id) => {
      if (dealHand.length >= config.handSize) {
        toast(`Sua mão já tem ${config.handSize} peças.`, true);
        return;
      }
      dealHand.push(id);
      renderDeal();
    },
  });
}

function startMatch() {
  const created = createGame(config, { myHand: dealHand, starter });
  if (!created.ok) {
    const err = $('deal-error');
    err.textContent = created.error.message;
    err.classList.remove('hidden');
    return;
  }
  game = created.state;
  startedAt = Date.now();
  elapsedBase = 0;
  resultRecorded = false;
  detector.reset();
  stats.recordTracked();
  saveGame();
  renderGame();
  toast(starter === 0 ? 'Partida iniciada. Sua vez!' : `Partida iniciada. Vez de ${playerName(starter, config)}.`);
}

/* ==========================================================================
 * Renderização da partida
 * ========================================================================== */
function statusText() {
  if (!game) return 'Definindo a mão';
  if (game.status === 'finished') return `${playerName(game.winner, config)} bateu`;
  if (game.status === 'blocked') return 'Jogo fechado';
  return game.turn === 0 ? 'Sua vez' : `Vez de ${playerName(game.turn, config)}`;
}

function renderGame() {
  if (!config) return;
  if (!game) {
    renderDeal();
    renderAlerts($('alerts'), detector.open(), alertHandlers);
    updateChips();
    return;
  }
  $('deal-panel').classList.add('hidden');
  $('play-panel').classList.remove('hidden');
  $('game-phase').textContent = game.status !== 'playing'
    ? 'ENCERRADA'
    : (game.turn === 0 ? 'SUA VEZ' : `VEZ: ${playerName(game.turn, config).toUpperCase()}`);

  const rec = recommend(game);
  renderBestMove($('best-move'), rec, {
    onConfirm: () => applyAndRender({ type: 'play', player: 0, tileId: rec.best.move.tileId, end: rec.best.move.end }),
    onDraw: () => drawFlow(0),
    onPass: () => applyAndRender({ type: 'pass', player: 0 }),
  });

  const others = [];
  for (let p = 1; p < config.players; p += 1) {
    others.push(`${playerName(p, config)}: ${game.handCounts[p]}`);
  }
  renderDashboard($('dashboard'), {
    elapsed: formatClock(elapsedMs()),
    players: config.players,
    tableCount: game.board.length,
    handCount: game.myHand.length,
    statusText: statusText(),
    ends: getEnds(game),
    othersText: others.join(' • ') || '—',
  });
  renderTileList($('my-tiles'), game.myHand, { size: 26, empty: 'Você não tem mais peças.' });
  renderChain($('table-tiles'), game.board, { size: 20 });
  renderHistory($('history'), game);
  renderAlerts($('alerts'), detector.open(), alertHandlers);

  const issues = checkConsistency(game).filter((i) => i.severity === 'error');
  const chainProblems = [
    ...issues.map((i) => i.message),
    ...((observation && observation.chainProblems) || []).map((p) => p.message),
  ];
  const cp = $('chain-problems');
  cp.textContent = chainProblems.join(' ');
  cp.classList.toggle('hidden', chainProblems.length === 0);
  updateChips();
  drawOverlayNow(rec);
}

function updateChips() {
  const q = observation && observation.quality;
  $('chip-quality').textContent = q ? `Imagem: ${Math.round(q.score * 100)}%` : 'Imagem: —';
  $('chip-recognition').textContent = observation
    ? `Reconhecimento: ${Math.round(observation.recognitionRate * 100)}%`
    : 'Reconhecimento: —';
  $('quality-hints').textContent = q && q.hints.length ? q.hints.join(' ') : '';
}

function drawOverlayNow(rec) {
  const canvas = $('overlay');
  if (!canvas || !$('screen-game').classList.contains('active')) return;
  drawOverlay(canvas, {
    snapshot: observation,
    calibration,
    recommendation: rec || (game ? recommend(game) : null),
    calibrating,
    state: game,
  });
}

function startTimer() {
  if (timerId) return;
  timerId = setInterval(() => {
    $('game-timer').textContent = formatClock(elapsedMs());
    if (game && game.status === 'playing' && $('screen-game').classList.contains('active')) {
      const dash = $('dashboard').querySelector('.dash-item b');
      if (dash) dash.textContent = formatClock(elapsedMs());
    }
  }, 1000);
}

/* ==========================================================================
 * Aplicação de eventos e fim de partida
 * ========================================================================== */
function attachSnapshots(findings) {
  if (!settings.snapshots || !camera || !camera.isActive()) return;
  for (const f of findings) {
    const url = camera.snapshotDataUrl(0.8, { region: f.region, label: f.kind });
    if (url) detector.attachSnapshot(f.id, url);
  }
}

function applyAndRender(event, info = {}) {
  if (!game) return false;
  const result = detector.checkEvent(game, event, info);
  attachSnapshots(result.findings || []);
  if (!result.ok) {
    toast(result.error.message, true);
    renderGame();
    return false;
  }
  game = result.state;
  saveGame();
  renderGame();
  if (game.status !== 'playing') finishMatch();
  return true;
}

const QUOTES = {
  win: ['Dominou a mesa!', 'Estratégia fina, patrão.', 'A mesa é sua.'],
  loss: ['Dessa vez não deu. A próxima é sua.', 'Perder faz parte; o importante é a revanche.'],
  draw: ['Empate: ninguém levou.', 'Jogo fechado e pontos iguais.'],
  abandoned: ['Partida encerrada antes do fim.'],
};

function showResult(result) {
  if (camera) camera.stop();
  const titles = { win: 'VOCÊ GANHOU!', loss: 'VOCÊ PERDEU', draw: 'EMPATE', abandoned: 'PARTIDA ENCERRADA' };
  const emojis = { win: '🏆', loss: '😞', draw: '🤝', abandoned: '🛑' };
  $('result-emoji').textContent = emojis[result];
  $('result-title').textContent = titles[result];
  const quotes = QUOTES[result];
  $('result-quote').textContent = quotes[Math.floor(Math.random() * quotes.length)];
  const summary = stats.getSummary();
  const box = $('result-stats');
  clear(box);
  const stat = (num, label) => el('div', { class: 'stat' },
    el('span', { class: 'stat-num', text: String(num) }),
    el('span', { class: 'stat-label', text: label }));
  box.append(
    stat(formatClock(elapsedMs()), 'Tempo da partida'),
    stat(game ? game.events.length : 0, 'Jogadas registradas'),
    stat(summary.wins, 'Vitórias no total'),
    stat(`${summary.winRate}%`, 'Taxa de vitórias'),
  );
  setScreen('result');
  refreshHome();
}

function recordResult(result) {
  if (resultRecorded) return;
  resultRecorded = true;
  stats.recordGame({
    result,
    durationMs: elapsedMs(),
    moves: game ? game.events.length : 0,
    modality: config ? config.name : '',
  });
  storage.remove(SAVE_KEY);
  showResult(result);
}

function finishMatch() {
  if (!game || resultRecorded) return;
  if (game.status === 'finished') {
    const mine = config.teams ? game.winner % 2 === 0 : game.winner === 0;
    recordResult(mine ? 'win' : 'loss');
    return;
  }
  if (game.status === 'blocked') {
    const myPips = pipCount(game.myHand);
    openChoice({
      title: 'O jogo fechou',
      text: `Você ficou com ${myPips} pontos na mão. Quem tinha menos pontos?`,
      choices: [
        { label: 'Eu ganhei', kind: 'primary', onClick: () => recordResult('win') },
        { label: 'Empate', onClick: () => recordResult('draw') },
        { label: 'Eu perdi', kind: 'danger', onClick: () => recordResult('loss') },
      ],
    });
  }
}

/* ==========================================================================
 * Alertas de irregularidade
 * ========================================================================== */
const alertHandlers = {
  onDismiss: (id) => { detector.dismiss(id); renderGame(); },
  onReview: (id, verdict) => {
    detector.review(id, verdict);
    toast(verdict === 'confirmed' ? 'Irregularidade confirmada.' : 'Marcado como alarme falso.');
    renderGame();
  },
};

/* ==========================================================================
 * Fluxos manuais (registrar jogada / passou / comprou)
 * ========================================================================== */
function choosePlayer(title, onPick) {
  const choices = [];
  for (let p = 0; p < config.players; p += 1) {
    choices.push({
      label: playerName(p, config) + (game && game.turn === p ? ' (vez)' : ''),
      kind: game && game.turn === p ? 'primary' : 'ghost',
      onClick: () => onPick(p),
    });
  }
  choices.push({ label: 'Cancelar' });
  openChoice({ title, choices });
}

function playFlow() {
  if (!game) { toast('Inicie a partida primeiro.', true); return; }
  choosePlayer('Quem jogou?', (player) => {
    const disabled = new Set(boardIds(game));
    if (player !== 0) for (const id of game.myHand) disabled.add(id);
    openTilePicker({
      title: `${playerName(player, config)} jogou qual peça?`,
      maxPip: config.maxPip,
      disabled,
      highlight: player === 0 ? game.myHand : [],
      onPick: (tileId) => {
        if (game.board.length === 0) {
          applyAndRender({ type: 'play', player, tileId, end: 'start' }, { verified: true });
          return;
        }
        const ends = getEnds(game);
        openChoice({
          title: `Onde ${fmtTile(tileId)} foi colocada?`,
          choices: [
            { label: `Ponta esquerda (${ends.left})`, kind: 'primary', onClick: () => applyAndRender({ type: 'play', player, tileId, end: 'left' }, { verified: true }) },
            { label: `Ponta direita (${ends.right})`, kind: 'primary', onClick: () => applyAndRender({ type: 'play', player, tileId, end: 'right' }, { verified: true }) },
            { label: 'Cancelar' },
          ],
        });
      },
    });
  });
}

function passFlow() {
  if (!game) { toast('Inicie a partida primeiro.', true); return; }
  choosePlayer('Quem passou a vez?', (player) => {
    applyAndRender({ type: 'pass', player }, { verified: true });
  });
}

function drawFlow(player) {
  if (!game) { toast('Inicie a partida primeiro.', true); return; }
  if (player === undefined) {
    choosePlayer('Quem comprou uma peça?', (p) => drawFlow(p));
    return;
  }
  if (player !== 0) {
    applyAndRender({ type: 'draw', player }, { verified: true });
    return;
  }
  const disabled = new Set([...boardIds(game), ...game.myHand]);
  openTilePicker({
    title: 'Qual peça você comprou?',
    maxPip: config.maxPip,
    disabled,
    onPick: (tileId) => applyAndRender({ type: 'draw', player: 0, tileId }, { verified: true }),
  });
}

function undoFlow() {
  if (!game) { toast('Nada para desfazer.', true); return; }
  const result = undoLastEvent(game);
  if (!result.ok) { toast(result.error.message, true); return; }
  game = result.state;
  detector.reset();
  ignoredProposalSig = '';
  lastAutoSig = '';
  saveGame();
  renderGame();
  toast('Última jogada desfeita.');
}

function blockFlow() {
  if (!game) { toast('Inicie a partida primeiro.', true); return; }
  openChoice({
    title: 'O jogo fechou?',
    text: 'Use quando ninguém mais consegue jogar.',
    choices: [
      { label: 'Sim, fechou', kind: 'primary', onClick: () => applyAndRender({ type: 'block' }) },
      { label: 'Cancelar' },
    ],
  });
}

function endFlow() {
  if (!game) {
    openChoice({
      title: 'Voltar ao início?',
      choices: [
        { label: 'Sim', kind: 'primary', onClick: () => { setScreen('home'); refreshHome(); } },
        { label: 'Cancelar' },
      ],
    });
    return;
  }
  if (game.status !== 'playing') { finishMatch(); return; }
  openChoice({
    title: 'Encerrar a partida?',
    text: 'Ela será registrada como abandonada nas estatísticas.',
    choices: [
      { label: 'Encerrar', kind: 'danger', onClick: () => recordResult('abandoned') },
      { label: 'Continuar jogando', kind: 'primary' },
    ],
  });
}

/* ==========================================================================
 * Câmera, reconhecimento e propostas
 * ========================================================================== */
function ensureCamera() {
  if (!camera) camera = createCamera({ video: $('video') });
  return camera;
}

function setCameraPlaceholder(message, showButton = true) {
  $('video-placeholder').classList.remove('hidden');
  $('video-message').textContent = message;
  $('btn-camera-start').classList.toggle('hidden', !showButton);
}

async function startCamera(options = {}) {
  ensureCamera();
  const support = cameraSupport();
  if (!support.supported) {
    setCameraPlaceholder(support.reason, false);
    toast(support.reason, true);
    return;
  }
  try {
    setCameraPlaceholder('Abrindo a câmera…', false);
    await camera.start(options);
    $('video-placeholder').classList.add('hidden');
    $('btn-camera-pause').textContent = 'Pausar câmera';
    camera.startLoop(processCameraFrame, 4);
    toast('Câmera ligada. Aponte para a mesa e sua mão.');
  } catch (e) {
    setCameraPlaceholder(e.friendly || e.message);
    toast(e.friendly || e.message, true);
  }
}

function processCameraFrame() {
  if (!camera || !recognizer) return;
  const frame = camera.grabFrame(960);
  if (!frame) return;
  handleObservation(recognizer.process(frame));
}

function handleObservation(obs) {
  observation = obs;
  updateChips();
  if (game && game.status === 'playing') {
    const observed = obs.chain.map((c) => ({
      id: c.id,
      confidence: 0.9,
      verified: c.status === 'confirmed',
      region: c.geom ? {
        x: Math.max(0, (c.geom.cx - c.geom.L / 2) / obs.frameSize.width),
        y: Math.max(0, (c.geom.cy - c.geom.W / 2) / obs.frameSize.height),
        w: c.geom.L / obs.frameSize.width,
        h: c.geom.W / obs.frameSize.height,
      } : null,
    })).filter((o) => o.id);
    const findings = detector.observeBoard(game, observed);
    if (findings.length) {
      attachSnapshots(findings);
      renderAlerts($('alerts'), detector.open(), alertHandlers);
      toast('Irregularidade suspeita detectada. Confira o alerta.', true);
    }
    handleProposal(obs);
  }
  drawOverlayNow();
}

function proposalSignature(obs) {
  return obs.chain.map((c) => c.id || '?').join(',');
}

function handleProposal(obs) {
  const proposal = proposeEvents(game, obs);
  const box = $('proposal');
  if (!proposal.events.length && !proposal.questions.length) {
    box.classList.add('hidden');
    clear(box);
    return;
  }
  const sig = `${proposalSignature(obs)}|${game.events.length}`;
  if (proposal.autoApplicable && settings.autoApply && sig !== lastAutoSig) {
    lastAutoSig = sig;
    const ev = proposal.events[0];
    if (applyAndRender(ev)) {
      toast(`Jogada registrada pela câmera: ${playerName(ev.player, config)} jogou ${fmtTile(ev.tileId)}.`);
    }
    box.classList.add('hidden');
    return;
  }
  if (sig === ignoredProposalSig) { box.classList.add('hidden'); return; }
  clear(box);
  box.classList.remove('hidden');
  box.append(el('h3', { text: 'A câmera viu uma jogada' }));
  for (const ev of proposal.events) {
    box.append(el('p', {
      text: `${playerName(ev.player, config)} jogou ${fmtTile(ev.tileId)}`
        + (ev.end === 'start' ? ' (abertura)' : ` na ponta ${ev.end === 'left' ? 'esquerda' : 'direita'}`),
    }));
  }
  for (const q of proposal.questions) box.append(el('p', { class: 'note', text: q }));
  const row = el('div', { class: 'row wrap' });
  if (proposal.events.length) {
    row.append(el('button', {
      class: 'btn btn-primary', type: 'button', text: 'Aplicar',
      onclick: () => {
        box.classList.add('hidden');
        for (const ev of proposal.events) {
          if (!game || game.status !== 'playing') break;
          if (!applyAndRender(ev)) break;
        }
      },
    }));
  }
  row.append(el('button', {
    class: 'btn btn-ghost', type: 'button', text: 'Ignorar',
    onclick: () => { ignoredProposalSig = sig; box.classList.add('hidden'); },
  }));
  box.append(row);
}

async function switchCamera() {
  ensureCamera();
  if (!camera.isActive()) { startCamera(); return; }
  try {
    const devices = await camera.devices();
    if (devices.length < 2) {
      toast('Só há uma câmera disponível neste aparelho.');
      return;
    }
    const current = camera.getDeviceId();
    const idx = devices.findIndex((d) => d.deviceId === current);
    const next = devices[(idx + 1) % devices.length];
    await startCamera({ deviceId: next.deviceId });
    toast(`Câmera: ${next.label}`);
  } catch (e) {
    toast(e.friendly || e.message, true);
  }
}

async function importPhoto(file) {
  if (!file) return;
  try {
    const frame = await importImageFile(file, 1280);
    const still = $('still');
    still.width = frame.width;
    still.height = frame.height;
    const ctx = still.getContext('2d');
    ctx.putImageData(new ImageData(frame.data, frame.width, frame.height), 0, 0);
    still.classList.remove('hidden');
    $('video-placeholder').classList.add('hidden');
    if (!recognizer) { toast('Configure a partida antes de importar a foto.', true); return; }
    // mesma foto algumas vezes para a leitura estabilizar
    let obs = null;
    for (let i = 0; i < 4; i += 1) obs = recognizer.process(frame);
    handleObservation(obs);
    const found = obs.hand.length + obs.table.length;
    toast(found
      ? `Foto analisada: ${found} peça(s) encontrada(s), ${obs.needsConfirmation.length} para confirmar.`
      : 'Nenhuma peça foi encontrada na foto. Tente outra foto, com boa luz.', !found);
    if (!game) renderDeal();
  } catch (e) {
    toast(e.message, true);
  }
}

/* ==========================================================================
 * Calibração e correção manual do reconhecimento
 * ========================================================================== */
function toggleCalibrationPanel() {
  const panel = $('calibration-panel');
  panel.classList.toggle('hidden');
  if (panel.classList.contains('hidden')) calibrating = null;
  drawOverlayNow();
}

function setCalibrating(mode) {
  calibrating = mode;
  $('cal-hand').className = `btn small ${mode === 'hand' ? 'btn-primary' : 'btn-ghost'}`;
  $('cal-table').className = `btn small ${mode === 'table' ? 'btn-primary' : 'btn-ghost'}`;
  $('cal-result').textContent = mode === 'hand'
    ? 'Arraste o dedo sobre o vídeo para marcar onde ficam as suas peças.'
    : 'Arraste o dedo sobre o vídeo para marcar a área da mesa.';
  drawOverlayNow();
}

function autoCalibrate() {
  if (!camera || !camera.isActive()) {
    $('cal-result').textContent = 'Ligue a câmera primeiro, com as peças visíveis.';
    return;
  }
  const frame = camera.grabFrame(960);
  if (!frame) return;
  const res = analyzeFrame(frame, {
    tilePolarity: calibration.tilePolarity,
    thresholdOffset: calibration.thresholdOffset,
    maxPip: config ? config.maxPip : 6,
  });
  if (!res.tiles.length) {
    $('cal-result').textContent = 'Nenhuma peça foi encontrada. Melhore a luz e tente de novo.';
    return;
  }
  const widths = res.tiles.map((t) => t.W).sort((a, b) => a - b);
  calibration.tileWidth = Math.round(widths[Math.floor(widths.length / 2)]);
  calibration.calibrated = true;
  persistCalibration();
  if (recognizer) recognizer.setCalibration(calibration);
  $('cal-result').textContent =
    `${res.tiles.length} peça(s) encontrada(s). Largura típica calibrada: ${calibration.tileWidth}px. `
    + 'Agora marque MINHA MÃO e MESA arrastando sobre o vídeo, se ainda não marcou.';
}

function setupCalibrationDrag() {
  const wrap = $('video-wrap');
  let start = null;
  const pos = (e) => {
    const r = wrap.getBoundingClientRect();
    return {
      x: Math.max(0, Math.min(1, (e.clientX - r.left) / r.width)),
      y: Math.max(0, Math.min(1, (e.clientY - r.top) / r.height)),
    };
  };
  wrap.addEventListener('pointerdown', (e) => {
    if (!calibrating || $('calibration-panel').classList.contains('hidden')) return;
    start = pos(e);
    wrap.setPointerCapture(e.pointerId);
  });
  wrap.addEventListener('pointermove', (e) => {
    if (!start || !calibrating) return;
    const p = pos(e);
    const rect = {
      x: Math.min(start.x, p.x), y: Math.min(start.y, p.y),
      w: Math.abs(p.x - start.x), h: Math.abs(p.y - start.y),
    };
    if (calibrating === 'hand') calibration.handRegion = rect;
    else calibration.tableRegion = rect;
    drawOverlayNow();
  });
  wrap.addEventListener('pointerup', () => {
    if (!start || !calibrating) return;
    start = null;
    const rect = calibrating === 'hand' ? calibration.handRegion : calibration.tableRegion;
    if (rect.w < 0.05 || rect.h < 0.05) {
      $('cal-result').textContent = 'Área muito pequena: arraste uma área maior.';
      return;
    }
    calibration.calibrated = true;
    persistCalibration();
    if (recognizer) recognizer.setCalibration(calibration);
    $('cal-result').textContent = calibrating === 'hand'
      ? 'Área da sua mão salva.' : 'Área da mesa salva.';
  });
}

function correctRecognition() {
  if (!observation) {
    toast('Ligue a câmera ou importe uma foto primeiro.', true);
    return;
  }
  const pending = observation.needsConfirmation;
  if (!pending.length) {
    toast('Todas as peças visíveis já foram reconhecidas com certeza.');
    return;
  }
  const body = el('div');
  body.append(el('p', {
    class: 'note',
    text: 'Toque em Corrigir e escolha a peça certa. Nada é inventado sem a sua confirmação.',
  }));
  for (const track of pending) {
    const zone = track.zone === 'hand' ? 'na sua mão' : 'na mesa';
    const guess = track.candidates && track.candidates.length
      ? `palpite: ${track.candidates.map((c) => fmtTile(c.tileId)).join(', ')}`
      : 'sem palpite';
    const row = el('div', { class: 'setting-row' },
      el('div', {},
        el('div', { text: `Peça #${track.trackId} ${zone}` }),
        el('span', { class: 'note', text: guess })),
      el('button', {
        class: 'btn btn-ghost small', type: 'button', text: 'Corrigir',
        onclick: () => {
          openTilePicker({
            title: `Peça #${track.trackId} ${zone} é qual?`,
            maxPip: config ? config.maxPip : 6,
            onPick: (id) => {
              if (recognizer && recognizer.confirm(track.trackId, id)) {
                toast(`Peça #${track.trackId} confirmada como ${fmtTile(id)}.`);
                if (camera && camera.isActive()) processCameraFrame();
                else if (observation) handleObservation(recognizer.getLast() || observation);
                if (!game) renderDeal(); else renderGame();
              }
            },
          });
        },
      }));
    body.append(row);
  }
  showModal({ title: 'Corrigir reconhecimento', body, actions: [{ label: 'Fechar', kind: 'primary' }] });
}

/* ==========================================================================
 * Continuar partida salva
 * ========================================================================== */
function resumeGame() {
  const saved = loadSavedGame();
  if (!saved) {
    toast('Não há partida salva.', true);
    refreshResumeButton();
    return;
  }
  game = saved.state;
  config = game.config;
  elapsedBase = saved.elapsedMs;
  startedAt = Date.now();
  resultRecorded = false;
  detector.reset();
  newRecognizer();
  enterGameScreen();
  toast('Partida restaurada. Bora continuar!');
}

/* ==========================================================================
 * Ligação de todos os botões
 * ========================================================================== */
function init() {
  $('btn-start').addEventListener('click', startWizard);
  $('btn-resume').addEventListener('click', resumeGame);
  $('btn-settings-home').addEventListener('click', openSettings);
  $('btn-settings-game').addEventListener('click', openSettings);
  $('btn-stats-panel').addEventListener('click', () => {
    $('stats-panel').classList.toggle('hidden');
    renderStatsPanel(stats.getSummary());
  });
  $('btn-stats-export').addEventListener('click', () => {
    download('xit-domino-estatisticas.json', stats.exportJSON());
    toast('Estatísticas exportadas.');
  });
  $('btn-stats-import').addEventListener('click', () => $('file-stats-import').click());
  $('file-stats-import').addEventListener('change', async (e) => {
    const file = e.target.files[0];
    e.target.value = '';
    if (!file) return;
    const result = stats.importJSON(await file.text());
    toast(result.ok ? 'Estatísticas importadas.' : result.message, !result.ok);
    refreshHome();
  });
  $('btn-stats-reset').addEventListener('click', () => {
    openChoice({
      title: 'Zerar estatísticas?',
      text: 'Isso apaga vitórias, tempos e histórico salvos neste aparelho.',
      choices: [
        { label: 'Zerar tudo', kind: 'danger', onClick: () => { stats.reset(); refreshHome(); toast('Estatísticas zeradas.'); } },
        { label: 'Cancelar', kind: 'primary' },
      ],
    });
  });

  $('setup-back').addEventListener('click', () => {
    if (wizard.step > 0) { wizard.step -= 1; renderWizardStep(); }
    else { setScreen('home'); refreshHome(); }
  });
  $('setup-next').addEventListener('click', wizardNext);

  $('btn-camera-start').addEventListener('click', () => startCamera());
  $('btn-camera-pause').addEventListener('click', async () => {
    ensureCamera();
    if (!camera.isActive()) { startCamera(); return; }
    if (camera.isPaused()) {
      await camera.resume();
      $('btn-camera-pause').textContent = 'Pausar câmera';
    } else {
      camera.pause();
      $('btn-camera-pause').textContent = 'Retomar câmera';
    }
  });
  $('btn-switch-camera').addEventListener('click', switchCamera);
  $('btn-import-photo').addEventListener('click', () => $('file-photo').click());
  $('file-photo').addEventListener('change', (e) => {
    const file = e.target.files[0];
    e.target.value = '';
    importPhoto(file);
  });
  $('btn-calibrate').addEventListener('click', toggleCalibrationPanel);
  $('btn-correct').addEventListener('click', correctRecognition);
  $('cal-hand').addEventListener('click', () => setCalibrating('hand'));
  $('cal-table').addEventListener('click', () => setCalibrating('table'));
  $('cal-auto').addEventListener('click', autoCalibrate);
  $('cal-reset').addEventListener('click', () => {
    calibration = defaultCalibration();
    persistCalibration();
    if (recognizer) recognizer.setCalibration(calibration);
    $('cal-result').textContent = 'Calibração restaurada para o padrão.';
    drawOverlayNow();
  });
  $('cal-save').addEventListener('click', () => {
    persistCalibration();
    calibration.calibrated = true;
    persistCalibration();
    if (recognizer) recognizer.setCalibration(calibration);
    $('calibration-panel').classList.add('hidden');
    calibrating = null;
    toast('Calibração salva.');
    drawOverlayNow();
  });
  setupCalibrationDrag();

  $('deal-from-camera').addEventListener('click', dealFromCamera);
  $('deal-add-manual').addEventListener('click', dealAddManual);
  $('deal-clear').addEventListener('click', () => { dealHand = []; renderDeal(); });
  $('deal-start').addEventListener('click', startMatch);

  $('act-play').addEventListener('click', playFlow);
  $('act-pass').addEventListener('click', passFlow);
  $('act-draw').addEventListener('click', () => drawFlow());
  $('act-undo').addEventListener('click', undoFlow);
  $('act-block').addEventListener('click', blockFlow);
  $('act-end').addEventListener('click', endFlow);

  $('result-new').addEventListener('click', startWizard);
  $('result-home').addEventListener('click', () => { setScreen('home'); refreshHome(); });

  window.addEventListener('beforeunload', saveGame);
  document.addEventListener('visibilitychange', () => { if (document.hidden) saveGame(); });

  refreshHome();
  setScreen('home');
}

init();
