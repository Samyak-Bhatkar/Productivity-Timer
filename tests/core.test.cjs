/* Grand Dial — comprehensive fake-clock edge-case test suite (Node.js built-in assert).
 * Runs entirely in memory with an isolated fake storage key; never touches real user data.
 */
'use strict';

const assert = require('assert');
require('../core.js');
const C = globalThis.GDCore;

const TEST_KEY = 'grand_dial_test_isolated_v1';

class MemoryStorage {
  constructor() {
    this.map = new Map();
    this.throwOnSet = false;
  }
  getItem(k) { return this.map.has(k) ? this.map.get(k) : null; }
  setItem(k, v) {
    if (this.throwOnSet) throw new Error('QuotaExceededError');
    this.map.set(k, String(v));
  }
}

const results = [];
function test(name, fn) {
  try {
    fn();
    results.push({ name, pass: true });
    console.log(`PASS  ${name}`);
  } catch (err) {
    results.push({ name, pass: false, err: err.message });
    console.error(`FAIL  ${name} -> ${err.message}`);
  }
}

const BASE_TIME = new Date(2027, 0, 1, 9, 0, 0).getTime(); // Fri 1 Jan 2027 09:00

/* --- TIMER --- */
test('Timer: pause & resume preserves exact remaining time', () => {
  const s = C.defaultState(BASE_TIME);
  C.startTimer(s, BASE_TIME);
  assert.strictEqual(s.timer.status, 'running');
  C.pauseTimer(s, BASE_TIME + 15 * 60000);
  assert.strictEqual(s.timer.status, 'paused');
  assert.strictEqual(s.timer.remainingMs, 45 * 60000);
  C.startTimer(s, BASE_TIME + 25 * 60000);
  assert.strictEqual(s.timer.status, 'running');
  assert.strictEqual(s.timer.endAt, BASE_TIME + 25 * 60000 + 45 * 60000);
  const ev = C.tickTimer(s, BASE_TIME + 70 * 60000);
  assert(ev.completedSession && ev.completedSession.minutes === 60);
});

test('Timer: reset does not log session or advance cycle', () => {
  const s = C.defaultState(BASE_TIME);
  C.startTimer(s, BASE_TIME);
  C.tickTimer(s, BASE_TIME + 30 * 60000);
  C.resetTimer(s, BASE_TIME + 30 * 60000);
  assert.strictEqual(s.timer.status, 'idle');
  assert.strictEqual(s.sessions.length, 0);
  assert.strictEqual(s.timer.completedFocusInCycle, 0);
  assert.strictEqual(s.timer.remainingMs, 60 * 60000);
});

test('Timer: skip does not log session or advance long-break count', () => {
  const s = C.defaultState(BASE_TIME);
  C.startTimer(s, BASE_TIME);
  C.skipTimer(s, BASE_TIME + 5 * 60000);
  assert.strictEqual(s.timer.mode, 'shortBreak');
  assert.strictEqual(s.sessions.length, 0);
  assert.strictEqual(s.timer.completedFocusInCycle, 0);
});

test('Timer: double-start is idempotent (no duplicate sessionId)', () => {
  const s = C.defaultState(BASE_TIME);
  C.startTimer(s, BASE_TIME);
  const id1 = s.timer.sessionId;
  const r2 = C.startTimer(s, BASE_TIME + 50);
  assert.strictEqual(r2.changed, false);
  assert.strictEqual(s.timer.sessionId, id1);
});

test('Timer: changing duration mid-session keeps running plannedMs intact; updates when idle', () => {
  const s = C.defaultState(BASE_TIME);
  C.startTimer(s, BASE_TIME);
  C.updateSettings(s, { pomodoroMinutes: 25 }, BASE_TIME + 10000);
  assert.strictEqual(s.timer.plannedMs, 60 * 60000);
  C.resetTimer(s, BASE_TIME + 11000);
  assert.strictEqual(s.timer.plannedMs, 25 * 60000);
  assert.strictEqual(s.timer.remainingMs, 25 * 60000);
});

test('Timer: switching mode mid-session cancels without logging and unlocks project', () => {
  const s = C.defaultState(BASE_TIME);
  C.startTimer(s, BASE_TIME);
  assert.strictEqual(C.isFocusLocked(s), true);
  C.switchMode(s, 'shortBreak', BASE_TIME + 10 * 60000);
  assert.strictEqual(s.timer.mode, 'shortBreak');
  assert.strictEqual(s.timer.status, 'idle');
  assert.strictEqual(s.sessions.length, 0);
  assert.strictEqual(C.isFocusLocked(s), false);
});

test('Timer: long break triggers after 4th completed focus and resets cycle', () => {
  const s = C.defaultState(BASE_TIME);
  C.updateSettings(s, { pomodoroMinutes: 25, shortBreakMinutes: 5, longBreakMinutes: 15, longBreakInterval: 4 }, BASE_TIME);
  let now = BASE_TIME;
  for (let i = 1; i <= 4; i += 1) {
    assert.strictEqual(s.timer.mode, 'pomodoro');
    C.startTimer(s, now);
    now += 25 * 60000;
    const ev = C.tickTimer(s, now);
    assert(ev.completedSession, `Focus ${i} must log`);
    if (i < 4) {
      assert.strictEqual(s.timer.mode, 'shortBreak', `After focus ${i}, expect shortBreak`);
      C.skipTimer(s, now);
    } else {
      assert.strictEqual(s.timer.mode, 'longBreak', 'After 4th focus, expect longBreak');
      assert.strictEqual(s.timer.completedFocusInCycle, 0);
    }
  }
  assert.strictEqual(s.sessions.length, 4);
});

test('Timer: auto-start ON starts break immediately while ringing stays active without double-alarm', () => {
  const s = C.defaultState(BASE_TIME);
  C.updateSettings(s, { pomodoroMinutes: 10, shortBreakMinutes: 5, autoStartBreaks: true }, BASE_TIME);
  C.startTimer(s, BASE_TIME);
  const ev = C.tickTimer(s, BASE_TIME + 10 * 60000);
  assert.strictEqual(ev.alarmStarted, true);
  assert.strictEqual(s.timer.ringing, true);
  assert.strictEqual(s.timer.mode, 'shortBreak');
  assert.strictEqual(s.timer.status, 'running');
  // Stop alarm must NOT pause the newly auto-started break
  C.stopAlarm(s, BASE_TIME + 10 * 60000 + 2000);
  assert.strictEqual(s.timer.ringing, false);
  assert.strictEqual(s.timer.status, 'running');
});

test('Timer: auto-start OFF waits idle on next stage after completion', () => {
  const s = C.defaultState(BASE_TIME);
  C.updateSettings(s, { pomodoroMinutes: 10, autoStartBreaks: false }, BASE_TIME);
  C.startTimer(s, BASE_TIME);
  C.tickTimer(s, BASE_TIME + 10 * 60000);
  assert.strictEqual(s.timer.mode, 'shortBreak');
  assert.strictEqual(s.timer.status, 'idle');
  assert.strictEqual(s.timer.ringing, true);
});

/* --- TIME --- */
test('Time: reload while running resumes exact remaining time', () => {
  const mem = new MemoryStorage();
  const s = C.defaultState(BASE_TIME);
  C.startTimer(s, BASE_TIME);
  C.saveToStorage(mem, TEST_KEY, s);
  const loaded = C.loadFromStorage(mem, TEST_KEY, BASE_TIME + 20 * 60000).state;
  const ev = C.tickTimer(loaded, BASE_TIME + 20 * 60000);
  assert.strictEqual(ev.completedSession, null);
  assert.strictEqual(loaded.timer.remainingMs, 40 * 60000);
});

test('Time: closed past end / computer asleep logs once at ORIGINAL endAt timestamp', () => {
  const mem = new MemoryStorage();
  const s = C.defaultState(BASE_TIME); // 09:00, 60m -> endAt 10:00
  C.startTimer(s, BASE_TIME);
  const expectedEndAt = BASE_TIME + 60 * 60000;
  C.saveToStorage(mem, TEST_KEY, s);
  // Wake up 3 hours later at 12:00
  const woke = C.loadFromStorage(mem, TEST_KEY, BASE_TIME + 180 * 60000).state;
  const ev = C.tickTimer(woke, BASE_TIME + 180 * 60000);
  assert(ev.completedSession);
  assert.strictEqual(ev.completedSession.endAt, expectedEndAt);
  assert.strictEqual(ev.completedSession.minutes, 60);
  assert.strictEqual(woke.timer.ringing, true);
  // Ticking again does NOT duplicate
  const ev2 = C.tickTimer(woke, BASE_TIME + 181 * 60000);
  assert.strictEqual(ev2.completedSession, null);
  assert.strictEqual(woke.sessions.length, 1);
});

test('Time: midnight rollover assigns session to its real endAt dateKey', () => {
  const late = new Date(2027, 0, 1, 23, 30, 0).getTime();
  const s = C.defaultState(late);
  C.updateSettings(s, { pomodoroMinutes: 60 }, late);
  C.startTimer(s, late);
  const endAt = late + 60 * 60000; // Sat 2 Jan 2027 00:30
  const ev = C.tickTimer(s, endAt);
  assert.strictEqual(ev.completedSession.dateKey, '20270102');
  const m = C.computeHomeMetrics(s, endAt);
  assert.strictEqual(m.projectTodayMinutes, 60);
});

test('Time: backward system clock jump clamps remainingMs cleanly', () => {
  const s = C.defaultState(BASE_TIME);
  C.startTimer(s, BASE_TIME);
  const ev = C.tickTimer(s, BASE_TIME - 3600000); // clock jumped back 1 hour
  assert.strictEqual(ev.clockAdjusted, true);
  assert.strictEqual(s.timer.remainingMs, 60 * 60000);
  assert.strictEqual(s.timer.endAt, BASE_TIME - 3600000 + 60 * 60000);
});

test('Time: reminder fires once before end', () => {
  const s = C.defaultState(BASE_TIME);
  C.updateSettings(s, { pomodoroMinutes: 25, reminderMinutes: 5 }, BASE_TIME);
  C.startTimer(s, BASE_TIME);
  const e1 = C.tickTimer(s, BASE_TIME + 19 * 60000);
  assert.strictEqual(e1.reminderDue, false);
  const e2 = C.tickTimer(s, BASE_TIME + 20 * 60000);
  assert.strictEqual(e2.reminderDue, true);
  const e3 = C.tickTimer(s, BASE_TIME + 21 * 60000);
  assert.strictEqual(e3.reminderDue, false);
});

/* --- ALARM STATE --- */
test('Alarm: ringUntilStop defaults true; test alarm never double-starts', () => {
  const s = C.defaultState(BASE_TIME);
  assert.strictEqual(s.settings.ringUntilStop, true);
  assert.strictEqual(C.triggerTestAlarm(s, BASE_TIME).changed, true);
  assert.strictEqual(C.triggerTestAlarm(s, BASE_TIME + 100).changed, false);
  assert.strictEqual(C.stopAlarm(s, BASE_TIME + 200).changed, true);
  assert.strictEqual(s.timer.ringing, false);
});

/* --- PROJECTS --- */
test('Projects: duplicate & reserved names rejected, long names truncated cleanly', () => {
  const s = C.defaultState(BASE_TIME);
  assert.strictEqual(C.addProject(s, 'No project', 0, BASE_TIME).ok, false);
  const r1 = C.addProject(s, 'DSA', 0, BASE_TIME);
  assert.strictEqual(r1.ok, true);
  assert.strictEqual(C.addProject(s, 'dsa', 0, BASE_TIME).ok, false);
  const longName = 'A'.repeat(120);
  const r2 = C.addProject(s, longName, 0, BASE_TIME);
  assert.strictEqual(r2.ok, true);
  assert.strictEqual(s.projects.find((p) => p.id === r2.id).name.length, C.MAX_PROJECT_NAME_LEN);
});

test('Projects: switching, deleting, and archiving respect running focus lock', () => {
  const s = C.defaultState(BASE_TIME);
  const p1 = C.addProject(s, 'DSA', 0, BASE_TIME).id;
  const p2 = C.addProject(s, 'CWH', 0, BASE_TIME).id;
  C.selectProject(s, p1, BASE_TIME);
  C.startTimer(s, BASE_TIME);
  assert.strictEqual(C.selectProject(s, p2, BASE_TIME).ok, false);
  assert.strictEqual(C.deleteProject(s, p1, BASE_TIME).ok, false);
  assert.strictEqual(C.toggleArchiveProject(s, p1, BASE_TIME).ok, false);
  // Complete session, then delete p1 -> time moves to No project
  C.tickTimer(s, BASE_TIME + 60 * 60000);
  assert.strictEqual(C.deleteProject(s, p1, BASE_TIME + 60 * 60000).ok, true);
  assert.strictEqual(s.selectedProjectId, C.NO_PROJECT_ID);
  assert.strictEqual(C.projectTotalMinutes(s, C.NO_PROJECT_ID), 60);
});

test('Projects: archiving selected idle project falls back to No project', () => {
  const s = C.defaultState(BASE_TIME);
  const id = C.addProject(s, 'Reading', 2, BASE_TIME).id;
  C.toggleArchiveProject(s, id, BASE_TIME);
  assert.strictEqual(s.selectedProjectId, C.NO_PROJECT_ID);
});

test('Projects: starting hours excluded from today, averages, streak, XP, and charts', () => {
  const s = C.defaultState(BASE_TIME);
  C.addProject(s, 'CWH', 683.17, BASE_TIME);
  const m = C.computeHomeMetrics(s, BASE_TIME);
  assert.strictEqual(m.projectTodayMinutes, 0);
  assert.strictEqual(m.projectWeekAvgMinutes, 0);
  assert.strictEqual(m.streak, 0);
  assert.strictEqual(m.xp, 0);
  assert(Math.abs(m.projectTotalMinutes - 683.17 * 60) < 1);
  s.statsRange = 'all';
  const st = C.computeStats(s, BASE_TIME);
  assert.strictEqual(st.dailyAvgMinutes, 0);
  assert.strictEqual(st.loggedMinutes, 0);
  assert(st.totalWithStarting > 40000);
  // In 30d range starting hours must NOT appear in table
  s.statsRange = '30d';
  const st30 = C.computeStats(s, BASE_TIME);
  assert.strictEqual(st30.startingMinutes, 0);
  assert.strictEqual(st30.tableSum, 0);
});

/* --- STATS --- */
test('Stats: empty data, one day, >1 year, weekStart Mon/Sat/Sun, 12h/24h', () => {
  const s = C.defaultState(BASE_TIME);
  const empty = C.computeStats(s, BASE_TIME);
  assert.strictEqual(empty.dailyAvgMinutes, 0);
  assert(!Number.isNaN(empty.dailyAvgMinutes));

  // Add > 1 year of history (400 days ago)
  const old = new Date(BASE_TIME - 400 * 86400000).getTime();
  s.sessions.push({ id: 'old1', projectId: C.NO_PROJECT_ID, endAt: old, dateKey: C.toDateKey(old), minutes: 120 });
  s.sessions.push({ id: 'now1', projectId: C.NO_PROJECT_ID, endAt: BASE_TIME, dateKey: C.toDateKey(BASE_TIME), minutes: 60 });
  s.statsRange = 'all';
  const all = C.computeStats(s, BASE_TIME);
  assert(all.totalDays >= 400);
  assert.strictEqual(all.dailySeries.length, all.totalDays);

  // Week start ordering
  assert.deepStrictEqual(C.getWeekOrder('monday')[0], 1);
  assert.deepStrictEqual(C.getWeekOrder('saturday')[0], 6);
  assert.deepStrictEqual(C.getWeekOrder('sunday')[0], 0);
  assert.strictEqual(C.formatHourLabel(0, '12h'), '12a');
  assert.strictEqual(C.formatHourLabel(13, '12h'), '1p');
  assert.strictEqual(C.formatHourLabel(0, '24h'), '00');
  assert.strictEqual(C.formatHourLabel(13, '24h'), '13');
});

/* --- DATA SAFETY --- */
test('Data: cross-tab merge never logs one session twice', () => {
  const a = [{ id: 's1', projectId: C.NO_PROJECT_ID, endAt: 1000, dateKey: '20270101', minutes: 60 }];
  const b = [
    { id: 's1', projectId: C.NO_PROJECT_ID, endAt: 1000, dateKey: '20270101', minutes: 60 },
    { id: 's2', projectId: C.NO_PROJECT_ID, endAt: 5000, dateKey: '20270101', minutes: 30 },
  ];
  const merged = C.mergeSessionLists(a, b);
  assert.strictEqual(merged.length, 2);
});

test('Data: storage full and corrupted JSON handled safely with backup', () => {
  const mem = new MemoryStorage();
  mem.setItem(TEST_KEY, '{corrupt');
  const loaded = C.loadFromStorage(mem, TEST_KEY, BASE_TIME);
  assert(loaded.warning && loaded.warning.includes('corrupted'));
  assert.strictEqual(mem.getItem(`${TEST_KEY}_corrupt_backup`), '{corrupt');

  mem.throwOnSet = true;
  const saved = C.saveToStorage(mem, TEST_KEY, loaded.state);
  assert.strictEqual(saved.ok, false);
  assert(saved.warning && saved.warning.includes('full'));
});

test('Data: bad import rejected; export then import yields identical numbers', () => {
  assert.strictEqual(C.validateImportPayload('not json').ok, false);
  assert.strictEqual(C.validateImportPayload('{"projects":[],"sessions":[{"minutes":-5,"dateKey":"20270101"}]}').ok, false);
  assert.strictEqual(C.validateImportPayload('{"projects":[],"sessions":[{"minutes":25,"dateKey":"bad"}]}').ok, false);

  const s = C.defaultState(BASE_TIME);
  const pid = C.addProject(s, 'DSA', 1.5, BASE_TIME).id;
  s.sessions.push({ id: 'x1', projectId: pid, endAt: BASE_TIME, dateKey: '20270101', minutes: 60 });
  const before = C.computeHomeMetrics(s, BASE_TIME);
  const raw = C.exportPayload(s);
  const reimp = C.validateImportPayload(raw);
  assert.strictEqual(reimp.ok, true);
  const after = C.computeHomeMetrics(reimp.state, BASE_TIME);
  assert.deepStrictEqual(after, before);
});

test('Data: completed focus only counts (breaks never logged)', () => {
  const s = C.defaultState(BASE_TIME);
  C.switchMode(s, 'shortBreak', BASE_TIME);
  C.startTimer(s, BASE_TIME);
  const ev = C.tickTimer(s, BASE_TIME + 10 * 60000);
  assert.strictEqual(ev.completedSession, null);
  assert.strictEqual(s.sessions.length, 0);
  assert.strictEqual(s.timer.mode, 'pomodoro');
});

test('Ranking: exact 19 ranks, 175-minute step, and top cap at UDARNIK', () => {
  assert.strictEqual(C.RANKS.length, 19);
  assert.strictEqual(C.RANK_STEP_MINUTES, 175);
  assert.strictEqual(C.RANKS[0], 'UNREPENTANT SLACKER');
  assert.strictEqual(C.RANKS[1], 'PERSISTENT SLACKER');
  assert.strictEqual(C.RANKS[18], 'UDARNIK');

  const r0 = C.computeRankInfo([], BASE_TIME);
  assert.strictEqual(r0.rank, 0);
  assert.strictEqual(r0.rankName, 'UNREPENTANT SLACKER');
  assert.strictEqual(r0.toAdvanceMinutes, 175);
  assert.strictEqual(r0.willDemoteTomorrow, false);

  const s174 = [{ id: 'a', projectId: C.NO_PROJECT_ID, endAt: BASE_TIME, dateKey: '20270101', minutes: 174 }];
  const r174 = C.computeRankInfo(s174, BASE_TIME);
  assert.strictEqual(r174.rank, 0);
  assert.strictEqual(r174.toAdvanceMinutes, 1);

  const s175 = [{ id: 'b', projectId: C.NO_PROJECT_ID, endAt: BASE_TIME, dateKey: '20270101', minutes: 175 }];
  const r175 = C.computeRankInfo(s175, BASE_TIME);
  assert.strictEqual(r175.rank, 1);
  assert.strictEqual(r175.rankName, 'PERSISTENT SLACKER');
  assert.strictEqual(r175.toAdvanceMinutes, 175);

  const sMax = [{ id: 'c', projectId: C.NO_PROJECT_ID, endAt: BASE_TIME, dateKey: '20270101', minutes: 4000 }];
  const rMax = C.computeRankInfo(sMax, BASE_TIME);
  assert.strictEqual(rMax.rank, 18);
  assert.strictEqual(rMax.rankName, 'UDARNIK');
  assert.strictEqual(rMax.isMaxRank, true);
  assert.strictEqual(rMax.toAdvanceMinutes, 0);
});

test('Ranking: midnight drop-off predicts exact maintain minutes and demotion', () => {
  const oldestKey = C.shiftDateKey('20270101', -6); // 20261226 — drops off at midnight tonight
  const oldDay = C.dateFromKey(oldestKey).getTime() + 12 * 3600000;
  const sessions = [
    { id: 'old', projectId: C.NO_PROJECT_ID, endAt: oldDay, dateKey: oldestKey, minutes: 60 },
    { id: 'mid', projectId: C.NO_PROJECT_ID, endAt: BASE_TIME, dateKey: '20270101', minutes: 115 },
  ];
  const r = C.computeRankInfo(sessions, BASE_TIME);
  assert.strictEqual(r.rank, 1);
  assert.strictEqual(r.last7Minutes, 175);
  assert.strictEqual(r.droppingOffMinutes, 60);
  assert.strictEqual(r.projectedTomorrowMinutes, 115);
  assert.strictEqual(r.toMaintainTomorrowMinutes, 60);
  assert.strictEqual(r.willDemoteTomorrow, true);
  assert.strictEqual(r.tomorrowRankIfNoWork, 0);
  assert.strictEqual(r.tomorrowRankNameIfNoWork, 'UNREPENTANT SLACKER');

  // Adding 60 more minutes today saves the rank past midnight
  sessions.push({ id: 'save', projectId: C.NO_PROJECT_ID, endAt: BASE_TIME + 3600000, dateKey: '20270101', minutes: 60 });
  const rSaved = C.computeRankInfo(sessions, BASE_TIME);
  assert.strictEqual(rSaved.willDemoteTomorrow, false);
  assert.strictEqual(rSaved.toMaintainTomorrowMinutes, 0);
});

test('Ranking: starting hours excluded; casualMode and lastRank sanitized', () => {
  const s = C.defaultState(BASE_TIME);
  C.addProject(s, 'DSA', 100, BASE_TIME); // 100 starting hours must NOT boost rank!
  const m = C.computeHomeMetrics(s, BASE_TIME);
  assert.strictEqual(m.rank.rank, 0);
  assert.strictEqual(m.rank.last7Minutes, 0);

  const sanitized = C.sanitizeSettings({ casualMode: true, idleReminderMinutes: 25 });
  assert.strictEqual(sanitized.casualMode, true);
  assert.strictEqual(sanitized.idleReminderMinutes, 25);
  assert.strictEqual(C.sanitizeSettings({}).casualMode, false);
  assert.strictEqual(C.sanitizeSettings({}).idleReminderMinutes, 15);

  const raw = JSON.parse(C.exportPayload(s));
  assert.strictEqual(raw.meta.lastRank, null);
  raw.meta.lastRank = 99;
  assert.strictEqual(C.sanitizeState(raw, BASE_TIME).meta.lastRank, 18);
  raw.meta.lastRank = -5;
  assert.strictEqual(C.sanitizeState(raw, BASE_TIME).meta.lastRank, 0);
  raw.meta.lastRank = 7;
  assert.strictEqual(C.validateImportPayload(JSON.stringify(raw)).state.meta.lastRank, 7);
  raw.meta.lastRank = null;
  assert.strictEqual(C.sanitizeState(raw, BASE_TIME).meta.lastRank, null);
});

test('Stats: period comparison percentage vs previous 7d / 30d', () => {
  const s = C.defaultState(BASE_TIME);
  s.statsRange = '7d';
  s.statsScope = 'all';
  // Previous 7 days (days -13..-7): 100 min total
  const prevKey = C.shiftDateKey('20270101', -8);
  s.sessions.push({ id: 'p1', projectId: C.NO_PROJECT_ID, endAt: C.dateFromKey(prevKey).getTime() + 3600000, dateKey: prevKey, minutes: 100 });
  // Current 7 days: 125 min (+25%)
  s.sessions.push({ id: 'c1', projectId: C.NO_PROJECT_ID, endAt: BASE_TIME, dateKey: '20270101', minutes: 125 });
  const st = C.computeStats(s, BASE_TIME);
  assert.strictEqual(st.prevMinutes, 100);
  assert.strictEqual(st.comparisonPct, 25);
  assert.strictEqual(st.comparisonLabel, '7 days');
  assert(st.heatmapDays.length >= 358 && st.heatmapDays.length <= 364);
});

test('Strict Mode: blocks pause during focus and records aborts after 10s', () => {
  const s = C.defaultState(BASE_TIME);
  C.updateSettings(s, { strictMode: true }, BASE_TIME);
  C.startTimer(s, BASE_TIME);
  const blocked = C.pauseTimer(s, BASE_TIME + 5000);
  assert.strictEqual(blocked.blocked, 'strict');
  assert.strictEqual(s.timer.status, 'running');

  // Reset before 10s does NOT increment abortedSessions
  C.resetTimer(s, BASE_TIME + 5000);
  assert.strictEqual(s.meta.abortedSessions, 0);

  // Reset after 15s DOES increment abortedSessions
  C.startTimer(s, BASE_TIME);
  const r2 = C.resetTimer(s, BASE_TIME + 15000);
  assert.strictEqual(r2.aborted, true);
  assert.strictEqual(s.meta.abortedSessions, 1);
  assert.strictEqual(C.computeCompletionStats(s).rate, 0);
});

test('Achievements: unlocks milestones, night owl, and opus interruptus', () => {
  const s = C.defaultState(BASE_TIME);
  s.meta.abortedSessions = 10;
  // Finish session at 23:30 local
  const night = new Date(2027, 0, 1, 23, 30, 0).getTime();
  s.sessions.push({ id: 'n1', projectId: C.NO_PROJECT_ID, endAt: night, dateKey: '20270101', minutes: 240 });
  const awards = new Map(C.computeAchievements(s, night).map((a) => [a.id, a.unlocked]));
  assert.strictEqual(awards.get('first_step'), true);
  assert.strictEqual(awards.get('day_4h'), true);
  assert.strictEqual(awards.get('night_owl'), true);
  assert.strictEqual(awards.get('opus_interruptus'), true);
  assert.strictEqual(awards.get('day_8h'), false);
});

test('Projects: toggleCompleteProject and CSV export escaping', () => {
  const s = C.defaultState(BASE_TIME);
  const pid = C.addProject(s, 'Algo, "DP" & Graphs', 0, BASE_TIME).id;
  s.sessions.push({ id: 's1', projectId: pid, endAt: BASE_TIME, dateKey: '20270101', minutes: 60 });
  const done = C.toggleCompleteProject(s, pid, BASE_TIME);
  assert.strictEqual(done.ok, true);
  assert.strictEqual(done.completed, true);
  assert.strictEqual(s.selectedProjectId, C.NO_PROJECT_ID);

  const csv = C.exportCsv(s);
  assert(csv.startsWith('session_id,date,end_time_iso,project,minutes\n'));
  assert(csv.includes('"Algo, ""DP"" & Graphs"'));
});

test('Timer sync: builds doc, applies remote start/pause/stop, and never re-rings stopped alarm', () => {
  const laptop = C.defaultState(BASE_TIME);
  const phone = C.defaultState(BASE_TIME);

  // Laptop starts a 60m focus session -> phone picks up exact endAt and sessionId
  C.startTimer(laptop, BASE_TIME + 1000);
  const startDoc = C.buildTimerSyncDoc(laptop, 'laptop');
  assert.strictEqual(startDoc.status, 'running');
  assert.strictEqual(startDoc.endAt, BASE_TIME + 1000 + 60 * 60000);

  const r1 = C.applyRemoteTimerDoc(phone, startDoc, BASE_TIME + 5000);
  assert.strictEqual(r1.applied, true);
  assert.strictEqual(phone.timer.status, 'running');
  assert.strictEqual(phone.timer.endAt, startDoc.endAt);
  assert.strictEqual(phone.timer.sessionId, startDoc.sessionId);

  // Laptop finishes and stops the alarm
  const endMs = startDoc.endAt;
  const ev = C.tickTimer(laptop, endMs);
  assert(ev.alarmStarted);
  assert(ev.completedSession);
  const finishedId = ev.completedSession.id;
  C.stopAlarm(laptop, endMs + 4000);
  const stopDoc = C.buildTimerSyncDoc(laptop, 'laptop');
  assert.strictEqual(stopDoc.ringing, false);
  assert.strictEqual(stopDoc.lastStoppedSessionId, finishedId);

  // Phone wakes up late AFTER the alarm was stopped -> receives stopDoc, MUST NOT ring
  const r2 = C.applyRemoteTimerDoc(phone, stopDoc, endMs + 60000);
  assert.strictEqual(r2.applied, true);
  assert.strictEqual(phone.timer.ringing, false);
  assert.strictEqual(r2.shouldStartAlarm, false);

  // Stale doc with older updatedAt is ignored
  const rStale = C.applyRemoteTimerDoc(phone, startDoc, endMs + 65000);
  assert.strictEqual(rStale.applied, false);

  // Even if phone ran tickTimer locally after stop marker arrived, it logs session once without ringing
  const phoneLate = C.defaultState(BASE_TIME);
  C.startTimer(phoneLate, BASE_TIME + 1000);
  phoneLate.timer.lastStoppedSessionId = phoneLate.timer.sessionId;
  phoneLate.timer.lastStoppedAt = endMs + 4000;
  const lateEv = C.tickTimer(phoneLate, endMs + 10000);
  assert.strictEqual(lateEv.alarmStarted, false);
  assert.strictEqual(phoneLate.timer.ringing, false);
});

test('Timer sync: stale Stop Alarm from old session never stops a newer running session', () => {
  const laptop = C.defaultState(BASE_TIME);
  const phone = C.defaultState(BASE_TIME);

  // Old Session A ran on phone and expired while offline
  C.startTimer(phone, BASE_TIME + 1000);
  const sessionAId = phone.timer.sessionId;
  const endA = phone.timer.endAt;

  // After power cut, laptop started a brand-new Session B
  C.startTimer(laptop, endA + 60000);
  const sessionBId = laptop.timer.sessionId;
  assert.notStrictEqual(sessionAId, sessionBId);

  // Phone wakes offline, completes old Session A, and user taps Stop Alarm
  C.tickTimer(phone, endA + 120000);
  C.stopAlarm(phone, endA + 125000);
  const staleStopDoc = C.buildTimerSyncDoc(phone, 'phone');

  // Laptop receives staleStopDoc -> MUST keep running Session B!
  const res = C.applyRemoteTimerDoc(laptop, staleStopDoc, endA + 126000);
  assert.strictEqual(res.applied, false);
  assert.strictEqual(laptop.timer.status, 'running');
  assert.strictEqual(laptop.timer.sessionId, sessionBId);

  // Legitimate Reset from another device after an earlier stop STILL works normally
  C.resetTimer(phone, endA + 130000);
  const resetDoc = C.buildTimerSyncDoc(phone, 'phone');
  const resReset = C.applyRemoteTimerDoc(laptop, resetDoc, endA + 131000);
  assert.strictEqual(resReset.applied, true);
  assert.strictEqual(laptop.timer.status, 'idle');
});

const failed = results.filter((r) => !r.pass);
console.log(`\nSummary: ${results.length - failed.length}/${results.length} passed, ${failed.length} failed.`);
if (failed.length > 0) process.exit(1);
