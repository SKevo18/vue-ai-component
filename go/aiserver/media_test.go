package aiserver_test

import (
	"encoding/base64"
	"encoding/binary"
	"encoding/json"
	"net/http"
	"reflect"
	"testing"
	"time"

	"github.com/SKevo18/vue-ai-component/go/aiserver"
	"github.com/SKevo18/vue-ai-component/go/aiserver/aiservertest"
)

type mediaAnswer struct {
	Data []struct {
		B64      string `json:"b64_json"`
		MimeType string `json:"mime_type"`
	} `json:"data"`
}

func (e *env) media(user, path, body string) mediaAnswer {
	e.t.Helper()
	rec := e.call(user, http.MethodPost, path, body)
	e.expect(rec, http.StatusOK, "b64_json", path)
	var out mediaAnswer
	if err := json.Unmarshal(rec.Body.Bytes(), &out); err != nil || len(out.Data) != 1 {
		e.t.Fatalf("%s answer: %s", path, rec.Body.String())
	}
	return out
}

func jsonOf(t *testing.T, body []byte) map[string]any {
	t.Helper()
	var out map[string]any
	if err := json.Unmarshal(body, &out); err != nil {
		t.Fatalf("not JSON: %s", body)
	}
	return out
}

func TestCodexImages(t *testing.T) {
	f := aiservertest.NewVendors(t)
	f.Originator = "testapp"
	e := newEnv(t, false, []string{aiserver.OpenAICodex, aiserver.ClaudeCode}, f.BaseURLs())
	f.Lock()
	f.Access = "codex-token"
	f.Unlock()
	if err := e.store.Save(nil, "alice", aiserver.OpenAICodex, &aiserver.Credential{Access: "codex-token", Refresh: "rt", AccountID: "acct-1", ExpiresAt: time.Now().Add(time.Hour)}); err != nil {
		t.Fatal(err)
	}

	e.expect(e.call("alice", http.MethodGet, "/openai-codex/image-models", ""), http.StatusOK, `{"models":[{"id":"gpt-image-2","name":"gpt-image-2"}]}`, "codex image models")
	got := e.media("alice", "/openai-codex/images", `{"model":"gpt-image-2","prompt":" a red fox ","size":"1536x1024","quality":"high","background":"transparent"}`)
	if got.Data[0].B64 != aiservertest.Image || got.Data[0].MimeType != "image/png" {
		t.Fatalf("codex image = %+v", got)
	}
	f.Lock()
	req, body := f.LastReq, f.LastBody
	f.Unlock()
	if req.URL.Path != "/codex/images/generations" || req.Header.Get("Authorization") != "Bearer codex-token" || req.Header.Get("chatgpt-account-id") != "acct-1" || req.Header.Get("originator") != "testapp" {
		t.Fatalf("codex image request: %s %v", req.URL.Path, req.Header)
	}
	want := map[string]any{"prompt": "a red fox", "model": "gpt-image-2", "size": "1536x1024", "quality": "high", "background": "transparent", "n": float64(1)}
	if sent := jsonOf(t, body); !reflect.DeepEqual(sent, want) {
		t.Fatalf("codex image body = %v, want %v", sent, want)
	}

	e.expect(e.call("alice", http.MethodPost, "/openai-codex/images", `{"model":"gpt-image-2","prompt":"a forbidden fox"}`), http.StatusBadRequest, `"code":"moderation_blocked"`, "vendor refusal keeps its status and code")
	e.expect(e.call("alice", http.MethodPost, "/openai-codex/images", `{"model":"gpt-image-2","prompt":"  "}`), http.StatusUnprocessableEntity, "prompt", "empty prompt")
	e.expect(e.call("alice", http.MethodPost, "/openai-codex/images", `{"model":"gpt-image-2","prompt":"fox","size":"huge"}`), http.StatusUnprocessableEntity, "size", "malformed size")
	e.expect(e.call("bob", http.MethodPost, "/openai-codex/images", `{"model":"gpt-image-2","prompt":"fox"}`), http.StatusForbidden, "not_connected", "bob has no sign-in")

	for _, path := range []string{"/openai-codex/speech-models", "/anthropic-claude-code/image-models", "/anthropic-claude-code/speech-models"} {
		e.expect(e.call("alice", http.MethodGet, path, ""), http.StatusNotFound, `"code":"not_supported"`, path)
	}
	e.expect(e.call("alice", http.MethodPost, "/openai-codex/speech", `{"model":"tts-1","text":"hi"}`), http.StatusNotFound, `"code":"not_supported"`, "codex speech")

	e.allow(aiserver.ClaudeCode)
	e.expect(e.call("alice", http.MethodPost, "/openai-codex/images", `{"model":"gpt-image-2","prompt":"fox"}`), http.StatusForbidden, "oauth_disabled", "gated provider")
}

func TestChatGPTImages(t *testing.T) {
	issuer := aiservertest.NewIssuer(t)
	e := newEnv(t, false, []string{aiserver.OpenAIOAuth}, issuer.BaseURLs())
	if err := e.store.Save(nil, "alice", aiserver.OpenAIOAuth, &aiserver.Credential{Access: "at-1", Refresh: "rt-1", ExpiresAt: time.Now().Add(time.Hour)}); err != nil {
		t.Fatal(err)
	}
	e.expect(e.call("alice", http.MethodGet, "/openai-oauth/image-models", ""), http.StatusOK, `"id":"gpt-image-2"`, "chatgpt image models")
	if got := e.media("alice", "/openai-oauth/images", `{"model":"gpt-image-2","prompt":"fox"}`); got.Data[0].B64 != aiservertest.Image {
		t.Fatalf("chatgpt image = %+v", got)
	}
	issuer.Lock()
	auth := issuer.LastAuth
	issuer.Unlock()
	if auth != "Bearer at-1" {
		t.Fatalf("chatgpt image bearer = %q", auth)
	}
}

func TestKeyMedia(t *testing.T) {
	f := aiservertest.NewKeys(t)
	e := newSiteEnv(t, goodSite, nil, f.BaseURLs())
	last := func() (*http.Request, map[string]any) {
		f.Lock()
		defer f.Unlock()
		return f.Last, jsonOf(t, f.Body)
	}

	e.expect(e.call("alice", http.MethodGet, "/openai-platform/models", ""), http.StatusOK, `{"models":[{"id":"gpt-5","name":"gpt-5"},{"id":"o3","name":"o3"},{"id":"gpt-4o","name":"gpt-4o"}]}`, "chat models leave media out")
	e.expect(e.call("alice", http.MethodGet, "/openai-platform/image-models", ""), http.StatusOK, `{"models":[{"id":"gpt-image-1","name":"gpt-image-1"}]}`, "openai image models")
	rec := e.call("alice", http.MethodGet, "/openai-platform/speech-models", "")
	var speech struct {
		Models []struct {
			ID     string   `json:"id"`
			Voices []string `json:"voices"`
		} `json:"models"`
	}
	_ = json.Unmarshal(rec.Body.Bytes(), &speech)
	if len(speech.Models) != 3 || speech.Models[0].ID != "gpt-4o-mini-tts" || speech.Models[1].ID != "tts-1-hd" || speech.Models[2].ID != "tts-1" || speech.Models[0].Voices[0] != "marin" || speech.Models[2].Voices[0] != "alloy" {
		t.Fatalf("openai speech models: %s", rec.Body.String())
	}

	if got := e.media("alice", "/openai-platform/images", `{"model":"gpt-image-1","prompt":"fox","size":"1024x1024"}`); got.Data[0].B64 != aiservertest.Image {
		t.Fatalf("openai image = %+v", got)
	}
	if req, sent := last(); req.URL.Path != "/v1/images/generations" || req.Header.Get("Authorization") != "Bearer good" || sent["n"] != float64(1) || sent["size"] != "1024x1024" || sent["background"] != nil {
		t.Fatalf("openai image request: %s %v", req.URL.Path, sent)
	}

	got := e.media("alice", "/openai-platform/speech", `{"model":"tts-1","text":"Ahoj","instructions":"calm"}`)
	if got.Data[0].MimeType != "audio/mpeg" || got.Data[0].B64 != base64.StdEncoding.EncodeToString([]byte(aiservertest.Speech)) {
		t.Fatalf("openai speech = %+v", got)
	}
	if req, sent := last(); req.URL.Path != "/v1/audio/speech" || sent["input"] != "Ahoj" || sent["voice"] != "alloy" || sent["response_format"] != "mp3" || sent["instructions"] != nil {
		t.Fatalf("tts-1 request takes no instructions: %v", sent)
	}
	e.media("alice", "/openai-platform/speech", `{"model":"gpt-4o-mini-tts","text":"Ahoj","instructions":"calm","format":"wav"}`)
	if _, sent := last(); sent["voice"] != "marin" || sent["instructions"] != "calm" || sent["response_format"] != "wav" {
		t.Fatalf("gpt-4o-mini-tts request: %v", sent)
	}

	e.expect(e.call("alice", http.MethodGet, "/google-studio/image-models", ""), http.StatusOK, `{"models":[{"id":"gemini-2.5-flash-image","name":"Nano Banana"}]}`, "gemini image models")
	e.expect(e.call("alice", http.MethodGet, "/google-studio/speech-models", ""), http.StatusOK, `{"models":[{"id":"gemini-2.5-flash-preview-tts","name":"Flash TTS","voices":["Kore",`, "gemini speech models")
	e.media("alice", "/google-studio/images", `{"model":"gemini-2.5-flash-image","prompt":"fox","size":"1536x1024"}`)
	req, sent := last()
	config, _ := sent["generationConfig"].(map[string]any)
	if req.URL.Path != "/v1beta/models/gemini-2.5-flash-image:generateContent" || req.Header.Get("x-goog-api-key") != "good" || !reflect.DeepEqual(config, map[string]any{"responseModalities": []any{"IMAGE"}, "imageConfig": map[string]any{"aspectRatio": "3:2"}}) {
		t.Fatalf("gemini image request: %s %v", req.URL.Path, sent)
	}
	e.expect(e.call("alice", http.MethodPost, "/google-studio/images", `{"model":"gemini-2.5-flash-image","prompt":"refuse this"}`), http.StatusUnprocessableEntity, "I cannot draw that.", "text without an image")

	got = e.media("alice", "/google-studio/speech", `{"model":"gemini-2.5-flash-preview-tts","text":"Ahoj","instructions":"Read calmly:"}`)
	_, sent = last()
	contents, _ := json.Marshal(sent["contents"])
	if string(contents) != `[{"parts":[{"text":"Read calmly: Ahoj"}],"role":"user"}]` {
		t.Fatalf("gemini speech contents: %s", contents)
	}
	if voice, _ := json.Marshal(sent["generationConfig"]); string(voice) != `{"responseModalities":["AUDIO"],"speechConfig":{"voiceConfig":{"prebuiltVoiceConfig":{"voiceName":"Kore"}}}}` {
		t.Fatalf("gemini speech config: %s", voice)
	}
	wav, err := base64.StdEncoding.DecodeString(got.Data[0].B64)
	pcm, _ := base64.StdEncoding.DecodeString(aiservertest.PCM)
	if err != nil || got.Data[0].MimeType != "audio/wav" || len(wav) != 44+len(pcm) || string(wav[:4]) != "RIFF" || string(wav[8:16]) != "WAVEfmt " ||
		binary.LittleEndian.Uint32(wav[24:]) != 24000 || binary.LittleEndian.Uint32(wav[40:]) != uint32(len(pcm)) || string(wav[44:]) != string(pcm) {
		t.Fatalf("gemini speech is not the PCM as WAV: %s %x", got.Data[0].MimeType, wav)
	}

	e.media("alice", "/google-studio/speech", `{"model":"gemini-3.8-flash-tts","text":"Ahoj","instructions":"Read calmly:","voice":"Charon"}`)
	_, sent = last()
	if contents, _ := json.Marshal(sent["contents"]); string(contents) != `[{"parts":[{"speech_metadata":{"style":"Read calmly"},"text":"Ahoj"}],"role":"user"}]` {
		t.Fatalf("gemini 3.8 speech reads the style aloud: %s", contents)
	}
	if config, _ := json.Marshal(sent["generationConfig"]); string(config) != `{"responseModalities":["AUDIO"],"speechConfig":{"voiceConfig":{"voice":"Charon"}}}` {
		t.Fatalf("gemini 3.8 voice: %s", config)
	}

	e.expect(e.call("alice", http.MethodGet, "/anthropic-claude-platform/image-models", ""), http.StatusNotFound, `"code":"not_supported"`, "anthropic images")
	e.expect(e.call("alice", http.MethodPost, "/openai-platform/speech", `{"model":"tts-1","text":"hi","voice":"no voice"}`), http.StatusUnprocessableEntity, "voice", "malformed voice")
}
