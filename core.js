/* Grand Dial — pure state, timer, session, stats, and storage engine.
 * Works both in the browser (window.GDCore) and in Node.js (module.exports)
 * so every timer, clock, project, stats, and storage edge case is unit-testable.
 */
(function (root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) {
    module.exports = api;
  }
  if (root) {
    root.GDCore = api;
  }
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict';

  const DEFAULT_STORAGE_KEY = 'grand_dial_app_v1';
  const NO_PROJECT_ID = '__none__';
  const XP_PER_MINUTE = 1;
  const XP_PER_LEVEL = 300;
  const RANK_STEP_MINUTES = 175;
  const RANKS = [
    'UNREPENTANT SLACKER',
    'PERSISTENT SLACKER',
    'RECOVERING SLACKER',
    'DEPRESSED DRONE',
    'DEMORALIZED DRONE',
    'DEAD-EYED DRONE',
    'BORED ATTENDANT',
    'RESIGNED ATTENDANT',
    'OBEDIENT ATTENDANT',
    'COMPETENT OPERATIVE',
    'ENGAGED OPERATIVE',
    'COMMITTED OPERATIVE',
    'VALUABLE ASSET',
    'STRATEGIC ASSET',
    'CRITICAL ASSET',
    'HABITUAL WORKAHOLIC',
    'DETERMINED WORKAHOLIC',
    'DIE-HARD WORKAHOLIC',
    'UDARNIK',
  ];
  const MAX_PROJECT_NAME_LEN = 80;
  const VALID_MODES = ['pomodoro', 'shortBreak', 'longBreak'];
  const VALID_WEEK_STARTS = ['monday', 'saturday', 'sunday'];
  const VALID_VOICE_PRESETS = ['device', 'mentor', 'energy', 'strict', 'charon', 'fenrir', 'aoede', 'leda', 'orus', 'zephyr', 'enceladus'];
  const VOICE_PRESETS = {
    mentor: { id: 'mentor', label: 'Calm Mentor (Sulafat)', voiceName: 'Sulafat', style: 'warm, calm, encouraging' },
    energy: { id: 'energy', label: 'Energy Coach (Puck)', voiceName: 'Puck', style: 'upbeat, motivating' },
    strict: { id: 'strict', label: 'Strict Coach (Kore)', voiceName: 'Kore', style: 'firm, direct, confident' },
    charon: { id: 'charon', label: 'Charon (Deep & Steady)', voiceName: 'Charon', style: 'deep, informative, steady' },
    fenrir: { id: 'fenrir', label: 'Fenrir (Energetic)', voiceName: 'Fenrir', style: 'excitable, energetic' },
    aoede: { id: 'aoede', label: 'Aoede (Clear & Natural)', voiceName: 'Aoede', style: 'breezy, clear, natural' },
    leda: { id: 'leda', label: 'Leda (Crisp)', voiceName: 'Leda', style: 'youthful, crisp' },
    orus: { id: 'orus', label: 'Orus (Firm & Resonant)', voiceName: 'Orus', style: 'firm, resonant' },
    zephyr: { id: 'zephyr', label: 'Zephyr (Bright)', voiceName: 'Zephyr', style: 'bright, friendly' },
    enceladus: { id: 'enceladus', label: 'Enceladus (Calm & Soft)', voiceName: 'Enceladus', style: 'calm, gentle' },
    device: { id: 'device', label: 'Device voice', voiceName: null, style: null },
  };
  const VALID_THEMES = ['grand-dial', 'obsidian-silver', 'warm-bronze', 'sapphire'];
  const VALID_ALARMS = ['bell', 'chime', 'digital', 'kitchen'];
  const VALID_FOCUS_SOUNDS = ['none', 'tick-slow', 'tick-fast', 'white', 'brown'];

  const WEEKDAY_NAMES = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];
  const WEEKDAY_SHORT = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];

  function pad2(n) {
    return n < 10 ? '0' + n : String(n);
  }

  function clamp(num, min, max, fallback) {
    const v = Number(num);
    if (!Number.isFinite(v)) return fallback;
    return Math.min(max, Math.max(min, v));
  }

  function toDateKey(tsOrDate) {
    const d = tsOrDate instanceof Date ? tsOrDate : new Date(tsOrDate);
    return `${d.getFullYear()}${pad2(d.getMonth() + 1)}${pad2(d.getDate())}`;
  }

  function dateFromKey(key) {
    const s = String(key);
    return new Date(parseInt(s.slice(0, 4), 10), parseInt(s.slice(4, 6), 10) - 1, parseInt(s.slice(6, 8), 10));
  }

  function shiftDateKey(key, deltaDays) {
    const d = dateFromKey(key);
    d.setDate(d.getDate() + deltaDays);
    return toDateKey(d);
  }

  function daysBetweenKeys(startKey, endKey) {
    const a = dateFromKey(startKey);
    const b = dateFromKey(endKey);
    return Math.round(
      (Date.UTC(b.getFullYear(), b.getMonth(), b.getDate()) - Date.UTC(a.getFullYear(), a.getMonth(), a.getDate())) /
        86400000
    );
  }

  function formatHM(minutes) {
    const total = Math.max(0, Math.round(Number(minutes) || 0));
    return `${Math.floor(total / 60)}h ${total % 60}m`;
  }

  function formatHoursDec(minutes) {
    return (Math.max(0, Number(minutes) || 0) / 60).toFixed(1);
  }

  function formatCountdown(ms) {
    const totalSec = Math.max(0, Math.ceil((Number(ms) || 0) / 1000));
    const m = Math.floor(totalSec / 60);
    const s = totalSec % 60;
    return `${pad2(m)}:${pad2(s)}`;
  }

  function formatHourLabel(hour, hourFormat) {
    const h = ((hour % 24) + 24) % 24;
    if (hourFormat === '12h') {
      if (h === 0) return '12a';
      if (h < 12) return `${h}a`;
      if (h === 12) return '12p';
      return `${h - 12}p`;
    }
    return pad2(h);
  }

  function formatClockTime(ts, hourFormat) {
    const d = new Date(ts);
    const h = d.getHours();
    const m = pad2(d.getMinutes());
    if (hourFormat === '12h') {
      const suf = h >= 12 ? 'PM' : 'AM';
      const h12 = h % 12 || 12;
      return `${h12}:${m} ${suf}`;
    }
    return `${pad2(h)}:${m}`;
  }

  function makeId(prefix, nowMs) {
    const t = (typeof nowMs === 'number' ? nowMs : Date.now()).toString(36);
    const r = Math.random().toString(36).slice(2, 8);
    return `${prefix}_${t}_${r}`;
  }

  const DEFAULT_QUOTES = [
    'Time once gone is gone forever.',
    "You don't need motivation.",
    "Don't move from the desk until the work is done.",
    'Just begin. Messy is fine.',
  ];

  function defaultSettings() {
    return {
      pomodoroMinutes: 60,
      shortBreakMinutes: 10,
      longBreakMinutes: 15,
      autoStartBreaks: false,
      autoStartPomodoros: false,
      longBreakInterval: 4,
      alarmSound: 'bell',
      alarmVolume: 56,
      ringUntilStop: true,
      alarmRepeat: 10,
      focusSound: 'none',
      focusVolume: 51,
      theme: 'grand-dial',
      hourFormat: '12h',
      darkModeRunning: false,
      notificationsEnabled: true,
      speakQuotes: true,
      voicePreset: 'device',
      voicePresets: ['device'],
      notifyPhone: false,
      reminderMinutes: 0,
      idleReminderMinutes: 15,
      weekStart: 'monday',
      dailyGoalHours: 2,
      casualMode: false,
      strictMode: false,
      quotes: DEFAULT_QUOTES.slice(),
    };
  }

  function sanitizeQuotes(raw) {
    if (!Array.isArray(raw)) return DEFAULT_QUOTES.slice();
    const out = [];
    for (const item of raw) {
      if (typeof item !== 'string') continue;
      const trimmed = item.trim().slice(0, 160);
      if (trimmed && !out.includes(trimmed)) out.push(trimmed);
      if (out.length >= 100) break;
    }
    return out;
  }

  function sanitizeVoicePresets(rawList, fallbackSingle) {
    if (Array.isArray(rawList)) {
      const seen = new Set();
      const out = [];
      for (const id of rawList) {
        if (VALID_VOICE_PRESETS.includes(id) && !seen.has(id)) {
          seen.add(id);
          out.push(id);
        }
      }
      if (out.length > 0) return out;
    }
    if (VALID_VOICE_PRESETS.includes(fallbackSingle)) return [fallbackSingle];
    return ['device'];
  }

  function sanitizeSettings(raw) {
    const d = defaultSettings();
    if (!raw || typeof raw !== 'object') return d;
    return {
      pomodoroMinutes: Math.round(clamp(raw.pomodoroMinutes, 1, 180, d.pomodoroMinutes)),
      shortBreakMinutes: Math.round(clamp(raw.shortBreakMinutes, 1, 60, d.shortBreakMinutes)),
      longBreakMinutes: Math.round(clamp(raw.longBreakMinutes, 1, 90, d.longBreakMinutes)),
      autoStartBreaks: Boolean(raw.autoStartBreaks),
      autoStartPomodoros: Boolean(raw.autoStartPomodoros),
      longBreakInterval: Math.round(clamp(raw.longBreakInterval, 1, 12, d.longBreakInterval)),
      alarmSound: VALID_ALARMS.includes(raw.alarmSound) ? raw.alarmSound : d.alarmSound,
      alarmVolume: Math.round(clamp(raw.alarmVolume, 0, 100, d.alarmVolume)),
      ringUntilStop: raw.ringUntilStop !== undefined ? Boolean(raw.ringUntilStop) : d.ringUntilStop,
      alarmRepeat: Math.round(clamp(raw.alarmRepeat, 1, 50, d.alarmRepeat)),
      focusSound: VALID_FOCUS_SOUNDS.includes(raw.focusSound) ? raw.focusSound : d.focusSound,
      focusVolume: Math.round(clamp(raw.focusVolume, 0, 100, d.focusVolume)),
      theme: VALID_THEMES.includes(raw.theme) ? raw.theme : d.theme,
      hourFormat: raw.hourFormat === '24h' ? '24h' : '12h',
      darkModeRunning: Boolean(raw.darkModeRunning),
      notificationsEnabled: raw.notificationsEnabled !== undefined ? Boolean(raw.notificationsEnabled) : d.notificationsEnabled,
      speakQuotes: raw.speakQuotes !== undefined ? Boolean(raw.speakQuotes) : d.speakQuotes,
      voicePreset: VALID_VOICE_PRESETS.includes(raw.voicePreset) ? raw.voicePreset : d.voicePreset,
      voicePresets: sanitizeVoicePresets(raw.voicePresets, raw.voicePreset),
      notifyPhone: Boolean(raw.notifyPhone),
      reminderMinutes: Math.round(clamp(raw.reminderMinutes, 0, 60, d.reminderMinutes)),
      idleReminderMinutes: Math.round(clamp(raw.idleReminderMinutes, 0, 120, d.idleReminderMinutes)),
      weekStart: VALID_WEEK_STARTS.includes(raw.weekStart) ? raw.weekStart : d.weekStart,
      dailyGoalHours: Math.round(clamp(raw.dailyGoalHours, 0.5, 16, d.dailyGoalHours) * 2) / 2,
      casualMode: Boolean(raw.casualMode),
      strictMode: Boolean(raw.strictMode),
      quotes: sanitizeQuotes(raw.quotes),
    };
  }

  function getModeDurationMs(settings, mode) {
    if (mode === 'shortBreak') return settings.shortBreakMinutes * 60000;
    if (mode === 'longBreak') return settings.longBreakMinutes * 60000;
    return settings.pomodoroMinutes * 60000;
  }

  function defaultState(nowMs) {
    const s = defaultSettings();
    return {
      version: 1,
      settings: s,
      selectedProjectId: NO_PROJECT_ID,
      projects: [], // [{ id, name, archived, startingHours, createdAt }]
      sessions: [], // [{ id, projectId, endAt, dateKey, minutes }]
      timer: {
        mode: 'pomodoro',
        status: 'idle', // 'idle' | 'running' | 'paused'
        plannedMs: getModeDurationMs(s, 'pomodoro'),
        remainingMs: getModeDurationMs(s, 'pomodoro'),
        endAt: null,
        sessionId: null,
        sessionProjectId: null,
        completedFocusInCycle: 0,
        sessionNumber: 1,
        reminderFired: false,
        ringing: false,
        ringingMode: null,
        ringingReason: null, // 'complete' | 'test'
        ringingSessionId: null,
        lastStoppedSessionId: null,
        lastStoppedAt: null,
        syncUpdatedAt: 0,
      },
      statsRange: '30d', // '7d' | '30d' | 'year' | 'all'
      statsScope: 'project', // 'project' | 'all'
      meta: {
        lastCelebratedGoalDate: null,
        lastCelebratedLevel: null,
        lastRank: null,
        abortedSessions: 0,
        seenAchievementIds: null,
        updatedAt: typeof nowMs === 'number' ? nowMs : Date.now(),
      },
    };
  }

  function sanitizeState(parsed, nowMs) {
    const base = defaultState(nowMs);
    if (!parsed || typeof parsed !== 'object') return base;
    const settings = sanitizeSettings(parsed.settings);
    const projects = Array.isArray(parsed.projects)
      ? parsed.projects
          .filter((p) => p && typeof p.id === 'string' && p.id !== NO_PROJECT_ID && typeof p.name === 'string' && p.name.trim())
          .map((p) => ({
            id: p.id,
            name: p.name.trim().slice(0, MAX_PROJECT_NAME_LEN),
            archived: Boolean(p.archived),
            completed: Boolean(p.completed),
            startingHours: Math.max(0, Number.isFinite(Number(p.startingHours)) ? Number(p.startingHours) : 0),
            createdAt: typeof p.createdAt === 'number' ? p.createdAt : base.meta.updatedAt,
          }))
      : [];
    const validIds = new Set([NO_PROJECT_ID, ...projects.map((p) => p.id)]);
    const seenSessionIds = new Set();
    const sessions = [];
    if (Array.isArray(parsed.sessions)) {
      for (const s of parsed.sessions) {
        if (!s || typeof s !== 'object') continue;
        const mins = Number(s.minutes);
        if (!Number.isFinite(mins) || mins <= 0 || mins > 720) continue;
        const endAt = typeof s.endAt === 'number' && Number.isFinite(s.endAt) ? s.endAt : null;
        const dateKey = typeof s.dateKey === 'string' && /^\d{8}$/.test(s.dateKey) ? s.dateKey : endAt ? toDateKey(endAt) : null;
        if (!dateKey) continue;
        const id = typeof s.id === 'string' && s.id ? s.id : makeId('sess', endAt || base.meta.updatedAt);
        if (seenSessionIds.has(id)) continue;
        seenSessionIds.add(id);
        sessions.push({
          id,
          projectId: validIds.has(s.projectId) ? s.projectId : NO_PROJECT_ID,
          endAt: endAt || dateFromKey(dateKey).getTime() + 12 * 3600000,
          dateKey,
          minutes: Math.round(mins * 100) / 100,
        });
      }
    }

    const rt = parsed.timer && typeof parsed.timer === 'object' ? parsed.timer : {};
    const mode = VALID_MODES.includes(rt.mode) ? rt.mode : 'pomodoro';
    const status = rt.status === 'running' || rt.status === 'paused' ? rt.status : 'idle';
    const fallbackMs = getModeDurationMs(settings, mode);
    const plannedMs = Number.isFinite(Number(rt.plannedMs)) && Number(rt.plannedMs) > 0 ? Number(rt.plannedMs) : fallbackMs;
    const remainingMs = Number.isFinite(Number(rt.remainingMs)) && Number(rt.remainingMs) >= 0 ? Math.min(plannedMs, Number(rt.remainingMs)) : plannedMs;
    const endAt = status === 'running' && typeof rt.endAt === 'number' && Number.isFinite(rt.endAt) ? rt.endAt : null;

    return {
      version: 1,
      settings,
      selectedProjectId: validIds.has(parsed.selectedProjectId) ? parsed.selectedProjectId : NO_PROJECT_ID,
      projects,
      sessions,
      timer: {
        mode,
        status: status === 'running' && endAt === null ? 'paused' : status,
        plannedMs,
        remainingMs,
        endAt,
        sessionId: typeof rt.sessionId === 'string' ? rt.sessionId : null,
        sessionProjectId: validIds.has(rt.sessionProjectId) ? rt.sessionProjectId : null,
        completedFocusInCycle: Math.max(0, Math.round(Number(rt.completedFocusInCycle) || 0)),
        sessionNumber: Math.max(1, Math.round(Number(rt.sessionNumber) || 1)),
        reminderFired: Boolean(rt.reminderFired),
        ringing: Boolean(rt.ringing),
        ringingMode: VALID_MODES.includes(rt.ringingMode) ? rt.ringingMode : null,
        ringingReason: rt.ringingReason === 'test' || rt.ringingReason === 'complete' ? rt.ringingReason : null,
        ringingSessionId: typeof rt.ringingSessionId === 'string' && rt.ringingSessionId.length <= 80 ? rt.ringingSessionId : null,
        lastStoppedSessionId: typeof rt.lastStoppedSessionId === 'string' && rt.lastStoppedSessionId.length <= 80 ? rt.lastStoppedSessionId : null,
        lastStoppedAt: typeof rt.lastStoppedAt === 'number' && Number.isFinite(rt.lastStoppedAt) ? rt.lastStoppedAt : null,
        syncUpdatedAt: typeof rt.syncUpdatedAt === 'number' && Number.isFinite(rt.syncUpdatedAt) ? rt.syncUpdatedAt : 0,
      },
      statsRange: ['7d', '30d', 'year', 'all'].includes(parsed.statsRange) ? parsed.statsRange : '30d',
      statsScope: ['project', 'all'].includes(parsed.statsScope) ? parsed.statsScope : 'project',
      meta: {
        lastCelebratedGoalDate: parsed.meta && typeof parsed.meta.lastCelebratedGoalDate === 'string' ? parsed.meta.lastCelebratedGoalDate : null,
        lastCelebratedLevel: parsed.meta && typeof parsed.meta.lastCelebratedLevel === 'number' ? parsed.meta.lastCelebratedLevel : null,
        lastRank:
          parsed.meta && typeof parsed.meta.lastRank === 'number' && Number.isFinite(parsed.meta.lastRank)
            ? Math.max(0, Math.min(RANKS.length - 1, Math.floor(parsed.meta.lastRank)))
            : null,
        abortedSessions:
          parsed.meta && typeof parsed.meta.abortedSessions === 'number' && Number.isFinite(parsed.meta.abortedSessions)
            ? Math.max(0, Math.floor(parsed.meta.abortedSessions))
            : 0,
        seenAchievementIds:
          parsed.meta && Array.isArray(parsed.meta.seenAchievementIds)
            ? parsed.meta.seenAchievementIds.filter((x) => typeof x === 'string' && x.length <= 48)
            : null,
        updatedAt: parsed.meta && typeof parsed.meta.updatedAt === 'number' ? parsed.meta.updatedAt : base.meta.updatedAt,
      },
    };
  }

  /* ==================== Timer transitions ==================== */
  function isFocusLocked(state) {
    return state.timer.mode === 'pomodoro' && state.timer.status === 'running';
  }

  function startTimer(state, nowMs) {
    const t = state.timer;
    if (t.status === 'running') return { state, changed: false };
    const wasIdle = t.status === 'idle';
    const plannedMs = wasIdle ? getModeDurationMs(state.settings, t.mode) : t.plannedMs;
    const nextRem = wasIdle ? plannedMs : (t.remainingMs > 0 ? t.remainingMs : plannedMs);
    t.status = 'running';
    t.plannedMs = plannedMs;
    t.remainingMs = nextRem;
    t.endAt = nowMs + nextRem;
    if (!t.sessionId) {
      t.sessionId = makeId('sess', nowMs);
      t.sessionProjectId = state.selectedProjectId;
    }
    state.meta.updatedAt = nowMs;
    t.syncUpdatedAt = nowMs;
    return { state, changed: true };
  }

  const ABORT_GRACE_MS = 10000;

  function maybeRecordAbort(state, nowMs) {
    const t = state.timer;
    if (t.mode !== 'pomodoro' || (t.status !== 'running' && t.status !== 'paused')) return false;
    const rem = t.status === 'running' && t.endAt !== null ? Math.max(0, t.endAt - nowMs) : t.remainingMs;
    const elapsed = t.plannedMs - rem;
    if (elapsed >= ABORT_GRACE_MS) {
      state.meta.abortedSessions = (Number(state.meta.abortedSessions) || 0) + 1;
      return true;
    }
    return false;
  }

  function pauseTimer(state, nowMs) {
    const t = state.timer;
    if (t.status !== 'running') return { state, changed: false };
    if (state.settings.strictMode && t.mode === 'pomodoro') {
      return { state, changed: false, blocked: 'strict' };
    }
    const rawRem = t.endAt !== null ? t.endAt - nowMs : t.remainingMs;
    // Guard against backward system clock jump
    const rem = rawRem > t.plannedMs + 2000 ? t.plannedMs : Math.max(0, rawRem);
    t.status = 'paused';
    t.remainingMs = rem;
    t.endAt = null;
    state.meta.updatedAt = nowMs;
    t.syncUpdatedAt = nowMs;
    return { state, changed: true };
  }

  function resetTimer(state, nowMs) {
    const aborted = maybeRecordAbort(state, nowMs);
    const t = state.timer;
    const dur = getModeDurationMs(state.settings, t.mode);
    t.status = 'idle';
    t.plannedMs = dur;
    t.remainingMs = dur;
    t.endAt = null;
    t.sessionId = null;
    t.sessionProjectId = null;
    t.reminderFired = false;
    state.meta.updatedAt = nowMs;
    t.syncUpdatedAt = nowMs;
    return { state, changed: true, aborted };
  }

  function computeNextMode(state, completedFocus) {
    const t = state.timer;
    if (t.mode === 'pomodoro') {
      const nextCount = completedFocus ? t.completedFocusInCycle + 1 : t.completedFocusInCycle;
      if (nextCount >= state.settings.longBreakInterval) {
        return { nextMode: 'longBreak', nextCycleCount: 0 };
      }
      return { nextMode: 'shortBreak', nextCycleCount: nextCount };
    }
    return { nextMode: 'pomodoro', nextCycleCount: t.completedFocusInCycle };
  }

  function switchMode(state, nextMode, nowMs) {
    if (!VALID_MODES.includes(nextMode)) return { state, changed: false };
    const aborted = nextMode !== state.timer.mode ? maybeRecordAbort(state, nowMs) : false;
    const t = state.timer;
    const dur = getModeDurationMs(state.settings, nextMode);
    t.mode = nextMode;
    t.status = 'idle';
    t.plannedMs = dur;
    t.remainingMs = dur;
    t.endAt = null;
    t.sessionId = null;
    t.sessionProjectId = null;
    t.reminderFired = false;
    state.meta.updatedAt = nowMs;
    t.syncUpdatedAt = nowMs;
    return { state, changed: true, aborted };
  }

  function skipTimer(state, nowMs) {
    // Skipping NEVER logs a session and NEVER advances long-break focus count.
    const { nextMode } = computeNextMode(state, false);
    return switchMode(state, nextMode, nowMs);
  }

  function stopAlarm(state, nowMs) {
    const t = state.timer;
    if (!t.ringing) return { state, changed: false };
    t.lastStoppedSessionId = t.ringingSessionId || t.lastStoppedSessionId || null;
    t.lastStoppedAt = nowMs;
    t.ringing = false;
    t.ringingMode = null;
    t.ringingReason = null;
    t.ringingSessionId = null;
    state.meta.updatedAt = nowMs;
    t.syncUpdatedAt = nowMs;
    return { state, changed: true };
  }

  function triggerTestAlarm(state, nowMs) {
    if (state.timer.ringing) return { state, changed: false };
    state.timer.ringing = true;
    state.timer.ringingMode = state.timer.mode;
    state.timer.ringingReason = 'test';
    state.timer.ringingSessionId = makeId('test', nowMs);
    state.meta.updatedAt = nowMs;
    state.timer.syncUpdatedAt = nowMs;
    return { state, changed: true };
  }

  function updateSettings(state, patch, nowMs) {
    const nextSettings = sanitizeSettings({ ...state.settings, ...patch });
    state.settings = nextSettings;
    // Update duration immediately ONLY when idle; never disrupt a running/paused session
    if (state.timer.status === 'idle') {
      const dur = getModeDurationMs(nextSettings, state.timer.mode);
      state.timer.plannedMs = dur;
      state.timer.remainingMs = dur;
    }
    state.meta.updatedAt = nowMs;
    return { state, changed: true };
  }

  /* Wall-clock tick: handles completion, reminder, sleep/closed recovery, backward clock jump.
   * Returns events: { completedSession, reminderDue, alarmStarted, clockAdjusted, changed }
   */
  function tickTimer(state, nowMs) {
    const t = state.timer;
    const events = {
      changed: false,
      completedSession: null,
      completedMode: null,
      reminderDue: false,
      alarmStarted: false,
      clockAdjusted: false,
    };
    if (t.status !== 'running' || t.endAt === null) return events;

    const rawRemaining = t.endAt - nowMs;

    // Guard against backward system clock jump (> 2s past plannedMs)
    if (rawRemaining > t.plannedMs + 2000) {
      t.remainingMs = t.plannedMs;
      t.endAt = nowMs + t.plannedMs;
      events.clockAdjusted = true;
      events.changed = true;
      state.meta.updatedAt = nowMs;
      return events;
    }

    // Reminder check (only during running focus session when reminderMinutes > 0)
    const remMin = state.settings.reminderMinutes;
    if (
      t.mode === 'pomodoro' &&
      remMin > 0 &&
      !t.reminderFired &&
      rawRemaining > 0 &&
      rawRemaining <= remMin * 60000
    ) {
      t.reminderFired = true;
      events.reminderDue = true;
      events.changed = true;
    }

    if (rawRemaining > 0) {
      t.remainingMs = rawRemaining;
      return events;
    }

    // Session completed! Use original endAt (never late wake-up time) so sleep/midnight are accurate.
    const finishedMode = t.mode;
    const finishedAt = t.endAt;
    const finishedSessionId = t.sessionId || makeId('sess', finishedAt);
    const finishedProjectId = t.sessionProjectId || state.selectedProjectId;
    const finishedMinutes = Math.round((t.plannedMs / 60000) * 100) / 100;

    if (finishedMode === 'pomodoro') {
      const validIds = new Set([NO_PROJECT_ID, ...state.projects.map((p) => p.id)]);
      const pid = validIds.has(finishedProjectId) ? finishedProjectId : NO_PROJECT_ID;
      const alreadyExists = state.sessions.some((s) => s.id === finishedSessionId);
      if (!alreadyExists && finishedMinutes > 0) {
        const entry = {
          id: finishedSessionId,
          projectId: pid,
          endAt: finishedAt,
          dateKey: toDateKey(finishedAt),
          minutes: finishedMinutes,
        };
        state.sessions.push(entry);
        events.completedSession = entry;
      }
      t.sessionNumber = (t.sessionNumber || 1) + 1;
    }

    const { nextMode, nextCycleCount } = computeNextMode(state, finishedMode === 'pomodoro');
    t.completedFocusInCycle = nextCycleCount;
    t.mode = nextMode;
    const nextDur = getModeDurationMs(state.settings, nextMode);
    t.plannedMs = nextDur;
    t.remainingMs = nextDur;
    t.sessionId = null;
    t.sessionProjectId = null;
    t.reminderFired = false;

    // Trigger alarm ONLY if this session wasn't already stopped on another device
    const alreadyStopped =
      Boolean(finishedSessionId && t.lastStoppedSessionId === finishedSessionId) ||
      Boolean(t.lastStoppedAt && t.lastStoppedAt >= finishedAt);
    if (!alreadyStopped) {
      if (!t.ringing) {
        t.ringing = true;
        t.ringingMode = finishedMode;
        t.ringingReason = 'complete';
        t.ringingSessionId = finishedSessionId;
        events.alarmStarted = true;
      } else {
        t.ringingMode = finishedMode;
        t.ringingReason = 'complete';
        t.ringingSessionId = finishedSessionId;
      }
    }

    const shouldAutoStart =
      (nextMode === 'pomodoro' && state.settings.autoStartPomodoros) ||
      (nextMode !== 'pomodoro' && state.settings.autoStartBreaks);

    if (shouldAutoStart) {
      t.status = 'running';
      t.endAt = nowMs + nextDur;
      t.sessionId = makeId('sess', nowMs);
      t.sessionProjectId = state.selectedProjectId;
    } else {
      t.status = 'idle';
      t.endAt = null;
    }

    events.completedMode = finishedMode;
    events.changed = true;
    state.meta.updatedAt = nowMs;
    t.syncUpdatedAt = nowMs;
    return events;
  }

  /* ==================== Projects CRUD ==================== */
  function addProject(state, name, startingHours, nowMs) {
    const clean = String(name || '').trim().slice(0, MAX_PROJECT_NAME_LEN);
    if (!clean) return { ok: false, error: 'Project name is required.' };
    if (clean.toLowerCase() === 'no project') return { ok: false, error: '"No project" is reserved.' };
    const dup = state.projects.some((p) => !p.archived && p.name.toLowerCase() === clean.toLowerCase());
    if (dup) return { ok: false, error: 'An active project with that name already exists.' };
    const startH = Math.max(0, Number.isFinite(Number(startingHours)) ? Number(startingHours) : 0);
    const id = makeId('proj', nowMs);
    state.projects.push({
      id,
      name: clean,
      archived: false,
      completed: false,
      startingHours: Math.round(startH * 100) / 100,
      createdAt: typeof nowMs === 'number' ? nowMs : Date.now(),
    });
    if (!isFocusLocked(state)) state.selectedProjectId = id;
    state.meta.updatedAt = typeof nowMs === 'number' ? nowMs : Date.now();
    return { ok: true, id };
  }

  function updateProject(state, id, name, startingHours, nowMs) {
    const p = state.projects.find((x) => x.id === id);
    if (!p) return { ok: false, error: 'Project not found.' };
    const clean = String(name || '').trim().slice(0, MAX_PROJECT_NAME_LEN);
    if (!clean) return { ok: false, error: 'Project name is required.' };
    if (clean.toLowerCase() === 'no project') return { ok: false, error: '"No project" is reserved.' };
    const dup = state.projects.some((x) => x.id !== id && !x.archived && x.name.toLowerCase() === clean.toLowerCase());
    if (dup) return { ok: false, error: 'Another active project already uses that name.' };
    p.name = clean;
    p.startingHours = Math.round(Math.max(0, Number.isFinite(Number(startingHours)) ? Number(startingHours) : 0) * 100) / 100;
    state.meta.updatedAt = typeof nowMs === 'number' ? nowMs : Date.now();
    return { ok: true };
  }

  function toggleArchiveProject(state, id, nowMs) {
    const p = state.projects.find((x) => x.id === id);
    if (!p) return { ok: false, error: 'Project not found.' };
    if (!p.archived && isFocusLocked(state) && (state.selectedProjectId === id || state.timer.sessionProjectId === id)) {
      return { ok: false, error: 'Finish or reset the running focus session before archiving this project.' };
    }
    p.archived = !p.archived;
    if (p.archived && state.selectedProjectId === id) {
      state.selectedProjectId = NO_PROJECT_ID;
    }
    state.meta.updatedAt = typeof nowMs === 'number' ? nowMs : Date.now();
    return { ok: true, archived: p.archived };
  }

  function toggleCompleteProject(state, id, nowMs) {
    const p = state.projects.find((x) => x.id === id);
    if (!p) return { ok: false, error: 'Project not found.' };
    if (!p.completed && isFocusLocked(state) && (state.selectedProjectId === id || state.timer.sessionProjectId === id)) {
      return { ok: false, error: 'Finish or reset the running focus session before completing this project.' };
    }
    p.completed = !p.completed;
    if (p.completed && state.selectedProjectId === id) {
      state.selectedProjectId = NO_PROJECT_ID;
    }
    state.meta.updatedAt = typeof nowMs === 'number' ? nowMs : Date.now();
    return { ok: true, completed: p.completed };
  }

  function deleteProject(state, id, nowMs) {
    const p = state.projects.find((x) => x.id === id);
    if (!p) return { ok: false, error: 'Project not found.' };
    if (isFocusLocked(state) && (state.selectedProjectId === id || state.timer.sessionProjectId === id)) {
      return { ok: false, error: 'Finish or reset the running focus session before deleting this project.' };
    }
    for (const s of state.sessions) {
      if (s.projectId === id) s.projectId = NO_PROJECT_ID;
    }
    state.projects = state.projects.filter((x) => x.id !== id);
    if (state.selectedProjectId === id) state.selectedProjectId = NO_PROJECT_ID;
    state.meta.updatedAt = typeof nowMs === 'number' ? nowMs : Date.now();
    return { ok: true };
  }

  function selectProject(state, id, nowMs) {
    if (isFocusLocked(state)) return { ok: false, error: 'Project selection is locked while a focus session runs.' };
    const valid = id === NO_PROJECT_ID || state.projects.some((p) => p.id === id);
    if (!valid) return { ok: false, error: 'Project not found.' };
    state.selectedProjectId = id;
    state.meta.updatedAt = typeof nowMs === 'number' ? nowMs : Date.now();
    return { ok: true };
  }

  function projectName(state, id) {
    if (id === NO_PROJECT_ID) return 'No project';
    const p = state.projects.find((x) => x.id === id);
    return p ? p.name : 'No project';
  }

  function projectStartingMinutes(state, id) {
    if (id === NO_PROJECT_ID) return 0;
    const p = state.projects.find((x) => x.id === id);
    return p ? Math.max(0, (p.startingHours || 0) * 60) : 0;
  }

  function projectTotalMinutes(state, id) {
    const logged = state.sessions.filter((s) => s.projectId === id).reduce((sum, s) => sum + s.minutes, 0);
    return logged + projectStartingMinutes(state, id);
  }

  /* ==================== Analytics & Stats ==================== */
  function getWeekOrder(weekStart) {
    if (weekStart === 'sunday') return [0, 1, 2, 3, 4, 5, 6];
    if (weekStart === 'saturday') return [6, 0, 1, 2, 3, 4, 5];
    return [1, 2, 3, 4, 5, 6, 0]; // monday
  }

  function getCurrentWeekKeys(nowMs, weekStart) {
    const d = new Date(nowMs);
    const startDay = weekStart === 'sunday' ? 0 : weekStart === 'saturday' ? 6 : 1;
    const diff = (d.getDay() - startDay + 7) % 7;
    const start = new Date(d.getFullYear(), d.getMonth(), d.getDate() - diff);
    const keys = [];
    for (let i = 0; i < 7; i += 1) {
      const cur = new Date(start.getFullYear(), start.getMonth(), start.getDate() + i);
      keys.push(toDateKey(cur));
    }
    return keys;
  }

  function computeStreak(sessions, nowMs) {
    const daySet = new Set(sessions.filter((s) => s.minutes > 0).map((s) => s.dateKey));
    if (daySet.size === 0) return 0;
    const today = toDateKey(nowMs);
    let cur = daySet.has(today) ? today : shiftDateKey(today, -1);
    let count = 0;
    while (daySet.has(cur)) {
      count += 1;
      cur = shiftDateKey(cur, -1);
    }
    return count;
  }

  function computeRankInfo(sessions, nowMs) {
    const today = toDateKey(nowMs);
    const weekStartKey = shiftDateKey(today, -6);
    let last7Minutes = 0;
    let droppingOffMinutes = 0;
    for (const s of sessions) {
      if (s.dateKey >= weekStartKey && s.dateKey <= today) {
        last7Minutes += s.minutes;
        if (s.dateKey === weekStartKey) droppingOffMinutes += s.minutes;
      }
    }
    const maxRank = RANKS.length - 1;
    const rank = Math.min(maxRank, Math.floor(last7Minutes / RANK_STEP_MINUTES));
    const isMaxRank = rank === maxRank;
    const rankFloorMinutes = rank * RANK_STEP_MINUTES;
    const nextRankMinutes = isMaxRank ? rankFloorMinutes : (rank + 1) * RANK_STEP_MINUTES;
    const toAdvanceMinutes = isMaxRank ? 0 : Math.max(1, Math.ceil(nextRankMinutes - last7Minutes));
    const projectedTomorrowMinutes = Math.max(0, last7Minutes - droppingOffMinutes);
    const toMaintainTomorrowMinutes = rank === 0 ? 0 : Math.max(0, Math.ceil(rankFloorMinutes - projectedTomorrowMinutes));
    const willDemoteTomorrow = rank > 0 && toMaintainTomorrowMinutes > 0;
    const tomorrowRankIfNoWork = Math.min(maxRank, Math.floor(projectedTomorrowMinutes / RANK_STEP_MINUTES));
    const maxTotalMinutes = maxRank * RANK_STEP_MINUTES;
    const progressPct = isMaxRank
      ? 100
      : Math.min(100, Math.max(0, ((last7Minutes - rankFloorMinutes) / RANK_STEP_MINUTES) * 100));
    const overallProgressPct = maxTotalMinutes > 0
      ? Math.min(100, Math.max(0, (last7Minutes / maxTotalMinutes) * 100))
      : 100;

    return {
      rank,
      rankName: RANKS[rank],
      isMaxRank,
      nextRankName: isMaxRank ? null : RANKS[rank + 1],
      last7Minutes,
      stepMinutes: RANK_STEP_MINUTES,
      maxTotalMinutes,
      rankFloorMinutes,
      nextRankMinutes,
      toAdvanceMinutes,
      droppingOffMinutes,
      projectedTomorrowMinutes,
      toMaintainTomorrowMinutes,
      willDemoteTomorrow,
      tomorrowRankIfNoWork,
      tomorrowRankNameIfNoWork: RANKS[tomorrowRankIfNoWork],
      progressPct,
      overallProgressPct,
    };
  }

  function computeHomeMetrics(state, nowMs) {
    const today = toDateKey(nowMs);
    const weekStartKey = shiftDateKey(today, -6);
    const pid = state.selectedProjectId;

    const mySessions = state.sessions.filter((s) => s.projectId === pid);
    const myToday = mySessions.filter((s) => s.dateKey === today);
    const myTodayMinutes = myToday.reduce((sum, s) => sum + s.minutes, 0);
    const myTodayCount = myToday.length;
    const my7dMinutes = mySessions
      .filter((s) => s.dateKey >= weekStartKey && s.dateKey <= today)
      .reduce((sum, s) => sum + s.minutes, 0);

    const allToday = state.sessions.filter((s) => s.dateKey === today);
    const allTodayMinutes = allToday.reduce((sum, s) => sum + s.minutes, 0);
    const allTodayCount = allToday.length;
    const all7dMinutes = state.sessions
      .filter((s) => s.dateKey >= weekStartKey && s.dateKey <= today)
      .reduce((sum, s) => sum + s.minutes, 0);

    const totalLoggedAll = state.sessions.reduce((sum, s) => sum + s.minutes, 0);
    const xp = Math.floor(totalLoggedAll * XP_PER_MINUTE);
    const goalMinutes = Math.max(1, state.settings.dailyGoalHours * 60);

    return {
      todayKey: today,
      projectId: pid,
      projectName: projectName(state, pid),
      projectTotalMinutes: projectTotalMinutes(state, pid),
      projectStartingMinutes: projectStartingMinutes(state, pid),
      projectTodayMinutes: myTodayMinutes,
      projectTodayCount: myTodayCount,
      projectWeekAvgMinutes: my7dMinutes / 7,
      allTodayMinutes,
      allTodayCount,
      allWeekAvgMinutes: all7dMinutes / 7,
      streak: computeStreak(state.sessions, nowMs),
      goalMinutes,
      goalPct: Math.min(100, (allTodayMinutes / goalMinutes) * 100),
      xp,
      level: Math.floor(xp / XP_PER_LEVEL) + 1,
      xpInLevel: xp % XP_PER_LEVEL,
      rank: computeRankInfo(state.sessions, nowMs),
    };
  }

  function computeStats(state, nowMs) {
    const today = toDateKey(nowMs);
    const range = state.statsRange;
    const scope = state.statsScope;
    const scoped =
      scope === 'all' ? state.sessions : state.sessions.filter((s) => s.projectId === state.selectedProjectId);

    const earliestInScope = scoped.reduce((min, s) => (min === null || s.dateKey < min ? s.dateKey : min), null);
    let startKey = today;
    if (range === '7d') startKey = shiftDateKey(today, -6);
    else if (range === '30d') startKey = shiftDateKey(today, -29);
    else if (range === 'year') startKey = shiftDateKey(today, -364);
    else startKey = earliestInScope || today;

    const filtered = scoped.filter((s) => s.dateKey >= startKey && s.dateKey <= today);
    const totalDays = Math.max(1, daysBetweenKeys(startKey, today) + 1);
    const loggedMinutes = filtered.reduce((sum, s) => sum + s.minutes, 0);
    const sessionCount = filtered.length;
    const includeStarting = range === 'all';
    const startingMinutes = includeStarting
      ? scope === 'all'
        ? state.projects.reduce((sum, p) => sum + Math.max(0, (p.startingHours || 0) * 60), 0)
        : projectStartingMinutes(state, state.selectedProjectId)
      : 0;

    // Daily series + 30-day rolling average
    const byDay = new Map();
    for (const s of scoped) {
      byDay.set(s.dateKey, (byDay.get(s.dateKey) || 0) + s.minutes);
    }
    const dailySeries = [];
    for (let i = 0; i < totalDays; i += 1) {
      const key = shiftDateKey(startKey, i);
      const mins = byDay.get(key) || 0;
      let rollingSum = 0;
      for (let j = 0; j < 30; j += 1) {
        rollingSum += byDay.get(shiftDateKey(key, -j)) || 0;
      }
      dailySeries.push({ dateKey: key, minutes: mins, rolling: rollingSum / 30 });
    }

    // Weekday averages ordered by settings.weekStart
    const wdSum = new Array(7).fill(0);
    const wdCount = new Array(7).fill(0);
    for (const d of dailySeries) {
      const wd = dateFromKey(d.dateKey).getDay();
      wdSum[wd] += d.minutes;
      wdCount[wd] += 1;
    }
    const weekdayAvgs = getWeekOrder(state.settings.weekStart).map((wdIdx) => ({
      dayIndex: wdIdx,
      name: WEEKDAY_NAMES[wdIdx],
      short: WEEKDAY_SHORT[wdIdx],
      avgMinutes: wdCount[wdIdx] > 0 ? wdSum[wdIdx] / wdCount[wdIdx] : 0,
    }));

    // Week strip (current calendar week ordered by settings.weekStart)
    const weekKeys = getCurrentWeekKeys(nowMs, state.settings.weekStart);
    const weekStrip = weekKeys.map((k) => {
      const wd = dateFromKey(k).getDay();
      return {
        dateKey: k,
        label: WEEKDAY_SHORT[wd],
        minutes: byDay.get(k) || 0,
        isToday: k === today,
      };
    });

    // Hourly activity 00..23 (proportional split across clock hours crossed)
    const hourSum = new Array(24).fill(0);
    for (const s of filtered) {
      let endMs = Number(s.endAt);
      let startMs = endMs - Number(s.minutes) * 60000;
      if (!Number.isFinite(endMs) || !Number.isFinite(startMs) || endMs <= startMs) continue;
      while (startMs < endMs) {
        const cur = new Date(startMs);
        const h = cur.getHours();
        const nextHour = new Date(cur.getFullYear(), cur.getMonth(), cur.getDate(), h + 1, 0, 0, 0).getTime();
        const segEnd = Math.min(endMs, nextHour);
        hourSum[h] += (segEnd - startMs) / 60000;
        startMs = segEnd;
      }
    }
    const hourAvgs = hourSum.map((sum) => sum / totalDays);

    // Previous-period comparison (7d, 30d, year)
    let prevMinutes = null;
    let comparisonPct = null;
    let comparisonLabel = null;
    if (range === '7d' || range === '30d' || range === 'year') {
      const prevStartKey = shiftDateKey(startKey, -totalDays);
      const prevEndKey = shiftDateKey(startKey, -1);
      prevMinutes = scoped
        .filter((s) => s.dateKey >= prevStartKey && s.dateKey <= prevEndKey)
        .reduce((sum, s) => sum + s.minutes, 0);
      comparisonLabel = range === '7d' ? '7 days' : range === '30d' ? '30 days' : '365 days';
      if (prevMinutes > 0) {
        comparisonPct = Math.round(((loggedMinutes - prevMinutes) / prevMinutes) * 100);
      }
    }

    // 52-week activity heatmap aligned to weekStart
    const weekStartIdx = state.settings.weekStart === 'sunday' ? 0 : state.settings.weekStart === 'saturday' ? 6 : 1;
    const todayDate = dateFromKey(today);
    const offsetFromWeekStart = (todayDate.getDay() - weekStartIdx + 7) % 7;
    const hmStartKey = shiftDateKey(today, -(51 * 7 + offsetFromWeekStart));
    const hmDays = [];
    let curHm = hmStartKey;
    while (curHm <= today) {
      hmDays.push({ dateKey: curHm, minutes: byDay.get(curHm) || 0 });
      curHm = shiftDateKey(curHm, 1);
    }

    // Projects table (starting hours included in All-time totals only)
    const rangeAll = state.sessions.filter((s) => s.dateKey >= startKey && s.dateKey <= today);
    const totals = new Map();
    totals.set(NO_PROJECT_ID, 0);
    for (const p of state.projects) totals.set(p.id, 0);
    for (const s of rangeAll) {
      totals.set(s.projectId, (totals.get(s.projectId) || 0) + s.minutes);
    }
    const projectRows = [];
    for (const p of state.projects) {
      const logged = totals.get(p.id) || 0;
      const startM = includeStarting ? Math.max(0, (p.startingHours || 0) * 60) : 0;
      const total = logged + startM;
      if ((!p.archived && !p.completed) || total > 0) {
        projectRows.push({
          id: p.id,
          name: p.name,
          minutes: total,
          startingMinutes: startM,
          archived: p.archived,
          completed: Boolean(p.completed),
        });
      }
    }
    const noneMins = totals.get(NO_PROJECT_ID) || 0;
    if (noneMins > 0 || projectRows.length === 0) {
      projectRows.push({
        id: NO_PROJECT_ID,
        name: 'No project',
        minutes: noneMins,
        startingMinutes: 0,
        archived: false,
        completed: false,
      });
    }
    projectRows.sort((a, b) => b.minutes - a.minutes);
    const tableSum = projectRows.reduce((sum, r) => sum + r.minutes, 0);

    return {
      startKey,
      today,
      earliestInScope,
      totalDays,
      sessionCount,
      loggedMinutes,
      startingMinutes,
      totalWithStarting: loggedMinutes + startingMinutes,
      dailyAvgMinutes: loggedMinutes / totalDays,
      prevMinutes,
      comparisonPct,
      comparisonLabel,
      dailySeries,
      heatmapDays: hmDays,
      weekdayAvgs,
      weekStrip,
      hourAvgs,
      projectRows,
      tableSum,
      completion: computeCompletionStats(state),
    };
  }

  function computeCompletionStats(state) {
    const completed = state.sessions.length;
    const aborted = Math.max(0, Math.floor(Number(state.meta && state.meta.abortedSessions) || 0));
    const total = completed + aborted;
    return {
      completed,
      aborted,
      rate: total > 0 ? Math.round((completed / total) * 100) : 100,
    };
  }

  function computeBestStreak(sessions) {
    const keys = Array.from(new Set(sessions.filter((s) => s.minutes > 0).map((s) => s.dateKey))).sort();
    if (keys.length === 0) return 0;
    let best = 1;
    let run = 1;
    for (let i = 1; i < keys.length; i += 1) {
      if (daysBetweenKeys(keys[i - 1], keys[i]) === 1) {
        run += 1;
        if (run > best) best = run;
      } else {
        run = 1;
      }
    }
    return best;
  }

  function computeAchievements(state, nowMs) {
    const sessions = state.sessions;
    const count = sessions.length;
    const totalMins = sessions.reduce((s, x) => s + x.minutes, 0);
    const byDay = new Map();
    const byProj = new Map();
    let hasNight = false;
    let hasEarly = false;
    for (const s of sessions) {
      byDay.set(s.dateKey, (byDay.get(s.dateKey) || 0) + s.minutes);
      byProj.set(s.projectId, (byProj.get(s.projectId) || 0) + s.minutes);
      const h = new Date(s.endAt).getHours();
      if (h >= 23 || h < 5) hasNight = true;
      if (h >= 5 && h < 8) hasEarly = true;
    }
    const maxDayMins = byDay.size > 0 ? Math.max(...byDay.values()) : 0;
    const maxProjMins = byProj.size > 0 ? Math.max(...byProj.values()) : 0;
    const bestStreak = Math.max(computeStreak(sessions, nowMs), computeBestStreak(sessions));
    const rank = computeRankInfo(sessions, nowMs).rank;
    const aborted = Math.max(0, Math.floor(Number(state.meta && state.meta.abortedSessions) || 0));

    return [
      { id: 'first_step', title: 'Well, that was fun', desc: 'Complete your first focus session.', secret: false, unlocked: count >= 1 },
      { id: 'ten_sessions', title: 'Getting the hang of it', desc: 'Complete 10 focus sessions.', secret: false, unlocked: count >= 10 },
      { id: 'fifty_sessions', title: 'Regular fixture', desc: 'Complete 50 focus sessions.', secret: false, unlocked: count >= 50 },
      { id: 'hundred_sessions', title: 'Centurion', desc: 'Complete 100 focus sessions.', secret: false, unlocked: count >= 100 },
      { id: 'day_4h', title: 'One foot off the couch', desc: 'Focus for 4+ hours in a single day.', secret: false, unlocked: maxDayMins >= 240 },
      { id: 'day_8h', title: 'Now do it again tomorrow', desc: 'Focus for 8+ hours in a single day.', secret: false, unlocked: maxDayMins >= 480 },
      { id: 'streak_3', title: 'Three in a row', desc: 'Reach a 3-day focus streak.', secret: false, unlocked: bestStreak >= 3 },
      { id: 'streak_7', title: 'Full orbit', desc: 'Reach a 7-day focus streak.', secret: false, unlocked: bestStreak >= 7 },
      { id: 'streak_30', title: 'Unbreakable habit', desc: 'Reach a 30-day focus streak.', secret: false, unlocked: bestStreak >= 30 },
      { id: 'hours_10', title: 'Double digits', desc: 'Log 10 total focus hours.', secret: false, unlocked: totalMins >= 600 },
      { id: 'hours_100', title: 'Triple digits', desc: 'Log 100 total focus hours.', secret: false, unlocked: totalMins >= 6000 },
      { id: 'project_25', title: 'Deep specialist', desc: 'Log 25+ hours on one project.', secret: false, unlocked: maxProjMins >= 1500 },
      { id: 'rank_5', title: 'Beyond slacking', desc: 'Reach DEAD-EYED DRONE (Rank 5).', secret: false, unlocked: rank >= 5 },
      { id: 'rank_12', title: 'Valuable asset', desc: 'Reach VALUABLE ASSET (Rank 12).', secret: false, unlocked: rank >= 12 },
      { id: 'night_owl', title: 'Night owl', desc: 'Finish a focus session between 11 PM and 5 AM.', secret: true, unlocked: hasNight },
      { id: 'early_bird', title: 'Early riser', desc: 'Finish a focus session between 5 AM and 8 AM.', secret: true, unlocked: hasEarly },
      { id: 'opus_interruptus', title: 'Opus interruptus', desc: 'Abandon 10+ focus sessions.', secret: true, unlocked: aborted >= 10 },
    ];
  }

  function csvCell(val) {
    const s = String(val === undefined || val === null ? '' : val);
    if (/[",\r\n]/.test(s)) return `"${s.replace(/"/g, '""')}"`;
    return s;
  }

  function exportCsv(state) {
    const lines = ['session_id,date,end_time_iso,project,minutes'];
    for (const s of state.sessions) {
      const dateStr = `${s.dateKey.slice(0, 4)}-${s.dateKey.slice(4, 6)}-${s.dateKey.slice(6, 8)}`;
      const iso = Number.isFinite(Number(s.endAt)) ? new Date(Number(s.endAt)).toISOString() : '';
      lines.push(
        [
          csvCell(s.id),
          csvCell(dateStr),
          csvCell(iso),
          csvCell(projectName(state, s.projectId)),
          csvCell(s.minutes),
        ].join(',')
      );
    }
    return lines.join('\n');
  }

  /* ==================== Storage & Export/Import ==================== */
  function validateImportPayload(rawText) {
    let parsed;
    try {
      parsed = JSON.parse(String(rawText || ''));
    } catch (_) {
      return { ok: false, error: 'File is not valid JSON.' };
    }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return { ok: false, error: 'JSON root must be an object.' };
    }
    if (!Array.isArray(parsed.projects) || !Array.isArray(parsed.sessions)) {
      return { ok: false, error: 'Missing required "projects" or "sessions" arrays.' };
    }
    for (const p of parsed.projects) {
      if (!p || typeof p.id !== 'string' || typeof p.name !== 'string' || !p.name.trim()) {
        return { ok: false, error: 'Invalid project entry found.' };
      }
      if (p.startingHours !== undefined && (!Number.isFinite(Number(p.startingHours)) || Number(p.startingHours) < 0)) {
        return { ok: false, error: 'Project startingHours must be a non-negative number.' };
      }
    }
    for (const s of parsed.sessions) {
      if (!s || typeof s !== 'object') return { ok: false, error: 'Invalid session entry found.' };
      const mins = Number(s.minutes);
      if (!Number.isFinite(mins) || mins <= 0 || mins > 720) {
        return { ok: false, error: 'Session minutes must be between 0 and 720.' };
      }
      if (typeof s.dateKey !== 'string' || !/^\d{8}$/.test(s.dateKey)) {
        return { ok: false, error: 'Session dateKey must be YYYYMMDD.' };
      }
    }
    return { ok: true, state: sanitizeState(parsed) };
  }

  function exportPayload(state) {
    return JSON.stringify(
      {
        app: 'grand-dial',
        version: 1,
        exportedAt: new Date().toISOString(),
        settings: state.settings,
        selectedProjectId: state.selectedProjectId,
        projects: state.projects,
        sessions: state.sessions,
        statsRange: state.statsRange,
        statsScope: state.statsScope,
        meta: state.meta,
      },
      null,
      2
    );
  }

  function loadFromStorage(storage, key, nowMs) {
    try {
      const raw = storage.getItem(key);
      if (!raw) return { state: defaultState(nowMs), warning: null };
      const parsed = JSON.parse(raw);
      return { state: sanitizeState(parsed, nowMs), warning: null };
    } catch (_) {
      try {
        const raw = storage.getItem(key);
        if (raw) storage.setItem(`${key}_corrupt_backup`, raw);
      } catch (_ignore) {}
      return {
        state: defaultState(nowMs),
        warning: 'Saved data was corrupted and backed up. Starting fresh.',
      };
    }
  }

  function saveToStorage(storage, key, state) {
    try {
      storage.setItem(key, JSON.stringify(state));
      return { ok: true, warning: null };
    } catch (_) {
      return {
        ok: false,
        warning: 'Browser storage is full or unavailable. Export your data to avoid losing progress.',
      };
    }
  }

  /* Merge cross-tab state without ever duplicating sessions */
  function mergeSessionLists(localSessions, incomingSessions) {
    const map = new Map();
    for (const s of localSessions) map.set(s.id, s);
    for (const s of incomingSessions) {
      if (!map.has(s.id)) map.set(s.id, s);
    }
    return Array.from(map.values()).sort((a, b) => a.endAt - b.endAt);
  }

  function buildTimerSyncDoc(state, deviceId) {
    const t = state.timer;
    const clampMs = (v) => Math.max(0, Math.min(86400000, Math.round(Number(v) || 0)));
    const safeId = (v) => (typeof v === 'string' && v.length > 0 ? v.slice(0, 80) : null);
    return {
      mode: VALID_MODES.includes(t.mode) ? t.mode : 'pomodoro',
      status: t.status === 'running' || t.status === 'paused' ? t.status : 'idle',
      plannedMs: clampMs(t.plannedMs),
      remainingMs: clampMs(t.remainingMs),
      endAt: t.status === 'running' && typeof t.endAt === 'number' && Number.isFinite(t.endAt) ? t.endAt : null,
      sessionId: safeId(t.sessionId),
      sessionProjectId: safeId(t.sessionProjectId),
      selectedProjectId: typeof state.selectedProjectId === 'string' && state.selectedProjectId ? state.selectedProjectId.slice(0, 80) : NO_PROJECT_ID,
      completedFocusInCycle: Math.max(0, Math.min(100, Math.floor(Number(t.completedFocusInCycle) || 0))),
      sessionNumber: Math.max(1, Math.floor(Number(t.sessionNumber) || 1)),
      ringing: Boolean(t.ringing),
      ringingMode: VALID_MODES.includes(t.ringingMode) ? t.ringingMode : null,
      ringingReason: t.ringingReason === 'complete' || t.ringingReason === 'test' ? t.ringingReason : null,
      ringingSessionId: safeId(t.ringingSessionId),
      lastStoppedSessionId: safeId(t.lastStoppedSessionId),
      lastStoppedAt: typeof t.lastStoppedAt === 'number' && Number.isFinite(t.lastStoppedAt) ? t.lastStoppedAt : null,
      updatedAt: Number(t.syncUpdatedAt) > 0 ? Number(t.syncUpdatedAt) : Date.now(),
      updatedBy: String(deviceId || 'web').slice(0, 48),
    };
  }

  function applyRemoteTimerDoc(state, remote, nowMs) {
    const out = { applied: false, shouldStartAlarm: false, shouldStopAlarm: false };
    if (!remote || typeof remote !== 'object') return out;
    const remoteUpdated = Number(remote.updatedAt);
    if (!Number.isFinite(remoteUpdated) || remoteUpdated <= 0) return out;
    const localUpdated = Number(state.timer.syncUpdatedAt) || 0;
    if (remoteUpdated <= localUpdated) return out;

    const t = state.timer;
    const prevRinging = Boolean(t.ringing);
    const validIds = new Set([NO_PROJECT_ID, ...state.projects.map((p) => p.id)]);

    // Merge stop markers monotonically so waking devices never re-ring an already-stopped alarm
    const mergedStoppedAt =
      typeof remote.lastStoppedAt === 'number' && Number.isFinite(remote.lastStoppedAt)
        ? Math.max(t.lastStoppedAt || 0, remote.lastStoppedAt)
        : t.lastStoppedAt;
    const mergedStoppedId =
      typeof remote.lastStoppedSessionId === 'string' && remote.lastStoppedSessionId
        ? remote.lastStoppedSessionId
        : t.lastStoppedSessionId;

    const mode = VALID_MODES.includes(remote.mode) ? remote.mode : t.mode;
    const status = remote.status === 'running' || remote.status === 'paused' ? remote.status : 'idle';
    const plannedMs = Number.isFinite(Number(remote.plannedMs)) && Number(remote.plannedMs) > 0 ? Number(remote.plannedMs) : getModeDurationMs(state.settings, mode);
    const endAt = status === 'running' && typeof remote.endAt === 'number' && Number.isFinite(remote.endAt) ? remote.endAt : null;
    const remainingMs =
      status === 'running' && endAt !== null
        ? Math.max(0, Math.min(plannedMs, endAt - nowMs))
        : Number.isFinite(Number(remote.remainingMs)) && Number(remote.remainingMs) >= 0
          ? Math.min(plannedMs, Number(remote.remainingMs))
          : plannedMs;

    const remoteRinging = Boolean(remote.ringing);
    const remoteRingId = typeof remote.ringingSessionId === 'string' ? remote.ringingSessionId : null;
    const isStopEvent =
      typeof remote.lastStoppedAt === 'number' &&
      Number.isFinite(remote.lastStoppedAt) &&
      remote.lastStoppedAt === remoteUpdated;
    const isStaleStopConflict =
      isStopEvent &&
      !remoteRinging &&
      status === 'idle' &&
      t.status === 'running' &&
      Boolean(t.sessionId) &&
      Boolean(remote.lastStoppedSessionId) &&
      remote.lastStoppedSessionId !== t.sessionId;
    if (isStaleStopConflict) {
      t.lastStoppedSessionId = mergedStoppedId;
      t.lastStoppedAt = mergedStoppedAt;
      if (t.ringing && t.ringingSessionId === remote.lastStoppedSessionId) {
        t.ringing = false;
        t.ringingMode = null;
        t.ringingReason = null;
        t.ringingSessionId = null;
        out.shouldStopAlarm = true;
      }
      return out;
    }

    const suppressedByStop =
      (remoteRingId && remoteRingId === mergedStoppedId) ||
      (mergedStoppedAt && remoteUpdated <= mergedStoppedAt && remoteRinging);

    t.mode = mode;
    t.status = status === 'running' && endAt === null ? 'paused' : status;
    t.plannedMs = plannedMs;
    t.remainingMs = remainingMs;
    t.endAt = endAt;
    t.sessionId = typeof remote.sessionId === 'string' ? remote.sessionId : null;
    t.sessionProjectId = validIds.has(remote.sessionProjectId) ? remote.sessionProjectId : null;
    t.completedFocusInCycle = Math.max(0, Math.min(100, Math.floor(Number(remote.completedFocusInCycle) || 0)));
    t.sessionNumber = Math.max(1, Math.floor(Number(remote.sessionNumber) || 1));
    t.reminderFired = false;
    t.lastStoppedSessionId = mergedStoppedId;
    t.lastStoppedAt = mergedStoppedAt;
    t.syncUpdatedAt = remoteUpdated;

    if (remoteRinging && !suppressedByStop) {
      t.ringing = true;
      t.ringingMode = VALID_MODES.includes(remote.ringingMode) ? remote.ringingMode : mode;
      t.ringingReason = remote.ringingReason === 'test' ? 'test' : 'complete';
      t.ringingSessionId = remoteRingId;
    } else {
      t.ringing = false;
      t.ringingMode = null;
      t.ringingReason = null;
      t.ringingSessionId = null;
    }

    if (typeof remote.selectedProjectId === 'string' && validIds.has(remote.selectedProjectId)) {
      state.selectedProjectId = remote.selectedProjectId;
    }

    out.applied = true;
    if (prevRinging && !t.ringing) out.shouldStopAlarm = true;
    else if (!prevRinging && t.ringing) out.shouldStartAlarm = true;
    return out;
  }

  function stripEmojis(text) {
    if (typeof text !== 'string') return '';
    return text
      .replace(/[\p{Extended_Pictographic}\uFE0F\u200D]/gu, '')
      .replace(/\s{2,}/g, ' ')
      .trim();
  }

  function voiceCacheKey(presetId, quote) {
    const p = VOICE_PRESETS[presetId] || VOICE_PRESETS.device;
    const clean = stripEmojis(quote);
    return `${p.voiceName || 'device'}|${p.style || ''}|${clean}`;
  }

  function shouldRingFromPush(state, intent) {
    if (!intent || typeof intent !== 'object') return false;
    const t = state.timer;
    const sid = typeof intent.sessionId === 'string' && intent.sessionId ? intent.sessionId : null;
    const endAt = Number(intent.endAt);
    if (sid && t.lastStoppedSessionId === sid) return false;
    if (t.lastStoppedAt && Number.isFinite(endAt) && t.lastStoppedAt >= endAt) return false;
    return true;
  }

  return {
    DEFAULT_STORAGE_KEY,
    NO_PROJECT_ID,
    XP_PER_MINUTE,
    XP_PER_LEVEL,
    RANK_STEP_MINUTES,
    RANKS,
    VOICE_PRESETS,
    sanitizeVoicePresets,
    stripEmojis,
    voiceCacheKey,
    MAX_PROJECT_NAME_LEN,
    pad2,
    toDateKey,
    dateFromKey,
    shiftDateKey,
    daysBetweenKeys,
    formatHM,
    formatHoursDec,
    formatCountdown,
    formatHourLabel,
    formatClockTime,
    defaultSettings,
    sanitizeSettings,
    getModeDurationMs,
    defaultState,
    sanitizeState,
    isFocusLocked,
    startTimer,
    pauseTimer,
    resetTimer,
    skipTimer,
    switchMode,
    stopAlarm,
    triggerTestAlarm,
    updateSettings,
    tickTimer,
    addProject,
    updateProject,
    toggleArchiveProject,
    toggleCompleteProject,
    deleteProject,
    selectProject,
    projectName,
    projectStartingMinutes,
    projectTotalMinutes,
    getWeekOrder,
    getCurrentWeekKeys,
    computeStreak,
    computeRankInfo,
    computeCompletionStats,
    computeAchievements,
    computeHomeMetrics,
    computeStats,
    validateImportPayload,
    exportPayload,
    exportCsv,
    loadFromStorage,
    saveToStorage,
    mergeSessionLists,
    buildTimerSyncDoc,
    applyRemoteTimerDoc,
    shouldRingFromPush,
  };
});
