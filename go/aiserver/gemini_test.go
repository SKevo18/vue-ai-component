package aiserver

import (
	"slices"
	"testing"
)

func TestGeminiModelLists(t *testing.T) {
	ids := []string{"nano-banana-zorp-preview", "lyria-9", "gemma-9-it", "gemini-flash-latest", "gemini-9.1-transcribe", "gemini-9.2-pro", "gemini-9.10-flash", "gemini-9.9-flash", "gemini-9.10-flash-preview", "gemini-9.1-flash-image", "gemini-9.1-flash-tts"}
	var kinds []string
	var chat []modelInfo
	for _, id := range ids {
		kinds = append(kinds, geminiKind(id))
		if geminiKind(id) == "chat" {
			chat = append(chat, modelInfo{ID: id})
		}
	}
	if want := []string{"image", "", "", "chat", "", "chat", "chat", "chat", "chat", "image", "speech"}; !slices.Equal(kinds, want) {
		t.Fatalf("kinds %v, want %v", kinds, want)
	}
	slices.SortStableFunc(chat, geminiOrder)
	var order []string
	for _, m := range chat {
		order = append(order, m.ID)
	}
	if want := []string{"gemini-9.10-flash", "gemini-9.9-flash", "gemini-9.2-pro", "gemini-flash-latest", "gemini-9.10-flash-preview"}; !slices.Equal(order, want) {
		t.Fatalf("order %v, want %v", order, want)
	}
}

func TestVoiceFirstMatchesCase(t *testing.T) {
	got := voiceFirst([]string{"Zorp", "Charon", "Blip"}, "charon")
	if want := []string{"Charon", "Zorp", "Blip"}; !slices.Equal(got, want) {
		t.Fatalf("voices %v, want %v", got, want)
	}
	if got := voiceFirst([]string{"Zorp"}, "glorp"); !slices.Equal(got, []string{"glorp", "Zorp"}) {
		t.Fatalf("unknown voice %v", got)
	}
}
