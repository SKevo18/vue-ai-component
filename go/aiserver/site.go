package aiserver

import (
	"bytes"
	"context"
	"crypto/aes"
	"crypto/cipher"
	"crypto/hkdf"
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"maps"
	"slices"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"time"
)

// SiteStore keeps the site document, the package's own versioned JSON with the sign-in toggles, the site key pools
// and their health. The host stores the bytes as they come. A host migration may write a key with a plain "secret"
// into a document, the handler seals it on its next save.
type SiteStore interface {
	// LoadSite returns the stored document, nil without an error when none is stored yet.
	LoadSite(ctx context.Context) ([]byte, error)
	// SaveSite replaces the stored document.
	SaveSite(ctx context.Context, doc []byte) error
}

// EnvKeys reads AI_KEYS_OPENAI_PLATFORM, AI_KEYS_ANTHROPIC_CLAUDE_PLATFORM, AI_KEYS_GOOGLE_STUDIO and
// AI_KEYS_OPENROUTER, each a comma-separated list of keys.
func EnvKeys(getenv func(string) string) map[string][]string {
	out := map[string][]string{}
	for _, svc := range keyServices {
		for k := range strings.SplitSeq(getenv(envVar(svc)), ",") {
			if k = strings.TrimSpace(k); k != "" {
				out[svc] = append(out[svc], k)
			}
		}
	}
	return out
}

// envVar is the environment variable of a key service's env keys, for example AI_KEYS_GOOGLE_STUDIO.
func envVar(svc string) string {
	return "AI_KEYS_" + strings.ToUpper(strings.ReplaceAll(svc, "-", "_"))
}

// The uses of a service, each with its own settings.
const (
	useChat   = "chat"
	useImage  = "image"
	useSpeech = "speech"
)

const (
	siteVersion  = 1
	maxAdminKeys = 20
	maxLabel     = 80
	maxSecret    = 512
	maxSettings  = 64 << 10
	maxBaseURL   = 300
	maxReason    = 300
)

// Key states. The zero state "" is a key never used.
const (
	stateOK      = "ok"
	stateInvalid = "invalid"
	stateLimited = "limited"
)

// keyStatus is the health of a site key. Models holds the rate limits of single models, which leave the key's state
// as it is.
type keyStatus struct {
	State  string                `json:"state"`
	Code   string                `json:"code,omitempty"`
	Reason string                `json:"reason,omitempty"`
	At     time.Time             `json:"at,omitzero"`
	Until  time.Time             `json:"until,omitzero"`
	Models map[string]modelLimit `json:"models,omitempty"`
}

// modelLimit is a 429 of one model on one key.
type modelLimit struct {
	Until  time.Time `json:"until"`
	Code   string    `json:"code,omitempty"`
	Reason string    `json:"reason,omitempty"`
	At     time.Time `json:"at"`
}

// blockedUntil reports whether the key waits out a rate limit of its own or of model at now, and until when. An
// empty model asks for the key's own limit only.
func (s keyStatus) blockedUntil(model string, now time.Time) (time.Time, bool) {
	var until time.Time
	if s.State == stateLimited && s.Until.After(now) {
		until = s.Until
	}
	if l, ok := s.Models[model]; ok && model != "" && l.Until.After(now) && l.Until.After(until) {
		until = l.Until
	}
	return until, !until.IsZero()
}

// prune drops the model limits that ran out by now.
func (s *keyStatus) prune(now time.Time) {
	maps.DeleteFunc(s.Models, func(_ string, l modelLimit) bool { return !l.Until.After(now) })
	if len(s.Models) == 0 {
		s.Models = nil
	}
}

// useSettings are the settings of one use of a service.
type useSettings struct {
	Model  string          `json:"model,omitempty"`
	Models []string        `json:"models,omitempty"`
	Voice  string          `json:"voice,omitempty"`
	Body   json.RawMessage `json:"body,omitempty"`
}

// allowlist is the models users may pick, nil when any model goes.
func (u useSettings) allowlist() []string {
	if len(u.Models) > 0 {
		return u.Models
	}
	if u.Model != "" {
		return []string{u.Model}
	}
	return nil
}

func (u useSettings) allows(model string) bool {
	ids := u.allowlist()
	return ids == nil || slices.Contains(ids, model)
}

// siteSettings are the request settings of a key service.
type siteSettings struct {
	BaseURL string      `json:"base_url,omitempty"`
	Chat    useSettings `json:"chat,omitzero"`
	Image   useSettings `json:"image,omitzero"`
	Speech  useSettings `json:"speech,omitzero"`
}

func (s siteSettings) use(use string) useSettings {
	switch use {
	case useImage:
		return s.Image
	case useSpeech:
		return s.Speech
	}
	return s.Chat
}

// siteDoc is the site document. Secrets are plain in memory and sealed at rest when Config.SiteSecret is set.
type siteDoc struct {
	Version  int                     `json:"version"`
	Logins   map[string]bool         `json:"logins,omitempty"`
	Services map[string]*siteService `json:"services,omitempty"`
}

// siteService is a key service's pool of admin keys, the state of its env keys by id and its settings.
type siteService struct {
	Keys     []*siteKey           `json:"keys,omitempty"`
	Env      map[string]*envState `json:"env,omitempty"`
	Settings siteSettings         `json:"settings,omitzero"`
}

// siteKey is an admin key. At rest Sealed holds the sealed secret, or Secret the plain one without a SiteSecret.
type siteKey struct {
	ID      string    `json:"id"`
	Label   string    `json:"label"`
	Enabled bool      `json:"enabled"`
	Secret  string    `json:"secret,omitempty"`
	Sealed  string    `json:"sealed,omitempty"`
	Status  keyStatus `json:"status,omitzero"`
}

// envState is the stored state of an env key.
type envState struct {
	Disabled bool      `json:"disabled,omitempty"`
	Status   keyStatus `json:"status,omitzero"`
}

// loginOn reports the sign-in toggle. Without an entry only openai-codex is on.
func (d *siteDoc) loginOn(s string) bool {
	if on, ok := d.Logins[s]; ok {
		return on
	}
	return s == OpenAICodex
}

func (d *siteDoc) settings(svc string) siteSettings {
	if s := d.Services[svc]; s != nil {
		return s.Settings
	}
	return siteSettings{}
}

// service returns the service's entry for a change, adding it when missing.
func (d *siteDoc) service(svc string) *siteService {
	s := d.Services[svc]
	if s == nil {
		s = &siteService{}
		d.Services[svc] = s
	}
	if s.Env == nil {
		s.Env = map[string]*envState{}
	}
	return s
}

func (s *siteService) env(id string) *envState {
	e := s.Env[id]
	if e == nil {
		e = &envState{}
		s.Env[id] = e
	}
	return e
}

// changeStatus applies a change to the health of the admin or env key with the id.
func (s *siteService) changeStatus(id string, change func(*keyStatus)) {
	for _, k := range s.Keys {
		if k.ID == id {
			change(&k.Status)
			return
		}
	}
	if strings.HasPrefix(id, "env-") {
		change(&s.env(id).Status)
	}
}

// poolKey is one key of a service's pool as requests use it.
type poolKey struct {
	id, label, secret, source string
	enabled                   bool
	status                    keyStatus
}

// pool lists the service's admin keys, then its env keys.
func (d *siteDoc) pool(svc string, env []string) []poolKey {
	s := d.Services[svc]
	if s == nil {
		s = &siteService{}
	}
	out := make([]poolKey, 0, len(s.Keys)+len(env))
	for _, k := range s.Keys {
		out = append(out, poolKey{id: k.ID, label: k.Label, secret: k.Secret, source: "admin", enabled: k.Enabled, status: k.Status})
	}
	seen := map[string]bool{}
	for i, secret := range env {
		id := envKeyID(secret)
		if seen[id] {
			continue
		}
		seen[id] = true
		k := poolKey{id: id, label: envVar(svc) + " " + strconv.Itoa(i+1), secret: secret, source: "env", enabled: true}
		if e := s.Env[id]; e != nil {
			k.enabled, k.status = !e.Disabled, e.Status
		}
		out = append(out, k)
	}
	return out
}

// envKeyID is the stable id of an env key, "env-" and the first 8 hex chars of the secret's SHA-256.
func envKeyID(secret string) string {
	sum := sha256.Sum256([]byte(secret))
	return "env-" + hex.EncodeToString(sum[:4])
}

func newKeyID() string {
	return hex.EncodeToString(randomBytes(8))
}

// siteState is the handler's cache of the site document and its round-robin counters.
type siteState struct {
	// mu serializes loads and load-modify-save cycles of the document.
	mu  sync.Mutex
	doc *siteDoc
	// turns count the requests of each key service.
	turns map[string]*atomic.Uint64
}

func newSiteState() *siteState {
	s := &siteState{turns: map[string]*atomic.Uint64{}}
	for _, svc := range keyServices {
		s.turns[svc] = &atomic.Uint64{}
	}
	return s
}

// siteDoc returns the cached document, loading it first when a save dropped it. The caller must not change it.
func (h *Handler) siteDoc(ctx context.Context) (*siteDoc, error) {
	h.site.mu.Lock()
	defer h.site.mu.Unlock()
	if h.site.doc == nil {
		d, err := h.readSite(ctx)
		if err != nil {
			return nil, err
		}
		h.site.doc = d
	}
	return h.site.doc, nil
}

// freshSite loads the stored document into the cache and returns it. The caller must not change it.
func (h *Handler) freshSite(ctx context.Context) (*siteDoc, error) {
	h.site.mu.Lock()
	defer h.site.mu.Unlock()
	d, err := h.readSite(ctx)
	if err != nil {
		return nil, err
	}
	h.site.doc = d
	return d, nil
}

// updateSite loads the stored document, applies change and saves the result, which becomes the cache. An error of
// change saves nothing.
func (h *Handler) updateSite(ctx context.Context, change func(d *siteDoc) error) (*siteDoc, error) {
	h.site.mu.Lock()
	defer h.site.mu.Unlock()
	d, err := h.readSite(ctx)
	if err != nil {
		return nil, err
	}
	if err := change(d); err != nil {
		return nil, err
	}
	now := time.Now()
	for _, s := range d.Services {
		for _, k := range s.Keys {
			k.Status.prune(now)
		}
		for _, e := range s.Env {
			e.Status.prune(now)
		}
	}
	raw, err := h.encodeSite(d)
	if err != nil {
		return nil, err
	}
	h.site.doc = nil
	if err := h.cfg.SiteStore.SaveSite(ctx, raw); err != nil {
		return nil, err
	}
	h.site.doc = d
	return d, nil
}

// readSite loads and opens the stored document. Toggles of login services this package no longer has are dropped. A
// key without an id gets one derived from its secret, so that it keeps its id until the next save stores it.
func (h *Handler) readSite(ctx context.Context) (*siteDoc, error) {
	raw, err := h.cfg.SiteStore.LoadSite(ctx)
	if err != nil {
		return nil, err
	}
	d := &siteDoc{}
	if len(bytes.TrimSpace(raw)) > 0 {
		if err := json.Unmarshal(raw, d); err != nil {
			return nil, fmt.Errorf("aiserver: site document: %w", err)
		}
	}
	if d.Version > siteVersion {
		return nil, fmt.Errorf("aiserver: site document version %d is newer than this package", d.Version)
	}
	d.Version = siteVersion
	if d.Logins == nil {
		d.Logins = map[string]bool{}
	}
	maps.DeleteFunc(d.Logins, func(id string, _ bool) bool { _, ok := oauthVendors[id]; return !ok })
	if d.Services == nil {
		d.Services = map[string]*siteService{}
	}
	for svc, s := range d.Services {
		if s == nil {
			delete(d.Services, svc)
			continue
		}
		s.Keys = slices.DeleteFunc(s.Keys, func(k *siteKey) bool { return k == nil })
		for _, k := range s.Keys {
			if k.Sealed != "" {
				if k.Secret, err = h.openSecret(svc, k.ID, k.Sealed); err != nil {
					return nil, err
				}
				k.Sealed = ""
			}
			if k.ID == "" {
				sum := sha256.Sum256([]byte(k.Secret))
				k.ID = hex.EncodeToString(sum[:8])
			}
		}
	}
	return d, nil
}

// encodeSite is the document as stored, its secrets sealed when the handler has a SiteSecret.
func (h *Handler) encodeSite(d *siteDoc) ([]byte, error) {
	out := siteDoc{Version: siteVersion, Logins: d.Logins, Services: make(map[string]*siteService, len(d.Services))}
	for svc, s := range d.Services {
		cp := *s
		cp.Keys = make([]*siteKey, len(s.Keys))
		for i, k := range s.Keys {
			kk := *k
			if h.seal != nil {
				kk.Sealed, kk.Secret = h.sealSecret(svc, k.ID, k.Secret), ""
			}
			cp.Keys[i] = &kk
		}
		out.Services[svc] = &cp
	}
	return json.Marshal(out)
}

// sealer is the AES-256-GCM cipher of site secrets, its key derived from the SiteSecret with HKDF-SHA256.
func sealer(secret []byte) cipher.AEAD {
	key, err := hkdf.Key(sha256.New, secret, nil, "vue-ai-component site keys", 32)
	if err != nil {
		panic("aiserver: SiteSecret: " + err.Error())
	}
	block, err := aes.NewCipher(key)
	if err != nil {
		panic(err)
	}
	aead, err := cipher.NewGCM(block)
	if err != nil {
		panic(err)
	}
	return aead
}

// sealSecret seals a key's secret, bound to its service and id.
func (h *Handler) sealSecret(svc, id, secret string) string {
	nonce := randomBytes(h.seal.NonceSize())
	return base64.RawStdEncoding.EncodeToString(h.seal.Seal(nonce, nonce, []byte(secret), []byte(svc+"/"+id)))
}

var errSealed = errors.New("aiserver: the site document has sealed secrets that Config.SiteSecret does not open")

func (h *Handler) openSecret(svc, id, sealed string) (string, error) {
	if h.seal == nil {
		return "", errSealed
	}
	raw, err := base64.RawStdEncoding.DecodeString(sealed)
	n := h.seal.NonceSize()
	if err != nil || len(raw) < n {
		return "", errSealed
	}
	plain, err := h.seal.Open(nil, raw[:n], raw[n:], []byte(svc+"/"+id))
	if err != nil {
		return "", errSealed
	}
	return string(plain), nil
}

// mergePayload deep-merges the JSON object body into payload. Objects merge recursively, arrays and scalars replace.
func mergePayload(payload map[string]json.RawMessage, body json.RawMessage) error {
	if len(body) == 0 {
		return nil
	}
	var extra map[string]json.RawMessage
	if err := json.Unmarshal(body, &extra); err != nil {
		return err
	}
	for k, v := range extra {
		payload[k] = mergeJSON(payload[k], v)
	}
	return nil
}

// mergeJSON merges src into dst when both are objects, else src replaces dst.
func mergeJSON(dst, src json.RawMessage) json.RawMessage {
	var d, s map[string]json.RawMessage
	if json.Unmarshal(src, &s) != nil || s == nil || json.Unmarshal(dst, &d) != nil || d == nil {
		return src
	}
	for k, v := range s {
		d[k] = mergeJSON(d[k], v)
	}
	out, _ := json.Marshal(d) // the parts are valid JSON
	return out
}

// withBody is body with the JSON object extra deep-merged in.
func withBody(body any, extra json.RawMessage) (any, error) {
	if len(extra) == 0 {
		return body, nil
	}
	raw, err := json.Marshal(body)
	if err != nil {
		return nil, err
	}
	var m map[string]json.RawMessage
	if err := json.Unmarshal(raw, &m); err != nil {
		return nil, err
	}
	return m, mergePayload(m, extra)
}
