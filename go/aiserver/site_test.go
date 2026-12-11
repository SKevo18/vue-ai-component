package aiserver_test

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"reflect"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/SKevo18/vue-ai-component/go/aiserver"
	"github.com/SKevo18/vue-ai-component/go/aiserver/aiservertest"
)

// memSite is a SiteStore in memory.
type memSite struct {
	mu  sync.Mutex
	doc []byte
}

func (s *memSite) LoadSite(context.Context) ([]byte, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	return bytes.Clone(s.doc), nil
}

func (s *memSite) SaveSite(_ context.Context, doc []byte) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.doc = bytes.Clone(doc)
	return nil
}

func (s *memSite) raw() string {
	s.mu.Lock()
	defer s.mu.Unlock()
	return string(s.doc)
}

// goodSite is a host-migrated document with the key "good" for every key service.
const goodSite = `{"version":1,"services":{
	"openai-platform":{"keys":[{"id":"k1","label":"Otter","enabled":true,"secret":"good"}]},
	"anthropic-claude-platform":{"keys":[{"id":"k1","label":"Otter","enabled":true,"secret":"good"}]},
	"google-studio":{"keys":[{"id":"k1","label":"Otter","enabled":true,"secret":"good"}]}}}`

type siteEnv struct {
	*env
	site *memSite
}

// newSiteEnv mounts a handler with doc in its SiteStore, the login services openai-codex and anthropic-claude-code
// and the user "admin" as the site admin.
func newSiteEnv(t *testing.T, doc string, setup func(*aiserver.Config), urls ...map[string]string) *siteEnv {
	t.Helper()
	site := &memSite{doc: []byte(doc)}
	e := newEnvWith(t, false, []string{aiserver.OpenAICodex, aiserver.ClaudeCode}, func(c *aiserver.Config) {
		c.SiteStore = site
		c.Admin = func(_ *http.Request, user string) (bool, error) { return user == "admin", nil }
		if setup != nil {
			setup(c)
		}
	}, urls...)
	return &siteEnv{env: e, site: site}
}

type keyView struct {
	ID      string `json:"id"`
	Label   string `json:"label"`
	Hint    string `json:"hint"`
	Enabled bool   `json:"enabled"`
	Source  string `json:"source"`
	Status  struct {
		State  string    `json:"state"`
		Code   string    `json:"code"`
		Reason string    `json:"reason"`
		At     time.Time `json:"at"`
		Until  time.Time `json:"until"`
		Models map[string]struct {
			Until  time.Time `json:"until"`
			Code   string    `json:"code"`
			Reason string    `json:"reason"`
		} `json:"models"`
	} `json:"status"`
}

type adminView struct {
	Logins   map[string]bool `json:"logins"`
	Services map[string]struct {
		Keys     []keyView      `json:"keys"`
		Settings map[string]any `json:"settings"`
	} `json:"services"`
	Env map[string]string `json:"env"`
}

func (e *siteEnv) admin() adminView {
	e.t.Helper()
	rec := e.call("admin", http.MethodGet, "/admin/site", "")
	e.expect(rec, http.StatusOK, `"services"`, "admin view")
	var v adminView
	if err := json.Unmarshal(rec.Body.Bytes(), &v); err != nil {
		e.t.Fatal(err)
	}
	return v
}

func (e *siteEnv) key(svc, id string) keyView {
	e.t.Helper()
	for _, k := range e.admin().Services[svc].Keys {
		if k.ID == id {
			return k
		}
	}
	e.t.Fatalf("no key %s of %s", id, svc)
	return keyView{}
}

type answer struct {
	status int
	header map[string]string
	body   string
}

// fakeVendor plays the three key APIs. script picks the answer of a request by key and body, nil answers like a
// working key with model lists, a chat stream naming the key, an image and speech.
type fakeVendor struct {
	url    string
	mu     sync.Mutex
	script func(key string, body []byte) *answer
	keys   []string
	bodies [][]byte
}

func newFakeVendor(t *testing.T) *fakeVendor {
	f := &fakeVendor{}
	srv := httptest.NewServer(f)
	t.Cleanup(srv.Close)
	f.url = srv.URL
	return f
}

func (f *fakeVendor) urls() map[string]string {
	return map[string]string{"openai": f.url, "anthropic": f.url, "gemini": f.url}
}

func (f *fakeVendor) setScript(fn func(key string, body []byte) *answer) {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.script = fn
}

// used returns the keys of the requests so far.
func (f *fakeVendor) used() []string {
	f.mu.Lock()
	defer f.mu.Unlock()
	return append([]string(nil), f.keys...)
}

func (f *fakeVendor) lastBody(t *testing.T) map[string]any {
	t.Helper()
	f.mu.Lock()
	defer f.mu.Unlock()
	return jsonOf(t, f.bodies[len(f.bodies)-1])
}

func (f *fakeVendor) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	body, _ := io.ReadAll(r.Body)
	key := r.Header.Get("x-api-key") + r.Header.Get("x-goog-api-key") + strings.TrimPrefix(r.Header.Get("Authorization"), "Bearer ")
	f.mu.Lock()
	f.keys = append(f.keys, key)
	f.bodies = append(f.bodies, body)
	script := f.script
	f.mu.Unlock()
	if script != nil {
		if a := script(key, body); a != nil {
			for k, v := range a.header {
				w.Header().Set(k, v)
			}
			w.Header().Set("Content-Type", "application/json")
			w.WriteHeader(a.status)
			_, _ = io.WriteString(w, a.body)
			return
		}
	}
	w.Header().Set("Content-Type", "application/json")
	switch {
	case r.URL.Path == "/v1/models" && r.Header.Get("anthropic-version") != "":
		_, _ = io.WriteString(w, `{"data":[{"id":"claude-otter","display_name":"Claude Otter"}]}`)
	case r.URL.Path == "/v1/models":
		_, _ = io.WriteString(w, `{"data":[{"id":"gpt-otter","created":2},{"id":"gpt-image-otter","created":1},{"id":"gpt-otter-tts","created":1}]}`)
	case r.URL.Path == "/v1beta/models":
		_, _ = io.WriteString(w, `{"models":[{"name":"models/gemini-otter","supportedGenerationMethods":["generateContent"]}]}`)
	case r.URL.Path == "/v1/images/generations":
		_, _ = io.WriteString(w, `{"data":[{"b64_json":"b3R0ZXI="}]}`)
	case r.URL.Path == "/v1/audio/speech":
		w.Header().Set("Content-Type", "audio/mpeg")
		_, _ = io.WriteString(w, "otter-mp3")
	default:
		w.Header().Set("Content-Type", "text/event-stream")
		_, _ = io.WriteString(w, "data: {\"key\":\""+key+"\"}\n\n")
	}
}

func keysDoc(svc string, secrets ...string) string {
	keys := make([]map[string]any, 0, len(secrets))
	for i, s := range secrets {
		keys = append(keys, map[string]any{"id": "k" + string(rune('1'+i)), "label": "Key", "enabled": true, "secret": s})
	}
	b, _ := json.Marshal(map[string]any{"version": 1, "services": map[string]any{svc: map[string]any{"keys": keys}}})
	return string(b)
}

const otterChat = `{"model":"gpt-otter","input":"hi"}`

func refusal(status int, body string) *answer { return &answer{status: status, body: body} }

// The site pool against the real request shapes of each vendor.
func TestSiteVendors(t *testing.T) {
	f := aiservertest.NewKeys(t)
	e := newSiteEnv(t, goodSite, nil, f.BaseURLs())
	last := func() (*http.Request, []byte) {
		f.Lock()
		defer f.Unlock()
		return f.Last, f.Body
	}

	e.expect(e.call("alice", http.MethodGet, "/status", ""), http.StatusOK, `"openai-platform":{"kind":"site","enabled":true,"connected":true,"uses":{}}`, "site status")
	e.expect(e.call("alice", http.MethodGet, "/anthropic-claude-platform/models", ""), http.StatusOK, `{"models":[{"id":"claude-new","name":"Claude New"},{"id":"claude-old","name":"Claude Old"}]}`, "anthropic models")
	e.expect(e.call("alice", http.MethodGet, "/google-studio/models", ""), http.StatusOK, `{"models":[{"id":"gemini-2.5-flash","name":"Gemini 2.5 Flash"},{"id":"gemini-3-pro","name":"Gemini 3 Pro"}]}`, "gemini models")

	rec := e.call("alice", http.MethodPost, "/openai-platform/chat", `{"model":"gpt-5","input":"hi","stream":true}`)
	e.expect(rec, http.StatusOK, `data: {"delta":"foo"}`, "openai chat")
	if !strings.HasPrefix(rec.Header().Get("Content-Type"), "text/event-stream") || rec.Header().Get("X-Accel-Buffering") != "no" || !strings.Contains(rec.Body.String(), "[DONE]") {
		t.Fatalf("stream not passed through: %v %s", rec.Header(), rec.Body.String())
	}
	if req, body := last(); req.URL.Path != "/v1/responses" || req.Header.Get("Authorization") != "Bearer good" || !strings.Contains(string(body), `"model":"gpt-5"`) {
		t.Fatalf("openai request: %s %v %s", req.URL.Path, req.Header, body)
	}
	e.expect(e.call("alice", http.MethodPost, "/anthropic-claude-platform/chat", `{"model":"claude-new","messages":[]}`), http.StatusOK, "foo", "anthropic chat")
	if req, _ := last(); req.URL.Path != "/v1/messages" || req.Header.Get("x-api-key") != "good" || req.Header.Get("anthropic-version") != "2023-06-01" {
		t.Fatalf("anthropic request: %s %v", req.URL.Path, req.Header)
	}
	e.expect(e.call("alice", http.MethodPost, "/google-studio/chat", `{"contents":[]}`), http.StatusUnprocessableEntity, "model", "gemini without model")
	e.expect(e.call("alice", http.MethodPost, "/google-studio/chat", `{"model":"gemini-3-pro","contents":[]}`), http.StatusOK, "foo", "gemini chat")
	req, body := last()
	if sent := jsonOf(t, body); req.URL.Path != "/v1beta/models/gemini-3-pro:streamGenerateContent" || req.URL.Query().Get("alt") != "sse" || req.Header.Get("x-goog-api-key") != "good" || sent["model"] != nil {
		t.Fatalf("gemini request: %s %v %s", req.URL, req.Header, body)
	}

	e.expect(e.call("alice", http.MethodPost, "/openai-platform/chat", `[1,2]`), http.StatusBadRequest, "bad_request", "non-object body")
	e.expect(e.call("alice", http.MethodPost, "/openai-platform/chat", `{"pad":"`+strings.Repeat("x", 8<<20)+`"}`), http.StatusRequestEntityTooLarge, "payload_too_large", "oversized body")
	e.expect(e.call("", http.MethodGet, "/openai-platform/models", ""), http.StatusUnauthorized, "unauthorized", "anonymous")

	// the fake answers 429 without a retry time, the model waits ten minutes on the only key
	e.expect(e.call("alice", http.MethodPost, "/anthropic-claude-platform/chat", `{"model":"fail","messages":[]}`), http.StatusTooManyRequests, "rate_limit_error", "the last vendor answer")
	e.expect(e.call("alice", http.MethodPost, "/anthropic-claude-platform/chat", `{"model":"fail","messages":[]}`), http.StatusTooManyRequests, "keys_limited", "the model limited on every key")
	if until := e.key(aiserver.AnthropicPlatform, "k1").Status.Models["fail"].Until; time.Until(until) < 9*time.Minute || time.Until(until) > 10*time.Minute {
		t.Fatalf("limited until %v", until)
	}
	e.expect(e.call("alice", http.MethodPost, "/anthropic-claude-platform/chat", `{"model":"claude-new","messages":[]}`), http.StatusOK, "foo", "another model on the same key")
}

func TestSiteRoundRobin(t *testing.T) {
	f := newFakeVendor(t)
	e := newSiteEnv(t, keysDoc(aiserver.OpenAIPlatform, "sk-otter-1", "sk-otter-2"), nil, f.urls())
	for range 4 {
		e.expect(e.call("alice", http.MethodPost, "/openai-platform/chat", otterChat), http.StatusOK, `"key":"sk-otter-`, "chat")
	}
	used := f.used()
	if len(used) != 4 || used[0] == used[1] || used[0] != used[2] || used[1] != used[3] {
		t.Fatalf("keys used = %v, want them taking turns", used)
	}
	if st := e.key(aiserver.OpenAIPlatform, "k2").Status; st.State != "ok" || st.At.IsZero() {
		t.Fatalf("answered key status = %+v", st)
	}
}

func TestSiteFailover(t *testing.T) {
	cases := []struct {
		name    string
		bad     *answer
		state   string
		code    string
		retries bool
	}{
		{"401 marks invalid", refusal(401, `{"error":{"code":"invalid_api_key","message":"Incorrect API key provided."}}`), "invalid", "invalid_api_key", false},
		{"gemini 400 API_KEY_INVALID marks invalid", refusal(400, `{"error":{"code":400,"message":"API key not valid. Please pass a valid API key.","status":"INVALID_ARGUMENT","details":[{"reason":"API_KEY_INVALID"}]}}`), "invalid", "API_KEY_INVALID", false},
		{"5xx tries the next key and marks nothing", refusal(503, `{"error":{"message":"overloaded"}}`), "", "", true},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			f := newFakeVendor(t)
			f.setScript(func(key string, _ []byte) *answer {
				if key == "sk-badger-2" {
					return tc.bad
				}
				return nil
			})
			e := newSiteEnv(t, keysDoc(aiserver.GoogleStudio, "sk-otter-1", "sk-badger-2"), nil, f.urls())
			for range 3 {
				e.expect(e.call("alice", http.MethodPost, "/google-studio/chat", `{"model":"gemini-otter","contents":[]}`), http.StatusOK, `"key":"sk-otter-1"`, "chat")
			}
			badger := 0
			for _, k := range f.used() {
				if k == "sk-badger-2" {
					badger++
				}
			}
			if tc.retries && badger < 1 || !tc.retries && badger != 1 {
				t.Fatalf("badger asked %d times: %v", badger, f.used())
			}
			if st := e.key(aiserver.GoogleStudio, "k2").Status; st.State != tc.state || st.Code != tc.code {
				t.Fatalf("badger status = %+v, want %s %s", st, tc.state, tc.code)
			}
		})
	}
}

func TestSiteOther4xxPassesThrough(t *testing.T) {
	f := newFakeVendor(t)
	f.setScript(func(string, []byte) *answer { return refusal(404, `{"error":{"message":"no gpt-unicorn here"}}`) })
	e := newSiteEnv(t, keysDoc(aiserver.OpenAIPlatform, "sk-otter-1", "sk-otter-2"), nil, f.urls())
	e.expect(e.call("alice", http.MethodPost, "/openai-platform/chat", `{"model":"gpt-unicorn","input":"hi"}`), http.StatusNotFound, "no gpt-unicorn here", "vendor 404")
	if used := f.used(); len(used) != 1 {
		t.Fatalf("a 404 failed over: %v", used)
	}
	for _, k := range e.admin().Services[aiserver.OpenAIPlatform].Keys {
		if k.Status.State != "" {
			t.Fatalf("a 404 changed %s: %+v", k.ID, k.Status)
		}
	}
}

func TestSiteAllInvalid(t *testing.T) {
	f := newFakeVendor(t)
	f.setScript(func(string, []byte) *answer { return refusal(401, `{"error":{"message":"nope"}}`) })
	e := newSiteEnv(t, keysDoc(aiserver.OpenAIPlatform, "sk-otter-1", "sk-otter-2"), nil, f.urls())
	e.expect(e.call("alice", http.MethodPost, "/openai-platform/chat", otterChat), http.StatusUnauthorized, "nope", "the last vendor answer")
	e.expect(e.call("alice", http.MethodPost, "/openai-platform/chat", otterChat), http.StatusServiceUnavailable, "no_keys", "no usable key")
	e.expect(e.call("alice", http.MethodGet, "/status", ""), http.StatusOK, `"openai-platform":{"kind":"site","enabled":true,"connected":false`, "status")
	if used := f.used(); len(used) != 2 {
		t.Fatalf("vendor asked %d times, want 2", len(used))
	}
}

func TestSiteRateLimit(t *testing.T) {
	f := newFakeVendor(t)
	limited := true
	f.setScript(func(string, []byte) *answer {
		if limited {
			limited = false
			return &answer{status: 429, header: map[string]string{"Retry-After": "1"}, body: `{"error":{"code":"rate_limit_exceeded","message":"slow down"}}`}
		}
		return nil
	})
	e := newSiteEnv(t, keysDoc(aiserver.OpenAIPlatform, "sk-otter-1"), nil, f.urls())
	start := time.Now()
	rec := e.call("alice", http.MethodPost, "/openai-platform/chat", otterChat)
	e.expect(rec, http.StatusTooManyRequests, "slow down", "the vendor's 429")
	if rec.Header().Get("Retry-After") != "1" {
		t.Fatalf("passthrough Retry-After = %q", rec.Header().Get("Retry-After"))
	}
	rec = e.call("alice", http.MethodPost, "/openai-platform/chat", otterChat)
	e.expect(rec, http.StatusTooManyRequests, "keys_limited", "waiting out Retry-After")
	if rec.Header().Get("Retry-After") != "1" {
		t.Fatalf("keys_limited Retry-After = %q", rec.Header().Get("Retry-After"))
	}
	st := e.key(aiserver.OpenAIPlatform, "k1").Status
	limit := st.Models["gpt-otter"]
	if st.State != "" || limit.Code != "rate_limit_exceeded" || limit.Until.Before(start.Truncate(time.Second)) || limit.Until.After(start.Add(2*time.Second)) {
		t.Fatalf("limited status = %+v", st)
	}
	time.Sleep(time.Until(limit.Until) + 50*time.Millisecond)
	e.expect(e.call("alice", http.MethodPost, "/openai-platform/chat", otterChat), http.StatusOK, `"key":"sk-otter-1"`, "back after Retry-After")
	if st := e.key(aiserver.OpenAIPlatform, "k1").Status; st.State != "ok" || st.Models != nil {
		t.Fatalf("status after the limit = %+v", st)
	}
}

// A free-tier Gemini key without image quota keeps serving chat while the image model waits out Google's retryDelay.
func TestSiteModelLimits(t *testing.T) {
	const quota = `{"error":{"code":429,"status":"RESOURCE_EXHAUSTED","message":"You exceeded your current quota.","details":[` +
		`{"@type":"type.googleapis.com/google.rpc.QuotaFailure","violations":[{"quotaId":"GenerateRequestsPerMinutePerProjectPerModel-FreeTier","quotaDimensions":{"model":"gemini-otter-image"}}]},` +
		`{"@type":"type.googleapis.com/google.rpc.RetryInfo","retryDelay":"5201s"}]}}`
	f := newFakeVendor(t)
	f.setScript(func(_ string, body []byte) *answer {
		if bytes.Contains(body, []byte(`"IMAGE"`)) {
			return refusal(429, quota)
		}
		return nil
	})
	uses := 0
	e := newSiteEnv(t, keysDoc(aiserver.GoogleStudio, "AIza-otter-1"), func(c *aiserver.Config) {
		c.SiteUse = func(*http.Request, string, string, string) error {
			uses++
			return nil
		}
	}, f.urls())
	start := time.Now()
	image := `{"model":"gemini-otter-image","prompt":"an otter"}`
	e.expect(e.call("alice", http.MethodPost, "/google-studio/images", image), http.StatusTooManyRequests, "RESOURCE_EXHAUSTED", "the vendor's 429")
	st := e.key(aiserver.GoogleStudio, "k1").Status
	if until := st.Models["gemini-otter-image"].Until; st.State != "" || until.Before(start.Add(5200*time.Second)) || until.After(start.Add(5202*time.Second)) {
		t.Fatalf("status after the image 429 = %+v", st)
	}

	e.expect(e.call("alice", http.MethodPost, "/google-studio/chat", `{"model":"gemini-otter","contents":[]}`), http.StatusOK, "AIza-otter-1", "chat on the same key")
	e.expect(e.call("alice", http.MethodGet, "/google-studio/image-models", ""), http.StatusOK, "models", "model lists ignore model limits")
	asked, usesBefore := len(f.used()), uses
	rec := e.call("alice", http.MethodPost, "/google-studio/images", image)
	e.expect(rec, http.StatusTooManyRequests, "keys_limited", "the image model on every key")
	e.expect(rec, http.StatusTooManyRequests, "gemini-otter-image", "the message names the model")
	if ra, _ := strconv.Atoi(rec.Header().Get("Retry-After")); ra < 5195 || ra > 5202 {
		t.Fatalf("Retry-After = %q", rec.Header().Get("Retry-After"))
	}
	if len(f.used()) != asked || uses != usesBefore {
		t.Fatalf("a limited request reached the vendor or SiteUse: %d vendor calls, %d SiteUse calls", len(f.used())-asked, uses-usesBefore)
	}
}

func TestSiteQuotaSpent(t *testing.T) {
	f := newFakeVendor(t)
	f.setScript(func(string, []byte) *answer {
		return refusal(429, `{"error":{"code":"insufficient_quota","message":"You exceeded your current quota."}}`)
	})
	e := newSiteEnv(t, keysDoc(aiserver.OpenAIPlatform, "sk-otter-1"), nil, f.urls())
	e.expect(e.call("alice", http.MethodPost, "/openai-platform/chat", otterChat), http.StatusTooManyRequests, "insufficient_quota", "the vendor's 429")
	if st := e.key(aiserver.OpenAIPlatform, "k1").Status; st.State != "limited" || st.Code != "insufficient_quota" || st.Models != nil {
		t.Fatalf("status = %+v", st)
	}
	e.expect(e.call("alice", http.MethodPost, "/openai-platform/chat", `{"model":"gpt-badger","input":"hi"}`), http.StatusTooManyRequests, "keys_limited", "every model waits")
}

func TestSiteSettings(t *testing.T) {
	f := newFakeVendor(t)
	gateway := newFakeVendor(t)
	e := newSiteEnv(t, keysDoc(aiserver.OpenAIPlatform, "sk-otter-1"), nil, f.urls())
	put := func(settings string) {
		t.Helper()
		e.expect(e.call("admin", http.MethodPut, "/admin/site", `{"services":{"openai-platform":{"settings":`+settings+`}}}`), http.StatusOK, `"services"`, "settings saved")
	}

	put(`{"chat":{"model":"gpt-otter","body":{"reasoning":{"effort":"high"},"tools":[]}},"image":{"model":"gpt-image-otter","body":{"moderation":"low"}},"speech":{"models":["gpt-otter-tts","tts-otter-hd"],"voice":"cedar"}}`)
	e.expect(e.call("alice", http.MethodPost, "/openai-platform/chat", `{"model":"gpt-badger","input":"hi"}`), http.StatusForbidden, "model_not_allowed", "outside the allowlist")
	if used := f.used(); len(used) != 0 {
		t.Fatalf("a refused model reached the vendor: %v", used)
	}
	e.expect(e.call("alice", http.MethodPost, "/openai-platform/chat", `{"input":"hi","reasoning":{"summary":"auto"},"tools":[{"type":"web_search"}]}`), http.StatusOK, "sk-otter-1", "default model")
	want := map[string]any{"model": "gpt-otter", "input": "hi", "reasoning": map[string]any{"summary": "auto", "effort": "high"}, "tools": []any{}}
	if sent := f.lastBody(t); !reflect.DeepEqual(sent, want) {
		t.Fatalf("chat body = %v, want %v", sent, want)
	}
	e.expect(e.call("alice", http.MethodGet, "/openai-platform/models", ""), http.StatusOK, `{"models":[{"id":"gpt-otter","name":"gpt-otter"}]}`, "the default model is the list")

	e.media("alice", "/openai-platform/images", `{"prompt":"an otter"}`)
	if sent := f.lastBody(t); sent["model"] != "gpt-image-otter" || sent["moderation"] != "low" || sent["n"] != float64(1) || sent["prompt"] != "an otter" {
		t.Fatalf("image body = %v", sent)
	}
	rec := e.call("alice", http.MethodGet, "/openai-platform/speech-models", "")
	e.expect(rec, http.StatusOK, `{"models":[{"id":"gpt-otter-tts","name":"gpt-otter-tts","voices":["cedar"]},{"id":"tts-otter-hd","name":"tts-otter-hd","voices":["cedar"]}]}`, "allowlisted speech models carry only the settings voice")
	e.media("alice", "/openai-platform/speech", `{"model":"tts-otter-hd","text":"Ahoj"}`)
	if sent := f.lastBody(t); sent["voice"] != "cedar" {
		t.Fatalf("speech body = %v", sent)
	}
	e.expect(e.call("alice", http.MethodPost, "/openai-platform/speech", `{"model":"tts-1","text":"Ahoj"}`), http.StatusForbidden, "model_not_allowed", "speech outside the allowlist")

	put(`{"base_url":"` + gateway.url + `/"}`)
	before := len(f.used())
	e.expect(e.call("alice", http.MethodPost, "/openai-platform/chat", otterChat), http.StatusOK, "sk-otter-1", "through the gateway")
	if len(gateway.used()) != 1 || len(f.used()) != before {
		t.Fatalf("base_url ignored: gateway %v, vendor %v", gateway.used(), f.used())
	}
	e.expect(e.call("admin", http.MethodGet, "/admin/site/openai-platform/models?use=image", ""), http.StatusOK, `{"models":[{"id":"gpt-image-otter","name":"gpt-image-otter"}]}`, "the vendor list for admins")

	rec = e.call("admin", http.MethodPut, "/admin/site", `{"services":{"openai-platform":{"settings":{"base_url":"ftp://otter","chat":{"body":[1],"models":["bad model"]}}}}}`)
	e.expect(rec, http.StatusUnprocessableEntity, `"services.openai-platform.settings.chat.body"`, "invalid settings")
	for _, field := range []string{"services.openai-platform.settings.base_url", "services.openai-platform.settings.chat.models.0"} {
		e.expect(rec, http.StatusUnprocessableEntity, `"`+field+`"`, field)
	}
}

func TestSiteAdminKeys(t *testing.T) {
	f := newFakeVendor(t)
	const otter, badger, heron = "sk-otter-1234567890abcdef", "sk-badger-1234567890abcdef", "AIza-heron-env-0001"
	e := newSiteEnv(t, keysDoc(aiserver.OpenAIPlatform, otter, badger), func(c *aiserver.Config) {
		c.EnvKeys = map[string][]string{aiserver.GoogleStudio: {heron}}
	}, f.urls())
	e.expect(e.call("alice", http.MethodGet, "/admin/site", ""), http.StatusForbidden, "forbidden", "not an admin")

	rec := e.call("admin", http.MethodGet, "/admin/site", "")
	status := e.call("alice", http.MethodGet, "/status", "")
	for _, s := range []string{otter, badger, heron} {
		if strings.Contains(rec.Body.String(), s) || strings.Contains(status.Body.String(), s) {
			t.Fatalf("a secret leaked: %s %s", rec.Body.String(), status.Body.String())
		}
	}
	v := e.admin()
	if k := v.Services[aiserver.OpenAIPlatform].Keys[0]; k.Hint != "sk-...cdef" || k.Source != "admin" {
		t.Fatalf("admin key = %+v", k)
	}
	env := v.Services[aiserver.GoogleStudio].Keys
	if len(env) != 1 || !strings.HasPrefix(env[0].ID, "env-") || len(env[0].ID) != 12 || env[0].Label != "AI_KEYS_GOOGLE_STUDIO 1" || env[0].Source != "env" || v.Env[aiserver.GoogleStudio] != "AI_KEYS_GOOGLE_STUDIO" {
		t.Fatalf("env keys = %+v %v", env, v.Env)
	}
	envID := env[0].ID

	// k1 keeps its secret under a new label, k2 is left out and goes, a new key comes in
	e.expect(e.call("admin", http.MethodPut, "/admin/site", `{"services":{"openai-platform":{"keys":[{"id":"k1","label":"Renamed","enabled":true},{"label":"Heron","enabled":true,"secret":" sk-heron-1 "}]}}}`), http.StatusOK, `"Renamed"`, "keys saved")
	keys := e.admin().Services[aiserver.OpenAIPlatform].Keys
	if len(keys) != 2 || keys[0].ID != "k1" || keys[0].Label != "Renamed" || keys[0].Hint != "sk-...cdef" || keys[1].ID == "" || keys[1].Hint != "..." {
		t.Fatalf("keys after the change = %+v", keys)
	}
	for range 2 {
		e.expect(e.call("alice", http.MethodPost, "/openai-platform/chat", otterChat), http.StatusOK, "", "chat")
	}
	if used := f.used(); !reflect.DeepEqual(map[string]bool{used[0]: true, used[1]: true}, map[string]bool{otter: true, "sk-heron-1": true}) {
		t.Fatalf("keys used = %v", used)
	}
	if strings.Contains(e.site.raw(), badger) {
		t.Fatal("the removed key's secret stayed in the document")
	}
	e.expect(e.call("admin", http.MethodPut, "/admin/site", `{"services":{"openai-platform":{"keys":[{"label":"No secret","enabled":true},{"id":"k2","label":"Gone","enabled":true}]}}}`), http.StatusUnprocessableEntity, `"services.openai-platform.keys.0.secret"`, "a new key needs a secret")

	// env keys only switch on and off
	e.expect(e.call("admin", http.MethodPut, "/admin/site", `{"services":{"google-studio":{"keys":[{"id":"`+envID+`","enabled":true,"secret":"sk-other"}]}}}`), http.StatusUnprocessableEntity, `"services.google-studio.keys.0.secret"`, "an env secret cannot change")
	e.expect(e.call("alice", http.MethodGet, "/status", ""), http.StatusOK, `"google-studio":{"kind":"site"`, "an enabled env key lists the service")
	e.expect(e.call("admin", http.MethodPut, "/admin/site", `{"services":{"google-studio":{"keys":[{"id":"`+envID+`","label":"Mine now","enabled":false}]}}}`), http.StatusOK, `"AI_KEYS_GOOGLE_STUDIO 1"`, "env key disabled")
	if k := e.key(aiserver.GoogleStudio, envID); k.Enabled {
		t.Fatalf("env key = %+v", k)
	}
	if rec := e.call("alice", http.MethodGet, "/status", ""); strings.Contains(rec.Body.String(), "google-studio") {
		t.Fatalf("a service without enabled keys is listed: %s", rec.Body.String())
	}
	e.expect(e.call("alice", http.MethodPost, "/google-studio/chat", `{"model":"gemini-otter","contents":[]}`), http.StatusServiceUnavailable, "no_keys", "no enabled key")
	e.expect(e.call("admin", http.MethodPut, "/admin/site", `{"services":{"google-studio":{"keys":[]}}}`), http.StatusOK, envID, "an env key cannot be removed")
}

func TestSiteReenableAndCheck(t *testing.T) {
	f := newFakeVendor(t)
	var rejected atomic.Bool
	rejected.Store(true)
	f.setScript(func(string, []byte) *answer {
		if rejected.Load() {
			return refusal(403, `{"error":{"type":"permission_error","message":"key revoked"}}`)
		}
		return nil
	})
	e := newSiteEnv(t, keysDoc(aiserver.AnthropicPlatform, "sk-otter-1"), nil, f.urls())
	e.expect(e.call("admin", http.MethodPost, "/admin/site/anthropic-claude-platform/check", ""), http.StatusOK, `"reason":"key revoked"`, "check records the refusal")
	if st := e.key(aiserver.AnthropicPlatform, "k1").Status; st.State != "invalid" || st.Code != "permission_error" {
		t.Fatalf("checked status = %+v", st)
	}
	e.expect(e.call("admin", http.MethodPut, "/admin/site", `{"services":{"anthropic-claude-platform":{"keys":[{"id":"k1","label":"Key","enabled":false}]}}}`), http.StatusOK, `"invalid"`, "disabled keeps invalid")
	e.expect(e.call("admin", http.MethodPut, "/admin/site", `{"services":{"anthropic-claude-platform":{"keys":[{"id":"k1","label":"Key","enabled":true}]}}}`), http.StatusOK, "", "re-enabled")
	if st := e.key(aiserver.AnthropicPlatform, "k1").Status; st.State != "" {
		t.Fatalf("re-enabling kept %+v", st)
	}
	rejected.Store(false)
	e.expect(e.call("admin", http.MethodPost, "/admin/site/anthropic-claude-platform/check", ""), http.StatusOK, `"state":"ok"`, "check after the fix")
}

func TestSiteSealing(t *testing.T) {
	f := newFakeVendor(t)
	const otter = "sk-otter-sealed-0001"
	seal := func(c *aiserver.Config) { c.SiteSecret = []byte("otter secret of the site") }
	e := newSiteEnv(t, keysDoc(aiserver.OpenAIPlatform, otter), seal, f.urls())
	if !strings.Contains(e.site.raw(), otter) {
		t.Fatal("the migrated document should start plain")
	}
	e.expect(e.call("admin", http.MethodPut, "/admin/site", `{"services":{"openai-platform":{"keys":[{"id":"k1","label":"Key","enabled":true},{"label":"New","enabled":true,"secret":"sk-heron-sealed-0002"}]}}}`), http.StatusOK, "", "saved")
	raw := e.site.raw()
	if strings.Contains(raw, otter) || strings.Contains(raw, "sk-heron-sealed-0002") || !strings.Contains(raw, `"sealed"`) {
		t.Fatalf("stored document holds a plain secret: %s", raw)
	}

	// another handler on the same store opens the secrets with the same SiteSecret only
	again := newEnvWith(t, false, nil, func(c *aiserver.Config) {
		seal(c)
		c.SiteStore = e.site
	}, f.urls())
	for range 2 {
		again.expect(again.call("alice", http.MethodPost, "/openai-platform/chat", otterChat), http.StatusOK, "sk-", "chat with sealed keys")
	}
	used := f.used()
	if !reflect.DeepEqual(map[string]bool{used[0]: true, used[1]: true}, map[string]bool{otter: true, "sk-heron-sealed-0002": true}) {
		t.Fatalf("opened secrets = %v", used)
	}
	wrong := newEnvWith(t, false, nil, func(c *aiserver.Config) {
		c.SiteSecret = []byte("badger secret")
		c.SiteStore = e.site
	}, f.urls())
	wrong.expect(wrong.call("alice", http.MethodPost, "/openai-platform/chat", otterChat), http.StatusInternalServerError, "internal", "another SiteSecret")
}

func TestSiteGates(t *testing.T) {
	f := newFakeVendor(t)
	vendors := aiservertest.NewVendors(t)
	var uses []string
	e := newSiteEnv(t, keysDoc(aiserver.OpenAIPlatform, "sk-otter-1"), func(c *aiserver.Config) {
		c.SiteAllowed = func(_ *http.Request, user, _ string) (bool, error) { return user != "mole", nil }
		c.SiteUse = func(_ *http.Request, user, service, use string) error {
			uses = append(uses, user+" "+service+" "+use)
			if user == "vole" {
				return &aiserver.Error{Status: http.StatusTooManyRequests, Code: "daily_limit", Message: "Come back tomorrow."}
			}
			return nil
		}
	}, f.urls(), vendors.BaseURLs())

	e.expect(e.call("mole", http.MethodPost, "/openai-platform/chat", otterChat), http.StatusForbidden, "service_forbidden", "SiteAllowed false")
	e.expect(e.call("mole", http.MethodGet, "/status", ""), http.StatusOK, `"openai-platform":{"kind":"site","enabled":false,"connected":false`, "status of a forbidden service")
	e.expect(e.call("vole", http.MethodGet, "/openai-platform/models", ""), http.StatusOK, "gpt-otter", "model lists skip SiteUse")
	e.expect(e.call("vole", http.MethodPost, "/openai-platform/chat", otterChat), http.StatusTooManyRequests, "daily_limit", "SiteUse refuses")
	if used := f.used(); len(used) != 1 {
		t.Fatalf("a refused request reached the vendor: %v", used)
	}
	e.media("alice", "/openai-platform/images", `{"model":"gpt-image-otter","prompt":"an otter"}`)
	if !reflect.DeepEqual(uses, []string{"vole openai-platform chat", "alice openai-platform image"}) {
		t.Fatalf("SiteUse calls = %v", uses)
	}

	// sign-ins default to openai-codex only, Allowed applies on top of the toggles
	e.expect(e.call("alice", http.MethodGet, "/status", ""), http.StatusOK, `"anthropic-claude-code":{"kind":"login","enabled":false,"connected":false}`, "claude off by default")
	e.expect(e.call("alice", http.MethodPost, "/oauth/anthropic-claude-code/start", ""), http.StatusForbidden, "oauth_disabled", "toggle off")
	e.expect(e.call("admin", http.MethodPut, "/admin/site", `{"logins":{"anthropic-claude-code":true}}`), http.StatusOK, `"logins":{"anthropic-claude-code":true,"openai-codex":true}`, "claude on")
	e.expect(e.call("alice", http.MethodPost, "/oauth/anthropic-claude-code/start", ""), http.StatusOK, `"flow":"code"`, "toggle on")
	e.allow(aiserver.OpenAICodex)
	e.expect(e.call("alice", http.MethodPost, "/oauth/anthropic-claude-code/start", ""), http.StatusForbidden, "oauth_disabled", "Allowed false")
	e.expect(e.call("admin", http.MethodPut, "/admin/site", `{"logins":{"google-antigravity":true}}`), http.StatusUnprocessableEntity, `"logins.google-antigravity"`, "a sign-in not offered")
}

// A stored document may still toggle a login service this package dropped, like openai-oauth. It loads, and a save
// neither fails on it nor writes it back.
func TestSiteDropsUnknownLogins(t *testing.T) {
	e := newSiteEnv(t, `{"version":1,"logins":{"openai-oauth":true,"openai-codex":false}}`, nil)
	e.expect(e.call("alice", http.MethodGet, "/status", ""), http.StatusOK, `"openai-codex":{"kind":"login","enabled":false,"connected":false}`, "status")
	e.expect(e.call("admin", http.MethodPut, "/admin/site", `{"logins":{"openai-oauth":true,"openai-codex":true}}`), http.StatusOK, `"logins":{"anthropic-claude-code":false,"openai-codex":true}`, "save")
	if strings.Contains(e.site.raw(), "openai-oauth") {
		t.Fatalf("stored document keeps the dropped login: %s", e.site.raw())
	}
}

// A 402 of a request without a model, like the admin check's model list, benches the whole key for an hour.
func TestSitePaymentRequiredWithoutModel(t *testing.T) {
	f := newFakeVendor(t)
	f.setScript(func(string, []byte) *answer {
		return refusal(402, `{"error":{"code":402,"message":"Insufficient credits."}}`)
	})
	e := newSiteEnv(t, keysDoc(aiserver.OpenAIPlatform, "sk-otter-1"), nil, f.urls())
	start := time.Now()
	e.expect(e.call("admin", http.MethodPost, "/admin/site/openai-platform/check", ""), http.StatusOK, `"state":"limited"`, "check")
	st := e.key(aiserver.OpenAIPlatform, "k1").Status
	if st.Code != "402" || st.Reason != "Insufficient credits." || st.Until.Before(start.Add(59*time.Minute)) || st.Until.After(start.Add(61*time.Minute)) || st.Models != nil {
		t.Fatalf("status = %+v", st)
	}
}

func TestEnvKeys(t *testing.T) {
	env := map[string]string{"AI_KEYS_OPENAI_PLATFORM": " sk-otter-1, ,sk-otter-2", "AI_KEYS_GOOGLE_STUDIO": "AIza-heron", "AI_KEYS_OPENROUTER": "sk-or-otter"}
	got := aiserver.EnvKeys(func(k string) string { return env[k] })
	want := map[string][]string{aiserver.OpenAIPlatform: {"sk-otter-1", "sk-otter-2"}, aiserver.GoogleStudio: {"AIza-heron"}, aiserver.OpenRouter: {"sk-or-otter"}}
	if !reflect.DeepEqual(got, want) {
		t.Fatalf("EnvKeys = %v, want %v", got, want)
	}
}

func TestSiteClearLimits(t *testing.T) {
	const later = "2099-01-01T00:00:00Z"
	const env = "sk-otter-env-0001"
	limits := `"models":{"gpt-a":{"until":"` + later + `","code":"429","at":"2026-01-01T00:00:00Z"},"gpt-b":{"until":"` + later + `","code":"402","at":"2026-01-01T00:00:00Z"}}`
	doc := `{"version":1,"services":{"openai-platform":{
		"keys":[
			{"id":"k1","label":"Otter","enabled":true,"secret":"sk-otter-1","status":{"state":"limited","code":"insufficient_quota","reason":"spent","until":"` + later + `",` + limits + `}},
			{"id":"k2","label":"Badger","enabled":true,"secret":"sk-badger-2","status":{"state":"invalid","code":"401","reason":"bad key",` + limits + `}}],
		"env":{"` + envID(env) + `":{"status":{"state":"limited","until":"` + later + `",` + limits + `}}}}}}`
	e := newSiteEnv(t, doc, func(c *aiserver.Config) {
		c.EnvKeys = map[string][]string{aiserver.OpenAIPlatform: {env}}
	})
	clear := func(user, id, body string) *httptest.ResponseRecorder {
		return e.call(user, http.MethodPost, "/admin/site/openai-platform/keys/"+id+"/clear", body)
	}

	e.expect(clear("alice", "k1", ""), http.StatusForbidden, "forbidden", "not an admin")
	e.expect(clear("admin", "k9", ""), http.StatusNotFound, "not_found", "unknown key")
	e.expect(e.call("admin", http.MethodPost, "/admin/site/nope/keys/k1/clear", ""), http.StatusNotFound, "not_found", "unknown service")

	e.expect(clear("admin", "k1", `{"model":"gpt-a"}`), http.StatusOK, `"services"`, "clear one model")
	if st := e.key(aiserver.OpenAIPlatform, "k1").Status; st.State != "limited" || st.Code != "insufficient_quota" || len(st.Models) != 1 || st.Models["gpt-b"].Code != "402" {
		t.Fatalf("after clearing gpt-a = %+v", st)
	}
	e.expect(clear("admin", "k1", ""), http.StatusOK, `"services"`, "clear all")
	if st := e.key(aiserver.OpenAIPlatform, "k1").Status; st.State != "" || st.Code != "" || st.Reason != "" || !st.Until.IsZero() || st.Models != nil {
		t.Fatalf("after clearing all = %+v", st)
	}
	e.expect(clear("admin", envID(env), "{}"), http.StatusOK, `"services"`, "clear an env key")
	if st := e.key(aiserver.OpenAIPlatform, envID(env)).Status; st.State != "" || st.Models != nil {
		t.Fatalf("env key after clearing = %+v", st)
	}
	e.expect(clear("admin", "k2", ""), http.StatusOK, `"services"`, "clear an invalid key")
	if st := e.key(aiserver.OpenAIPlatform, "k2").Status; st.State != "invalid" || st.Code != "401" || st.Reason != "bad key" || st.Models != nil {
		t.Fatalf("invalid key after clearing = %+v", st)
	}
	if strings.Contains(e.site.raw(), "gpt-a") {
		t.Fatalf("stored document keeps cleared limits: %s", e.site.raw())
	}
}

// envID is the id the handler gives an env key.
func envID(secret string) string {
	sum := sha256.Sum256([]byte(secret))
	return "env-" + hex.EncodeToString(sum[:4])
}

func TestSiteStatusRestricted(t *testing.T) {
	e := newSiteEnv(t, keysDoc(aiserver.OpenAIPlatform, "sk-otter-1"), nil)
	if rec := e.call("alice", http.MethodGet, "/status", ""); rec.Code != http.StatusOK || strings.Contains(rec.Body.String(), "restricted") {
		t.Fatalf("status without allowlists: %d %s", rec.Code, rec.Body.String())
	}
	e.expect(e.call("admin", http.MethodPut, "/admin/site", `{"services":{"openai-platform":{"settings":{"chat":{"model":"gpt-otter"},"image":{"body":{"moderation":"low"}},"speech":{"models":["tts-otter"],"voice":"cedar"}}}}}`), http.StatusOK, "", "settings")
	e.expect(e.call("alice", http.MethodGet, "/status", ""), http.StatusOK,
		`"openai-platform":{"kind":"site","enabled":true,"connected":true,"uses":{"chat":"gpt-otter","voice":"cedar"},"restricted":{"chat":true,"speech":true}}`, "restricted uses")
}
