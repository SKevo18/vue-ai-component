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

## Services and keys

Every model vendor the package talks to is a service with a fixed id, listed in `SERVICES`:

| id | kind | name |
|---|---|---|
| `openai-platform` | key | OpenAI Platform |
| `anthropic-claude-platform` | key | Claude Platform |
| `google-studio` | key | Google AI Studio |
| `openrouter` | key | OpenRouter |
| `openai-oauth` | login | ChatGPT |
| `openai-codex` | login | ChatGPT (Codex) |
| `anthropic-claude-code` | login | Claude Code |
| `google-antigravity` | login | Google Antigravity |

Key services take API keys. Login services are subscription sign-ins. The default connection is a sign-in first, then the user's own keys, then the site's keys. The settings list them in the same order.

Connection ids are the service ids for sign-ins and own keys, and `site:<service>` for the site's keys (kind `site`). `createLocalPreferencesStore` renames the connection ids of older versions (`chatgpt`, `codex`, `claude`, `antigravity`, `openai`, `anthropic`, `gemini`) once when it loads.

### Own keys in the browser

`createBrowserKeys` keeps the user's keys in `localStorage` under `<prefix>services` (default prefix `ai:`), several per key service:

```json
{ "google-studio": { "keys": [{ "id": "3f9a1c2b7d4e5f60", "label": "Home", "key": "AIza...", "enabled": true, "status": { "state": "ok", "at": "2026-12-06T10:00:00Z" } }], "settings": {} } }
```

Keys of older versions (`<prefix>key:openai`, `key:anthropic`, `key:gemini`) move into the pools on first use and the old entries are removed. The keys never reach your server.

Requests take the usable keys of a service in turn. A key is skipped while it is switched off or invalid, or while its limit lasts. The answer of the vendor decides what happens to the key:

| answer | key | then |
|---|---|---|
| 2xx | `ok` | answer |
| 401, 403, or a 400 that says the key is invalid (Gemini `API_KEY_INVALID`) | `invalid` with the vendor's code and reason, until the key is switched back on or checked | next key |
| 402 | limited for the requested model for an hour with the vendor's reason, the whole key without a model | next key |
| 429 | limited for the requested model in `status.models[model]`, until Retry-After, else Google's RetryInfo delay, else for 10 minutes. The whole key is `limited` for `insufficient_quota` and for requests without a model | next key |
| 5xx or a network error | unchanged | next key |
| any other 4xx | unchanged | answered as is |

Chat fails over on the HTTP status only, before the answer streams. When every key failed, the last vendor answer comes back. Without a usable key the request fails with `no_keys`, and with only limited keys with `keys_limited`. Rate limit errors have `retryAt` (epoch milliseconds) when the end of the limit is known, from the pool or from a server's Retry-After. Model lists ignore model limits, and a 2xx clears the limit of its model. The settings show each key's active model limits under it.

Next to the `AiBackend` methods it has `pools()` (secrets masked as `hint`), `addKey(service, secret, label?)` (checks the key by listing models and keeps it when the vendor answers with a limit too), `updateKey(service, id, { label?, enabled? })`, `removeKey(service, id)`, `saveSettings(service, settings)`, `checkKeys(service)`, `clearLimits(service, id, model?)` and `clearBrowserKeys()`. `clearLimits` removes the key's limit for `model`, or without a model every model limit and a limit of the whole key. An invalid key stays invalid. `mergeBackends` passes them on, so `AiSettings` finds them on a merged backend. The settings show a clear button next to each active limit.

### Service settings

Each key service has settings, the same JSON for own keys and site keys:

```json
{
  "base_url": "https://gateway.example/openai",
  "chat":   { "model": "gpt-5", "models": ["gpt-5", "o3"], "body": { "store": false } },
  "image":  { "model": "gpt-image-1" },
  "speech": { "model": "gpt-4o-mini-tts", "voice": "marin", "body": {} }
}
```

`base_url` replaces the vendor origin, for gateways and proxies. `model` is the default model of a use and `voice` the default voice of speech. They fill requests that name none, and they come first in the model lists, so they are what a user gets without choosing. `models` is the site's allowlist and the browser ignores it. `body` is merged into every request body of the use. Nested objects merge and any other value replaces, and the settings win over the app's request. A document may take at most 64 KiB.

The settings editor is a form over this JSON (base URL, the model of each use, the allowlist on the site, the voice) with a JSON editor of the whole object that follows the form. Invalid JSON shows under the editor and blocks saving. The model fields suggest the models the service lists for that use, and the voice field suggests the voices of the default speech model, read from the site's model listing in the admin and from the pool's own listing in the user settings.

### Sign-ins and site keys on the server

The vendors only redirect sign-ins to their own pages, so they run on your server. The Go package `github.com/SKevo18/vue-ai-component/go/aiserver` (directory `go/`) runs the OAuth flows, refreshes tokens and proxies the requests. It also keeps the site's keys, which an admin manages, and balances and checks them like the browser does. The app plugs in the signed-in user, a store that seals sign-ins, the site document store, an optional gate per service and error rendering. The package ships no Google client, so pass the Antigravity OAuth client in `Config.Antigravity` or that service is not offered.

```go
h := aiserver.New(aiserver.Config{
	Prefix:     "/api/ai/",
	Providers:  []string{aiserver.OpenAIOAuth, aiserver.OpenAICodex, aiserver.ClaudeCode, aiserver.GoogleAntigravity},
	User:       func(r *http.Request) (string, error) { return currentUserID(r) },
	Store:      credentialStore{}, // sign-ins only
	SiteStore:  siteStore{},       // LoadSite, SaveSite: one JSON document
	SiteSecret: siteKey,           // seals site key secrets at rest
	EnvKeys:    aiserver.EnvKeys(os.Getenv),
	Admin:      func(r *http.Request, user string) (bool, error) { return isAdmin(user), nil },
	SiteAllowed: func(r *http.Request, user, service string) (bool, error) { return true, nil },
	SiteUse:    func(r *http.Request, user, service, use string) error { return dailyLimit(user) },
	Originator: "myapp",
})
mux.Handle("/api/ai/", h)
```

Read-only site keys come from the environment, each variable a comma-separated list:

```sh
AI_KEYS_OPENAI_PLATFORM=sk-one,sk-two
AI_KEYS_ANTHROPIC_CLAUDE_PLATFORM=sk-ant-one
AI_KEYS_GOOGLE_STUDIO=AIza-one
AI_KEYS_OPENROUTER=sk-or-one
```

Admins can switch env keys off but cannot remove them. The routes, relative to `Prefix`:

```
GET    status                      {"services": {id: status}}
POST   oauth/{service}/start       login services
POST   oauth/{service}/complete
DELETE oauth/{service}
GET    {service}/models            a sign-in's models, or the site's for a key service
POST   {service}/chat
GET    {service}/image-models
POST   {service}/images            {"model", "prompt", "size", "quality", "background"}
GET    {service}/speech-models     {"models": [{"id", "name", "voices"}]}
POST   {service}/speech            {"model", "text", "voice", "instructions", "format"}
GET    admin/site                  the site document
PUT    admin/site                  saves it, 422 `validation` with `fields` on errors
POST   admin/site/{service}/check  checks every enabled key of the service
POST   admin/site/{service}/keys/{id}/clear   {"model"?}: clears that model's limit, or all limits of the key
GET    admin/site/{service}/models?use=chat|image|speech
```

In the browser, `createServerBackend` lists the sign-ins and the site pools the server offers, and `createBrowserKeys` adds the user's own keys:

```ts
const backend = mergeBackends(createServerBackend({ baseUrl: "/api/ai" }), createBrowserKeys());
```

`createServerBackend` takes `kinds` (`["login", "site"]` by default) and `services`, which orders the listed services and overrides their names and texts by service id. `connection(c, status)` adjusts each connection, for example with a note when a sign-in's `key_match` is false.

`aiservertest` has fake vendors for the app's own tests.

### Site administration

`AiSiteSettings` is the admin page of the site document. It shows the sign-in toggles, then each key service with its keys (add with a label and the secret, remove, switch on and off, the health with its reason and time, env keys read-only), the settings editor, a button that checks the keys and links to the vendor's pages. Google AI Studio has no sign-in, so its card points to the AI Studio key page. One Save sends the document, and the server's field errors show at the fields they name.

```ts
import { AiSiteSettings, createSiteAdmin } from "@skevo18/vue-ai-component";
const admin = createSiteAdmin({ baseUrl: "/api/ai" }); // load(), save(input), check(service), clearLimits(service, keyId, model?), models(service, use)
// <AiSiteSettings :admin="admin" :ai="ai" @saved="..." />
```

Saved keys go back by id without their secret, so the server keeps it. A new key is sent with its secret. Without `ai` the component reads its texts from the `locale` prop.

## Images and speech

A backend may make images and speech next to chat. The settings show an image model and a speech model with its voice next to the chat model, kept in the preferences. By default each is the first connected connection that lists such models, and both can be turned off.

```ts
interface AiBackend {
  // ...
  imageModels?(id: string, signal?: AbortSignal): Promise<AiModel[]>; // empty when the connection makes no images
  generateImage?(id: string, request: { model: string; prompt: string; size: string /* WxH */; quality?: "low" | "medium" | "high" | "auto"; background?: "transparent" | "opaque" | "auto" }, signal?: AbortSignal): Promise<{ data: string /* base64 */; mimeType: string }>;
  speechModels?(id: string, signal?: AbortSignal): Promise<AiModel[]>; // `voices` only where the provider's API publishes them, the settings voice first
  synthesizeSpeech?(id: string, request: { model: string; text: string; voice?: string; instructions?: string; format?: "mp3" | "wav" }, signal?: AbortSignal): Promise<{ data: string; mimeType: string }>;
}
```

OpenAI Platform keys make images with the `gpt-image-*` models (`/v1/images/generations`) and speak with the `tts` models (MP3 from `/v1/audio/speech`, `instructions` only for the gpt-4o voices). Google AI Studio keys make images with the generateContent models that have `image` in the id (the size mapped to the nearest of 1:1, 16:9, 9:16, 3:2 and 2:3) and speak with the models that have `tts` in the id (the instructions put in front of the text as a style line, the PCM answer wrapped as WAV). Claude Platform keys make neither. A custom backend may answer raw `audio/L16` PCM, which the harness wraps as WAV too.

The OpenAI and Gemini APIs publish no voice lists, so their speech models come without `voices` and the voice is typed. A request without a voice gets the vendor's usual default. OpenRouter lists the voices of its catalog.

Every model and voice field of the settings is an `AiSuggestInput`, a text input with a datalist where Tab completes a partial value to the first suggestion that starts with it and keeps focus. A second Tab, or a Tab with nothing to complete, moves on as usual. Apps can use the component, or bind Tab completion to their own inputs with `completeSuggestion`. `speechVoices(models, model)` gives the voices of a model in a list, and an empty list when the provider published none.

```vue
<AiSuggestInput v-model="voice" :suggestions="speechVoices(ai.state.speechModels[id]?.items, model)" placeholder="Voice" />
```

```ts
input.addEventListener("keydown", (e) => {
  const done = e.key === "Tab" && !e.shiftKey ? completeSuggestion(input.value, models.map((m) => m.id)) : null;
  if (done !== null) (e.preventDefault(), (input.value = done));
});
```

OpenRouter keys chat through its Responses API (`/api/v1/responses`, always with `store: false` and without `previous_response_id`, since OpenRouter keeps no state) with the models of `/api/v1/models/user` that write text and call tools. That list needs the key, so it also checks new keys. They make images through `/api/v1/images` with the models of `/api/v1/images/models` that take a text prompt, the size sent as the nearest aspect ratio. They speak through `/api/v1/audio/speech` with the models of the public `/api/v1/audio/speech/models`, which list the voices and formats and are kept for 5 minutes. A request asks for MP3 where the model has it, else WAV, else PCM that the harness wraps as WAV, and sends `instructions` only to models that take them. `createBrowserKeys({ appUrl, appName })` sets the `HTTP-Referer` and `X-OpenRouter-Title` attribution headers (`appUrl` defaults to the page's origin).

A 402 (no credits) limits the key for the requested model for an hour, for every service, and for the whole key when the request named no model.

The Codex sign-in makes images with `gpt-image-2` through the ChatGPT backend's Codex images endpoint. Sign in with ChatGPT makes none, because OpenAI answers its plan token on the Images API with "This ChatPass credential is not authorized for the requested operation". A service without the feature answers 404 `not_supported`, which the browser reads as no models. Vendor refusals keep their status and code, so a blocked prompt or a rate limit reads as such.

While an image model is chosen, the model gets the `generate_image` tool (`prompt`, `size`: `square` | `landscape` | `portrait`, `background`: `opaque` | `transparent`). It runs without asking, saves the image as a chat attachment (`attachment://...`, also in `ctx.files()` for `run_code` and the app's tools), returns the URI with the image, and the chat shows it in the tool call. A click opens it full size with a download button. An app or MCP tool of the same name replaces it.

Apps call the same models outside chats:

```ts
ai.imagesReady; // an image model is chosen and its connection connected
const { blob, mimeType, model } = await ai.generateImage("A lighthouse at dusk", { size: "landscape" }); // 1536x1024, square 1024x1024, portrait 1024x1536
ai.speechReady;
ai.speechVoices; // of the chosen speech model
const narration = await ai.synthesizeSpeech("Welcome to the lesson.", { voice: "marin", instructions: "calm and friendly" }); // { blob, mimeType, model, voice }
```

A page can let the user pick the model of each task. `ai.state.connections` lists the connections, and the usable ones have `enabled` and `connected` set. `ai.loadModels(id)` fills `ai.state.models[id]` with a connection's chat models, and `ai.loadMediaModels(id)` fills `ai.state.imageModels[id]` and `ai.state.speechModels[id]` (speech models with their voices). Each list is `{ items, loading, error }`. A site connection has `restricted` set for the uses whose lists hold only the models its admin allows, so a typed model id outside the list is refused there. `ai.complete`, `ai.completeResult`, `ai.generateImage` and `ai.synthesizeSpeech` take `connection` and `model` to run on a usable connection other than the chosen one. A model alone runs on the chosen connection. Images and speech need a model with a named connection, and chat falls back to the connection's chosen or first model.

```ts
const outline = await ai.complete(system, prompt, { connection: "site:google-studio", model: "gemini-3.5-flash" });
const cover = await ai.generateImage("A lighthouse at dusk", { connection: "openrouter", model: "otter/painter", size: "landscape" });
```

Assistant messages have a narrate button while a speech model is chosen. It reads the message aloud through the chosen speech model with its voice, the markdown as plain text without code blocks. Long messages go in chunks of up to 3000 characters, cut at paragraph or sentence ends, and the next chunk is made while the current one plays. A second click stops it.

## License

MIT
