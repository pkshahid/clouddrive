package main

import (
	"encoding/json"
	"net/http"
	"strconv"
	"strings"
)

// GET /api/admin/users
func (s *Server) handleListUsers(w http.ResponseWriter, r *http.Request) {
	users, err := s.store.ListUsers()
	if err != nil {
		writeErr(w, 500, "failed")
		return
	}
	writeJSON(w, 200, map[string]any{"items": users})
}

// POST /api/admin/users {username, password, display_name, role}
func (s *Server) handleCreateUser(w http.ResponseWriter, r *http.Request) {
	var in struct {
		Username    string `json:"username"`
		Password    string `json:"password"`
		DisplayName string `json:"display_name"`
		Role        string `json:"role"`
	}
	if err := json.NewDecoder(r.Body).Decode(&in); err != nil {
		writeErr(w, 400, "bad request")
		return
	}
	u, err := s.store.CreateUser(in.Username, in.Password, in.DisplayName, in.Role, "active")
	if err != nil {
		writeErr(w, 400, err.Error())
		return
	}
	writeJSON(w, 200, map[string]any{"user": u})
}

// PATCH /api/admin/users/{id} {role?, password?, display_name?, status?}
func (s *Server) handleUpdateUser(w http.ResponseWriter, r *http.Request) {
	id, _ := strconv.ParseInt(r.PathValue("id"), 10, 64)
	var in struct {
		Role        string `json:"role"`
		Password    string `json:"password"`
		DisplayName string `json:"display_name"`
		Status      string `json:"status"`
	}
	if err := json.NewDecoder(r.Body).Decode(&in); err != nil {
		writeErr(w, 400, "bad request")
		return
	}
	if in.Status != "" {
		if err := s.store.SetUserStatus(id, in.Status); err != nil {
			writeErr(w, 400, err.Error())
			return
		}
	}
	if err := s.store.UpdateUser(id, in.Role, in.DisplayName); err != nil {
		writeErr(w, 400, err.Error())
		return
	}
	if in.Password != "" {
		// signs the user out everywhere (an admin resetting their own
		// password keeps the current session)
		if err := s.store.SetPassword(id, in.Password, sessionToken(r)); err != nil {
			writeErr(w, 400, err.Error())
			return
		}
	}
	u, err := s.store.GetUser(id)
	if err != nil {
		writeErr(w, 404, "user not found")
		return
	}
	writeJSON(w, 200, map[string]any{"user": u})
}

// DELETE /api/admin/users/{id}
func (s *Server) handleDeleteUser(w http.ResponseWriter, r *http.Request) {
	u := userFrom(r)
	id, _ := strconv.ParseInt(r.PathValue("id"), 10, 64)
	if id == u.ID {
		writeErr(w, 400, "cannot delete your own account")
		return
	}
	target, err := s.store.GetUser(id)
	if err != nil {
		writeErr(w, 404, "user not found")
		return
	}
	if target.Role == "admin" {
		var admins int
		if users, err := s.store.ListUsers(); err == nil {
			for _, x := range users {
				if x.Role == "admin" {
					admins++
				}
			}
		}
		if admins <= 1 {
			writeErr(w, 400, "cannot delete the last admin")
			return
		}
	}
	if err := s.store.DeleteUser(id); err != nil {
		writeErr(w, 500, "failed")
		return
	}
	writeJSON(w, 200, map[string]bool{"ok": true})
}

// GET /api/admin/users/{id}/files?parent=<folder>&q=<search>
// Lets an admin browse/manage another user's file tree (view, rename, move,
// delete, share, upload — uploads land owned by that user).
func (s *Server) handleAdminUserFiles(w http.ResponseWriter, r *http.Request) {
	uid, _ := strconv.ParseInt(r.PathValue("id"), 10, 64)
	target, err := s.store.GetUser(uid)
	if err != nil {
		writeErr(w, 404, "user not found")
		return
	}
	annotate := func(items []FileItem) {
		for i := range items {
			items[i].Permission = "owner" // admin acts as owner
			items[i].SharedCount = s.store.CountShares(items[i].ID)
			items[i].LinkCount = s.store.CountLinks(items[i].ID)
			items[i].OwnerName = target.Username
		}
	}
	if q := strings.TrimSpace(r.URL.Query().Get("q")); q != "" {
		items, err := s.store.SearchFiles(uid, q)
		if err != nil {
			writeErr(w, 500, "search failed")
			return
		}
		annotate(items)
		writeJSON(w, 200, map[string]any{"items": items, "search": q, "permission": "owner"})
		return
	}
	parentStr := r.URL.Query().Get("parent")
	if parentStr == "" {
		items, err := s.store.ListChildren(uid, nil)
		if err != nil {
			writeErr(w, 500, "list failed")
			return
		}
		annotate(items)
		writeJSON(w, 200, map[string]any{"items": items, "breadcrumb": []any{}, "permission": "owner"})
		return
	}
	pid, err := strconv.ParseInt(parentStr, 10, 64)
	if err != nil {
		writeErr(w, 400, "bad parent")
		return
	}
	parent, err := s.store.GetFile(pid)
	if err != nil || !parent.IsFolder || parent.OwnerID != uid {
		writeErr(w, 404, "folder not found")
		return
	}
	items, err := s.store.ListChildren(uid, &pid)
	if err != nil {
		writeErr(w, 500, "list failed")
		return
	}
	annotate(items)
	crumbs, _ := s.store.Breadcrumb(pid)
	writeJSON(w, 200, map[string]any{"items": items, "breadcrumb": crumbs, "permission": "owner"})
}

// GET /api/admin/settings — global feature flags
func (s *Server) handleAdminSettings(w http.ResponseWriter, r *http.Request) {
	writeJSON(w, 200, map[string]any{
		"registration_enabled": s.store.RegistrationEnabled(),
		"download_limit":       s.store.DownloadLimit(),
		"site_host":            s.store.SiteHost(),
	})
}

// PUT /api/admin/settings {registration_enabled?, download_limit?, site_host?}
func (s *Server) handleUpdateSettings(w http.ResponseWriter, r *http.Request) {
	var in struct {
		RegistrationEnabled *bool   `json:"registration_enabled"`
		DownloadLimit       *int    `json:"download_limit"`
		SiteHost            *string `json:"site_host"`
	}
	if err := json.NewDecoder(r.Body).Decode(&in); err != nil {
		writeErr(w, 400, "bad request")
		return
	}
	if in.RegistrationEnabled != nil {
		if err := s.store.SetRegistrationEnabled(*in.RegistrationEnabled); err != nil {
			writeErr(w, 500, "failed")
			return
		}
	}
	if in.DownloadLimit != nil {
		if err := s.store.SetDownloadLimit(*in.DownloadLimit); err != nil {
			writeErr(w, 500, "failed")
			return
		}
	}
	if in.SiteHost != nil {
		v := strings.TrimSpace(*in.SiteHost)
		if len(v) > 255 || strings.ContainsAny(v, " \t\r\n'\"") {
			writeErr(w, 400, "invalid site host")
			return
		}
		if err := s.store.SetSiteHost(v); err != nil {
			writeErr(w, 500, "failed")
			return
		}
	}
	writeJSON(w, 200, map[string]any{
		"registration_enabled": s.store.RegistrationEnabled(),
		"download_limit":       s.store.DownloadLimit(),
		"site_host":            s.store.SiteHost(),
	})
}

// GET /api/admin/stats
func (s *Server) handleStats(w http.ResponseWriter, r *http.Request) {
	st, err := s.store.Stats()
	if err != nil {
		writeErr(w, 500, "failed")
		return
	}
	writeJSON(w, 200, st)
}
