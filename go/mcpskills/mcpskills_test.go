package mcpskills_test

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"strings"
	"testing"

	"github.com/modelcontextprotocol/go-sdk/jsonrpc"
	"github.com/modelcontextprotocol/go-sdk/mcp"

	"github.com/SKevo18/vue-ai-component/go/mcpskills"
)

var burrows = []mcpskills.Skill{
	{
		Path:        "burrow-care",
		Description: `Mend "loose" roots` + "\nbefore <dusk> & after rain.",
		Body:        "# Burrow care\n\nRead references/tunnels.md first.\n",
		Files:       []mcpskills.File{{Path: "references/tunnels.md", MIMEType: "text/markdown", Text: "# Tunnels\n\nTwo exits per den.\n"}},
	},
	{Path: "otters/visiting", Description: "Knock twice on the root.", Body: "Bring a pebble.\n"},
}

func connect(t *testing.T, list mcpskills.Lister) *mcp.ClientSession {
	t.Helper()
	caps := &mcp.ServerCapabilities{}
	mcpskills.Declare(caps)
	srv := mcp.NewServer(&mcp.Implementation{Name: "otterfield", Version: "1"}, &mcp.ServerOptions{Capabilities: caps})
	mcpskills.Register(srv, list)
	srv.AddResourceTemplate(&mcp.ResourceTemplate{URITemplate: "skill://{+path}", Name: "skill"}, func(ctx context.Context, req *mcp.ReadResourceRequest) (*mcp.ReadResourceResult, error) {
		c, err := mcpskills.Read(ctx, list, req.Params.URI)
		if err != nil {
			return nil, err
		}
		return &mcp.ReadResourceResult{Contents: []*mcp.ResourceContents{c}}, nil
	})
	st, ct := mcp.NewInMemoryTransports()
	if _, err := srv.Connect(t.Context(), st, nil); err != nil {
		t.Fatal(err)
	}
	client := mcp.NewClient(&mcp.Implementation{Name: "badger", Version: "1"}, nil)
	if err := mcp.AddSendingCustomMethod[*mcpskills.ListParams, *mcpskills.ListResult](client, "skills/list"); err != nil {
		t.Fatal(err)
	}
	if err := mcp.AddSendingCustomMethod[*mcpskills.GetParams, *mcpskills.GetResult](client, "skills/get"); err != nil {
		t.Fatal(err)
	}
	cs, err := client.Connect(t.Context(), ct, nil)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = cs.Close() })
	return cs
}

func static(skills []mcpskills.Skill) mcpskills.Lister {
	return func(context.Context) ([]mcpskills.Skill, error) { return skills, nil }
}

func invalidParams(t *testing.T, err error) {
	t.Helper()
	if e, ok := errors.AsType[*jsonrpc.Error](err); !ok || e.Code != jsonrpc.CodeInvalidParams {
		t.Errorf("error = %v, want code %d", err, jsonrpc.CodeInvalidParams)
	}
}

func TestManifestMatchesServedFiles(t *testing.T) {
	cs := connect(t, static(burrows))
	if _, ok := cs.InitializeResult().Capabilities.Extensions[mcpskills.Extension]; !ok {
		t.Fatalf("capabilities lack %s", mcpskills.Extension)
	}
	res, err := mcp.CallCustomMethod[*mcpskills.ListParams, *mcpskills.ListResult](t.Context(), cs, "skills/list", &mcpskills.ListParams{})
	if err != nil {
		t.Fatal(err)
	}
	if len(res.Skills) != 2 || res.ResultType != "complete" || res.CacheScope != "private" {
		t.Fatalf("skills/list = %+v", res)
	}
	for _, entry := range res.Skills {
		root := strings.TrimSuffix(entry.URI, "/SKILL.md")
		if name := root[strings.LastIndex(root, "/")+1:]; entry.Frontmatter.Name != name {
			t.Errorf("%s: name = %q, want %q", entry.URI, entry.Frontmatter.Name, name)
		}
		for _, f := range entry.Resources {
			read, err := cs.ReadResource(t.Context(), &mcp.ReadResourceParams{URI: f.URI})
			if err != nil {
				t.Fatalf("read %s: %v", f.URI, err)
			}
			text := read.Contents[0].Text
			sum := sha256.Sum256([]byte(text))
			if f.Digest != "sha256:"+hex.EncodeToString(sum[:]) || f.Size != len(text) {
				t.Errorf("%s: manifest %s/%d, served %d bytes", f.URI, f.Digest, f.Size, len(text))
			}
		}
	}
	care := res.Skills[0]
	if len(care.Resources) != 2 || care.Resources[1].URI != "skill://burrow-care/references/tunnels.md" {
		t.Errorf("burrow-care resources = %+v", care.Resources)
	}
}

func TestFrontmatterDescriptionRoundTrips(t *testing.T) {
	cs := connect(t, static(burrows))
	read, err := cs.ReadResource(t.Context(), &mcp.ReadResourceParams{URI: "skill://burrow-care/SKILL.md"})
	if err != nil {
		t.Fatal(err)
	}
	_, after, _ := strings.Cut(read.Contents[0].Text, "\ndescription: ")
	line, _, _ := strings.Cut(after, "\n")
	var got string
	if err := json.Unmarshal([]byte(line), &got); err != nil || got != burrows[0].Description {
		t.Errorf("description line %q = %q (%v), want %q", line, got, err, burrows[0].Description)
	}
}

func TestUnknownSkillsAreInvalidParams(t *testing.T) {
	cs := connect(t, static(burrows))
	for _, uri := range []string{"skill://burrow-care/references/tunnels.md", "skill://badgers/SKILL.md", "skill://otters/SKILL.md"} {
		_, err := mcp.CallCustomMethod[*mcpskills.GetParams, *mcpskills.GetResult](t.Context(), cs, "skills/get", &mcpskills.GetParams{URI: uri})
		invalidParams(t, err)
	}
	res, err := mcp.CallCustomMethod[*mcpskills.GetParams, *mcpskills.GetResult](t.Context(), cs, "skills/get", &mcpskills.GetParams{URI: "skill://otters/visiting/SKILL.md"})
	if err != nil || res.Skill.Frontmatter.Name != "visiting" {
		t.Errorf("skills/get visiting = %+v, %v", res, err)
	}
	_, err = mcpskills.Read(t.Context(), static(burrows), "skill://burrow-care/references/roots.md")
	invalidParams(t, err)
}

func TestInvalidSkillPathFailsTheListing(t *testing.T) {
	cs := connect(t, static([]mcpskills.Skill{{Path: "Burrow--Care", Description: "x", Body: "x"}}))
	if _, err := mcp.CallCustomMethod[*mcpskills.ListParams, *mcpskills.ListResult](t.Context(), cs, "skills/list", &mcpskills.ListParams{}); err == nil {
		t.Error("skills/list served a skill whose name breaks the naming rules")
	}
}
