package main

import (
	"bytes"
	"encoding/json"
	"fmt"
	"io"
	"log"
	"net/http"
	"os/exec"
	"path/filepath"
	"strconv"
	"strings"
	"sync"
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

	path := filepath.Join(s.store.StorageDir(), f.storagePath)
	vcopy, acopy := probeCodecs(path)

	mode := "remux"
	args := []string{"-hide_banner", "-loglevel", "error"}
	if st := streamStartParam(r); st > 0 {
		args = append(args, "-ss", fmt.Sprintf("%.3f", st))
	}
	args = append(args, "-i", path)
	if vcopy {
		args = append(args, "-c:v", "copy")
	} else {
		args = append(args, "-c:v", "libx264", "-preset", "veryfast", "-crf", "23",
			"-pix_fmt", "yuv420p", "-vf", "scale='min(1600,iw)':-2")
		mode = "transcode"
	}
	if acopy {
		args = append(args, "-c:a", "copy")
	} else {
		args = append(args, "-c:a", "aac", "-b:a", "160k")
	}
	args = append(args, "-f", "mp4", "-movflags", "frag_keyframe+empty_moov+default_base_moof", "pipe:1")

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
	io.Copy(w, stdout)
	if err := cmd.Wait(); err != nil && errBuf.Len() > 0 {
		log.Printf("ffmpeg stream %d: %v: %s", f.ID, err, strings.TrimSpace(errBuf.String()))
	}
}
