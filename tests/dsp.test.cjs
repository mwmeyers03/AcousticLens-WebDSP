const test = require('node:test');
const assert = require('node:assert/strict');
require('../dsp_core.js');
const dsp = globalThis.DSPCore;
const N = 2048;
const close = (a, b, eps=1e-9) => assert.ok(Math.abs(a-b)<eps, a+' vs '+b);

function analyze(signal, windowed=true) {
    const w = dsp.hammingWindow(signal.length);
    const re = windowed ? dsp.applyWindow(signal, w) : signal.slice();
    const im = new Float64Array(signal.length);
    dsp.fft(re, im);
    return dsp.computeMagnitudeDb(re, im, windowed ? dsp.windowCoherentGain(w) : 1);
}

test('reject malformed transforms', ()=>{
    assert.throws(()=>dsp.fft([0,0,0], [0,0,0]));
    assert.throws(()=>dsp.fft([0,0], [0]));
    assert.throws(()=>dsp.hammingWindow(1));
    assert.throws(()=>dsp.designFIR([0,1,-1]));
    assert.throws(()=>dsp.designFIR([0,1,NaN]));
});

test('complex FFT agrees with direct DFT and round-trips', ()=>{
    const x = Float64Array.from({length:32}, (_,i)=>Math.sin(i*3.2));
    const y = Float64Array.from(x, (_,i)=>Math.cos(i*0.41));
    const r=x.slice(), q=y.slice();
    dsp.fft(r,q);
    for(let k=0;k<x.length;k++){
        let a=0,b=0;
        for(let n=0;n<x.length;n++){
            const phase = -2*Math.PI*k*n/x.length;
            a+=x[n]*Math.cos(phase)-y[n]*Math.sin(phase);
            b+=x[n]*Math.sin(phase)+y[n]*Math.cos(phase);
        }
        close(r[k],a);close(q[k],b);
    }
    dsp.ifft(r,q);
    x.forEach((v,i)=>{close(r[i],v);close(q[i],y[i])});
});

test('full scale at DC, an interior sine and Nyquist', ()=>{
    for(const k of [0,35,N/2]){
        const x=Float64Array.from({length:N},(_,n)=>Math.cos(2*Math.PI*k*n/N));
        close(analyze(x,false)[k],0);
        close(analyze(x,true)[k],0,0.0001);
    }
});

test('interpolation on isolated off-bin sines and silence', ()=>{
    assert.equal(dsp.peakEstimate(analyze(new Float64Array(N)),48000),null);
    for(const fs of [44100,48000,96000])for(const hz of [440,997,4000,7350]){
        const x=Float64Array.from({length:N},(_,n)=>0.2*Math.sin(2*Math.PI*hz*n/fs));
        close(dsp.peakEstimate(analyze(x),fs).hz, hz,1.5);
    }
});

test('spectrogram preserves each possible single-bin peak', ()=>{
    const x=new Float64Array(1025);
    for(let k=0;k<x.length;k++){
        x[k]=1;close(Math.max(...dsp.displayBands(x,240)),1);x[k]=0;
    }
});

test('flat requested gain gives a delayed impulse, including zero', ()=>{
    for(const gain of [0,0.2,0.5,1]){
        const h=dsp.designFIR(new Float64Array(1025).fill(gain));
        h.forEach((v,n)=>close(v,n===1024?gain:0));
    }
});

test('sampled FIR gain follows the three-point smoothing identity', ()=>{
    for(const high of [false,true]){
        const m=Float64Array.from({length:1025},(_,i)=>Number((i<43)!==high));
        const h=dsp.designFIR(m), q=new Float64Array(N);
        for(let n=1;n<N;n++)close(h[n],h[N-n]);
        dsp.fft(h,q);
        for(let k=0;k<m.length;k++){
            const expected=(m[Math.abs(k-1)]+2*m[k]+m[k===1024?1023:k+1])/4;
            close(Math.hypot(h[k],q[k]),expected);
        }
    }
});
