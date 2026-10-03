package main

import (
	"bytes"
	"encoding/json"
	"fmt"
	"io"
	"log"
	"net/http"
	"os"
	"os/exec"
	"path/filepath"
	"strconv"
	"strings"
	"sync"
	"time"
)

// Video streaming: browser-native containers are served directly with HTTP
// range support (ServeContent). Everything else (mkv, avi, wmv, flv, ts, …)
// is piped through ffmpeg into a fragmented MP4 — remuxed when the codecs are
// already web-compatible, transcoded to H.264/AAC otherwise — so any device
// can play it in a <video> tag without downloading the file.
// A piped stream can't range-seek; the client seeks past the buffer by
// reloading with ?start=<seconds> (an ffmpeg -ss input seek).

var nativeVideoExts = map[string]bool{
	".mp4": true, ".m4v": true, ".mov": true,
	".webm": true, ".ogv": true, ".ogg": true,
}

var (
	ffmpegOnce sync.Once
	ffmpegPath string
)

func ffmpegAvailable() string {
	ffmpegOnce.Do(func() {
		if p, err := exec.LookPath("ffmpeg"); err == nil {
			ffmpegPath = p
		}
	})
	return ffmpegPath
}

// streamSem caps concurrent ffmpeg processes so transcodes can't melt the box.
var streamSem = make(chan struct{}, 4)

// streamCacheDir is where a completed ffmpeg pipe is persisted. Once a file
// has been transcoded/remuxed once, the cached fMP4 is served with normal
// HTTP ranges — instant start, real seeking, no re-encode.
func (s *Server) streamCacheDir() string {
	return filepath.Join(s.store.dataDir, "streamcache")
}

// purgeStreamCache drops cached transcodes for a file (called on delete and
// when the stored file is replaced).
func (s *Store) purgeStreamCache(id int64) {
	matches, _ := filepath.Glob(filepath.Join(s.dataDir, "streamcache",
		strconv.FormatInt(id, 10)+"-*.mp4*"))
	for _, m := range matches {
		os.Remove(m)
	}
}

// probeCodecs reports whether the file's video/audio streams can be copied
// into an MP4 container as-is (web-compatible codecs).
func probeCodecs(path string) (vcopy, acopy bool) {
	out, err := exec.Command("ffprobe", "-v", "error", "-print_format", "json",
		"-show_entries", "stream=codec_type,codec_name", path).Output()
	if err != nil {
		return false, false
	}
	var p struct {
		Streams []struct {
			CodecType string `json:"codec_type"`
			CodecName string `json:"codec_name"`
		} `json:"streams"`
	}
	if json.Unmarshal(out, &p) != nil {
		return false, false
	}
	videoOK := map[string]bool{"h264": true, "av1": true, "vp9": true}
	audioOK := map[string]bool{"aac": true, "mp3": true, "opus": true}
	vcopy, acopy = true, true
	var hasVideo, hasAudio bool
	for _, st := range p.Streams {
		switch st.CodecType {
		case "video":
			if !hasVideo {
				hasVideo = true
				if !videoOK[st.CodecName] {
					vcopy = false
				}
			}
		case "audio":
			if !hasAudio {
				hasAudio = true
				if !audioOK[st.CodecName] {
					acopy = false
				}
			}
		}
	}
	if !hasVideo {
		vcopy = false
	}
	return vcopy, acopy
}

func streamStartParam(r *http.Request) float64 {
	v, err := strconv.ParseFloat(r.URL.Query().Get("start"), 64)
	if err != nil || v < 0 {
		return 0
	}
	if v > 86400 {
		v = 86400
	}
	return v
}

// serveStream serves a video for playback: direct range-capable bytes for
// native containers, or a live ffmpeg remux/transcode to fragmented MP4.
func (s *Server) serveStream(w http.ResponseWriter, r *http.Request, f *FileItem) {
	ext := strings.ToLower(filepath.Ext(f.Name))
	if nativeVideoExts[ext] || strings.HasPrefix(f.MimeType, "video/mp4") ||
		strings.HasPrefix(f.MimeType, "video/webm") || ffmpegAvailable() == "" {
		// native format (or no ffmpeg installed) — plain range-served bytes
		s.serveFileContent(w, r, f, true)
		return
	}
	s.serveStreamPath(w, r, filepath.Join(s.store.StorageDir(), f.storagePath),
		f.Name, f.UpdatedAt, strconv.FormatInt(f.ID, 10))
}

// serveStreamPath runs the ffmpeg pipe for a file at an arbitrary path —
// shared by stored files (stem = file ID) and host/drive files (stem keyed
// by path hash). cacheStem + modTime name the streamcache entry.
func (s *Server) serveStreamPath(w http.ResponseWriter, r *http.Request, path, name string, modTime time.Time, cacheStem string) {
	start := streamStartParam(r)

	// Cached transcode: serve the finished fMP4 with byte ranges — the player
	// gets instant start and real seeking.
	cachePath := filepath.Join(s.streamCacheDir(),
		cacheStem+"-"+strconv.FormatInt(modTime.Unix(), 10)+".mp4")
	if cf, err := os.Open(cachePath); err == nil {
		defer cf.Close()
		w.Header().Set("Content-Type", "video/mp4")
		w.Header().Set("X-Stream-Mode", "cache")
		http.ServeContent(w, r, name, modTime, cf)
		return
	}

	vcopy, acopy := probeCodecs(path)

	mode := "remux"
	args := []string{"-hide_banner", "-loglevel", "error"}
	if start > 0 {
		args = append(args, "-ss", fmt.Sprintf("%.3f", start))
	}
	args = append(args, "-i", path)
	if vcopy {
		args = append(args, "-c:v", "copy")
	} else {
		// encode for throughput, not compression: small GOP + zerolatency +
		// 1s fragments get the first playable bytes out in ~1-2s, and the
		// bitrate cap keeps the LAN pipe ahead of playback
		args = append(args, "-c:v", "libx264",
			"-preset", "superfast", "-tune", "zerolatency",
			"-crf", "26", "-g", "48", "-sc_threshold", "0",
			"-maxrate", "5M", "-bufsize", "10M",
			"-pix_fmt", "yuv420p", "-vf", "scale='min(1280,iw)':-2")
		mode = "transcode"
	}
	if acopy {
		args = append(args, "-c:a", "copy")
	} else {
		args = append(args, "-c:a", "aac", "-b:a", "128k")
	}
	args = append(args, "-f", "mp4",
		"-movflags", "frag_keyframe+empty_moov+default_base_moof",
		"-frag_duration", "1000000", // 1s fragments → player buffers small chunks
		"-flush_packets", "1",
		"pipe:1")

	w.Header().Set("Content-Type", "video/mp4")
	w.Header().Set("X-Stream-Mode", mode)
	w.Header().Set("Cache-Control", "no-store")
	if r.Method == http.MethodHead {
		return
	}

	select {
	case streamSem <- struct{}{}:
		defer func() { <-streamSem }()
	case <-r.Context().Done():
		return
	}

	cmd := exec.CommandContext(r.Context(), ffmpegPath, args...)
	stdout, err := cmd.StdoutPipe()
	if err != nil {
		writeErr(w, 500, "stream failed")
		return
	}
	var errBuf bytes.Buffer
	cmd.Stderr = &errBuf
	if err := cmd.Start(); err != nil {
		writeErr(w, 500, "stream failed")
		return
	}

	// Tee the pipe into the cache while streaming: a full-length stream
	// (start=0) becomes a seekable file for every later play.
	var cacheTmp *os.File
	var src io.Reader = stdout
	if start == 0 {
		if err := os.MkdirAll(s.streamCacheDir(), 0o755); err == nil {
			if cf, cerr := os.Create(cachePath + ".tmp"); cerr == nil {
				cacheTmp = cf
				src = io.TeeReader(stdout, cacheTmp)
			}
		}
	}

	buf := make([]byte, 64*1024)
	fl, _ := w.(http.Flusher)
	for {
		n, rerr := src.Read(buf)
		if n > 0 {
			if _, werr := w.Write(buf[:n]); werr != nil {
				break
			}
			if fl != nil {
				fl.Flush()
			}
		}
		if rerr != nil {
			break
		}
	}
	err = cmd.Wait()

	if cacheTmp != nil {
		cacheTmp.Close()
		if err == nil && r.Context().Err() == nil {
			// clean run: promote the temp file to the seekable cache, then
			// drop stale variants from previous file versions
			if os.Rename(cachePath+".tmp", cachePath) == nil {
				matches, _ := filepath.Glob(filepath.Join(s.streamCacheDir(),
					cacheStem+"-*.mp4*"))
				for _, m := range matches {
					if m != cachePath {
						os.Remove(m)
					}
				}
			}
		} else {
			os.Remove(cachePath + ".tmp")
		}
	}
	if err != nil && errBuf.Len() > 0 {
		log.Printf("ffmpeg stream %s: %v: %s", name, err, strings.TrimSpace(errBuf.String()))
	}
}
