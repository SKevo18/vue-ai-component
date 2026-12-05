// Package mcpskills serves Agent Skills over MCP with the io.modelcontextprotocol/skills extension (SEP-2640):
// skills/list and skills/get with a complete file manifest per skill, the skill files for resources/read, and the
// skill URIs in the instructions for clients without the extension.
//
//	caps := &mcp.ServerCapabilities{}
//	mcpskills.Declare(caps)
//	srv := mcp.NewServer(impl, &mcp.ServerOptions{Capabilities: caps})
//	// the server's own middleware, tools and resources
//	mcpskills.Register(srv, list)
package mcpskills

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"regexp"
	"strings"

	"github.com/modelcontextprotocol/go-sdk/jsonrpc"
	"github.com/modelcontextprotocol/go-sdk/mcp"
)

// Extension is the extension's key in the server capabilities.
const Extension = "io.modelcontextprotocol/skills"

// Skill is a skill the server serves. The package renders its SKILL.md, so the frontmatter in the manifest and in
// the file always agree.
type Skill struct {
	// Path locates the skill under skill://, for example "writing" or "acme/billing/refunds". Its last segment is
	// the skill's name. A name has at most 64 characters and follows the Agent Skills naming rules.
	Path        string
	Description string
	// Body is the markdown of SKILL.md after the frontmatter.
	Body  string
	Files []File
}

// File is a supporting file of a skill.
type File struct {
	// Path is relative to the skill's root, for example "references/guide.md".
	Path     string
	MIMEType string
	Text     string
}

// Lister returns the skills the request's user can use, with their content.
type Lister func(ctx context.Context) ([]Skill, error)

// Entry is a skill as skills/list and skills/get describe it.
type Entry struct {
	URI         string      `json:"uri"`
	Frontmatter Frontmatter `json:"frontmatter"`
	Resources   []Resource  `json:"resources"`
}

// Frontmatter is the frontmatter of a SKILL.md as JSON.
type Frontmatter struct {
	Name        string `json:"name"`
	Description string `json:"description"`
}

// Resource is a file of a skill with the SHA-256 digest and the length of its bytes.
type Resource struct {
	URI    string `json:"uri"`
	Digest string `json:"digest"`
	Size   int    `json:"size"`
}

// ListParams are the parameters of skills/list. The server lists every skill at once, so it ignores the cursor.
type ListParams struct {
	mcp.ParamsBase
	Cursor string `json:"cursor,omitempty"`
}

// ListResult is the result of skills/list.
type ListResult struct {
	mcp.ResultBase
	ResultType string  `json:"resultType"`
	Skills     []Entry `json:"skills"`
	mcp.Cacheable
}

// GetParams are the parameters of skills/get.
type GetParams struct {
	mcp.ParamsBase
	URI string `json:"uri"`
}

// GetResult is the result of skills/get.
type GetResult struct {
	mcp.ResultBase
	ResultType string `json:"resultType"`
	Skill      Entry  `json:"skill"`
	mcp.Cacheable
}

// Skills belong to the signed-in user and change when they edit them.
var cacheable = mcp.Cacheable{TTLMs: 0, CacheScope: "private"}

// Declare adds the extension to the capabilities the server is created with.
func Declare(caps *mcp.ServerCapabilities) {
	caps.AddExtension(Extension, nil)
}

// Register serves skills/list and skills/get on srv and answers resources/read of skill files. A client that doesn't
// declare the extension gets the skill URIs with their descriptions after the instructions of its initialize and
// server/discover results (SEP-2640, pointer from server instructions). The server also declares the extension
// (Declare). Register adds a receiving middleware, so call it after the server's own middleware. One that answers
// resources/read or sets the instructions would otherwise run first.
func Register(srv *mcp.Server, list Lister) {
	// the methods aren't standard ones, so registering them can't fail
	if err := mcp.AddReceivingCustomMethod(srv, "skills/list", func(ctx context.Context, _ *mcp.ServerSession, _ *ListParams) (*ListResult, error) {
		skills, err := list(ctx)
		if err != nil {
			return nil, err
		}
		out := &ListResult{ResultType: "complete", Skills: make([]Entry, 0, len(skills)), Cacheable: cacheable}
		for _, sk := range skills {
			b, err := build(sk)
			if err != nil {
				return nil, err
			}
			out.Skills = append(out.Skills, b.entry)
		}
		return out, nil
	}); err != nil {
		panic(err)
	}
	if err := mcp.AddReceivingCustomMethod(srv, "skills/get", func(ctx context.Context, _ *mcp.ServerSession, p *GetParams) (*GetResult, error) {
		b, err := find(ctx, list, p.URI, func(b *built) bool { return b.entry.URI == p.URI })
		if err != nil {
			return nil, err
		}
		return &GetResult{ResultType: "complete", Skill: b.entry, Cacheable: cacheable}, nil
	}); err != nil {
		panic(err)
	}
	srv.AddReceivingMiddleware(func(next mcp.MethodHandler) mcp.MethodHandler {
		return func(ctx context.Context, method string, req mcp.Request) (mcp.Result, error) {
			if q, ok := req.(*mcp.ReadResourceRequest); ok && q.Params != nil && strings.HasPrefix(q.Params.URI, "skill://") {
				b, err := find(ctx, list, q.Params.URI, func(b *built) bool { return b.files[q.Params.URI] != nil })
				if err != nil {
					return nil, err
				}
				return &mcp.ReadResourceResult{Contents: []*mcp.ResourceContents{b.files[q.Params.URI]}}, nil
			}
			res, err := next(ctx, method, req)
			switch r := res.(type) {
			case *mcp.InitializeResult:
				if q, ok := req.(*mcp.ServerRequest[*mcp.InitializeParams]); ok {
					r.Instructions = pointTo(ctx, list, r.Instructions, q.Params.Capabilities)
				}
			case *mcp.DiscoverResult:
				if q, ok := req.(*mcp.ServerRequest[*mcp.DiscoverParams]); ok {
					r.Instructions = pointTo(ctx, list, r.Instructions, q.ClientCapabilities())
				}
			}
			return res, err
		}
	})
}

// pointTo adds the skill URIs to the instructions for a client that doesn't list skills itself. A client with the
// extension, a user without skills or a failing list leave the instructions as they are, and skills/list reports the
// error.
func pointTo(ctx context.Context, list Lister, instructions string, caps *mcp.ClientCapabilities) string {
	if caps != nil {
		if _, ok := caps.Extensions[Extension]; ok {
			return instructions
		}
	}
	skills, err := list(ctx)
	if err != nil || len(skills) == 0 {
		return instructions
	}
	var b strings.Builder
	if instructions != "" {
		b.WriteString(instructions + "\n\n")
	}
	b.WriteString("Skills of this server, each a resource with a description of when to use it. When a request matches one, read the whole skill and follow it:")
	for _, sk := range skills {
		b.WriteString("\n- " + URI(sk.Path) + ": " + strings.Join(strings.Fields(sk.Description), " "))
	}
	return b.String()
}

// URI is the address of the SKILL.md of the skill at path.
func URI(path string) string { return "skill://" + path + "/SKILL.md" }

type built struct {
	entry Entry
	files map[string]*mcp.ResourceContents
}

// find builds the skill that has uri among its files. Only a skill whose root holds uri is built.
func find(ctx context.Context, list Lister, uri string, match func(*built) bool) (*built, error) {
	skills, err := list(ctx)
	if err != nil {
		return nil, err
	}
	for _, sk := range skills {
		if !strings.HasPrefix(uri, "skill://"+sk.Path+"/") {
			continue
		}
		b, err := build(sk)
		if err != nil {
			return nil, err
		}
		if match(b) {
			return b, nil
		}
	}
	return nil, &jsonrpc.Error{Code: jsonrpc.CodeInvalidParams, Message: "No skill is served at " + uri}
}

// name follows the Agent Skills naming rules.
var name = regexp.MustCompile(`^[a-z0-9]+(?:-[a-z0-9]+)*$`)

func build(sk Skill) (*built, error) {
	segments := strings.Split(sk.Path, "/")
	n := segments[len(segments)-1]
	if len(n) > 64 || !name.MatchString(n) || hasEmpty(segments) {
		return nil, fmt.Errorf("mcpskills: %q is not a valid skill path", sk.Path)
	}
	b := &built{
		entry: Entry{URI: URI(sk.Path), Frontmatter: Frontmatter{Name: n, Description: sk.Description}},
		files: make(map[string]*mcp.ResourceContents, 1+len(sk.Files)),
	}
	b.add(b.entry.URI, "text/markdown", skillMD(n, sk.Description, sk.Body))
	for _, f := range sk.Files {
		parts := strings.Split(f.Path, "/")
		if f.Path == "SKILL.md" || hasEmpty(parts) || hasDots(parts) {
			return nil, fmt.Errorf("mcpskills: skill %q: %q is not a valid file path", sk.Path, f.Path)
		}
		b.add("skill://"+sk.Path+"/"+f.Path, f.MIMEType, f.Text)
	}
	return b, nil
}

func (b *built) add(uri, mimeType, text string) {
	sum := sha256.Sum256([]byte(text))
	b.entry.Resources = append(b.entry.Resources, Resource{URI: uri, Digest: "sha256:" + hex.EncodeToString(sum[:]), Size: len(text)})
	b.files[uri] = &mcp.ResourceContents{URI: uri, MIMEType: mimeType, Text: text}
}

// skillMD writes the description as a JSON string, which YAML reads as the same double-quoted scalar.
func skillMD(name, description, body string) string {
	var d bytes.Buffer
	enc := json.NewEncoder(&d)
	enc.SetEscapeHTML(false)
	_ = enc.Encode(description) // a string always encodes
	return "---\nname: " + name + "\ndescription: " + strings.TrimSuffix(d.String(), "\n") + "\n---\n\n" + body
}

func hasEmpty(parts []string) bool {
	for _, p := range parts {
		if p == "" {
			return true
		}
	}
	return false
}

func hasDots(parts []string) bool {
	for _, p := range parts {
		if p == "." || p == ".." {
			return true
		}
	}
	return false
}
