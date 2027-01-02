/* Grand Dial — DOM controller, wall-clock loop, cross-tab sync, dialogs, and inline SVG charts. */
(() => {
  'use strict';

  const C = window.GDCore;
  const SVG_NS = 'http://www.w3.org/2000/svg';

  const paramKey = (() => {
    try {
      const k = new URLSearchParams(window.location.search).get('storageKey');
      return k && /^[a-zA-Z0-9_-]{1,48}$/.test(k) ? k : null;
    } catch (_) {
      return null;
    }
  })();
  const STORAGE_KEY = window.__GD_STORAGE_KEY__ || paramKey || C.DEFAULT_STORAGE_KEY;
  const CHANNEL_NAME = `grand_dial_sync_${STORAGE_KEY}`;

  const $ = (id) => document.getElementById(id);
  const el = (tag, cls, text) => {
    const n = document.createElement(tag);
    if (cls) n.className = cls;
    if (text !== undefined && text !== null) n.textContent = text;
    return n;
  };
  const svgEl = (tag, attrs = {}) => {
    const n = document.createElementNS(SVG_NS, tag);
    for (const [k, v] of Object.entries(attrs)) n.setAttribute(k, String(v));
    return n;
  };

  let storageWarning = null;
  let audioBlocked = false;
  let editingProjectId = null;
  let celebrateMsg = null;
  let celebrateTimer = null;
  let flashTimer = null;
  let flashPhase = false;
  let activeAlarmNotif = null;
  let lastActionMs = 0;
  let lastDayKey = C.toDateKey(Date.now());
  let lastRunningKey = null;
  let activeQuote = null;
  let lastNotifQuote = null;
  let lastVoicePreset = null;
  let speakTimer = null;
  let pendingRankChange = null;
  let idleSinceMs = Date.now();
  let lastIdleNudgeAt = 0;
  let idleNudgeCount = 0;
  let syncGraceUntil = Date.now() + 2000;

  function pickRandomQuote(exclude) {
    const list = Array.isArray(state.settings.quotes) ? state.settings.quotes.filter(Boolean) : [];
    if (list.length === 0) return 'Just begin. Messy is fine.';
    if (list.length === 1) return list[0];
    const pool = exclude ? list.filter((q) => q !== exclude) : list;
    const src = pool.length > 0 ? pool : list;
    return src[Math.floor(Math.random() * src.length)];
  }

  const loaded = C.loadFromStorage(window.localStorage, STORAGE_KEY, Date.now());
  let state = loaded.state;
  storageWarning = loaded.warning;

  const audio = new window.GDAudio((blocked) => {
    audioBlocked = Boolean(blocked);
    renderBanners();
  });

  let bc = null;
  try {
    if (typeof window.BroadcastChannel === 'function') {
      bc = new window.BroadcastChannel(CHANNEL_NAME);
      bc.onmessage = () => syncFromStorage();
    }
  } catch (_) {}

  function persist(broadcast = true, syncTimer = true, cancelPush = false) {
    const res = C.saveToStorage(window.localStorage, STORAGE_KEY, state);
    if (!res.ok) {
      storageWarning = res.warning;
    } else if (storageWarning && storageWarning.includes('full')) {
      storageWarning = null;
    }
    if (broadcast && bc) {
      try { bc.postMessage({ t: Date.now() }); } catch (_) {}
    }
    if (typeof window.__GD_ON_PERSIST__ === 'function') {
      try { window.__GD_ON_PERSIST__(state, { syncTimer, cancelPush }); } catch (_) {}
    }
    renderBanners();
  }

  function syncFromStorage() {
    const fresh = C.loadFromStorage(window.localStorage, STORAGE_KEY, Date.now()).state;
    const prevRinging = state.timer.ringing;
    state.sessions = C.mergeSessionLists(state.sessions, fresh.sessions);
    if (fresh.meta.updatedAt >= state.meta.updatedAt) {
      state.settings = fresh.settings;
      state.projects = fresh.projects;
      state.selectedProjectId = fresh.selectedProjectId;
      state.timer = fresh.timer;
      state.statsRange = fresh.statsRange;
      state.statsScope = fresh.statsScope;
      state.meta = fresh.meta;
    }
    if (prevRinging && !state.timer.ringing) {
      haltAlarmEffects();
    } else if (!prevRinging && state.timer.ringing) {
      beginAlarmEffects(state.timer.ringingMode, state.timer.ringingReason);
    }
    syncFocusSound();
    renderAll();
  }

  /* ==================== Notifications & Alarm Effects ==================== */
  function notificationStatusText() {
    if (typeof Notification === 'undefined') return 'Not supported in this browser';
    if (Notification.permission === 'granted') return 'Allowed';
    if (Notification.permission === 'denied') return 'Blocked in browser site settings';
    return 'Not yet requested';
  }

  function showSystemNotification(title, options, onFallbackClick) {
    if ('serviceWorker' in navigator && navigator.serviceWorker.ready) {
      return navigator.serviceWorker.ready
        .then((reg) => reg.showNotification(title, options))
        .catch(() => {
          try {
            const n = new Notification(title, options);
            if (onFallbackClick) n.onclick = onFallbackClick;
          } catch (_) {}
        });
    }
    try {
      const n = new Notification(title, options);
      if (onFallbackClick) n.onclick = onFallbackClick;
    } catch (_) {}
    return Promise.resolve();
  }

  const tts = window.GDTTS && window.GDTTS.defaultController ? window.GDTTS.defaultController : null;

  function stopSpeakingQuote() {
    if (speakTimer !== null) {
      clearTimeout(speakTimer);
      speakTimer = null;
    }
    if (tts) tts.stop();
    try {
      if (typeof window !== 'undefined' && 'speechSynthesis' in window) {
        window.speechSynthesis.cancel();
      }
    } catch (_) {}
  }

  function pickNaturalVoice() {
    const voices = window.speechSynthesis.getVoices() || [];
    if (!voices.length) return null;
    return (
      voices.find((v) => /natural|neural|google.*english/i.test(v.name) && /^en/i.test(v.lang)) ||
      voices.find((v) => /^en(-|_|$)/i.test(v.lang) && v.default) ||
      voices.find((v) => /^en(-|_|$)/i.test(v.lang)) ||
      voices[0]
    );
  }

  function speakWithDeviceVoice(cleanText, volume) {
    if (!cleanText) return;
    if (typeof window === 'undefined' || !('speechSynthesis' in window) || typeof SpeechSynthesisUtterance === 'undefined') return;
    try {
      window.speechSynthesis.cancel();
      const u = new SpeechSynthesisUtterance(String(cleanText));
      const v = pickNaturalVoice();
      if (v) u.voice = v;
      u.rate = 0.92;
      u.pitch = 0.98;
      u.volume = volume;
      window.speechSynthesis.speak(u);
    } catch (_) {}
  }

  function getSelectedVoicePresets() {
    const list = Array.isArray(state.settings.voicePresets) ? state.settings.voicePresets : [];
    const cleaned = C.sanitizeVoicePresets ? C.sanitizeVoicePresets(list, state.settings.voicePreset) : ['device'];
    return cleaned.length > 0 ? cleaned : ['device'];
  }

  function pickRandomVoicePreset() {
    const list = getSelectedVoicePresets();
    if (list.length === 1) {
      lastVoicePreset = list[0];
      return list[0];
    }
    const pool = lastVoicePreset ? list.filter((id) => id !== lastVoicePreset) : list;
    const src = pool.length > 0 ? pool : list;
    const chosen = src[Math.floor(Math.random() * src.length)];
    lastVoicePreset = chosen;
    return chosen;
  }

  function speakQuote(quote, delayMs = 1100, force = false, isPreview = false) {
    if ((!state.settings.speakQuotes && !force) || !quote) return null;
    const rawVol = Number(state.settings.alarmVolume);
    const vol = Math.max(0.15, Math.min(1, Number.isFinite(rawVol) ? rawVol / 100 : 0.6));
    const cleanQuote = C.stripEmojis ? C.stripEmojis(quote) : String(quote).trim();
    if (!cleanQuote) return null;
    const chosenPreset = pickRandomVoicePreset();
    stopSpeakingQuote();
    if (tts) {
      const promise = tts.speak({
        quote: cleanQuote,
        presetId: chosenPreset,
        volume: vol,
        delayMs,
        isPreview,
        deviceSpeakFn: (t) => speakWithDeviceVoice(t, vol),
      });
      return { chosenPreset, promise };
    }
    speakTimer = setTimeout(() => {
      speakTimer = null;
      speakWithDeviceVoice(cleanQuote, vol);
    }, delayMs);
    return { chosenPreset, promise: Promise.resolve({ source: 'device' }) };
  }

  function nextNotificationQuote() {
    const q = pickRandomQuote(lastNotifQuote);
    if (!q) return null;
    lastNotifQuote = q;
    return q;
  }

  function withRandomQuote(body, quote) {
    const q = quote !== undefined ? quote : nextNotificationQuote();
    return q ? `${body}\n~ ${q}` : body;
  }

  function sendNotification(title, body, persistent) {
    if (!state.settings.notificationsEnabled) return;
    if (typeof Notification === 'undefined' || Notification.permission !== 'granted') return;
    const opts = {
      body,
      requireInteraction: Boolean(persistent),
      renotify: Boolean(persistent),
      tag: persistent ? 'grand-dial-alarm' : 'grand-dial-reminder',
    };
    showSystemNotification(title, opts, () => {
      try { window.focus(); } catch (_) {}
      if (persistent) handleStopAlarm();
    });
  }

  function beginAlarmEffects(finishedMode, reason) {
    const label =
      reason === 'test'
        ? 'Test alarm'
        : finishedMode === 'pomodoro'
          ? `Focus complete (${C.projectName(state, state.selectedProjectId)})`
          : 'Break complete — ready to focus';

    audio.startAlarm({
      sound: state.settings.alarmSound,
      volume: state.settings.alarmVolume,
      ringUntilStop: state.settings.ringUntilStop,
      repeat: state.settings.alarmRepeat,
      onAutoEnd: () => {
        if (state.timer.ringing) {
          C.stopAlarm(state, Date.now());
          haltAlarmEffects();
          persist(true);
          renderDial();
        }
      },
    });
    audioBlocked = state.settings.alarmVolume > 0 && audio.isBlocked();
    const alarmQuote = nextNotificationQuote();
    sendNotification('Grand Dial', withRandomQuote(label, alarmQuote), true);
    speakQuote(alarmQuote, 1100);

    if (flashTimer) clearInterval(flashTimer);
    flashPhase = true;
    document.title = `ALARM — ${label}`;
    flashTimer = setInterval(() => {
      flashPhase = !flashPhase;
      document.title = flashPhase ? `ALARM — ${label}` : 'Grand Dial';
    }, 900);
    renderBanners();
  }

  function haltAlarmEffects() {
    audio.stopAlarm();
    stopSpeakingQuote();
    if (flashTimer) {
      clearInterval(flashTimer);
      flashTimer = null;
    }
    if (activeAlarmNotif) {
      try { activeAlarmNotif.close(); } catch (_) {}
      activeAlarmNotif = null;
    }
    updateTitle();
    renderBanners();
  }

  function syncFocusSound() {
    const key = `${state.timer.mode}|${state.timer.status}|${state.settings.focusSound}|${state.settings.focusVolume}`;
    if (key === lastRunningKey) return;
    lastRunningKey = key;
    if (state.timer.mode === 'pomodoro' && state.timer.status === 'running' && !state.timer.ringing) {
      audio.startFocusSound(state.settings.focusSound, state.settings.focusVolume);
    } else {
      audio.stopFocusSound();
    }
  }

  /* ==================== Timer Actions ==================== */
  function guardRapidClick(minGapMs = 140) {
    const now = Date.now();
    if (now - lastActionMs < minGapMs) return false;
    lastActionMs = now;
    return true;
  }

  async function handlePrimaryButton() {
    if (!guardRapidClick()) return;
    await audio.unlock();
    if (
      state.settings.notificationsEnabled &&
      typeof Notification !== 'undefined' &&
      Notification.permission === 'default'
    ) {
      Notification.requestPermission().catch(() => {});
    }
    if (state.timer.ringing) {
      handleStopAlarm();
      return;
    }
    let cancelPush = false;
    if (state.timer.status === 'running') {
      const res = C.pauseTimer(state, Date.now());
      if (res.blocked === 'strict') return;
      cancelPush = true;
    } else {
      if (state.timer.status === 'idle' && state.timer.mode === 'pomodoro') {
        activeQuote = pickRandomQuote(activeQuote);
      }
      C.startTimer(state, Date.now());
    }
    syncFocusSound();
    persist(true, true, cancelPush);
    renderAll();
  }

  function handleStopAlarm() {
    C.stopAlarm(state, Date.now());
    haltAlarmEffects();
    syncFocusSound();
    persist(true, true, true);
    renderAll();
  }

  function confirmStrictAbort() {
    if (!(state.settings.strictMode && state.timer.mode === 'pomodoro' && state.timer.status === 'running')) {
      return true;
    }
    return window.confirm('Strict Mode is on. Abandon this focus session? It will be logged as aborted.');
  }

  function handleReset() {
    if (!guardRapidClick()) return;
    if (!confirmStrictAbort()) return;
    const res = C.resetTimer(state, Date.now());
    if (res.aborted) checkNewAchievements(Date.now(), true);
    syncFocusSound();
    persist(true, true, true);
    renderAll();
  }

  function handleSkip() {
    if (!guardRapidClick()) return;
    if (!confirmStrictAbort()) return;
    const res = C.skipTimer(state, Date.now());
    if (res.aborted) checkNewAchievements(Date.now(), true);
    syncFocusSound();
    persist(true, true, true);
    renderAll();
  }

  function handleSwitchMode(mode) {
    if (state.timer.mode === mode && state.timer.status === 'idle') return;
    if (!confirmStrictAbort()) return;
    const res = C.switchMode(state, mode, Date.now());
    if (res.aborted) checkNewAchievements(Date.now(), true);
    syncFocusSound();
    persist(true, true, true);
    renderAll();
  }

  function showCelebrate(msg) {
    celebrateMsg = msg;
    if (celebrateTimer) clearTimeout(celebrateTimer);
    celebrateTimer = setTimeout(() => {
      celebrateMsg = null;
      renderCockpit();
    }, 6000);
  }

  function shouldDeferExpiredTick(now) {
    if (now >= syncGraceUntil) return false;
    if (state.timer.status !== 'running' || state.timer.endAt === null || state.timer.endAt > now) return false;
    if (typeof navigator !== 'undefined' && navigator.onLine === false) return false;
    const sync = window.GDCloudTimerSync;
    if (!sync || typeof sync.isReady !== 'function') return true;
    if (typeof sync.isSignedIn === 'function' && !sync.isSignedIn()) return false;
    return !sync.isReady();
  }

  function runTick() {
    const now = Date.now();
    if (shouldDeferExpiredTick(now)) return;
    const todayKey = C.toDateKey(now);
    const dayChanged = todayKey !== lastDayKey;
    if (dayChanged) lastDayKey = todayKey;

    const prevMetrics = C.computeHomeMetrics(state, now);
    const events = C.tickTimer(state, now);

    if (events.completedSession) {
      // Re-read storage and merge so two windows never log the same session twice
      const fresh = C.loadFromStorage(window.localStorage, STORAGE_KEY, now).state;
      state.sessions = C.mergeSessionLists(fresh.sessions, state.sessions);
    }

    if (events.reminderDue) {
      sendNotification(
        'Grand Dial',
        `${state.settings.reminderMinutes} min left in ${C.projectName(state, state.selectedProjectId)}`,
        false
      );
    }

    if (events.alarmStarted) {
      beginAlarmEffects(events.completedMode, 'complete');
    }

    if (events.changed) {
      persist(true);
      syncFocusSound();
      const nextMetrics = C.computeHomeMetrics(state, now);
      if (events.completedSession) {
        if (nextMetrics.level > prevMetrics.level && state.meta.lastCelebratedLevel !== nextMetrics.level) {
          state.meta.lastCelebratedLevel = nextMetrics.level;
          persist(false);
          showCelebrate(`Level ${nextMetrics.level} reached — steady progress.`);
        } else if (nextMetrics.allTodayMinutes >= nextMetrics.goalMinutes && state.meta.lastCelebratedGoalDate !== todayKey) {
          state.meta.lastCelebratedGoalDate = todayKey;
          persist(false);
          showCelebrate(`Daily goal reached (${state.settings.dailyGoalHours}h) — well done.`);
        }
        checkRankChange(now, true);
        checkNewAchievements(now, true);
      }
      renderAll();
    } else if (dayChanged) {
      checkRankChange(now, true);
      renderCockpit();
      renderStats();
    } else {
      flushPendingRankPopup();
      renderDialTimeOnly();
    }

    if (state.timer.status === 'idle' && !state.timer.ringing) {
      const idleMins = Number(state.settings.idleReminderMinutes) || 0;
      if (idleMins > 0 && state.settings.notificationsEnabled) {
        const ref = lastIdleNudgeAt || idleSinceMs;
        if (now - ref >= idleMins * 60000) {
          lastIdleNudgeAt = now;
          idleNudgeCount += 1;
          audio.startAlarm({
            sound: state.settings.alarmSound,
            volume: state.settings.alarmVolume,
            ringUntilStop: false,
            repeat: idleNudgeCount,
          });
          const label =
            idleNudgeCount === 1
              ? 'Still idle — start a focus session or take a break.'
              : `Still idle (${idleNudgeCount}×) — start a focus session or take a break.`;
          const idleQuote = nextNotificationQuote();
          sendNotification('Grand Dial', withRandomQuote(label, idleQuote), false);
          speakQuote(idleQuote, 1100);
        }
      }
    } else {
      if (idleNudgeCount > 0 && !state.timer.ringing) {
        audio.stopAlarm();
        stopSpeakingQuote();
      }
      idleSinceMs = now;
      lastIdleNudgeAt = 0;
      idleNudgeCount = 0;
    }
  }

  /* ==================== Rendering ==================== */
  function updateTitle() {
    if (state.timer.ringing) return;
    const digits = C.formatCountdown(state.timer.remainingMs);
    const modeLabel =
      state.timer.mode === 'pomodoro'
        ? C.projectName(state, state.selectedProjectId)
        : state.timer.mode === 'shortBreak'
          ? 'Short Break'
          : 'Long Break';
    document.title = state.timer.status === 'running' ? `${digits} — ${modeLabel}` : `Grand Dial — ${digits}`;
  }

  function renderBanners() {
    const sb = $('banner-storage');
    if (sb) {
      sb.hidden = !storageWarning;
      sb.textContent = storageWarning || '';
    }
  }

  function renderDialTimeOnly() {
    const rem = state.timer.status === 'running' && state.timer.endAt !== null
      ? Math.max(0, Math.min(state.timer.plannedMs, state.timer.endAt - Date.now()))
      : state.timer.remainingMs;
    const digits = $('timer-display');
    if (digits) digits.textContent = C.formatCountdown(rem);
    const fill = $('progress-fill');
    if (fill) {
      const pct = state.timer.plannedMs > 0 ? Math.min(100, Math.max(0, ((state.timer.plannedMs - rem) / state.timer.plannedMs) * 100)) : 0;
      fill.style.width = `${pct.toFixed(2)}%`;
    }
    updateTitle();
  }

  const SAPPHIRE_FAVICON = "data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 128 128'%3E%3Crect width='128' height='128' rx='28' fill='%23000000'/%3E%3Ccircle cx='64' cy='64' r='48' fill='%23000000' stroke='%232f6bff' stroke-width='5'/%3E%3Cpath d='M22.4 40 A48 48 0 0 1 40 22.4' fill='none' stroke='%23bfd2ff' stroke-width='5' stroke-linecap='round'/%3E%3Cline x1='64' y1='28' x2='64' y2='34' stroke='%23f5f7fa' stroke-width='2.5' stroke-linecap='round'/%3E%3Cline x1='64' y1='94' x2='64' y2='100' stroke='%23f5f7fa' stroke-width='2.5' stroke-linecap='round'/%3E%3Cline x1='28' y1='64' x2='34' y2='64' stroke='%23f5f7fa' stroke-width='2.5' stroke-linecap='round'/%3E%3Cline x1='94' y1='64' x2='100' y2='64' stroke='%23f5f7fa' stroke-width='2.5' stroke-linecap='round'/%3E%3Cline x1='64' y1='64' x2='64' y2='40' stroke='%23f5f7fa' stroke-width='3' stroke-linecap='round'/%3E%3Cline x1='64' y1='64' x2='82' y2='70' stroke='%238e939c' stroke-width='2.5' stroke-linecap='round'/%3E%3Ccircle cx='64' cy='64' r='3.5' fill='%23f5f7fa'/%3E%3C/svg%3E";

  function applyThemeChrome(theme) {
    document.documentElement.setAttribute('data-theme', theme);
    const meta = document.querySelector('meta[name="theme-color"]');
    if (meta) meta.setAttribute('content', '#000000');
    const iconSrc = theme === 'sapphire' ? SAPPHIRE_FAVICON : './icon.svg';
    const link = document.querySelector('link[rel="icon"]');
    if (link && link.getAttribute('href') !== iconSrc) link.setAttribute('href', iconSrc);
    const brandImg = document.querySelector('.brand img');
    if (brandImg && brandImg.getAttribute('src') !== iconSrc) brandImg.setAttribute('src', iconSrc);
  }

  function renderDial() {
    applyThemeChrome(state.settings.theme);
    const app = $('app');
    if (app) {
      app.setAttribute('data-theme', state.settings.theme);
      app.classList.toggle('is-dark-running', state.settings.darkModeRunning && state.timer.status === 'running');
    }

    document.querySelectorAll('.mode-tab').forEach((btn) => {
      const active = btn.getAttribute('data-mode') === state.timer.mode;
      btn.classList.toggle('is-active', active);
      btn.setAttribute('aria-selected', active ? 'true' : 'false');
    });

    const dial = $('dial');
    if (dial) {
      dial.classList.toggle('is-ringing', state.timer.ringing);
      dial.classList.toggle('is-breathing', state.timer.status === 'idle' && state.timer.mode === 'pomodoro' && !state.timer.ringing);
    }

    const primary = $('btn-primary');
    if (primary) {
      const strictLocked = Boolean(state.settings.strictMode && state.timer.mode === 'pomodoro' && state.timer.status === 'running' && !state.timer.ringing);
      primary.disabled = strictLocked;
      primary.classList.toggle('is-ringing', state.timer.ringing);
      primary.textContent = state.timer.ringing
        ? 'STOP ALARM'
        : strictLocked
          ? 'LOCKED IN'
          : state.timer.status === 'running'
            ? 'PAUSE'
            : 'START';
    }

    const ringHint = $('ringing-hint');
    if (ringHint) ringHint.hidden = !state.timer.ringing;

    const sn = $('session-number');
    if (sn) sn.textContent = `#${state.timer.sessionNumber}`;

    const motto = $('session-motto');
    if (motto) {
      if (!activeQuote) activeQuote = pickRandomQuote(null);
      motto.textContent =
        state.timer.mode === 'pomodoro'
          ? activeQuote
          : state.timer.mode === 'shortBreak'
            ? 'Step away. Rest your eyes.'
            : 'Deep breath. Long rest.';
      motto.title = state.timer.mode === 'pomodoro' ? 'Click for another quote' : '';
      motto.style.cursor = state.timer.mode === 'pomodoro' ? 'pointer' : '';
    }

    renderDialTimeOnly();
  }

  function renderCockpit() {
    const now = Date.now();
    const m = C.computeHomeMetrics(state, now);
    const locked = C.isFocusLocked(state);

    const sel = $('project-select');
    if (sel) {
      sel.disabled = locked;
      sel.replaceChildren();
      const visible = state.projects.filter((p) => (!p.archived && !p.completed) || p.id === state.selectedProjectId);
      for (const p of visible) {
        const opt = el('option', null, p.name);
        opt.value = p.id;
        if (p.id === state.selectedProjectId) opt.selected = true;
        sel.appendChild(opt);
      }
      const noneOpt = el('option', null, 'No project');
      noneOpt.value = C.NO_PROJECT_ID;
      if (state.selectedProjectId === C.NO_PROJECT_ID) noneOpt.selected = true;
      sel.appendChild(noneOpt);
    }

    const lockLbl = $('project-lock-label');
    if (lockLbl) lockLbl.hidden = !locked;

    $('metric-today-hours').textContent = C.formatHoursDec(m.projectTodayMinutes);
    $('metric-today-sessions').textContent = `${m.projectTodayCount} ${m.projectTodayCount === 1 ? 'session' : 'sessions'}`;
    $('metric-avg-hours').textContent = C.formatHoursDec(m.projectWeekAvgMinutes);
    $('metric-avg-project').textContent = m.projectName;

    $('all-projects-summary').textContent =
      `All projects today: ${C.formatHoursDec(m.allTodayMinutes)} h (${m.allTodayCount} ${m.allTodayCount === 1 ? 'session' : 'sessions'}) · 7-day avg: ${C.formatHoursDec(m.allWeekAvgMinutes)} h/d`;
    const startNote = m.projectStartingMinutes > 0 ? ` (incl. ${C.formatHoursDec(m.projectStartingMinutes)} h starting)` : '';
    $('project-total-label').textContent = `Project total: ${C.formatHoursDec(m.projectTotalMinutes)} h${startNote}`;

    $('status-streak').textContent = String(m.streak);
    $('streak-flame').classList.toggle('is-lit', m.streak > 0);
    $('status-goal-text').textContent = `${C.formatHoursDec(m.allTodayMinutes)} / ${state.settings.dailyGoalHours}h`;
    $('goal-progressbar').setAttribute('aria-valuemax', String(Math.round(m.goalMinutes)));
    $('goal-progressbar').setAttribute('aria-valuenow', String(Math.round(m.allTodayMinutes)));
    $('goal-progress-fill').style.width = `${m.goalPct.toFixed(1)}%`;
    $('status-level').textContent = `Lv ${m.level}`;
    $('status-xp').textContent = `${m.xpInLevel}/${C.XP_PER_LEVEL} XP`;

    const cel = $('celebrate-line');
    if (cel) {
      cel.hidden = !celebrateMsg;
      cel.textContent = celebrateMsg ? `✦ ${celebrateMsg}` : '';
    }

    renderRankUI(m.rank);
  }

  function renderRankUI(r) {
    const awardsBtn = $('btn-open-achievements');
    if (awardsBtn) {
      const unlockedCount = C.computeAchievements(state, Date.now()).filter((a) => a.unlocked).length;
      awardsBtn.textContent = `Awards (${unlockedCount})`;
    }
    const row = $('rank-row');
    const banner = $('rank-banner');
    const hidden = Boolean(state.settings.casualMode);
    if (row) row.hidden = hidden;
    if (banner) banner.hidden = hidden;
    if (hidden) return;

    const btn = $('btn-open-ranks');
    if (btn) btn.textContent = r.rankName;
    const totalEl = $('rank-7d-total');
    if (totalEl) totalEl.textContent = `${Math.round(r.last7Minutes)} min / 7d`;
    const pb = $('rank-progressbar');
    if (pb) {
      pb.setAttribute('aria-valuemax', String(r.maxTotalMinutes));
      pb.setAttribute('aria-valuenow', String(Math.min(r.maxTotalMinutes, Math.round(r.last7Minutes))));
    }
    const pf = $('rank-progress-fill');
    if (pf) pf.style.width = `${r.overallProgressPct.toFixed(2)}%`;

    if (banner) {
      banner.classList.toggle('is-at-risk', r.willDemoteTomorrow);
      const titleEl = $('rank-banner-title');
      const metaEl = $('rank-banner-meta');
      const textEl = $('rank-banner-text');
      if (titleEl) {
        titleEl.textContent = r.isMaxRank ? 'Top rank' : r.willDemoteTomorrow ? 'Maintain your rank' : 'Go for it!';
      }
      if (metaEl) {
        metaEl.textContent = `Rank ${r.rank} of ${C.RANKS.length - 1}`;
      }
      if (textEl) {
        if (r.isMaxRank) {
          textEl.textContent = r.willDemoteTomorrow
            ? `To maintain ${r.rankName} past midnight (${Math.round(r.droppingOffMinutes)} min drops off), work ${r.toMaintainTomorrowMinutes} more minutes today.`
            : `You hold ${r.rankName}. Keep it steady — ${Math.round(r.droppingOffMinutes)} min drops off at midnight.`;
        } else if (r.willDemoteTomorrow) {
          textEl.textContent =
            `To maintain ${r.rankName} past midnight (${Math.round(r.droppingOffMinutes)} min drops off), work ${r.toMaintainTomorrowMinutes} more min today. ` +
            `To advance to ${r.nextRankName}, work ${r.toAdvanceMinutes} more min today.`;
        } else {
          textEl.textContent = `To advance in rank, you'll need to work for ${r.toAdvanceMinutes} more minutes today.`;
        }
      }
    }
  }

  function renderRanksDialog() {
    const now = Date.now();
    const r = C.computeRankInfo(state.sessions, now);
    const status = $('ranks-dialog-status');
    if (status) {
      const maintainNote =
        r.rank > 0 && r.willDemoteTomorrow
          ? ` · ${r.toMaintainTomorrowMinutes} min needed today to keep it past midnight (${Math.round(r.droppingOffMinutes)} min drops off)`
          : '';
      status.textContent = `Current: ${r.rankName} (Rank ${r.rank}) — ${Math.round(r.last7Minutes)} min in the last 7 days${maintainNote}.`;
    }
    const list = $('ranks-ladder-list');
    if (!list) return;
    list.textContent = '';
    for (let i = C.RANKS.length - 1; i >= 0; i -= 1) {
      const item = el('div', 'rank-ladder-item');
      if (i === r.rank) item.classList.add('is-current');
      else if (i < r.rank) item.classList.add('is-unlocked');
      item.appendChild(el('span', 'rank-ladder-num', String(i)));
      item.appendChild(el('span', 'rank-ladder-name', C.RANKS[i]));
      item.appendChild(el('span', 'rank-ladder-req', `${i * C.RANK_STEP_MINUTES}+ min`));
      list.appendChild(item);
    }
  }

  function showRankChangeDialog(change) {
    const dlg = $('rank-change-dialog');
    if (!dlg || typeof dlg.showModal !== 'function') return;
    const promoted = change.newRank > change.prevRank;
    $('rank-change-title').textContent = promoted ? 'PROMOTED' : 'DEMOTED';
    $('rank-change-route').textContent = `${C.RANKS[change.prevRank]} → ${C.RANKS[change.newRank]}`;
    if (promoted) {
      $('rank-change-body').textContent = change.isMaxRank
        ? `You reached ${C.RANKS[change.newRank]} (${Math.round(change.last7Minutes)} min in the last 7 days). Keep going to defend your spot.`
        : `Well earned (${Math.round(change.last7Minutes)} min in the last 7 days). To advance to ${C.RANKS[change.newRank + 1]}, work ${change.toAdvanceMinutes} more minutes today.`;
    } else {
      const toRecover = Math.max(1, Math.ceil(change.prevRank * C.RANK_STEP_MINUTES - change.last7Minutes));
      $('rank-change-body').textContent =
        `Your 7-day total is now ${Math.round(change.last7Minutes)} min. Work ${toRecover} more minutes today to regain ${C.RANKS[change.prevRank]}, ` +
        `or ${change.toAdvanceMinutes} more minutes to reach ${C.RANKS[change.newRank + 1]}.`;
    }
    if (!dlg.open) dlg.showModal();
  }

  function flushPendingRankPopup() {
    if (!pendingRankChange) return;
    if (state.settings.casualMode) {
      pendingRankChange = null;
      return;
    }
    if (state.timer.ringing || document.querySelector('dialog[open]')) return;
    const next = pendingRankChange;
    pendingRankChange = null;
    showRankChangeDialog(next);
  }

  function checkRankChange(now, allowPopup) {
    const r = C.computeRankInfo(state.sessions, now);
    if (state.meta.lastRank === null || state.meta.lastRank === undefined) {
      state.meta.lastRank = r.rank;
      persist(false);
      return;
    }
    if (r.rank === state.meta.lastRank) return;
    const prevRank = state.meta.lastRank;
    state.meta.lastRank = r.rank;
    persist(true);
    if (!allowPopup || state.settings.casualMode) return;
    pendingRankChange = {
      prevRank,
      newRank: r.rank,
      last7Minutes: r.last7Minutes,
      isMaxRank: r.isMaxRank,
      toAdvanceMinutes: r.toAdvanceMinutes,
    };
    flushPendingRankPopup();
  }

  function checkNewAchievements(now, allowToast) {
    const list = C.computeAchievements(state, now);
    const unlockedIds = list.filter((a) => a.unlocked).map((a) => a.id);
    if (!Array.isArray(state.meta.seenAchievementIds)) {
      state.meta.seenAchievementIds = unlockedIds;
      persist(false);
      return;
    }
    const seen = new Set(state.meta.seenAchievementIds);
    const fresh = list.filter((a) => a.unlocked && !seen.has(a.id));
    if (fresh.length === 0) return;
    state.meta.seenAchievementIds = Array.from(new Set([...state.meta.seenAchievementIds, ...fresh.map((a) => a.id)]));
    persist(true);
    if (allowToast) {
      showCelebrate(`Award unlocked: ${fresh[0].title}${fresh.length > 1 ? ` (+${fresh.length - 1} more)` : ''}`);
    }
  }

  function renderAchievementsDialog() {
    const now = Date.now();
    const awards = C.computeAchievements(state, now);
    const unlocked = awards.filter((a) => a.unlocked).length;
    const comp = C.computeCompletionStats(state);
    const status = $('achievements-status');
    if (status) {
      status.textContent = `${unlocked} of ${awards.length} unlocked · Focus discipline: ${comp.rate}% (${comp.aborted} aborted)`;
    }
    const list = $('achievements-list');
    if (!list) return;
    list.textContent = '';
    for (const a of awards) {
      const item = el('div', a.unlocked ? 'award-item is-unlocked' : 'award-item is-locked');
      item.appendChild(el('span', 'award-mark', a.unlocked ? '✦' : '·'));
      const body = el('div');
      body.appendChild(el('div', 'award-title', a.secret && !a.unlocked ? 'Unknown achievement' : a.title));
      body.appendChild(el('div', 'award-desc', a.secret && !a.unlocked ? 'Keep working to discover this one.' : a.desc));
      item.appendChild(body);
      list.appendChild(item);
    }
  }

  function renderHeatmapSvg(hmDays) {
    const cell = 10;
    const gap = 3;
    const step = cell + gap;
    const cols = Math.ceil(hmDays.length / 7);
    const W = cols * step;
    const H = 7 * step;
    const svg = svgEl('svg', { viewBox: `0 0 ${W} ${H}`, class: 'heatmap-svg', role: 'img', 'aria-label': 'Activity heatmap for the last 52 weeks' });
    hmDays.forEach((d, idx) => {
      const col = Math.floor(idx / 7);
      const row = idx % 7;
      const m = d.minutes;
      const lvl = m <= 0 ? 0 : m < 60 ? 1 : m < 120 ? 2 : m < 240 ? 3 : 4;
      const rect = svgEl('rect', {
        x: col * step,
        y: row * step,
        width: cell,
        height: cell,
        rx: 2,
        class: `hm-${lvl}`,
      });
      const t = svgEl('title');
      t.textContent = `${d.dateKey.slice(0, 4)}-${d.dateKey.slice(4, 6)}-${d.dateKey.slice(6, 8)}: ${C.formatHM(m)}`;
      rect.appendChild(t);
      svg.appendChild(rect);
    });
    return svg;
  }

  function renderDailyChartSvg(dailySeries) {
    const W = 640;
    const H = 200;
    const padL = 44;
    const padR = 12;
    const padT = 14;
    const padB = 30;
    const pw = W - padL - padR;
    const ph = H - padT - padB;
    const maxVal = Math.max(60, ...dailySeries.map((d) => Math.max(d.minutes, d.rolling)));
    const maxHrs = Math.ceil(maxVal / 60);
    const yMax = maxHrs * 60;

    const svg = svgEl('svg', { viewBox: `0 0 ${W} ${H}`, role: 'img', 'aria-label': 'Hours per day with 30-day rolling average' });
    const steps = Math.min(4, maxHrs);
    for (let i = 0; i <= steps; i += 1) {
      const valH = Math.round((maxHrs * i) / steps);
      const y = padT + ph - ((valH * 60) / yMax) * ph;
      svg.appendChild(svgEl('line', { x1: padL, y1: y, x2: W - padR, y2: y, class: 'chart-grid', 'stroke-width': 1 }));
      const lbl = svgEl('text', { x: padL - 8, y: y + 4, 'text-anchor': 'end', class: 'chart-label', 'font-size': 13 });
      lbl.textContent = `${valH}h`;
      svg.appendChild(lbl);
    }

    const n = Math.max(1, dailySeries.length);
    const slot = pw / n;
    const barW = Math.max(1.2, Math.min(20, slot * 0.7));
    const pts = [];
    dailySeries.forEach((d, idx) => {
      const cx = padL + idx * slot + slot / 2;
      if (d.minutes > 0) {
        const bh = Math.max(2, (d.minutes / yMax) * ph);
        const r = svgEl('rect', {
          x: cx - barW / 2,
          y: padT + ph - bh,
          width: barW,
          height: bh,
          rx: Math.min(2, barW / 2),
          class: 'chart-bar',
        });
        const t = svgEl('title');
        t.textContent = `${d.dateKey.slice(0, 4)}-${d.dateKey.slice(4, 6)}-${d.dateKey.slice(6, 8)}: ${C.formatHM(d.minutes)}`;
        r.appendChild(t);
        svg.appendChild(r);
      }
      pts.push(`${cx.toFixed(1)},${(padT + ph - (d.rolling / yMax) * ph).toFixed(1)}`);
    });

    if (pts.length > 1) {
      svg.appendChild(svgEl('polyline', {
        fill: 'none',
        class: 'chart-line',
        'stroke-width': 2,
        'stroke-linejoin': 'round',
        'stroke-linecap': 'round',
        points: pts.join(' '),
      }));
    }

    const tickCount = Math.min(5, n);
    for (let i = 0; i < tickCount; i += 1) {
      const idx = tickCount === 1 ? 0 : Math.round((i * (n - 1)) / (tickCount - 1));
      const d = dailySeries[idx];
      if (!d) continue;
      const lbl = svgEl('text', { x: padL + idx * slot + slot / 2, y: H - 6, 'text-anchor': 'middle', class: 'chart-label', 'font-size': 13 });
      lbl.textContent = `${d.dateKey.slice(4, 6)}/${d.dateKey.slice(6, 8)}`;
      svg.appendChild(lbl);
    }
    return svg;
  }

  function renderStats() {
    const st = C.computeStats(state, Date.now());

    document.querySelectorAll('[data-range]').forEach((b) => {
      b.classList.toggle('is-active', b.getAttribute('data-range') === state.statsRange);
    });
    document.querySelectorAll('[data-scope]').forEach((b) => {
      b.classList.toggle('is-active', b.getAttribute('data-scope') === state.statsScope);
    });

    // Summary sentence
    const sumEl = $('stats-summary');
    sumEl.replaceChildren();
    if (st.loggedMinutes <= 0 && st.startingMinutes <= 0) {
      sumEl.textContent = 'No completed focus sessions in this view yet. Complete a session to build your history.';
    } else {
      const since = C.dateFromKey(st.earliestInScope || st.startKey).toLocaleDateString([], {
        weekday: 'short', month: 'short', day: 'numeric', year: 'numeric',
      });
      sumEl.appendChild(document.createTextNode('Since '));
      sumEl.appendChild(el('strong', null, since));
      sumEl.appendChild(document.createTextNode(` (${st.totalDays} ${st.totalDays === 1 ? 'day' : 'days'}) you completed `));
      sumEl.appendChild(el('strong', null, `${st.sessionCount} ${st.sessionCount === 1 ? 'session' : 'sessions'}`));
      sumEl.appendChild(document.createTextNode(', for a total of '));
      sumEl.appendChild(el('strong', null, C.formatHM(st.totalWithStarting)));
      sumEl.appendChild(document.createTextNode(' — averaging '));
      sumEl.appendChild(el('strong', null, `${C.formatHM(st.dailyAvgMinutes)} / day`));
      sumEl.appendChild(document.createTextNode('.'));
      if (st.startingMinutes > 0) {
        sumEl.appendChild(document.createTextNode(` (Includes ${C.formatHM(st.startingMinutes)} starting hours in total only.)`));
      }
      if (st.comparisonLabel) {
        sumEl.appendChild(document.createTextNode(' '));
        if (st.comparisonPct !== null) {
          const dir = st.comparisonPct >= 0 ? 'more' : 'less';
          sumEl.appendChild(document.createTextNode(`Compared to the preceding ${st.comparisonLabel}, you worked `));
          sumEl.appendChild(el('strong', null, `${Math.abs(st.comparisonPct)}% ${dir}`));
          sumEl.appendChild(document.createTextNode('.'));
        } else if (st.loggedMinutes > 0) {
          sumEl.appendChild(document.createTextNode(`First active ${st.comparisonLabel} period.`));
        }
      }
      if (st.completion && (st.completion.completed > 0 || st.completion.aborted > 0)) {
        sumEl.appendChild(document.createTextNode(' Focus discipline: '));
        sumEl.appendChild(el('strong', null, `${st.completion.rate}%`));
        sumEl.appendChild(document.createTextNode(` (${st.completion.aborted} aborted).`));
      }
    }

    // Week strip (ordered by weekStart)
    const ws = $('week-strip');
    ws.replaceChildren();
    const weekTotal = st.weekStrip.reduce((sum, d) => sum + d.minutes, 0);
    const weekMax = Math.max(state.settings.dailyGoalHours * 60, ...st.weekStrip.map((d) => d.minutes));
    const bestMin = Math.max(0, ...st.weekStrip.map((d) => d.minutes));
    $('week-strip-total').textContent = `${C.formatHM(weekTotal)} this week`;
    for (const d of st.weekStrip) {
      const col = el('div', 'week-day');
      if (d.minutes > 0) col.classList.add('has-focus');
      if (d.isToday) col.classList.add('is-today');
      if (bestMin > 0 && d.minutes === bestMin) {
        const crown = svgEl('svg', { viewBox: '0 0 24 18', width: 15, height: 11, fill: 'currentColor', class: 'week-crown', 'aria-hidden': 'true' });
        crown.appendChild(svgEl('path', { d: 'M2 15.5 0.5 4.2l5.7 4.4L12 1.5l5.8 7.1 5.7-4.4L22 15.5H2Z' }));
        col.appendChild(crown);
      }
      const well = el('div', 'week-bar-well');
      const fill = el('div', 'week-bar-fill');
      fill.style.height = `${d.minutes > 0 ? Math.max(6, (d.minutes / weekMax) * 100) : 0}%`;
      well.appendChild(fill);
      col.appendChild(well);
      const hrs = d.minutes / 60;
      col.appendChild(el('span', 'week-val', d.minutes > 0 ? (hrs < 0.1 ? `${hrs.toFixed(2)}h` : `${hrs.toFixed(1)}h`) : '—'));
      col.appendChild(el('span', 'week-lbl', d.label));
      ws.appendChild(col);
    }

    // Daily chart
    const dc = $('daily-chart');
    dc.replaceChildren(renderDailyChartSvg(st.dailySeries));

    // Activity heatmap
    const hmc = $('heatmap-chart');
    if (hmc) hmc.replaceChildren(renderHeatmapSvg(st.heatmapDays));

    // Weekday averages
    const wc = $('weekday-chart');
    wc.replaceChildren();
    const wdMax = Math.max(1, ...st.weekdayAvgs.map((w) => w.avgMinutes));
    for (const w of st.weekdayAvgs) {
      const row = el('div', 'wd-row');
      row.appendChild(el('span', 'wd-name', w.name));
      const tr = el('div', 'wd-track');
      const fl = el('div', 'wd-fill');
      fl.style.width = `${w.avgMinutes > 0 ? Math.max(2, (w.avgMinutes / wdMax) * 100) : 0}%`;
      tr.appendChild(fl);
      row.appendChild(tr);
      row.appendChild(el('span', 'wd-val', C.formatHM(w.avgMinutes)));
      wc.appendChild(row);
    }

    // Hourly activity 00..23
    $('hourly-format-note').textContent = state.settings.hourFormat === '12h' ? '12-hour format' : '24-hour format';
    const hc = $('hourly-chart');
    hc.replaceChildren();
    const hrMax = Math.max(1, ...st.hourAvgs);
    st.hourAvgs.forEach((avgM, h) => {
      const col = el('div', 'hr-col');
      const lbl = C.formatHourLabel(h, state.settings.hourFormat);
      col.setAttribute('title', `${lbl}: avg ${Math.round(avgM)} min/day`);
      const well = el('div', 'hr-well');
      const fill = el('div', 'hr-fill');
      fill.style.height = `${avgM > 0 ? Math.max(6, (avgM / hrMax) * 100) : 0}%`;
      well.appendChild(fill);
      col.appendChild(well);
      col.appendChild(el('span', 'hr-lbl', lbl));
      hc.appendChild(col);
    });

    // Projects table
    const tbody = $('projects-table-body');
    tbody.replaceChildren();
    for (const r of st.projectRows) {
      const tr = el('tr', r.id === state.selectedProjectId ? 'is-selected' : '');
      tr.addEventListener('click', () => {
        if (C.isFocusLocked(state)) return;
        C.selectProject(state, r.id, Date.now());
        persist(true);
        renderAll();
      });
      const tdName = el('td', null, r.name);
      if (r.completed) tdName.appendChild(el('span', 'row-tag', 'done'));
      if (r.archived) tdName.appendChild(el('span', 'row-tag', 'archived'));
      if (r.startingMinutes > 0) tdName.appendChild(el('span', 'row-tag', `+${C.formatHoursDec(r.startingMinutes)}h start`));
      tr.appendChild(tdName);
      tr.appendChild(el('td', null, C.formatHM(r.minutes)));
      const pct = st.tableSum > 0 ? Math.round((r.minutes / st.tableSum) * 100) : 0;
      tr.appendChild(el('td', null, `${pct}%`));
      tbody.appendChild(tr);
    }
  }

  function renderProjectsDialog() {
    const list = $('projects-dialog-list');
    list.replaceChildren();
    const errEl = $('projects-error');

    if (state.projects.length === 0) {
      list.appendChild(el('p', 'dialog-note', 'No projects yet. Add one above to track sessions by project.'));
      return;
    }

    const searchEl = $('input-project-search');
    const q = searchEl ? searchEl.value.trim().toLowerCase() : '';
    const filtered = q ? state.projects.filter((p) => p.name.toLowerCase().includes(q)) : state.projects;
    if (filtered.length === 0) {
      list.appendChild(el('p', 'dialog-note', `No projects matching "${q}".`));
      return;
    }

    for (const p of filtered) {
      const item = el('div', p.archived || p.completed ? 'proj-item is-archived' : 'proj-item');
      if (editingProjectId === p.id) {
        const er = el('div', 'proj-edit-row');
        const eName = el('input', 'gd-input');
        eName.type = 'text';
        eName.maxLength = C.MAX_PROJECT_NAME_LEN;
        eName.value = p.name;
        const eStart = el('input', 'gd-input');
        eStart.type = 'number';
        eStart.min = '0';
        eStart.step = '0.1';
        eStart.value = String(p.startingHours || 0);
        const saveBtn = el('button', 'pill-btn pill-btn-gold', 'Save');
        saveBtn.type = 'button';
        saveBtn.addEventListener('click', () => {
          const res = C.updateProject(state, p.id, eName.value, eStart.value, Date.now());
          if (!res.ok) {
            errEl.textContent = res.error;
            errEl.hidden = false;
            return;
          }
          errEl.hidden = true;
          editingProjectId = null;
          persist(true);
          renderAll();
          renderProjectsDialog();
        });
        const cancelBtn = el('button', 'pill-btn', 'Cancel');
        cancelBtn.type = 'button';
        cancelBtn.addEventListener('click', () => {
          errEl.hidden = true;
          editingProjectId = null;
          renderProjectsDialog();
        });
        er.appendChild(eName);
        er.appendChild(eStart);
        er.appendChild(saveBtn);
        er.appendChild(cancelBtn);
        item.appendChild(er);
      } else {
        const info = el('div');
        const badge = p.completed ? ' (done)' : p.archived ? ' (archived)' : '';
        info.appendChild(el('div', 'proj-item-name', p.name + badge));
        const tot = C.projectTotalMinutes(state, p.id);
        const meta = p.startingHours > 0 ? `${C.formatHM(tot)} total (${p.startingHours}h starting)` : `${C.formatHM(tot)} total`;
        info.appendChild(el('div', 'proj-item-meta', meta));
        item.appendChild(info);

        const acts = el('div', 'proj-item-actions');
        const bEdit = el('button', 'pill-btn', 'Edit');
        bEdit.type = 'button';
        bEdit.addEventListener('click', () => {
          errEl.hidden = true;
          editingProjectId = p.id;
          renderProjectsDialog();
        });
        const bDone = el('button', 'pill-btn', p.completed ? 'Reopen' : 'Complete');
        bDone.type = 'button';
        bDone.addEventListener('click', () => {
          const res = C.toggleCompleteProject(state, p.id, Date.now());
          if (!res.ok) {
            errEl.textContent = res.error;
            errEl.hidden = false;
            return;
          }
          errEl.hidden = true;
          persist(true);
          renderAll();
          renderProjectsDialog();
        });
        const bArch = el('button', 'pill-btn', p.archived ? 'Restore' : 'Archive');
        bArch.type = 'button';
        bArch.addEventListener('click', () => {
          const res = C.toggleArchiveProject(state, p.id, Date.now());
          if (!res.ok) {
            errEl.textContent = res.error;
            errEl.hidden = false;
            return;
          }
          errEl.hidden = true;
          persist(true);
          renderAll();
          renderProjectsDialog();
        });
        const bDel = el('button', 'pill-btn', 'Delete');
        bDel.type = 'button';
        bDel.addEventListener('click', () => {
          if (!window.confirm(`Delete "${p.name}"? Logged sessions will move to "No project".`)) return;
          const res = C.deleteProject(state, p.id, Date.now());
          if (!res.ok) {
            errEl.textContent = res.error;
            errEl.hidden = false;
            return;
          }
          errEl.hidden = true;
          persist(true);
          renderAll();
          renderProjectsDialog();
        });
        acts.appendChild(bEdit);
        acts.appendChild(bDone);
        acts.appendChild(bArch);
        acts.appendChild(bDel);
        item.appendChild(acts);
      }
      list.appendChild(item);
    }
  }

  function hydrateSettingsDialog() {
    const s = state.settings;
    $('set-pomodoro').value = s.pomodoroMinutes;
    $('set-short').value = s.shortBreakMinutes;
    $('set-long').value = s.longBreakMinutes;
    $('set-auto-breaks').checked = s.autoStartBreaks;
    $('set-auto-pomo').checked = s.autoStartPomodoros;
    $('set-interval').value = s.longBreakInterval;
    $('set-alarm-sound').value = s.alarmSound;
    $('set-alarm-vol').value = s.alarmVolume;
    $('val-alarm-vol').textContent = s.alarmVolume;
    $('set-ring-until-stop').checked = s.ringUntilStop;
    $('set-alarm-repeat').value = s.alarmRepeat;
    $('set-focus-sound').value = s.focusSound;
    $('set-focus-vol').value = s.focusVolume;
    $('val-focus-vol').textContent = s.focusVolume;
    $('set-theme').value = s.theme;
    $('set-hour-format').value = s.hourFormat;
    $('set-dark-running').checked = s.darkModeRunning;
    $('set-notif-enabled').checked = s.notificationsEnabled;
    const speakEl = $('set-speak-quotes');
    if (speakEl) speakEl.checked = Boolean(s.speakQuotes);
    const selectedVoices = getSelectedVoicePresets();
    document.querySelectorAll('#voice-checklist input[data-voice-preset]').forEach((cb) => {
      cb.checked = selectedVoices.includes(cb.getAttribute('data-voice-preset'));
    });
    updateVoiceDropdownLabel(selectedVoices);
    $('set-notify-phone').checked = Boolean(s.notifyPhone);
    $('set-reminder').value = s.reminderMinutes;
    $('set-idle-reminder').value = s.idleReminderMinutes;
    $('set-week-start').value = s.weekStart;
    $('set-daily-goal').value = s.dailyGoalHours;
    $('set-casual-mode').checked = Boolean(s.casualMode);
    $('set-strict-mode').checked = Boolean(s.strictMode);
    $('notif-permission-status').textContent = notificationStatusText();
    if (window.GDCloudPush && typeof window.GDCloudPush.refreshStatus === 'function') {
      window.GDCloudPush.refreshStatus();
    }
    renderQuotesList();
  }

  function updateVoiceDropdownLabel(selectedVoices) {
    const labelEl = $('voice-dropdown-label');
    if (!labelEl) return;
    if (!selectedVoices || selectedVoices.length === 0) {
      labelEl.textContent = 'Device voice';
      return;
    }
    if (selectedVoices.length === 1) {
      const meta = C.VOICE_PRESETS && C.VOICE_PRESETS[selectedVoices[0]];
      labelEl.textContent = meta ? meta.label.replace(/\s*\([^)]*\)/, '') : selectedVoices[0];
      return;
    }
    labelEl.textContent = `${selectedVoices.length} voices`;
  }

  function renderQuotesList() {
    const listEl = $('settings-quotes-list');
    if (!listEl) return;
    listEl.textContent = '';
    const quotes = Array.isArray(state.settings.quotes) ? state.settings.quotes : [];
    if (quotes.length === 0) {
      listEl.appendChild(el('p', 'dialog-note', 'No custom quotes yet — using the default reminder.'));
      return;
    }
    quotes.forEach((q, idx) => {
      const row = el('div', 'proj-item');
      const name = el('div', 'proj-item-name', q);
      name.style.whiteSpace = 'normal';
      const rm = el('button', 'text-btn', 'Remove');
      rm.type = 'button';
      rm.addEventListener('click', () => {
        const next = quotes.filter((_, i) => i !== idx);
        C.updateSettings(state, { quotes: next }, Date.now());
        if (activeQuote === q) activeQuote = pickRandomQuote(null);
        persist(true);
        renderQuotesList();
        renderDial();
      });
      row.appendChild(name);
      row.appendChild(rm);
      listEl.appendChild(row);
    });
  }

  function renderAll() {
    renderDial();
    renderCockpit();
    renderStats();
    renderBanners();
  }

  /* ==================== Event wiring ==================== */
  function bindEvents() {
    $('btn-primary').addEventListener('click', handlePrimaryButton);
    $('btn-reset').addEventListener('click', handleReset);
    $('btn-skip').addEventListener('click', handleSkip);

    // Silently unlock audio on first user interaction after a reload
    const silentUnlock = async () => {
      if (audio.isBlocked()) {
        await audio.unlock();
      }
    };
    document.addEventListener('pointerdown', silentUnlock, { passive: true });
    document.addEventListener('keydown', silentUnlock, { passive: true });

    document.querySelectorAll('.mode-tab').forEach((btn) => {
      btn.addEventListener('click', () => handleSwitchMode(btn.getAttribute('data-mode')));
    });

    $('project-select').addEventListener('change', (e) => {
      const res = C.selectProject(state, e.target.value, Date.now());
      if (!res.ok) {
        renderCockpit();
        return;
      }
      persist(true);
      renderAll();
    });

    const openProjects = () => {
      $('projects-error').hidden = true;
      editingProjectId = null;
      renderProjectsDialog();
      $('projects-dialog').showModal();
    };
    $('btn-open-projects').addEventListener('click', openProjects);
    $('btn-manage-inline').addEventListener('click', openProjects);
    $('btn-close-projects').addEventListener('click', () => $('projects-dialog').close());

    $('form-add-project').addEventListener('submit', (e) => {
      e.preventDefault();
      const errEl = $('projects-error');
      const res = C.addProject(state, $('input-project-name').value, $('input-project-start').value, Date.now());
      if (!res.ok) {
        errEl.textContent = res.error;
        errEl.hidden = false;
        return;
      }
      errEl.hidden = true;
      $('input-project-name').value = '';
      $('input-project-start').value = '';
      persist(true);
      renderAll();
      renderProjectsDialog();
    });

    $('btn-open-settings').addEventListener('click', () => {
      hydrateSettingsDialog();
      $('settings-dialog').showModal();
    });
    $('btn-close-settings').addEventListener('click', () => $('settings-dialog').close());
    $('btn-settings-projects').addEventListener('click', () => {
      $('settings-dialog').close();
      openProjects();
    });

    $('btn-small-window').addEventListener('click', () => {
      const url = window.location.href;
      window.open(url, 'grand_dial_mini', 'width=440,height=560,resizable=yes');
    });

    // Settings bindings
    const applyPatch = (patch) => {
      C.updateSettings(state, patch, Date.now());
      persist(true);
      syncFocusSound();
      renderAll();
    };
    $('set-pomodoro').addEventListener('change', (e) => applyPatch({ pomodoroMinutes: e.target.value }));
    $('set-short').addEventListener('change', (e) => applyPatch({ shortBreakMinutes: e.target.value }));
    $('set-long').addEventListener('change', (e) => applyPatch({ longBreakMinutes: e.target.value }));
    $('set-auto-breaks').addEventListener('change', (e) => applyPatch({ autoStartBreaks: e.target.checked }));
    $('set-auto-pomo').addEventListener('change', (e) => applyPatch({ autoStartPomodoros: e.target.checked }));
    $('set-interval').addEventListener('change', (e) => applyPatch({ longBreakInterval: e.target.value }));
    $('set-alarm-sound').addEventListener('change', (e) => {
      audio.setAlarmSound(e.target.value);
      applyPatch({ alarmSound: e.target.value });
    });
    $('set-alarm-vol').addEventListener('input', (e) => {
      $('val-alarm-vol').textContent = e.target.value;
      audio.setAlarmVolume(e.target.value);
      applyPatch({ alarmVolume: e.target.value });
    });
    $('set-ring-until-stop').addEventListener('change', (e) => applyPatch({ ringUntilStop: e.target.checked }));
    $('set-alarm-repeat').addEventListener('change', (e) => applyPatch({ alarmRepeat: e.target.value }));
    $('set-focus-sound').addEventListener('change', (e) => applyPatch({ focusSound: e.target.value }));
    $('set-focus-vol').addEventListener('input', (e) => {
      $('val-focus-vol').textContent = e.target.value;
      applyPatch({ focusVolume: e.target.value });
    });
    $('set-theme').addEventListener('change', (e) => applyPatch({ theme: e.target.value }));
    $('set-hour-format').addEventListener('change', (e) => applyPatch({ hourFormat: e.target.value }));
    $('set-dark-running').addEventListener('change', (e) => applyPatch({ darkModeRunning: e.target.checked }));
    $('set-reminder').addEventListener('change', (e) => applyPatch({ reminderMinutes: e.target.value }));
    $('set-idle-reminder').addEventListener('change', (e) => {
      idleSinceMs = Date.now();
      lastIdleNudgeAt = 0;
      idleNudgeCount = 0;
      applyPatch({ idleReminderMinutes: e.target.value });
    });
    const speakQuotesEl = $('set-speak-quotes');
    if (speakQuotesEl) {
      speakQuotesEl.addEventListener('change', (e) => {
        if (!e.target.checked) stopSpeakingQuote();
        applyPatch({ speakQuotes: e.target.checked });
      });
    }
    document.querySelectorAll('#voice-checklist input[data-voice-preset]').forEach((cb) => {
      cb.addEventListener('change', (e) => {
        const boxes = Array.from(document.querySelectorAll('#voice-checklist input[data-voice-preset]'));
        let checkedIds = boxes.filter((el) => el.checked).map((el) => el.getAttribute('data-voice-preset'));
        if (checkedIds.length === 0) {
          // Keep at least one voice selected so quote speech never silently breaks
          e.target.checked = true;
          checkedIds = [e.target.getAttribute('data-voice-preset')];
        }
        stopSpeakingQuote();
        applyPatch({ voicePresets: checkedIds, voicePreset: checkedIds[0] });
        updateVoiceDropdownLabel(checkedIds);
      });
    });
    const previewVoiceBtn = $('btn-preview-voice');
    if (previewVoiceBtn) {
      previewVoiceBtn.addEventListener('click', async () => {
        const q = pickRandomQuote(lastNotifQuote);
        if (!q) return;
        lastNotifQuote = q;
        const statusEl = $('voice-preview-status');
        const res = speakQuote(q, 0, true, true);
        if (!res || !statusEl) return;
        const meta = C.VOICE_PRESETS && C.VOICE_PRESETS[res.chosenPreset];
        const label = meta ? meta.label : res.chosenPreset;
        if (res.chosenPreset !== 'device') {
          statusEl.textContent = `Loading ${label}…`;
        } else {
          statusEl.textContent = 'Playing Device voice';
        }
        const outcome = await res.promise;
        if (!outcome) return;
        if (outcome.source === 'bundled') {
          statusEl.textContent = `Played ${label} (bundled)`;
        } else if (outcome.source === 'api') {
          statusEl.textContent = `Played ${label} (Gemini)`;
        } else if (outcome.source === 'cache') {
          statusEl.textContent = `Played ${label} (cached)`;
        } else if (outcome.source === 'device' && res.chosenPreset !== 'device') {
          const reason = outcome.fallbackReason || 'unavailable';
          const code = outcome.status ? ` ${outcome.status}` : '';
          statusEl.textContent = `Device fallback (${reason}${code}) for ${label}`;
        }
      });
    }
    const ttsKeyEl = $('set-tts-api-key');
    if (ttsKeyEl && tts) {
      ttsKeyEl.addEventListener('change', (e) => {
        tts.setApiKey(e.target.value);
      });
    }
    $('set-week-start').addEventListener('change', (e) => applyPatch({ weekStart: e.target.value }));
    $('set-daily-goal').addEventListener('change', (e) => applyPatch({ dailyGoalHours: e.target.value }));
    $('set-casual-mode').addEventListener('change', (e) => {
      const enabled = e.target.checked;
      applyPatch({ casualMode: enabled });
      if (!enabled) {
        const r = C.computeRankInfo(state.sessions, Date.now());
        state.meta.lastRank = r.rank;
        persist(false);
        renderCockpit();
      }
    });
    const openRanksModal = () => {
      renderRanksDialog();
      const dlg = $('ranks-dialog');
      if (dlg && !dlg.open) dlg.showModal();
    };
    $('btn-open-ranks').addEventListener('click', openRanksModal);
    $('btn-ranks-help').addEventListener('click', openRanksModal);
    $('btn-close-ranks').addEventListener('click', () => $('ranks-dialog').close());
    $('btn-settings-ranks').addEventListener('click', () => {
      $('settings-dialog').close();
      openRanksModal();
    });
    $('btn-close-rank-change').addEventListener('click', () => $('rank-change-dialog').close());
    $('set-strict-mode').addEventListener('change', (e) => applyPatch({ strictMode: e.target.checked }));
    $('btn-open-achievements').addEventListener('click', () => {
      renderAchievementsDialog();
      const dlg = $('achievements-dialog');
      if (dlg && !dlg.open) dlg.showModal();
    });
    $('btn-close-achievements').addEventListener('click', () => $('achievements-dialog').close());
    const projSearch = $('input-project-search');
    if (projSearch) projSearch.addEventListener('input', renderProjectsDialog);
    const csvBtn = $('btn-export-csv');
    if (csvBtn) {
      csvBtn.addEventListener('click', () => {
        const csv = C.exportCsv(state);
        const blob = new Blob([csv], { type: 'text/csv;charset=utf-8' });
        const url = URL.createObjectURL(blob);
        const a = document.createElement('a');
        a.href = url;
        a.download = `grand-dial-${C.toDateKey(Date.now())}.csv`;
        document.body.appendChild(a);
        a.click();
        a.remove();
        setTimeout(() => URL.revokeObjectURL(url), 1000);
      });
    }
    $('set-notif-enabled').addEventListener('change', async (e) => {
      applyPatch({ notificationsEnabled: e.target.checked });
      if (e.target.checked && typeof Notification !== 'undefined' && Notification.permission === 'default') {
        try { await Notification.requestPermission(); } catch (_) {}
      }
      $('notif-permission-status').textContent = notificationStatusText();
    });

    $('set-notify-phone').addEventListener('change', async (e) => {
      const want = e.target.checked;
      const statusEl = $('phone-push-status');
      if (!window.GDCloudPush) {
        e.target.checked = false;
        if (statusEl) statusEl.textContent = 'Push module still loading — try again in a second.';
        return;
      }
      const res = await window.GDCloudPush.setEnabled(want);
      if (!res.ok) {
        e.target.checked = !want;
        if (statusEl && res.message) statusEl.textContent = res.message;
        return;
      }
      applyPatch({ notifyPhone: want });
      if (statusEl && res.message) statusEl.textContent = res.message;
    });

    const mottoEl = $('session-motto');
    if (mottoEl) {
      mottoEl.addEventListener('click', () => {
        if (state.timer.mode !== 'pomodoro') return;
        activeQuote = pickRandomQuote(activeQuote);
        renderDial();
      });
    }

    const addQuoteBtn = $('btn-add-quote');
    const addQuoteInput = $('input-quote-text');
    const submitQuote = () => {
      if (!addQuoteInput) return;
      const text = addQuoteInput.value.trim();
      if (!text) return;
      const curr = Array.isArray(state.settings.quotes) ? state.settings.quotes : [];
      if (!curr.includes(text)) {
        C.updateSettings(state, { quotes: [...curr, text] }, Date.now());
        activeQuote = text;
        persist(true);
        renderQuotesList();
        renderDial();
      }
      addQuoteInput.value = '';
    };
    if (addQuoteBtn) addQuoteBtn.addEventListener('click', submitQuote);
    if (addQuoteInput) {
      addQuoteInput.addEventListener('keydown', (e) => {
        if (e.key === 'Enter') {
          e.preventDefault();
          submitQuote();
        }
      });
    }

    $('btn-test-notif').addEventListener('click', async () => {
      const statusEl = $('notif-permission-status');
      if (typeof Notification === 'undefined') {
        if (statusEl) statusEl.textContent = 'Not supported in this browser';
        return;
      }
      if (Notification.permission === 'default') {
        try { await Notification.requestPermission(); } catch (_) {}
      }
      if (Notification.permission !== 'granted') {
        if (statusEl) statusEl.textContent = notificationStatusText();
        return;
      }
      const testQuote = nextNotificationQuote();
      const testBody = withRandomQuote('Notifications are working!', testQuote);
      try {
        if ('serviceWorker' in navigator) {
          const reg = await navigator.serviceWorker.ready;
          await reg.showNotification('Grand Dial', {
            body: testBody,
            tag: 'grand-dial-test',
            renotify: true,
          });
        } else {
          new Notification('Grand Dial', {
            body: testBody,
            tag: 'grand-dial-test',
          });
        }
        speakQuote(testQuote, 250);
        if (statusEl) statusEl.textContent = 'Test notification sent';
      } catch (err) {
        if (statusEl) statusEl.textContent = `Could not show notification: ${err && err.message ? err.message : 'blocked'}`;
      }
    });

    $('btn-test-alarm').addEventListener('click', async () => {
      await audio.unlock();
      $('settings-dialog').close();
      C.triggerTestAlarm(state, Date.now());
      persist(false);
      beginAlarmEffects(state.timer.mode, 'test');
      renderDial();
    });

    // Stats filters
    document.querySelectorAll('[data-range]').forEach((b) => {
      b.addEventListener('click', () => {
        state.statsRange = b.getAttribute('data-range');
        persist(false);
        renderStats();
      });
    });
    document.querySelectorAll('[data-scope]').forEach((b) => {
      b.addEventListener('click', () => {
        state.statsScope = b.getAttribute('data-scope');
        persist(false);
        renderStats();
      });
    });

    // Export / Import JSON
    $('btn-export-json').addEventListener('click', () => {
      const json = C.exportPayload(state);
      const blob = new Blob([json], { type: 'application/json' });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = `grand-dial-${C.toDateKey(Date.now())}.json`;
      document.body.appendChild(a);
      a.click();
      a.remove();
      setTimeout(() => URL.revokeObjectURL(url), 1000);
    });
    $('btn-import-json').addEventListener('click', () => $('input-import-file').click());
    $('input-import-file').addEventListener('change', (e) => {
      const file = e.target.files && e.target.files[0];
      e.target.value = '';
      if (!file) return;
      const reader = new FileReader();
      reader.onload = () => {
        const res = C.validateImportPayload(reader.result);
        if (!res.ok) {
          storageWarning = `Import cancelled — ${res.error} Your existing data was kept intact.`;
          renderBanners();
          return;
        }
        if (!window.confirm(`Import ${res.state.projects.length} projects and ${res.state.sessions.length} sessions? This replaces current local data.`)) {
          return;
        }
        const wasRunning = state.timer.status === 'running';
        state = res.state;
        if (wasRunning) C.resetTimer(state, Date.now());
        storageWarning = null;
        persist(true);
        syncFocusSound();
        renderAll();
      };
      reader.readAsText(file);
    });

    // Keyboard shortcuts: strictly guarded when typing or when a dialog is open!
    document.addEventListener('keydown', (e) => {
      if (e.repeat || e.ctrlKey || e.metaKey || e.altKey) return;
      const tag = e.target && e.target.tagName;
      if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || (e.target && e.target.isContentEditable)) {
        return;
      }
      // If any <dialog> is open, leave Space & Escape completely to the dialog
      if (document.querySelector('dialog[open]')) return;

      if (e.code === 'Escape') {
        if (state.timer.ringing) {
          e.preventDefault();
          handleStopAlarm();
        }
        return;
      }
      if (e.code === 'Space') {
        if (tag === 'BUTTON' || tag === 'A') return;
        e.preventDefault();
        handlePrimaryButton();
      }
    });

    window.addEventListener('storage', (ev) => {
      if (ev.key === STORAGE_KEY) syncFromStorage();
    });
    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState === 'visible') {
        const sync = window.GDCloudTimerSync;
        if (sync && sync.isSignedIn && sync.isSignedIn()) {
          syncGraceUntil = Date.now() + 2000;
        }
        runTick();
      }
    });
  }

  window.GDAppCloud = {
    getSnapshot() {
      return {
        schemaVersion: state.schemaVersion || 1,
        updatedAt: (state.meta && state.meta.updatedAt) || Date.now(),
        dataJson: C.exportPayload(state),
        sessionCount: state.sessions.length,
        projectCount: state.projects.length,
      };
    },
    getTimerSyncDoc(deviceId) {
      return C.buildTimerSyncDoc(state, deviceId);
    },
    getProjectName(id) {
      return C.projectName(state, id);
    },
    handlePushRing(intent) {
      if (!intent) return false;
      const now = Date.now();
      C.tickTimer(state, now);
      if (!C.shouldRingFromPush(state, intent)) {
        C.saveToStorage(window.localStorage, STORAGE_KEY, state);
        renderAll();
        return false;
      }
      const mode = ['pomodoro', 'shortBreak', 'longBreak'].includes(intent.mode) ? intent.mode : state.timer.mode;
      if (!state.timer.ringing) {
        state.timer.ringing = true;
        state.timer.ringingMode = mode;
        state.timer.ringingReason = 'complete';
        state.timer.ringingSessionId = intent.sessionId || state.timer.ringingSessionId || null;
        state.timer.syncUpdatedAt = now;
        C.saveToStorage(window.localStorage, STORAGE_KEY, state);
        beginAlarmEffects(mode, 'complete');
      }
      renderAll();
      return true;
    },
    applyRemoteTimer(remote) {
      syncGraceUntil = 0;
      const res = C.applyRemoteTimerDoc(state, remote, Date.now());
      if (!res.applied) return res;
      if (res.shouldStopAlarm) haltAlarmEffects();
      else if (res.shouldStartAlarm) beginAlarmEffects(state.timer.ringingMode, state.timer.ringingReason);
      C.saveToStorage(window.localStorage, STORAGE_KEY, state);
      syncFocusSound();
      renderAll();
      return res;
    },
    mergeCloudPayload(dataJson) {
      const res = C.validateImportPayload(dataJson);
      if (!res.ok) return { ok: false, needsUpload: false };
      const cloudState = res.state;
      const mergedSessions = C.mergeSessionLists(state.sessions, cloudState.sessions);
      const localUpdated = (state.meta && state.meta.updatedAt) || 0;
      const cloudUpdated = (cloudState.meta && cloudState.meta.updatedAt) || 0;
      const hadExtraLocalSessions = mergedSessions.length > cloudState.sessions.length;
      const localWasNewer = localUpdated > cloudUpdated;
      if (cloudUpdated >= localUpdated) {
        state.settings = cloudState.settings;
        state.projects = cloudState.projects;
        state.selectedProjectId = cloudState.selectedProjectId;
        state.statsRange = cloudState.statsRange;
        state.statsScope = cloudState.statsScope;
        state.meta = cloudState.meta;
      }
      state.sessions = mergedSessions;
      C.saveToStorage(window.localStorage, STORAGE_KEY, state);
      syncFocusSound();
      renderAll();
      return { ok: true, needsUpload: localWasNewer || hadExtraLocalSessions };
    },
    setCloudWarning(msg) {
      if (msg) {
        storageWarning = msg;
      } else if (storageWarning && storageWarning.startsWith('Cloud ')) {
        storageWarning = null;
      }
      renderBanners();
    },
  };

  /* ==================== Boot ==================== */
  bindEvents();
  if (state.timer.ringing) {
    // Reloaded while alarm was ringing: mark audio blocked until user gesture unlocks it
    beginAlarmEffects(state.timer.ringingMode, state.timer.ringingReason);
  }
  syncFocusSound();
  renderAll();
  runTick();
  checkRankChange(Date.now(), true);
  checkNewAchievements(Date.now(), false);
  window.setInterval(runTick, 250);

  if ('serviceWorker' in navigator && (window.location.protocol === 'https:' || window.location.hostname === '127.0.0.1' || window.location.hostname === 'localhost')) {
    navigator.serviceWorker.register('./sw.js').catch(() => {});
    navigator.serviceWorker.addEventListener('message', (ev) => {
      if (ev.data && ev.data.type === 'gd-push-ring' && window.GDAppCloud) {
        window.GDAppCloud.handlePushRing(ev.data);
      }
    });
  }

  try {
    const sp = new URLSearchParams(window.location.search);
    if (sp.has('ringSession') || sp.has('ringEndAt')) {
      const intent = {
        sessionId: sp.get('ringSession') || '',
        mode: sp.get('ringMode') || 'pomodoro',
        endAt: Number(sp.get('ringEndAt')) || 0,
      };
      sp.delete('ringSession');
      sp.delete('ringMode');
      sp.delete('ringEndAt');
      const qs = sp.toString();
      window.history.replaceState({}, '', `${window.location.pathname}${qs ? `?${qs}` : ''}${window.location.hash}`);
      window.GDAppCloud.handlePushRing(intent);
    }
  } catch (_) {}
})();
