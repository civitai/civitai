import type {
  PcmChunk,
  SeamlessAudioMessage,
  SeamlessAudioStats,
} from '~/components/EdgeMedia/seamless-loop/audio-schedule';
import {
  lateFrames,
  QuantumClock,
  renderQuantum,
  SEAMLESS_AUDIO_PROCESSOR,
  truncateQueue,
} from '~/components/EdgeMedia/seamless-loop/audio-schedule';

// The AudioWorkletGlobalScope's globals; the DOM lib doesn't describe them.
declare const currentFrame: number;
declare function registerProcessor(name: string, processor: unknown): void;
declare class AudioWorkletProcessor {
  readonly port: MessagePort;
}

/**
 * Writes queued samples at their exact context frames, so the seams between chunks and between
 * passes are sample-exact by construction. Frames nothing covers play silence; a chunk that
 * arrives after its first frame has played counts those frames as starved.
 */
class SeamlessAudioProcessor extends AudioWorkletProcessor {
  private queue: PcmChunk[] = [];
  private starvedFrames = 0;
  private clock = new QuantumClock();

  constructor() {
    super();
    this.port.onmessage = ({ data }: MessageEvent<SeamlessAudioMessage>) => {
      if (data.type === 'chunk') {
        this.starvedFrames += lateFrames(data.chunk, this.clock.now(currentFrame));
        this.queue.push(data.chunk);
      } else if (data.type === 'clear') this.queue = [];
      else if (data.type === 'truncate') this.queue = truncateQueue(this.queue, data.frame);
      else if (data.type === 'stats') {
        const stats: SeamlessAudioStats = {
          type: 'stats',
          starvedFrames: this.starvedFrames,
          queued: this.queue.length,
        };
        this.port.postMessage(stats);
      }
    };
  }

  process(_inputs: Float32Array[][], outputs: Float32Array[][]) {
    const out = outputs[0];
    renderQuantum(this.queue, this.clock.start(currentFrame, out[0]?.length ?? 128), out);
    return true;
  }
}

registerProcessor(SEAMLESS_AUDIO_PROCESSOR, SeamlessAudioProcessor);
