/* Grand Dial — Web Audio API alarm & focus-sound synthesizer (zero external MP3s). */
(function (root) {
  'use strict';

  class GDAudio {
    constructor(onBlockedChange) {
      this.ctx = null;
      this.onBlockedChange = typeof onBlockedChange === 'function' ? onBlockedChange : () => {};
      this.alarmTimer = null;
      this.alarmActive = false;
      this.alarmCount = 0;
      this.alarmGain = null;
      this.alarmVolume = 0.8;
      this.alarmSound = 'bell';
      this.focusNode = null;
      this.focusGain = null;
      this.tickTimer = null;
      this.activeNodes = new Set();
    }

    ensureContext() {
      const AC = window.AudioContext || window.webkitAudioContext;
      if (!AC) return null;
      if (!this.ctx) {
        this.ctx = new AC();
        this.ctx.onstatechange = () => {
          this.onBlockedChange(this.ctx.state !== 'running');
        };
      }
      return this.ctx;
    }

    async unlock() {
      const ctx = this.ensureContext();
      if (!ctx) return false;
      try {
        if (ctx.state !== 'running') {
          await ctx.resume();
        }
        const ok = ctx.state === 'running';
        this.onBlockedChange(!ok);
        return ok;
      } catch (_) {
        this.onBlockedChange(true);
        return false;
      }
    }

    isBlocked() {
      const ctx = this.ctx;
      if (!ctx) return false;
      return ctx.state !== 'running';
    }

    setAlarmVolume(volumePct) {
      const vol = Math.max(0, Math.min(1, (Number(volumePct) || 0) / 100));
      this.alarmVolume = vol;
      if (this.ctx && this.alarmGain) {
        try {
          this.alarmGain.gain.setTargetAtTime(vol, this.ctx.currentTime, 0.02);
        } catch (_) {
          this.alarmGain.gain.value = vol;
        }
      }
    }

    setAlarmSound(sound) {
      this.alarmSound = sound || 'bell';
    }

    playSingleAlarm(sound, volumePct) {
      const vol = Math.max(0, Math.min(1, (Number(volumePct) || 0) / 100));
      if (vol <= 0) return;
      const ctx = this.ensureContext();
      if (!ctx) return;
      if (ctx.state !== 'running') {
        ctx.resume().catch(() => {});
        if (ctx.state !== 'running') {
          this.onBlockedChange(true);
          return;
        }
      }

      if (!this.alarmGain) {
        this.alarmGain = ctx.createGain();
        this.alarmGain.connect(ctx.destination);
      }
      this.alarmGain.gain.cancelScheduledValues(ctx.currentTime);
      this.alarmGain.gain.setValueAtTime(vol, ctx.currentTime);

      const now = ctx.currentTime;
      const playTone = (freq, startOffset, dur, type, peak) => {
        const osc = ctx.createOscillator();
        const gain = ctx.createGain();
        osc.type = type;
        osc.frequency.setValueAtTime(freq, now + startOffset);
        gain.gain.setValueAtTime(0.0001, now + startOffset);
        gain.gain.exponentialRampToValueAtTime(Math.max(0.0002, peak), now + startOffset + 0.015);
        gain.gain.exponentialRampToValueAtTime(0.0001, now + startOffset + dur);
        osc.connect(gain);
        gain.connect(this.alarmGain);
        this.activeNodes.add(osc);
        osc.onended = () => {
          this.activeNodes.delete(osc);
          try { gain.disconnect(); } catch (_) {}
        };
        osc.start(now + startOffset);
        osc.stop(now + startOffset + dur + 0.04);
      };

      if (sound === 'chime') {
        playTone(523.25, 0, 0.9, 'sine', 0.4);
        playTone(659.25, 0.14, 0.9, 'sine', 0.36);
        playTone(783.99, 0.28, 1.1, 'sine', 0.34);
      } else if (sound === 'digital') {
        playTone(980, 0, 0.12, 'square', 0.16);
        playTone(980, 0.18, 0.12, 'square', 0.16);
        playTone(980, 0.36, 0.12, 'square', 0.16);
      } else if (sound === 'kitchen') {
        playTone(1320, 0, 0.45, 'triangle', 0.35);
        playTone(1760, 0.01, 0.32, 'sine', 0.25);
        playTone(1320, 0.24, 0.55, 'triangle', 0.35);
      } else {
        // Warm brass bell (default)
        playTone(660, 0, 1.25, 'sine', 0.42);
        playTone(1320, 0, 0.65, 'sine', 0.18);
        playTone(1980, 0, 0.35, 'sine', 0.08);
      }
    }

    startAlarm({ sound, volume, ringUntilStop, repeat, onAutoEnd }) {
      // Never allow two alarms at once
      if (this.alarmActive) {
        this.stopAlarm();
      }
      this.alarmActive = true;
      this.alarmCount = 0;
      this.alarmSound = sound || 'bell';
      this.setAlarmVolume(volume);

      const ctx = this.ensureContext();
      if (ctx && ctx.state !== 'running') {
        ctx.resume()
          .then(() => {
            this.onBlockedChange(ctx.state !== 'running');
            if (this.alarmActive && ctx.state === 'running' && this.alarmCount === 0) {
              this.playSingleAlarm(this.alarmSound, this.alarmVolume * 100);
            }
          })
          .catch(() => this.onBlockedChange(true));
      }

      const maxRings = ringUntilStop ? Infinity : Math.max(1, Number(repeat) || 1);
      const fire = () => {
        if (!this.alarmActive) return;
        this.alarmCount += 1;
        this.playSingleAlarm(this.alarmSound, this.alarmVolume * 100);
        if (this.alarmCount >= maxRings) {
          this.stopAlarm();
          if (typeof onAutoEnd === 'function') onAutoEnd();
        }
      };

      fire();
      if (this.alarmActive) {
        const intervalMs = this.alarmSound === 'digital' ? 900 : 1400;
        this.alarmTimer = window.setInterval(fire, intervalMs);
      }
    }

    stopAlarm() {
      this.alarmActive = false;
      if (this.alarmTimer !== null) {
        window.clearInterval(this.alarmTimer);
        this.alarmTimer = null;
      }
      for (const osc of Array.from(this.activeNodes)) {
        try { osc.stop(0); } catch (_) {}
        try { osc.disconnect(); } catch (_) {}
      }
      this.activeNodes.clear();
    }

    startFocusSound(type, volumePct) {
      this.stopFocusSound();
      if (!type || type === 'none') return;
      const vol = Math.max(0, Math.min(1, (Number(volumePct) || 0) / 100));
      if (vol <= 0) return;

      const ctx = this.ensureContext();
      if (!ctx) return;
      if (ctx.state !== 'running') {
        ctx.resume().catch(() => this.onBlockedChange(true));
      }

      if (type === 'tick-slow' || type === 'tick-fast') {
        const period = type === 'tick-fast' ? 500 : 1000;
        const click = () => {
          if (ctx.state !== 'running') return;
          const now = ctx.currentTime;
          const osc = ctx.createOscillator();
          const gain = ctx.createGain();
          osc.type = 'triangle';
          osc.frequency.setValueAtTime(1100, now);
          osc.frequency.exponentialRampToValueAtTime(240, now + 0.025);
          gain.gain.setValueAtTime(Math.max(0.0002, vol * 0.14), now);
          gain.gain.exponentialRampToValueAtTime(0.0001, now + 0.03);
          osc.connect(gain);
          gain.connect(ctx.destination);
          osc.start(now);
          osc.stop(now + 0.04);
        };
        click();
        this.tickTimer = window.setInterval(click, period);
        return;
      }

      // White or brown noise buffer
      const length = ctx.sampleRate * 2;
      const buffer = ctx.createBuffer(1, length, ctx.sampleRate);
      const data = buffer.getChannelData(0);
      if (type === 'brown') {
        let last = 0;
        for (let i = 0; i < length; i += 1) {
          const white = Math.random() * 2 - 1;
          data[i] = (last + 0.02 * white) / 1.02;
          last = data[i];
          data[i] *= 3.2;
        }
      } else {
        for (let i = 0; i < length; i += 1) {
          data[i] = Math.random() * 2 - 1;
        }
      }

      const src = ctx.createBufferSource();
      src.buffer = buffer;
      src.loop = true;
      const gain = ctx.createGain();
      gain.gain.setValueAtTime(vol * 0.18, ctx.currentTime);
      src.connect(gain);
      gain.connect(ctx.destination);
      src.start();
      this.focusNode = src;
      this.focusGain = gain;
    }

    stopFocusSound() {
      if (this.tickTimer !== null) {
        window.clearInterval(this.tickTimer);
        this.tickTimer = null;
      }
      if (this.focusNode) {
        try { this.focusNode.stop(); } catch (_) {}
        try { this.focusNode.disconnect(); } catch (_) {}
        this.focusNode = null;
      }
      if (this.focusGain) {
        try { this.focusGain.disconnect(); } catch (_) {}
        this.focusGain = null;
      }
    }
  }

  root.GDAudio = GDAudio;
})(typeof globalThis !== 'undefined' ? globalThis : this);
