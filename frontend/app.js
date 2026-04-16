'use strict';

// ─── Globals ──────────────────────────────────────────────────────────────────
let audioCtx = null;
const decks = {};   // 'A' | 'B' → Deck instance
let sampler = null; // Sampler instance (created on first AudioContext init)

// Turntable: 33.33 RPM = (33.33 / 60) * 2π rad/s  → rad/ms:
const RAD_PER_MS = (33.333 / 60) * (2 * Math.PI) / 1000;

// 16-pad neon color palette
const PAD_COLORS = [
    '#00f5ff', '#ff0080', '#00ff88', '#ff8800',
    '#bf00ff', '#ffff00', '#0088ff', '#ff4444',
    '#00ffcc', '#ff44aa', '#44ff00', '#ff6600',
    '#4488ff', '#ff00ff', '#88ff44', '#ffaa00',
];

// Keyboard layout: Q W E R / A S D F / Z X C V / 1 2 3 4
const PAD_KEYS   = ['q','w','e','r','a','s','d','f','z','x','c','v','1','2','3','4'];
const PAD_LABELS = ['Q','W','E','R','A','S','D','F','Z','X','C','V','1','2','3','4'];

// Which deck the sampler records from
let samplerRecordSrc = 'A';

// ─── Utilities ────────────────────────────────────────────────────────────────
function formatTime(secs) {
    if (!secs || isNaN(secs) || secs < 0) return '0:00';
    const m = Math.floor(secs / 60);
    const s = Math.floor(secs % 60).toString().padStart(2, '0');
    return `${m}:${s}`;
}

function sleep(ms) {
    return new Promise(r => setTimeout(r, ms));
}

function extractWaveformData(audioBuffer, numPoints = 800) {
    const raw  = audioBuffer.getChannelData(0);
    const step = Math.max(1, Math.floor(raw.length / numPoints));
    const out  = new Float32Array(numPoints);
    for (let i = 0; i < numPoints; i++) {
        let peak  = 0;
        const end = Math.min((i + 1) * step, raw.length);
        for (let j = i * step; j < end; j++) {
            const v = Math.abs(raw[j]);
            if (v > peak) peak = v;
        }
        out[i] = peak;
    }
    return out;
}

function escapeHtml(str) {
    const d = document.createElement('div');
    d.textContent = str;
    return d.innerHTML;
}

// ══════════════════════════════════════════════════════════════════════════════
// URL History (localStorage)
// ══════════════════════════════════════════════════════════════════════════════
const HISTORY_KEY = 'dj_url_history';
const HISTORY_MAX = 20;

function getHistory() {
    try { return JSON.parse(localStorage.getItem(HISTORY_KEY) || '[]'); }
    catch (_) { return []; }
}

function saveToHistory(url, title) {
    if (!url) return;
    let hist = getHistory().filter(h => h.url !== url);
    hist.unshift({ url, title: title || url });
    if (hist.length > HISTORY_MAX) hist = hist.slice(0, HISTORY_MAX);
    try { localStorage.setItem(HISTORY_KEY, JSON.stringify(hist)); } catch (_) {}
}

function removeFromHistory(url) {
    const hist = getHistory().filter(h => h.url !== url);
    try { localStorage.setItem(HISTORY_KEY, JSON.stringify(hist)); } catch (_) {}
}

function renderHistoryDropdown(deckId) {
    const el = document.getElementById(`history-${deckId}`);
    if (!el) return;
    const hist = getHistory();
    if (!hist.length) { el.style.display = 'none'; return; }

    el.innerHTML = '';
    hist.forEach(h => {
        const item = document.createElement('div');
        item.className = 'history-item';
        const titleSpan = document.createElement('span');
        titleSpan.className = 'history-title';
        titleSpan.textContent = h.title;
        const delBtn = document.createElement('button');
        delBtn.className = 'history-del';
        delBtn.title = '履歴から削除';
        delBtn.textContent = '✕';

        titleSpan.addEventListener('click', () => {
            document.getElementById(`url-${deckId}`).value = h.url;
            el.style.display = 'none';
            loadTrackFromUrl(deckId, h.url);
        });
        delBtn.addEventListener('click', e => {
            e.stopPropagation();
            removeFromHistory(h.url);
            renderHistoryDropdown(deckId);
        });

        item.appendChild(titleSpan);
        item.appendChild(delBtn);
        el.appendChild(item);
    });
    el.style.display = 'block';
}

// ─── AudioContext (lazy — browsers block before user gesture) ─────────────────
function ensureAudioContext() {
    if (!audioCtx) {
        audioCtx = new (window.AudioContext || window.webkitAudioContext)();
        decks['A'] = new Deck('A', audioCtx);
        decks['B'] = new Deck('B', audioCtx);
        sampler    = new Sampler(audioCtx);
        // Apply crossfader initial position
        applyCrossfade(document.getElementById('crossfader').value / 100);
    }
    if (audioCtx.state === 'suspended') audioCtx.resume();
}

// ══════════════════════════════════════════════════════════════════════════════
// Deck
// ══════════════════════════════════════════════════════════════════════════════
class Deck {
    constructor(id, ctx) {
        this.id   = id;
        this.ctx  = ctx;

        // Audio state
        this.buffer       = null;
        this.source       = null;
        this.waveformData = null;
        this.startedAt    = 0;
        this.pausedAt     = 0;
        this.isPlaying    = false;
        this.duration     = 0;
        this.title        = '';
        this.trackId      = null;

        // Turntable state
        this.rotation      = 0;
        this.lastFrameTime = null;
        this._scratchActive      = false;
        this._scratchWasPlaying  = false;
        this._scratchInitialized = false;
        this._scratchRate        = 0;      // current playback rate (+ forward, - backward)
        this._scratchLastFrameTime = 0;
        this._scratchLastAudioTime = 0;
        this._scratchSource      = null;   // currently playing scratch chunk

        // ── Web Audio node chain ──────────────────────────────────────────
        this.lowFilter = ctx.createBiquadFilter();
        this.lowFilter.type = 'lowshelf';
        this.lowFilter.frequency.value = 200;

        this.midFilter = ctx.createBiquadFilter();
        this.midFilter.type = 'peaking';
        this.midFilter.frequency.value = 1000;
        this.midFilter.Q.value = 1;

        this.highFilter = ctx.createBiquadFilter();
        this.highFilter.type = 'highshelf';
        this.highFilter.frequency.value = 3200;

        this.gainNode = ctx.createGain();
        this.gainNode.gain.value = 1.0;

        this.crossGain = ctx.createGain();
        this.crossGain.gain.value = 1.0;

        this.lowFilter.connect(this.midFilter);
        this.midFilter.connect(this.highFilter);
        this.highFilter.connect(this.gainNode);
        this.gainNode.connect(this.crossGain);
        this.crossGain.connect(ctx.destination);

        // Scratch audio: gainNode より後に作成して connect する
        this._scratchGain = ctx.createGain();
        this._scratchGain.gain.value = 0.9;
        this._scratchGain.connect(this.gainNode);
    }

    // ── Playback ─────────────────────────────────────────────────────────────

    play() {
        if (!this.buffer) return;
        this._stopSource();

        this.source = this.ctx.createBufferSource();
        this.source.buffer = this.buffer;
        this.source.connect(this.lowFilter);

        const offset = Math.max(0, Math.min(this.pausedAt, this.buffer.duration - 0.01));
        this.source.start(0, offset);
        this.startedAt    = this.ctx.currentTime - offset;
        this.pausedAt     = 0;
        this.isPlaying    = true;
        this.lastFrameTime = null;  // fresh delta on each play

        this.source.onended = () => {
            if (this.isPlaying) {
                this.isPlaying  = false;
                this.pausedAt   = 0;
                this.lastFrameTime = null;
                this._updatePlayBtn();
                this.drawWaveform();
                this.drawTurntable();
                this._updateTimeDisplay();
            }
        };

        this._updatePlayBtn();
        this._animationLoop();
    }

    pause() {
        if (!this.isPlaying) return;
        this.pausedAt  = this.ctx.currentTime - this.startedAt;
        this._stopSource();
        this.isPlaying = false;
        this.lastFrameTime = null;
        this._updatePlayBtn();
        this.drawWaveform();
        this.drawTurntable();
    }

    stop() {
        this._stopSource();
        this.isPlaying  = false;
        this.pausedAt   = 0;
        this.startedAt  = 0;
        this.rotation   = 0;
        this.lastFrameTime = null;
        this._updatePlayBtn();
        this.drawWaveform();
        this.drawTurntable();
        this._updateTimeDisplay();
    }

    togglePlayPause() {
        if (this.isPlaying) this.pause();
        else this.play();
    }

    _stopSource() {
        if (this.source) {
            this.source.onended = null;
            try { this.source.stop(); } catch (_) {}
            this.source.disconnect();
            this.source = null;
        }
    }

    getCurrentTime() {
        if (this.isPlaying) return Math.max(0, Math.min(this.ctx.currentTime - this.startedAt, this.duration));
        return Math.max(0, this.pausedAt);
    }

    // ── DSP controls ─────────────────────────────────────────────────────────

    setVolume(val) { this.gainNode.gain.value = val; }

    setEQ(band, db) {
        ({ low: this.lowFilter, mid: this.midFilter, high: this.highFilter }[band] || {}).gain &&
        (({ low: this.lowFilter, mid: this.midFilter, high: this.highFilter }[band]).gain.value = db);
    }

    // ── Animation loop ───────────────────────────────────────────────────────

    _animationLoop() {
        if (!this.isPlaying && !this._scratchActive) return;

        const now = performance.now();
        if (this.lastFrameTime !== null && this.isPlaying) {
            const dt = now - this.lastFrameTime;
            this.rotation = (this.rotation + RAD_PER_MS * dt) % (Math.PI * 2);
        }
        this.lastFrameTime = now;

        this._updateTimeDisplay();
        this.drawWaveform();
        this.drawTurntable();
        requestAnimationFrame(() => this._animationLoop());
    }

    // ── Turntable drawing ─────────────────────────────────────────────────────

    drawTurntable() {
        const canvas = document.getElementById(`turntable-${this.id}`);
        if (!canvas) return;
        const ctx  = canvas.getContext('2d');
        const W = canvas.width, H = canvas.height;
        const cx = W / 2, cy = H / 2;
        const R  = W / 2 - 2;

        ctx.clearRect(0, 0, W, H);

        const accent = this.id === 'A' ? '#00f5ff' : '#ff0080';

        // ── Rotating part ──────────────────────────────────────────────────
        ctx.save();
        ctx.translate(cx, cy);
        ctx.rotate(this.rotation);

        // Black vinyl base
        ctx.beginPath();
        ctx.arc(0, 0, R, 0, Math.PI * 2);
        ctx.fillStyle = '#0e0e0e';
        ctx.fill();

        // Outer ring shine
        ctx.beginPath();
        ctx.arc(0, 0, R, 0, Math.PI * 2);
        ctx.strokeStyle = '#2a2a2a';
        ctx.lineWidth = 2;
        ctx.stroke();

        // Grooves (subtle concentric circles)
        for (let r = 20; r <= R - 5; r += 4) {
            ctx.beginPath();
            ctx.arc(0, 0, r, 0, Math.PI * 2);
            ctx.strokeStyle = 'rgba(255,255,255,0.035)';
            ctx.lineWidth = 1;
            ctx.stroke();
        }

        // Playback position indicator ring (glows on the current groove)
        if (this.duration > 0) {
            const progress   = Math.min(this.getCurrentTime() / this.duration, 1);
            const grooveOuter = R - 5;
            const grooveInner = 22;
            const grooveR    = grooveOuter - progress * (grooveOuter - grooveInner);
            ctx.beginPath();
            ctx.arc(0, 0, grooveR, 0, Math.PI * 2);
            ctx.strokeStyle = accent;
            ctx.lineWidth   = 1.5;
            ctx.globalAlpha = 0.5;
            ctx.stroke();
            ctx.globalAlpha = 1;
        }

        // Center label disc
        const grad = ctx.createRadialGradient(0, 0, 0, 0, 0, 20);
        grad.addColorStop(0, accent + 'cc');
        grad.addColorStop(1, accent + '55');
        ctx.beginPath();
        ctx.arc(0, 0, 20, 0, Math.PI * 2);
        ctx.fillStyle = grad;
        ctx.fill();

        // Spindle hole
        ctx.beginPath();
        ctx.arc(0, 0, 3, 0, Math.PI * 2);
        ctx.fillStyle = '#111';
        ctx.fill();

        ctx.restore();

        // ── Static tonearm (not rotated) ───────────────────────────────────
        // Pivot at top-right; needle tip tracks progress inner→outer
        const pivotX = cx + R * 0.68;
        const pivotY = cy - R * 0.68;
        const armLen = R * 0.82;

        const progress = this.duration > 0 ? Math.min(this.getCurrentTime() / this.duration, 1) : 0;
        // Arm angle: swings from ~200° (start, outer groove) to ~220° (end, inner groove)
        const aStart = (200 * Math.PI) / 180;
        const aEnd   = (222 * Math.PI) / 180;
        const armAngle = aStart + progress * (aEnd - aStart);

        const tipX = pivotX + Math.cos(armAngle) * armLen;
        const tipY = pivotY + Math.sin(armAngle) * armLen;

        // Arm shadow
        ctx.beginPath();
        ctx.moveTo(pivotX, pivotY);
        ctx.lineTo(tipX, tipY);
        ctx.strokeStyle = 'rgba(0,0,0,0.6)';
        ctx.lineWidth = 5;
        ctx.lineCap = 'round';
        ctx.stroke();

        // Arm body
        ctx.beginPath();
        ctx.moveTo(pivotX, pivotY);
        ctx.lineTo(tipX, tipY);
        ctx.strokeStyle = '#999';
        ctx.lineWidth = 2;
        ctx.stroke();

        // Pivot cap
        ctx.beginPath();
        ctx.arc(pivotX, pivotY, 5, 0, Math.PI * 2);
        ctx.fillStyle = '#bbb';
        ctx.fill();

        // Needle tip dot (glows with deck color)
        ctx.beginPath();
        ctx.arc(tipX, tipY, 3, 0, Math.PI * 2);
        ctx.fillStyle = accent;
        ctx.shadowColor = accent;
        ctx.shadowBlur  = 6;
        ctx.fill();
        ctx.shadowBlur  = 0;
    }

    // ── Scratch audio ─────────────────────────────────────────────────────────

    _playScratchChunk(rate) {
        // Stop previous chunk
        if (this._scratchSource) {
            try { this._scratchSource.stop(); } catch (_) {}
            this._scratchSource.disconnect();
            this._scratchSource = null;
        }

        if (!this.buffer || Math.abs(rate) < 0.04) return;  // 無音 (ほぼ静止)

        const sr        = this.buffer.sampleRate;
        const channels  = this.buffer.numberOfChannels;
        const absRate   = Math.min(Math.abs(rate), 4.0);
        const isBack    = rate < 0;
        const chunkLen  = Math.floor(0.12 * sr);  // 0.12秒チャンク

        // 現在位置周辺のサンプル範囲を決定
        const posSample = Math.floor(this.pausedAt * sr);
        const startSample = isBack
            ? Math.max(0, posSample - chunkLen)   // 後退: 現在位置より前を逆再生
            : posSample;                           // 前進: 現在位置から再生
        const actualLen = Math.min(chunkLen, this.buffer.length - startSample);
        if (actualLen <= 0) return;

        // チャンクバッファを生成
        const chunk = this.ctx.createBuffer(channels, actualLen, sr);
        for (let ch = 0; ch < channels; ch++) {
            const src = this.buffer.getChannelData(ch);
            const dst = chunk.getChannelData(ch);
            if (isBack) {
                // 逆順コピー → キュキュ音
                for (let i = 0; i < actualLen; i++) {
                    dst[i] = src[startSample + actualLen - 1 - i];
                }
            } else {
                dst.set(src.subarray(startSample, startSample + actualLen));
            }
        }

        this._scratchSource = this.ctx.createBufferSource();
        this._scratchSource.buffer = chunk;
        this._scratchSource.playbackRate.value = absRate;
        this._scratchSource.connect(this._scratchGain);
        this._scratchSource.start(0);
        // チャンク再生時間 + 少し余裕で自動停止
        this._scratchSource.stop(this.ctx.currentTime + (actualLen / sr) / absRate + 0.05);
    }

    _stopScratchAudio() {
        if (this._scratchSource) {
            try { this._scratchSource.stop(); } catch (_) {}
            this._scratchSource.disconnect();
            this._scratchSource = null;
        }
        this._scratchRate = 0;
    }

    // ── Scratch ───────────────────────────────────────────────────────────────

    initScratch(canvas) {
        // Incremental angle tracking: use previous angle each frame so that
        // - forward rotation  → position advances
        // - backward rotation → position rewinds (no 180° flip artefact)
        let lastAngle = 0;

        const getAngle = (e) => {
            const r  = canvas.getBoundingClientRect();
            const dx = e.clientX - r.left  - r.width  / 2;
            const dy = e.clientY - r.top   - r.height / 2;
            return Math.atan2(dy, dx);
        };

        canvas.addEventListener('mousedown', (e) => {
            if (!this.buffer) return;
            e.preventDefault();
            this._scratchActive      = true;
            this._scratchWasPlaying  = this.isPlaying;
            lastAngle = getAngle(e);
            this._scratchLastFrameTime = performance.now();
            this._scratchLastAudioTime = 0;

            if (this.isPlaying) {
                this.pausedAt = this.getCurrentTime();
                this._stopSource();
                this.isPlaying = false;
                this.lastFrameTime = null;
                this._updatePlayBtn();
            }
            this._animationLoop();
        });

        window.addEventListener('mousemove', (e) => {
            if (!this._scratchActive) return;
            const now      = performance.now();
            const curAngle = getAngle(e);

            // インクリメンタル角度差分 ([-π, π] に正規化)
            let delta = curAngle - lastAngle;
            if (delta >  Math.PI) delta -= 2 * Math.PI;
            if (delta < -Math.PI) delta += 2 * Math.PI;
            lastAngle = curAngle;

            // 角速度 → 再生レートに変換 (1回転/1.8s = 正常速)
            const dt = now - this._scratchLastFrameTime;
            this._scratchLastFrameTime = now;
            if (dt > 0 && dt < 150) {
                // rad/ms → 再生レート: rate = (dRad/dt_ms) * 1800 / (2π)
                this._scratchRate = (delta / dt) * 1800 / (2 * Math.PI);
            }

            // 1回転(2π) ≈ 1.8秒 → シーク量
            const seekDelta = (delta / (2 * Math.PI)) * 1.8;
            this.pausedAt = Math.max(0, Math.min(this.pausedAt + seekDelta, this.duration));

            // ~100ms ごとにスクラッチ音チャンクをトリガー
            if (now - this._scratchLastAudioTime > 100) {
                this._playScratchChunk(this._scratchRate);
                this._scratchLastAudioTime = now;
            }

            // ビジュアル更新
            this.rotation = (this.rotation + delta + Math.PI * 2) % (Math.PI * 2);
            this.drawTurntable();
            this.drawWaveform();
            this._updateTimeDisplay();
        });

        window.addEventListener('mouseup', () => {
            if (!this._scratchActive) return;
            this._scratchActive = false;
            this._stopScratchAudio();
            if (this._scratchWasPlaying && this.buffer) {
                this.play();
            } else {
                this.lastFrameTime = null;
                this.drawTurntable();
            }
        });
    }

    // ── Waveform drawing ─────────────────────────────────────────────────────

    drawWaveform() {
        const canvas = document.getElementById(`waveform-${this.id}`);
        if (!canvas) return;
        const ctx2 = canvas.getContext('2d');
        const W = canvas.width, H = canvas.height;

        ctx2.fillStyle = '#111';
        ctx2.fillRect(0, 0, W, H);

        if (!this.waveformData) return;

        const colorLit = this.id === 'A' ? '#00f5ff' : '#ff0080';
        const colorDim = this.id === 'A' ? '#003d40' : '#400020';
        const progress = this.duration > 0 ? Math.min(this.getCurrentTime() / this.duration, 1) : 0;
        const playedPx = Math.floor(progress * W);

        for (let x = 0; x < W; x++) {
            const val  = this.waveformData[Math.floor(x * this.waveformData.length / W)] || 0;
            const barH = Math.max(1, val * H * 0.85);
            ctx2.fillStyle = x < playedPx ? colorLit : colorDim;
            ctx2.fillRect(x, (H - barH) / 2, 1, barH);
        }

        if (playedPx > 0 && playedPx < W) {
            ctx2.fillStyle = 'rgba(255,255,255,0.65)';
            ctx2.fillRect(playedPx, 0, 2, H);
        }
    }

    // ── UI helpers ────────────────────────────────────────────────────────────

    _updatePlayBtn() {
        const btn = document.getElementById(`play-${this.id}`);
        if (btn) btn.textContent = this.isPlaying ? '⏸' : '▶';
    }

    _updateTimeDisplay() {
        const el = document.getElementById(`time-${this.id}`);
        if (el) el.textContent = `${formatTime(this.getCurrentTime())} / ${formatTime(this.duration)}`;
    }

    setLoadingState(msg) {
        const loadEl  = document.getElementById(`loading-${this.id}`);
        const statEl  = document.getElementById(`status-${this.id}`);
        const errEl   = document.getElementById(`error-${this.id}`);
        const ctrlEl  = document.getElementById(`controls-${this.id}`);
        if (loadEl)  { loadEl.classList.add('active'); loadEl.style.display = 'flex'; }
        if (statEl)  statEl.textContent = msg || '読み込み中...';
        if (errEl)   errEl.style.display = 'none';
        if (ctrlEl)  ctrlEl.classList.add('disabled');
    }

    setReadyState() {
        const loadEl = document.getElementById(`loading-${this.id}`);
        const errEl  = document.getElementById(`error-${this.id}`);
        const ctrlEl = document.getElementById(`controls-${this.id}`);
        if (loadEl)  { loadEl.classList.remove('active'); loadEl.style.display = 'none'; }
        if (errEl)   errEl.style.display = 'none';
        if (ctrlEl)  ctrlEl.classList.remove('disabled');
    }

    setErrorState(msg) {
        const loadEl   = document.getElementById(`loading-${this.id}`);
        const errEl    = document.getElementById(`error-${this.id}`);
        const errMsgEl = document.getElementById(`error-msg-${this.id}`);
        const ctrlEl   = document.getElementById(`controls-${this.id}`);
        if (loadEl)   { loadEl.classList.remove('active'); loadEl.style.display = 'none'; }
        if (errEl)    errEl.style.display = 'block';
        if (errMsgEl) errMsgEl.textContent = '⚠ ' + (msg || 'エラー');
        if (ctrlEl)   ctrlEl.classList.add('disabled');
    }

    setIdleState() {
        const loadEl = document.getElementById(`loading-${this.id}`);
        const errEl  = document.getElementById(`error-${this.id}`);
        const ctrlEl = document.getElementById(`controls-${this.id}`);
        if (loadEl)  { loadEl.classList.remove('active'); loadEl.style.display = 'none'; }
        if (errEl)   errEl.style.display = 'none';
        if (ctrlEl)  ctrlEl.classList.add('disabled');
    }
}

// ══════════════════════════════════════════════════════════════════════════════
// Sampler
// ══════════════════════════════════════════════════════════════════════════════
class Sampler {
    constructor(ctx) {
        this.ctx  = ctx;
        this.pads = Array.from({ length: 16 }, (_, i) => ({
            buffer:    null,
            color:     PAD_COLORS[i],
            source:    null,
            isPlaying: false,
            label:     '',
        }));
    }

    trigger(padIdx) {
        const pad = this.pads[padIdx];
        if (!pad.buffer) return;

        // Retrigger: stop existing instance first
        if (pad.source) {
            pad.source.onended = null;
            try { pad.source.stop(); } catch (_) {}
            pad.source.disconnect();
            pad.source = null;
        }

        pad.isPlaying = true;
        pad.source    = this.ctx.createBufferSource();
        pad.source.buffer = pad.buffer;
        pad.source.connect(this.ctx.destination);
        pad.source.start(0);

        pad.source.onended = () => {
            pad.isPlaying = false;
            pad.source    = null;
            this.updatePadUI(padIdx);
        };

        this.updatePadUI(padIdx);
    }

    recordFromDeck(padIdx, deck, sampleLen) {
        if (!deck || !deck.buffer) return;

        const sr       = deck.buffer.sampleRate;
        const channels = deck.buffer.numberOfChannels;
        const start    = Math.floor(deck.getCurrentTime() * sr);
        const length   = Math.min(Math.floor(sampleLen * sr), deck.buffer.length - start);
        if (length <= 0) return;

        const slice = new AudioBuffer({ numberOfChannels: channels, length, sampleRate: sr });
        for (let ch = 0; ch < channels; ch++) {
            slice.getChannelData(ch).set(deck.buffer.getChannelData(ch).subarray(start, start + length));
        }

        const pad = this.pads[padIdx];

        // Stop any playing instance
        if (pad.source) {
            pad.source.onended = null;
            try { pad.source.stop(); } catch (_) {}
            pad.source.disconnect();
            pad.source    = null;
            pad.isPlaying = false;
        }

        pad.buffer = slice;
        pad.label  = (deck.title || `DECK ${deck.id}`).slice(0, 10);

        // White flash to signal recording
        const el = document.getElementById(`pad-${padIdx}`);
        if (el) {
            el.style.outline = '2px solid #fff';
            setTimeout(() => { el.style.outline = ''; this.updatePadUI(padIdx); }, 180);
        }

        this.updatePadUI(padIdx);
    }

    updatePadUI(padIdx) {
        const pad = this.pads[padIdx];
        const el  = document.getElementById(`pad-${padIdx}`);
        if (!el) return;

        el.className = 'pad';

        if (pad.isPlaying) {
            el.classList.add('playing');
            el.style.setProperty('--pad-color', pad.color);
            el.style.background  = pad.color + '28';
            el.style.borderColor = pad.color;
        } else if (pad.buffer) {
            el.classList.add('loaded');
            el.style.setProperty('--pad-color', pad.color);
            el.style.background  = pad.color + '18';
            el.style.borderColor = pad.color + 'aa';
        } else {
            el.classList.add('empty');
            el.style.removeProperty('--pad-color');
            el.style.background  = '';
            el.style.borderColor = '';
        }

        const lbl = el.querySelector('.pad-label');
        if (lbl) lbl.textContent = pad.buffer ? pad.label : '';
    }
}

// ══════════════════════════════════════════════════════════════════════════════
// Crossfader (equal-power)
// ══════════════════════════════════════════════════════════════════════════════
function applyCrossfade(value) {
    // value: 0 = full A, 1 = full B
    if (decks['A']) decks['A'].crossGain.gain.value = Math.cos(value * Math.PI / 2);
    if (decks['B']) decks['B'].crossGain.gain.value = Math.cos((1 - value) * Math.PI / 2);
}

// ══════════════════════════════════════════════════════════════════════════════
// Track loading
// ══════════════════════════════════════════════════════════════════════════════
async function loadTrackFromUrl(deckId, url) {
    if (!url || !url.startsWith('http')) return;
    ensureAudioContext();

    const deck = decks[deckId];
    deck.currentUrl = url;
    deck.stop();
    deck.buffer = null;
    deck.waveformData = null;
    deck.drawWaveform();
    deck.drawTurntable();
    document.getElementById(`title-${deckId}`).textContent = '読み込み中...';
    document.getElementById(`time-${deckId}`).textContent  = '0:00 / 0:00';
    deck.setLoadingState('YouTube URL を解析中...');

    let trackId;
    try {
        const resp = await fetch('/api/load', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ url }),
        });
        if (!resp.ok) throw new Error(`サーバーエラー: ${resp.status}`);
        trackId = (await resp.json()).track_id;
        deck.trackId = trackId;
    } catch (err) {
        deck.setErrorState(err.message);
        return;
    }

    await pollUntilReady(deckId, trackId);
}

async function pollUntilReady(deckId, trackId) {
    const deck = decks[deckId];
    for (let i = 0; i < 40; i++) {
        await sleep(1500);
        if (deck.trackId !== trackId) return;

        let info;
        try {
            const r = await fetch(`/api/track/${trackId}`);
            if (!r.ok) throw new Error('Track not found');
            info = await r.json();
        } catch (err) {
            deck.setErrorState(err.message);
            return;
        }

        if (info.status === 'ready') {
            deck.setLoadingState('音声データを取得中...');
            await fetchAndDecode(deckId, trackId, info);
            return;
        }
        if (info.status === 'error') {
            deck.setErrorState(info.error || 'ダウンロード失敗');
            return;
        }
        if (i >= 3) deck.setLoadingState(`解析中... (${Math.round((i + 1) * 1.5)}秒)`);
    }
    deck.setErrorState('タイムアウト — もう一度お試しください');
}

async function fetchAndDecode(deckId, trackId, info) {
    const deck = decks[deckId];
    try {
        const resp = await fetch(`/api/audio/${trackId}`);
        if (!resp.ok) throw new Error(`音声取得失敗: ${resp.status}`);

        deck.setLoadingState('デコード中...');
        const arrayBuffer = await resp.arrayBuffer();

        let audioBuffer;
        try {
            audioBuffer = await audioCtx.decodeAudioData(arrayBuffer);
        } catch (_) {
            throw new Error('音声フォーマットのデコードに失敗しました');
        }

        deck.buffer       = audioBuffer;
        deck.title        = info.title || 'Unknown';
        deck.duration     = audioBuffer.duration;
        deck.waveformData = extractWaveformData(audioBuffer);
        deck.pausedAt     = 0;
        deck.isPlaying    = false;

        document.getElementById(`title-${deckId}`).textContent = deck.title;
        deck._updatePlayBtn();
        deck._updateTimeDisplay();
        deck.drawWaveform();
        deck.drawTurntable();
        deck.setReadyState();

        // Persist to history
        if (deck.currentUrl) saveToHistory(deck.currentUrl, deck.title);

    } catch (err) {
        deck.setErrorState(err.message);
    }
}

// ══════════════════════════════════════════════════════════════════════════════
// YouTube search
// ══════════════════════════════════════════════════════════════════════════════
async function searchYoutube(deckId) {
    const query = document.getElementById(`search-${deckId}`).value.trim();
    if (!query) return;

    const resultsEl = document.getElementById(`results-${deckId}`);
    resultsEl.innerHTML = '<div class="result-item searching"><span>検索中...</span></div>';
    resultsEl.style.display = 'block';

    try {
        const resp = await fetch(`/api/search?q=${encodeURIComponent(query)}`);
        if (!resp.ok) throw new Error(`サーバーエラー: ${resp.status}`);
        const { results, error } = await resp.json();

        if (!results?.length) {
            resultsEl.innerHTML = `<div class="result-item searching"><span>${error ? 'エラー: ' + error : '結果なし'}</span></div>`;
            return;
        }

        resultsEl.innerHTML = '';
        results.forEach(r => {
            const div = document.createElement('div');
            div.className = 'result-item';
            div.innerHTML = `<span class="result-title">${escapeHtml(r.title)}</span><span class="result-duration">${formatTime(r.duration)}</span>`;
            div.addEventListener('click', () => {
                document.getElementById(`url-${deckId}`).value = r.url;
                resultsEl.style.display = 'none';
                loadTrackFromUrl(deckId, r.url);
            });
            resultsEl.appendChild(div);
        });
    } catch (err) {
        resultsEl.innerHTML = `<div class="result-item searching"><span>検索失敗: ${escapeHtml(err.message)}</span></div>`;
    }
}

// ══════════════════════════════════════════════════════════════════════════════
// Sampler pad grid builder
// ══════════════════════════════════════════════════════════════════════════════
function buildSamplerGrid() {
    const grid = document.getElementById('sampler-grid');
    if (!grid) return;
    for (let i = 0; i < 16; i++) {
        const pad = document.createElement('div');
        pad.className    = 'pad empty';
        pad.id           = `pad-${i}`;
        pad.dataset.padIdx = i;
        pad.innerHTML    = `<span class="pad-key">${PAD_LABELS[i]}</span><span class="pad-label"></span>`;
        pad.addEventListener('mousedown', (e) => {
            e.preventDefault();
            ensureAudioContext();
            if (e.shiftKey) {
                sampler.recordFromDeck(i, decks[samplerRecordSrc], parseFloat(document.getElementById('sampler-len').value));
            } else {
                sampler.trigger(i);
            }
        });
        grid.appendChild(pad);
    }
}

// ══════════════════════════════════════════════════════════════════════════════
// DOM wiring
// ══════════════════════════════════════════════════════════════════════════════
document.addEventListener('DOMContentLoaded', () => {

    // ── Build sampler grid ────────────────────────────────────────────────
    buildSamplerGrid();

    // ── Draw placeholder turntables ───────────────────────────────────────
    ['A', 'B'].forEach(id => {
        const canvas = document.getElementById(`turntable-${id}`);
        if (!canvas) return;
        const ctx2 = canvas.getContext('2d');
        const cx = 80, cy = 80, R = 78;
        const accent = id === 'A' ? '#00f5ff' : '#ff0080';

        // Vinyl
        ctx2.beginPath(); ctx2.arc(cx, cy, R, 0, Math.PI * 2);
        ctx2.fillStyle = '#0e0e0e'; ctx2.fill();
        ctx2.strokeStyle = '#2a2a2a'; ctx2.lineWidth = 2; ctx2.stroke();
        // Grooves
        for (let r = 20; r <= R - 5; r += 4) {
            ctx2.beginPath(); ctx2.arc(cx, cy, r, 0, Math.PI * 2);
            ctx2.strokeStyle = 'rgba(255,255,255,0.035)'; ctx2.lineWidth = 1; ctx2.stroke();
        }
        // Center label
        ctx2.beginPath(); ctx2.arc(cx, cy, 20, 0, Math.PI * 2);
        ctx2.fillStyle = accent + '88'; ctx2.fill();
        // Spindle
        ctx2.beginPath(); ctx2.arc(cx, cy, 3, 0, Math.PI * 2);
        ctx2.fillStyle = '#111'; ctx2.fill();

        // Init controls disabled state
        document.getElementById(`controls-${id}`)?.classList.add('disabled');
        const loadingEl = document.getElementById(`loading-${id}`);
        if (loadingEl) loadingEl.style.display = 'none';

        // Resize waveform canvas
        const wfc = document.getElementById(`waveform-${id}`);
        if (wfc) {
            wfc.width = wfc.offsetWidth || 400;
            const c2 = wfc.getContext('2d');
            c2.fillStyle = '#111';
            c2.fillRect(0, 0, wfc.width, wfc.height);
        }
    });

    // ── Per-deck bindings ─────────────────────────────────────────────────
    ['A', 'B'].forEach(id => {

        // Play / Pause
        document.getElementById(`play-${id}`).addEventListener('click', () => {
            ensureAudioContext();
            decks[id]?.togglePlayPause();
        });

        // Stop
        document.getElementById(`stop-${id}`).addEventListener('click', () => {
            ensureAudioContext();
            decks[id]?.stop();
        });

        // Load URL button
        document.getElementById(`load-${id}`).addEventListener('click', () => {
            const url = document.getElementById(`url-${id}`).value.trim();
            if (url) loadTrackFromUrl(id, url);
        });

        // URL input: show history on focus, load on Enter, close on Escape
        document.getElementById(`url-${id}`).addEventListener('focus', () => {
            renderHistoryDropdown(id);
        });
        document.getElementById(`url-${id}`).addEventListener('keydown', e => {
            if (e.key === 'Enter') {
                const url = e.target.value.trim();
                document.getElementById(`history-${id}`).style.display = 'none';
                if (url) loadTrackFromUrl(id, url);
            }
            if (e.key === 'Escape') {
                document.getElementById(`history-${id}`).style.display = 'none';
            }
        });

        // Search
        document.getElementById(`search-btn-${id}`).addEventListener('click', () => searchYoutube(id));
        document.getElementById(`search-${id}`).addEventListener('keydown', e => {
            if (e.key === 'Enter') searchYoutube(id);
        });

        // Volume
        document.getElementById(`vol-${id}`).addEventListener('input', e => {
            document.getElementById(`vol-val-${id}`).textContent = `${e.target.value}%`;
            ensureAudioContext();
            decks[id]?.setVolume(e.target.value / 100);
        });

        // EQ
        ['low', 'mid', 'high'].forEach(band => {
            document.getElementById(`${band}-${id}`).addEventListener('input', e => {
                const v = parseFloat(e.target.value);
                document.getElementById(`${band}-val-${id}`).textContent = `${v > 0 ? '+' : ''}${v}dB`;
                ensureAudioContext();
                decks[id]?.setEQ(band, v);
            });
        });

        // Click waveform → seek
        const wfc = document.getElementById(`waveform-${id}`);
        if (wfc) {
            wfc.addEventListener('click', e => {
                ensureAudioContext();
                const deck = decks[id];
                if (!deck?.buffer) return;
                const ratio = (e.clientX - wfc.getBoundingClientRect().left) / wfc.offsetWidth;
                const wasPlaying = deck.isPlaying;
                deck.stop();
                deck.pausedAt = ratio * deck.duration;
                if (wasPlaying) deck.play();
                else { deck.drawWaveform(); deck.drawTurntable(); deck._updateTimeDisplay(); }
            });
        }

        // Turntable scratch (lazy init — needs AudioContext to exist first)
        const ttCanvas = document.getElementById(`turntable-${id}`);
        if (ttCanvas) {
            ttCanvas.addEventListener('mousedown', () => {
                ensureAudioContext();
                const deck = decks[id];
                if (deck && !deck._scratchInitialized) {
                    deck._scratchInitialized = true;
                    deck.initScratch(ttCanvas);
                }
            }, { capture: true });
        }

        // Close search/history dropdowns on outside click
        document.addEventListener('click', e => {
            const res      = document.getElementById(`results-${id}`);
            const sInput   = document.getElementById(`search-${id}`);
            const sBtn     = document.getElementById(`search-btn-${id}`);
            if (!res.contains(e.target) && e.target !== sInput && e.target !== sBtn) {
                res.style.display = 'none';
            }
            const hist     = document.getElementById(`history-${id}`);
            const urlInput = document.getElementById(`url-${id}`);
            const loadBtn  = document.getElementById(`load-${id}`);
            if (hist && !hist.contains(e.target) && e.target !== urlInput && e.target !== loadBtn) {
                hist.style.display = 'none';
            }
        });
    });

    // ── Crossfader ────────────────────────────────────────────────────────
    document.getElementById('crossfader').addEventListener('input', e => {
        applyCrossfade(e.target.value / 100);
    });

    // ── Sampler source toggle ─────────────────────────────────────────────
    document.getElementById('sampler-src-A').addEventListener('click', () => {
        samplerRecordSrc = 'A';
        document.getElementById('sampler-src-A').classList.add('active');
        document.getElementById('sampler-src-B').classList.remove('active');
    });
    document.getElementById('sampler-src-B').addEventListener('click', () => {
        samplerRecordSrc = 'B';
        document.getElementById('sampler-src-B').classList.add('active');
        document.getElementById('sampler-src-A').classList.remove('active');
    });

    // ── Keyboard shortcuts for sampler pads ──────────────────────────────
    document.addEventListener('keydown', e => {
        // Don't steal keys from inputs
        const tag = document.activeElement?.tagName;
        if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return;

        const idx = PAD_KEYS.indexOf(e.key.toLowerCase());
        if (idx === -1) return;

        e.preventDefault();
        ensureAudioContext();

        if (e.shiftKey) {
            sampler.recordFromDeck(idx, decks[samplerRecordSrc], parseFloat(document.getElementById('sampler-len').value));
        } else {
            sampler.trigger(idx);
        }
    });

    // ── Canvas resize on window resize ────────────────────────────────────
    window.addEventListener('resize', () => {
        ['A', 'B'].forEach(id => {
            const wfc = document.getElementById(`waveform-${id}`);
            if (!wfc) return;
            const newW = wfc.offsetWidth;
            if (newW && newW !== wfc.width) {
                wfc.width = newW;
                decks[id]?.drawWaveform();
            }
        });
    });
});
