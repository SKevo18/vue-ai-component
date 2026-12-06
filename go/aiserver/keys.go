package aiserver

import (
	"cmp"
	"context"
	"encoding/base64"
	"encoding/json"
	"net/http"
	"net/url"
	"regexp"
	"slices"
	"sort"
	"strings"
)

const (
	openaiDefaultAPI    = "https://api.openai.com"
	anthropicDefaultAPI = "https://api.anthropic.com"
	geminiDefaultAPI    = "https://generativelanguage.googleapis.com"
	anthropicVersion    = "2023-06-01"
)

var (
	openaiChat    = regexp.MustCompile(`^(gpt-|chatgpt-|o\d)`)
	openaiNonChat = regexp.MustCompile(`image|realtime|audio|tts|transcribe|search|instruct|embedding|moderation`)
	modelID       = regexp.MustCompile(`^[A-Za-z0-9._:/-]{1,200}$`)
)

type openaiVendor struct{}

type openaiModel struct {
	ID      string `json:"id"`
	Created int64  `json:"created"`
}

// openaiCatalog lists the key's models, newest first.
func openaiCatalog(ctx context.Context, h *Handler, c *Credential) ([]openaiModel, error) {
	req, err := newJSONRequest(ctx, http.MethodGet, h.keyBase(c, "openai", openaiDefaultAPI)+"/v1/models", nil)
	if err != nil {
		return nil, err
	}
	req.Header.Set("Authorization", "Bearer "+c.key)
	var out struct {
		Data []openaiModel `json:"data"`
	}
	if err := h.vendorDo(req, &out); err != nil {
		return nil, err
	}
	sort.SliceStable(out.Data, func(i, j int) bool {
		if out.Data[i].Created != out.Data[j].Created {
			return out.Data[i].Created > out.Data[j].Created
		}
		return out.Data[i].ID < out.Data[j].ID
	})
	return out.Data, nil
}

// openaiModels lists the catalog's models that keep accepts.
func openaiModels(ctx context.Context, h *Handler, c *Credential, keep func(id string) bool) ([]modelInfo, error) {
	all, err := openaiCatalog(ctx, h, c)
	if err != nil {
		return nil, err
	}
	list := []modelInfo{}
	for _, m := range all {
		if keep(m.ID) {
			list = append(list, modelInfo{ID: m.ID, Name: m.ID})
		}
	}
	return list, nil
}

func (openaiVendor) models(ctx context.Context, h *Handler, c *Credential) ([]modelInfo, error) {
	return openaiModels(ctx, h, c, func(id string) bool { return openaiChat.MatchString(id) && !openaiNonChat.MatchString(id) })
}

func (openaiVendor) imageModels(ctx context.Context, h *Handler, c *Credential) ([]modelInfo, error) {
	return openaiModels(ctx, h, c, func(id string) bool { return strings.HasPrefix(id, "gpt-image") })
}

// speechModels lists gpt-4o-mini-tts first, then tts-1-hd and tts-1, each with its voices.
func (openaiVendor) speechModels(ctx context.Context, h *Handler, c *Credential) ([]modelInfo, error) {
	list, err := openaiModels(ctx, h, c, func(id string) bool { return strings.Contains(id, "tts") })
	if err != nil {
		return nil, err
	}
	rank := func(id string) int {
		switch {
		case !strings.HasPrefix(id, "tts-1"):
			return 0
		case strings.HasPrefix(id, "tts-1-hd"):
			return 1
		}
		return 2
	}
	sort.SliceStable(list, func(i, j int) bool { return rank(list[i].ID) < rank(list[j].ID) })
	for i := range list {
		list[i].Voices = openaiSpeechVoices(list[i].ID)
	}
	return list, nil
}

// keyRequest is a POST of a key vendor with the site attempt's body setting deep-merged into body.
func keyRequest(ctx context.Context, c *Credential, endpoint string, body any) (*http.Request, error) {
	merged, err := withBody(body, c.body)
	if err != nil {
		return nil, err
	}
	return newJSONRequest(ctx, http.MethodPost, endpoint, merged)
}

func (openaiVendor) voices(_ context.Context, _ *Handler, _ *Credential, model string) []string {
	return openaiSpeechVoices(model)
}

func (openaiVendor) generateImage(ctx context.Context, h *Handler, c *Credential, in imageRequest) (media, error) {
	req, err := keyRequest(ctx, c, h.keyBase(c, "openai", openaiDefaultAPI)+"/v1/images/generations", openaiImageBody(in))
	if err != nil {
		return media{}, err
	}
	req.Header.Set("Authorization", "Bearer "+c.key)
	return openaiImage(h, req)
}

// synthesizeSpeech calls /v1/audio/speech, which answers the audio bytes. Only the gpt-4o tts models take instructions.
func (openaiVendor) synthesizeSpeech(ctx context.Context, h *Handler, c *Credential, in speechRequest) (media, error) {
	format := cmp.Or(in.Format, "mp3")
	body := map[string]string{"model": in.Model, "input": in.Text, "voice": cmp.Or(in.Voice, openaiSpeechVoices(in.Model)[0]), "response_format": format}
	if in.Instructions != "" && !strings.HasPrefix(in.Model, "tts-1") {
		body["instructions"] = in.Instructions
	}
	req, err := keyRequest(ctx, c, h.keyBase(c, "openai", openaiDefaultAPI)+"/v1/audio/speech", body)
	if err != nil {
		return media{}, err
	}
	req.Header.Set("Authorization", "Bearer "+c.key)
	req.Header.Set("Accept", "audio/*")
	audio, err := h.vendorBytes(req, maxMediaBody)
	if err != nil {
		return media{}, err
	}
	mime := "audio/mpeg"
	if format == "wav" {
		mime = "audio/wav"
	}
	return media{B64: base64.StdEncoding.EncodeToString(audio), MimeType: mime}, nil
}

func (openaiVendor) chat(ctx context.Context, h *Handler, c *Credential, payload map[string]json.RawMessage) (*http.Request, error) {
	req, err := newChatRequest(ctx, h.keyBase(c, "openai", openaiDefaultAPI)+"/v1/responses", payload)
	if err != nil {
		return nil, err
	}
	req.Header.Set("Authorization", "Bearer "+c.key)
	return req, nil
}

type anthropicVendor struct{}

func (anthropicVendor) models(ctx context.Context, h *Handler, c *Credential) ([]modelInfo, error) {
	req, err := newJSONRequest(ctx, http.MethodGet, h.keyBase(c, "anthropic", anthropicDefaultAPI)+"/v1/models?limit=1000", nil)
	if err != nil {
		return nil, err
	}
	req.Header.Set("x-api-key", c.key)
	req.Header.Set("anthropic-version", anthropicVersion)
	return anthropicModels(h, req)
}

// anthropicModels sends an Anthropic model list request and reads the answer.
func anthropicModels(h *Handler, req *http.Request) ([]modelInfo, error) {
	var out struct {
		Data []struct {
			ID          string `json:"id"`
			DisplayName string `json:"display_name"`
		} `json:"data"`
	}
	if err := h.vendorDo(req, &out); err != nil {
		return nil, err
	}
	list := make([]modelInfo, 0, len(out.Data))
	for _, m := range out.Data {
		list = append(list, modelInfo{ID: m.ID, Name: cmp.Or(m.DisplayName, m.ID)})
	}
	return list, nil
}

func (anthropicVendor) chat(ctx context.Context, h *Handler, c *Credential, payload map[string]json.RawMessage) (*http.Request, error) {
	req, err := newChatRequest(ctx, h.keyBase(c, "anthropic", anthropicDefaultAPI)+"/v1/messages", payload)
	if err != nil {
		return nil, err
	}
	req.Header.Set("x-api-key", c.key)
	req.Header.Set("anthropic-version", anthropicVersion)
	return req, nil
}

type geminiVendor struct{}

// geminiCatalog lists the key's generateContent models of one kind (chat, image or speech), newest id first.
func geminiCatalog(ctx context.Context, h *Handler, c *Credential, kind string) ([]modelInfo, error) {
	req, err := newJSONRequest(ctx, http.MethodGet, h.keyBase(c, "gemini", geminiDefaultAPI)+"/v1beta/models?pageSize=1000", nil)
	if err != nil {
		return nil, err
	}
	req.Header.Set("x-goog-api-key", c.key)
	var out struct {
		Models []struct {
			Name        string   `json:"name"`
			DisplayName string   `json:"displayName"`
			Methods     []string `json:"supportedGenerationMethods"`
		} `json:"models"`
	}
	if err := h.vendorDo(req, &out); err != nil {
		return nil, err
	}
	list := []modelInfo{}
	for _, m := range out.Models {
		id := strings.TrimPrefix(m.Name, "models/")
		if id == "" || !slices.Contains(m.Methods, "generateContent") || geminiKind(id) != kind {
			continue
		}
		list = append(list, modelInfo{ID: id, Name: cmp.Or(m.DisplayName, id)})
	}
	slices.SortStableFunc(list, geminiOrder)
	return list, nil
}

func (geminiVendor) models(ctx context.Context, h *Handler, c *Credential) ([]modelInfo, error) {
	return geminiCatalog(ctx, h, c, "chat")
}

func (geminiVendor) imageModels(ctx context.Context, h *Handler, c *Credential) ([]modelInfo, error) {
	return geminiCatalog(ctx, h, c, "image")
}

func (geminiVendor) speechModels(ctx context.Context, h *Handler, c *Credential) ([]modelInfo, error) {
	list, err := geminiCatalog(ctx, h, c, "speech")
	for i := range list {
		list[i].Voices = geminiVoices
	}
	return list, err
}

func (geminiVendor) voices(context.Context, *Handler, *Credential, string) []string {
	return geminiVoices
}

// geminiGenerate is a generateContent request of the model.
func geminiGenerate(ctx context.Context, h *Handler, c *Credential, model string, body any) (*http.Request, error) {
	req, err := keyRequest(ctx, c, h.keyBase(c, "gemini", geminiDefaultAPI)+"/v1beta/models/"+url.PathEscape(model)+":generateContent", body)
	if err != nil {
		return nil, err
	}
	req.Header.Set("x-goog-api-key", c.key)
	return req, nil
}

func (geminiVendor) generateImage(ctx context.Context, h *Handler, c *Credential, in imageRequest) (media, error) {
	req, err := geminiGenerate(ctx, h, c, in.Model, geminiImageBody(in))
	if err != nil {
		return media{}, err
	}
	return geminiInline(h, req, "image")
}

func (geminiVendor) synthesizeSpeech(ctx context.Context, h *Handler, c *Credential, in speechRequest) (media, error) {
	req, err := geminiGenerate(ctx, h, c, in.Model, geminiSpeechBody(in))
	if err != nil {
		return media{}, err
	}
	audio, err := geminiInline(h, req, "audio")
	if err != nil {
		return media{}, err
	}
	return playable(audio)
}

func (geminiVendor) chat(ctx context.Context, h *Handler, c *Credential, payload map[string]json.RawMessage) (*http.Request, error) {
	var model string
	if json.Unmarshal(payload["model"], &model) != nil || !modelID.MatchString(model) {
		return nil, errInvalid("model", "Choose a model.")
	}
	delete(payload, "model")
	req, err := newChatRequest(ctx, h.keyBase(c, "gemini", geminiDefaultAPI)+"/v1beta/models/"+url.PathEscape(model)+":streamGenerateContent?alt=sse", payload)
	if err != nil {
		return nil, err
	}
	req.Header.Set("x-goog-api-key", c.key)
	return req, nil
}
