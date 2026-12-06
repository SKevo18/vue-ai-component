// Package aiserver is the server side of vue-ai-component's createServerBackend. It signs users in to AI vendors
// with the subscriptions they already have (ChatGPT through the Codex CLI and through Sign in with ChatGPT, Claude,
// Google Antigravity), keeps those sign-ins through a host Store, refreshes their tokens and proxies the browser's
// vendor-native chat requests, streaming the answers back. Key services (OpenAI Platform, Claude Platform, Google
// AI Studio, OpenRouter) run on the site's own API keys. An admin manages their pools in one document the host stores
// (SiteStore), read-only keys may come from the environment, and the handler balances them round robin with
// failover and key health. Users' own API keys never reach the server.
//
// The vendors redirect only to addresses registered for their own clients, so a web app on its own domain never
// receives an OAuth callback. Each flow uses the least painful step its vendor offers instead. Codex has a device
// code (the user types a short code at OpenAI while the browser polls), Claude and Antigravity end on a vendor page
// that shows a code to paste back, and Sign in with ChatGPT ends on a loopback address the user pastes back.
//
// Routes, relative to Config.Prefix:
//
//	GET    status                         {"services": {id: status}}
//	POST   oauth/{service}/start          {"flow": "device"|"code", "login_id", ...}
//	POST   oauth/{service}/complete       {"login_id", "code"} answers the status, or 202 {"pending": true}
//	DELETE oauth/{service}                204, revoking the vendor session where the vendor allows it
//	GET    {service}/models               {"models": [{"id", "name"}]}
//	POST   {service}/chat                 the vendor's native request, the answer streamed back unchanged
//	GET    {service}/image-models         {"models": [{"id", "name"}]}
//	POST   {service}/images               {"model", "prompt", "size", "quality", "background"} answers {"data": [{"b64_json", "mime_type"}]}
//	GET    {service}/speech-models        {"models": [{"id", "name", "voices"}]}
//	POST   {service}/speech               {"model", "text", "voice", "instructions", "format"} answers {"data": [{"b64_json", "mime_type"}]}
//	GET    admin/site                     the site document for Config.Admin users, secrets masked
//	PUT    admin/site                     changes sign-in toggles, key pools and service settings, answers the document
//	POST   admin/site/{service}/check     lists models with every enabled key and records their health
//	GET    admin/site/{service}/models    ?use=chat|image|speech, the vendor's list through a site key
//	POST   admin/site/{service}/keys/{id}/clear  {"model"?} lifts a key's rate limits, answers the document
//
// Every route that takes a {service} serves a login service with the user's sign-in and a key service with the site
// pool. A service without images or speech answers the media routes with 404 not_supported. Images come from the
// Codex plan and from the OpenAI, Gemini or OpenRouter keys. Sign in with ChatGPT has none, because OpenAI refuses the
// Images API to those tokens. Every key service but Claude
// Platform also speaks. PCM speech (Gemini, and OpenRouter models without mp3 or wav) is answered as WAV. OpenRouter chat
// takes the Responses dialect and lists only models that call tools. A speech model lists only the voices its
// provider's API publishes, which OpenRouter does and OpenAI and Gemini do not, with the site settings' voice in
// front. A speech request without a voice gets marin on OpenAI (alloy on tts-1 and tts-1-hd) and Kore
// on Gemini.
//
// A site entry of GET status carries "uses" with the settings' default models and voice, and "restricted" with
// true for each use whose model routes answer the site's allowlist instead of the vendor's list. Unrestricted uses
// are left out, and so is "restricted" when no use is restricted.
//
// A site request picks keys round robin among those usable for it and fails over to the next key when the vendor
// refuses the key or does not answer. A 401 or 403 marks a key invalid. A 429 limits the requested model on that key
// until the vendor's Retry-After or Google's RetryInfo delay, else for ten minutes, and other models keep using the
// key. A 402 limits the requested model for an hour, since an account without credits may still serve free models.
// OpenAI's insufficient_quota, and a 429 or 402 of a request without a model, limit the whole key. When every usable
// key waits, the handler answers 429 keys_limited with a Retry-After header.
package aiserver

import (
	"cmp"
	"context"
	"crypto/cipher"
	"encoding/json"
	"errors"
	"log/slog"
	"net/http"
	"slices"
	"strconv"
	"strings"
	"sync/atomic"
	"time"
)

// Service ids. Key services take API keys, login services a subscription sign-in.
const (
	OpenAIPlatform    = "openai-platform"
	AnthropicPlatform = "anthropic-claude-platform"
	GoogleStudio      = "google-studio"
	OpenRouter        = "openrouter"
	OpenAIOAuth       = "openai-oauth"
	OpenAICodex       = "openai-codex"
	ClaudeCode        = "anthropic-claude-code"
	GoogleAntigravity = "google-antigravity"
)

const (
	maxBody         = 1 << 20  // vendor metadata responses and request bodies other than chat
	maxErrorBody    = 64 << 10 // upstream chat error bodies
	maxChatBody     = 8 << 20  // bounded images and PDF pages in chat requests
	upstreamTimeout = 5 * time.Minute
)

// keyServices are the key services in display order.
var keyServices = []string{OpenAIPlatform, AnthropicPlatform, GoogleStudio, OpenRouter}

var keyVendors = map[string]vendor{OpenAIPlatform: openaiVendor{}, AnthropicPlatform: anthropicVendor{}, GoogleStudio: geminiVendor{}, OpenRouter: openrouterVendor{}}

var oauthVendors = map[string]oauthVendor{OpenAICodex: codexVendor{}, ClaudeCode: claudeVendor{}, GoogleAntigravity: antigravityVendor{}, OpenAIOAuth: chatgptVendor{}}

// Config wires a Handler into its host.
type Config struct {
	// Prefix is the path the handler serves, with a trailing slash, for example "/api/ai/".
	Prefix string
	// Providers lists the offered login services in status order. New panics on an id that is not a login service
	// and leaves out google-antigravity when Antigravity has no client.
	Providers []string
	// User names the signed-in user of a request. Its error is written as is, typically a 401.
	User func(r *http.Request) (string, error)
	// Store keeps the sign-ins.
	Store Store
	// Allowed reports whether the user may sign in to and use an offered login service. Nil allows all of them. It
	// applies on top of the site's sign-in toggles. Status and sign-out ignore both, so a user can always see and
	// remove a stored sign-in.
	Allowed func(r *http.Request, user, service string) (bool, error)
	// SiteStore keeps the site document with the sign-in toggles, key pools with sealed secrets and key health. Nil turns the
	// site routes off and offers every enabled sign-in.
	SiteStore SiteStore
	// SiteSecret seals site key secrets at rest (AES-GCM, key from HKDF). Nil stores them as given.
	SiteSecret []byte
	// EnvKeys are read-only site keys by key service, typically aiserver.EnvKeys(os.Getenv). New panics on an id
	// that is not a key service.
	EnvKeys map[string][]string
	// Admin reports whether the user may read and change the site document. Nil turns the admin routes off.
	Admin func(r *http.Request, user string) (bool, error)
	// SiteAllowed reports whether the user may use a key service's site keys. Nil allows every signed-in user.
	SiteAllowed func(r *http.Request, user, service string) (bool, error)
	// SiteUse is called once per site request that makes something (not model lists), after the pool has a key usable
	// for it and before the first vendor call, for example to count a daily limit. Its error is written as is.
	SiteUse func(r *http.Request, user, service, use string) error
	// BaseURLs overrides vendor origins by name. The names are openai, anthropic, gemini, openrouter, codex.issuer,
	// codex.api, chatgpt.issuer, chatgpt.api, claude.auth, claude.api, google.auth, google.token, google.api and
	// antigravity.api. A key service's base_url setting wins over these.
	BaseURLs map[string]string
	// Originator names the app in the Codex originator header and, unless AgentName is set, in the Sign in with
	// ChatGPT registration. The Codex CLI itself sends codex_cli_rs.
	Originator string
	// AgentName is the app name OpenAI shows when the first Sign in with ChatGPT registers the app. OpenRouter gets
	// it as X-OpenRouter-Title.
	AgentName string
	// AppURL is the app's public address, sent to OpenRouter as HTTP-Referer so that its rankings and analytics
	// attribute the usage to the app. Empty sends none.
	AppURL string
	// Antigravity is the OAuth client of the Antigravity sign-in. The package ships none. Without both values the
	// google-antigravity service is not offered.
	Antigravity OAuthClient
	// Client sends the vendor requests. Nil uses a client with a five minute timeout.
	Client *http.Client
	// Log receives vendor failures. Nil discards them.
	Log *slog.Logger
	// WriteError renders an error of a request. Nil writes *Error as {"error": {"code", "message", "fields"}} and
	// any other error as a logged 500.
	WriteError func(w http.ResponseWriter, r *http.Request, err error)
}

// OAuthClient is a vendor OAuth client the host supplies.
type OAuthClient struct {
	ClientID, ClientSecret string
}

// Handler serves the routes of the package doc under Config.Prefix.
type Handler struct {
	cfg    Config
	mux    *http.ServeMux
	client *http.Client
	log    *slog.Logger
	logins *logins
	// the Claude Code version a rejection required, nil means claudeDefaultVersion
	claudeAdopted atomic.Pointer[string]
	chatgpt       *chatgptState
	site          *siteState
	speechCatalog *speechCatalog
	// seal opens and seals site key secrets, nil without Config.SiteSecret.
	seal cipher.AEAD
}

// New returns a Handler for cfg. It panics when Prefix, User or Store is missing or a service id is unknown.
func New(cfg Config) *Handler {
	if !strings.HasPrefix(cfg.Prefix, "/") || !strings.HasSuffix(cfg.Prefix, "/") || cfg.User == nil || cfg.Store == nil {
		panic("aiserver: Config needs a Prefix with slashes on both ends, User and Store")
	}
	for _, p := range cfg.Providers {
		if _, ok := oauthVendors[p]; !ok {
			panic("aiserver: " + p + " is not a login service")
		}
	}
	for s := range cfg.EnvKeys {
		if _, ok := keyVendors[s]; !ok {
			panic("aiserver: " + s + " is not a key service")
		}
	}
	if cfg.Antigravity.ClientID == "" || cfg.Antigravity.ClientSecret == "" {
		cfg.Providers = slices.DeleteFunc(slices.Clone(cfg.Providers), func(p string) bool { return p == GoogleAntigravity })
	}
	cfg.Originator = cmp.Or(cfg.Originator, "vue_ai_component")
	cfg.AgentName = cmp.Or(cfg.AgentName, cfg.Originator)
	h := &Handler{cfg: cfg, mux: http.NewServeMux(), client: cfg.Client, log: cfg.Log, logins: newLogins(), chatgpt: newChatGPTState(), site: newSiteState(), speechCatalog: &speechCatalog{}}
	if len(cfg.SiteSecret) > 0 {
		h.seal = sealer(cfg.SiteSecret)
	}
	if h.client == nil {
		h.client = &http.Client{Timeout: upstreamTimeout}
	}
	if h.log == nil {
		h.log = slog.New(slog.DiscardHandler)
	}
	if h.cfg.WriteError == nil {
		h.cfg.WriteError = h.writeError
	}
	handle := func(pattern string, fn func(w http.ResponseWriter, r *http.Request) error) {
		method, path, _ := strings.Cut(pattern, " ")
		h.mux.HandleFunc(method+" "+cfg.Prefix+path, func(w http.ResponseWriter, r *http.Request) {
			if err := fn(w, r); err != nil {
				if e, ok := errors.AsType[*Error](err); ok && e.retryAfter > 0 {
					w.Header().Set("Retry-After", strconv.Itoa(e.retryAfter))
				}
				h.cfg.WriteError(w, r, err)
			}
		})
	}
	handle("GET status", h.status)
	handle("POST oauth/{service}/start", h.oauthStart)
	handle("POST oauth/{service}/complete", h.oauthComplete)
	handle("DELETE oauth/{service}", h.oauthDisconnect)
	handle("GET {service}/models", h.models)
	handle("POST {service}/chat", h.chat)
	handle("GET {service}/image-models", h.imageModels)
	handle("POST {service}/images", h.images)
	handle("GET {service}/speech-models", h.speechModels)
	handle("POST {service}/speech", h.speech)
	handle("GET admin/site", h.adminGet)
	handle("PUT admin/site", h.adminPut)
	handle("POST admin/site/{service}/check", h.adminCheck)
	handle("GET admin/site/{service}/models", h.adminModels)
	handle("POST admin/site/{service}/keys/{id}/clear", h.adminClear)
	return h
}

// ServeHTTP implements http.Handler. Requests outside the route set answer a JSON 404.
func (h *Handler) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	if _, pattern := h.mux.Handler(r); pattern == "" {
		h.cfg.WriteError(w, r, errNotFound("Not found."))
		return
	}
	h.mux.ServeHTTP(w, r)
}

var errLoginOff = &Error{Status: http.StatusForbidden, Code: "oauth_disabled", Message: "This sign-in is turned off here."}

// login resolves the path's service among the offered login services. usable also asks the site's toggle and
// Config.Allowed.
func (h *Handler) login(r *http.Request, user string, usable bool) (string, oauthVendor, error) {
	s := r.PathValue("service")
	v, ok := oauthVendors[s]
	if !ok || !slices.Contains(h.cfg.Providers, s) {
		return "", nil, errNotFound("Unknown service.")
	}
	if usable {
		on, err := h.loginEnabled(r, user, s)
		if err != nil {
			return "", nil, err
		}
		if !on {
			return "", nil, errLoginOff
		}
	}
	return s, v, nil
}

// loginEnabled reports whether the site's toggle and Config.Allowed let the user use a login service.
func (h *Handler) loginEnabled(r *http.Request, user, s string) (bool, error) {
	if h.cfg.SiteStore != nil {
		d, err := h.siteDoc(r.Context())
		if err != nil {
			return false, err
		}
		if !d.loginOn(s) {
			return false, nil
		}
	}
	if h.cfg.Allowed == nil {
		return true, nil
	}
	return h.cfg.Allowed(r, user, s)
}

func (h *Handler) base(name, def string) string {
	if v := h.cfg.BaseURLs[name]; v != "" {
		return strings.TrimRight(v, "/")
	}
	return def
}

// keyBase is the origin of a key vendor request. The service's base_url setting wins over Config.BaseURLs and def.
func (h *Handler) keyBase(c *Credential, name, def string) string {
	if c.base != "" {
		return c.base
	}
	return h.base(name, def)
}

// serviceStatus is one service's entry of GET status. key_match is the Store's Account.KeyMatch.
type serviceStatus struct {
	Kind      string     `json:"kind"`
	Enabled   bool       `json:"enabled"`
	Connected bool       `json:"connected"`
	Email     string     `json:"email,omitempty"`
	AccountID string     `json:"account_id,omitempty"`
	ExpiresAt *time.Time `json:"expires_at,omitempty"`
	KeyMatch  *bool      `json:"key_match,omitempty"`
	Uses      *siteUses  `json:"uses,omitempty"`
	// Restricted names the uses whose model routes answer the site's allowlist. Nil when none is restricted.
	Restricted *siteRestricted `json:"restricted,omitempty"`
}

// siteRestricted marks the uses with an allowlist. Unrestricted uses are left out.
type siteRestricted struct {
	Chat   bool `json:"chat,omitempty"`
	Image  bool `json:"image,omitempty"`
	Speech bool `json:"speech,omitempty"`
}

// siteUses are the default models and voice of a key service's site settings.
type siteUses struct {
	Chat   string `json:"chat,omitempty"`
	Image  string `json:"image,omitempty"`
	Speech string `json:"speech,omitempty"`
	Voice  string `json:"voice,omitempty"`
}

func (h *Handler) statusOf(r *http.Request, user string) (map[string]any, error) {
	accounts, err := h.cfg.Store.Accounts(r, user)
	if err != nil {
		return nil, err
	}
	var d *siteDoc
	if h.cfg.SiteStore != nil {
		if d, err = h.siteDoc(r.Context()); err != nil {
			return nil, err
		}
	}
	out := make(map[string]serviceStatus, len(h.cfg.Providers)+len(keyServices))
	for _, p := range h.cfg.Providers {
		s := serviceStatus{Kind: "login"}
		if s.Enabled, err = h.loginEnabled(r, user, p); err != nil {
			return nil, err
		}
		if a, ok := accounts[p]; ok && a.Connected {
			s.Connected, s.Email, s.AccountID, s.KeyMatch = true, a.Email, a.AccountID, a.KeyMatch
			if !a.ExpiresAt.IsZero() {
				t := a.ExpiresAt.UTC()
				s.ExpiresAt = &t
			}
		}
		out[p] = s
	}
	if d == nil {
		return map[string]any{"services": out}, nil
	}
	for _, svc := range keyServices {
		pool := d.pool(svc, h.cfg.EnvKeys[svc])
		if !slices.ContainsFunc(pool, func(k poolKey) bool { return k.enabled }) {
			continue
		}
		s := serviceStatus{Kind: "site", Enabled: true}
		if h.cfg.SiteAllowed != nil {
			if s.Enabled, err = h.cfg.SiteAllowed(r, user, svc); err != nil {
				return nil, err
			}
		}
		s.Connected = s.Enabled && slices.ContainsFunc(pool, func(k poolKey) bool { return k.enabled && k.status.State != stateInvalid })
		set := d.settings(svc)
		s.Uses = &siteUses{Chat: set.Chat.Model, Image: set.Image.Model, Speech: set.Speech.Model, Voice: set.Speech.Voice}
		if r := (siteRestricted{Chat: set.Chat.allowlist() != nil, Image: set.Image.allowlist() != nil, Speech: set.Speech.allowlist() != nil}); r != (siteRestricted{}) {
			s.Restricted = &r
		}
		out[svc] = s
	}
	return map[string]any{"services": out}, nil
}

func (h *Handler) status(w http.ResponseWriter, r *http.Request) error {
	user, err := h.cfg.User(r)
	if err != nil {
		return err
	}
	st, err := h.statusOf(r, user)
	if err != nil {
		return err
	}
	return writeJSON(w, http.StatusOK, st)
}

func writeJSON(w http.ResponseWriter, status int, v any) error {
	w.Header().Set("Content-Type", "application/json; charset=utf-8")
	w.Header().Set("Cache-Control", "no-store")
	w.WriteHeader(status)
	return json.NewEncoder(w).Encode(v)
}

func (h *Handler) writeError(w http.ResponseWriter, r *http.Request, err error) {
	var e *Error
	switch {
	case errors.As(err, &e):
	case errors.Is(err, context.Canceled) && r.Context().Err() != nil:
		return
	default:
		h.log.Error("ai request failed", "method", r.Method, "path", r.URL.Path, "err", err)
		e = &Error{Status: http.StatusInternalServerError, Code: "internal", Message: "Something went wrong."}
	}
	type body struct {
		Code    string            `json:"code"`
		Message string            `json:"message"`
		Fields  map[string]string `json:"fields,omitempty"`
	}
	_ = writeJSON(w, e.Status, map[string]body{"error": {e.Code, e.Message, e.Fields}})
}
