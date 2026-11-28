// RaRRcord full-band restore. Runs after GTCRN, which works on 16 kHz audio and so removes everything
// above 8 kHz: the "s", "t" and "f" sounds and the air that make a voice sound present instead of muffled.
//
// Input 0 is the microphone before the denoiser, input 1 is GTCRN's output. The microphone is delayed to
// line up with GTCRN, and its band above 8 kHz is added back, scaled by how much of the 2.5-6 kHz band
// GTCRN kept at that moment. While GTCRN keeps speech, the highs come back with it; while it removes
// noise, the highs are removed with it. The result is full-band speech with GTCRN's noise removal.
const TAU = 2 * Math.PI;

function biquad(type, frequency, q) {
  const w = (TAU * frequency) / sampleRate, cos = Math.cos(w), alpha = Math.sin(w) / (2 * q);
  const a0 = 1 + alpha;
  const b = type === "highpass" ? [(1 + cos) / 2, -(1 + cos), (1 + cos) / 2] : [(1 - cos) / 2, 1 - cos, (1 - cos) / 2];
  return { b0: b[0] / a0, b1: b[1] / a0, b2: b[2] / a0, a1: (-2 * cos) / a0, a2: (1 - alpha) / a0, x1: 0, x2: 0, y1: 0, y2: 0 };
}
function run(f, x) {
  const y = f.b0 * x + f.b1 * f.x1 + f.b2 * f.x2 - f.a1 * f.y1 - f.a2 * f.y2;
  f.x2 = f.x1; f.x1 = x; f.y2 = f.y1; f.y1 = y;
  return y;
}

class FullbandRestore extends AudioWorkletProcessor {
  constructor(options) {
    super();
    const o = options.processorOptions ?? {};
    // GTCRN's latency through the vendored worklet at 48 kHz, measured: 1530 samples (about 32 ms).
    this.delay = Math.max(0, Math.round(o.delay ?? 1530));
    this.ring = new Float32Array(this.delay + 128);
    this.write = 0;
    this.enabled = o.enabled !== false;
    const cut = o.crossover ?? 8000;
    // 4th-order Butterworth high-pass: the band GTCRN cannot produce.
    this.high = [biquad("highpass", cut, 0.5412), biquad("highpass", cut, 1.3066)];
    // The same reference band measured before and after the denoiser tells how much it kept.
    this.refRaw = [biquad("highpass", 2500, 0.7071), biquad("lowpass", 6000, 0.7071)];
    this.refOut = [biquad("highpass", 2500, 0.7071), biquad("lowpass", 6000, 0.7071)];
    this.smooth = 1 - Math.exp(-1 / (0.008 * sampleRate));
    this.follow = 1 - Math.exp(-1 / (0.004 * sampleRate));
    this.rawPower = 0;
    this.outPower = 0;
    this.gain = 0;
    this.port.onmessage = event => {
      if (typeof event.data?.enabled === "boolean") this.enabled = event.data.enabled;
    };
  }

  process(inputs, outputs) {
    const raw = inputs[0]?.[0];
    const clean = inputs[1]?.[0];
    const output = outputs[0];
    if (!output?.length) return true;
    const out = output[0];
    const size = this.ring.length;
    for (let i = 0; i < out.length; i++) {
      const c = clean ? clean[i] : 0;
      this.ring[this.write] = raw ? raw[i] : 0;
      const x = this.ring[(this.write - this.delay + size) % size];
      this.write = (this.write + 1) % size;

      const r = run(this.refRaw[1], run(this.refRaw[0], x));
      const d = run(this.refOut[1], run(this.refOut[0], c));
      this.rawPower += (r * r - this.rawPower) * this.smooth;
      this.outPower += (d * d - this.outPower) * this.smooth;
      const kept = Math.min(1, Math.sqrt(this.outPower / (this.rawPower + 1e-12)));
      this.gain += ((this.enabled ? kept : 0) - this.gain) * this.follow;

      const h = run(this.high[1], run(this.high[0], x));
      out[i] = c + h * this.gain;
    }
    for (let ch = 1; ch < output.length; ch++) output[ch].set(out);
    return true;
  }
}

registerProcessor("rarrcord-fullband", FullbandRestore);
