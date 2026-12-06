package aiserver

import (
	"cmp"
	"context"
	"encoding/base64"
	"encoding/binary"
	"errors"
	"math"
	"net/http"
	"regexp"
	"slices"
	"strconv"
	"strings"
)

// maxMediaBody bounds a vendor's image or audio answer.
const maxMediaBody = 32 << 20

var (
	imageSize = regexp.MustCompile(`^(auto|\d{2,5}x\d{2,5})$`)
	voiceName = regexp.MustCompile(`^[A-Za-z0-9_.:-]{1,80}$`)
	pcmRate   = regexp.MustCompile(`rate=(\d+)`)
)

var errNotSupported = &Error{Status: http.StatusNotFound, Code: "not_supported", Message: "This service does not offer that."}

// imager is a vendor that generates images.
type imager interface {
	imageModels(ctx context.Context, h *Handler, c *Credential) ([]modelInfo, error)
	generateImage(ctx context.Context, h *Handler, c *Credential, in imageRequest) (media, error)
}

// speaker is a vendor that synthesizes speech.
type speaker interface {
	speechModels(ctx context.Context, h *Handler, c *Credential) ([]modelInfo, error)
	synthesizeSpeech(ctx context.Context, h *Handler, c *Credential, in speechRequest) (media, error)
	// voices are the voices of a speech model, the default first. c carries the site settings' base URL.
	voices(ctx context.Context, h *Handler, c *Credential, model string) []string
}

// imageRequest is the body of POST {service}/images. Its JSON is also the OpenAI Images API body without n.
type imageRequest struct {
	Model      string `json:"model"`
	Prompt     string `json:"prompt"`
	Size       string `json:"size,omitempty"`
	Quality    string `json:"quality,omitempty"`
	Background string `json:"background,omitempty"`
}

// defaults takes the settings' model when the request names none and returns the model.
func (in *imageRequest) defaults(us useSettings) string {
	in.Model = cmp.Or(in.Model, us.Model)
	return in.Model
}

func (in *imageRequest) validate() error {
	in.Prompt = strings.TrimSpace(in.Prompt)
	switch {
	case !modelID.MatchString(in.Model):
		return errInvalid("model", "Choose an image model.")
	case in.Prompt == "":
		return errInvalid("prompt", "Describe the image.")
	case in.Size != "" && !imageSize.MatchString(in.Size):
		return errInvalid("size", "The size must look like 1024x1024.")
	case !slices.Contains([]string{"", "low", "medium", "high", "auto"}, in.Quality):
		return errInvalid("quality", "The quality must be low, medium, high or auto.")
	case !slices.Contains([]string{"", "transparent", "opaque", "auto"}, in.Background):
		return errInvalid("background", "The background must be transparent, opaque or auto.")
	}
	return nil
}

// speechRequest is the body of POST {service}/speech.
type speechRequest struct {
	Model        string `json:"model"`
	Text         string `json:"text"`
	Voice        string `json:"voice,omitempty"`
	Instructions string `json:"instructions,omitempty"`
	Format       string `json:"format,omitempty"`
}

// defaults takes the settings' model and voice when the request names none and returns the model.
func (in *speechRequest) defaults(us useSettings) string {
	in.Model = cmp.Or(in.Model, us.Model)
	in.Voice = cmp.Or(in.Voice, us.Voice)
	return in.Model
}

func (in *speechRequest) validate() error {
	in.Text = strings.TrimSpace(in.Text)
	switch {
	case !modelID.MatchString(in.Model):
		return errInvalid("model", "Choose a speech model.")
	case in.Text == "":
		return errInvalid("text", "Write the text to read.")
	case in.Voice != "" && !voiceName.MatchString(in.Voice):
		return errInvalid("voice", "Choose a voice.")
	case !slices.Contains([]string{"", "mp3", "wav"}, in.Format):
		return errInvalid("format", "The format must be mp3 or wav.")
	}
	return nil
}

// media is one generated image or recording as the routes answer it.
type media struct {
	B64      string `json:"b64_json"`
	MimeType string `json:"mime_type"`
}

// makeMedia reads and checks the request body Q, then makes the media with a vendor that implements T, through the
// user's sign-in or the site pool. A site request takes the settings' defaults of the use and must pick an allowed
// model.
func makeMedia[T, Q any, P interface {
	*Q
	validate() error
	defaults(us useSettings) string
}](h *Handler, w http.ResponseWriter, r *http.Request, use string, produce func(T, context.Context, *Handler, *Credential, Q) (media, error)) error {
	t, err := h.target(r)
	if err != nil {
		return err
	}
	v, ok := t.vendor.(T)
	if !ok {
		return errNotSupported
	}
	var c *Credential
	if t.site == nil {
		if c, err = h.credential(r, t.user, t.service); err != nil {
			return err
		}
	}
	var in Q
	if err := bind(r, &in); err != nil {
		return err
	}
	var us useSettings
	if t.site != nil {
		us = t.site.settings(t.service).use(use)
	}
	model := P(&in).defaults(us)
	if err := P(&in).validate(); err != nil {
		return err
	}
	if t.site == nil {
		out, err := produce(v, r.Context(), h, c, in)
		return writeMedia(w, out, err)
	}
	if !us.allows(model) {
		return errModelNotAllowed
	}
	var out media
	err = h.siteRun(r.Context(), t, use, model, func() error { return h.siteUse(r, t, use) }, func(c *Credential) error {
		var err error
		out, err = produce(v, r.Context(), h, c, in)
		return err
	})
	return writeMedia(w, out, err)
}

func (h *Handler) imageModels(w http.ResponseWriter, r *http.Request) error {
	return h.listModels(w, r, useImage)
}

func (h *Handler) speechModels(w http.ResponseWriter, r *http.Request) error {
	return h.listModels(w, r, useSpeech)
}

func (h *Handler) images(w http.ResponseWriter, r *http.Request) error {
	return makeMedia[imager, imageRequest](h, w, r, useImage, imager.generateImage)
}

func (h *Handler) speech(w http.ResponseWriter, r *http.Request) error {
	return makeMedia[speaker, speechRequest](h, w, r, useSpeech, speaker.synthesizeSpeech)
}

// writeMedia answers {"data": [{"b64_json", "mime_type"}]}. A vendor's 4xx keeps its status and code, so that a
// refused prompt or a rate limit reads as such in the browser.
func writeMedia(w http.ResponseWriter, out media, err error) error {
	if ge, ok := errors.AsType[*grantError](err); ok {
		msg := cmp.Or(chatgptErrorText[ge.code], ge.message, ge.code)
		if ge.status >= 400 && ge.status < 500 {
			return &Error{Status: ge.status, Code: ge.code, Message: msg}
		}
		return errUpstream("The AI provider failed (" + ge.code + ": " + msg + ").")
	}
	if err != nil {
		return err
	}
	return writeJSON(w, http.StatusOK, map[string][]media{"data": {out}})
}

// openaiImageBody is the Images API body of one image, the shape of OpenAI and of the Codex backend.
func openaiImageBody(in imageRequest) any {
	return struct {
		imageRequest
		N int `json:"n"`
	}{in, 1}
}

// openaiImage sends an Images API request and reads {"data": [{"b64_json"}], "output_format"}.
func openaiImage(h *Handler, req *http.Request) (media, error) {
	var out struct {
		Data []struct {
			B64JSON string `json:"b64_json"`
		} `json:"data"`
		OutputFormat string `json:"output_format"`
	}
	if err := h.vendorDecode(req, &out, maxMediaBody); err != nil {
		return media{}, err
	}
	if len(out.Data) == 0 || out.Data[0].B64JSON == "" {
		return media{}, errUpstream("The AI provider returned no image.")
	}
	return media{B64: out.Data[0].B64JSON, MimeType: "image/" + cmp.Or(out.OutputFormat, "png")}, nil
}

var aspectRatios = []string{"1:1", "16:9", "9:16", "3:2", "2:3"}

// aspectRatio is the Gemini aspect ratio nearest to a WxH size, empty for auto or no size.
func aspectRatio(size string) string {
	w, hgt, ok := strings.Cut(size, "x")
	wn, werr := strconv.ParseFloat(w, 64)
	hn, herr := strconv.ParseFloat(hgt, 64)
	if !ok || werr != nil || herr != nil || wn <= 0 || hn <= 0 {
		return ""
	}
	target := math.Log(wn / hn)
	best, distance := "", math.Inf(1)
	for _, ratio := range aspectRatios {
		a, b, _ := strings.Cut(ratio, ":")
		an, _ := strconv.ParseFloat(a, 64)
		bn, _ := strconv.ParseFloat(b, 64)
		if d := math.Abs(math.Log(an/bn) - target); d < distance {
			best, distance = ratio, d
		}
	}
	return best
}

func geminiContents(text string) []any {
	return []any{map[string]any{"role": "user", "parts": []any{map[string]string{"text": text}}}}
}

func geminiImageBody(in imageRequest) map[string]any {
	config := map[string]any{"responseModalities": []string{"IMAGE"}}
	if ratio := aspectRatio(in.Size); ratio != "" {
		config["imageConfig"] = map[string]string{"aspectRatio": ratio}
	}
	return map[string]any{"contents": geminiContents(in.Prompt), "generationConfig": config}
}

var geminiVersion = regexp.MustCompile(`gemini-(\d+)\.(\d+)`)

// geminiVerbatim reports whether a Gemini TTS model reads the text verbatim, takes the style as speech_metadata
// beside it and the voice as voiceConfig.voice, a prebuilt name or a voice library id (3.8 and later).
func geminiVerbatim(model string) bool {
	m := geminiVersion.FindStringSubmatch(model)
	if m == nil {
		return false
	}
	major, _ := strconv.Atoi(m[1])
	minor, _ := strconv.Atoi(m[2])
	return major > 3 || major == 3 && minor >= 8
}

// geminiSpeechBody sends the instructions as speech_metadata to newer models. Earlier ones get them in front of the
// text as a style line they do not read aloud, and the voice as a prebuilt voice name.
func geminiSpeechBody(in speechRequest) map[string]any {
	verbatim := geminiVerbatim(in.Model)
	part := map[string]any{"text": in.Text}
	if style := strings.TrimRight(strings.TrimSpace(in.Instructions), " :"); style != "" {
		if verbatim {
			part["speech_metadata"] = map[string]string{"style": style}
		} else {
			part["text"] = style + ": " + in.Text
		}
	}
	name := cmp.Or(in.Voice, geminiVoices[0])
	voice := map[string]any{"prebuiltVoiceConfig": map[string]string{"voiceName": name}}
	if verbatim {
		voice = map[string]any{"voice": name}
	}
	contents := []any{map[string]any{"role": "user", "parts": []any{part}}}
	return map[string]any{"contents": contents, "generationConfig": map[string]any{"responseModalities": []string{"AUDIO"}, "speechConfig": map[string]any{"voiceConfig": voice}}}
}

// geminiInline sends a generateContent request and returns its first inline data part. Without one the model's text
// or the block reason becomes a 422.
func geminiInline(h *Handler, req *http.Request, what string) (media, error) {
	var out struct {
		Candidates []struct {
			Content struct {
				Parts []struct {
					Text       string `json:"text"`
					InlineData *struct {
						MimeType string `json:"mimeType"`
						Data     string `json:"data"`
					} `json:"inlineData"`
				} `json:"parts"`
			} `json:"content"`
			FinishReason string `json:"finishReason"`
		} `json:"candidates"`
		PromptFeedback struct {
			BlockReason string `json:"blockReason"`
		} `json:"promptFeedback"`
	}
	if err := h.vendorDecode(req, &out, maxMediaBody); err != nil {
		return media{}, err
	}
	var said strings.Builder
	reason := out.PromptFeedback.BlockReason
	if len(out.Candidates) > 0 {
		for _, p := range out.Candidates[0].Content.Parts {
			if p.InlineData != nil && p.InlineData.Data != "" {
				return media{B64: p.InlineData.Data, MimeType: p.InlineData.MimeType}, nil
			}
			said.WriteString(p.Text)
		}
		reason = cmp.Or(reason, out.Candidates[0].FinishReason)
	}
	msg := strings.TrimSpace(said.String())
	if msg == "" {
		msg = "The model returned no " + what + "."
		if reason != "" {
			msg = "The model returned no " + what + " (" + reason + ")."
		}
	}
	return media{}, &Error{Status: http.StatusUnprocessableEntity, Code: "no_" + what, Message: msg}
}

// playable wraps raw 16-bit PCM (audio/L16 or audio/pcm, as Gemini answers) in a WAV container.
func playable(m media) (media, error) {
	mime := strings.ToLower(m.MimeType)
	if !strings.HasPrefix(mime, "audio/l16") && !strings.HasPrefix(mime, "audio/pcm") {
		return m, nil
	}
	pcm, err := base64.StdEncoding.DecodeString(m.B64)
	if err != nil {
		return media{}, errUpstream("The AI provider returned unreadable audio.")
	}
	rate := 24000
	if match := pcmRate.FindStringSubmatch(mime); match != nil {
		rate, _ = strconv.Atoi(match[1])
	}
	return media{B64: base64.StdEncoding.EncodeToString(wav(pcm, rate)), MimeType: "audio/wav"}, nil
}

// wav is a mono 16-bit little-endian PCM WAV file.
func wav(pcm []byte, rate int) []byte {
	out := make([]byte, 0, 44+len(pcm))
	out = append(out, "RIFF"...)
	out = binary.LittleEndian.AppendUint32(out, uint32(36+len(pcm)))
	out = append(out, "WAVEfmt "...)
	out = binary.LittleEndian.AppendUint32(out, 16)
	out = binary.LittleEndian.AppendUint16(out, 1)
	out = binary.LittleEndian.AppendUint16(out, 1)
	out = binary.LittleEndian.AppendUint32(out, uint32(rate))
	out = binary.LittleEndian.AppendUint32(out, uint32(rate*2))
	out = binary.LittleEndian.AppendUint16(out, 2)
	out = binary.LittleEndian.AppendUint16(out, 16)
	out = append(out, "data"...)
	out = binary.LittleEndian.AppendUint32(out, uint32(len(pcm)))
	return append(out, pcm...)
}

var (
	openaiVoices     = []string{"marin", "alloy", "ash", "ballad", "cedar", "coral", "echo", "fable", "nova", "onyx", "sage", "shimmer", "verse"}
	openaiTTS1Voices = []string{"alloy", "ash", "coral", "echo", "fable", "nova", "onyx", "sage", "shimmer"}
	geminiVoices     = []string{
		"Kore", "Zephyr", "Puck", "Charon", "Fenrir", "Leda", "Orus", "Aoede", "Callirrhoe", "Autonoe", "Enceladus", "Iapetus", "Umbriel", "Algieba", "Despina",
		"Erinome", "Algenib", "Rasalgethi", "Laomedeia", "Achernar", "Alnilam", "Schedar", "Gacrux", "Pulcherrima", "Achird", "Zubenelgenubi", "Vindemiatrix",
		"Sadachbia", "Sadaltager", "Sulafat",
	}
)

// openaiSpeechVoices are the voices of an OpenAI speech model. tts-1 and tts-1-hd know only the older ones.
func openaiSpeechVoices(model string) []string {
	if strings.HasPrefix(model, "tts-1") {
		return openaiTTS1Voices
	}
	return openaiVoices
}

// geminiOther marks generateContent models that are neither chat, image nor speech models.
var geminiOther = regexp.MustCompile(`transcribe|robotics|computer-use|embedding|native-audio|-live|aqa`)

// geminiKind tells the generateContent models apart by their ids. It answers "" for models the package has no use
// for, such as music or agent models.
func geminiKind(id string) string {
	switch {
	case strings.Contains(id, "tts"):
		return "speech"
	case strings.Contains(id, "image") || strings.Contains(id, "nano-banana"):
		return "image"
	case !strings.HasPrefix(id, "gemini-") || geminiOther.MatchString(id):
		return ""
	}
	return "chat"
}

// geminiStableFlash matches the stable Flash models, the default chat choice.
var geminiStableFlash = regexp.MustCompile(`^gemini-\d+(\.\d+)*-flash$`)

// geminiRank puts stable Flash models first and previews and aliases last.
func geminiRank(id string) int {
	switch {
	case geminiStableFlash.MatchString(id):
		return 0
	case strings.Contains(id, "preview") || strings.Contains(id, "latest") || strings.Contains(id, "exp"):
		return 2
	}
	return 1
}

// geminiOrder sorts models by rank, then by id with the newest version first, comparing numbers by value.
func geminiOrder(a, b modelInfo) int {
	if r := cmp.Compare(geminiRank(a.ID), geminiRank(b.ID)); r != 0 {
		return r
	}
	return naturalCompare(b.ID, a.ID)
}

// naturalCompare compares strings with runs of digits compared as numbers, so 3.10 sorts after 3.9.
func naturalCompare(a, b string) int {
	for a != "" && b != "" {
		da, db := digitRun(a), digitRun(b)
		if da > 0 && db > 0 {
			na, nb := strings.TrimLeft(a[:da], "0"), strings.TrimLeft(b[:db], "0")
			if r := cmp.Or(cmp.Compare(len(na), len(nb)), strings.Compare(na, nb)); r != 0 {
				return r
			}
			a, b = a[da:], b[db:]
			continue
		}
		if r := cmp.Compare(a[0], b[0]); r != 0 {
			return r
		}
		a, b = a[1:], b[1:]
	}
	return cmp.Compare(len(a), len(b))
}

func digitRun(s string) int {
	n := 0
	for n < len(s) && s[n] >= '0' && s[n] <= '9' {
		n++
	}
	return n
}
