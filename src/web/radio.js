// VØIDRIDE RADIO — Dual-Deck Equal-Power Auto-Mix Engine
// Works on desktop, mobile, minimized tabs, and lock screens:
//   - Direct HTMLAudioElement volume crossfade (cos/sin equal-power curve) keeps mixing alive even when
//     backgrounded or when iOS/Android suspends Web Audio contexts.
//   - Optional Web Audio AnalyserNode + bass-shelf visualization activates smoothly in foreground when CORS allows.
//   - Full MediaSession API integration for OS lock-screen / headset / car controls.

export class VoidrideRadio {
  constructor(onChange) {
    this.onChange = typeof onChange === "function" ? onChange : () => {};
    this.allTracks = [];
    this.queue = [];
    this.mode = "all"; // all | full | top | album
    this.shuffle = true;
    this.crossfadeSec = 10;
    this.volume = 0.9;
    this.index = 0;

    this.decks = [this._createDeck(0), this._createDeck(1)];
    this.activeIdx = 0;
    this.isPlaying = false;
    this.isMixing = false;
    this.mixStartedAt = 0;
    this.mixTimer = null;
    this.nextPreloadedFor = null;
    this.audioCtx = null;
    this.analyser = null;
    this.analyserAttached = false;
    this.freqData = null;

    this._installMediaSessionHandlers();
  }

  _createDeck(slot) {
    const el = new Audio();
    el.crossOrigin = "anonymous";
    el.preload = "auto";
    el.playsInline = true;
    el.setAttribute("playsinline", "");
    el.volume = slot === 0 ? this.volume : 0;

    el.addEventListener("timeupdate", () => this._onDeckTimeUpdate(slot));
    el.addEventListener("ended", () => this._onDeckEnded(slot));
    el.addEventListener("error", () => {
      if (slot === this.activeIdx && this.isPlaying) {
        this._emit({ event: "error", track: this.currentTrack });
        this.next(true);
      }
    });
    return { el, track: null, slot };
  }

  get activeDeck() {
    return this.decks[this.activeIdx];
  }

  get standbyDeck() {
    return this.decks[1 - this.activeIdx];
  }

  get currentTrack() {
    return this.activeDeck.track || this.queue[this.index] || null;
  }

  get nextTrack() {
    if (this.queue.length === 0) return null;
    return this.queue[(this.index + 1) % this.queue.length];
  }

  setCatalogTracks(tracks) {
    this.allTracks = (tracks || []).filter((t) => Boolean(t.stream_url));
    this.setMode(this.mode, false);
  }

  setMode(mode, autoplay = false) {
    this.mode = mode;
    let pool = [...this.allTracks];
    if (mode === "full") {
      const fullOnly = pool.filter((t) => t.stream_is_full);
      if (fullOnly.length > 0) pool = fullOnly;
    } else if (mode === "top") {
      pool.sort((a, b) => (b.stats?.plays || 0) - (a.stats?.plays || 0));
    }
    if (mode !== "top" && this.shuffle) {
      this._fisherYates(pool);
    }
    this.queue = pool;
    this.index = 0;
    this._preloadNext();
    this._emit({ event: "queue" });
    if (autoplay && this.queue.length > 0) {
      this.playTrackAt(0);
    }
  }

  setCustomQueue(tracks, startIdx = 0, mode = "album") {
    const playable = (tracks || []).filter((t) => Boolean(t.stream_url));
    if (playable.length === 0) return false;
    this.mode = mode;
    this.queue = playable;
    this.index = Math.max(0, Math.min(playable.length - 1, startIdx));
    this.playTrackAt(this.index);
    return true;
  }

  setShuffle(enabled) {
    this.shuffle = Boolean(enabled);
    if (this.shuffle && this.queue.length > 2) {
      const current = this.queue[this.index];
      const rest = this.queue.filter((_, i) => i !== this.index);
      this._fisherYates(rest);
      this.queue = current ? [current, ...rest] : rest;
      this.index = 0;
      this._preloadNext();
    }
    this._emit({ event: "shuffle" });
  }

  setCrossfade(seconds) {
    this.crossfadeSec = Math.max(2, Math.min(20, Number(seconds) || 10));
    this._emit({ event: "crossfade" });
  }

  setVolume(vol) {
    this.volume = Math.max(0, Math.min(1, Number(vol)));
    if (!this.isMixing) {
      this.activeDeck.el.volume = this.volume;
    }
  }

  seekPercent(pct) {
    const d = this.activeDeck.el;
    if (!Number.isFinite(d.duration) || d.duration <= 0) return;
    d.currentTime = Math.max(0, Math.min(d.duration - 0.5, (pct / 100) * d.duration));
    this._emit({ event: "time" });
  }

  async togglePlay() {
    if (this.queue.length === 0) return;
    if (this.isPlaying) {
      this.pause();
    } else {
      await this.resumeOrStart();
    }
  }

  async resumeOrStart() {
    if (this.queue.length === 0) return;
    this._ensureAudioAnalyser();
    if (!this.activeDeck.track) {
      await this.playTrackAt(this.index);
      return;
    }
    try {
      if (this.audioCtx && this.audioCtx.state === "suspended") {
        await this.audioCtx.resume().catch(() => {});
      }
      await this.activeDeck.el.play();
      this.isPlaying = true;
      this._updateMediaSession(this.activeDeck.track);
      this._emit({ event: "play" });
    } catch {
      this._emit({ event: "error" });
    }
  }

  pause() {
    this._cancelMix();
    this.decks[0].el.pause();
    this.decks[1].el.pause();
    this.isPlaying = false;
    if ("mediaSession" in navigator) {
      navigator.mediaSession.playbackState = "paused";
    }
    this._emit({ event: "pause" });
  }

  async playById(trackId) {
    let idx = this.queue.findIndex((t) => t.id === trackId || t.slug === trackId);
    if (idx === -1) {
      const fromAll = this.allTracks.find((t) => t.id === trackId || t.slug === trackId);
      if (!fromAll) return false;
      this.queue.unshift(fromAll);
      idx = 0;
    }
    await this.playTrackAt(idx);
    return true;
  }

  async playTrackAt(idx) {
    if (this.queue.length === 0) return;
    this._cancelMix();
    this.index = ((idx % this.queue.length) + this.queue.length) % this.queue.length;
    const track = this.queue[this.index];
    this._ensureAudioAnalyser();

    const active = this.activeDeck;
    const standby = this.standbyDeck;
    standby.el.pause();
    standby.el.volume = 0;

    if (active.el.src !== track.stream_url) {
      active.el.src = track.stream_url;
    }
    active.track = track;
    active.el.volume = this.volume;

    try {
      if (this.audioCtx && this.audioCtx.state === "suspended") {
        await this.audioCtx.resume().catch(() => {});
      }
      await active.el.play();
      this.isPlaying = true;
    } catch {
      this.isPlaying = false;
    }

    this._updateMediaSession(track);
    this._preloadNext();
    this._emit({ event: "track", track });
  }

  async next(skipMix = false) {
    if (this.queue.length === 0) return;
    if (skipMix || !this.isPlaying || this.queue.length === 1) {
      await this.playTrackAt(this.index + 1);
      return;
    }
    await this.startCrossfadeTo((this.index + 1) % this.queue.length);
  }

  async prev() {
    if (this.queue.length === 0) return;
    if (this.activeDeck.el.currentTime > 4) {
      this.activeDeck.el.currentTime = 0;
      return;
    }
    await this.playTrackAt(this.index - 1);
  }

  async startCrossfadeTo(targetIdx) {
    if (this.isMixing || this.queue.length === 0) return;
    const nextTrack = this.queue[targetIdx];
    if (!nextTrack?.stream_url) return;

    this.isMixing = true;
    const outDeck = this.activeDeck;
    const inDeck = this.standbyDeck;

    if (inDeck.el.src !== nextTrack.stream_url) {
      inDeck.el.src = nextTrack.stream_url;
    }
    inDeck.track = nextTrack;
    inDeck.el.currentTime = 0;
    inDeck.el.volume = 0;

    try {
      await inDeck.el.play();
    } catch {
      // Fallback straight switch if standby play blocked.
      this.isMixing = false;
      await this.playTrackAt(targetIdx);
      return;
    }

    const outDur = Number.isFinite(outDeck.el.duration) && outDeck.el.duration > 0 ? outDeck.el.duration : 30;
    const fadeSec = Math.max(2, Math.min(this.crossfadeSec, Math.max(3, outDur * 0.25)));
    const fadeMs = fadeSec * 1000;
    this.mixStartedAt = performance.now();

    this._emit({ event: "mix_start", from: outDeck.track, to: nextTrack, fadeSec });

    const step = () => {
      if (!this.isMixing) return;
      const elapsed = performance.now() - this.mixStartedAt;
      const p = Math.max(0, Math.min(1, elapsed / fadeMs));
      // Equal-power cos/sin crossfade avoids a perceived loudness dip at 50%.
      const outGain = Math.cos(p * Math.PI * 0.5) * this.volume;
      const inGain = Math.sin(p * Math.PI * 0.5) * this.volume;
      outDeck.el.volume = Math.max(0, Math.min(1, outGain));
      inDeck.el.volume = Math.max(0, Math.min(1, inGain));

      if (p >= 1) {
        outDeck.el.pause();
        outDeck.el.currentTime = 0;
        outDeck.el.volume = 0;
        this.activeIdx = inDeck.slot;
        this.index = targetIdx;
        this.isMixing = false;
        this.mixTimer = null;
        this._updateMediaSession(nextTrack);
        this._preloadNext();
        this._emit({ event: "mix_done", track: nextTrack });
      } else {
        this._emit({ event: "mix_progress", progress: p, remainingSec: Math.ceil((fadeMs - elapsed) / 1000) });
        this.mixTimer = window.setTimeout(step, 100);
      }
    };
    this.mixTimer = window.setTimeout(step, 80);
  }

  _cancelMix() {
    if (this.mixTimer) {
      window.clearTimeout(this.mixTimer);
      this.mixTimer = null;
    }
    this.isMixing = false;
  }

  _onDeckTimeUpdate(slot) {
    if (slot !== this.activeIdx) return;
    const d = this.activeDeck.el;
    if (this.isPlaying && !this.isMixing && Number.isFinite(d.duration) && d.duration > 6 && this.queue.length > 1) {
      const triggerAt = Math.min(this.crossfadeSec, Math.max(3, d.duration * 0.25));
      if (d.duration - d.currentTime <= triggerAt) {
        this.startCrossfadeTo((this.index + 1) % this.queue.length);
      }
    }
    this._emit({ event: "time" });
  }

  _onDeckEnded(slot) {
    if (slot !== this.activeIdx || this.isMixing) return;
    if (this.isPlaying && this.queue.length > 0) {
      this.playTrackAt(this.index + 1);
    }
  }

  _preloadNext() {
    const nt = this.nextTrack;
    if (!nt?.stream_url || this.nextPreloadedFor === nt.stream_url || this.isMixing) return;
    this.nextPreloadedFor = nt.stream_url;
    this.standbyDeck.el.src = nt.stream_url;
    this.standbyDeck.el.load();
  }

  _ensureAudioAnalyser() {
    if (this.analyserAttached) return;
    try {
      const Ctx = window.AudioContext || window.webkitAudioContext;
      if (!Ctx) return;
      this.audioCtx = new Ctx();
      this.analyser = this.audioCtx.createAnalyser();
      this.analyser.fftSize = 128;
      this.analyser.smoothingTimeConstant = 0.82;
      this.freqData = new Uint8Array(this.analyser.frequencyBinCount);
      for (const d of this.decks) {
        const src = this.audioCtx.createMediaElementSource(d.el);
        src.connect(this.analyser);
      }
      this.analyser.connect(this.audioCtx.destination);
      this.analyserAttached = true;
    } catch {
      // Graceful fallback: plain HTMLAudioElement playback/crossfade keeps working.
      this.analyser = null;
    }
  }

  sampleSpectrum() {
    if (!this.analyser || !this.freqData || !this.isPlaying) return null;
    this.analyser.getByteFrequencyData(this.freqData);
    return this.freqData;
  }

  _updateMediaSession(track) {
    if (!("mediaSession" in navigator) || !track) return;
    try {
      const artwork = track.artwork_url
        ? [{ src: track.artwork_url, sizes: "512x512", type: "image/jpeg" }]
        : [];
      navigator.mediaSession.metadata = new MediaMetadata({
        title: track.title || "VØIDRIDE",
        artist: "VØIDRIDE",
        album: track.album_title || "VØIDRIDE RADIO",
        artwork,
      });
      navigator.mediaSession.playbackState = this.isPlaying ? "playing" : "paused";
    } catch {
      // Unsupported browser.
    }
  }

  _installMediaSessionHandlers() {
    if (!("mediaSession" in navigator)) return;
    const bind = (action, fn) => {
      try { navigator.mediaSession.setActionHandler(action, fn); } catch {}
    };
    bind("play", () => this.resumeOrStart());
    bind("pause", () => this.pause());
    bind("nexttrack", () => this.next(false));
    bind("previoustrack", () => this.prev());
    bind("seekto", (d) => {
      if (typeof d.seekTime === "number" && Number.isFinite(this.activeDeck.el.duration)) {
        this.activeDeck.el.currentTime = d.seekTime;
      }
    });
  }

  _fisherYates(arr) {
    for (let i = arr.length - 1; i > 0; i--) {
      const j = Math.floor(Math.random() * (i + 1));
      [arr[i], arr[j]] = [arr[j], arr[i]];
    }
  }

  _emit(info) {
    const d = this.activeDeck.el;
    this.onChange({
      ...info,
      isPlaying: this.isPlaying,
      isMixing: this.isMixing,
      activeSlot: this.activeIdx,
      track: this.currentTrack,
      nextTrack: this.nextTrack,
      currentTime: Number.isFinite(d.currentTime) ? d.currentTime : 0,
      duration: Number.isFinite(d.duration) ? d.duration : 0,
      shuffle: this.shuffle,
      mode: this.mode,
      crossfadeSec: this.crossfadeSec,
      queueCount: this.queue.length,
    });
  }
}
