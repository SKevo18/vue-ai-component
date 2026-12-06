import { describe, expect, it } from "vitest";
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
