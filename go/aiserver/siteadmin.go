package aiserver

import (
	"bytes"
	"encoding/json"
	"io"
	"maps"
	"net/http"
	"net/url"
	"slices"
	"strconv"
	"strings"
	"time"
	"unicode/utf8"
)

// adminKey is a key of GET admin/site, its secret masked as hint.
type adminKey struct {
	ID      string    `json:"id"`
	Label   string    `json:"label"`
	Hint    string    `json:"hint"`
	Enabled bool      `json:"enabled"`
	Source  string    `json:"source"`
	Status  keyStatus `json:"status"`
}

type adminService struct {
	Keys     []adminKey   `json:"keys"`
	Settings siteSettings `json:"settings"`
}

// siteAdmin is the answer of the admin/site routes.
type siteAdmin struct {
	Logins   map[string]bool         `json:"logins"`
	Services map[string]adminService `json:"services"`
	Env      map[string]string       `json:"env"`
}

// adminKeyInput is a key of PUT admin/site. An admin key without an id is new, an env key takes only enabled.
type adminKeyInput struct {
	ID      string  `json:"id"`
	Label   string  `json:"label"`
	Enabled bool    `json:"enabled"`
	Secret  *string `json:"secret"`
}

// adminServiceInput is a service of PUT admin/site. Absent keys or settings stay as they are.
type adminServiceInput struct {
	Keys     []adminKeyInput `json:"keys"`
	Settings json.RawMessage `json:"settings"`
}

type siteAdminInput struct {
	Logins   map[string]bool              `json:"logins"`
	Services map[string]adminServiceInput `json:"services"`
}

var errNotAdmin = &Error{Status: http.StatusForbidden, Code: "forbidden", Message: "Only site admins may do this."}

// admin checks that the site routes are on and the user is an admin.
func (h *Handler) admin(r *http.Request) error {
	if h.cfg.SiteStore == nil || h.cfg.Admin == nil {
		return errNotFound("Not found.")
	}
	user, err := h.cfg.User(r)
	if err != nil {
		return err
	}
	ok, err := h.cfg.Admin(r, user)
	if err != nil {
		return err
	}
	if !ok {
		return errNotAdmin
	}
	return nil
}

// adminService resolves the path's key service of an admin route.
func (h *Handler) adminService(r *http.Request) (string, vendor, error) {
	if err := h.admin(r); err != nil {
		return "", nil, err
	}
	svc := r.PathValue("service")
	v, ok := keyVendors[svc]
	if !ok {
		return "", nil, errNotFound("Unknown service.")
	}
	return svc, v, nil
}

// adminView is the document as admins see it, with the toggles of the offered sign-ins and every key service.
func (h *Handler) adminView(d *siteDoc) siteAdmin {
	v := siteAdmin{Logins: make(map[string]bool, len(h.cfg.Providers)), Services: make(map[string]adminService, len(keyServices)), Env: make(map[string]string, len(keyServices))}
	for _, p := range h.cfg.Providers {
		v.Logins[p] = d.loginOn(p)
	}
	for _, svc := range keyServices {
		pool := d.pool(svc, h.cfg.EnvKeys[svc])
		keys := make([]adminKey, 0, len(pool))
		for _, k := range pool {
			keys = append(keys, adminKey{ID: k.id, Label: k.label, Hint: hint(k.secret), Enabled: k.enabled, Source: k.source, Status: k.status})
		}
		v.Services[svc] = adminService{Keys: keys, Settings: d.settings(svc)}
		v.Env[svc] = envVar(svc)
	}
	return v
}

// hint masks a secret to its first 3 and last 4 characters. A short one shows nothing.
func hint(secret string) string {
	if len(secret) < 12 {
		return "..."
	}
	return secret[:3] + "..." + secret[len(secret)-4:]
}

func (h *Handler) adminGet(w http.ResponseWriter, r *http.Request) error {
	if err := h.admin(r); err != nil {
		return err
	}
	d, err := h.freshSite(r.Context())
	if err != nil {
		return err
	}
	return writeJSON(w, http.StatusOK, h.adminView(d))
}

func (h *Handler) adminPut(w http.ResponseWriter, r *http.Request) error {
	if err := h.admin(r); err != nil {
		return err
	}
	var in siteAdminInput
	if err := bind(r, &in); err != nil {
		return err
	}
	d, err := h.updateSite(r.Context(), func(d *siteDoc) error { return h.applyAdmin(d, in) })
	if err != nil {
		return err
	}
	return writeJSON(w, http.StatusOK, h.adminView(d))
}

// adminCheck lists the chat models with every enabled key of the service and records what the vendor answered.
func (h *Handler) adminCheck(w http.ResponseWriter, r *http.Request) error {
	svc, v, err := h.adminService(r)
	if err != nil {
		return err
	}
	ctx := r.Context()
	d, err := h.freshSite(ctx)
	if err != nil {
		return err
	}
	base := d.settings(svc).BaseURL
	changes := map[string]func(*keyStatus){}
	for _, k := range d.pool(svc, h.cfg.EnvKeys[svc]) {
		if !k.enabled {
			continue
		}
		_, err := v.models(ctx, h, &Credential{key: k.secret, base: base})
		if ctx.Err() != nil {
			return ctx.Err()
		}
		if _, change := judge(err, keyStatus{}, "", time.Now()); change != nil {
			changes[k.id] = change
		}
	}
	if len(changes) > 0 {
		d, err = h.updateSite(ctx, func(d *siteDoc) error {
			s := d.service(svc)
			for id, change := range changes {
				s.changeStatus(id, change)
			}
			return nil
		})
		if err != nil {
			return err
		}
	}
	return writeJSON(w, http.StatusOK, h.adminView(d))
}

// adminClear lifts the rate limits of one admin or env key. A model in the body lifts only that model's limit,
// without one every model limit and the key's own limit go. An invalid key stays invalid.
func (h *Handler) adminClear(w http.ResponseWriter, r *http.Request) error {
	svc, _, err := h.adminService(r)
	if err != nil {
		return err
	}
	raw, err := io.ReadAll(http.MaxBytesReader(nil, r.Body, maxBody))
	if err != nil {
		return errBad("The request body could not be read.")
	}
	var in struct {
		Model string `json:"model"`
	}
	if len(bytes.TrimSpace(raw)) > 0 {
		if err := json.Unmarshal(raw, &in); err != nil {
			return errBad("Invalid JSON: " + err.Error())
		}
	}
	id := r.PathValue("id")
	d, err := h.updateSite(r.Context(), func(d *siteDoc) error {
		if !slices.ContainsFunc(d.pool(svc, h.cfg.EnvKeys[svc]), func(k poolKey) bool { return k.id == id }) {
			return errNotFound("Unknown key.")
		}
		d.service(svc).changeStatus(id, func(s *keyStatus) {
			if in.Model != "" {
				delete(s.Models, in.Model)
				return
			}
			s.Models = nil
			if s.State == stateLimited {
				s.State, s.Code, s.Reason, s.Until = "", "", "", time.Time{}
			}
		})
		return nil
	})
	if err != nil {
		return err
	}
	return writeJSON(w, http.StatusOK, h.adminView(d))
}

// adminModels lists the vendor's models of a use through a usable site key, ignoring the allowlist.
func (h *Handler) adminModels(w http.ResponseWriter, r *http.Request) error {
	svc, v, err := h.adminService(r)
	if err != nil {
		return err
	}
	use := r.URL.Query().Get("use")
	if use == "" {
		use = useChat
	}
	if !slices.Contains([]string{useChat, useImage, useSpeech}, use) {
		return errInvalid("use", "The use must be chat, image or speech.")
	}
	if lister(v, use) == nil {
		return errNotSupported
	}
	d, err := h.siteDoc(r.Context())
	if err != nil {
		return err
	}
	list, err := h.siteModels(r.Context(), &target{service: svc, vendor: v, site: d}, use, true)
	return writeModels(w, list, err)
}

// fieldErrors collects the validation errors of an admin change by field path.
type fieldErrors map[string]string

func (f fieldErrors) err() error {
	if len(f) == 0 {
		return nil
	}
	msg := "Check the marked fields."
	if len(f) == 1 {
		for _, m := range f {
			msg = m
		}
	}
	return &Error{Status: http.StatusUnprocessableEntity, Code: "validation", Message: msg, Fields: f}
}

// applyAdmin applies an admin change to the document, or names every invalid field and changes nothing that counts. A
// toggle of a login service this package no longer has is ignored, so that a stale document saves.
func (h *Handler) applyAdmin(d *siteDoc, in siteAdminInput) error {
	errs := fieldErrors{}
	for id, on := range in.Logins {
		if _, ok := oauthVendors[id]; !ok {
			continue
		}
		if !slices.Contains(h.cfg.Providers, id) {
			errs["logins."+id] = "This sign-in is not offered here."
			continue
		}
		d.Logins[id] = on
	}
	for _, svc := range slices.Sorted(maps.Keys(in.Services)) {
		si, path := in.Services[svc], "services."+svc
		if _, ok := keyVendors[svc]; !ok {
			errs[path] = "Unknown service."
			continue
		}
		s := d.service(svc)
		if si.Keys != nil {
			h.applyKeys(svc, s, si.Keys, path+".keys", errs)
		}
		if si.Settings != nil {
			if set, ok := validSettings(si.Settings, path+".settings", errs); ok {
				s.Settings = set
			}
		}
	}
	return errs.err()
}

// applyKeys replaces the service's admin keys with the listed ones and sets the enabled flag of listed env keys.
// An existing admin key keeps its secret unless a new one comes. Re-enabling a key or a new secret clears invalid.
func (h *Handler) applyKeys(svc string, s *siteService, list []adminKeyInput, path string, errs fieldErrors) {
	env := map[string]bool{}
	for _, secret := range h.cfg.EnvKeys[svc] {
		env[envKeyID(secret)] = true
	}
	old := make(map[string]*siteKey, len(s.Keys))
	for _, k := range s.Keys {
		old[k.ID] = k
	}
	seen := map[string]bool{}
	keys := make([]*siteKey, 0, len(list))
	for i, in := range list {
		p := path + "." + strconv.Itoa(i)
		if in.ID != "" {
			if seen[in.ID] {
				errs[p+".id"] = "This key is listed twice."
				continue
			}
			seen[in.ID] = true
		}
		if env[in.ID] {
			if in.Secret != nil {
				errs[p+".secret"] = "An environment key cannot change here."
				continue
			}
			e := s.env(in.ID)
			if in.Enabled && e.Disabled && e.Status.State == stateInvalid {
				e.Status = keyStatus{}
			}
			e.Disabled = !in.Enabled
			continue
		}
		var k siteKey
		if in.ID != "" {
			o, ok := old[in.ID]
			if !ok {
				errs[p+".id"] = "This key no longer exists."
				continue
			}
			k = *o
			if in.Enabled && !k.Enabled && k.Status.State == stateInvalid {
				k.Status = keyStatus{}
			}
		} else {
			if in.Secret == nil {
				errs[p+".secret"] = "Paste the API key."
				continue
			}
			k.ID = newKeyID()
		}
		if in.Secret != nil {
			secret := strings.TrimSpace(*in.Secret)
			if secret == "" || len(secret) > maxSecret || strings.ContainsAny(secret, " \t\r\n") {
				errs[p+".secret"] = "Paste the API key, at most 512 characters."
				continue
			}
			k.Secret, k.Status = secret, keyStatus{}
		}
		k.Label, k.Enabled = strings.TrimSpace(in.Label), in.Enabled
		if utf8.RuneCountInString(k.Label) > maxLabel {
			errs[p+".label"] = "The label takes at most 80 characters."
			continue
		}
		keys = append(keys, &k)
	}
	if len(keys) > maxAdminKeys {
		errs[path] = "A service takes at most 20 keys."
	}
	s.Keys = keys
}

// validSettings checks a service's settings and adds the errors to errs.
func validSettings(raw json.RawMessage, path string, errs fieldErrors) (siteSettings, bool) {
	var set siteSettings
	if len(raw) > maxSettings {
		errs[path] = "The settings take at most 64 KiB."
		return set, false
	}
	if string(bytes.TrimSpace(raw)) == "null" {
		return set, true
	}
	dec := json.NewDecoder(bytes.NewReader(raw))
	dec.DisallowUnknownFields()
	if err := dec.Decode(&set); err != nil {
		errs[path] = "The settings must be an object of base_url, chat, image and speech."
		return set, false
	}
	ok := true
	bad := func(field, msg string) {
		errs[path+"."+field] = msg
		ok = false
	}
	set.BaseURL = strings.TrimRight(strings.TrimSpace(set.BaseURL), "/")
	if set.BaseURL != "" {
		u, err := url.Parse(set.BaseURL)
		if err != nil || (u.Scheme != "http" && u.Scheme != "https") || u.Host == "" || len(set.BaseURL) > maxBaseURL {
			bad("base_url", "Enter an http or https URL of at most 300 characters.")
		}
	}
	for name, us := range map[string]*useSettings{useChat: &set.Chat, useImage: &set.Image, useSpeech: &set.Speech} {
		if us.Model != "" && !modelID.MatchString(us.Model) {
			bad(name+".model", "Enter a model id.")
		}
		for i, m := range us.Models {
			if !modelID.MatchString(m) {
				bad(name+".models."+strconv.Itoa(i), "Enter a model id.")
			}
		}
		if us.Voice != "" && !voiceName.MatchString(us.Voice) {
			bad(name+".voice", "Enter a voice name.")
		}
		switch body := bytes.TrimSpace(us.Body); {
		case len(body) == 0 || string(body) == "null":
			us.Body = nil
		case body[0] != '{':
			bad(name+".body", "The body must be a JSON object.")
		}
	}
	return set, ok
}
