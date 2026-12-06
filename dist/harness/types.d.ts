import type { MaybeRefOrGetter } from "vue";
import type { AiBackend, AiConnection, AiModel, ImageQuality } from "../backend/types";
import type { BrowserToolHost } from "../browser/tool-host";
import type { Activity } from "../core/agent";
import type { ApprovalPreviewHook, ApprovalPreviewState } from "../core/approval";
import type { PdfOptions } from "../core/attachments";
import type { Approval, Entry, ImageRef, ResourceRef } from "../core/entries";
import type { LocalNamespace, NamespaceRegistry, ReadOptions, ReadResult } from "../core/namespaces";
import type { PlanStep } from "../core/plan";
import type { PromptSkill } from "../core/prompt";
import type { AttachedFile, HarnessTool } from "../core/tools";
import type { AiErrorKind } from "../core/types";
import type { Locale, MessageOverrides, Translate } from "../i18n";
import type { McpClient } from "../mcp/client";
import type { McpServerConfig, McpServerFailure, McpServerState } from "../mcp/servers";
import type { ImageShape } from "../providers/media";
import type { ConversationMeta, ConversationStore } from "../stores/conversations";
import type { AiPreferences, PreferencesStore } from "../stores/preferences";
export type { AttachedFile };
export type ContextItem = ResourceRef;
export interface Suggestion {
    label: string;
    prompt: string;
    resources?: ResourceRef[];
}
export interface AiOptions {
    backend: AiBackend;
    /**
     * keyed by server id; tools two servers share are offered as `<id>__<tool>`. An entry's `name` is what notices
     * call the server, by default its id.
     */
    mcp?: Readonly<Record<string, McpServerConfig>>;
    toolHost?: BrowserToolHost;
    /**
     * tools that run in this tab, offered next to the MCP tools with the same approval model (`approval` per tool). A
     * tool named like an MCP tool replaces it; `read` and `update_plan` stay built in.
     */
    tools?: HarnessTool[];
    name?: string;
    /** keep it stable between runs so prompt caching works */
    instructions?: MaybeRefOrGetter<string | undefined>;
    context?: MaybeRefOrGetter<ContextItem[]>;
    searchResources?(query: string, signal: AbortSignal): Promise<ResourceRef[]>;
    openResource?(uri: string): void;
    openSettings?(): void;
    namespaces?: LocalNamespace[];
    skills?: PromptSkill[];
    suggestions?: MaybeRefOrGetter<Suggestion[]>;
    conversations?: ConversationStore;
    preferences?: PreferencesStore;
    /** prefix of localStorage keys and the IndexedDB name, default `ai:` */
    storagePrefix?: string;
    locale?: MaybeRefOrGetter<Locale | string | undefined>;
    messages?: Partial<Record<Locale, MessageOverrides>>;
    pdf?: PdfOptions;
    /**
     * replaces the built-in renderer; its output is still sanitised and remote images are dropped. Resource URIs are
     * not linked for you: emit `<a data-ai-resource="uri">` to make them open resources.
     */
    markdown?: (source: string) => string;
    approvalPreview?: ApprovalPreviewHook;
}
export interface ResourcePreview {
    uri: string;
    original?: AttachedFile;
}
export interface PendingApproval extends ApprovalPreviewState {
    toolCallId: string;
    tool: string;
    title?: string;
    approval: Approval;
    args: Record<string, unknown>;
}
/** for confirm-tier tools, which ask every time, "always" counts as "approve" */
export type Decision = "approve" | "always" | "deny";
export interface ModelList {
    items: AiModel[];
    loading: boolean;
    error: string;
}
export interface ChatError {
    kind: AiErrorKind | "tools";
    message: string;
    /** with kind `tools`, the servers whose tools are left out */
    failures?: McpServerFailure[];
}
export interface ComposeOptions {
    resources?: ResourceRef[];
    send?: boolean;
}
export interface PickerItem extends ResourceRef {
    group: "context" | "resources" | "skills" | "results";
    description?: string;
}
/** a connection and one of its models */
export interface MediaChoice {
    connection: string;
    model: string;
}
export interface GenerateImageOptions {
    /** a usable connection to draw with instead of the one chosen in the settings. It needs `model` too. A model alone applies to the chosen connection. */
    connection?: string;
    model?: string;
    /** square is 1024x1024, landscape 1536x1024, portrait 1024x1536 */
    size?: ImageShape;
    background?: "opaque" | "transparent";
    quality?: ImageQuality;
    signal?: AbortSignal;
}
export interface CompleteOptions {
    /** a usable connection to run on instead of the chosen one, with `model` or its chosen or first model */
    connection?: string;
    /** the model to run, on the named connection or else on the chosen one */
    model?: string;
    signal?: AbortSignal;
    /** each piece of the answer's text as it streams */
    onDelta?: (text: string) => void;
}
export interface GeneratedImage {
    blob: Blob;
    mimeType: string;
    model: string;
}
export interface SynthesizeSpeechOptions {
    /** a usable connection to speak with instead of the one chosen in the settings. It needs `model` too. A model alone applies to the chosen connection. */
    connection?: string;
    model?: string;
    /** default the voice chosen in the settings for the chosen model, else the model's first */
    voice?: string;
    /** how to read the text, for example "calm and friendly" */
    instructions?: string;
    signal?: AbortSignal;
}
export interface SynthesizedSpeech {
    blob: Blob;
    mimeType: string;
    model: string;
    voice: string;
}
export interface AiState {
    connections: AiConnection[];
    connectionsLoaded: boolean;
    connectionsError: string;
    models: Record<string, ModelList>;
    /** the image models of each connection, listed while it is usable */
    imageModels: Record<string, ModelList>;
    speechModels: Record<string, ModelList>;
    preferences: AiPreferences;
    conversationId: string;
    title: string;
    entries: Entry[];
    attached: ResourceRef[];
    dismissed: string[];
    allowedTools: string[];
    chatAutoApprove: boolean;
    running: boolean;
    activity: Activity;
    runStartedAt: number;
    error: ChatError | null;
    approval: PendingApproval | null;
    history: ConversationMeta[];
    draft: string;
    mcp: Record<string, McpServerState>;
    /** identifies the MCP failures the user closed; their notice stays hidden until they change */
    dismissedTools: string;
    storageError: string;
    adding: string[];
    attachError: string;
    toolTitles: Record<string, string>;
    focusRequest: number;
    preview: ResourcePreview | null;
}
export interface Ai {
    readonly state: AiState;
    readonly t: Translate;
    readonly locale: () => Locale;
    readonly options: AiOptions;
    readonly mcp: Readonly<Record<string, McpClient>>;
    readonly namespaces: NamespaceRegistry;
    readonly toolHost: BrowserToolHost | null;
    readonly connection: AiConnection | null;
    readonly model: string;
    readonly ready: boolean;
    readonly plan: PlanStep[] | null;
    readonly chips: ResourceRef[];
    readonly suggestions: Suggestion[];
    /** an image model is chosen and its connection is connected */
    readonly imagesReady: boolean;
    readonly imageConnection: AiConnection | null;
    readonly imageModel: string;
    /** a speech model is chosen and its connection is connected */
    readonly speechReady: boolean;
    readonly speechConnection: AiConnection | null;
    readonly speechModel: string;
    /** the voices of the chosen speech model, the default first */
    readonly speechVoices: string[];
    readonly speechVoice: string;
    init(): Promise<void>;
    refreshConnections(): Promise<void>;
    loadModels(id: string, refresh?: boolean): Promise<void>;
    select(id: string, model?: string): Promise<void>;
    /** null turns images off, which also hides the image tool */
    selectImageModel(choice: MediaChoice | null): Promise<void>;
    selectSpeechModel(choice: MediaChoice | null): Promise<void>;
    selectSpeechVoice(voice: string): Promise<void>;
    /** lists the image and speech models of a usable connection */
    loadMediaModels(id: string, refresh?: boolean): Promise<void>;
    generateImage(prompt: string, options?: GenerateImageOptions): Promise<GeneratedImage>;
    synthesizeSpeech(text: string, options?: SynthesizeSpeechOptions): Promise<SynthesizedSpeech>;
    setPreferences(patch: Partial<AiPreferences>): Promise<void>;
    send(text?: string): Promise<void>;
    compose(text: string, options?: ComposeOptions): Promise<void>;
    retry(): Promise<void>;
    stop(): void;
    decide(decision: Decision): void;
    /**
     * closes a notice and keeps the chat usable: no argument closes the chat's error (a tools error also hides the
     * tools notice), `"tools"` the notice about unavailable MCP tools, `"storage"` the storage notice
     */
    dismissError(notice?: "tools" | "storage"): void;
    setChatAutoApprove(on: boolean): void;
    resetAllowedTools(): void;
    newChat(): Promise<void>;
    openChat(id: string): Promise<void>;
    removeChat(id: string): Promise<void>;
    renameChat(id: string, title: string): Promise<void>;
    loadHistory(): Promise<void>;
    flush(): Promise<void>;
    searchHistory(query: string, cache?: Map<string, string>): Promise<ConversationMeta[]>;
    attachFiles(files: Iterable<File>): Promise<void>;
    attachText(text: string, name: string): Promise<ResourceRef | null>;
    attach(ref: ResourceRef): void;
    detach(uri: string): void;
    tools(refresh?: boolean): Promise<HarnessTool[]>;
    pickerItems(query: string, signal: AbortSignal): Promise<PickerItem[]>;
    read(uri: string, options?: ReadOptions): Promise<ReadResult>;
    imageUrl(ref: ImageRef): Promise<string>;
    openResource(uri: string): void;
    previewResource(uri: string): void;
    closePreview(): void;
    complete(system: string, user: string, options?: CompleteOptions): Promise<string>;
    completeResult(system: string, user: string, options?: CompleteOptions): Promise<{
        text: string;
        truncated: boolean;
    }>;
    files(): Promise<AttachedFile[]>;
    removeAllChats(): Promise<void>;
    /** debugging JSON with entries, the system prompt and tool definitions; attachment bytes, keys and tokens stay out */
    exportConversation(id?: string): Promise<{
        filename: string;
        json: string;
    }>;
}
