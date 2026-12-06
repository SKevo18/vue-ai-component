import { flushPromises, mount } from "@vue/test-utils";
import { describe, expect, it } from "vitest";
import type { ServiceSettings } from "../backend/services";
import { createTranslator } from "../i18n";
import AiServiceSettings from "./AiServiceSettings.vue";

const { t } = createTranslator("en");

describe("AiServiceSettings", () => {
  it("suggests the voices of the default speech model from the loaded list", async () => {
    const speech = [
      { id: "otter-tts", voices: ["ollie", "bea"] },
      { id: "badger-tts", voices: ["nadine"] },
    ];
    const wrapper = mount(AiServiceSettings, {
      props: {
        t,
        id: "burrow",
        modelValue: { speech: { model: "otter-tts" } } as ServiceSettings,
        "onUpdate:modelValue": (v: ServiceSettings) => wrapper.setProps({ modelValue: v }),
        loadModels: async (use) => (use === "speech" ? speech : []),
      },
    });
    const voiceField = wrapper.findAll("label.ai-use-field").find((l) => l.text().startsWith(t("serviceSettings.voice")));
    await voiceField?.get("input").trigger("focus");
    await flushPromises();
    const voices = () => voiceField?.findAll("datalist option").map((o) => o.attributes("value"));
    expect(voices()).toEqual(["ollie", "bea"]);
    await wrapper.setProps({ modelValue: { speech: { model: "badger-tts" } } });
    expect(voices()).toEqual(["nadine"]);
    await wrapper.setProps({ modelValue: { speech: { model: "weasel-tts" } } });
    expect(voices()).toEqual([]);
  });
});
