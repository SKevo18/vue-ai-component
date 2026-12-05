# @skevo18/vue-ai-component

A chat sidebar and agent harness for Vue 3 apps that runs the model loop in the browser. It talks to model vendors through your backend or with keys stored in the browser, and reaches data and actions only through the MCP servers you name, asking the user before writes. It exists so an app can add an assistant without running agent code on its server.

## Usage

```sh
bun add github:SKevo18/vue-ai-component
```

Peer dependencies: `vue` ^3.5 and `@lucide/vue`.

```ts
import { createApp, h } from "vue";
import { AiSidebar, createAi, createBrowserKeys } from "@skevo18/vue-ai-component";
import "@skevo18/vue-ai-component/style.css";

const ai = createAi({ backend: createBrowserKeys(), mcp: { app: { url: "/api/mcp" }, docs: { url: "https://docs.example.com/mcp", credentials: "omit", name: "Docs" } } });
createApp({ render: () => h(AiSidebar) }).use(ai).mount("#app");
```

Tools that run in the tab go in `tools` next to the MCP servers, with the same approval tiers (`approval: "auto" | "ask" | "confirm"`). Their `run(args, ctx)` gets the chat's attachments with their bytes from `ctx.files()`. A failing or silent MCP server never blocks a run: its tools are left out and a notice names the server by its `name` (default its id), with the raw error in a tooltip. The notice can be closed (`ai.dismissError("tools")`).

## Skills

The client declares the MCP Skills extension (`io.modelcontextprotocol/skills`, [SEP-2640](https://modelcontextprotocol.io/extensions/skills/overview)) when it connects, so a server knows the harness lists skills itself. Servers that declare it too get their skills listed in the system prompt, each with the id of its server. `read` loads a skill through the server that listed it and checks every file against the skill's manifest (size, SHA-256 digest and frontmatter) before the model sees it. A skill that changed since the listing is fetched again with `skills/get`, and files outside the manifest are never read. `skill://` resources of servers without the extension stay ordinary resources.

Go servers on the official SDK serve skills with `github.com/SKevo18/vue-ai-component/go/mcpskills`. `Register` answers `skills/list`, `skills/get` and `resources/read` of skill files. A client without the extension finds the skill URIs with their descriptions after the server's instructions.

```go
caps := &mcp.ServerCapabilities{}
mcpskills.Declare(caps)
srv := mcp.NewServer(impl, &mcp.ServerOptions{Capabilities: caps})
// the server's own middleware, tools and resources come first, so Register's middleware runs before theirs
mcpskills.Register(srv, listSkills) // func(ctx) ([]mcpskills.Skill, error), the user's skills with their content
```

## Running code

`@skevo18/vue-ai-component/code` adds `run_code`: Python (Pyodide) and JavaScript in workers of the tab, one workspace per conversation, attachments mounted as `attachments/<name>`, matplotlib figures and shown images returned as images. Apps that do not import it bundle none of it.

```sh
bun add pyodide   # optional peer, only for Python
```

```ts
// vite.config.ts: serves the workers, Pyodide and its numpy, pandas and matplotlib wheels under /assets/
import { codeAssets } from "@skevo18/vue-ai-component/vite";
export default defineConfig({ plugins: [codeAssets(), vue()] });

// the assistant
import { createCodeTool } from "@skevo18/vue-ai-component/code";
import { assetsUrl, pyodideUrl } from "@skevo18/vue-ai-component/code-assets";
createAi({ backend, tools: [createCodeTool({ assetsUrl, pyodideUrl })] });
```

The folders (`/assets/code-<hash>/`, `/assets/pyodide-<version>-<hash>/`) carry a content hash, so the app server may cache them forever. It serves `/assets/code-*/` with `CODE_WORKER_CSP` from `./vite` (`script-src 'self' blob: 'unsafe-eval' 'wasm-unsafe-eval'`: the JavaScript worker runs each program as a blob script), and the page's policy needs `worker-src 'self'`. The workers reach nothing but the Pyodide folder. Apps with their own kernels (other runtimes, package policies, time limits) build workers from `@skevo18/vue-ai-component/code/worker` and pass `kernel` to `createCodeTool`; `mounts` copies the app's own files into the workspace.

## Subscription sign-ins

Users can sign in with plans they already have (ChatGPT through Codex or Sign in with ChatGPT, Claude, Google Antigravity) instead of pasting API keys. The vendors only redirect to their own pages, so the sign-in runs on your server: the Go package `github.com/SKevo18/vue-ai-component/go/aiserver` (directory `go/`) runs the OAuth flows, refreshes tokens and proxies the chat requests, and the app plugs in the signed-in user, a store that seals the credentials, an optional per-provider gate and error rendering. The package ships no Google client: pass the Antigravity OAuth client in `Config.Antigravity`, or that provider is not offered.

```go
h := aiserver.New(aiserver.Config{
	Prefix:     "/api/ai/",
	Providers:  []string{aiserver.Codex, aiserver.Claude, aiserver.Antigravity},
	User:       func(r *http.Request) (string, error) { return currentUserID(r) },
	Store:      credentialStore{}, // Accounts, Load, Save, Delete
	Originator: "myapp",
})
mux.Handle("/api/ai/", h)
```

In the browser, sign-ins come first and browser-held API keys stay a secondary option:

```ts
const backend = mergeBackends(createServerBackend({ baseUrl: "/api/ai" }), createBrowserKeys());
```

`aiservertest` has fake vendors for the app's own tests.

## Images and speech

A backend may make images and speech next to chat. The settings show an image model and a speech model with its voice next to the chat model, kept in the preferences. By default each is the first connected connection that lists such models, and both can be turned off.

```ts
interface AiBackend {
  // ...
  imageModels?(id: string, signal?: AbortSignal): Promise<AiModel[]>; // empty when the connection makes no images
  generateImage?(id: string, request: { model: string; prompt: string; size: string /* WxH */; quality?: "low" | "medium" | "high" | "auto"; background?: "transparent" | "opaque" | "auto" }, signal?: AbortSignal): Promise<{ data: string /* base64 */; mimeType: string }>;
  speechModels?(id: string, signal?: AbortSignal): Promise<AiModel[]>; // each with `voices`, the default first
  synthesizeSpeech?(id: string, request: { model: string; text: string; voice?: string; instructions?: string; format?: "mp3" | "wav" }, signal?: AbortSignal): Promise<{ data: string; mimeType: string }>;
}
```

`createBrowserKeys` makes images with an OpenAI key (`gpt-image-*` models, `/v1/images/generations`) or a Gemini key (generateContent models with `image` in the id, the size mapped to the nearest of 1:1, 16:9, 9:16, 3:2 and 2:3). It speaks with an OpenAI key (the `tts` models, MP3 from `/v1/audio/speech`, `instructions` only for the gpt-4o voices) or a Gemini key (models with `tts` in the id, the instructions put in front of the text as a style line, the PCM answer wrapped as WAV). Anthropic keys make neither. A custom backend may answer raw `audio/L16` PCM, which the harness wraps as WAV too.

`createServerBackend` calls these aiserver routes, which answer `{"data": [{"b64_json", "mime_type"}]}`:

```
GET  {provider}/image-models   {"models": [{"id", "name"}]}
POST {provider}/images         {"model", "prompt", "size", "quality", "background"}
GET  {provider}/speech-models  {"models": [{"id", "name", "voices"}]}
POST {provider}/speech         {"model", "text", "voice", "instructions", "format"}
```

The Codex sign-in makes images with `gpt-image-2` through the ChatGPT backend's Codex images endpoint, Sign in with ChatGPT through the Images API with its plan token, and server-stored OpenAI and Gemini keys like the browser keys do. Speech needs an OpenAI or Gemini key. A provider without the feature answers 404 `not_supported`, which the browser reads as no models. Vendor refusals keep their status and code, so a blocked prompt or a rate limit reads as such.

While an image model is chosen, the model gets the `generate_image` tool (`prompt`, `size`: `square` | `landscape` | `portrait`, `background`: `opaque` | `transparent`). It runs without asking, saves the image as a chat attachment (`attachment://...`, also in `ctx.files()` for `run_code` and the app's tools), returns the URI with the image, and the chat shows it in the tool call. A click opens it full size with a download button. An app or MCP tool of the same name replaces it.

Apps call the same models outside chats:

```ts
ai.imagesReady; // an image model is chosen and its connection connected
const { blob, mimeType, model } = await ai.generateImage("A lighthouse at dusk", { size: "landscape" }); // 1536x1024, square 1024x1024, portrait 1024x1536
ai.speechReady;
ai.speechVoices; // of the chosen speech model
const narration = await ai.synthesizeSpeech("Welcome to the lesson.", { voice: "marin", instructions: "calm and friendly" }); // { blob, mimeType, model, voice }
```

## License

MIT
