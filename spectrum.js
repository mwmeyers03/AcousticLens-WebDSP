// Log-frequency view of the same one-sided FFT used for CSV export.
// No AudioContext or microphone is needed to draw the initial two-tone example.
function initScope() {
    const c = document.getElementById('scope');
    const ctx = c.getContext('2d');
    const status = document.getElementById('scope-label');
    const w = DSPCore.hammingWindow(FFT_SIZE);
    const sample = Float64Array.from(w, (_,n) => referenceSample(n / 44100));
    const re = DSPCore.applyWindow(sample, w);
    const im = new Float64Array(FFT_SIZE);
    DSPCore.fft(re,im);
    const preview = DSPCore.computeMagnitudeDb(re,im,DSPCore.windowCoherentGain(w));
    let W,H, mode;
    function draw(){
        if(!W || !H) return;
        const spectrum = lastSpectrum || preview;
        const fs = lastSpectrum ? audioCtx.sampleRate : 44100;
        const state = !lastSpectrum ? 'Input preview · 44.1 kHz' : isRunning ? 'Live output' : 'Last output frame';
        if(mode !== state) status.textContent = mode = state;
        const left = 34, right = W-16, bottom = H-26;
        const x = f => left + Math.log(f/20)/Math.log(fs/40)*(right-left);
        const y = db => 12 - Math.max(-100,Math.min(0,db))*(bottom-12)/100;
        ctx.clearRect(0,0,W,H);
        ctx.font = '12px Consolas, monospace';
        ctx.strokeStyle = '#243443';
        ctx.lineWidth=1;
        ctx.fillStyle='#9aafc1';
        ctx.textAlign='right';
        for(let db=0;db>=-100;db-=20){
            ctx.fillText(db,left-7,y(db)+4);
            ctx.beginPath();ctx.moveTo(left,y(db));ctx.lineTo(right,y(db));ctx.stroke();
        }
        ctx.textAlign='center';
        for(const f of [20,100,440,1000,4000,10000,20000]){
            if(f>fs/2 || (W<570 && (f===1000 || f===10000))) continue;
            const tone=f===440||f===4000;
            ctx.strokeStyle=tone?'#977143':'#243443';
            ctx.fillStyle=tone?'#ffbc70':'#9aafc1';
            ctx.beginPath();ctx.moveTo(x(f),12);ctx.lineTo(x(f),bottom);ctx.stroke();
            ctx.fillText(f>=1000?f/1000+'k':f,x(f),bottom+19);
        }
        ctx.beginPath();
        for(let k=1;k<spectrum.length;k++){
            const f=k*fs/FFT_SIZE;
            if(f>=20) ctx.lineTo(x(f),y(spectrum[k]));
        }
        ctx.strokeStyle='#5de7d4';ctx.lineWidth=1.6;ctx.stroke();
        ctx.lineTo(right,bottom);ctx.lineTo(x(fs/FFT_SIZE),bottom);ctx.closePath();
        const fade=ctx.createLinearGradient(0,0,0,bottom);
        fade.addColorStop(0,'#38eacd75');fade.addColorStop(1,'#38eacd02');
        ctx.fillStyle=fade;ctx.fill();
    }
    new ResizeObserver(()=>{
        W=c.clientWidth;H=c.clientHeight;
        const scale=Math.min(2,window.devicePixelRatio||1);
        c.width=W*scale;c.height=H*scale;
        ctx.setTransform(scale,0,0,scale,0,0);draw();
    }).observe(c);
    return draw;
}
