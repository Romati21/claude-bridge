'use strict';

// Обёртка над herdr CLI — терминальным менеджером, в панелях которого живут
// агентские сессии (opencode, claude). Мост не лезет во внутренности herdr
// (сокеты, внутренние форматы): CLI-команды с JSON-выводом — стабильный
// официальный интерфейс, одинаково работающий из любого окружения.
//
// Модуль делает две вещи:
//  1) опрашивает состояние агентов и рассылает его клиентам (herdrState),
//     отслеживая переходы статусов для push-уведомлений телефона;
//  2) выполняет точечные запросы телефона: чтение панели, ввод текста/клавиш.
// Все запросы — прямой spawn без кэша: содержимое живого терминала меняется
// каждую секунду, закэшированный ответ был бы ложью.

const { spawn, spawnSync } = require('child_process');
const fs = require('fs');
const path = require('path');

// Таймаут одного вызова CLI: herdr отвечает за десятки миллисекунд, но
// зависший сокет не должен подвешивать ни опрос, ни запрос телефона.
const CALL_TIMEOUT_MS = 10000;

// Кандидаты на расположение бинаря, если herdr нет в PATH. Типичный случай —
// systemd-юнит с урезанным окружением: там PATH короче, чем в интерактивной
// оболочке. Порядок: общесистемный профиль NixOS, затем личные локации.
const FALLBACK_BINS = [
  '/run/current-system/sw/bin/herdr',
  (process.env.HOME || '') + '/.cargo/bin/herdr',
  '/etc/profiles/per-user/roman/bin/herdr',
];

const state = {
  bin: null,          // резолвнутый бинарь; null — фича выключена
  broadcast: null,    // рассылка всем WS-клиентам (передаётся в init)
  baseIntervalMs: 4000,
  timer: null,        // хэндл setInterval опроса
  slowMode: false,    // true после серии ошибок: интервал ×5
  errStreak: 0,       // подряд идущие неудачи listAgents
  snapshot: null,     // последний успешный снапшот: {agents, workspaces, at}
  workspaces: [],     // кэш списка воркспейсов (меняются редко, перечитываем изредка)
  wsPollCount: 0,     // счётчик опросов: по нему решаем, пора ли перечитать воркспейсы
  prevMap: new Map(), // pane_id -> {status, seq} для отслеживания переходов
};

// Вызов herdr без shell: аргументы всегда массивом — имена панелей и текст
// пользователя не попадают в командную строку оболочки, инъекция невозможна
// по построению. Вывод собираем буферами: текст панели может резаться по
// многобайтовым UTF-8 символам между чанками, конкатенация строк дала бы
// битые символы в русском тексте.
function run(args) {
  return new Promise((resolve, reject) => {
    if (!state.bin) {
      // init не нашёл бинарь — модуль отключён; запросы честно отклоняем,
      // чтобы сервер ответил телефону ошибкой, а не тишиной.
      return reject(new Error('herdr недоступен (бинарь не найден)'));
    }
    const child = spawn(state.bin, args, { stdio: ['ignore', 'pipe', 'pipe'] });
    const out = [];
    let errOut = '';
    let timedOut = false;
    const killer = setTimeout(() => {
      timedOut = true;
      child.kill('SIGKILL'); // зависший вызов убиваем: промис не ждёт вечно
    }, CALL_TIMEOUT_MS);
    child.stdout.on('data', (d) => out.push(d));
    child.stderr.on('data', (d) => { errOut += d; });
    child.on('error', (e) => { clearTimeout(killer); reject(e); }); // ENOENT и пр.
    child.on('close', (code) => {
      clearTimeout(killer);
      if (timedOut) return reject(new Error(`herdr ${args[0]}: таймаут ${CALL_TIMEOUT_MS}мс`));
      if (code !== 0) {
        // stderr обрезаем: длинные диагностки herdr в журнале моста не нужны
        const tail = errOut.trim().slice(0, 200);
        return reject(new Error(`herdr ${args.slice(0, 2).join(' ')}: exit ${code}${tail ? ' — ' + tail : ''}`));
      }
      resolve(Buffer.concat(out).toString('utf8'));
    });
  });
}

// Полный (сырой) список агентов из result.agents. Битый JSON и ненулевой
// exit превращаются в исключение — их разбирает опрос через backoff.
function listAgents() {
  return run(['agent', 'list']).then((out) => {
    const parsed = JSON.parse(out);
    const agents = parsed && parsed.result && Array.isArray(parsed.result.agents)
      ? parsed.result.agents : null;
    if (!agents) throw new Error('agent list: неожиданный формат JSON');
    return agents;
  });
}

// Справочник воркспейсов (w1, w2, ...) — тем же контрактом, что listAgents.
function listWorkspaces() {
  return run(['workspace', 'list']).then((out) => {
    const parsed = JSON.parse(out);
    const ws = parsed && parsed.result && Array.isArray(parsed.result.workspaces)
      ? parsed.result.workspaces : null;
    if (!ws) throw new Error('workspace list: неожиданный формат JSON');
    return ws;
  });
}

// Чтение панели: herdr печатает ГОЛЫЙ текст (без JSON-обёртки), его и
// возвращаем — телефон сам решает, как рендерить терминальный вывод.
// С ansi=true отдаём ЛОГИЧЕСКИЕ строки с ANSI-кодами (recent-unwrapped):
// телефон переносит их на свою ширину. Целые строки (--source recent) —
// это экранная сетка под терминал ПК (119 колонок), на телефоне TUI-обвязка
// агента из неё рассыпается в полосы блоков.
function readPane(pane, lines, ansi) {
  return run(ansi
    ? ['pane', 'read', String(pane), '--source', 'recent-unwrapped', '--ansi', '--lines', String(lines)]
    : ['pane', 'read', String(pane), '--source', 'recent-unwrapped', '--lines', String(lines)]);
}

// Логические клавиши (esc, enter, стрелки…): имена клавиш валидирует сам
// herdr, дублировать его таблицу здесь не нужно.
function sendKeys(pane, keys) {
  return run(['pane', 'send-keys', String(pane), ...keys.map(String)]);
}

// Отправка текста. Маршрут зависит от состояния агента панели (по последнему
// снапшоту):
//  - idle/done/unknown → «agent prompt»: herdr сам доставит текст агенту
//    и нажмёт Enter;
//  - blocked → prompt откажет с agent_blocked, а ответить агенту всё равно
//    надо — пишем текст в терминал и жмём Enter сами;
//  - агента нет (обычная панель) — только send-text + enter.
function sendText(pane, text) {
  const snap = state.snapshot;
  const a = snap && snap.agents.find((x) => x.pane_id === pane);
  const st = a ? a.status : null;
  if (st === 'idle' || st === 'done' || st === 'unknown') {
    return run(['agent', 'prompt', String(pane), String(text)]);
  }
  return run(['pane', 'send-text', String(pane), String(text)])
    .then(() => run(['pane', 'send-keys', String(pane), 'enter']));
}

// В снапшот для клиентов уходят только поля, которые нужны UI: сырой ответ
// herdr вдвое тяжелее (agent_session, terminal_id, revision, focused…) и
// гнать его по WS каждые 4 секунды незачем.
function cleanAgent(a) {
  const cwd = a.cwd || '';
  return {
    pane_id: a.pane_id,
    workspace_id: a.workspace_id,
    tab_id: a.tab_id,
    agent: a.agent,
    status: a.agent_status,
    // name у herdr опционален — приводим к null, чтобы снапшот был
    // стабильным независимо от того, как именно поле отсутствует
    name: a.name || null,
    cwd,
    // терминальный заголовок информативнее пути; на безымянных панелях
    // показываем хотя бы имя каталога
    title: a.terminal_title_stripped || path.basename(cwd),
  };
}

// Отслеживание переходов статусов по pane_id. Переход «состоялся», если
// изменился status ИЛИ приехал новый state_change_seq: seq монотонно растёт
// на каждую смену состояния агента, и один и тот же seq — всегда одно и то
// же событие. Отсюда две защиты:
//  - status «изменился», а seq не двигался — фантомное переиздание уже
//    отправленного события, уведомление не дублируем (главный источник
//    повторов — рестарт моста, когда первый опрос застаёт уже случившееся
//    событие);
//  - seq новый, а status тот же working — между опросами агент успел
//    побывать в blocked и вернуться к работе: шлём status, чтобы телефон
//    погасил уже неактуальное уведомление.
// Первое появление панели в prevMap notify не рождает: предыдущего статуса
// нет, переход неизвестен — иначе рестарт моста рассылал бы уведомления
// обо всех уже заблокированных агентах заново.
function diffStatuses(rawAgents) {
  for (const raw of rawAgents) {
    const paneId = raw.pane_id;
    const status = raw.agent_status;
    const seq = raw.state_change_seq;
    const prev = state.prevMap.get(paneId);
    const statusChanged = !prev || prev.status !== status;
    const seqChanged = !prev || prev.seq !== seq;

    if (statusChanged && !seqChanged) {
      state.prevMap.set(paneId, { status, seq });
      continue; // seq-страж: то же событие, уже отправлено
    }
    if (statusChanged || seqChanged) {
      const title = raw.terminal_title_stripped || path.basename(raw.cwd || '');
      if (prev && prev.status === 'working' && status === 'blocked') {
        // блокировка = агент ждёт человека: это и есть повод для push
        state.broadcast({ type: 'notify', id: paneId, event: 'Notification',
          message: 'Ждёт подтверждения или ответа', title: 'Herdr · ' + title, at: Date.now() });
      } else if (prev && prev.status === 'working' && (status === 'idle' || status === 'done')) {
        state.broadcast({ type: 'notify', id: paneId, event: 'Stop',
          message: 'Закончил — готов к вводу', title: 'Herdr · ' + title, at: Date.now() });
      }
      if (status === 'working') {
        // «любой → working»: телефон по этому сообщению гасит устаревшие
        // уведомления — агент занят, напоминание неактуально.
        state.broadcast({ type: 'status', id: paneId, status: 'working' });
      }
    }
    state.prevMap.set(paneId, { status, seq });
  }
}

// Один такт опроса: список агентов → снапшот для клиентов + переходы.
function poll() {
  // Воркспейсы (метки w1=romanos и т.д.) меняются редко: перечитываем каждый
  // 15-й опрос (≈минута при стандартном интервале) и пока кэш пуст. Сбой
  // чтения воркспейсов не срывает опрос агентов — живёт прежний кэш.
  const dueWs = state.wsPollCount++ % 15 === 0 || !state.workspaces.length;
  const wsReady = dueWs
    ? listWorkspaces().then((ws) => { if (ws.length) state.workspaces = ws; }, () => {})
    : Promise.resolve();
  wsReady.then(() => listAgents()).then((raw) => {
    state.errStreak = 0;
    if (state.slowMode) {
      // herdr ожил: возвращаем рабочий интервал, иначе после сбоя панель
      // агентов обновлялась бы впятеро реже положенного.
      state.slowMode = false;
      restartTimer();
    }
    const snap = { agents: raw.map(cleanAgent), workspaces: state.workspaces, at: Date.now() };
    // Изменение сравниваем БЕЗ поля at: оно новое на каждом опросе, и без
    // этого фильтра телефон получал бы идентичный herdrState каждые 4 секунды.
    const changed = !state.snapshot ||
      JSON.stringify({ a: state.snapshot.agents, w: state.snapshot.workspaces }) !==
      JSON.stringify({ a: snap.agents, w: snap.workspaces });
    state.snapshot = snap;
    if (changed) state.broadcast({ type: 'herdrState', ...snap });
    // переходы считаем по сырым данным: чистому снапшоту state_change_seq
    // не нужен, а для защиты от дублей он обязателен
    diffStatuses(raw);
    // Панели закрылись — записи в prevMap больше не нужны. Без чистки карта
    // росла бы на каждом создании/удалении агентов, а мёртвые записи бесполезны.
    const live = new Set(raw.map((a) => a.pane_id));
    for (const k of state.prevMap.keys()) if (!live.has(k)) state.prevMap.delete(k);
  }, (e) => {
    state.errStreak++;
    console.error(`herdr: опрос не удался (${state.errStreak} подряд): ${e.message}`);
    if (state.errStreak >= 5 && !state.slowMode) {
      // herdr пропал (или лежит его сервер): не дёргаем мёртвый сокет каждые
      // 4 секунды — редкий опрос дешевле, первый успешный вернёт темп.
      state.slowMode = true;
      restartTimer();
    }
  });
}

function restartTimer() {
  if (state.timer) clearInterval(state.timer);
  const ms = state.slowMode ? state.baseIntervalMs * 5 : state.baseIntervalMs;
  state.timer = setInterval(poll, ms);
}

// Резолв бинаря: значение из конфига (по умолчанию 'herdr') ищется в PATH;
// если имени там нет — перебираем известные абсолютные кандидаты. Проба —
// реальный spawn без shell: только так видно, что PATH действительно
// резолвит имя (existsSync для неабсолютного пути бессмыслен). Пробная
// команда только читает состояние (workspace list), побочных эффектов нет.
// Любой исход, кроме ENOENT, считается «бинарь существует»: даже ошибка
// herdr-сервера — это уже не проблема резолва, а рабочая ошибка опроса.
function resolveBin(cfgCmd) {
  const cmd = (typeof cfgCmd === 'string' && cfgCmd.trim()) ? cfgCmd.trim() : 'herdr';
  if (path.isAbsolute(cmd)) {
    // Абсолютный путь из конфига — ответственность владельца конфига:
    // проверяем только существование, подменять его не берёмся.
    return fs.existsSync(cmd) ? cmd : null;
  }
  const probe = (bin) => {
    try {
      const r = spawnSync(bin, ['workspace', 'list'], { timeout: CALL_TIMEOUT_MS });
      return !(r.error && r.error.code === 'ENOENT');
    } catch { return false; }
  };
  if (probe(cmd)) return cmd;
  for (const cand of FALLBACK_BINS) {
    if (fs.existsSync(cand) && probe(cand)) return cand;
  }
  return null;
}

// Инициализация: резолв бинаря и запуск опроса. herdr не нашёлся — модуль
// тихо отключается (одна строка в журнал): отсутствие herdr на машине — не
// ошибка моста, фича просто недоступна.
function init({ config, broadcast }) {
  // повторный init (тесты) не должен плодить параллельные таймеры опроса
  if (state.timer) { clearInterval(state.timer); state.timer = null; }
  state.broadcast = broadcast || (() => {});
  const cfg = config || {};
  // 2 секунды — нижний предел: чаще нет смысла, только шум по WS
  const pollSec = Math.max(2, cfg.herdrPollSec || 4);
  state.baseIntervalMs = pollSec * 1000;
  state.bin = resolveBin(cfg.herdrCommand);
  if (!state.bin) {
    console.log('  herdr не найден — панель агентов отключена (CLI недоступен)');
    return;
  }
  restartTimer();
  // Первый опрос сразу, не выжидая интервал: телефон подключается в любой
  // момент, а пустой ответ на herdrList (снапшота ещё нет) — худшее первое
  // впечатление от фичи.
  poll();
}

// Текущий снапшот для ответа на herdrList; null — успешного опроса ещё не было.
function snapshot() {
  return state.snapshot;
}

module.exports = { init, snapshot, listAgents, listWorkspaces, readPane, sendKeys, sendText };
