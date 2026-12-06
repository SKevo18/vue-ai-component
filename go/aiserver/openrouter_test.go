package aiserver_test

import (
	"encoding/base64"
	"encoding/binary"
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"reflect"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/SKevo18/vue-ai-component/go/aiserver"
)

// fakeOpenRouter plays OpenRouter's API. It accepts the key sk-or-otter, answers sk-or-broke with a 402 on every
// paid request like an account without credits, and the model otter/busy with a 429. The speech catalog is public like OpenRouter's.
type fakeOpenRouter struct {
	url      string
	mu       sync.Mutex
	last     *http.Request
	body     map[string]any
	catalogs int
}

func newFakeOpenRouter(t *testing.T) *fakeOpenRouter {
	f := &fakeOpenRouter{}
	srv := httptest.NewServer(f)
	t.Cleanup(srv.Close)
	f.url = srv.URL
	return f
}

func (f *fakeOpenRouter) sent() (*http.Request, map[string]any) {
	f.mu.Lock()
	defer f.mu.Unlock()
	return f.last, f.body
}

func (f *fakeOpenRouter) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	raw, _ := io.ReadAll(r.Body)
	var body map[string]any
	_ = json.Unmarshal(raw, &body)
	f.mu.Lock()
	f.last, f.body = r.Clone(r.Context()), body
	if r.URL.Path == "/v1/audio/speech/models" {
		f.catalogs++
	}
	f.mu.Unlock()
	w.Header().Set("Content-Type", "application/json")
	if r.URL.Path == "/v1/audio/speech/models" {
		_, _ = io.WriteString(w, `{"data":[
			{"id":"otter/mp3-voice","name":"Otter MP3","output_modalities":[{"type":"speech","supported_parameters":{"voice":{"type":"enum","values":["Pip","Squeak"]},"response_format":{"type":"enum","values":["mp3","pcm"]}}}]},
			{"id":"google/otter-tts","name":"Otter TTS","output_modalities":[{"type":"speech","supported_parameters":{"voice":{"type":"enum","values":["Kore","Charon"]},"response_format":{"type":"enum","values":["pcm","wav"]},"instructions":{"type":"unknown"}}}]},
			{"id":"heygen/otter-voice","name":"Otter HeyGen","output_modalities":[{"type":"speech","supported_parameters":{"voice":{"type":"enum","values":["nadine"]},"response_format":{"type":"enum","values":["pcm"]}}}]},
			{"id":"otter/rated","name":"Otter Rated","output_modalities":[{"type":"speech","supported_parameters":{"voice":{"type":"unknown"},"response_format":{"type":"enum","values":["pcm"]}}}]}]}`)
		return
	}
	switch r.Header.Get("Authorization") {
	case "Bearer sk-or-otter":
	case "Bearer sk-or-broke":
		if model, _ := body["model"].(string); r.Method == http.MethodPost && !strings.HasSuffix(model, ":free") {
			w.WriteHeader(http.StatusPaymentRequired)
			_, _ = io.WriteString(w, `{"error":{"code":402,"message":"Insufficient credits. Add more using https://openrouter.ai/credits"}}`)
			return
		}
	default:
		w.WriteHeader(http.StatusUnauthorized)
		_, _ = io.WriteString(w, `{"error":{"message":"User not found.","code":401}}`)
		return
	}
	if body["model"] == "otter/busy" {
		w.Header().Set("Retry-After", "30")
		w.WriteHeader(http.StatusTooManyRequests)
		_, _ = io.WriteString(w, `{"error":{"code":429,"message":"Rate limit exceeded"}}`)
		return
	}
	switch r.URL.Path {
	case "/v1/models/user":
		_, _ = io.WriteString(w, `{"data":[
			{"id":"otter/chat-tools","name":"Otter Chat","architecture":{"output_modalities":["text"]},"supported_parameters":["temperature","tools"]},
			{"id":"otter/chat-plain","name":"Otter Plain","architecture":{"output_modalities":["text"]},"supported_parameters":["temperature"]}]}`)
	case "/v1/responses":
		w.Header().Set("Content-Type", "text/event-stream")
		_, _ = io.WriteString(w, ": OPENROUTER PROCESSING\n\ndata: {\"type\":\"response.output_text.delta\",\"delta\":\"otter\"}\n\n")
	case "/v1/images/models":
		_, _ = io.WriteString(w, `{"data":[{"id":"otter/painter","name":"Otter Painter"}]}`)
	case "/v1/images":
		_, _ = io.WriteString(w, `{"created":1,"data":[{"b64_json":"b3R0ZXI=","media_type":"image/webp"}]}`)
	case "/v1/audio/speech":
		switch body["response_format"] {
		case "mp3":
			w.Header().Set("Content-Type", "audio/mpeg")
			_, _ = io.WriteString(w, "otter-mp3")
		case "wav":
			w.Header().Set("Content-Type", "audio/wav")
			_, _ = io.WriteString(w, "RIFF-otter")
		default:
			w.Header().Set("Content-Type", "audio/pcm")
			if body["model"] == "otter/rated" {
				w.Header().Set("Content-Type", "audio/pcm; rate=16000")
			}
			_, _ = w.Write([]byte{1, 2, 3, 4})
		}
	default:
		w.WriteHeader(http.StatusNotFound)
	}
}

func openrouterEnv(t *testing.T, f *fakeOpenRouter, doc string) *siteEnv {
	t.Helper()
	return newSiteEnv(t, doc, func(c *aiserver.Config) {
		c.AppURL = "https://otter.example"
		c.BaseURLs = map[string]string{"openrouter": f.url}
	})
}

func TestOpenRouterChatAndImages(t *testing.T) {
	f := newFakeOpenRouter(t)
	e := openrouterEnv(t, f, keysDoc(aiserver.OpenRouter, "sk-or-otter"))

	e.expect(e.call("alice", http.MethodGet, "/status", ""), http.StatusOK, `"openrouter":{"kind":"site","enabled":true,"connected":true`, "status")
	e.expect(e.call("alice", http.MethodGet, "/openrouter/models", ""), http.StatusOK, `{"models":[{"id":"otter/chat-tools","name":"Otter Chat"}]}`, "chat models that take tools")
	rec := e.call("alice", http.MethodPost, "/openrouter/chat", `{"model":"otter/chat-tools","input":[],"store":true,"previous_response_id":"r1","stream":true}`)
	e.expect(rec, http.StatusOK, `"delta":"otter"`, "chat streams")
	req, sent := f.sent()
	if req.URL.Path != "/v1/responses" || req.Header.Get("Authorization") != "Bearer sk-or-otter" || req.Header.Get("HTTP-Referer") != "https://otter.example" || req.Header.Get("X-OpenRouter-Title") != "Test App" {
		t.Fatalf("chat request: %s %v", req.URL.Path, req.Header)
	}
	if sent["store"] != false || sent["previous_response_id"] != nil || sent["model"] != "otter/chat-tools" {
		t.Fatalf("chat body = %v", sent)
	}

	e.expect(e.call("alice", http.MethodGet, "/openrouter/image-models", ""), http.StatusOK, `{"models":[{"id":"otter/painter","name":"Otter Painter"}]}`, "image models")
	got := e.media("alice", "/openrouter/images", `{"model":"otter/painter","prompt":"an otter","size":"1536x1024","quality":"high"}`)
	if got.Data[0].B64 != "b3R0ZXI=" || got.Data[0].MimeType != "image/webp" {
		t.Fatalf("image = %+v", got)
	}
	want := map[string]any{"model": "otter/painter", "prompt": "an otter", "n": float64(1), "aspect_ratio": "3:2", "quality": "high"}
	if _, sent := f.sent(); !reflect.DeepEqual(sent, want) {
		t.Fatalf("image body = %v, want %v", sent, want)
	}
}

func TestOpenRouterSpeech(t *testing.T) {
	f := newFakeOpenRouter(t)
	e := openrouterEnv(t, f, keysDoc(aiserver.OpenRouter, "sk-or-otter"))
	e.expect(e.call("admin", http.MethodPut, "/admin/site", `{"services":{"openrouter":{"settings":{"speech":{"voice":"Squeak"}}}}}`), http.StatusOK, "", "settings")
	e.expect(e.call("alice", http.MethodGet, "/openrouter/speech-models", ""), http.StatusOK, `{"id":"otter/mp3-voice","name":"Otter MP3","voices":["Squeak","Pip"]}`, "speech models with the settings voice first")

	cases := []struct {
		name, request string
		format        string
		voice         any
		instructions  any
		mime          string
		audio         []byte
	}{
		{"mp3 when offered, no instructions for a model without them", `{"model":"otter/mp3-voice","text":"Ahoj","voice":"Pip","instructions":"calm"}`, "mp3", "Pip", nil, "audio/mpeg", []byte("otter-mp3")},
		{"the settings voice", `{"model":"otter/mp3-voice","text":"Ahoj"}`, "mp3", "Squeak", nil, "audio/mpeg", []byte("otter-mp3")},
		{"wav without mp3, with instructions", `{"model":"google/otter-tts","text":"Ahoj","voice":"Kore","instructions":"calm"}`, "wav", "Kore", "calm", "audio/wav", []byte("RIFF-otter")},
		{"a colon voice id", `{"model":"otter/rated","text":"Ahoj","voice":"cs-CZ-Grant:MAI-Voice-2.1"}`, "pcm", "cs-CZ-Grant:MAI-Voice-2.1", nil, "audio/wav", nil},
	}
	for _, tc := range cases {
		got := e.media("alice", "/openrouter/speech", tc.request)
		_, sent := f.sent()
		if sent["response_format"] != tc.format || sent["voice"] != tc.voice || sent["instructions"] != tc.instructions {
			t.Fatalf("%s: speech body = %v", tc.name, sent)
		}
		audio, _ := base64.StdEncoding.DecodeString(got.Data[0].B64)
		if got.Data[0].MimeType != tc.mime || tc.audio != nil && string(audio) != string(tc.audio) {
			t.Fatalf("%s: answer %s %q", tc.name, got.Data[0].MimeType, audio)
		}
	}

	rates := map[string]uint32{"heygen/otter-voice": 44100, "otter/rated": 16000, "otter/unlisted": 24000}
	for model, rate := range rates {
		got := e.media("alice", "/openrouter/speech", `{"model":"`+model+`","text":"Ahoj","voice":"nadine"}`)
		wav, _ := base64.StdEncoding.DecodeString(got.Data[0].B64)
		if got.Data[0].MimeType != "audio/wav" || string(wav[:4]) != "RIFF" || binary.LittleEndian.Uint32(wav[24:]) != rate || string(wav[44:]) != "\x01\x02\x03\x04" {
			t.Fatalf("%s: PCM as WAV = %s %x", model, got.Data[0].MimeType, wav)
		}
	}
	f.mu.Lock()
	catalogs := f.catalogs
	f.mu.Unlock()
	if catalogs != 1 {
		t.Fatalf("speech catalog fetched %d times, want once", catalogs)
	}
}

func TestOpenRouterHealth(t *testing.T) {
	f := newFakeOpenRouter(t)
	e := openrouterEnv(t, f, keysDoc(aiserver.OpenRouter, "sk-or-otter", "sk-or-broke"))
	start := time.Now()
	for range 2 {
		e.expect(e.call("alice", http.MethodPost, "/openrouter/chat", `{"model":"otter/chat-tools","input":[]}`), http.StatusOK, "otter", "chat fails over")
	}
	st := e.key(aiserver.OpenRouter, "k2").Status
	if limit := st.Models["otter/chat-tools"]; st.State != "" || limit.Code != "402" || !strings.HasPrefix(limit.Reason, "Insufficient credits") || limit.Until.Before(start.Add(59*time.Minute)) || limit.Until.After(start.Add(61*time.Minute)) {
		t.Fatalf("broke key = %+v", st)
	}
	broke := openrouterEnv(t, f, keysDoc(aiserver.OpenRouter, "sk-or-broke"))
	broke.expect(broke.call("alice", http.MethodPost, "/openrouter/chat", `{"model":"otter/chat-tools","input":[]}`), http.StatusPaymentRequired, "Insufficient credits", "the vendor's 402")
	broke.expect(broke.call("alice", http.MethodPost, "/openrouter/chat", `{"model":"otter/chat-tools:free","input":[]}`), http.StatusOK, "otter", "a free model on a key without credits")
	broke.expect(broke.call("alice", http.MethodPost, "/openrouter/chat", `{"model":"otter/chat-tools","input":[]}`), http.StatusTooManyRequests, "keys_limited", "the paid model waits")

	e = openrouterEnv(t, f, keysDoc(aiserver.OpenRouter, "sk-or-otter"))
	start = time.Now()
	rec := e.call("alice", http.MethodPost, "/openrouter/chat", `{"model":"otter/busy","input":[]}`)
	e.expect(rec, http.StatusTooManyRequests, "Rate limit exceeded", "the vendor's 429")
	if rec.Header().Get("Retry-After") != "30" {
		t.Fatalf("Retry-After = %q", rec.Header().Get("Retry-After"))
	}
	st = e.key(aiserver.OpenRouter, "k1").Status
	if until := st.Models["otter/busy"].Until; st.State != "" || until.Before(start.Add(29*time.Second)) || until.After(start.Add(31*time.Second)) {
		t.Fatalf("busy model status = %+v", st)
	}
	e.expect(e.call("alice", http.MethodPost, "/openrouter/chat", `{"model":"otter/chat-tools","input":[]}`), http.StatusOK, "otter", "another model on the key")
	e.expect(e.call("alice", http.MethodPost, "/openrouter/chat", `{"model":"otter/busy","input":[]}`), http.StatusTooManyRequests, "keys_limited", "the busy model waits")

	e.expect(e.call("admin", http.MethodPost, "/admin/site/openrouter/check", ""), http.StatusOK, `"state":"ok"`, "check lists models with the key")
	bad := openrouterEnv(t, f, keysDoc(aiserver.OpenRouter, "sk-or-badger"))
	bad.expect(bad.call("admin", http.MethodPost, "/admin/site/openrouter/check", ""), http.StatusOK, `"state":"invalid"`, "a rejected key")
}
