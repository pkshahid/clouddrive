package main

import (
	"encoding/json"
	"net/http"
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

// POST /api/spaces {name, permission} — create a space open to everyone
func (s *Server) handleCreateSpace(w http.ResponseWriter, r *http.Request) {
	u := userFrom(r)
	var in struct {
		Name       string `json:"name"`
		Permission string `json:"permission"`
	}
	if err := json.NewDecoder(r.Body).Decode(&in); err != nil {
		writeErr(w, 400, "bad request")
		return
	}
	f, err := s.store.CreateSpace(u.ID, in.Name, in.Permission)
	if err != nil {
		writeErr(w, 400, err.Error())
		return
	}
	writeJSON(w, 200, map[string]any{"file": f})
}
