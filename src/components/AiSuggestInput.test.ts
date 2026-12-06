import { mount } from "@vue/test-utils";
import { describe, expect, it } from "vitest";
import AiSuggestInput from "./AiSuggestInput.vue";

function tab(el: Element): boolean {
  const event = new KeyboardEvent("keydown", { key: "Tab", bubbles: true, cancelable: true });
  el.dispatchEvent(event);
  return event.defaultPrevented;
}

describe("AiSuggestInput", () => {
  it("completes a partial value on Tab and lets a second Tab move on", async () => {
    const wrapper = mount(AiSuggestInput, {
      props: { modelValue: "", suggestions: ["otter-small", "otter-large", "badger-1"], "onUpdate:modelValue": (v: string) => wrapper.setProps({ modelValue: v }) },
    });
    const input = wrapper.get("input");
    await input.setValue("OTTER-L");
    expect(tab(input.element)).toBe(true);
    await wrapper.vm.$nextTick();
    expect(input.element.value).toBe("otter-large");
    expect(tab(input.element)).toBe(false);
    await input.setValue("weasel");
    expect(tab(input.element)).toBe(false);
    expect(wrapper.findAll("datalist option").map((o) => o.attributes("value"))).toEqual(["otter-small", "otter-large", "badger-1"]);
  });
});
