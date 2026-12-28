package main

import (
	"encoding/json"
	"log"
	"net/http"
	"regexp"
	"strings"
	"time"
)

const sessionCookie = "clouddrive_session"

type ctxKey string

const userKey ctxKey = "user"

func writeJSON(w http.ResponseWriter, status int, v any) {
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(status)
	json.NewEncoder(w).Encode(v)
}

func writeErr(w http.ResponseWriter, status int, msg string) {
	writeJSON(w, status, map[string]string{"error": msg})
}

func (s *Server) currentUser(r *http.Request) *User {
	c, err := r.Cookie(sessionCookie)
	if err != nil || c.Value == "" {
		return nil
	}
	u, err := s.store.SessionUser(c.Value)
	if err != nil || u.Status != "active" {
		return nil
	}
	return u
}

func (s *Server) requireAuth(next http.HandlerFunc) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		u := s.currentUser(r)
		if u == nil {
			writeErr(w, http.StatusUnauthorized, "not authenticated")
			return
		}
		next(w, r.WithContext(withUser(r, u)))
	}
}

// requireDeveloper gates developer-only features (CDN, API keys/integrations,
// video embeds). Admins pass too — they're the superuser.
func (s *Server) requireDeveloper(next http.HandlerFunc) http.HandlerFunc {
	return s.requireAuth(func(w http.ResponseWriter, r *http.Request) {
		u := userFrom(r)
		if u.Role != "developer" && u.Role != "admin" {
			writeErr(w, http.StatusForbidden, "developer role required")
			return
		}
		next(w, r)
	})
}

func (s *Server) requireAdmin(next http.HandlerFunc) http.HandlerFunc {
	return s.requireAuth(func(w http.ResponseWriter, r *http.Request) {
		u := userFrom(r)
		if u.Role != "admin" {
			writeErr(w, http.StatusForbidden, "admin only")
			return
		}
		next(w, r)
	})
}

// login brute-force guards; only failed attempts count. The account+address
// limit trips first, so someone hammering an account locks out themselves and
// not its owner; the account-wide cap slows attacks spread over many
// addresses, and the per-address cap slows password spraying.
var (
	loginPairLimiter = newRateLimiter(5, 15*time.Minute)
	loginIPLimiter   = newRateLimiter(20, 15*time.Minute)
	loginUsrLimiter  = newRateLimiter(50, 15*time.Minute)
)

func (s *Server) handleLogin(w http.ResponseWriter, r *http.Request) {
	var in struct {
		Username string `json:"username"`
		Password string `json:"password"`
	}
	if err := json.NewDecoder(r.Body).Decode(&in); err != nil {
		writeErr(w, 400, "bad request")
		return
	}
	ip, user := clientIP(r), strings.ToLower(in.Username)
	if len(user) > 128 {
		user = user[:128]
	}
	// hits are recorded before the (slow) password check so parallel
	// requests can't slip past the limit, and refunded on success
	type guard struct {
		rl  *rateLimiter
		key string
	}
	guards := []guard{{loginPairLimiter, ip + "|" + user}, {loginIPLimiter, ip}, {loginUsrLimiter, user}}
	for i, g := range guards {
		if ok, wait := g.rl.take(g.key); !ok {
			for _, p := range guards[:i] {
				p.rl.refund(p.key)
			}
			log.Printf("auth: login rate limit hit for %q from %s", user, ip)
			writeRateLimited(w, wait)
			return
		}
	}
	u, err := s.store.CheckPassword(in.Username, in.Password)
	if err != nil {
		writeErr(w, 401, "invalid username or password")
		return
	}
	loginPairLimiter.reset(guards[0].key)
	loginIPLimiter.refund(ip)
	loginUsrLimiter.refund(user)
	if u.Status == "pending" {
		writeErr(w, 403, "your account is pending approval by an administrator")
		return
	}
	if err := s.setSessionCookie(w, r, u); err != nil {
		writeErr(w, 500, "session error")
		return
	}
	writeJSON(w, 200, map[string]any{"user": u})
}

// setSessionCookie creates a session for the user and sets the cookie.
// Secure is set whenever the request arrived over TLS (direct or via a
// proxy forwarding X-Forwarded-Proto) so plain-HTTP dev still works.
func (s *Server) setSessionCookie(w http.ResponseWriter, r *http.Request, u *User) error {
	token, err := s.store.CreateSession(u.ID)
	if err != nil {
		return err
	}
	http.SetCookie(w, &http.Cookie{
		Name:     sessionCookie,
		Value:    token,
		Path:     "/",
		HttpOnly: true,
		Secure:   isSecureReq(r),
		SameSite: http.SameSiteLaxMode,
		MaxAge:   7 * 24 * 3600,
	})
	return nil
}

// registration rate limit: max 10 sign-ups per IP per hour.
var registerLimiter = newRateLimiter(10, time.Hour)

var regUserRe = regexp.MustCompile(`^[a-z0-9_.-]{2,32}$`)

// GET /api/config — public flags the login page needs
func (s *Server) handleConfig(w http.ResponseWriter, r *http.Request) {
	writeJSON(w, 200, map[string]bool{"registration": s.store.RegistrationEnabled()})
}

// POST /api/register — public self-service sign-up (creates a regular user)
func (s *Server) handleRegister(w http.ResponseWriter, r *http.Request) {
	if !s.store.RegistrationEnabled() {
		writeErr(w, 403, "registration is disabled")
		return
	}
	if ok, wait := registerLimiter.take(clientIP(r)); !ok {
		writeRateLimited(w, wait)
		return
	}
	var in struct {
		Username    string `json:"username"`
		Password    string `json:"password"`
		DisplayName string `json:"display_name"`
	}
	if err := json.NewDecoder(r.Body).Decode(&in); err != nil {
		writeErr(w, 400, "bad request")
		return
	}
	in.Username = strings.ToLower(strings.TrimSpace(in.Username))
	if !regUserRe.MatchString(in.Username) {
		writeErr(w, 400, "username must be 2–32 chars of a-z 0-9 _ . -")
		return
	}
	if len(in.Password) < 6 {
		writeErr(w, 400, "password must be at least 6 characters")
		return
	}
	// self-registered accounts stay pending until an admin approves
	u, err := s.store.CreateUser(in.Username, in.Password, strings.TrimSpace(in.DisplayName), "user", "pending")
	if err != nil {
		writeErr(w, 400, err.Error())
		return
	}
	writeJSON(w, 200, map[string]any{"user": u, "pending": true})
}

func (s *Server) handleLogout(w http.ResponseWriter, r *http.Request) {
	if c, err := r.Cookie(sessionCookie); err == nil {
		s.store.DeleteSession(c.Value)
	}
	http.SetCookie(w, &http.Cookie{Name: sessionCookie, Value: "", Path: "/", MaxAge: -1})
	writeJSON(w, 200, map[string]bool{"ok": true})
}

func (s *Server) handleMe(w http.ResponseWriter, r *http.Request) {
	u := s.currentUser(r)
	if u == nil {
		writeErr(w, 401, "not authenticated")
		return
	}
	writeJSON(w, 200, map[string]any{"user": u})
}
