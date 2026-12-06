import { describe, expect, it, vi } from "vitest";
import { responsesEvents, sseResponse } from "../../test/fake-provider";
import { componentAi } from "../../test/component-ai";
import type { AiConnection } from "../backend/types";

const connection = (id: string, kind: AiConnection["kind"], over: Partial<AiConnection> = {}): AiConnection => ({ id, kind, dialect: "responses", name: id, connected: true, enabled: true, ...over });

describe("default connection", () => {
  it("prefers a sign-in, then an own key, then the site, keeping the order within a kind", async () => {
    const list = [
      connection("site:burrow", "site"),
      connection("own-otter", "key"),
      connection("own-badger", "key"),
      connection("plan-heron", "subscription", { connected: false }),
      connection("plan-otter", "subscription"),
      connection("plan-badger", "subscription"),
    ];
    const ai = componentAi({}, {}, list);
    await ai.init();
    expect(ai.connection?.id).toBe("plan-otter");

    const keysAndSite = componentAi({}, {}, list.filter((c) => c.kind !== "subscription"));
    await keysAndSite.init();
    expect(keysAndSite.connection?.id).toBe("own-otter");

    const siteOnly = componentAi({}, {}, [connection("site:burrow", "site", { enabled: false }), connection("site:den", "site")]);
    await siteOnly.init();
    expect(siteOnly.connection?.id).toBe("site:den");
  });

  it("keeps the chosen connection over the precedence", async () => {
    const ai = componentAi({ preferences: { load: async () => ({ connection: "site:burrow" }), save: async () => undefined } }, {}, [connection("site:burrow", "site"), connection("plan-otter", "subscription")]);
    await ai.init();
    expect(ai.connection?.id).toBe("site:burrow");
  });
});

describe("requests on a named connection", () => {
  const list = [connection("plan-otter", "subscription"), connection("site:burrow", "site")];

  it("runs a completion on the named connection and model, or the named model on the chosen connection", async () => {
    const sent: { id: string; model: string }[] = [];
    const ai = componentAi({}, { transport: (id) => async (request) => (sent.push({ id, model: String(request.body.model) }), sseResponse(responsesEvents({ text: "Badgers dig." }))) }, list);
    await ai.init();
    expect(await ai.complete("Be brief.", "What do badgers do?", { connection: "site:burrow", model: "otter-large" })).toBe("Badgers dig.");
    await ai.complete("Be brief.", "Again?", { model: "otter-small" });
    await ai.complete("Be brief.", "Once more?", { connection: "site:burrow" });
    expect(sent).toEqual([
      { id: "site:burrow", model: "otter-large" },
      { id: "plan-otter", model: "otter-small" },
      { id: "site:burrow", model: "otter-1" },
    ]);
    await expect(ai.complete("Be brief.", "Hi", { connection: "site:missing", model: "otter-large" })).rejects.toMatchObject({ kind: "bad_request" });
  });

  it("draws an image with the named connection and model", async () => {
    const generateImage = vi.fn(async () => ({ data: "cG5n", mimeType: "image/png" }));
    const ai = componentAi({}, { generateImage, imageModels: async () => [{ id: "painter-1" }] }, list);
    await ai.init();
    await ai.generateImage("an otter", { connection: "site:burrow", model: "painter-2", size: "landscape" });
    expect(generateImage).toHaveBeenLastCalledWith("site:burrow", { model: "painter-2", prompt: "an otter", size: "1536x1024" }, undefined);
    await expect(ai.generateImage("an otter", { connection: "site:burrow" })).rejects.toMatchObject({ kind: "bad_request" });
  });
});
