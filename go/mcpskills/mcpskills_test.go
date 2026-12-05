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

// connect connects a client with caps to a server that serves list after instructions.
func connect(t *testing.T, list mcpskills.Lister, instructions string, caps *mcp.ClientCapabilities) *mcp.ClientSession {
	t.Helper()
	srvCaps := &mcp.ServerCapabilities{}
	mcpskills.Declare(srvCaps)
	srv := mcp.NewServer(&mcp.Implementation{Name: "otterfield", Version: "1"}, &mcp.ServerOptions{Capabilities: srvCaps, Instructions: instructions})
	mcpskills.Register(srv, list)
	st, ct := mcp.NewInMemoryTransports()
	if _, err := srv.Connect(t.Context(), st, nil); err != nil {
		t.Fatal(err)
	}
	client := mcp.NewClient(&mcp.Implementation{Name: "badger", Version: "1"}, &mcp.ClientOptions{Capabilities: caps})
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

// lister is a client that declares the extension.
var lister = &mcp.ClientCapabilities{Extensions: map[string]any{mcpskills.Extension: map[string]any{}}}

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
	cs := connect(t, static(burrows), "", lister)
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
	cs := connect(t, static(burrows), "", lister)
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
	cs := connect(t, static(burrows), "", lister)
	for _, uri := range []string{"skill://burrow-care/references/tunnels.md", "skill://badgers/SKILL.md", "skill://otters/SKILL.md"} {
		_, err := mcp.CallCustomMethod[*mcpskills.GetParams, *mcpskills.GetResult](t.Context(), cs, "skills/get", &mcpskills.GetParams{URI: uri})
		invalidParams(t, err)
	}
	res, err := mcp.CallCustomMethod[*mcpskills.GetParams, *mcpskills.GetResult](t.Context(), cs, "skills/get", &mcpskills.GetParams{URI: "skill://otters/visiting/SKILL.md"})
	if err != nil || res.Skill.Frontmatter.Name != "visiting" {
		t.Errorf("skills/get visiting = %+v, %v", res, err)
	}
	_, err = cs.ReadResource(t.Context(), &mcp.ReadResourceParams{URI: "skill://burrow-care/references/roots.md"})
	invalidParams(t, err)
}

func TestInvalidSkillPathFailsTheListing(t *testing.T) {
	cs := connect(t, static([]mcpskills.Skill{{Path: "Burrow--Care", Description: "x", Body: "x"}}), "", lister)
	if _, err := mcp.CallCustomMethod[*mcpskills.ListParams, *mcpskills.ListResult](t.Context(), cs, "skills/list", &mcpskills.ListParams{}); err == nil {
		t.Error("skills/list served a skill whose name breaks the naming rules")
	}
}

func TestInstructionsPointClientsWithoutTheExtensionToSkills(t *testing.T) {
	const own = "Dig with care."
	want := own + "\n\nSkills of this server, each a resource with a description of when to use it. When a request matches one, read the whole skill and follow it:" +
		"\n- skill://burrow-care/SKILL.md: Mend \"loose\" roots before <dusk> & after rain." +
		"\n- skill://otters/visiting/SKILL.md: Knock twice on the root."
	if got := connect(t, static(burrows), own, nil).InitializeResult().Instructions; got != want {
		t.Errorf("instructions without the extension = %q, want %q", got, want)
	}
	if got := connect(t, static(burrows), own, lister).InitializeResult().Instructions; got != own {
		t.Errorf("instructions with the extension = %q, want %q", got, own)
	}
	if got := connect(t, static(nil), own, nil).InitializeResult().Instructions; got != own {
		t.Errorf("instructions without skills = %q, want %q", got, own)
	}
	failing := func(context.Context) ([]mcpskills.Skill, error) { return nil, errors.New("den flooded") }
	if got := connect(t, failing, own, nil).InitializeResult().Instructions; got != own {
		t.Errorf("instructions with a failing list = %q, want %q", got, own)
	}
}
