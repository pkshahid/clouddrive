package main

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"testing"
	"time"
)

func hostGet(t *testing.T, h http.HandlerFunc, url string, code int) map[string]any {
	t.Helper()
	w := httptest.NewRecorder()
	h(w, httptest.NewRequest("GET", url, nil))
	if w.Code != code {
		t.Fatalf("%s: got %d, want %d: %s", url, w.Code, code, w.Body)
	}
	var m map[string]any
	if err := json.Unmarshal(w.Body.Bytes(), &m); err != nil {
		t.Fatal(err)
	}
	return m
}

func TestHostDetails(t *testing.T) {
	root := t.TempDir()
	t.Setenv("HOST_ROOT", root)
	write := func(p, s string) {
		p = filepath.Join(root, p)
		os.MkdirAll(filepath.Dir(p), 0o755)
		if err := os.WriteFile(p, []byte(s), 0o640); err != nil {
			t.Fatal(err)
		}
	}
	write("etc/passwd", "someone:x:4294967:4294967::/:/bin/sh\n")
	write("d/sub/a.txt", "abc")
	write("d/sub/deep/b.txt", "12345")
	write("d/top.txt", "x")
	os.Symlink("nowhere", filepath.Join(root, "d/broken"))
	os.Symlink("sub", filepath.Join(root, "d/linked"))

	s := &Server{}
	items := map[string]map[string]any{}
	for _, x := range hostGet(t, s.handleHostList, "/?path=/d", 200)["items"].([]any) {
		m := x.(map[string]any)
		items[m["name"].(string)] = m
	}
	if items["sub"]["items"] != 2.0 {
		t.Errorf("sub should have 2 items: %v", items["sub"])
	}
	if items["top.txt"]["mode"] != "-rw-r-----" || items["top.txt"]["owner"] == nil {
		t.Errorf("missing mode/owner: %v", items["top.txt"])
	}
	if items["broken"]["broken"] != true || items["linked"]["link"] != "sub" || items["linked"]["dir"] != true {
		t.Errorf("symlinks: %v %v", items["broken"], items["linked"])
	}

	u := hostGet(t, s.handleHostUsage, "/?path=/d", 200)["items"].(map[string]any)
	sub := u["sub"].(map[string]any)
	if len(u) != 1 || sub["size"] != 8.0 || sub["files"] != 2.0 || sub["folders"] != 1.0 {
		t.Errorf("usage: %v", u)
	}
	ctx, cancel := context.WithCancel(context.Background())
	cancel()
	if !dirUsage(ctx, filepath.Join(root, "d")).Partial {
		t.Error("a cancelled walk must be marked partial")
	}

	if h := hostGet(t, s.handleHostHash, "/?path=/d/sub/a.txt", 200)["sha256"]; h != "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad" {
		t.Errorf("hash: %v", h)
	}
	hostGet(t, s.handleHostHash, "/?path=/d/sub", 400)
	hostGet(t, s.handleHostHash, "/?path=/../../nope", 404)

	// Properties must not change the folder it describes
	old := time.Unix(1_600_000_000, 0)
	dir := filepath.Join(root, "d/sub")
	os.Chtimes(dir, old, old)
	if hostGet(t, s.handleHostInfo, "/?path=/d/sub", 200)["writable"] != true {
		t.Error("folder should be writable")
	}
	if fi, _ := os.Stat(dir); !fi.ModTime().Equal(old) {
		t.Error("info changed the folder's modified time")
	}
}
