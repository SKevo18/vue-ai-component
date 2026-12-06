// Command aifixture serves the aiserver handler under /api/ai/ with every service wired to the aiservertest fakes and
// in-memory stores, for the TypeScript integration tests of createServerBackend. The user is the X-User header,
// alice by default. A request's X-Test-Key seals the sign-ins it saves, so a later request with another key gets 409.
//
// The site document turns every sign-in on, and Allowed keeps google-antigravity off. The fake key vendor accepts
// only the secret "good". openai-platform has the admin keys "good" (Otter) and "bad" (Badger), google-studio "good"
// (Heron), openrouter "good" (Ferret) and anthropic-claude-platform the env key "good". The user "admin" is the
// site admin, "mole" may not use site keys and "vole" hits a daily limit (429 daily_limit) on every site request
// that makes something.
//
// POST /fake/vendors {"approved", "challenge"} steers the subscription fake and POST /fake/site/reset restores the
// seeded site document. It prints "listening <url>" when ready.
package main

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/json"
	"flag"
	"fmt"
	"log"
	"maps"
	"net"
	"net/http"
	"strings"
	"sync"
	"sync/atomic"

	"github.com/SKevo18/vue-ai-component/go/aiserver"
	"github.com/SKevo18/vue-ai-component/go/aiserver/aiservertest"
)

type tb struct{}

func (tb) Helper()           {}
func (tb) Cleanup(func())    {}
func (tb) Fatal(args ...any) { log.Fatal(args...) }

type entry struct {
	c  aiserver.Credential
	fp string
}

// store keeps credentials in memory, each sealed with the X-Test-Key it was saved with.
type store struct {
	mu    sync.Mutex
	creds map[string]entry
}

func fingerprint(r *http.Request) string {
	if k := r.Header.Get("X-Test-Key"); k != "" {
		sum := sha256.Sum256([]byte(k))
		return string(sum[:])
	}
	return ""
}

func (s *store) Accounts(r *http.Request, user string) (map[string]aiserver.Account, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	out := map[string]aiserver.Account{}
	for k, v := range s.creds {
		u, p, _ := strings.Cut(k, "/")
		if u != user {
			continue
		}
		a := aiserver.Account{Connected: true, Email: v.c.Email, AccountID: v.c.AccountID, ExpiresAt: v.c.ExpiresAt}
		if fp := fingerprint(r); fp != "" && v.fp != "" {
			match := fp == v.fp
			a.KeyMatch = &match
		}
		out[p] = a
	}
	return out, nil
}

func (s *store) Load(r *http.Request, user, service string) (*aiserver.Credential, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	v, ok := s.creds[user+"/"+service]
	if !ok {
		return nil, nil
	}
	if v.fp != "" && fingerprint(r) != v.fp {
		return nil, &aiserver.Error{Status: http.StatusConflict, Code: "oauth_key_mismatch", Message: "The sign-in belongs to another browser. Sign in again here."}
	}
	c := v.c
	return &c, nil
}

func (s *store) Save(r *http.Request, user, service string, c *aiserver.Credential) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.creds[user+"/"+service] = entry{c: *c, fp: fingerprint(r)}
	return nil
}

func (s *store) Delete(_ *http.Request, user, service string) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	delete(s.creds, user+"/"+service)
	return nil
}

// siteSeed is the site document the fixture starts with, in the plain form a host migration writes.
const siteSeed = `{"version":1,
	"logins":{"openai-oauth":true,"openai-codex":true,"anthropic-claude-code":true,"google-antigravity":true},
	"services":{
		"openai-platform":{"keys":[{"id":"otter","label":"Otter","enabled":true,"secret":"good"},{"id":"badger","label":"Badger","enabled":true,"secret":"bad"}]},
		"google-studio":{"keys":[{"id":"heron","label":"Heron","enabled":true,"secret":"good"}]},
		"openrouter":{"keys":[{"id":"ferret","label":"Ferret","enabled":true,"secret":"good"}]}}}`

// site keeps the site document in memory.
type site struct {
	mu  sync.Mutex
	doc []byte
}

func (s *site) LoadSite(context.Context) ([]byte, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	return bytes.Clone(s.doc), nil
}

func (s *site) SaveSite(_ context.Context, doc []byte) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.doc = bytes.Clone(doc)
	return nil
}

func main() {
	addr := flag.String("addr", "127.0.0.1:0", "listen address")
	flag.Parse()
	vendors, keys, issuer := aiservertest.NewVendors(tb{}), aiservertest.NewKeys(tb{}), aiservertest.NewIssuer(tb{})
	base := vendors.BaseURLs()
	maps.Copy(base, keys.BaseURLs())
	maps.Copy(base, issuer.BaseURLs())
	siteDoc := &site{doc: []byte(siteSeed)}
	cfg := aiserver.Config{
		Prefix:    "/api/ai/",
		Providers: []string{aiserver.OpenAIOAuth, aiserver.OpenAICodex, aiserver.ClaudeCode, aiserver.GoogleAntigravity},
		User: func(r *http.Request) (string, error) {
			if u := r.Header.Get("X-User"); u != "" {
				return u, nil
			}
			return "alice", nil
		},
		Store: &store{creds: map[string]entry{}},
		Allowed: func(_ *http.Request, _, service string) (bool, error) {
			return service != aiserver.GoogleAntigravity, nil
		},
		SiteStore:  siteDoc,
		SiteSecret: []byte("fixture site secret"),
		EnvKeys:    map[string][]string{aiserver.AnthropicPlatform: {"good"}},
		Admin: func(_ *http.Request, user string) (bool, error) {
			return user == "admin", nil
		},
		SiteAllowed: func(_ *http.Request, user, _ string) (bool, error) {
			return user != "mole", nil
		},
		SiteUse: func(_ *http.Request, user, _, _ string) error {
			if user == "vole" {
				return &aiserver.Error{Status: http.StatusTooManyRequests, Code: "daily_limit", Message: "The daily limit is reached."}
			}
			return nil
		},
		BaseURLs:    base,
		Originator:  "fixture",
		Antigravity: aiservertest.AntigravityClient,
	}
	// a reset swaps in a new handler, since a handler caches the site document until it saves
	var h atomic.Pointer[aiserver.Handler]
	h.Store(aiserver.New(cfg))
	mux := http.NewServeMux()
	mux.HandleFunc("/api/ai/", func(w http.ResponseWriter, r *http.Request) { h.Load().ServeHTTP(w, r) })
	mux.HandleFunc("POST /fake/vendors", func(w http.ResponseWriter, r *http.Request) {
		var in struct {
			Approved  bool   `json:"approved"`
			Challenge string `json:"challenge"`
		}
		if err := json.NewDecoder(r.Body).Decode(&in); err != nil {
			http.Error(w, err.Error(), http.StatusBadRequest)
			return
		}
		vendors.Lock()
		vendors.Approved, vendors.Challenge = in.Approved, in.Challenge
		vendors.Unlock()
		w.WriteHeader(http.StatusNoContent)
	})
	mux.HandleFunc("POST /fake/site/reset", func(w http.ResponseWriter, r *http.Request) {
		if err := siteDoc.SaveSite(r.Context(), []byte(siteSeed)); err != nil {
			http.Error(w, err.Error(), http.StatusInternalServerError)
			return
		}
		h.Store(aiserver.New(cfg))
		w.WriteHeader(http.StatusNoContent)
	})
	ln, err := net.Listen("tcp", *addr)
	if err != nil {
		log.Fatal(err)
	}
	fmt.Println("listening http://" + ln.Addr().String())
	log.Fatal(http.Serve(ln, mux)) //nolint:gosec // a local test fixture
}
