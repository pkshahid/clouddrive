package main

// Google Drive-style integration API: every user can mint API keys with
// scopes (read / write / delete). Keys authenticate the /api/v1/*
// endpoints via "Authorization: Bearer cdk_…" or "X-Api-Key: cdk_…".
// A key acts as its owner — the normal AccessFor permission checks still
// apply per file — but is additionally bounded by its scopes, so a
// read-only key can never write even if the user could.

import (
	"encoding/json"
	"io"
	"mime"
	"net/http"
	"path/filepath"
	"strconv"
	"strings"
	"time"
)

var apiScopes = map[string]bool{"read": true, "write": true, "delete": true}

func hasScope(k *APIKey, need string) bool {
	for _, s := range strings.Split(k.Scopes, ",") {
		if strings.TrimSpace(s) == need {
			return true
		}
	}
	return false
}

// normScopes validates & normalizes a comma-separated scope list.
func normScopes(raw string) (string, bool) {
	var ok []string
	for _, s := range strings.Split(raw, ",") {
		s = strings.TrimSpace(strings.ToLower(s))
		if s == "" {
			continue
		}
		if !apiScopes[s] {
			return "", false
		}
		ok = append(ok, s)
	}
	if len(ok) == 0 {
		return "", false
	}
	return strings.Join(ok, ","), true
}

// failed API-key lookups per address
var apiKeyFailLimiter = newRateLimiter(30, 10*time.Minute)

// requireAPI authenticates a request with an API key and enforces `need`
// scope, then runs `next` with the key's owner in the request context.
func (s *Server) requireAPI(need string, next http.HandlerFunc) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		tok := ""
		if h := r.Header.Get("Authorization"); strings.HasPrefix(h, "Bearer ") {
			tok = strings.TrimSpace(h[7:])
		}
		if tok == "" {
			tok = strings.TrimSpace(r.Header.Get("X-Api-Key"))
		}
		if tok == "" {
			writeErr(w, 401, "missing api key")
			return
		}
		k, err := s.store.LookupAPIKey(tok)
		if err != nil {
			// only bad keys count, so a valid key is never locked out by a
			// misconfigured client sharing its address
			if ok, wait := apiKeyFailLimiter.take(clientIP(r)); !ok {
				writeRateLimited(w, wait)
				return
			}
			writeErr(w, 401, "invalid api key")
			return
		}
		if k.Revoked {
			writeErr(w, 403, "api key revoked")
			return
		}
		if !hasScope(k, need) {
			writeErr(w, 403, `api key lacks "`+need+`" scope`)
			return
		}
		u, err := s.store.GetUser(k.OwnerID)
		if err != nil || u.Status != "active" {
			writeErr(w, 403, "account is not active")
			return
		}
		if u.Role != "developer" && u.Role != "admin" {
			writeErr(w, 403, "api keys require the developer role")
			return
		}
		next(w, r.WithContext(withUser(r, u)))
	}
}

// GET /api/v1/me — who this key belongs to + what it can do
func (s *Server) handleAPIMe(w http.ResponseWriter, r *http.Request) {
	u := userFrom(r)
	writeJSON(w, 200, map[string]any{"user": u})
}

// POST /api/v1/files/upload — multipart upload (same as the UI) or raw body:
//
//	curl -T file.zip -H "Authorization: Bearer cdk_…" \
//	     "/api/v1/files/upload?name=file.zip&parent=<folderId>"
func (s *Server) handleAPIUpload(w http.ResponseWriter, r *http.Request) {
	u := userFrom(r)
	if ct := r.Header.Get("Content-Type"); strings.HasPrefix(ct, "multipart/") {
		s.handleUpload(w, r)
		return
	}
	r.Body = http.MaxBytesReader(w, r.Body, maxUploadBytes)
	name := filepath.Base(strings.TrimSpace(r.URL.Query().Get("name")))
	if name == "" || name == "." || name == "/" {
		name = "upload"
	}
	var parentID *int64
	ownerID := u.ID
	if ps := r.URL.Query().Get("parent"); ps != "" {
		pid, err := strconv.ParseInt(ps, 10, 64)
		if err != nil {
			writeErr(w, 400, "bad parent")
			return
		}
		parent, err := s.store.GetFile(pid)
		if err != nil || !parent.IsFolder {
			writeErr(w, 404, "parent folder not found")
			return
		}
		perm, _ := s.store.AccessFor(pid, u)
		if perm != "owner" && perm != "editor" {
			writeErr(w, 403, "no write access to this folder")
			return
		}
		parentID = &pid
		ownerID = parent.OwnerID
	}
	ex, err := s.store.FindChild(ownerID, parentID, name)
	if err == nil && ex != nil {
		if ow := r.URL.Query().Get("overwrite"); ow != "1" && ow != "true" {
			writeConflict(w, ex)
			return
		}
	}
	mimeType := r.Header.Get("Content-Type")
	if mimeType == "" || mimeType == "application/octet-stream" {
		if mt := mime.TypeByExtension(strings.ToLower(filepath.Ext(name))); mt != "" {
			mimeType = mt
		}
	}
	body := &readErrTracker{r: r.Body}
	storageName, size, err := s.store.WriteBlob(body, r.ContentLength)
	if err != nil {
		if body.err != nil {
			writeErr(w, 400, "upload failed")
		} else {
			writeBlobErr(w, err)
		}
		return
	}
	if ex != nil {
		s.store.DeleteFile(ex.ID) // replace the existing sibling
	}
	f, err := s.store.CreateFile(ownerID, parentID, name, mimeType, size, storageName)
	if err != nil {
		s.store.RemoveBlob(storageName)
		writeErr(w, 500, "failed")
		return
	}
	writeJSON(w, 200, map[string]any{"items": []FileItem{*f}})
}

// ---------- key management (session auth) ----------

// GET /api/keys — my keys + the v1 endpoint base
func (s *Server) handleListMyAPIKeys(w http.ResponseWriter, r *http.Request) {
	u := userFrom(r)
	items, err := s.store.ListAPIKeys(u.ID)
	if err != nil {
		writeErr(w, 500, "failed")
		return
	}
	writeJSON(w, 200, map[string]any{
		"items":    items,
		"endpoint": s.baseURL(r) + "/api/v1",
	})
}

// POST /api/keys {name, scopes:"read,write,delete"} → returns the key once
func (s *Server) handleCreateAPIKey(w http.ResponseWriter, r *http.Request) {
	u := userFrom(r)
	var in struct {
		Name   string `json:"name"`
		Scopes string `json:"scopes"`
	}
	if err := json.NewDecoder(r.Body).Decode(&in); err != nil {
		writeErr(w, 400, "bad request")
		return
	}
	scopes, ok := normScopes(in.Scopes)
	if !ok {
		writeErr(w, 400, "pick at least one of: read, write, delete")
		return
	}
	plain, k, err := s.store.CreateAPIKey(u.ID, strings.TrimSpace(in.Name), scopes)
	if err != nil {
		writeErr(w, 500, "failed")
		return
	}
	writeJSON(w, 200, map[string]any{"key": plain, "item": k})
}

// PATCH /api/keys/{id} {name?, scopes?, revoked?} — owner or admin
func (s *Server) handleUpdateAPIKey(w http.ResponseWriter, r *http.Request) {
	u := userFrom(r)
	id, _ := strconv.ParseInt(r.PathValue("id"), 10, 64)
	k, err := s.store.GetAPIKey(id)
	if err != nil {
		writeErr(w, 404, "not found")
		return
	}
	if k.OwnerID != u.ID && u.Role != "admin" {
		writeErr(w, 403, "no access")
		return
	}
	var in struct {
		Name    *string `json:"name"`
		Scopes  *string `json:"scopes"`
		Revoked *bool   `json:"revoked"`
	}
	if err := json.NewDecoder(r.Body).Decode(&in); err != nil {
		writeErr(w, 400, "bad request")
		return
	}
	name, scopes, revoked := k.Name, k.Scopes, k.Revoked
	if in.Name != nil {
		name = strings.TrimSpace(*in.Name)
	}
	if in.Scopes != nil {
		var ok bool
		if scopes, ok = normScopes(*in.Scopes); !ok {
			writeErr(w, 400, "invalid scopes")
			return
		}
	}
	if in.Revoked != nil {
		revoked = *in.Revoked
	}
	if err := s.store.UpdateAPIKey(id, name, scopes, revoked); err != nil {
		writeErr(w, 500, "failed")
		return
	}
	k, _ = s.store.GetAPIKey(id)
	writeJSON(w, 200, map[string]any{"item": k})
}

// DELETE /api/keys/{id} — owner or admin
func (s *Server) handleDeleteAPIKey(w http.ResponseWriter, r *http.Request) {
	u := userFrom(r)
	id, _ := strconv.ParseInt(r.PathValue("id"), 10, 64)
	k, err := s.store.GetAPIKey(id)
	if err != nil {
		writeErr(w, 404, "not found")
		return
	}
	if k.OwnerID != u.ID && u.Role != "admin" {
		writeErr(w, 403, "no access")
		return
	}
	if err := s.store.DeleteAPIKey(id); err != nil {
		writeErr(w, 500, "failed")
		return
	}
	writeJSON(w, 200, map[string]bool{"ok": true})
}

// GET /api/admin/keys — all users' keys (admin oversight)
func (s *Server) handleAdminAPIKeys(w http.ResponseWriter, r *http.Request) {
	items, err := s.store.ListAllAPIKeys()
	if err != nil {
		writeErr(w, 500, "failed")
		return
	}
	writeJSON(w, 200, map[string]any{"items": items})
}

// readErrTracker remembers a client-side read failure, to tell a broken
// upload from a storage problem.
type readErrTracker struct {
	r   io.Reader
	err error
}

func (t *readErrTracker) Read(p []byte) (int, error) {
	n, err := t.r.Read(p)
	if err != nil && err != io.EOF {
		t.err = err
	}
	return n, err
}
