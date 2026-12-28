package main

import (
	"bytes"
	"context"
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
	// mkv is the same EBML family as webm — Chromium demuxes it natively,
	// so range-served bytes get instant load + true seeking. Players that
	// can't demux it retry with ?transcode=1 (handled below).
	".mkv": true,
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

func (s *Server) streamCachePath(stem string, modTime time.Time) string {
	return filepath.Join(s.streamCacheDir(), stem+"-"+strconv.FormatInt(modTime.Unix(), 10)+".mp4")
}

func (s *Server) streamCached(stem string, modTime time.Time) bool {
	return isFile(s.streamCachePath(stem, modTime))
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
	s.serveStreamAs(w, r, f, strconv.FormatInt(f.ID, 10))
}

// serveStreamAs is serveStream with an explicit transcode-cache stem, for
// blobs whose IDs come from another table (CDN objects).
func (s *Server) serveStreamAs(w http.ResponseWriter, r *http.Request, f *FileItem, stem string) {
	ext := strings.ToLower(filepath.Ext(f.Name))
	native := nativeVideoExts[ext] || strings.HasPrefix(f.MimeType, "video/mp4") ||
		strings.HasPrefix(f.MimeType, "video/webm") ||
		strings.HasPrefix(f.MimeType, "video/x-matroska") || ffmpegAvailable() == ""
	if native && r.URL.Query().Get("transcode") == "" {
		// native format (or no ffmpeg installed) — plain range-served bytes
		s.serveFileContent(w, r, f, true)
		return
	}
	// a finished transcode plays even while the original's drive is offline
	path, err := s.store.BlobPath(f.storagePath)
	if err != nil && !s.streamCached(stem, f.UpdatedAt) {
		writeBlobErr(w, err)
		return
	}
	s.serveStreamPath(w, r, path, f.Name, f.UpdatedAt, stem)
}

// serveStreamPath runs the ffmpeg pipeline for a file at an arbitrary path —
// shared by stored files (stem = file ID) and host/drive files (stem keyed
// by path hash). cacheStem + modTime name the streamcache entry.
//
// Streaming is file-backed: one background ffmpeg writes a growing
// fragmented-MP4 (job.tmp) while every viewer is served byte ranges out of
// that file — so the browser's buffer-full abort + Range-resume cycle works
// normally (live pipes ignored Range → stalled after the first buffer). When
// the encode finishes, a faststart remux produces a fully seekable MP4.
// ?start=N still uses a live pipe for instant time-seeks.
func (s *Server) serveStreamPath(w http.ResponseWriter, r *http.Request, path, name string, modTime time.Time, cacheStem string) {
	start := streamStartParam(r)

	cachePath := s.streamCachePath(cacheStem, modTime)
	// Finished seekable file — normal range serving.
	if cf, err := os.Open(cachePath); err == nil {
		defer cf.Close()
		w.Header().Set("Content-Type", "video/mp4")
		w.Header().Set("X-Stream-Mode", "cache")
		http.ServeContent(w, r, name, modTime, cf)
		return
	}
	if start > 0 {
		s.pipeFFmpeg(w, r, path, start)
		return
	}
	if r.Method == http.MethodHead {
		w.Header().Set("Content-Type", "video/mp4")
		w.Header().Set("Accept-Ranges", "bytes")
		w.WriteHeader(200)
		return
	}
	job := s.streamJobFor(cacheStem, path, cachePath)
	job.addReader(1)
	defer job.addReader(-1)
	s.serveGrowing(w, r, job, name)
}

// ---------- file-backed streaming jobs ----------

type streamJob struct {
	stem     string
	src      string
	tmp, fin string
	done     chan struct{}
	cancel   context.CancelFunc
	mu       sync.Mutex
	readers  int
	failed   bool
}

var streamJobs sync.Map // stem → *streamJob

func (j *streamJob) addReader(d int) { j.mu.Lock(); j.readers += d; j.mu.Unlock() }

// streamJobFor returns the running encode for this stem or spawns one.
func (s *Server) streamJobFor(stem, srcPath, fin string) *streamJob {
	if j, ok := streamJobs.Load(stem); ok {
		return j.(*streamJob)
	}
	j := &streamJob{stem: stem, src: srcPath, tmp: fin + ".grow", fin: fin, done: make(chan struct{})}
	if a, loaded := streamJobs.LoadOrStore(stem, j); loaded {
		return a.(*streamJob)
	}
	os.MkdirAll(s.streamCacheDir(), 0o755)
	go j.run()
	return j
}

// run executes stage 1 (encode → fragmented mp4 .grow file) then stage 2
// (remux to +faststart seekable mp4 at fin). Detached from any request — it
// outlives viewers; an idle reaper kills it 60s after the last reader leaves.
func (j *streamJob) run() {
	ctx, cancel := context.WithCancel(context.Background())
	j.cancel = cancel
	defer close(j.done)
	defer streamJobs.Delete(j.stem)

	reap := make(chan struct{})
	go func() {
		t := time.NewTicker(15 * time.Second)
		defer t.Stop()
		idle := 0
		for {
			select {
			case <-reap:
				return
			case <-t.C:
				j.mu.Lock()
				n := j.readers
				j.mu.Unlock()
				if n == 0 {
					idle++
				} else {
					idle = 0
				}
				if idle >= 4 {
					cancel()
					return
				}
			}
		}
	}()
	defer close(reap)

	vcopy, acopy := probeCodecs(j.src)
	args := []string{"-hide_banner", "-loglevel", "error", "-y", "-i", j.src}
	if vcopy {
		args = append(args, "-c:v", "copy")
	} else {
		args = append(args, "-c:v", "libx264",
			"-preset", "superfast", "-tune", "zerolatency",
			"-crf", "26", "-g", "48", "-sc_threshold", "0",
			"-maxrate", "5M", "-bufsize", "10M",
			"-pix_fmt", "yuv420p", "-vf", "scale='min(1280,iw)':-2")
	}
	if acopy {
		args = append(args, "-c:a", "copy")
	} else {
		args = append(args, "-c:a", "aac", "-b:a", "128k")
	}
	args = append(args, "-f", "mp4",
		"-movflags", "frag_keyframe+empty_moov+default_base_moof",
		"-frag_duration", "1000000", j.tmp)

	ffmpeg := ffmpegAvailable()
	if ffmpeg == "" {
		j.failed = true
		return
	}
	streamSem <- struct{}{}
	defer func() { <-streamSem }()

	var errBuf bytes.Buffer
	cmd := exec.CommandContext(ctx, ffmpeg, args...)
	cmd.Stderr = &errBuf
	if err := cmd.Run(); err != nil {
		os.Remove(j.tmp)
		j.failed = true
		log.Printf("ffmpeg encode %s: %v: %s", j.stem, err, strings.TrimSpace(errBuf.String()))
		return
	}

	// Stage 2: faststart remux → seekable by byte range. Cheap (stream copy).
	stage2 := j.fin + ".stage2"
	var errBuf2 bytes.Buffer
	cmd2 := exec.CommandContext(ctx, ffmpeg, "-hide_banner", "-loglevel", "error", "-y",
		"-i", j.tmp, "-c", "copy", "-movflags", "+faststart", stage2)
	cmd2.Stderr = &errBuf2
	if err := cmd2.Run(); err == nil && ctx.Err() == nil {
		os.Rename(stage2, j.fin)
		os.Remove(j.tmp)
	} else {
		// fall back to the fragmented file — still plays end-to-end
		os.Remove(stage2)
		os.Rename(j.tmp, j.fin)
	}
	// drop stale variants of this stem (older modtime or dead temps)
	if matches, _ := filepath.Glob(filepath.Join(filepath.Dir(j.fin), j.stem+"-*")); true {
		for _, m := range matches {
			if m != j.fin {
				os.Remove(m)
			}
		}
	}
}

// serveGrowing answers a request from the in-progress encode file:
// full-range or no-range requests tail-follow the file live; partial ranges
// are answered instantly from what's already on disk; ranges past the
// produced bytes hold the connection until the encoder catches up.
func (s *Server) serveGrowing(w http.ResponseWriter, r *http.Request, j *streamJob, name string) {
	rg := r.Header.Get("Range")
	var wantStart, wantEnd int64 = -1, -1
	if strings.HasPrefix(rg, "bytes=") {
		parts := strings.SplitN(strings.TrimPrefix(rg, "bytes="), "-", 2)
		wantStart, _ = strconv.ParseInt(parts[0], 10, 64)
		if len(parts) == 2 && parts[1] != "" {
			wantEnd, _ = strconv.ParseInt(parts[1], 10, 64)
		}
	}

	for {
		if fi, err := os.Stat(j.fin); err == nil && fi.Size() > 0 {
			f, err := os.Open(j.fin)
			if err == nil {
				defer f.Close()
				w.Header().Set("Content-Type", "video/mp4")
				w.Header().Set("X-Stream-Mode", "cache")
				http.ServeContent(w, r, name, time.Now(), f)
				return
			}
		}
		var avail int64
		if fi, err := os.Stat(j.tmp); err == nil {
			avail = fi.Size()
		}
		if wantStart <= 0 && wantEnd < 0 {
			// no Range or open-ended "bytes=0-" (what <video> sends first) —
			// one open stream until EOF; a 200 body is always valid here
			if j.tailFollow(w, r, 0) {
				return
			}
			if j.doneClosed() {
				writeErr(w, 500, "stream failed")
				return
			}
		} else if wantStart < avail {
			end := avail - 1
			if wantEnd >= 0 && wantEnd < end {
				end = wantEnd
			}
			f, err := os.Open(j.tmp)
			if err != nil {
				continue
			}
			f.Seek(wantStart, 0)
			w.Header().Set("Content-Type", "video/mp4")
			w.Header().Set("Accept-Ranges", "bytes")
			w.Header().Set("Content-Range", fmt.Sprintf("bytes %d-%d/%d", wantStart, end, avail))
			w.Header().Set("Content-Length", strconv.FormatInt(end-wantStart+1, 10))
			w.Header().Set("Cache-Control", "no-store")
			w.WriteHeader(206)
			io.CopyN(w, f, end-wantStart+1)
			f.Close()
			return
		} else if j.doneClosed() {
			// encoder finished/failed with the range still unsatisfiable
			if j.failed {
				writeErr(w, 500, "stream failed")
			} else {
				w.Header().Set("Content-Range", fmt.Sprintf("bytes */%d", avail))
				w.WriteHeader(416)
			}
			return
		}
		select {
		case <-j.done:
		case <-r.Context().Done():
			return
		case <-time.After(150 * time.Millisecond):
		}
	}
}

func (j *streamJob) doneClosed() bool {
	select {
	case <-j.done:
		return true
	default:
		return false
	}
}

// tailFollow streams job.tmp from `off` onward as it grows, until the
// producer finishes and EOF is reached or the client disconnects.
// Returns false when the file wasn't ready yet (caller retries).
func (j *streamJob) tailFollow(w http.ResponseWriter, r *http.Request, off int64) bool {
	f, err := os.Open(j.tmp)
	if err != nil {
		return false
	}
	defer f.Close()
	f.Seek(off, 0)
	w.Header().Set("Content-Type", "video/mp4")
	w.Header().Set("X-Stream-Mode", "live")
	w.Header().Set("Cache-Control", "no-store")
	w.WriteHeader(200)
	buf := make([]byte, 64*1024)
	fl, _ := w.(http.Flusher)
	for {
		n, rerr := f.Read(buf)
		if n > 0 {
			if _, werr := w.Write(buf[:n]); werr != nil {
				return true
			}
			if fl != nil {
				fl.Flush()
			}
		}
		if rerr != nil {
			// producer finished → its last write already hit disk; this EOF
			// is the real end (the open fd still reads an unlinked file)
			if j.doneClosed() {
				return true
			}
			select {
			case <-r.Context().Done():
				return true
			case <-time.After(120 * time.Millisecond):
			}
		}
	}
}

// pipeFFmpeg runs a live ffmpeg → http pipe for ?start= time-seeks.
// Not file-backed — these requests bypass the cache entirely.
func (s *Server) pipeFFmpeg(w http.ResponseWriter, r *http.Request, path string, start float64) {
	ffmpeg := ffmpegAvailable()
	if ffmpeg == "" {
		writeErr(w, 500, "ffmpeg not available")
		return
	}
	vcopy, acopy := probeCodecs(path)
	args := []string{"-hide_banner", "-loglevel", "error",
		"-ss", fmt.Sprintf("%.3f", start), "-i", path}
	if vcopy {
		args = append(args, "-c:v", "copy")
	} else {
		args = append(args, "-c:v", "libx264",
			"-preset", "superfast", "-tune", "zerolatency",
			"-crf", "26", "-g", "48", "-sc_threshold", "0",
			"-maxrate", "5M", "-bufsize", "10M",
			"-pix_fmt", "yuv420p", "-vf", "scale='min(1280,iw)':-2")
	}
	if acopy {
		args = append(args, "-c:a", "copy")
	} else {
		args = append(args, "-c:a", "aac", "-b:a", "128k")
	}
	args = append(args, "-f", "mp4",
		"-movflags", "frag_keyframe+empty_moov+default_base_moof",
		"-frag_duration", "1000000", "-flush_packets", "1", "pipe:1")

	w.Header().Set("Content-Type", "video/mp4")
	w.Header().Set("X-Stream-Mode", "pipe")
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
	buf := make([]byte, 64*1024)
	fl, _ := w.(http.Flusher)
	for {
		n, rerr := stdout.Read(buf)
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
	if err := cmd.Wait(); err != nil && errBuf.Len() > 0 {
		log.Printf("ffmpeg pipe %s: %v: %s", path, err, strings.TrimSpace(errBuf.String()))
	}
}
