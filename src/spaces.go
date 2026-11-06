package main

import (
	"encoding/json"
	"net/http"
	"strconv"
	"time"

	"golang.org/x/crypto/bcrypt"
)

// GET /api/spaces — all shared spaces (folders shared with everyone)
func (s *Server) handleListSpaces(w http.ResponseWriter, r *http.Request) {
	u := userFrom(r)
	items, err := s.store.ListSpaces(u)
	if err != nil {
		writeErr(w, 500, "failed")
		return
	}
	for i := range items {
		items[i].SharedCount = s.store.CountShares(items[i].ID)
		items[i].LinkCount = s.store.CountLinks(items[i].ID)
	}
	writeJSON(w, 200, map[string]any{"items": items})
}

// POST /api/spaces {name, permission, password?} — create a space open to everyone
func (s *Server) handleCreateSpace(w http.ResponseWriter, r *http.Request) {
	u := userFrom(r)
	var in struct {
		Name       string `json:"name"`
		Permission string `json:"permission"`
		Password   string `json:"password"`
	}
	if err := json.NewDecoder(r.Body).Decode(&in); err != nil {
		writeErr(w, 400, "bad request")
		return
	}
	f, err := s.store.CreateSpace(u.ID, in.Name, in.Permission, in.Password)
	if err != nil {
		writeErr(w, 400, err.Error())
		return
	}
	writeJSON(w, 200, map[string]any{"file": f})
}

// unlock attempt rate limit: 20 tries per IP+space per hour
var unlockLimiter = newRateLimiter(20, time.Hour)

// POST /api/spaces/{id}/unlock {password} — verify the space password and
// record the unlock so AccessFor grants the share permission afterwards.
func (s *Server) handleUnlockSpace(w http.ResponseWriter, r *http.Request) {
	u := userFrom(r)
	id, _ := strconv.ParseInt(r.PathValue("id"), 10, 64)
	if !unlockLimiter.allow(clientIP(r) + "|" + r.PathValue("id")) {
		writeErr(w, 429, "too many attempts, try later")
		return
	}
	hash, protected, err := s.store.SpacePasswordHash(id)
	if err != nil {
		writeErr(w, 404, "space not found")
		return
	}
	if !protected {
		writeJSON(w, 200, map[string]bool{"ok": true})
		return
	}
	var in struct {
		Password string `json:"password"`
	}
	if err := json.NewDecoder(r.Body).Decode(&in); err != nil {
		writeErr(w, 400, "bad request")
		return
	}
	if bcrypt.CompareHashAndPassword([]byte(hash), []byte(in.Password)) != nil {
		writeErr(w, 403, "incorrect password")
		return
	}
	if err := s.store.UnlockSpace(id, u.ID); err != nil {
		writeErr(w, 500, "failed")
		return
	}
	writeJSON(w, 200, map[string]bool{"ok": true})
}
