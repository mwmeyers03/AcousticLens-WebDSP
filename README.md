# AcousticLens · Real-time DSP studio

A browser signal chain with a canvas patch editor, generated reference tones, spectrogram, interactive FIR designer, output recording and numerical exports. Audio is processed locally with Web Audio and JavaScript. No build or external DSP package is required.

[Open the studio](https://mwmeyers03.github.io/AcousticLens-WebDSP/) · [Check the FFT measurement](https://mwmeyers03.github.io/notes/lens.html)

## A repeatable listening test

1. Open `index.html` and select **Play test tones** at a comfortable output level. The synthetic signal combines a 440 Hz sine at amplitude 0.08 with a 4 kHz sine at 0.04, with short fades. Enable **Loop** for a longer comparison. This replaces the loaded playback buffer.
2. The initial chain is Source → FIR → Output. All-pass leaves both tones audible. The reported peak should be close to 440 Hz.
3. Select **1 kHz high-pass**. The remaining tone should be close to 4 kHz. Select **1 kHz low-pass** to isolate the lower tone. Draw on the response plot for a custom filter.
4. Choose **Export last spectrum CSV** during playback to inspect 1,025 bins or **Export taps CSV** to inspect the 2,048 real coefficients. Export after playback starts to use the device sample rate. Before audio startup the editor assumes 44.1 kHz.
5. Add blocks using the toolbar and drag an output circle to an input circle. Double-click blocks to edit parameters. Right-click a wire or removable block to delete it. Reset Chain restores a direct Source → Output connection. Reconnect an FIR in series to hear the designer again. A parallel dry connection also passes unfiltered sound.

For a local server, run `python -m http.server 8080 --bind 127.0.0.1` and open [localhost](http://localhost:8080/). Microphone capture requires a secure context and permission. Live mic playback starts muted to limit feedback. **Monitor mic** routes it to the speakers. Use headphones. The analyser and recorder tap the signal before that monitor switch. Recording uses the format provided by the browser. A finished recording stays in memory until another take or a reload.

## What the numbers mean

- The analyser supplies a 2,048-sample mono time-domain frame. Hamming tapering precedes the in-place radix-2 FFT. The frequency increment is sample rate / 2,048, or 23.4375 Hz at 48 kHz.
- Peak frequency uses a three-bin parabola through the logarithmic magnitudes around the strongest non-DC bin. This is an estimate for an isolated sinusoid. A frequency between two bins, closely spaced tones and transient signals can bias the readout. Spectra below the display floor have no reported peak.
- Peak bin amplitude uses the coherent gain of the actual finite window. The divisor is half the window sum for paired bins and the full sum for DC and Nyquist. These two endpoints have no distinct negative-frequency partner. Off-bin tones retain scalloping loss.
- RMS uses the original frame, with a digital reference amplitude of one. A full-scale sine has RMS near −3.01 dBFS. There is no microphone sensitivity calibration, sound pressure reading or ADC specification inferred from arbitrary playback.
- Each spectrogram row takes the maximum over its assigned frequency bins. Every bin contributes once. Columns update on animation frames, so horizontal position is not a fixed time base. The CSV contains the full last spectrum, independent of display resolution.

## Filter construction

The drawing specifies gain in [0, 1] on the nonnegative FFT bins. Reflecting it creates a real, even frequency response. Multiplication by (−1)ᵏ shifts the impulse by N/2 samples without adding an imaginary Nyquist component. Applying a periodic Hann taper in time is equivalent to smoothing adjacent requested gains with weights ¼, ½, ¼ on the DFT grid.

This preserves a flat gain, including silence or a deliberate −6 dB response, without dividing by a near-zero DC term. At 48 kHz each connected FIR adds a nominal 21.33 ms of group delay. The context, hardware and other blocks add separate latency. Changes replace the impulse directly, so quick edits can produce audible discontinuities. Each FIR block owns a separate ConvolverNode and shares the current coefficient buffer. Browser convolver normalization is disabled.

## Validation

Run `node --test tests/dsp.test.cjs` using a modern Node release. No npm install is required.

The suite checks the FFT against a direct complex DFT, inverse round trips, malformed transforms, endpoint scaling, silence, off-bin interpolation at three sample rates, display-band coverage for every possible peak bin, constant-gain impulse responses and the frequency-domain smoothing identity.

In muted headless Edge, the generated pair produced about 439.7 Hz on all-pass, 3999.6 Hz on high-pass and 439.6 Hz on low-pass. Small differences are expected between frames. CSV exports contained 2,048 taps and 1,025 spectrum values plus headers. A local recording produced a non-empty download. These checks are synthetic signal-path tests. Physical microphone response and device latency require separate measurements.

## Source map

| File | Responsibility |
| --- | --- |
| `dsp_core.js` | FFT, windowing, FIR design, spectral estimation and display pooling |
| `pipeline.js` | Block definitions, patching, pointer interactions and graph snapshots |
| `app.js` | Browser audio routing, controls, device rates, CSV exports and recording |
| `visualizer.js` | Waveform and animated spectrum views |
| `index.html` | Static interface, local scripts and styles |
| `spectrum.js` | Log-frequency display with a generated two-tone preview and a live or held output frame |

## Publishing and checking a release

GitHub Pages and [Vercel](https://acoustic-lens.vercel.app/) run the numerical tests and `node build.cjs` to copy only the browser runtime to `site/`. The release check requests each public file on both domains and compares the contents with the build. To repeat it locally, run `node build.cjs` followed by `node tests/release.mjs` using Node 22 or later.
