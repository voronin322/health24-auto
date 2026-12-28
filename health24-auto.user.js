// ==UserScript==
// @name         Health24 Автоматизація направлень (Гістопатологія)
// @namespace    https://mis.h24.ua/
// @version      1.0.11
// @description  Автоматичний пошук, взяття в роботу, підписання авточернетки з ЛІС (або створення звіту) та погашення направлень у МІС Health24
// @match        https://mis.h24.ua/new/*
// @updateURL    https://raw.githubusercontent.com/voronin322/health24-auto/main/health24-auto.user.js
// @downloadURL  https://raw.githubusercontent.com/voronin322/health24-auto/main/health24-auto.user.js
// @grant        none
// ==/UserScript==

(function () {
  'use strict';

  const SCRIPT_VERSION = '1.0.11';
  const STORAGE_KEY = 'h24_auto_v1';
  const REQ_REGEX = /[A-Z0-9]{4}-[A-Z0-9]{4}-[A-Z0-9]{4}-[A-Z0-9]{4}/gi;

  // ===================== STATE =====================
  const defaultState = () => ({
    running: false,
    mode: 'batch', // 'batch' | 'single'
    queue: [], // [{ req: 'XXXX-...', status: 'pending'|'working'|'done'|'skipped'|'error', note: '' }]
    currentIndex: 0,
    activeDirectionId: null,
    processedDirectionIds: [], // щоб не зациклюватися при кількох активних направленнях
    signedDirectionIds: [],    // направлення, для яких уже натиснули підписання звіту
    lastReportId: null,
    expectedExecAt: '',        // Дата проведення звіту, який підписуємо (напр. з ЛІС або сьогоднішня)
    stepAttempts: 0,
    minimized: false,
    logs: [],
    settings: {
      serviceFilter: 'гістопатолог, гістолог',
      multiMode: 'pause', // 'pause' | 'all' | 'first'
      autoSign: true,
      clickGenerateConclusion: false,
      delayMs: 900,
      signDelaySec: 3.5,
    },
  });

  function loadState() {
    try {
      const raw = localStorage.getItem(STORAGE_KEY);
      if (!raw) return defaultState();
      const parsed = JSON.parse(raw);
      return {
        ...defaultState(),
        ...parsed,
        settings: { ...defaultState().settings, ...(parsed.settings || {}) },
      };
    } catch {
      return defaultState();
    }
  }

  let state = loadState();
  function saveState() {
    try {
      localStorage.setItem(STORAGE_KEY, JSON.stringify(state));
    } catch (e) {
      console.error('[H24 Auto] saveState error:', e);
    }
  }

  function addLog(msg, type = 'info') {
    const time = new Date().toLocaleTimeString('uk-UA', { hour12: false });
    state.logs.unshift({ time, msg, type });
    if (state.logs.length > 80) state.logs.length = 80;
    saveState();
    renderUI();
    console.log(`[H24 Auto ${time}] ${msg}`);
  }

  // ===================== DOM HELPERS =====================
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

  function isVisible(el) {
    if (!el || !el.isConnected) return false;
    const style = window.getComputedStyle(el);
    if (style.display === 'none' || style.visibility === 'hidden' || parseFloat(style.opacity) === 0) {
      return false;
    }
    const rect = el.getBoundingClientRect();
    return rect.width > 0 && rect.height > 0;
  }

  function isDisabled(el) {
    if (!el) return true;
    return (
      el.disabled ||
      el.getAttribute('aria-disabled') === 'true' ||
      el.classList.contains('__disabled') ||
      el.classList.contains('disabled')
    );
  }

  function normText(el) {
    return (el?.innerText || el?.textContent || '').replace(/\s+/g, ' ').trim();
  }

  function findButtonByText(text, exact = false) {
    const target = text.toLowerCase();
    const btns = [...document.querySelectorAll('button, a.btn, a.appBtn, a.goBack')];
    return btns.find((b) => {
      if (b.closest('#h24-auto-panel')) return false;
      if (!isVisible(b)) return false;
      const t = normText(b).toLowerCase();
      return exact ? t === target : t.includes(target);
    });
  }

  function clickEl(el) {
    if (!el) return false;
    el.scrollIntoView({ behavior: 'instant', block: 'center' });
    el.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, cancelable: true }));
    el.dispatchEvent(new MouseEvent('mouseup', { bubbles: true, cancelable: true }));
    el.click();
    return true;
  }

  function setAngularInput(input, value) {
    if (!input) return;
    const nativeSetter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value')?.set;
    if (nativeSetter) nativeSetter.call(input, value);
    else input.value = value;
    input.dispatchEvent(new Event('input', { bubbles: true }));
    input.dispatchEvent(new Event('change', { bubbles: true }));
    input.dispatchEvent(new Event('blur', { bubbles: true }));
  }

  async function waitFor(fn, timeoutMs = 15000, intervalMs = 350) {
    const start = Date.now();
    while (Date.now() - start < timeoutMs) {
      if (!state.running) return null;
      const res = fn();
      if (res) return res;
      await sleep(intervalMs);
    }
    return null;
  }

  function getFieldValueByLabel(labelText) {
    const target = labelText.toLowerCase();
    const candidates = [...document.querySelectorAll('label, span, div, p, td, th')];
    for (const el of candidates) {
      if (el.children.length > 2) continue;
      const t = normText(el).toLowerCase();
      if (t !== target) continue;
      // Шукаємо значення у сусідньому елементі або батьківському рядку
      let container = el.parentElement;
      for (let i = 0; i < 3 && container; i++) {
        const inp = container.querySelector('input:not([type="checkbox"]):not([type="radio"]), textarea');
        if (inp && isVisible(inp) && inp.value) return inp.value.trim();
        const ngVal = container.querySelector('.ng-value-label');
        if (ngVal && isVisible(ngVal) && normText(ngVal)) return normText(ngVal);
        container = container.parentElement;
      }
      // Fallback: сусідній блок поруч із лейблом
      const sib = el.nextElementSibling;
      if (sib && isVisible(sib)) {
        const sibInp = sib.querySelector?.('input, textarea');
        if (sibInp?.value) return sibInp.value.trim();
        const sibTxt = normText(sib);
        if (sibTxt && sibTxt.toLowerCase() !== target) return sibTxt;
      }
    }
    return '';
  }

  function isKepPasswordPromptVisible() {
    const pw = document.querySelector('input[formcontrolname="password"]');
    return pw ? isVisible(pw) : false;
  }

  function isSigningInProgress() {
    const bodyText = document.body?.innerText || '';
    return bodyText.includes('Йде підписання') || bodyText.includes('Зачекайте, будь-ласка');
  }

  function getToastMessages() {
    const toasts = [...document.querySelectorAll('.toast-message, .ngx-toastr, [class*="toast"], .cdk-overlay-container .mat-mdc-snack-bar-label')];
    return toasts.filter(isVisible).map(normText).filter(Boolean);
  }

  function parseRequisitions(rawText) {
    const matches = (rawText || '').toUpperCase().match(REQ_REGEX) || [];
    const seen = new Set();
    const unique = [];
    for (const m of matches) {
      if (!seen.has(m)) {
        seen.add(m);
        unique.push(m);
      }
    }
    return unique;
  }

  function getPageType() {
    const p = location.pathname;
    if (/\/directions\/\d+\/repayment/.test(p)) {
      const m = p.match(/\/directions\/(\d+)\/repayment/);
      return { type: 'repayment', id: m[1] };
    }
    if (/\/directions\/\d+/.test(p)) {
      const m = p.match(/\/directions\/(\d+)/);
      return { type: 'direction-tab', id: m[1] };
    }
    if (/\/diagnostic-report(\/|$)/.test(p)) {
      const m = p.match(/\/diagnostic-report\/(\d+)/);
      return { type: 'diagnostic-report', id: m ? m[1] : 'new' };
    }
    if (/\/directions\/?$/.test(p)) {
      return { type: 'directions', id: null };
    }
    return { type: 'other', id: null };
  }

  function pauseWithReason(reason, type = 'warn') {
    state.running = false;
    saveState();
    addLog(`⏸ ПАУЗА: ${reason}`, type);
    renderUI();
  }

  function finishCurrentBatchItem(status, note = '') {
    if (state.mode === 'single') {
      state.running = false;
      saveState();
      addLog(`✅ Готово (поточне направлення): ${note || status}`, status === 'error' ? 'error' : 'ok');
      renderUI();
      return;
    }

    const item = state.queue[state.currentIndex];
    if (item) {
      item.status = status;
      item.note = note;
    }
    state.currentIndex++;
    state.activeDirectionId = null;
    state.stepAttempts = 0;
    saveState();
    renderUI();

    if (state.currentIndex >= state.queue.length) {
      state.running = false;
      saveState();
      addLog('🎉 Усі номери зі списку опрацьовано!', 'ok');
      renderUI();
    } else {
      const nextItem = state.queue[state.currentIndex];
      addLog(`➡ Наступний номер (${state.currentIndex + 1}/${state.queue.length}): ${nextItem.req}`);
      openDirectionsSearch(nextItem.req);
    }
  }

  // ===================== STEP 1: SEARCH DIRECTIONS =====================
  let pendingDirectionsRetrigger = false;

  function openDirectionsSearch(req, forceReload = false) {
    const url = `https://mis.h24.ua/new/profile/doctor/directions?inEhealth=true&requisition=${encodeURIComponent(req)}&categoryCode=laboratory_procedure`;
    if (forceReload) {
      if (location.href === url) location.reload();
      else location.href = url;
      return;
    }

    // SPA-перехід без перезавантаження сторінки, щоб у Health24 не злітав кеш КЕП у пам'яті!
    if (getPageType().type === 'directions') {
      lastHandledUrl = '';
      pendingDirectionsRetrigger = true;
      setTimeout(() => {
        if (state.running && !busy && pendingDirectionsRetrigger) {
          pendingDirectionsRetrigger = false;
          tick();
        }
      }, 400);
      return;
    }

    const navLink =
      document.querySelector('a.sidebar-tab[href*="/directions"]') ||
      [...document.querySelectorAll('a.sidebar-tab, button.sidebar-tab')].find(
        (el) => !el.closest('#h24-auto-panel') && isVisible(el) && normText(el).toLowerCase() === 'направлення'
      );
    if (navLink) {
      clickEl(navLink);
      return;
    }

    location.href = url;
  }

  async function ensureSearchTriggered(req) {
    const hasRowsForReq = () => {
      const links = [...document.querySelectorAll('a[href*="/directions/"]')].filter(isVisible);
      return links.some((a) => normText(a).toUpperCase().includes(req.toUpperCase()));
    };

    // Якщо потрібний номер уже є у URL — чекаємо до 5с, поки Angular підвантажить результати сам
    const urlReq = (new URLSearchParams(location.search).get('requisition') || '').toUpperCase();
    if (urlReq === req.toUpperCase()) {
      const autoLoaded = await waitFor(() => {
        if (hasRowsForReq()) return 'rows';
        const txt = document.body?.innerText || '';
        if (txt.includes('Кількість направлень : 0') || txt.includes('Направлень не знайдено')) return 'empty';
        return null;
      }, 5000, 350);
      if (autoLoaded === 'rows') return true;
      if (!state.running) return false;
    } else if (hasRowsForReq()) {
      return true;
    }

    // Відкриваємо "Параметри пошуку" (якщо приховано), вводимо номер і тиснемо "Пошук" без перезавантаження сторінки
    let reqInput = document.querySelector('input[formcontrolname="requisition"]');
    if (!reqInput || !isVisible(reqInput)) {
      const paramsBtn = [...document.querySelectorAll('button, span, div, a')].find(
        (el) => !el.closest('#h24-auto-panel') && isVisible(el) && normText(el).toLowerCase() === 'параметри пошуку'
      );
      if (paramsBtn) {
        clickEl(paramsBtn);
        await sleep(500);
      }
      reqInput = document.querySelector('input[formcontrolname="requisition"]');
    }

    if (reqInput && isVisible(reqInput)) {
      setAngularInput(reqInput, req);
      await sleep(250);

      // Перевіряємо тумблер "Пошук в ЕСОЗ"
      const esozLabel = [...document.querySelectorAll('label, span, div')].find(
        (el) => !el.closest('#h24-auto-panel') && isVisible(el) && el.children.length <= 2 && normText(el).toLowerCase() === 'пошук в есоз'
      );
      if (esozLabel) {
        const container = esozLabel.parentElement;
        const cb =
          container?.querySelector('input[type="checkbox"], [role="switch"]') ||
          container?.parentElement?.querySelector('input[type="checkbox"], [role="switch"]');
        if (cb) {
          const isChecked = cb.checked || cb.getAttribute('aria-checked') === 'true';
          if (!isChecked) {
            clickEl(cb);
            await sleep(250);
          }
        }
      }

      const searchBtn = document.querySelector('button.btn-newPatient') || findButtonByText('Пошук', true);
      if (searchBtn && isVisible(searchBtn)) {
        addLog(`🔎 Натискаю «Пошук» для ${req}...`);
        clickEl(searchBtn);
        await sleep(1800);
      }
    }

    const found = await waitFor(() => {
      if (hasRowsForReq()) return 'rows';
      const txt = document.body?.innerText || '';
      if (txt.includes('Кількість направлень : 0') || txt.includes('Направлень не знайдено')) return 'empty';
      return null;
    }, 15000, 500);

    return found === 'rows';
  }

  function findMatchingActiveRows(req) {
    const keywords = (state.settings.serviceFilter || '')
      .split(',')
      .map((s) => s.trim().toLowerCase())
      .filter(Boolean);

    const links = [...document.querySelectorAll('a[href*="/directions/"]')].filter(isVisible);
    const matches = [];

    for (const a of links) {
      const linkText = normText(a).toUpperCase();
      if (!linkText.includes(req.toUpperCase())) continue;

      const href = a.getAttribute('href') || '';
      const idMatch = href.match(/\/directions\/(\d+)/);
      if (!idMatch) continue;
      const dirId = idMatch[1];

      if (state.processedDirectionIds.includes(dirId)) continue;

      const row = a.closest('tr') || a.closest('[class*="table-row"], [class*="row"]');
      const rowText = normText(row || a.parentElement);
      const rowLower = rowText.toLowerCase();

      // Статус: має бути Активний і НЕ Погашено / Скасовано
      const firstCellText = row?.querySelector('td')?.innerText?.toLowerCase() || rowLower;
      const isActive =
        firstCellText.includes('активний') &&
        !firstCellText.includes('погашено') &&
        !firstCellText.includes('скасовано') &&
        !firstCellText.includes('відкликано');

      if (!isActive) continue;

      // Фільтр за послугою
      const serviceOk = keywords.length === 0 || keywords.some((kw) => rowLower.includes(kw));
      if (!serviceOk) continue;

      matches.push({ dirId, link: a, row, rowText });
    }

    return matches;
  }

  function countRowsForReq(req) {
    const upper = req.toUpperCase();
    return [...document.querySelectorAll('a[href*="/directions/"]')].filter(
      (a) => isVisible(a) && normText(a).toUpperCase().includes(upper)
    ).length;
  }

  async function loadMoreDirectionsIfNeeded(req) {
    const loadAll = state.settings.multiMode !== 'first';

    for (let clickNum = 1; clickNum <= 15; clickNum++) {
      if (!state.running) return;

      const currentMatches = findMatchingActiveRows(req);
      const loadedCount = countRowsForReq(req);

      // Якщо активна гістологія вже знайдена і рядків < 20 (1 сторінка) — не витрачаємо час на зайвий клік
      if (currentMatches.length > 0 && (!loadAll || loadedCount < 20)) return;

      const showMoreBtn =
        document.querySelector('button.show_more') || findButtonByText('Показати більше направлень', true);
      if (!showMoreBtn || !isVisible(showMoreBtn) || isDisabled(showMoreBtn)) return;

      const prevCount = loadedCount;
      addLog(`⬇ Натискаю «Показати більше направлень» (завантажено ${prevCount}, крок ${clickNum})...`);
      clickEl(showMoreBtn);

      const grew = await waitFor(() => {
        if (countRowsForReq(req) > prevCount) return 'grew';
        const btnNow =
          document.querySelector('button.show_more') || findButtonByText('Показати більше направлень', true);
        if (!btnNow || !isVisible(btnNow)) return 'end';
        return null;
      }, 5000, 350);

      if (grew !== 'grew') return;

      await sleep(300);
      if (!loadAll && findMatchingActiveRows(req).length > 0) return;
    }
  }

  async function handleDirectionsPage() {
    if (state.mode !== 'batch') return;
    if (state.currentIndex >= state.queue.length) {
      state.running = false;
      saveState();
      addLog('🎉 Черга завершена!', 'ok');
      return;
    }

    const item = state.queue[state.currentIndex];
    if (item.status === 'pending') {
      item.status = 'working';
      saveState();
      renderUI();
    }

    const gotRows = await ensureSearchTriggered(item.req);
    if (!state.running) return;

    if (!gotRows) {
      state.stepAttempts++;
      saveState();
      if (state.stepAttempts < 3) {
        addLog(`⚠ Не дочекався результатів для ${item.req} (можливо 504/лаг), повтор #${state.stepAttempts}...`, 'warn');
        await sleep(2500);
        openDirectionsSearch(item.req, true);
        return;
      }
      addLog(`❌ Не знайдено направлень для ${item.req} після 3 спроб`, 'error');
      finishCurrentBatchItem('error', 'Не знайдено / таймаут 504');
      return;
    }

    await loadMoreDirectionsIfNeeded(item.req);
    if (!state.running) return;

    const activeMatches = findMatchingActiveRows(item.req);

    if (activeMatches.length === 0) {
      const alreadyDidSome = state.processedDirectionIds.length > 0 && item.note === 'partial';
      if (alreadyDidSome) {
        finishCurrentBatchItem('done', 'Усі активні погашено');
      } else {
        addLog(`⏭ Немає активних гістологічних направлень для ${item.req}`, 'warn');
        finishCurrentBatchItem('skipped', 'Немає активних за фільтром');
      }
      return;
    }

    if (activeMatches.length > 1 && state.settings.multiMode === 'pause') {
      activeMatches.forEach((m) => {
        if (m.row) m.row.style.outline = '3px solid #f59e0b';
      });
      pauseWithReason(
        `Знайдено ${activeMatches.length} активних гістологій для ${item.req} (підсвічено жовтим). Відкрийте потрібне вручну і натисніть «Продовжити» або змініть режим на «Всі по черзі».`
      );
      return;
    }

    const target = activeMatches[0];
    state.activeDirectionId = target.dirId;
    state.stepAttempts = 0;
    item.note = activeMatches.length > 1 && state.settings.multiMode === 'all' ? 'partial' : '';
    saveState();

    addLog(`📂 Відкриваю направлення #${target.dirId} (${item.req})`);
    if (target.link.getAttribute('target')) target.link.removeAttribute('target');
    clickEl(target.link);
    await sleep(1200);
    // Якщо клік по посиланню не перевів на сторінку направлення — відкриваємо напряму вкладку погашення
    if (state.running && getPageType().type === 'directions') {
      location.href = `https://mis.h24.ua/new/profile/doctor/directions/${target.dirId}/repayment`;
    }
  }

  // ===================== STEP 2: REPAYMENT PAGE =====================
  function inspectCreatedDocsSection() {
    // Знаходимо вертикальні межі секції "Документи, створені з використанням поточного направлення"
    const allEls = [...document.querySelectorAll('h1, h2, h3, h4, div, span, p, a, button')];

    const findHeadingTop = (needle) => {
      const el = allEls.find(
        (e) => isVisible(e) && e.children.length <= 2 && normText(e).toLowerCase().includes(needle)
      );
      return el ? el.getBoundingClientRect().top : null;
    };

    const createdTop = findHeadingTop('документи, створені з використанням поточного направлення');
    const confirmTop = findHeadingTop('документ, що підтверджує факт надання послуги');
    const lowerBound = confirmTop !== null && (createdTop === null || confirmTop > createdTop) ? confirmTop : Infinity;

    const emptyVisible = allEls.some(
      (e) =>
        isVisible(e) &&
        e.children.length <= 2 &&
        normText(e).toLowerCase().includes('медичні документи відсутні') &&
        (createdTop === null || e.getBoundingClientRect().top >= createdTop)
    );

    const signedRows = [];
    const lisDraftRows = [];
    const otherDraftRows = [];
    const seenRowEls = new Set();

    // Шукаємо усі видимі клікабельні елементи з текстом "Діагностичний звіт" всередині цієї секції
    const docLinks = [...document.querySelectorAll('a, button, span, div')].filter((el) => {
      if (!isVisible(el)) return false;
      if (el.tagName === 'DIV' && el.children.length > 0) return false;
      if (el.children.length > 1) return false;
      if (normText(el).toLowerCase() !== 'діагностичний звіт') return false;
      const top = el.getBoundingClientRect().top;
      if (createdTop !== null && top < createdTop) return false;
      if (top >= lowerBound) return false;
      return true;
    });

    for (const rawLink of docLinks) {
      const clickable = rawLink.closest('a, button') || rawLink;
      // Піднімаємось до контейнера рядка (tr або елемент, що містить дату DD.MM.YYYY та 6+ цифр ID)
      let row = clickable.closest('tr, [role="row"]');
      if (!row) {
        let p = clickable.parentElement;
        for (let i = 0; i < 6 && p; i++) {
          const t = normText(p);
          if (/\d{2}\.\d{2}\.\d{4}/.test(t) && /\b\d{6,}\b/.test(t)) {
            row = p;
            break;
          }
          p = p.parentElement;
        }
      }
      if (!row || seenRowEls.has(row)) continue;
      seenRowEls.add(row);

      const rowText = normText(row);
      const txt = rowText.toLowerCase();
      const dates = rowText.match(/\d{2}\.\d{2}\.\d{4}(?:\s+\d{2}:\d{2})?/g) || [];
      // У таблиці колонки: [0] Дата створення, [1] Дата проведення
      const execAt = dates[1] || dates[0] || '';
      const idMatch = rowText.match(/\b(\d{6,})\b/);
      const reportId = idMatch ? idMatch[1] : '';

      const entry = { row, docLink: clickable, execAt, reportId, txt };

      if (txt.includes('підписано в есоз') || txt.includes('підписано')) {
        signedRows.push(entry);
      } else if (
        txt.includes('автоматично створена') ||
        txt.includes('лаб. зам') ||
        txt.includes('не відправлено')
      ) {
        lisDraftRows.push(entry);
      } else {
        otherDraftRows.push(entry);
      }
    }

    const total = signedRows.length + lisDraftRows.length + otherDraftRows.length;
    return {
      isLoaded: total > 0 || emptyVisible,
      hasSigned: signedRows.length > 0,
      signedRows,
      lisDraftRows,
      otherDraftRows,
      count: total,
    };
  }

  function getTodayDateStrings() {
    const d = new Date();
    const dd = String(d.getDate()).padStart(2, '0');
    const mm = String(d.getMonth() + 1).padStart(2, '0');
    const yyyy = d.getFullYear();
    return [`${dd}/${mm}/${yyyy}`, `${dd}.${mm}.${yyyy}`];
  }

  function parseDateTimeInfo(str) {
    const dateM = (str || '').match(/(\d{2})[./](\d{2})[./](\d{4})/);
    const timeM = (str || '').match(/\b(\d{2}):(\d{2})\b/);
    return {
      dateVariants: dateM ? [`${dateM[1]}/${dateM[2]}/${dateM[3]}`, `${dateM[1]}.${dateM[2]}.${dateM[3]}`] : [],
      minutes: timeM ? parseInt(timeM[1], 10) * 60 + parseInt(timeM[2], 10) : -1,
    };
  }

  function isRemainderModalVisible() {
    const btn = findButtonByText('Продовжити погашення', true);
    if (btn && isVisible(btn)) return true;
    const bodyText = document.body?.innerText || '';
    return bodyText.includes('Залишок послуг за направленням') && !!findButtonByText('Повернутися до направлення', true);
  }

  function pickBestReportOption(options, requireMatch) {
    const valid = options.filter((o) => {
      const t = normText(o).toLowerCase();
      return (
        !t.includes('чернетка') &&
        !t.includes('не відправлено') &&
        !t.includes('скасовано') &&
        !t.includes('помилка')
      );
    });
    if (valid.length === 0) return null;

    if (state.lastReportId) {
      const exact = valid.find((o) => normText(o).includes(state.lastReportId));
      if (exact) return exact;
    }

    // Якщо знаємо точну дату проведення звіту (напр. підписана авточернетка з ЛІС) — шукаємо саме її
    if (state.expectedExecAt) {
      const targetInfo = parseDateTimeInfo(state.expectedExecAt);
      if (targetInfo.dateVariants.length > 0) {
        const dateMatches = valid.filter((o) => {
          const t = normText(o);
          return targetInfo.dateVariants.some((ds) => t.includes(ds));
        });
        if (dateMatches.length > 0) {
          if (targetInfo.minutes >= 0) {
            dateMatches.sort((a, b) => {
              const ma = parseDateTimeInfo(normText(a)).minutes;
              const mb = parseDateTimeInfo(normText(b)).minutes;
              return Math.abs(ma - targetInfo.minutes) - Math.abs(mb - targetInfo.minutes);
            });
          }
          return dateMatches[0];
        }
        if (requireMatch) return null;
      }
    }

    // Інакше (створили новий звіт самі) — шукаємо сьогоднішній найсвіжіший
    const todayStrs = getTodayDateStrings();
    const todayOpts = valid.filter((o) => {
      const t = normText(o);
      return todayStrs.some((ds) => t.includes(ds));
    });

    if (todayOpts.length > 0) {
      todayOpts.sort((a, b) => parseDateTimeInfo(normText(b)).minutes - parseDateTimeInfo(normText(a)).minutes);
      return todayOpts[0];
    }

    if (requireMatch) return null;
    return valid[0];
  }

  async function selectDiagnosticReportAndRepay(dirId) {
    const requireMatch = state.signedDirectionIds.includes(dirId);

    for (let attempt = 1; attempt <= 8; attempt++) {
      if (!state.running) return false;

      if (isRemainderModalVisible()) {
        pauseWithReason(
          `Відкрилось вікно «Залишок послуг за направленням» (#${dirId}). Перевірте прикріплений звіт і натисніть потрібну кнопку, потім «Продовжити».`,
          'warn'
        );
        return false;
      }

      // Перевіряємо, чи раптом вже погасилося автоматично!
      const statusEsoz = getFieldValueByLabel('Статус в ЕСОЗ').toLowerCase();
      const stateEsoz = getFieldValueByLabel('Стан в ЕСОЗ').toLowerCase();
      if (statusEsoz.includes('погашено') || stateEsoz.includes('погашено')) {
        addLog(`✅ Направлення #${dirId} вже погашено автоматично!`, 'ok');
        return true;
      }

      // Перед вибором звіту перевіряємо, чи в таблиці вже є статус "Підписано в ЕСОЗ"
      const docsCheck = inspectCreatedDocsSection();
      if (docsCheck.hasSigned) {
        const signed =
          (state.lastReportId && docsCheck.signedRows.find((r) => r.reportId === state.lastReportId)) ||
          docsCheck.signedRows[0];
        if (signed?.execAt) {
          state.expectedExecAt = signed.execAt;
          if (signed.reportId) state.lastReportId = signed.reportId;
          saveState();
        }
      } else if (requireMatch && attempt <= 4) {
        addLog(`⏳ Чекаю статус «Підписано в ЕСОЗ» у таблиці (спроба ${attempt}/4) — тисну «Оновити дані»...`);
        const refreshBtn = findButtonByText('Оновити дані', true);
        if (refreshBtn && !isDisabled(refreshBtn)) clickEl(refreshBtn);
        await sleep(3000);
        continue;
      }

      const ngSel = document.querySelector('ng-select[formcontrolname="diagnosticReport"]');
      if (!ngSel || !isVisible(ngSel)) {
        addLog('⏳ Чекаю появу поля «Діагностичний звіт»...');
        await sleep(1500);
        continue;
      }

      // Чи вже вибраний звіт у полі?
      const existingVal = normText(ngSel.querySelector('.ng-value-label'));
      if (!existingVal) {
        addLog(`🔽 Відкриваю список діагностичних звітів (спроба ${attempt}/8)...`);
        if (!ngSel.classList.contains('ng-select-opened')) {
          const trigger = ngSel.querySelector('.ng-arrow-wrapper') || ngSel.querySelector('.ng-select-container') || ngSel;
          clickEl(trigger);
          await sleep(450);
        }
        if (!ngSel.classList.contains('ng-select-opened')) {
          const combo = ngSel.querySelector('input[role="combobox"]');
          if (combo) {
            combo.focus();
            combo.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', code: 'ArrowDown', bubbles: true }));
          }
          await sleep(450);
        }

        const options = [...document.querySelectorAll('.ng-dropdown-panel .ng-option:not(.ng-option-disabled)')].filter(isVisible);
        const chosen = pickBestReportOption(options, requireMatch);

        if (!chosen) {
          addLog(
            options.length === 0
              ? '⏳ Звіт ще не підтягнувся з ЕСОЗ — натискаю «Оновити дані»...'
              : '⏳ Потрібний підписаний звіт ще не з’явився у списку — тисну «Оновити дані»...'
          );
          document.body.click();
          const refreshBtn = findButtonByText('Оновити дані', true);
          if (refreshBtn && !isDisabled(refreshBtn)) clickEl(refreshBtn);
          await sleep(3500);
          continue;
        }

        addLog(`✔ Обираю звіт: ${normText(chosen).slice(0, 65)}`);
        clickEl(chosen);
        await sleep(600);
      }

      // Тиснемо "Погасити в ЕСОЗ"
      const repayBtn = findButtonByText('Погасити в ЕСОЗ', true);
      if (!repayBtn || isDisabled(repayBtn)) {
        addLog('⏳ Кнопка «Погасити в ЕСОЗ» ще неактивна, чекаю...');
        await sleep(1500);
        continue;
      }

      addLog('🚀 Натискаю «Погасити в ЕСОЗ»...');
      clickEl(repayBtn);

      // Чекаємо підтвердження погашення або модалку
      const repaid = await waitFor(() => {
        if (isRemainderModalVisible()) return 'remainder';
        const s1 = getFieldValueByLabel('Статус в ЕСОЗ').toLowerCase();
        const s2 = getFieldValueByLabel('Стан в ЕСОЗ').toLowerCase();
        if (s1.includes('погашено') || s2.includes('погашено')) return 'done';
        const toasts = getToastMessages().join(' ').toLowerCase();
        if (toasts.includes('погашено') || toasts.includes('успішно погашен')) return 'done';
        if (toasts.includes('помилка') || toasts.includes('error')) return 'error';
        return null;
      }, 15000, 450);

      if (repaid === 'done') {
        addLog(`✅ Направлення #${dirId} успішно погашено в ЕСОЗ!`, 'ok');
        return true;
      }

      if (repaid === 'remainder') {
        pauseWithReason(
          `Відкрилось вікно «Залишок послуг за направленням» (#${dirId}). Перевірте звіт і натисніть потрібну кнопку, потім «Продовжити».`,
          'warn'
        );
        return false;
      }

      if (repaid === 'error') {
        const t = getToastMessages().join(' | ');
        pauseWithReason(`Помилка при погашенні #${dirId}: ${t}`, 'error');
        return false;
      }

      const refreshBtn = findButtonByText('Оновити дані', true);
      if (refreshBtn && !isDisabled(refreshBtn)) clickEl(refreshBtn);
      await sleep(2500);
    }

    pauseWithReason(`Не вдалося погасити направлення #${dirId} (звіт не підтягнувся або ЕСОЗ не відповідає).`, 'error');
    return false;
  }

  async function handleRepaymentPage(dirId) {
    await sleep(state.settings.delayMs);
    if (!state.running) return;

    // Дочекаємося завантаження картки направлення
    await waitFor(
      () => getFieldValueByLabel('Стан в ЕСОЗ') || findButtonByText('Взяти в роботу') || findButtonByText('Погасити в ЕСОЗ'),
      15000,
      400
    );
    if (!state.running) return;

    let statusEsoz = getFieldValueByLabel('Статус в ЕСОЗ').toLowerCase();
    let stateEsoz = getFieldValueByLabel('Стан в ЕСОЗ').toLowerCase();

    // 1. Вже погашено!
    if (statusEsoz.includes('погашено') || stateEsoz.includes('погашено')) {
      addLog(`✅ Направлення #${dirId} уже в статусі «Погашено»!`, 'ok');
      markDirectionDoneAndContinue(dirId);
      return;
    }

    // 2. Статус "Новий" -> натискаємо "Взяти в роботу" і ЧЕКАЄМО реального підтвердження ЕСОЗ
    if (stateEsoz.includes('новий') || (!findButtonByText('Погасити в ЕСОЗ', true) && findButtonByText('Взяти в роботу', true))) {
      const takeBtn = findButtonByText('Взяти в роботу', true);
      if (takeBtn && !isDisabled(takeBtn)) {
        addLog(`🛠 Натискаю «Взяти в роботу» (#${dirId})...`);
        clickEl(takeBtn);
        await sleep(1000);

        const inWork = await waitFor(() => {
          const st = getFieldValueByLabel('Стан в ЕСОЗ').toLowerCase();
          if (st.includes('в роботі')) return true;
          const toasts = getToastMessages().join(' ').toLowerCase();
          if (toasts.includes('успішно взято в роботу')) return true;
          if (findButtonByText('Погасити в ЕСОЗ', true)) return true;
          return false;
        }, 20000, 500);

        if (!state.running) return;
        if (!inWork) {
          const refreshBtn = findButtonByText('Оновити дані', true);
          if (refreshBtn) clickEl(refreshBtn);
          await sleep(2500);
          const stAfter = getFieldValueByLabel('Стан в ЕСОЗ').toLowerCase();
          if (!stAfter.includes('в роботі') && !findButtonByText('Погасити в ЕСОЗ', true)) {
            pauseWithReason(`Не вдалося взяти направлення #${dirId} в роботу (таймаут ЕСОЗ).`, 'error');
            return;
          }
        }
        addLog(`✔ Направлення #${dirId} взято в роботу.`, 'ok');
        await sleep(state.settings.delayMs);
      }
    }

    // Чекаємо завантаження блоку "Документи, створені з використанням поточного направлення" (до 4с),
    // щоб точно побачити авточернетку з ЛІС, якщо вона є!
    await waitFor(() => inspectCreatedDocsSection().isLoaded, 4000, 300);
    if (!state.running) return;

    const docs = inspectCreatedDocsSection();
    const alreadySignedByUs = state.signedDirectionIds.includes(dirId);

    // 3. Якщо вже є підписаний звіт (або щойно повернулись після підпису) — переходимо до погашення
    if (docs.hasSigned || alreadySignedByUs) {
      addLog(`📄 Знайдено підписаний звіт для #${dirId} — перевіряю погашення...`);
      const ok = await selectDiagnosticReportAndRepay(dirId);
      if (ok && state.running) {
        markDirectionDoneAndContinue(dirId);
      }
      return;
    }

    // 4. Пріоритет: якщо є автоматично створена чернетка з ЛІС (TerraLab) — відкриваємо й підписуємо саме її!
    if (docs.lisDraftRows.length > 0) {
      const draft = docs.lisDraftRows[0];
      addLog(`🧪 Знайдено авточернетку з ЛІС (#${draft.reportId || '?'}, ${draft.execAt || 'без дати'}) — відкриваю...`);
      state.activeDirectionId = dirId;
      state.lastReportId = draft.reportId || null;
      state.expectedExecAt = draft.execAt || '';
      saveState();
      if (draft.docLink.getAttribute('target')) draft.docLink.removeAttribute('target');
      clickEl(draft.docLink);
      return;
    }

    // 5. Якщо є інша непідписана чернетка — відкриваємо її
    if (docs.otherDraftRows.length > 0) {
      const draft = docs.otherDraftRows[0];
      addLog(`📝 Знайдено чернетку діагностичного звіту (#${draft.reportId || '?'}) — відкриваю...`);
      state.activeDirectionId = dirId;
      state.lastReportId = draft.reportId || null;
      state.expectedExecAt = draft.execAt || '';
      saveState();
      if (draft.docLink.getAttribute('target')) draft.docLink.removeAttribute('target');
      clickEl(draft.docLink);
      return;
    }

    // 6. Якщо чернетки з ЛІС немає — створюємо новий діагностичний звіт самі
    const addReportBtn = findButtonByText('+ Додати діагностичний звіт');
    if (addReportBtn && !isDisabled(addReportBtn)) {
      addLog(`➕ Авточернетки з ЛІС немає — натискаю «+ Додати діагностичний звіт» (#${dirId})...`);
      state.activeDirectionId = dirId;
      state.lastReportId = null;
      state.expectedExecAt = '';
      saveState();
      clickEl(addReportBtn);
      return;
    }

    pauseWithReason(`На сторінці #${dirId} не знайдено кнопку «+ Додати діагностичний звіт».`, 'warn');
  }

  function markDirectionDoneAndContinue(dirId) {
    if (!state.processedDirectionIds.includes(dirId)) {
      state.processedDirectionIds.push(dirId);
    }
    state.lastReportId = null;
    state.expectedExecAt = '';
    saveState();

    if (state.mode === 'single') {
      finishCurrentBatchItem('done', `Погашено #${dirId}`);
      return;
    }

    const item = state.queue[state.currentIndex];
    if (item && state.settings.multiMode === 'all' && item.note === 'partial') {
      // Повертаємось до пошуку того самого номера, щоб перевірити решту активних гістологій
      addLog(`🔁 Перевіряю, чи залишились ще активні гістології за номером ${item.req}...`);
      openDirectionsSearch(item.req);
      return;
    }

    finishCurrentBatchItem('done', `Погашено #${dirId}`);
  }

  // ===================== STEP 3: DIAGNOSTIC REPORT PAGE =====================
  function shiftExecutionTimeBack(minutesBack = 3) {
    const labels = [...document.querySelectorAll('label, span, div, p')].filter(
      (el) =>
        !el.closest('#h24-auto-panel') &&
        isVisible(el) &&
        el.children.length <= 2 &&
        normText(el).toLowerCase().startsWith('дата виконання')
    );

    for (const lbl of labels) {
      let row = lbl.parentElement;
      for (let i = 0; i < 4 && row; i++) {
        const inputs = [...row.querySelectorAll('input')].filter((inp) => isVisible(inp) && !inp.disabled && !inp.readOnly);
        const timeInputs = inputs.filter((inp) => /^\d{1,2}$/.test((inp.value || '').trim()));
        if (timeInputs.length >= 2) {
          const hInp = timeInputs[0];
          const mInp = timeInputs[1];
          const curH = parseInt(hInp.value.trim(), 10);
          const curM = parseInt(mInp.value.trim(), 10);
          if (!Number.isNaN(curH) && !Number.isNaN(curM) && curH <= 23 && curM <= 59) {
            const total = Math.max(0, curH * 60 + curM - minutesBack);
            const newH = String(Math.floor(total / 60)).padStart(2, '0');
            const newM = String(total % 60).padStart(2, '0');
            setAngularInput(hInp, newH);
            setAngularInput(mInp, newM);
            return `${newH}:${newM}`;
          }
        }
        row = row.parentElement;
      }
    }
    return null;
  }

  function findFormValidationError() {
    const errEl = [...document.querySelectorAll('span, div, p, small, mat-error')].find((el) => {
      if (el.closest('#h24-auto-panel') || !isVisible(el) || el.children.length > 1) return false;
      const t = normText(el).toLowerCase();
      return t === "обов'язкове поле" || t === 'обов’язкове поле' || t.includes('необхідно заповнити');
    });
    return errEl || null;
  }

  function getErrorToastMessages() {
    const errToasts = [...document.querySelectorAll('.toast-error, [class*="toast-error"], .ngx-toastr.toast-error')];
    return errToasts.filter(isVisible).map(normText).filter(Boolean);
  }

  async function handleDiagnosticReportPage(reportId) {
    state.lastReportId = reportId;
    saveState();

    await sleep(Math.max(1200, state.settings.delayMs));
    if (!state.running) return;

    // Якщо КЕП попросив пароль — пауза
    if (isKepPasswordPromptVisible()) {
      pauseWithReason('Потрібно ввести пароль КЕП. Введіть пароль, підпишіть, і натисніть «Продовжити».');
      return;
    }

    // Чекаємо завантаження кнопки підписання
    const signBtn = await waitFor(() => findButtonByText('Підписати КЕП в ЕСОЗ', true), 15000, 400);
    if (!state.running) return;

    if (!signBtn) {
      if (state.activeDirectionId) {
        if (!state.signedDirectionIds.includes(state.activeDirectionId)) {
          state.signedDirectionIds.push(state.activeDirectionId);
          saveState();
        }
        addLog('📄 Кнопки підписання немає (ймовірно, звіт уже підписано) — повертаюсь до направлення...');
        const back = findButtonByText('Назад', true) || findButtonByText('Закрити', true);
        if (back) clickEl(back);
        else location.href = `https://mis.h24.ua/new/profile/doctor/directions/${state.activeDirectionId}/repayment`;
      } else {
        pauseWithReason('Не знайдено кнопку «Підписати КЕП в ЕСОЗ».');
      }
      return;
    }

    if (!state.settings.autoSign) {
      pauseWithReason('Автопідписання вимкнено. Перевірте звіт, підпишіть вручну й натисніть «Продовжити».');
      return;
    }

    // 1. Чекаємо, поки Angular підвантажить основні поля форми (послуга, виконавець, дата виконання) і зникне спінер
    await waitFor(() => {
      const filledSelects = [...document.querySelectorAll('.ng-value-label')].filter(
        (el) => !el.closest('#h24-auto-panel') && isVisible(el) && normText(el).length > 2
      );
      const hasDate = [...document.querySelectorAll('input')].some(
        (inp) => !inp.closest('#h24-auto-panel') && isVisible(inp) && /\d{2}\.\d{2}\.\d{4}/.test(inp.value || '')
      );
      const hasSpinner = [...document.querySelectorAll('.spinner, mat-spinner, [class*="loader"], [class*="loading"]')].some(
        (el) => !el.closest('#h24-auto-panel') && isVisible(el)
      );
      return filledSelects.length >= 2 && hasDate && !hasSpinner;
    }, 10000, 350);
    if (!state.running) return;

    // 2. Додаткова налаштовувана затримка перед підписом, щоб автополя точно встигли заповнитись
    const signDelaySec = Math.max(0.5, parseFloat(state.settings.signDelaySec) || 3.5);
    addLog(`⏳ Чекаю ${signDelaySec}с, щоб усі поля звіту встигли автозаповнитись...`);
    await sleep(Math.round(signDelaySec * 1000));
    if (!state.running) return;

    if (state.settings.clickGenerateConclusion) {
      const genBtn = findButtonByText('Сформувати заключення', true);
      if (genBtn && !isDisabled(genBtn)) {
        addLog('📝 Натискаю «Сформувати заключення»...');
        clickEl(genBtn);
        await sleep(1000);
      }
    }

    const freshSignBtn = findButtonByText('Підписати КЕП в ЕСОЗ', true);
    if (!freshSignBtn || isDisabled(freshSignBtn)) {
      pauseWithReason('Кнопка «Підписати КЕП в ЕСОЗ» неактивна (можливо, не заповнено обов’язкове поле).', 'warn');
      return;
    }

    addLog(`✍ Натискаю «Підписати КЕП в ЕСОЗ» (звіт #${reportId})...`);
    freshSignBtn.focus?.();
    clickEl(freshSignBtn);
    await sleep(1400);

    // Чекаємо завершення підписання або редіректу назад
    let start = Date.now();
    let lastSignClickAt = Date.now();
    let signClickAttempts = 1;
    let timeFixAttempts = 0;
    let lastTimeFixAt = 0;

    while (Date.now() - start < 45000) {
      if (!state.running) return;

      if (getPageType().type !== 'diagnostic-report') {
        if (state.activeDirectionId && !state.signedDirectionIds.includes(state.activeDirectionId)) {
          state.signedDirectionIds.push(state.activeDirectionId);
          saveState();
        }
        addLog(`✅ Звіт #${reportId} підписано, повернулись на направлення.`, 'ok');
        return;
      }

      if (isKepPasswordPromptVisible()) {
        pauseWithReason('Health24 запитав пароль КЕП. Введіть його, дочекайтесь підпису і натисніть «Продовжити».');
        return;
      }

      // Модалка «Відсутні спостереження в діагностичному звіті» → тиснемо «Продовжити»
      const continueModalBtn = findButtonByText('Продовжити', true);
      if (continueModalBtn && !isDisabled(continueModalBtn)) {
        addLog('⏭ Вікно «Відсутні спостереження» — натискаю «Продовжити»...');
        clickEl(continueModalBtn);
        start = Date.now();
        lastSignClickAt = Date.now();
        await sleep(1400);
        continue;
      }

      // Якщо годинник ПК поспішає — Health24 видає «Час внесення не повинен бути в майбутньому»
      const toastText = getToastMessages().join(' ').toLowerCase();
      if (toastText.includes('майбутньому') && Date.now() - lastTimeFixAt > 3500) {
        if (timeFixAttempts < 3) {
          timeFixAttempts++;
          lastTimeFixAt = Date.now();
          const newTime = shiftExecutionTimeBack(timeFixAttempts === 1 ? 3 : 5);
          if (newTime) {
            addLog(`⏰ Помилка «Час у майбутньому» — зсуваю час на ${newTime} і підписую знову...`, 'warn');
            await sleep(700);
            const retrySignBtn = findButtonByText('Підписати КЕП в ЕСОЗ', true);
            if (retrySignBtn && !isDisabled(retrySignBtn)) {
              retrySignBtn.focus?.();
              clickEl(retrySignBtn);
              start = Date.now();
              lastSignClickAt = Date.now();
              await sleep(1500);
            }
            continue;
          }
        }
        pauseWithReason(
          'Помилка «Час внесення не повинен бути в майбутньому». Синхронізуйте годинник Windows і натисніть «Продовжити».',
          'error'
        );
        return;
      }

      // Інша червона помилка від Health24/ЕСОЗ — одразу показуємо, не чекаємо 45с!
      const errToasts = getErrorToastMessages();
      if (errToasts.length > 0 && !errToasts.join(' ').toLowerCase().includes('майбутньому')) {
        pauseWithReason(`Помилка Health24 при підписанні #${reportId}: ${errToasts.join(' | ')}`, 'error');
        return;
      }

      // Якщо після кліку підсвітилось незаповнене обов'язкове поле — прокручуємо до нього й ставимо паузу
      if (!isSigningInProgress() && Date.now() - lastSignClickAt > 1800) {
        const valErr = findFormValidationError();
        if (valErr) {
          valErr.scrollIntoView({ behavior: 'smooth', block: 'center' });
          pauseWithReason(
            `У звіті #${reportId} не заповнене обов’язкове поле (прокрутив до нього). Заповніть, підпишіть і натисніть «Продовжити».`,
            'warn'
          );
          return;
        }
      }

      // Якщо вікно підпису не з’явилось через 3.5с (форма/перевірка НСЗУ ще довантажувалась при 1-му кліку) — повторюємо клік!
      const currentSignBtn = findButtonByText('Підписати КЕП в ЕСОЗ', true);
      if (
        !isSigningInProgress() &&
        currentSignBtn &&
        !isDisabled(currentSignBtn) &&
        signClickAttempts < 4 &&
        Date.now() - lastSignClickAt >= 3500
      ) {
        signClickAttempts++;
        lastSignClickAt = Date.now();
        addLog(`🔁 Вікно підпису не з’явилось — повторно натискаю «Підписати КЕП в ЕСОЗ» (спроба ${signClickAttempts}/4)...`, 'warn');
        currentSignBtn.focus?.();
        clickEl(currentSignBtn);
        await sleep(1400);
        continue;
      }

      if (!isSigningInProgress() && !currentSignBtn) {
        if (state.activeDirectionId && !state.signedDirectionIds.includes(state.activeDirectionId)) {
          state.signedDirectionIds.push(state.activeDirectionId);
          saveState();
        }
        addLog(`✅ Звіт #${reportId} підписано! Повертаюсь до направлення...`, 'ok');
        await sleep(1000);
        const back = findButtonByText('Назад', true) || findButtonByText('Закрити', true);
        if (back) clickEl(back);
        else if (state.activeDirectionId) {
          location.href = `https://mis.h24.ua/new/profile/doctor/directions/${state.activeDirectionId}/repayment`;
        }
        return;
      }

      await sleep(600);
    }

    pauseWithReason(`Підписання звіту #${reportId} триває занадто довго (45с). Перевірте вікно КЕП.`, 'warn');
  }

  // ===================== MAIN LOOP (SPA-SAFE) =====================
  let busy = false;
  let lastHandledUrl = '';

  async function tick() {
    if (!state.running || busy) return;

    const currentUrl = location.href;
    const page = getPageType();

    // Щоб не запускати один і той самий обробник повторно на тій самій сторінці
    if (currentUrl === lastHandledUrl) return;

    busy = true;
    lastHandledUrl = currentUrl;
    try {
      if (page.type === 'directions') {
        await handleDirectionsPage();
      } else if (page.type === 'direction-tab') {
        // Сторінка направлення відкрилась на іншій вкладці (напр. "Дані створення") або редіректиться
        await sleep(1200);
        if (state.running && getPageType().type === 'direction-tab') {
          const repTab = [...document.querySelectorAll('a.tabs-scroll__item, a')].find(
            (el) => isVisible(el) && normText(el).toLowerCase() === 'дані погашення'
          );
          if (repTab) {
            addLog(`📑 Перемикаюсь на вкладку «Дані погашення» (#${page.id})...`);
            clickEl(repTab);
          } else {
            location.href = `https://mis.h24.ua/new/profile/doctor/directions/${page.id}/repayment`;
          }
        }
      } else if (page.type === 'repayment') {
        await handleRepaymentPage(page.id);
      } else if (page.type === 'diagnostic-report') {
        await handleDiagnosticReportPage(page.id);
      } else if (state.mode === 'batch' && state.currentIndex < state.queue.length) {
        await sleep(1500);
        if (state.running && getPageType().type === 'other') {
          addLog(`↪ Переходжу до пошуку з ${location.pathname}`);
          openDirectionsSearch(state.queue[state.currentIndex].req);
        }
      }
    } catch (e) {
      console.error('[H24 Auto] error:', e);
      pauseWithReason(`Неочікувана помилка: ${e.message}`, 'error');
    } finally {
      busy = false;
      if (state.running && (pendingDirectionsRetrigger || location.href !== lastHandledUrl)) {
        setTimeout(() => {
          if (state.running && !busy && (pendingDirectionsRetrigger || location.href !== lastHandledUrl)) {
            pendingDirectionsRetrigger = false;
            tick();
          }
        }, 400);
      }
    }
  }

  setInterval(() => {
    if (state.running && !busy) {
      if (pendingDirectionsRetrigger || location.href !== lastHandledUrl) {
        pendingDirectionsRetrigger = false;
        tick();
      }
    }
  }, 700);

  // ===================== UI WIDGET =====================
  function injectStyles() {
    if (document.getElementById('h24-auto-style')) return;
    const style = document.createElement('style');
    style.id = 'h24-auto-style';
    style.textContent = `
      #h24-auto-panel {
        position: fixed; right: 16px; bottom: 16px; z-index: 99999;
        width: 340px; max-height: 85vh; display: flex; flex-direction: column;
        background: #ffffff; border: 1px solid #cbd5e1; border-radius: 10px;
        box-shadow: 0 10px 30px rgba(15, 23, 42, 0.22);
        font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
        font-size: 12.5px; color: #0f172a; overflow: hidden;
      }
      #h24-auto-panel.min { width: auto; }
      #h24-auto-hdr {
        display: flex; align-items: center; justify-content: space-between;
        padding: 8px 12px; background: #1e293b; color: #fff; cursor: pointer; user-select: none;
      }
      #h24-auto-hdr .title { font-weight: 600; display: flex; align-items: center; gap: 6px; }
      #h24-auto-hdr .dot { width: 8px; height: 8px; border-radius: 50%; background: #94a3b8; }
      #h24-auto-hdr .dot.on { background: #22c55e; box-shadow: 0 0 6px #22c55e; }
      #h24-auto-body { padding: 10px 12px; overflow-y: auto; display: flex; flex-direction: column; gap: 8px; }
      #h24-auto-panel.min #h24-auto-body { display: none; }
      #h24-auto-body textarea {
        width: 100%; height: 82px; resize: vertical; padding: 6px 8px;
        border: 1px solid #cbd5e1; border-radius: 6px; font-family: monospace; font-size: 12px;
        box-sizing: border-box;
      }
      .h24-row { display: flex; gap: 6px; flex-wrap: wrap; }
      .h24-btn {
        flex: 1; padding: 6px 10px; border: none; border-radius: 6px; cursor: pointer;
        font-weight: 600; font-size: 12px; transition: opacity .15s;
      }
      .h24-btn:hover { opacity: 0.9; }
      .h24-btn-green { background: #16a34a; color: #fff; }
      .h24-btn-blue { background: #2563eb; color: #fff; }
      .h24-btn-red { background: #dc2626; color: #fff; }
      .h24-btn-gray { background: #e2e8f0; color: #1e293b; }
      .h24-settings {
        background: #f8fafc; border: 1px solid #e2e8f0; border-radius: 6px; padding: 8px;
        display: flex; flex-direction: column; gap: 6px;
      }
      .h24-settings label { display: flex; flex-direction: column; gap: 2px; font-size: 11.5px; color: #475569; }
      .h24-settings label.inline { flex-direction: row; align-items: center; gap: 6px; color: #0f172a; }
      .h24-settings input[type="text"], .h24-settings input[type="number"], .h24-settings select {
        padding: 4px 6px; border: 1px solid #cbd5e1; border-radius: 4px; font-size: 12px;
      }
      .h24-stats { font-size: 11.5px; color: #334155; background: #f1f5f9; padding: 5px 8px; border-radius: 6px; }
      .h24-logs {
        max-height: 140px; overflow-y: auto; background: #0f172a; color: #e2e8f0;
        border-radius: 6px; padding: 6px 8px; font-family: monospace; font-size: 11px; line-height: 1.4;
      }
      .h24-log-ok { color: #4ade80; }
      .h24-log-warn { color: #facc15; }
      .h24-log-error { color: #f87171; }
    `;
    document.head.appendChild(style);
  }

  function createPanel() {
    if (document.getElementById('h24-auto-panel')) return;
    injectStyles();

    const panel = document.createElement('div');
    panel.id = 'h24-auto-panel';
    panel.innerHTML = `
      <div id="h24-auto-hdr">
        <div class="title"><span class="dot" id="h24-dot"></span><span>H24 Авто-погашення v${SCRIPT_VERSION}</span></div>
        <span id="h24-min-btn">▼</span>
      </div>
      <div id="h24-auto-body">
        <textarea id="h24-req-input" placeholder="Скануйте або вставте номери направлень сюди (по 1 на рядок)..."></textarea>
        <div class="h24-row">
          <button class="h24-btn h24-btn-green" id="h24-start-batch">▶ Запустити список</button>
          <button class="h24-btn h24-btn-red" id="h24-stop-btn" style="display:none;">⏹ Стоп / Пауза</button>
        </div>
        <div class="h24-row">
          <button class="h24-btn h24-btn-blue" id="h24-start-single">⚡ Лише поточне</button>
          <button class="h24-btn h24-btn-gray" id="h24-resume-btn" style="display:none;">▶ Продовжити</button>
        </div>
        <div class="h24-stats" id="h24-stats"></div>
        <details>
          <summary style="cursor:pointer;font-weight:600;color:#334155;">⚙ Налаштування</summary>
          <div class="h24-settings" style="margin-top:6px;">
            <label>
              Фільтр послуги (через кому, порожньо = всі активні):
              <input type="text" id="h24-set-filter" />
            </label>
            <label>
              Якщо за 1 номером кілька активних:
              <select id="h24-set-multi">
                <option value="pause">Пауза (підсвітити і вибрати вручну)</option>
                <option value="all">Погасити всі активні по черзі</option>
                <option value="first">Лише перше активне</option>
              </select>
            </label>
            <label class="inline">
              <input type="checkbox" id="h24-set-autosign" />
              Автоматично тиснути «Підписати КЕП в ЕСОЗ»
            </label>
            <label class="inline">
              <input type="checkbox" id="h24-set-conclusion" />
              Натискати «Сформувати заключення» перед підписом
            </label>
            <label>
              Затримка перед «Підписати КЕП» (сек):
              <input type="number" id="h24-set-sign-delay" min="0.5" max="20" step="0.5" />
            </label>
            <label>
              Пауза між кроками (мс):
              <input type="number" id="h24-set-delay" min="300" max="5000" step="100" />
            </label>
          </div>
        </details>
        <div class="h24-logs" id="h24-logs"></div>
        <div class="h24-row">
          <button class="h24-btn h24-btn-gray" id="h24-copy-report">📋 Копіювати звіт</button>
          <button class="h24-btn h24-btn-gray" id="h24-clear-btn">🧹 Скинути</button>
        </div>
      </div>
    `;
    document.body.appendChild(panel);

    // Events
    panel.querySelector('#h24-auto-hdr').onclick = () => {
      state.minimized = !state.minimized;
      saveState();
      renderUI();
    };

    const filterEl = panel.querySelector('#h24-set-filter');
    const multiEl = panel.querySelector('#h24-set-multi');
    const autoSignEl = panel.querySelector('#h24-set-autosign');
    const conclEl = panel.querySelector('#h24-set-conclusion');
    const signDelayEl = panel.querySelector('#h24-set-sign-delay');
    const delayEl = panel.querySelector('#h24-set-delay');

    filterEl.value = state.settings.serviceFilter;
    multiEl.value = state.settings.multiMode;
    autoSignEl.checked = state.settings.autoSign;
    conclEl.checked = state.settings.clickGenerateConclusion;
    signDelayEl.value = state.settings.signDelaySec;
    delayEl.value = state.settings.delayMs;

    const saveSettings = () => {
      state.settings.serviceFilter = filterEl.value;
      state.settings.multiMode = multiEl.value;
      state.settings.autoSign = autoSignEl.checked;
      state.settings.clickGenerateConclusion = conclEl.checked;
      state.settings.signDelaySec = Math.max(0.5, parseFloat(signDelayEl.value) || 3.5);
      state.settings.delayMs = Math.max(300, parseInt(delayEl.value, 10) || 900);
      saveState();
    };
    [filterEl, multiEl, autoSignEl, conclEl, signDelayEl, delayEl].forEach((el) => el.addEventListener('change', saveSettings));

    panel.querySelector('#h24-start-batch').onclick = () => {
      const text = panel.querySelector('#h24-req-input').value;
      const reqs = parseRequisitions(text);
      if (reqs.length === 0) {
        addLog('⚠ Не знайдено жодного номера формату XXXX-XXXX-XXXX-XXXX', 'warn');
        return;
      }
      state.mode = 'batch';
      state.queue = reqs.map((r) => ({ req: r, status: 'pending', note: '' }));
      state.currentIndex = 0;
      state.processedDirectionIds = [];
      state.signedDirectionIds = [];
      state.activeDirectionId = null;
      state.lastReportId = null;
      state.expectedExecAt = '';
      state.stepAttempts = 0;
      state.running = true;
      lastHandledUrl = '';
      saveState();
      addLog(`🚀 Старт пакета: ${reqs.length} номер(ів).`, 'ok');
      openDirectionsSearch(reqs[0]);
    };

    panel.querySelector('#h24-start-single').onclick = () => {
      const page = getPageType();
      if (page.type !== 'repayment' && page.type !== 'diagnostic-report') {
        addLog('⚠ Відкрийте конкретне направлення (Дані погашення), щоб запустити «Лише поточне».', 'warn');
        return;
      }
      state.mode = 'single';
      state.activeDirectionId = page.type === 'repayment' ? page.id : state.activeDirectionId;
      state.expectedExecAt = '';
      state.running = true;
      lastHandledUrl = '';
      saveState();
      addLog('⚡ Запуск обробки поточного направлення...', 'ok');
      tick();
    };

    panel.querySelector('#h24-resume-btn').onclick = () => {
      state.running = true;
      lastHandledUrl = '';
      saveState();
      addLog('▶ Продовження роботи...', 'ok');
      tick();
    };

    panel.querySelector('#h24-stop-btn').onclick = () => {
      state.running = false;
      saveState();
      addLog('⏹ Зупинено користувачем.', 'warn');
      renderUI();
    };

    panel.querySelector('#h24-copy-report').onclick = () => {
      const lines = state.queue.map((q) => `${q.req}\t${q.status}\t${q.note || ''}`);
      navigator.clipboard?.writeText(lines.join('\n'));
      addLog(`📋 Звіт (${lines.length} рядків) скопійовано в буфер обміну.`, 'ok');
    };

    panel.querySelector('#h24-clear-btn').onclick = () => {
      const savedSettings = { ...state.settings };
      state = defaultState();
      state.settings = savedSettings;
      panel.querySelector('#h24-req-input').value = '';
      lastHandledUrl = '';
      saveState();
      renderUI();
    };

    renderUI();
  }

  function renderUI() {
    const panel = document.getElementById('h24-auto-panel');
    if (!panel) return;

    panel.classList.toggle('min', !!state.minimized);
    panel.querySelector('#h24-min-btn').textContent = state.minimized ? '▲' : '▼';
    panel.querySelector('#h24-dot').classList.toggle('on', !!state.running);

    const startBatch = panel.querySelector('#h24-start-batch');
    const stopBtn = panel.querySelector('#h24-stop-btn');
    const resumeBtn = panel.querySelector('#h24-resume-btn');
    const startSingle = panel.querySelector('#h24-start-single');

    startBatch.style.display = state.running ? 'none' : '';
    startSingle.style.display = state.running ? 'none' : '';
    stopBtn.style.display = state.running ? '' : 'none';
    const canResume = !state.running && ((state.mode === 'batch' && state.currentIndex < state.queue.length) || state.mode === 'single');
    resumeBtn.style.display = canResume && state.logs.length > 0 ? '' : 'none';

    const done = state.queue.filter((q) => q.status === 'done').length;
    const skipped = state.queue.filter((q) => q.status === 'skipped').length;
    const err = state.queue.filter((q) => q.status === 'error').length;
    const cur = state.queue[state.currentIndex];
    const statsEl = panel.querySelector('#h24-stats');
    if (state.queue.length > 0) {
      statsEl.textContent = `Черга: ${Math.min(state.currentIndex + 1, state.queue.length)}/${state.queue.length} | ✅ ${done} | ⏭ ${skipped} | ❌ ${err}${cur ? ` | Зараз: ${cur.req}` : ''}`;
    } else {
      statsEl.textContent = 'Готово до роботи. Проскануйте номери або відкрийте направлення і тисніть «Лише поточне».';
    }

    const logsEl = panel.querySelector('#h24-logs');
    logsEl.innerHTML = state.logs
      .map((l) => `<div class="h24-log-${l.type}">[${l.time}] ${l.msg.replace(/</g, '&lt;')}</div>`)
      .join('');
  }

  // Ініціалізація панелі після завантаження DOM
  const initTimer = setInterval(() => {
    if (document.body) {
      createPanel();
      clearInterval(initTimer);
      if (state.running) tick();
    }
  }, 500);
})();
