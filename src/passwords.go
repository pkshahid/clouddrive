package main

import (
	"crypto/sha256"
	"database/sql"
	"encoding/hex"
	"encoding/json"
	"errors"
	"net/http"
	"strconv"
	"strings"
	"time"

	"golang.org/x/crypto/bcrypt"
)

// Password self-service. The app sends no email, so "forgot password" flags
// the account for the admins, who hand the user a one-time reset link
// (/#/reset/<token> — the token sits in the fragment so it never reaches
// server or proxy logs). Only the token's sha256 is stored.

const resetLinkTTL = 24 * time.Hour

var errResetToken = errors.New("this reset link is invalid or has expired — ask an administrator for a new one")

var (
	resetRequestLimiter = newRateLimiter(5, time.Hour)       // per IP
	resetUseLimiter     = newRateLimiter(30, time.Hour)      // per IP
	changePwLimiter     = newRateLimiter(10, 10*time.Minute) // per user
)

func hashResetToken(t string) string {
	h := sha256.Sum256([]byte(t))
	return hex.EncodeToString(h[:])
}

func hashPassword(pw string) (string, error) {
	if len(pw) < 6 {
		return "", errors.New("password must be at least 6 characters")
	}
	if len(pw) > 72 {
		return "", errors.New("password must be at most 72 bytes")
	}
	h, err := bcrypt.GenerateFromPassword([]byte(pw), bcrypt.DefaultCost)
	return string(h), err
}

// ---------- store ----------

// SetPassword replaces a user's password, voids outstanding reset links and
// requests, and signs out every session except keepSession ("" = all).
func (s *Store) SetPassword(userID int64, password, keepSession string) error {
	hash, err := hashPassword(password)
	if err != nil {
		return err
	}
	tx, err := s.db.Begin()
	if err != nil {
		return err
	}
	defer tx.Rollback()
	if err := applyPassword(tx, userID, hash, keepSession); err != nil {
		return err
	}
	return tx.Commit()
}

func applyPassword(tx *sql.Tx, userID int64, hash, keepSession string) error {
	if _, err := tx.Exec(`UPDATE users SET password_hash=$1, reset_requested_at=NULL WHERE id=$2`, hash, userID); err != nil {
		return err
	}
	if _, err := tx.Exec(`DELETE FROM password_resets WHERE user_id=$1`, userID); err != nil {
		return err
	}
	_, err := tx.Exec(`DELETE FROM sessions WHERE user_id=$1 AND token<>$2`, userID, keepSession)
	return err
}

// RequestPasswordReset flags an active account; unknown names are a no-op.
func (s *Store) RequestPasswordReset(username string) error {
	_, err := s.db.Exec(`UPDATE users SET reset_requested_at=now() WHERE username=$1 AND status='active'`,
		strings.ToLower(strings.TrimSpace(username)))
	return err
}

func (s *Store) DismissPasswordReset(userID int64) error {
	_, err := s.db.Exec(`UPDATE users SET reset_requested_at=NULL WHERE id=$1`, userID)
	return err
}

// CreateResetToken issues a one-time token, replacing any earlier one.
func (s *Store) CreateResetToken(userID int64) (string, time.Time, error) {
	token, exp := randToken(32), time.Now().Add(resetLinkTTL)
	_, err := s.db.Exec(`INSERT INTO password_resets (user_id, token_hash, expires_at) VALUES ($1,$2,$3)
		ON CONFLICT (user_id) DO UPDATE SET token_hash=excluded.token_hash, expires_at=excluded.expires_at`,
		userID, hashResetToken(token), exp)
	return token, exp, err
}

func (s *Store) ResetTokenUser(token string) (*User, error) {
	var id int64
	if err := s.db.QueryRow(`SELECT user_id FROM password_resets WHERE token_hash=$1 AND expires_at>now()`,
		hashResetToken(token)).Scan(&id); err != nil {
		return nil, errResetToken
	}
	return s.GetUser(id)
}

// UseResetToken consumes the token and sets the password atomically, so a
// link can never be redeemed twice.
func (s *Store) UseResetToken(token, password string) error {
	hash, err := hashPassword(password)
	if err != nil {
		return err
	}
	tx, err := s.db.Begin()
	if err != nil {
		return err
	}
	defer tx.Rollback()
	var id int64
	if err := tx.QueryRow(`DELETE FROM password_resets WHERE token_hash=$1 AND expires_at>now() RETURNING user_id`,
		hashResetToken(token)).Scan(&id); err != nil {
		return errResetToken
	}
	if err := applyPassword(tx, id, hash, ""); err != nil {
		return err
	}
	return tx.Commit()
}

// ---------- handlers ----------

func sessionToken(r *http.Request) string {
	if c, err := r.Cookie(sessionCookie); err == nil {
		return c.Value
	}
	return ""
}

// POST /api/me/password {current_password, new_password}
func (s *Server) handleChangePassword(w http.ResponseWriter, r *http.Request) {
	u := userFrom(r)
	if ok, wait := changePwLimiter.take(strconv.FormatInt(u.ID, 10)); !ok {
		writeRateLimited(w, wait)
		return
	}
	var in struct {
		Current string `json:"current_password"`
		New     string `json:"new_password"`
	}
	if err := json.NewDecoder(r.Body).Decode(&in); err != nil {
		writeErr(w, 400, "bad request")
		return
	}
	// 403, not 401: the session itself is fine
	if _, err := s.store.CheckPassword(u.Username, in.Current); err != nil {
		writeErr(w, 403, "current password is incorrect")
		return
	}
	if err := s.store.SetPassword(u.ID, in.New, sessionToken(r)); err != nil {
		writeErr(w, 400, err.Error())
		return
	}
	writeJSON(w, 200, map[string]bool{"ok": true})
}

// POST /api/password-reset/request {username} — public. Answers identically
// whether or not the account exists.
func (s *Server) handleResetRequest(w http.ResponseWriter, r *http.Request) {
	if ok, wait := resetRequestLimiter.take(clientIP(r)); !ok {
		writeRateLimited(w, wait)
		return
	}
	var in struct {
		Username string `json:"username"`
	}
	if err := json.NewDecoder(r.Body).Decode(&in); err != nil || strings.TrimSpace(in.Username) == "" {
		writeErr(w, 400, "username required")
		return
	}
	if err := s.store.RequestPasswordReset(in.Username); err != nil {
		writeErr(w, 500, "failed")
		return
	}
	writeJSON(w, 200, map[string]bool{"ok": true})
}

// POST /api/password-reset {token, password?} — public. Without a password it
// only validates the link; with one it redeems it.
func (s *Server) handleResetPassword(w http.ResponseWriter, r *http.Request) {
	if ok, wait := resetUseLimiter.take(clientIP(r)); !ok {
		writeRateLimited(w, wait)
		return
	}
	var in struct {
		Token    string `json:"token"`
		Password string `json:"password"`
	}
	if err := json.NewDecoder(r.Body).Decode(&in); err != nil {
		writeErr(w, 400, "bad request")
		return
	}
	u, err := s.store.ResetTokenUser(in.Token)
	if err != nil {
		writeErr(w, 400, errResetToken.Error())
		return
	}
	if in.Password != "" {
		if err := s.store.UseResetToken(in.Token, in.Password); err != nil {
			writeErr(w, 400, err.Error())
			return
		}
	}
	writeJSON(w, 200, map[string]any{"ok": true, "username": u.Username})
}

// POST /api/admin/users/{id}/reset-link — returns the token once
func (s *Server) handleCreateResetLink(w http.ResponseWriter, r *http.Request) {
	id, _ := strconv.ParseInt(r.PathValue("id"), 10, 64)
	if _, err := s.store.GetUser(id); err != nil {
		writeErr(w, 404, "user not found")
		return
	}
	token, exp, err := s.store.CreateResetToken(id)
	if err != nil {
		writeErr(w, 500, "failed")
		return
	}
	writeJSON(w, 200, map[string]any{"token": token, "expires_at": exp})
}

// DELETE /api/admin/users/{id}/reset-request — dismiss a pending request
func (s *Server) handleDismissReset(w http.ResponseWriter, r *http.Request) {
	id, _ := strconv.ParseInt(r.PathValue("id"), 10, 64)
	if err := s.store.DismissPasswordReset(id); err != nil {
		writeErr(w, 500, "failed")
		return
	}
	writeJSON(w, 200, map[string]bool{"ok": true})
}
