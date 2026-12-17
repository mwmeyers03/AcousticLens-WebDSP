/**
 * @file app.js
 * @module AcousticLens
 * @description
 *   Web Audio API graph construction, HTML5 Canvas rendering, and UI wiring
 *   for the AcousticLens real-time DSP studio.
 *
 *   Audio signal path (configurable via pipeline editor):
 *     Source (mic or file)
 *       └→ [User-defined pipeline blocks]
 *             └→ masterAnalyser  ─→  Web Audio destination (speakers)
 *                     ↓
 *                 recorderDest  (optional, MediaRecorder taps here)
 *
 *   Processing chain per animation frame:
 *     masterAnalyser.getFloatTimeDomainData()
 *       → Hamming window → FFT → |X[k]|_dBFS
 *         → spectrogram column render
 *         → interpolated peak, RMS and spectral amplitude display
 *
 *   Exploratory digital measurements. No acoustic calibration.
 */

'use strict';

// ─── Constants ─────────────────────────────────────────────────────────────────

/** FFT / AnalyserNode buffer length (power of 2). */
const FFT_SIZE = 2048;
/** Spectrogram dBFS display floor. */
const MIN_DB   = -120;
/** Spectrogram dBFS display ceiling. */
const MAX_DB   = 0;
/** Upper frequency bound for the Nyquist check (ISO 226:2023). */
const F_MAX_HZ = 20000;

// ─── Module State ──────────────────────────────────────────────────────────────

let audioCtx        = null;   // AudioContext
let masterAnalyser  = null;   // AnalyserNode (post-pipeline tap point)
let sourceNode      = null;   // MediaStreamAudioSourceNode | AudioBufferSourceNode
let mediaStream     = null;   // getUserMedia stream
let audioBuffer     = null;   // Decoded AudioBuffer for file playback
let animFrameId     = null;   // requestAnimationFrame handle
let isRunning       = false;  // Whether the processFrame loop is active

// FIR convolver — loaded by the FIR designer; inserted when a FIR block exists
let firBuffer = null;
let lastSpectrum = null;
let playback = null;

// Pipeline audio nodes — map of block id → AudioNode
let pipelineNodes   = new Map();
// Current pipeline graph spec
let currentPipeline = null;

// Recording state
let mediaRecorder   = null;
let recorderChunks  = [];
let recorderDest    = null;   // MediaStreamDestinationNode

// Pre-computed window
let hammingWin      = null;
let hammingCG       = 1.0;


// FIR designer state
let firMagnitude    = null;    // Float64Array[N/2+1]
let isDrawing       = false;
let firLogRatio     = Math.log(44100 / 2 / 20);
let firFMax         = 44100 / 2;
const FIR_F_MIN     = 20;

// Canvas references
let spectroCanvas   = null;
let spectroCtx2d    = null;
let spectroImgData  = null;
let firCanvas       = null;
let firCtx2d        = null;

// Pipeline editor & visualizer instances
let pipelineEditor  = null;
let visualizer      = null;

// ─── 1. Audio Context & Graph ──────────────────────────────────────────────────

/**
 * Creates and configures the AudioContext, masterAnalyser, and FIR convolver.
 * Must be called from a user-gesture handler to satisfy the W3C Autoplay Policy.
 */
function initAudioContext() {
    const AudioCtxCtor = window.AudioContext || window.webkitAudioContext;
    if (!AudioCtxCtor) throw new Error('Web Audio API is not supported in this browser.');

    audioCtx = new AudioCtxCtor();
    const fs = audioCtx.sampleRate;

    if (fs < 2 * F_MAX_HZ) {
        audioCtx.close();
        audioCtx = null;
        throw new Error(
            `Nyquist violation: fs=${fs} Hz < 2·f_max=${2 * F_MAX_HZ} Hz.`
        );
    }
    console.info(`[AcousticLens] AudioContext ready. fs=${fs} Hz ✓`);

    // Update UI
    const elFs = document.getElementById('sample-rate-value');
    if (elFs) elFs.textContent = `${fs.toLocaleString()} Hz`;

    // Pre-compute window
    hammingWin      = DSPCore.hammingWindow(FFT_SIZE);
    hammingCG       = DSPCore.windowCoherentGain(hammingWin);


    // Preserve frequency in Hz when the device differs from the preview rate.
    if (firMagnitude && fs !== 44100) {
        const original = firMagnitude;
        firMagnitude = original.map((_,k) => original[Math.min(original.length - 1, Math.round(k * fs / 44100))]);
    }
    firFMax     = fs / 2;
    firLogRatio = Math.log(firFMax / FIR_F_MIN);

    // Master analyser (always at the end of the pipeline)
    masterAnalyser                      = audioCtx.createAnalyser();
    masterAnalyser.fftSize              = FFT_SIZE;
    masterAnalyser.smoothingTimeConstant = 0;
    playback = audioCtx.createGain();
    playback.connect(audioCtx.destination);
    masterAnalyser.connect(playback);

    // Honor any drawing made before browser audio activation.
    applyFIRFilter();
    _drawFIRCurve();

    // Wire visualizer to the master analyser
    if (visualizer) visualizer.setAnalyser(masterAnalyser);

    // Rebuild the pipeline audio graph with the current spec
    if (currentPipeline) _buildAudioGraph(currentPipeline);
}

/**
 * Connects sourceNode to the pipeline and starts the animation frame loop.
 * @param {AudioNode} src - MediaStreamAudioSourceNode or AudioBufferSourceNode.
 */
function _connectSource(src) {
    sourceNode = src;
    if (currentPipeline) _buildAudioGraph(currentPipeline);
    if (!isRunning) {
        isRunning = true;
        processFrame();
    }
    if (visualizer && !visualizer._running) visualizer.start();
}

/**
 * Disconnects the current source node without tearing down the AudioContext.
 */
function _disconnectSource() {
    isRunning = false;
    drawScope?.();
    if (animFrameId !== null) {
        cancelAnimationFrame(animFrameId);
        animFrameId = null;
    }
    if (sourceNode) {
        try { sourceNode.disconnect(); } catch (_) {}
        sourceNode = null;
    }
}

// ─── 2. Pipeline Audio Graph Builder ──────────────────────────────────────────

/**
 * Rebuilds the Web Audio API graph from a pipeline graph spec.
 * Called whenever the pipeline topology or block parameters change.
 *
 * @param {{blocks:Array, connections:Array}} spec
 */
function _buildAudioGraph(spec) {
    if (!audioCtx || !masterAnalyser) return;

    // Disconnect all existing pipeline nodes
    for (const [, node] of pipelineNodes) {
        if (node && node !== sourceNode && node !== masterAnalyser) {
            try { node.disconnect(); } catch (_) {}
        }
    }
    pipelineNodes.clear();

    // Also disconnect source from everything
    if (sourceNode) { try { sourceNode.disconnect(); } catch (_) {} }

    // Create AudioNodes for each block
    for (const block of spec.blocks) {
        const node = _createNodeForBlock(block);
        if (node) pipelineNodes.set(block.id, node);
    }

    // Connect based on connections
    for (const conn of spec.connections) {
        const fromNode = pipelineNodes.get(conn.fromId);
        const toNode   = pipelineNodes.get(conn.toId);
        if (fromNode && toNode) {
            try { fromNode.connect(toNode); } catch (e) {
                console.warn('[Pipeline] connect error:', e.message);
            }
        }
    }

    // Ensure masterAnalyser → destination (it may have been disconnected above)
    try { masterAnalyser.disconnect(); } catch (_) {}
    playback.gain.value = mediaStream && !document.getElementById('monitor').checked ? 0 : 1;
    masterAnalyser.connect(playback);
    if (recorderDest) masterAnalyser.connect(recorderDest);
}

/**
 * Creates an AudioNode for a pipeline block spec.
 * SOURCE maps to sourceNode; OUTPUT maps to masterAnalyser.
 *
 * @param {{id:number, type:string, params:Object}} block
 * @returns {AudioNode|null}
 */
function _createNodeForBlock(block) {
    const p = block.params || {};
    switch (block.type) {
        case 'SOURCE':
            return sourceNode || null;

        case 'OUTPUT':
            return masterAnalyser;

        case 'GAIN': {
            const n = audioCtx.createGain();
            n.gain.value = p.gain ?? 1.0;
            return n;
        }

        case 'LOWPASS':
        case 'HIGHPASS':
        case 'BANDPASS':
        case 'NOTCH':
        case 'ALLPASS': {
            const n  = audioCtx.createBiquadFilter();
            n.type   = block.type.toLowerCase();
            n.frequency.value = p.frequency ?? 1000;
            n.Q.value         = p.Q ?? 1;
            return n;
        }

        case 'PEAKING': {
            const n  = audioCtx.createBiquadFilter();
            n.type   = 'peaking';
            n.frequency.value = p.frequency ?? 1000;
            n.Q.value         = p.Q ?? 1;
            n.gain.value      = p.gain ?? 0;
            return n;
        }

        case 'LOWSHELF': {
            const n  = audioCtx.createBiquadFilter();
            n.type   = 'lowshelf';
            n.frequency.value = p.frequency ?? 200;
            n.gain.value      = p.gain ?? 0;
            return n;
        }

        case 'HIGHSHELF': {
            const n  = audioCtx.createBiquadFilter();
            n.type   = 'highshelf';
            n.frequency.value = p.frequency ?? 8000;
            n.gain.value      = p.gain ?? 0;
            return n;
        }

        case 'COMPRESSOR': {
            const n = audioCtx.createDynamicsCompressor();
            n.threshold.value = p.threshold ?? -24;
            n.knee.value      = p.knee ?? 30;
            n.ratio.value     = p.ratio ?? 12;
            n.attack.value    = p.attack ?? 0.003;
            n.release.value   = p.release ?? 0.25;
            return n;
        }

        case 'DELAY': {
            const n = audioCtx.createDelay(10.0);
            n.delayTime.value = p.delayTime ?? 0.3;
            return n;
        }

        case 'REVERB': {
            const n       = audioCtx.createConvolver();
            n.normalize   = false;
            n.buffer      = DSPCore.createReverbImpulse(
                audioCtx, p.duration ?? 2.0, p.decay ?? 0.5
            );
            return n;
        }

        case 'DISTORTION': {
            const n     = audioCtx.createWaveShaper();
            n.curve     = DSPCore.createDistortionCurve(p.amount ?? 50);
            n.oversample = '4x';
            return n;
        }

        case 'FIR': {
            const node = audioCtx.createConvolver();
            node.normalize = false;
            node.buffer = firBuffer;
            return node;
        }

        case 'STEREO_PANNER': {
            const n   = audioCtx.createStereoPanner();
            n.pan.value = p.pan ?? 0;
            return n;
        }

        default:
            console.warn('[Pipeline] Unknown block type:', block.type);
            return null;
    }
}

// ─── 3. Microphone Input ────────────────────────────────────────────────────────

async function startMicrophone() {
    mediaStream = await navigator.mediaDevices.getUserMedia({
        audio: {
            echoCancellation: false,
            noiseSuppression: false,
            autoGainControl:  false,
        },
        video: false,
    });
    if (audioCtx.state === 'suspended') await audioCtx.resume();
    stopFilePlayback();
    _connectSource(audioCtx.createMediaStreamSource(mediaStream));
    console.info('[AcousticLens] Microphone connected.');
}

function stopMicrophone() {
    _disconnectSource();
    if (mediaStream) {
        mediaStream.getTracks().forEach(t => t.stop());
        mediaStream = null;
    }
    console.info('[AcousticLens] Microphone stopped.');
}

// ─── 4. File Playback ──────────────────────────────────────────────────────────

/**
 * Decodes an audio File/Blob and stores it in audioBuffer.
 * Supports any format the browser can decode (mp3, flac, ogg, wav, aac, …)
 * with no artificial size limit — the data is processed as a single ArrayBuffer.
 *
 * @param {File} file
 * @returns {Promise<void>}
 */
async function loadAudioFile(file) {
    _setText('file-info', `Loading: ${file.name} (${(file.size / 1e6).toFixed(1)} MB)…`);
    const progress = document.getElementById('file-progress');
    if (progress) progress.style.display = 'block';

    const arrayBuffer = await file.arrayBuffer();
    if (!audioCtx) initAudioContext();
    if (audioCtx.state === 'suspended') await audioCtx.resume();

    const decoded = await audioCtx.decodeAudioData(arrayBuffer);
    if (!mediaStream) stopFilePlayback();
    audioBuffer = decoded;
    if (progress) progress.style.display = 'none';
    _setText('file-info',
        `✓ ${file.name}  ·  ${audioBuffer.numberOfChannels}ch  ·  ` +
        `${audioBuffer.sampleRate.toLocaleString()} Hz  ·  ` +
        `${audioBuffer.duration.toFixed(2)} s`
    );

    document.getElementById('btn-play-file').disabled  = false;
    document.getElementById('btn-stop-file').disabled  = true;
    console.info(`[AcousticLens] File decoded: ${file.name}`);
}

function playAudioFile() {
    if (!audioBuffer || !audioCtx) return;
    if (sourceNode) { try { sourceNode.stop(); } catch (_) {} }
    _disconnectSource();

    const bufSrc  = audioCtx.createBufferSource();
    bufSrc.buffer = audioBuffer;
    bufSrc.loop   = document.getElementById('chk-loop').checked;
    bufSrc.onended = () => {
        if (!bufSrc.loop && sourceNode === bufSrc) {
            _setStatus('■ File ended', '#8b949e');
            document.getElementById('btn-play-file').disabled  = false;
            document.getElementById('btn-stop-file').disabled  = true;
            isRunning = false;
            drawScope?.();
        }
    };
    if (audioCtx.state === "suspended") audioCtx.resume();
    bufSrc.start();
    _connectSource(bufSrc);

    document.getElementById('btn-play-file').disabled  = true;
    document.getElementById('btn-stop-file').disabled  = false;
    console.info('[AcousticLens] File playback started.');
}

function stopFilePlayback() {
    if (sourceNode) {
        try { sourceNode.stop(); } catch (_) {}
    }
    _disconnectSource();
    document.getElementById('btn-play-file').disabled  = !audioBuffer;
    document.getElementById('btn-stop-file').disabled  = true;
}

// ─── 5. Output Recording ──────────────────────────────────────────────────────

function startRecording() {
    if (!audioCtx || !masterAnalyser) {
        alert('Start audio first, then record.');
        return;
    }
    recorderChunks = [];
    recorderDest   = audioCtx.createMediaStreamDestination();
    masterAnalyser.connect(recorderDest);

    mediaRecorder = new MediaRecorder(recorderDest.stream);
    mediaRecorder.ondataavailable = (e) => {
        if (e.data.size > 0) recorderChunks.push(e.data);
    };
    mediaRecorder.start(100);

    document.getElementById('btn-record-out').disabled  = true;
    document.getElementById('btn-stop-record').disabled = false;
    document.getElementById('btn-download-rec').disabled = true;
    _setStatus('<span class="recording-dot">⏺</span> Recording…', '#f44336');
    document.getElementById('status-text').innerHTML =
        '<span class="recording-dot">⏺</span>&nbsp;Recording…';
    document.getElementById('status-text').style.color = '#f44336';
    console.info('[AcousticLens] Recording started.');
}

function stopRecording() {
    if (!mediaRecorder || mediaRecorder.state === "inactive") return;
    mediaRecorder.onstop = () => {
        document.getElementById('btn-download-rec').disabled = !recorderChunks.length;
        document.getElementById('btn-record-out').disabled = false;
        console.info(`[AcousticLens] Recording stopped. ${recorderChunks.length} chunks.`);
    };
    mediaRecorder.stop();
    if (recorderDest) {
        try { masterAnalyser.disconnect(recorderDest); } catch (_) {}
        recorderDest = null;
    }
    document.getElementById('btn-stop-record').disabled = true;
    _setStatus('■ Stopped', '#f44336');
}

function downloadRecording() {
    if (!recorderChunks.length) return;
    const mime = recorderChunks[0].type || mediaRecorder.mimeType;
    const blob = new Blob(recorderChunks, { type: mime });
    const url  = URL.createObjectURL(blob);
    const a    = document.createElement('a');
    a.href     = url;
    a.download = `acousticlens-recording-${Date.now()}-${Math.floor(Math.random() * 1e6)}.${mime.includes('webm') ? 'webm' : mime.includes('mp4') ? 'm4a' : 'ogg'}`;
    a.click();
    URL.revokeObjectURL(url);
}

// ─── 6. Main Processing Loop (spectrogram + metrics) ──────────────────────────

function processFrame() {
    if (!isRunning) return;

    const timeData = new Float32Array(FFT_SIZE);
    masterAnalyser.getFloatTimeDomainData(timeData);

    const windowed    = DSPCore.applyWindow(timeData, hammingWin);
    const re          = windowed;
    const im          = new Float64Array(FFT_SIZE);
    DSPCore.fft(re, im);
    const magnitudeDb = DSPCore.computeMagnitudeDb(re, im, hammingCG);

    _renderSpectrogramColumn(magnitudeDb);
    lastSpectrum = magnitudeDb;
    drawScope();
    document.getElementById('save-spectrum').disabled = false;
    _updateAnalysisDisplay(magnitudeDb, timeData);

    animFrameId = requestAnimationFrame(processFrame);
}

// ─── 7. Spectrogram Rendering ──────────────────────────────────────────────────

function initSpectrogram(canvas) {
    spectroCanvas  = canvas;
    spectroCtx2d   = canvas.getContext('2d');
    spectroImgData = spectroCtx2d.createImageData(canvas.width, canvas.height);
    const data     = spectroImgData.data;
    for (let i = 3; i < data.length; i += 4) data[i] = 255;
    spectroCtx2d.putImageData(spectroImgData, 0, 0);
}

function _renderSpectrogramColumn(magnitudeDb) {
    const W    = spectroCanvas.width;
    const H    = spectroCanvas.height;
    const data = spectroImgData.data;
    const rowStride = W * 4;

    for (let row = 0; row < H; row++) {
        const rowOff = row * rowStride;
        data.copyWithin(rowOff, rowOff + 4, rowOff + rowStride);
    }

    const bands = DSPCore.displayBands(magnitudeDb, H);
    for (let row = 0; row < H; row++) {
        const db = bands[H - 1 - row];
        const { r, g, b } = DSPCore.magnitudeToColor(db, MIN_DB, MAX_DB);
        const off = (row * W + W - 1) * 4;
        data[off]     = r;
        data[off + 1] = g;
        data[off + 2] = b;
        data[off + 3] = 255;
    }

    spectroCtx2d.putImageData(spectroImgData, 0, 0);
    _drawSpectrogramAxes();
}

function _drawSpectrogramAxes() {
    const W        = spectroCanvas.width;
    const H        = spectroCanvas.height;
    const fs       = audioCtx ? audioCtx.sampleRate : 44100;
    const fNyquist = fs / 2;
    const ctx      = spectroCtx2d;

    ctx.save();
    ctx.font        = '10px monospace';
    ctx.fillStyle   = 'rgba(255,255,255,0.80)';
    ctx.strokeStyle = 'rgba(255,255,255,0.35)';
    ctx.lineWidth   = 1;

    let lastLabel = H + 20;
    for (const f of [100, 500, 1000, 2000, 5000, 10000, 20000]) {
        if (f > fNyquist) continue;
        const row = H - 1 - Math.round((f / fNyquist) * (H - 1));
        ctx.beginPath();
        if (lastLabel - row < 13) continue;
        lastLabel = row;
        ctx.moveTo(0,  row + 0.5);
        ctx.lineTo(32, row + 0.5);
        ctx.stroke();
        ctx.fillText(f >= 1000 ? `${f / 1000}k` : `${f}`, 2, row - 2);
    }

    ctx.fillStyle = 'rgba(255,255,255,0.55)';
    ctx.save();
    ctx.translate(W - 12, H / 2);
    ctx.rotate(-Math.PI / 2);
    ctx.textAlign = 'center';
    ctx.fillText('Frequency (Hz)', 0, 0);
    ctx.restore();
    ctx.restore();
}

// ─── 8. Analysis Metrics ──────────────────────────────────────────────────────

function _updateAnalysisDisplay(magnitudeDb, samples) {
    const peak = DSPCore.peakEstimate(magnitudeDb, audioCtx.sampleRate);
    let energy = 0;
    for (const x of samples) energy += x * x;
    _setText('rms-value', energy > 0 ? (10 * Math.log10(energy / samples.length)).toFixed(1) + ' dBFS' : '—');
    _setText('bin-value', peak ? peak.binDb.toFixed(1) + ' dBFS' : '—');
    _setText('peak-freq-value', peak ? peak.hz.toFixed(1) + ' Hz' : '—');
}

// ─── 9. FIR Filter Designer ────────────────────────────────────────────────────

function initFIRDesigner(canvas) {
    firCanvas = canvas;
    firCtx2d  = canvas.getContext('2d');

    const bins = (FFT_SIZE >> 1) + 1;
    firMagnitude = new Float64Array(bins).fill(1.0);

    _drawFIRCurve();

    let previous = null;
    const onPointerMove = (e) => {
        if (!isDrawing) return;
        const pos = _canvasPos(canvas, e);
        const start = previous || pos;
        const steps = Math.max(1, Math.ceil(Math.abs(pos.x - start.x) * 2));
        for (let i = 1; i <= steps; i++) {
            _paintFIRAtPos(start.x + (pos.x-start.x)*i/steps, start.y + (pos.y-start.y)*i/steps,
                           canvas.width, canvas.height);
        }
        previous = pos;
        _drawFIRCurve();
    };

    canvas.addEventListener('mousedown', (e) => { previous = null; isDrawing = true; onPointerMove(e); });
    canvas.addEventListener('mousemove', onPointerMove);
    canvas.addEventListener('mouseup',   () => { isDrawing = false; applyFIRFilter(); });
    canvas.addEventListener('mouseleave',() => { if (isDrawing) applyFIRFilter(); isDrawing = false; });

    canvas.addEventListener('touchstart', (e) => {
        e.preventDefault(); previous = null; isDrawing = true; onPointerMove(e.touches[0]);
    }, { passive: false });
    canvas.addEventListener('touchmove', (e) => {
        e.preventDefault(); onPointerMove(e.touches[0]);
    }, { passive: false });
    canvas.addEventListener('touchend', () => { isDrawing = false; applyFIRFilter(); });
}

function _paintFIRAtPos(x, y, W, H) {
    const fs   = audioCtx ? audioCtx.sampleRate : 44100;
    const bins = firMagnitude.length;
    const PAD_TOP = 14, PAD_BOT = 18;
    const drawH   = H - PAD_TOP - PAD_BOT;
    const freq     = FIR_F_MIN * Math.exp(Math.max(0, Math.min(1, x / W)) * firLogRatio);
    const binIndex = Math.round(freq * FFT_SIZE / fs);
    const gain     = Math.max(0.0, Math.min(1.0, 1.0 - (y - PAD_TOP) / drawH));
    for (let dk = -3; dk <= 3; dk++) {
        const k = binIndex + dk;
        if (k >= 0 && k < bins) firMagnitude[k] = gain;
    }
}

function _drawFIRCurve() {
    const W   = firCanvas.width;
    const H   = firCanvas.height;
    const ctx = firCtx2d;
    const fMin     = FIR_F_MIN;
    const fMax     = firFMax;
    const logRatio = firLogRatio;
    const PAD_TOP = 14, PAD_BOT = 18;
    const drawH   = H - PAD_TOP - PAD_BOT;
    const gainToY = (g) => PAD_TOP + (1.0 - Math.max(0, Math.min(1, g))) * drawH;

    ctx.clearRect(0, 0, W, H);
    ctx.fillStyle = '#0d1117';
    ctx.fillRect(0, 0, W, H);

    ctx.strokeStyle = '#1e2a3a';
    ctx.lineWidth   = 1;
    ctx.font        = '9px monospace';
    ctx.fillStyle   = '#3a5070';

    for (const f of [50, 100, 200, 500, 1000, 2000, 5000, 10000, 20000]) {
        if (f > fMax) continue;
        const x = Math.log(f / fMin) / logRatio * W;
        ctx.beginPath(); ctx.moveTo(x, PAD_TOP); ctx.lineTo(x, H - PAD_BOT); ctx.stroke();
        ctx.fillText(f >= 1000 ? `${f / 1000}k` : `${f}`, x + 2, H - 4);
    }

    for (const gl of [
        { gain: 1.00, label: '0 dB' }, { gain: 0.50, label: '−6 dB' },
        { gain: 0.25, label: '−12 dB' }, { gain: 0.10, label: '−20 dB' },
        { gain: 0.00, label: '−∞' },
    ]) {
        const y = gainToY(gl.gain);
        ctx.beginPath(); ctx.moveTo(0, y); ctx.lineTo(W, y); ctx.stroke();
        ctx.fillText(gl.label, 2, y - 2);
    }

    ctx.beginPath();
    ctx.strokeStyle = '#00d4ff';
    ctx.lineWidth   = 2;
    const fs   = audioCtx ? audioCtx.sampleRate : 44100;
    const bins = firMagnitude.length;
    let started = false;
    for (let k = 1; k < bins; k++) {
        const freq = k * fs / FFT_SIZE;
        if (freq < fMin || freq > fMax) continue;
        const x = Math.log(freq / fMin) / logRatio * W;
        const y = gainToY(firMagnitude[k]);
        if (!started) { ctx.moveTo(x, y); started = true; }
        else            ctx.lineTo(x, y);
    }
    ctx.stroke();

    ctx.fillStyle = '#6080a0';
    ctx.font      = '10px monospace';
    ctx.fillText('← Frequency (log scale) →', W / 2 - 70, H - 4);
    ctx.save();
    ctx.translate(11, H / 2);
    ctx.rotate(-Math.PI / 2);
    ctx.textAlign = 'center';
    ctx.fillText('Gain ↑', 0, 0);
    ctx.restore();
}

function applyFIRFilter() {
    if (!audioCtx || !firMagnitude) return;
    const impulse = DSPCore.designFIR(firMagnitude);
    const ir = audioCtx.createBuffer(1, impulse.length, audioCtx.sampleRate);
    ir.copyToChannel(Float32Array.from(impulse), 0);
    firBuffer = ir;
    // Give each FIR its own node. Sharing one convolver across blocks
    // could turn a cascade into a feedback loop.
    for (const block of currentPipeline?.blocks ?? []) {
        if (block.type === 'FIR') {
            const node = pipelineNodes.get(block.id);
            if (node) node.buffer = ir;
        }
    }
    _setText('filter-info', 'Designed at ' + audioCtx.sampleRate + ' Hz · ' +
        (500 * impulse.length / audioCtx.sampleRate).toFixed(2) + ' ms group delay per connected FIR');
}

function exportColumns(file, header, rows) {
    const csv = [header, ...rows.map(row => row.join(','))].join('\r\n');
    const url = URL.createObjectURL(new Blob([csv], {type:'text/csv'}));
    const link = document.createElement('a');
    link.href = url;
    link.download = file;
    link.click();
    setTimeout(() => URL.revokeObjectURL(url), 2000);
}

function referenceSample(t) {
    return 0.08 * Math.sin(2 * Math.PI * 440 * t) + 0.04 * Math.sin(2 * Math.PI * 4000 * t);
}

function playReference() {
    if (!audioCtx) initAudioContext();
    const fs = audioCtx.sampleRate;
    const buffer = audioCtx.createBuffer(1, fs * 6, fs);
    const signal = buffer.getChannelData(0);
    for (let n = 0; n < signal.length; ++n) {
        const t = n / fs;
        const edge = Math.min(1, n / (0.01 * fs), (signal.length - 1 - n) / (0.01 * fs));
        signal[n] = edge * referenceSample(t);
    }
    audioBuffer = buffer;
    _setText('file-info', 'Generated pair · 440 Hz + 4 kHz · 6 s');
    document.getElementById('btn-play-file').disabled = false;
    document.getElementById('btn-play-file').click();
}

// ─── 10. UI Wiring ─────────────────────────────────────────────────────────────

/**
 * Entry point — called from DOMContentLoaded.
 * Defers AudioContext creation to the first user gesture (W3C Autoplay Policy).
 */
let drawScope;
function onPageLoad() {
    drawScope = initScope();
    const presets = document.querySelectorAll('[data-fir], #btn-reset-fir');
    function selectPreset(active) {
        for (const button of presets) button.setAttribute('aria-pressed', String(button === active));
    }
    for (const button of presets) button.addEventListener('click', () => selectPreset(button));
    document.getElementById('fir-canvas').addEventListener('pointerdown', () => selectPreset(null));
    function showRouting(spec) {
        const reached = new Set(spec.blocks.filter(b=>b.type==='SOURCE').map(b=>b.id));
        const audible = new Set(spec.blocks.filter(b=>b.type==='OUTPUT').map(b=>b.id));
        for(let i=0; i<spec.blocks.length; i++) {
            for(const {fromId,toId} of spec.connections) {
                if(reached.has(fromId)) reached.add(toId);
                if(audible.has(toId)) audible.add(fromId);
            }
        }
        const connected = spec.blocks.filter(b=>reached.has(b.id)&&audible.has(b.id));
        const n = connected.filter(b=>b.type==='FIR').length;
        const info = !connected.length ? 'No path to output' : n ? n + ' FIR on signal path' : 'FIR bypassed';
        document.getElementById('routing').textContent = info;
        document.querySelector('.listen').title = info;
        document.getElementById('route-warning').textContent = n ? '' : info+' · Check the signal chain below.';
    }
    // ── Canvas inits ─────────────────────────────────────────────────────
    const spectroEl = document.getElementById('spectrogram-canvas');
    const firEl     = document.getElementById('fir-canvas');
    if (spectroEl) {
        spectroEl.width = Math.max(320, Math.round(spectroEl.clientWidth));
        initSpectrogram(spectroEl);
    }
    if (firEl) {
        firEl.width = Math.max(400, Math.round(firEl.clientWidth));
        initFIRDesigner(firEl);
    }

    // ── Pipeline editor ──────────────────────────────────────────────────
    const pipelineCanvas = document.getElementById('pipeline-canvas');
    if (pipelineCanvas) {
        pipelineCanvas.width = Math.max(510, Math.round(pipelineCanvas.clientWidth));
        pipelineEditor = new PipelineEditor(pipelineCanvas, (spec) => {
            currentPipeline = spec;
            showRouting(spec);
            if (audioCtx) _buildAudioGraph(spec);
        });
        currentPipeline = pipelineEditor.getGraphSpec();
        showRouting(currentPipeline);

        // Add-block toolbar buttons
        document.querySelectorAll('.btn-add-block').forEach(btn => {
            btn.addEventListener('click', () => {
                pipelineEditor.addBlock(btn.dataset.type);
            });
        });

        // Reset chain
        const btnReset = document.getElementById('btn-reset-pipeline');
        if (btnReset) btnReset.addEventListener('click', () => {
            if (confirm('Reset the signal chain to Source → Output?'))
                pipelineEditor.reset();
        });

        // Block params modal
        pipelineCanvas.addEventListener('pipeline-edit-block', (e) => {
            _openBlockParamsModal(e.detail);
        });
    }

    // ── Visualizer ───────────────────────────────────────────────────────
    const vizCanvas = document.getElementById('visualizer-canvas');
    if (vizCanvas) {
        new ResizeObserver(() => {
            const width = Math.max(510, pipelineCanvas.clientWidth);
            if (width !== pipelineCanvas.width) pipelineEditor.resize(width);
            if (firEl.clientWidth && firEl.width !== firEl.clientWidth) {
                firEl.width = firEl.clientWidth;
                _drawFIRCurve();
            }
        }).observe(document.querySelector('main'));
        visualizer = new Visualizer(vizCanvas);
        visualizer.start();

        document.querySelectorAll('.viz-mode-btn').forEach(btn => {
            btn.addEventListener('click', () => {
                document.querySelectorAll('.viz-mode-btn').forEach(b => b.classList.remove('active'));
                btn.classList.add('active');
                visualizer.setMode(btn.dataset.mode);
            });
        });

        const partyToggle = document.getElementById('chk-party-mode');
        if (partyToggle) {
            partyToggle.addEventListener('change', () => {
                visualizer.setPartyMode(partyToggle.checked);
            });
        }
    }

    document.getElementById('btn-reference').onclick = playReference;
    document.getElementById('monitor').onchange = e => {
        if (playback && mediaStream) playback.gain.value = e.target.checked ? 1 : 0;
    };
    document.getElementById('chk-loop').onchange = e => {
        if (sourceNode && 'loop' in sourceNode) sourceNode.loop = e.target.checked;
    };
    document.getElementById('save-spectrum').onclick = () => {
        if (!lastSpectrum) return;
        exportColumns('spectrum.csv', 'bin,frequency_hz,amplitude_dbfs',
            Array.from(lastSpectrum, (v,k) => [k, k * audioCtx.sampleRate / FFT_SIZE, v]));
    };
    document.getElementById('save-fir').onclick = () => {
        const taps = DSPCore.designFIR(firMagnitude);
        exportColumns('fir.csv','sample,coefficient,sample_rate_hz',
            Array.from(taps, (v,n) => [n, v, audioCtx?.sampleRate ?? 44100]));
    };
    document.querySelectorAll('[data-fir]').forEach(button => {
        button.onclick = () => {
            const fs = audioCtx?.sampleRate ?? 44100;
            const low = button.dataset.fir === 'low';
            for (let k = 0; k < firMagnitude.length; ++k) {
                firMagnitude[k] = Number((k * fs / FFT_SIZE < 1000) === low);
            }
            _drawFIRCurve();
            applyFIRFilter();
        };
    });

    // ── Mic controls ─────────────────────────────────────────────────────
    document.getElementById('btn-start-mic').addEventListener('click', async () => {
        try {
            document.getElementById('btn-start-mic').disabled = true;
            document.getElementById('btn-reference').disabled = true;
            document.getElementById('btn-load-file').disabled = true;
            _setStatus('Initialising…', '#ffa500');
            if (!audioCtx) initAudioContext();
            stopFilePlayback();
            document.getElementById('btn-play-file').disabled = true;
            await startMicrophone();
            _setStatus('● Live Mic', '#4caf50');
            document.getElementById('btn-start-mic').disabled = true;
            document.getElementById('btn-stop-mic').disabled  = false;
        } catch (err) {
            stopMicrophone();
            document.getElementById('btn-start-mic').disabled = false;
            _setStatus('✖ Error', '#f44336');
            alert(`AcousticLens error: ${err.message}`);
            console.error(err);
        } finally {
            document.getElementById('btn-reference').disabled = false;
            document.getElementById('btn-load-file').disabled = false;
            document.getElementById('btn-play-file').disabled = !audioBuffer;
        }
    });

    document.getElementById('btn-stop-mic').addEventListener('click', () => {
        stopMicrophone();
        _setStatus('■ Stopped', '#8b949e');
        document.getElementById('btn-start-mic').disabled = false;
        document.getElementById('btn-stop-mic').disabled  = true;
    });

    // ── File controls ─────────────────────────────────────────────────────
    document.getElementById('btn-load-file').addEventListener('click', () => {
        document.getElementById('file-input').click();
    });

    document.getElementById('file-input').addEventListener('change', async (e) => {
        const file = e.target.files[0];
        if (!file) return;
        try {
            if (!audioCtx) initAudioContext();
            await loadAudioFile(file);
            _setStatus('✓ File loaded', '#4caf50');
        } catch (err) {
            document.getElementById('file-progress').style.display = 'none';
            _setStatus('✖ Decode error', '#f44336');
            alert(`Failed to decode audio file: ${err.message}`);
            console.error(err);
        }
        // Reset input so same file can be re-selected
        e.target.value = '';
    });

    document.getElementById('btn-play-file').addEventListener('click', () => {
        stopMicrophone();
        document.getElementById('btn-start-mic').disabled = false;
        document.getElementById('btn-stop-mic').disabled  = true;
        playAudioFile();
        _setStatus('▶ Playing', '#4caf50');
        if (window.MediaRecorder && (!mediaRecorder || mediaRecorder.state === 'inactive')) document.getElementById('btn-record-out').disabled = false;
    });

    document.getElementById('btn-stop-file').addEventListener('click', () => {
        stopFilePlayback();
        _setStatus('■ Stopped', '#8b949e');
        if (window.MediaRecorder && (!mediaRecorder || mediaRecorder.state === 'inactive')) document.getElementById('btn-record-out').disabled = false;
    });

    if (!window.MediaRecorder) {
        const button = document.getElementById('btn-record-out');
        button.disabled = true;
        button.title = 'MediaRecorder unavailable in this browser';
    }
    // ── Recording controls ────────────────────────────────────────────────
    document.getElementById('btn-record-out').addEventListener('click', startRecording);
    document.getElementById('btn-stop-record').addEventListener('click', stopRecording);
    document.getElementById('btn-download-rec').addEventListener('click', downloadRecording);

    // ── FIR controls ─────────────────────────────────────────────────────
    document.getElementById('btn-apply-fir').addEventListener('click', applyFIRFilter);
    document.getElementById('btn-reset-fir').addEventListener('click', () => {
        if (firMagnitude) {
            firMagnitude.fill(1.0);
            _drawFIRCurve();
            applyFIRFilter();
        }
    });

    // ── Block params modal close ──────────────────────────────────────────
    document.getElementById('btn-params-close').addEventListener('click', _closeBlockParamsModal);
    document.getElementById('block-params-overlay').addEventListener('click', (e) => {
        if (e.target === document.getElementById('block-params-overlay'))
            _closeBlockParamsModal();
    });
    document.addEventListener('keydown', (e) => {
        if (e.key === 'Escape') _closeBlockParamsModal();
    });
}

// ─── Block params modal ────────────────────────────────────────────────────────

let _currentEditBlock = null;
let _getParamValues   = null;

function _openBlockParamsModal(block) {
    _currentEditBlock = block;
    const overlay = document.getElementById('block-params-overlay');
    const form    = document.getElementById('block-params-form');
    const title   = document.getElementById('block-params-title');

    title.textContent = `${BLOCK_TYPES[block.type]?.label || block.type} — Parameters`;
    _getParamValues   = buildParamForm(block, form);

    document.getElementById('btn-params-apply').onclick = () => {
        if (pipelineEditor && _currentEditBlock && _getParamValues) {
            pipelineEditor.updateBlockParams(_currentEditBlock.id, _getParamValues());
        }
        _closeBlockParamsModal();
    };

    overlay.classList.add('open');
}

function _closeBlockParamsModal() {
    document.getElementById('block-params-overlay').classList.remove('open');
    _currentEditBlock = null;
    _getParamValues   = null;
}

// ─── Internal Helpers ─────────────────────────────────────────────────────────

function _canvasPos(canvas, e) {
    const rect   = canvas.getBoundingClientRect();
    const scaleX = canvas.width  / rect.width;
    const scaleY = canvas.height / rect.height;
    return {
        x: (e.clientX - rect.left) * scaleX,
        y: (e.clientY - rect.top)  * scaleY,
    };
}

function _setText(id, text) {
    const el = document.getElementById(id);
    if (el) el.textContent = text;
}

function _setStatus(msg, color) {
    const el = document.getElementById('status-text');
    if (!el) return;
    el.textContent = msg;
    el.style.color = color;
}
