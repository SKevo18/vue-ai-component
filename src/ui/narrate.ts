import { reactive } from "vue";
import { AiError, errorText } from "../core/types";

export const CHUNK_CHARS = 3000;

/** pieces of at most `max` characters that end at a word or better, joined back with spaces */
function hardSplit(text: string, max: number): string[] {
  const out: string[] = [];
  let rest = text;
  while (rest.length > max) {
    const space = rest.lastIndexOf(" ", max);
    const cut = space > max / 2 ? space : max;
    out.push(rest.slice(0, cut).trim());
    rest = rest.slice(cut).trim();
  }
  if (rest) out.push(rest);
  return out;
}

/** packs pieces into chunks of at most `max` characters */
function pack(pieces: string[], max: number, joiner: string): string[] {
  const out: string[] = [];
  let current = "";
  for (const piece of pieces) {
    if (current && current.length + joiner.length + piece.length > max) {
      out.push(current);
      current = "";
    }
    current = current ? current + joiner + piece : piece;
  }
  if (current) out.push(current);
  return out;
}

/**
 * the text in chunks of at most `max` characters for speech requests. Chunks end at a paragraph where one fits, else
 * at a sentence, else at a word.
 */
export function speechChunks(text: string, max = CHUNK_CHARS): string[] {
  const paragraphs = text
    .split(/\n\s*\n/)
    .map((p) => p.trim())
    .filter(Boolean)
    .flatMap((p) => {
      if (p.length <= max) return [p];
      const sentences = p.split(/(?<=[.!?…])\s+/).flatMap((s) => (s.length > max ? hardSplit(s, max) : [s]));
      return pack(sentences, max, " ");
    });
  return pack(paragraphs, max, "\n\n");
}

export interface Narrator {
  /** the id of the message being read, or null */
  readonly playing: string | null;
  /** the first chunk is still being made */
  readonly loading: boolean;
  /** the failure of the last reading, with the end of a rate limit when the answer named one */
  readonly error: { id: string; message: string; retryAt?: number } | null;
  /** starts reading the text as the message `id`, or stops when that message is playing */
  toggle(id: string, text: string): void;
  stop(): void;
}

export type Synthesize = (text: string, signal: AbortSignal) => Promise<Blob>;
export type Play = (audio: Blob, signal: AbortSignal) => Promise<void>;

const aborted = () => new DOMException("aborted", "AbortError");

/** plays a recording in an audio element until it ends or the signal aborts */
export function playBlob(audio: Blob, signal: AbortSignal): Promise<void> {
  const { promise, resolve, reject } = Promise.withResolvers<void>();
  const url = URL.createObjectURL(audio);
  const element = new Audio(url);
  const listeners = new AbortController();
  const finish = (error?: unknown) => {
    listeners.abort();
    element.pause();
    URL.revokeObjectURL(url);
    if (error) reject(error);
    else resolve();
  };
  element.addEventListener("ended", () => finish(), { signal: listeners.signal });
  element.addEventListener("error", () => finish(new Error("The audio could not be played.")), { signal: listeners.signal });
  signal.addEventListener("abort", () => finish(aborted()), { signal: listeners.signal });
  element.play().catch(finish);
  return promise;
}

/** reads texts aloud chunk by chunk, making the next chunk while the current one plays */
export function createNarrator(synthesize: Synthesize, play: Play = playBlob): Narrator {
  const state = reactive<{ playing: string | null; loading: boolean; error: Narrator["error"] }>({ playing: null, loading: false, error: null });
  let controller: AbortController | null = null;

  async function run(id: string, chunks: string[], signal: AbortSignal) {
    let next = synthesize(chunks[0] ?? "", signal);
    for (let i = 0; i < chunks.length; i++) {
      const audio = await next;
      if (signal.aborted) return;
      const following = chunks[i + 1];
      if (following !== undefined) {
        next = synthesize(following, signal);
        // a prefetch that fails while the current chunk plays is awaited later, so it is not an unhandled rejection
        next.catch(() => undefined);
      }
      if (state.playing === id) state.loading = false;
      await play(audio, signal);
      if (signal.aborted) return;
    }
  }

  function stop() {
    controller?.abort();
    controller = null;
    state.playing = null;
    state.loading = false;
  }

  return {
    get playing() {
      return state.playing;
    },
    get loading() {
      return state.loading;
    },
    get error() {
      return state.error;
    },
    stop,
    toggle(id, text) {
      const wasPlaying = state.playing === id;
      stop();
      if (wasPlaying) return;
      const chunks = speechChunks(text);
      if (!chunks.length) return;
      const own = new AbortController();
      controller = own;
      state.playing = id;
      state.loading = true;
      state.error = null;
      run(id, chunks, own.signal)
        .catch((e: unknown) => {
          if (own.signal.aborted) return;
          const retryAt = e instanceof AiError && e.kind === "rate_limit" ? e.retryAt : undefined;
          state.error = { id, message: errorText(e), ...(retryAt && { retryAt }) };
        })
        .finally(() => {
          if (controller === own) stop();
        });
    },
  };
}
