package aiserver

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"math"
	"net/http"
	"slices"
	"strconv"
	"strings"
	"time"
	"unicode/utf8"
)

const (
	// limitedFor is how long a 429 without a usable retry time benches a key or model.
	limitedFor = 10 * time.Minute
	// unpaidFor is how long a 402 benches a model, or the key when the request names none. An account without
	// credits often still serves free models, so a 402 does not mark the key invalid.
	unpaidFor = time.Hour
	// okEvery is how often a 2xx refreshes the stored time of a key that is already ok.
	okEvery = time.Minute
)

var (
	errModelNotAllowed = &Error{Status: http.StatusForbidden, Code: "model_not_allowed", Message: "This model is not allowed here."}
	errNoKeys          = &Error{Status: http.StatusServiceUnavailable, Code: "no_keys", Message: "No site key of this service works right now."}
)

// keyRejections are the texts of a 400 that refuses the key itself, as Gemini answers an invalid or expired key.
var keyRejections = [][]byte{[]byte("API_KEY_INVALID"), []byte("API key not valid"), []byte("API key expired")}

// judge reads the outcome of a site attempt for model, empty when the request names none. It reports whether the
// next key gets a turn and returns the change of the key's status, nil when it stays. A 429 or 402 limits only the
// model, unless the request names none or the vendor reports the key's quota as spent.
func judge(err error, prev keyStatus, model string, now time.Time) (bool, func(*keyStatus)) {
	now = now.UTC().Truncate(time.Second)
	if err == nil {
		_, modelLimited := prev.Models[model]
		if prev.State == stateOK && now.Sub(prev.At) < okEvery && !modelLimited {
			return false, nil
		}
		return false, func(s *keyStatus) {
			*s = keyStatus{State: stateOK, At: now, Models: s.Models}
			delete(s.Models, model)
		}
	}
	if ge, ok := errors.AsType[*grantError](err); ok {
		code, reason := keyCode(ge), keyReason(ge)
		switch {
		case ge.status == http.StatusTooManyRequests || ge.status == http.StatusPaymentRequired || ge.code == "insufficient_quota":
			until := now.Add(unpaidFor)
			if ge.status != http.StatusPaymentRequired {
				until = retryAt(ge, now)
			}
			if model == "" || ge.code == "insufficient_quota" {
				return true, func(s *keyStatus) {
					*s = keyStatus{State: stateLimited, Code: code, Reason: reason, At: now, Until: until, Models: s.Models}
				}
			}
			limit := modelLimit{Until: until, Code: code, Reason: reason, At: now}
			return true, func(s *keyStatus) {
				if s.Models == nil {
					s.Models = map[string]modelLimit{}
				}
				s.Models[model] = limit
			}
		case ge.status == http.StatusUnauthorized || ge.status == http.StatusForbidden || ge.status == http.StatusBadRequest && keyRejected(ge.body):
			return true, func(s *keyStatus) {
				*s = keyStatus{State: stateInvalid, Code: code, Reason: reason, At: now, Models: s.Models}
			}
		case ge.status >= 500:
			return true, nil
		}
		return false, nil
	}
	if e, ok := errors.AsType[*Error](err); ok && e.Code == "upstream" {
		return true, nil
	}
	return false, nil
}

func keyRejected(body []byte) bool {
	for _, s := range keyRejections {
		if bytes.Contains(body, s) {
			return true
		}
	}
	return false
}

// keyCode is the vendor's error code of a refusal. Gemini reports a bad key as API_KEY_INVALID in the details only.
func keyCode(ge *grantError) string {
	switch {
	case bytes.Contains(ge.body, keyRejections[0]):
		return string(keyRejections[0])
	case ge.code != "":
		return ge.code
	}
	return strconv.Itoa(ge.status)
}

// keyReason is the vendor's error message of a refusal, at most maxReason characters.
func keyReason(ge *grantError) string {
	msg := strings.TrimSpace(ge.message)
	if msg == "" {
		msg = http.StatusText(ge.status)
	}
	if utf8.RuneCountInString(msg) > maxReason {
		msg = string([]rune(msg)[:maxReason])
	}
	return msg
}

// retryAt is when a rate-limited key may try again. Retry-After in seconds or as an HTTP date comes first, then
// the retryDelay of Google's RetryInfo error detail, else limitedFor.
func retryAt(ge *grantError, now time.Time) time.Time {
	v := strings.TrimSpace(ge.header.Get("Retry-After"))
	if secs, err := strconv.Atoi(v); err == nil && secs >= 0 {
		return now.Add(time.Duration(secs) * time.Second)
	}
	if t, err := http.ParseTime(v); err == nil {
		return t.UTC()
	}
	var env struct {
		Error struct {
			Details []struct {
				Type       string `json:"@type"`
				RetryDelay string `json:"retryDelay"`
			} `json:"details"`
		} `json:"error"`
	}
	if json.Unmarshal(ge.body, &env) == nil {
		for _, d := range env.Error.Details {
			if strings.HasSuffix(d.Type, "google.rpc.RetryInfo") {
				if delay, err := time.ParseDuration(d.RetryDelay); err == nil && delay >= 0 {
					return now.Add(delay)
				}
			}
		}
	}
	return now.Add(limitedFor)
}

// siteUse asks Config.SiteUse before a site request that makes something.
func (h *Handler) siteUse(r *http.Request, t *target, use string) error {
	if h.cfg.SiteUse == nil {
		return nil
	}
	return h.cfg.SiteUse(r, t.user, t.service, use)
}

// errKeysLimited is the 429 of a pool whose usable keys all wait out a rate limit until until.
func errKeysLimited(model string, until, now time.Time) *Error {
	what := "this service"
	if model != "" {
		what = "this service for " + model
	}
	wait := int(math.Ceil(until.Sub(now).Seconds()))
	return &Error{Status: http.StatusTooManyRequests, Code: "keys_limited", Message: "Every site key of " + what + " is rate limited until " + until.UTC().Format(time.RFC3339) + ".", retryAfter: max(wait, 1)}
}

// siteRun calls try with the keys of the target's pool usable for model in round-robin order and records each key's
// health. An empty model, as model lists send, ignores the limits of single models. before runs once when the pool
// has a usable key, ahead of the first attempt, and its error ends the run. try returns nil on a 2xx, a *grantError
// for the vendor's refusal or errUpstream when the vendor did not answer. A refusal that is not the key's fault ends
// the run with it. Otherwise the next key gets its turn, and when every key failed the last failure is returned.
func (h *Handler) siteRun(ctx context.Context, t *target, use, model string, before func() error, try func(c *Credential) error) error {
	now := time.Now()
	var usable []poolKey
	var retry time.Time
	for _, k := range t.site.pool(t.service, h.cfg.EnvKeys[t.service]) {
		if !k.enabled || k.status.State == stateInvalid {
			continue
		}
		until, limited := k.status.blockedUntil(model, now)
		if !limited {
			usable = append(usable, k)
		} else if retry.IsZero() || until.Before(retry) {
			retry = until
		}
	}
	if len(usable) == 0 {
		if !retry.IsZero() {
			return errKeysLimited(model, retry, now)
		}
		return errNoKeys
	}
	if before != nil {
		if err := before(); err != nil {
			return err
		}
	}
	set := t.site.settings(t.service)
	start := int((h.site.turns[t.service].Add(1) - 1) % uint64(len(usable)))
	var err error
	for i := range usable {
		k := usable[(start+i)%len(usable)]
		err = try(&Credential{key: k.secret, base: set.BaseURL, body: set.use(use).Body})
		next, change := judge(err, k.status, model, time.Now())
		if change != nil {
			h.recordHealth(ctx, t.service, map[string]func(*keyStatus){k.id: change})
		}
		if !next {
			return err
		}
	}
	return err
}

// recordHealth applies status changes to the stored keys. A failed save is logged, the request goes on.
func (h *Handler) recordHealth(ctx context.Context, svc string, changes map[string]func(*keyStatus)) {
	_, err := h.updateSite(context.WithoutCancel(ctx), func(d *siteDoc) error {
		s := d.service(svc)
		for id, change := range changes {
			s.changeStatus(id, change)
		}
		return nil
	})
	if err != nil {
		h.log.Error("ai site key health not saved", "service", svc, "err", err)
	}
}

// siteModels lists the models of a use of the target's site pool. The allowlist answers when there is one, else
// the vendor's list through a usable key. raw always asks the vendor and leaves the voices as they are.
func (h *Handler) siteModels(ctx context.Context, t *target, use string, raw bool) ([]modelInfo, error) {
	set := t.site.settings(t.service)
	us := set.use(use)
	vc, published := t.vendor.(voicer)
	speech := use == useSpeech
	var list []modelInfo
	if ids := us.allowlist(); ids != nil && !raw {
		list = make([]modelInfo, 0, len(ids))
		for _, id := range ids {
			m := modelInfo{ID: id, Name: id}
			if speech && published {
				m.Voices = vc.voices(ctx, h, &Credential{base: set.BaseURL}, id)
			}
			list = append(list, m)
		}
	} else {
		ls := lister(t.vendor, use)
		err := h.siteRun(ctx, t, use, "", nil, func(c *Credential) error {
			var err error
			list, err = ls(ctx, h, c)
			return err
		})
		if err != nil {
			return nil, err
		}
	}
	if speech && us.Voice != "" && !raw {
		for i := range list {
			list[i].Voices = voiceFirst(list[i].Voices, us.Voice)
		}
	}
	return list, nil
}

// voiceFirst is a new list of the voices with voice in front, spelled as the list spells it.
func voiceFirst(voices []string, voice string) []string {
	voice = knownVoice(voices, voice)
	out := make([]string, 0, len(voices)+1)
	out = append(out, voice)
	for _, v := range voices {
		if v != voice {
			out = append(out, v)
		}
	}
	return out
}

// knownVoice is the voice as the list spells it when it names the same one in another case, else as given.
func knownVoice(voices []string, voice string) string {
	if voice == "" || slices.Contains(voices, voice) {
		return voice
	}
	for _, v := range voices {
		if strings.EqualFold(v, voice) {
			return v
		}
	}
	return voice
}
