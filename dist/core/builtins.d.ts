import type { NamespaceRegistry, ReadResult } from "./namespaces";
import type { HarnessTool } from "./tools";
export declare function formatRead(r: ReadResult): string;
/** isSkill tells skills apart, whose reads stay in the context */
export declare function readTool(registry: NamespaceRegistry, isSkill: (uri: string) => boolean): HarnessTool;
export declare const planTool: HarnessTool;
