import { computed, watch, type ComputedRef } from "vue";
import type { AiBackend, AiConnection, AiModel, MediaContent } from "../backend/types";
import type { HarnessTool } from "../core/tools";
import { AiError, errorText } from "../core/types";
import type { Translate } from "../i18n";
import { IMAGE_SIZES, playableAudio, type ImageShape } from "../providers/media";
import type { AiPreferences } from "../stores/preferences";
import { speechVoices } from "../ui/suggest";
import { usableConnections } from "./connections";
import type { AiState, GenerateImageOptions, MediaChoice, SynthesizeSpeechOptions } from "./types";

export const IMAGE_TOOL = "generate_image";

type MediaKind = "image" | "speech";

interface Dependencies {
  t: Translate;
  init(): Promise<void>;
  setPreferences(patch: Partial<AiPreferences>): Promise<void>;
}

/** the connection and model of one media kind, chosen in the settings and kept in the preferences */
export interface MediaSelection {
  connection: ComputedRef<AiConnection | null>;
  model: ComputedRef<string>;
  /** the chosen model's entry of its list, when listed */
  entry: ComputedRef<AiModel | undefined>;
  load(id: string, refresh?: boolean): Promise<void>;
  select(choice: MediaChoice | null): Promise<void>;
  target(): Promise<{ connection: AiConnection; model: string }>;
}

function createSelection(state: AiState, backend: AiBackend, kind: MediaKind, { t, init, setPreferences }: Dependencies): MediaSelection {
  const image = kind === "image";
  const lister = image ? backend.imageModels : backend.speechModels;
  const supported = !!lister && !!(image ? backend.generateImage : backend.synthesizeSpeech);
  const lists = () => (image ? state.imageModels : state.speechModels);
  const chosen = (): [string | null, Record<string, string>] =>
    image ? [state.preferences.imageConnection, state.preferences.imageModels] : [state.preferences.speechConnection, state.preferences.speechModels];
  const usable = computed(() => usableConnections(state.connections));
  const pending = new Map<string, Promise<void>>();

  const connection = computed(() => {
    const [id] = chosen();
    if (!supported || id === "none") return null;
    return usable.value.find((c) => c.id === id) ?? usable.value.find((c) => lists()[c.id]?.items.length) ?? null;
  });
  const model = computed(() => {
    const c = connection.value;
    return c ? chosen()[1][c.id] || lists()[c.id]?.items[0]?.id || "" : "";
  });
  const entry = computed(() => (connection.value ? lists()[connection.value.id]?.items.find((m) => m.id === model.value) : undefined));

  function load(id: string, refresh = false): Promise<void> {
    const current = lists()[id];
    if (!lister || (current?.items.length && !refresh)) return Promise.resolve();
    const running = pending.get(id);
    if (running) return running;
    lists()[id] = { items: current?.items ?? [], loading: true, error: "" };
    const done = (async () => {
      try {
        lists()[id] = { items: await lister.call(backend, id), loading: false, error: "" };
      } catch (e) {
        lists()[id] = { items: current?.items ?? [], loading: false, error: errorText(e) };
      } finally {
        pending.delete(id);
      }
    })();
    pending.set(id, done);
    return done;
  }

  // every connection that becomes usable lists its models, so the first one with models can be the default
  if (supported) {
    watch(
      () => usable.value.map((c) => c.id).join("\n"),
      (now, before) => {
        const old = new Set(before.split("\n"));
        for (const id of now.split("\n")) if (id && !old.has(id)) void load(id, true);
      },
    );
  }

  return {
    connection,
    model,
    entry,
    load,
    async select(choice) {
      if (!choice) return setPreferences(image ? { imageConnection: "none" } : { speechConnection: "none" });
      const models = { ...chosen()[1], [choice.connection]: choice.model };
      await setPreferences(image ? { imageConnection: choice.connection, imageModels: models } : { speechConnection: choice.connection, speechModels: models });
      void load(choice.connection);
    },
    async target() {
      await init();
      if (!connection.value) await Promise.all(usable.value.map((c) => load(c.id)));
      const c = connection.value;
      if (!c) throw new AiError("bad_request", t(image ? "media.noImages" : "media.noSpeech"));
      if (!model.value) await load(c.id);
      if (!model.value) throw new AiError("bad_request", lists()[c.id]?.error || t(image ? "media.noImages" : "media.noSpeech"));
      return { connection: c, model: model.value };
    },
  };
}

export interface Media {
  images: MediaSelection;
  speech: MediaSelection;
  /** the voices of the chosen speech model, the default first */
  voices: ComputedRef<string[]>;
  voice: ComputedRef<string>;
  selectVoice(voice: string): Promise<void>;
  generateImage(prompt: string, options?: GenerateImageOptions): Promise<{ content: MediaContent; model: string }>;
  synthesizeSpeech(text: string, options?: SynthesizeSpeechOptions): Promise<{ content: MediaContent; model: string; voice: string }>;
}

export function createMedia(state: AiState, backend: AiBackend, deps: Dependencies): Media {
  const images = createSelection(state, backend, "image", deps);
  const speech = createSelection(state, backend, "speech", deps);
  const voices = computed(() => (speech.connection.value ? speechVoices(state.speechModels[speech.connection.value.id]?.items, speech.model.value) : []));
  // a typed voice stays even when the model's list does not name it, since providers accept voices they do not list
  const voice = computed(() => (speech.connection.value ? state.preferences.speechVoices[speech.connection.value.id] : undefined) || voices.value[0] || "");

  return {
    images,
    speech,
    voices,
    voice,
    async selectVoice(chosen) {
      const c = speech.connection.value;
      if (c) await deps.setPreferences({ speechVoices: { ...state.preferences.speechVoices, [c.id]: chosen } });
    },
    async generateImage(prompt, options = {}) {
      const { connection, model } = await choose(images, options, "media.noImages");
      if (!backend.generateImage) throw new AiError("bad_request", deps.t("media.noImages"));
      const size = IMAGE_SIZES[options.size ?? "square"];
      const request = { model, prompt, size, ...(options.quality && { quality: options.quality }), ...(options.background && { background: options.background }) };
      return { content: await backend.generateImage(connection.id, request, options.signal), model };
    },
    async synthesizeSpeech(text, options = {}) {
      const { connection, model } = await choose(speech, options, "media.noSpeech");
      if (!backend.synthesizeSpeech) throw new AiError("bad_request", deps.t("media.noSpeech"));
      const settings = connection.id === speech.connection.value?.id && model === speech.model.value;
      const chosen = options.voice || (settings ? voice.value : "");
      const request = { model, text, ...(chosen && { voice: chosen }), ...(options.instructions && { instructions: options.instructions }) };
      // raw PCM from a custom backend becomes WAV, so every answer plays in an audio element
      return { content: await playableAudio(await backend.synthesizeSpeech(connection.id, request, options.signal)), model, voice: chosen };
    },
  };

  /**
   * the connection and model of a request. A named connection must be usable and needs a model. A model alone applies to
   * the chosen connection of the kind.
   */
  async function choose(selection: MediaSelection, options: { connection?: string; model?: string }, missing: string): Promise<{ connection: AiConnection; model: string }> {
    if (!options.connection && !options.model) return selection.target();
    await deps.init();
    if (!options.connection) {
      const current = selection.connection.value ?? (await selection.target()).connection;
      return { connection: current, model: options.model ?? "" };
    }
    const connection = state.connections.find((c) => c.id === options.connection && c.enabled && c.connected);
    if (!connection || !options.model) throw new AiError("bad_request", deps.t(missing));
    return { connection, model: options.model };
  }
}

/** the built-in image tool, offered while an image model is chosen */
export function imageTool(generate: Media["generateImage"]): HarnessTool {
  return {
    name: IMAGE_TOOL,
    title: "Generate image",
    description:
      "Generate an image from a description. The image is saved to this chat as an attachment:// URI that you can link for the user, read, or pass to tools that use the chat's files. Describe the subject, style, composition and colours, and quote any text the image must show. Each image costs the user money, so make one per request unless asked for more.",
    parameters: {
      type: "object",
      properties: {
        prompt: { type: "string", description: "What the image shows, in detail." },
        size: { type: "string", enum: ["square", "landscape", "portrait"], description: "Shape of the image, default square." },
        background: { type: "string", enum: ["opaque", "transparent"], description: "Transparent suits cut-out graphics such as icons. Not every model supports it." },
      },
      required: ["prompt"],
      additionalProperties: false,
    },
    approval: "auto",
    readOnly: true,
    async run(args, ctx) {
      const size = (args.size as ImageShape | undefined) ?? "square";
      const background = args.background as GenerateImageOptions["background"];
      const { content, model } = await generate(String(args.prompt), { size, background, signal: ctx.signal });
      const ref = await ctx.saveImage(content);
      return { text: `Saved the image as ${ref.uri} (${IMAGE_SIZES[size]}, ${content.mimeType}, made by ${model}). The user sees it with this tool call.`, images: [ref] };
    },
  };
}
