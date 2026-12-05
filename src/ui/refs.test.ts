import { describe, expect, it } from "vitest";
import { splitRefs } from "./refs";

const one = { uri: "note://1", label: "One" };
const twelve = { uri: "note://12", label: "Twelve" };

describe("splitRefs", () => {
  it("finds each URI as a word of its own, also before punctuation, and prefers the longest", () => {
    expect(splitRefs("See note://12, then (note://1).", [one, twelve])).toEqual(["See ", twelve, ", then (", one, ")."]);
  });

  it("leaves URIs that run on into a longer URI or word as text", () => {
    expect(splitRefs("note://123 and xnote://1 and note://1/a", [one])).toEqual(["note://123 and xnote://1 and note://1/a"]);
  });
});
