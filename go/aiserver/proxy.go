package aiserver

import (
	"bufio"
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"io"
	"maps"
	"net/http"
)

// target is the service a model, chat or media request goes to.
type target struct {
	user    string
	service string
	vendor  vendor
	// site is the site document when the service is a key service, served from the site pool.
	site *siteDoc
}

var errServiceForbidden = &Error{Status: http.StatusForbidden, Code: "service_forbidden", Message: "The site keys of this service are not available to you."}

// target resolves the path's service. A key service needs a SiteStore and Config.SiteAllowed, a login service the
// toggle and Config.Allowed.
func (h *Handler) target(r *http.Request) (*target, error) {
	user, err := h.cfg.User(r)
	if err != nil {
		return nil, err
	}
	s := r.PathValue("service")
	if v, ok := keyVendors[s]; ok && h.cfg.SiteStore != nil {
		if h.cfg.SiteAllowed != nil {
			ok, err := h.cfg.SiteAllowed(r, user, s)
			if err != nil {
				return nil, err
			}
			if !ok {
				return nil, errServiceForbidden
			}
		}
		d, err := h.siteDoc(r.Context())
		if err != nil {
			return nil, err
		}
		return &target{user: user, service: s, vendor: v, site: d}, nil
	}
	_, v, err := h.login(r, user, true)
	if err != nil {
		return nil, err
	}
	return &target{user: user, service: s, vendor: v}, nil
}

func (h *Handler) models(w http.ResponseWriter, r *http.Request) error {
	return h.listModels(w, r, useChat)
}

// listModels answers the models of a use, the account's for a login service and the site's for a key service.
func (h *Handler) listModels(w http.ResponseWriter, r *http.Request, use string) error {
	t, err := h.target(r)
	if err != nil {
		return err
	}
	if lister(t.vendor, use) == nil {
		return errNotSupported
	}
	if t.site != nil {
		list, err := h.siteModels(r.Context(), t, use, false)
		return writeModels(w, list, err)
	}
	c, err := h.credential(r, t.user, t.service)
	if err != nil {
		return err
	}
	list, err := lister(t.vendor, use)(r.Context(), h, c)
	return writeModels(w, list, err)
}

// lister is the vendor's model list of a use, nil when the vendor does not offer the use.
func lister(v vendor, use string) func(context.Context, *Handler, *Credential) ([]modelInfo, error) {
	switch use {
	case useChat:
		return v.models
	case useImage:
		if im, ok := v.(imager); ok {
			return im.imageModels
		}
	case useSpeech:
		if sp, ok := v.(speaker); ok {
			return sp.speechModels
		}
	}
	return nil
}

// writeModels answers {"models": list}. A vendor's refusal becomes a 502 naming its code.
func writeModels(w http.ResponseWriter, list []modelInfo, err error) error {
	if ge, ok := errors.AsType[*grantError](err); ok {
		return errUpstream("The model list failed (" + ge.code + ": " + ge.message + ").")
	}
	if err != nil {
		return err
	}
	return writeJSON(w, http.StatusOK, map[string]any{"models": list})
}

// chat proxies one chat request with the user's sign-in or the site pool and streams the answer back. Upstream
// errors reach the browser with the vendor's status and body.
func (h *Handler) chat(w http.ResponseWriter, r *http.Request) error {
	t, err := h.target(r)
	if err != nil {
		return err
	}
	payload, err := readPayload(r)
	if err != nil {
		return err
	}
	if t.site != nil {
		return h.siteChat(w, r, t, payload)
	}
	c, err := h.credential(r, t.user, t.service)
	if err != nil {
		return err
	}
	resp, err := h.sendChat(r.Context(), t.vendor, c, payload)
	if err != nil {
		return err
	}
	defer func() { _ = resp.Body.Close() }()
	if resp.StatusCode >= 400 {
		body, _ := io.ReadAll(io.LimitReader(resp.Body, maxErrorBody))
		if er, ok := t.vendor.(errorRewriter); ok {
			body = er.rewriteError(body)
		}
		writeVendorError(w, resp.StatusCode, resp.Header, body)
		return nil
	}
	h.stream(w, r, t.vendor, resp)
	return nil
}

// siteChat sends the chat request with the site pool. The request's model must be allowed, a missing one becomes
// the settings' model, and the settings' body is merged in.
func (h *Handler) siteChat(w http.ResponseWriter, r *http.Request, t *target, payload map[string]json.RawMessage) error {
	us := t.site.settings(t.service).Chat
	var model string
	if raw, ok := payload["model"]; ok && json.Unmarshal(raw, &model) != nil {
		return errInvalid("model", "Choose a model.")
	}
	if model == "" && us.Model != "" {
		model = us.Model
		payload["model"], _ = json.Marshal(model)
	}
	if !us.allows(model) {
		return errModelNotAllowed
	}
	if err := mergePayload(payload, us.Body); err != nil {
		return err
	}
	ctx := r.Context()
	var resp *http.Response
	err := h.siteRun(ctx, t, useChat, model, func() error { return h.siteUse(r, t, useChat) }, func(c *Credential) error {
		req, err := t.vendor.chat(ctx, h, c, maps.Clone(payload))
		if err != nil {
			return err
		}
		res, err := h.client.Do(req)
		if err != nil {
			if ctx.Err() != nil {
				return ctx.Err()
			}
			h.log.Error("ai upstream failed", "host", req.URL.Host, "err", err)
			return errUpstream("The AI provider did not respond.")
		}
		if res.StatusCode >= 400 {
			body, _ := io.ReadAll(io.LimitReader(res.Body, maxErrorBody))
			_ = res.Body.Close()
			code, msg := vendorError(body)
			return &grantError{status: res.StatusCode, code: code, message: msg, header: res.Header, body: body}
		}
		resp = res
		return nil
	})
	if ge, ok := errors.AsType[*grantError](err); ok {
		writeVendorError(w, ge.status, ge.header, ge.body)
		return nil
	}
	if err != nil {
		return err
	}
	defer func() { _ = resp.Body.Close() }()
	h.stream(w, r, t.vendor, resp)
	return nil
}

// writeVendorError passes a vendor's error answer on with its status and content type, and the Retry-After of a 429.
func writeVendorError(w http.ResponseWriter, status int, header http.Header, body []byte) {
	ct := header.Get("Content-Type")
	if ct == "" {
		ct = "application/json"
	}
	if ra := header.Get("Retry-After"); ra != "" && status == http.StatusTooManyRequests {
		w.Header().Set("Retry-After", ra)
	}
	w.Header().Set("Content-Type", ct)
	w.Header().Set("Cache-Control", "no-store")
	w.WriteHeader(status)
	_, _ = w.Write(body)
}

// stream passes a 2xx chat answer on, unwrapping the SSE payloads of a vendor that wraps them.
func (h *Handler) stream(w http.ResponseWriter, r *http.Request, v vendor, resp *http.Response) {
	if un, ok := v.(sseUnwrapper); ok {
		h.pipeLines(w, r, resp, un.unwrap)
		return
	}
	h.pipe(w, r, resp)
}

// sendChat sends the vendor's chat request built from a copy of payload. A rejection the vendor can fix
// (rejectionRetrier) is sent once more. The response carries the final status and body.
func (h *Handler) sendChat(ctx context.Context, v vendor, c *Credential, payload map[string]json.RawMessage) (*http.Response, error) {
	for attempt := 0; ; attempt++ {
		req, err := v.chat(ctx, h, c, maps.Clone(payload))
		if err != nil {
			return nil, err
		}
		resp, err := h.client.Do(req)
		if err != nil {
			if ctx.Err() != nil {
				return nil, ctx.Err()
			}
			h.log.Error("ai upstream failed", "host", req.URL.Host, "err", err)
			return nil, errUpstream("The AI provider did not respond.")
		}
		rr, ok := v.(rejectionRetrier)
		if resp.StatusCode < 400 || attempt > 0 || !ok {
			return resp, nil
		}
		body, _ := io.ReadAll(io.LimitReader(resp.Body, maxErrorBody))
		_ = resp.Body.Close()
		if !rr.retry(h, resp.StatusCode, body) {
			resp.Body = io.NopCloser(bytes.NewReader(body))
			return resp, nil
		}
	}
}

// readPayload reads the request body, at most maxChatBody bytes, as a JSON object.
func readPayload(r *http.Request) (map[string]json.RawMessage, error) {
	body, err := io.ReadAll(io.LimitReader(r.Body, maxChatBody+1))
	if err != nil {
		return nil, errBad("The request body could not be read.")
	}
	if len(body) > maxChatBody {
		return nil, &Error{Status: http.StatusRequestEntityTooLarge, Code: "payload_too_large", Message: "The request exceeds 8 MiB."}
	}
	var payload map[string]json.RawMessage
	if err := json.Unmarshal(body, &payload); err != nil || payload == nil {
		return nil, errBad("The body must be a JSON object.")
	}
	return payload, nil
}

func streamHeaders(w http.ResponseWriter, ct string) {
	w.Header().Set("Content-Type", ct)
	w.Header().Set("Cache-Control", "no-cache")
	w.Header().Set("X-Accel-Buffering", "no")
}

// pipe streams the upstream response back unchanged, flushing as it comes.
func (h *Handler) pipe(w http.ResponseWriter, r *http.Request, resp *http.Response) {
	ct := resp.Header.Get("Content-Type")
	if ct == "" {
		ct = "application/json"
	}
	streamHeaders(w, ct)
	w.WriteHeader(resp.StatusCode)
	rc := http.NewResponseController(w)
	buf := make([]byte, 32<<10)
	for {
		n, rerr := resp.Body.Read(buf)
		if n > 0 {
			if _, werr := w.Write(buf[:n]); werr != nil {
				return
			}
			_ = rc.Flush()
		}
		if rerr != nil {
			if !errors.Is(rerr, io.EOF) && r.Context().Err() == nil {
				h.log.Warn("ai stream interrupted", "err", rerr)
			}
			return
		}
	}
}

// pipeLines streams an SSE response line by line, passing each data payload through rewrite and flushing at event
// boundaries.
func (h *Handler) pipeLines(w http.ResponseWriter, r *http.Request, resp *http.Response, rewrite func([]byte) []byte) {
	streamHeaders(w, "text/event-stream")
	w.WriteHeader(resp.StatusCode)
	rc := http.NewResponseController(w)
	rd := bufio.NewReaderSize(resp.Body, 64<<10)
	for {
		line, rerr := rd.ReadBytes('\n')
		if len(line) > 0 {
			trimmed := bytes.TrimRight(line, "\r\n")
			if data, ok := bytes.CutPrefix(trimmed, []byte("data:")); ok {
				line = append(append([]byte("data: "), rewrite(bytes.TrimSpace(data))...), '\n')
			}
			if _, werr := w.Write(line); werr != nil {
				return
			}
			if len(trimmed) == 0 {
				_ = rc.Flush()
			}
		}
		if rerr != nil {
			_ = rc.Flush()
			if !errors.Is(rerr, io.EOF) && r.Context().Err() == nil {
				h.log.Warn("ai stream interrupted", "err", rerr)
			}
			return
		}
	}
}
