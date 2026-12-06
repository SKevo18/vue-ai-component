import { describe, expect, it } from "vitest";
import { completeSuggestion, speechVoices } from "./suggest";

describe("completeSuggestion", () => {
  const voices = ["Charon", "Chiron", { value: "badger-deep", label: "Badger" }];

  it("completes a partial value to the first suggestion that starts with it, ignoring case", () => {
    expect(completeSuggestion("ch", voices)).toBe("Charon");
    expect(completeSuggestion("CHI", voices)).toBe("Chiron");
    expect(completeSuggestion("bad", voices)).toBe("badger-deep");
    expect(completeSuggestion("charon", voices)).toBe("Charon");
  });

  it("has nothing to complete for an empty value, no match or a finished value", () => {
    expect(completeSuggestion("  ", voices)).toBeNull();
    expect(completeSuggestion("otter", voices)).toBeNull();
    expect(completeSuggestion("Charon", voices)).toBeNull();
  });
});

describe("speechVoices", () => {
  it("gives the voices of the named model only", () => {
    const models = [{ id: "otter-tts", voices: ["ollie", "bea"] }, { id: "badger-tts" }];
    expect(speechVoices(models, "otter-tts")).toEqual(["ollie", "bea"]);
    expect(speechVoices(models, "badger-tts")).toEqual([]);
    expect(speechVoices(undefined, "otter-tts")).toEqual([]);
  });
});
