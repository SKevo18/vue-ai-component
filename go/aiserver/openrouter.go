package aiserver

import (
	"cmp"
	"context"
	"encoding/base64"
	"encoding/json"
	"net/http"
	"slices"
	"strconv"
	"strings"
	"sync"
	"time"
)

// OpenRouter routes one key to the models of many vendors. Chat goes through its stateless Responses API, images
// through its Images API and speech through its OpenAI-compatible speech endpoint. Paths hang off the base
// https://openrouter.ai/api, so a base_url setting names that part too.
const (
	openrouterDefaultAPI = "https://openrouter.ai/api"
	// openrouterCatalogTTL is how long the speech catalog stays cached.
	openrouterCatalogTTL = 5 * time.Minute
	// openrouterPCMRate is the sample rate of OpenRouter's PCM unless the model or the Content-Type says otherwise.
	openrouterPCMRate = 24000
)

type openrouterVendor struct{}

// openrouterRequest is a request to OpenRouter with the site key and the app attribution headers.
func (h *Handler) openrouterRequest(ctx context.Context, c *Credential, method, path string, body any) (*http.Request, error) {
	merged := body
	if method == http.MethodPost {
		var err error
		if merged, err = withBody(body, c.body); err != nil {
			return nil, err
		}
	}
	req, err := newJSONRequest(ctx, method, h.keyBase(c, "openrouter", openrouterDefaultAPI)+path, merged)
	if err != nil {
		return nil, err
	}
	h.openrouterHeaders(req, c)
	return req, nil
}

// openrouterHeaders sets the key and the app attribution OpenRouter's rankings read. HTTP-Referer is the app's
// identity there, X-OpenRouter-Title its display name.
func (h *Handler) openrouterHeaders(req *http.Request, c *Credential) {
	if c.key != "" {
		req.Header.Set("Authorization", "Bearer "+c.key)
	}
	if h.cfg.AppURL != "" {
		req.Header.Set("HTTP-Referer", h.cfg.AppURL)
	}
	req.Header.Set("X-OpenRouter-Title", h.cfg.AgentName)
}

// models lists the text models the key may use that take tools, since the harness calls tools.
func (openrouterVendor) models(ctx context.Context, h *Handler, c *Credential) ([]modelInfo, error) {
	req, err := h.openrouterRequest(ctx, c, http.MethodGet, "/v1/models/user", nil)
	if err != nil {
		return nil, err
	}
	var out struct {
		Data []struct {
			ID           string `json:"id"`
			Name         string `json:"name"`
			Architecture struct {
				OutputModalities []string `json:"output_modalities"`
			} `json:"architecture"`
			SupportedParameters []string `json:"supported_parameters"`
		} `json:"data"`
	}
	if err := h.vendorDecode(req, &out, maxMediaBody); err != nil {
		return nil, err
	}
	list := []modelInfo{}
	for _, m := range out.Data {
		if m.ID != "" && slices.Contains(m.Architecture.OutputModalities, "text") && slices.Contains(m.SupportedParameters, "tools") {
			list = append(list, modelInfo{ID: m.ID, Name: cmp.Or(m.Name, m.ID)})
		}
	}
	return list, nil
}

// chat forwards a Responses request. The API keeps no state, so store is forced off and previous_response_id,
// which it rejects, is dropped.
func (openrouterVendor) chat(ctx context.Context, h *Handler, c *Credential, payload map[string]json.RawMessage) (*http.Request, error) {
	if _, ok := payload["store"]; ok {
		payload["store"] = json.RawMessage("false")
	}
	delete(payload, "previous_response_id")
	req, err := newChatRequest(ctx, h.keyBase(c, "openrouter", openrouterDefaultAPI)+"/v1/responses", payload)
	if err != nil {
		return nil, err
	}
	h.openrouterHeaders(req, c)
	return req, nil
}

func (openrouterVendor) imageModels(ctx context.Context, h *Handler, c *Credential) ([]modelInfo, error) {
	req, err := h.openrouterRequest(ctx, c, http.MethodGet, "/v1/images/models", nil)
	if err != nil {
		return nil, err
	}
	var out struct {
		Data []struct {
			ID   string `json:"id"`
			Name string `json:"name"`
		} `json:"data"`
	}
	if err := h.vendorDecode(req, &out, maxMediaBody); err != nil {
		return nil, err
	}
	list := make([]modelInfo, 0, len(out.Data))
	for _, m := range out.Data {
		if m.ID != "" {
			list = append(list, modelInfo{ID: m.ID, Name: cmp.Or(m.Name, m.ID)})
		}
	}
	return list, nil
}

// generateImage asks the Images API for one image. A size becomes the nearest aspect ratio, since explicit pixel
// sizes depend on the provider.
func (openrouterVendor) generateImage(ctx context.Context, h *Handler, c *Credential, in imageRequest) (media, error) {
	body := map[string]any{"model": in.Model, "prompt": in.Prompt, "n": 1}
	if ratio := aspectRatio(in.Size); ratio != "" {
		body["aspect_ratio"] = ratio
	}
	if in.Quality != "" {
		body["quality"] = in.Quality
	}
	if in.Background != "" {
		body["background"] = in.Background
	}
	req, err := h.openrouterRequest(ctx, c, http.MethodPost, "/v1/images", body)
	if err != nil {
		return media{}, err
	}
	var out struct {
		Data []struct {
			B64JSON   string `json:"b64_json"`
			MediaType string `json:"media_type"`
		} `json:"data"`
	}
	if err := h.vendorDecode(req, &out, maxMediaBody); err != nil {
		return media{}, err
	}
	if len(out.Data) == 0 || out.Data[0].B64JSON == "" {
		return media{}, errUpstream("The AI provider returned no image.")
	}
	return media{B64: out.Data[0].B64JSON, MimeType: cmp.Or(out.Data[0].MediaType, "image/png")}, nil
}

// openrouterSpeechModel is a speech model of OpenRouter's catalog with what its speech output takes.
type openrouterSpeechModel struct {
	id, name     string
	voices       []string
	formats      []string
	instructions bool
}

// speechCatalog caches OpenRouter's public speech catalog of one base URL.
type speechCatalog struct {
	mu     sync.Mutex
	base   string
	at     time.Time
	models []openrouterSpeechModel
}

// openrouterSpeech returns the speech catalog, loading it when the cache is older than openrouterCatalogTTL or of
// another base URL.
func (h *Handler) openrouterSpeech(ctx context.Context, c *Credential) ([]openrouterSpeechModel, error) {
	cat := h.speechCatalog
	base := h.keyBase(c, "openrouter", openrouterDefaultAPI)
	cat.mu.Lock()
	defer cat.mu.Unlock()
	if cat.base == base && time.Since(cat.at) < openrouterCatalogTTL {
		return cat.models, nil
	}
	req, err := h.openrouterRequest(ctx, c, http.MethodGet, "/v1/audio/speech/models", nil)
	if err != nil {
		return nil, err
	}
	type values struct {
		Type   string   `json:"type"`
		Values []string `json:"values"`
	}
	var out struct {
		Data []struct {
			ID               string `json:"id"`
			Name             string `json:"name"`
			OutputModalities []struct {
				Type       string `json:"type"`
				Parameters struct {
					Voice          values          `json:"voice"`
					ResponseFormat values          `json:"response_format"`
					Instructions   json.RawMessage `json:"instructions"`
				} `json:"supported_parameters"`
			} `json:"output_modalities"`
		} `json:"data"`
	}
	if err := h.vendorDecode(req, &out, maxMediaBody); err != nil {
		return nil, err
	}
	models := make([]openrouterSpeechModel, 0, len(out.Data))
	for _, m := range out.Data {
		for _, o := range m.OutputModalities {
			if o.Type != "speech" || m.ID == "" {
				continue
			}
			p := o.Parameters
			sm := openrouterSpeechModel{id: m.ID, name: cmp.Or(m.Name, m.ID), formats: p.ResponseFormat.Values, instructions: len(p.Instructions) > 0}
			if p.Voice.Type == "enum" {
				sm.voices = p.Voice.Values
			}
			models = append(models, sm)
			break
		}
	}
	cat.base, cat.at, cat.models = base, time.Now(), models
	return models, nil
}

func (openrouterVendor) speechModels(ctx context.Context, h *Handler, c *Credential) ([]modelInfo, error) {
	models, err := h.openrouterSpeech(ctx, c)
	if err != nil {
		return nil, err
	}
	list := make([]modelInfo, 0, len(models))
	for _, m := range models {
		list = append(list, modelInfo{ID: m.id, Name: m.name, Voices: m.voices})
	}
	return list, nil
}

// voices reads the model's voices from the catalog. A catalog that does not load gives none.
func (openrouterVendor) voices(ctx context.Context, h *Handler, c *Credential, model string) []string {
	models, err := h.openrouterSpeech(ctx, c)
	if err != nil {
		h.log.Warn("ai openrouter speech catalog failed", "err", err)
		return nil
	}
	return speechModelOf(models, model).voices
}

// speechModelOf finds a model in the catalog. A variant such as heygen/heygen-voice-1-turbo:free, which the catalog
// leaves out, takes its base model's entry. A model missing from the catalog gives the zero entry.
func speechModelOf(models []openrouterSpeechModel, model string) openrouterSpeechModel {
	for _, id := range []string{model, strings.SplitN(model, ":", 2)[0]} {
		if i := slices.IndexFunc(models, func(m openrouterSpeechModel) bool { return m.id == id }); i >= 0 {
			return models[i]
		}
	}
	return openrouterSpeechModel{}
}

// synthesizeSpeech asks for mp3 when the model offers it and the request does not want wav, else wav, else PCM
// that is answered as WAV. The voice defaults to the model's first, and instructions go only to models that take
// them. A model missing from the catalog gets PCM, which every model offers.
func (openrouterVendor) synthesizeSpeech(ctx context.Context, h *Handler, c *Credential, in speechRequest) (media, error) {
	models, err := h.openrouterSpeech(ctx, c)
	if err != nil {
		return media{}, err
	}
	sm := speechModelOf(models, in.Model)
	format := "pcm"
	switch {
	case in.Format != "wav" && slices.Contains(sm.formats, "mp3"):
		format = "mp3"
	case slices.Contains(sm.formats, "wav"):
		format = "wav"
	}
	body := map[string]any{"model": in.Model, "input": in.Text, "response_format": format}
	if voice := knownVoice(sm.voices, in.Voice); voice != "" {
		body["voice"] = voice
	} else if len(sm.voices) > 0 {
		body["voice"] = sm.voices[0]
	}
	if in.Instructions != "" && sm.instructions {
		body["instructions"] = in.Instructions
	}
	req, err := h.openrouterRequest(ctx, c, http.MethodPost, "/v1/audio/speech", body)
	if err != nil {
		return media{}, err
	}
	req.Header.Set("Accept", "audio/*")
	audio, header, err := h.vendorAnswer(req, maxMediaBody)
	if err != nil {
		return media{}, err
	}
	switch format {
	case "mp3":
		return media{B64: base64.StdEncoding.EncodeToString(audio), MimeType: "audio/mpeg"}, nil
	case "wav":
		return media{B64: base64.StdEncoding.EncodeToString(audio), MimeType: "audio/wav"}, nil
	}
	return media{B64: base64.StdEncoding.EncodeToString(wav(audio, openrouterRate(in.Model, header.Get("Content-Type")))), MimeType: "audio/wav"}, nil
}

// openrouterRate is the sample rate of a PCM answer. The Content-Type's rate wins, HeyGen speaks at 44.1 kHz and
// the others at 24 kHz.
func openrouterRate(model, contentType string) int {
	if m := pcmRate.FindStringSubmatch(strings.ToLower(contentType)); m != nil {
		if rate, err := strconv.Atoi(m[1]); err == nil && rate > 0 {
			return rate
		}
	}
	if strings.HasPrefix(model, "heygen/") {
		return 44100
	}
	return openrouterPCMRate
}
