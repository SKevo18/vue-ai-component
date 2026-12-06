package aiserver

import (
	"bytes"
	"context"
	"errors"
	"net/http"
	"strconv"
	"strings"
	"time"
	"unicode/utf8"
)

const (
	// limitedFor is how long a 429 without a usable Retry-After benches a key.
	limitedFor = 10 * time.Minute
	// okEvery is how often a 2xx refreshes the stored time of a key that is already ok.
	okEvery = time.Minute
)

var (
	errModelNotAllowed = &Error{Status: http.StatusForbidden, Code: "model_not_allowed", Message: "This model is not allowed here."}
	errNoKeys          = &Error{Status: http.StatusServiceUnavailable, Code: "no_keys", Message: "No site key of this service works right now."}
)

// keyRejections are the texts of a 400 that refuses the key itself, as Gemini answers an invalid or expired key.
var keyRejections = [][]byte{[]byte("API_KEY_INVALID"), []byte("API key not valid"), []byte("API key expired")}

// judge reads the outcome of a site attempt. It reports whether the next key gets a turn and returns the key's new
// status, nil when it stays.
func judge(err error, prev keyStatus, now time.Time) (bool, *keyStatus) {
	now = now.UTC().Truncate(time.Second)
	if err == nil {
		if prev.State == stateOK && now.Sub(prev.At) < okEvery {
			return false, nil
		}
		return false, &keyStatus{State: stateOK, At: now}
	}
	if ge, ok := errors.AsType[*grantError](err); ok {
		switch {
		case ge.status == http.StatusTooManyRequests || ge.code == "insufficient_quota":
			return true, &keyStatus{State: stateLimited, Code: keyCode(ge), Reason: keyReason(ge), At: now, Until: retryAt(ge.header, now)}
		case ge.status == http.StatusUnauthorized || ge.status == http.StatusPaymentRequired || ge.status == http.StatusForbidden || ge.status == http.StatusBadRequest && keyRejected(ge.body):
			return true, &keyStatus{State: stateInvalid, Code: keyCode(ge), Reason: keyReason(ge), At: now}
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

// retryAt is when a rate-limited key may try again, from Retry-After in seconds or as an HTTP date.
func retryAt(header http.Header, now time.Time) time.Time {
	v := strings.TrimSpace(header.Get("Retry-After"))
	if secs, err := strconv.Atoi(v); err == nil && secs >= 0 {
		return now.Add(time.Duration(secs) * time.Second)
	}
	if t, err := http.ParseTime(v); err == nil {
		return t.UTC()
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

// siteRun calls try with the usable keys of the target's pool in round-robin order and records each key's health.
// try returns nil on a 2xx, a *grantError for the vendor's refusal or errUpstream when the vendor did not answer. A
// refusal that is not the key's fault ends the run with it. Otherwise the next key gets its turn, and when every key
// failed the last failure is returned.
func (h *Handler) siteRun(ctx context.Context, t *target, use string, try func(c *Credential) error) error {
	now := time.Now()
	var usable []poolKey
	var retry time.Time
	for _, k := range t.site.pool(t.service, h.cfg.EnvKeys[t.service]) {
		switch {
		case !k.enabled || k.status.State == stateInvalid:
		case k.status.limited(now):
			if retry.IsZero() || k.status.Until.Before(retry) {
				retry = k.status.Until
			}
		default:
			usable = append(usable, k)
		}
	}
	if len(usable) == 0 {
		if !retry.IsZero() {
			return &Error{Status: http.StatusTooManyRequests, Code: "keys_limited", Message: "Every site key of this service is rate limited until " + retry.UTC().Format(time.RFC3339) + "."}
		}
		return errNoKeys
	}
	set := t.site.settings(t.service)
	start := int((h.site.turns[t.service].Add(1) - 1) % uint64(len(usable)))
	var err error
	for i := range usable {
		k := usable[(start+i)%len(usable)]
		err = try(&Credential{key: k.secret, base: set.BaseURL, body: set.use(use).Body})
		next, st := judge(err, k.status, time.Now())
		if st != nil {
			h.recordHealth(ctx, t.service, map[string]keyStatus{k.id: *st})
		}
		if !next {
			return err
		}
	}
	return err
}

// recordHealth saves new key statuses. A failed save is logged, the request goes on.
func (h *Handler) recordHealth(ctx context.Context, svc string, statuses map[string]keyStatus) {
	_, err := h.updateSite(context.WithoutCancel(ctx), func(d *siteDoc) error {
		s := d.service(svc)
		for id, st := range statuses {
			s.setStatus(id, st)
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
	us := t.site.settings(t.service).use(use)
	sp, speech := t.vendor.(speaker)
	speech = speech && use == useSpeech
	var list []modelInfo
	if ids := us.allowlist(); ids != nil && !raw {
		list = make([]modelInfo, 0, len(ids))
		for _, id := range ids {
			m := modelInfo{ID: id, Name: id}
			if speech {
				m.Voices = sp.voices(id)
			}
			list = append(list, m)
		}
	} else {
		ls := lister(t.vendor, use)
		err := h.siteRun(ctx, t, use, func(c *Credential) error {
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

// voiceFirst is a new list of the voices with voice in front.
func voiceFirst(voices []string, voice string) []string {
	out := make([]string, 0, len(voices)+1)
	out = append(out, voice)
	for _, v := range voices {
		if v != voice {
			out = append(out, v)
		}
	}
	return out
}
