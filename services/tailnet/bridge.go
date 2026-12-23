package main

import (
	"bytes"
	"crypto/hmac"
	"crypto/rand"
	"crypto/sha256"
	"encoding/hex"
	"io"
	"net/http"
	"net/netip"
	"os"
	"strconv"
	"strings"
	"time"
)

type bridgeKey struct{}
type bridgeRequest struct {
	peer     netip.Addr
	path     route
	bodyHash string
}

// Bridge v1, dedicated loopback only. HMAC-SHA256 uses the startup secret's
// literal UTF-8 bytes (no base64 decoding). Sign the nine fields below in
// order with a single LF between fields, no final LF. Origin is fixed by the
// listener, independent of the browser Origin. Target is the original request
// URI, including its opaque query, before any Node URL normalization.
//
// Node must reject duplicate fields, verify the signature and body in constant
// time, enforce +/-30s clock skew and atomically consume the nonce through
// Timestamp+30s before forwarding. Remove all bridge headers at that boundary.
func (b bridgeRequest) sign(r *http.Request, secret, origin, target string) {
	var random [16]byte
	rand.Read(random[:])
	nonce := hex.EncodeToString(random[:])
	timestamp := strconv.FormatInt(time.Now().UnixMilli(), 10)
	peer, path := b.peer.String(), string(b.path)
	mac := hmac.New(sha256.New, []byte(secret))
	io.WriteString(mac, strings.Join([]string{
		"mediary-tailnet-v1", origin, r.Method, target, peer, path, timestamp, nonce, b.bodyHash,
	}, "\n"))
	h := r.Header
	h.Set("X-Mediary-Origin", origin)
	h.Set("X-Mediary-Peer", peer)
	h.Set(pathHeader, path)
	h.Set("X-Mediary-Timestamp", timestamp)
	h.Set("X-Mediary-Nonce", nonce)
	h.Set("X-Mediary-Body-SHA256", b.bodyHash)
	h.Set("X-Mediary-Signature", hex.EncodeToString(mac.Sum(nil)))
}

func stripInternal(h http.Header) {
	for name := range h {
		key := strings.ToLower(name)
		// Playback sessions and Sync scope are ordinary client inputs.
		if key == "x-mediary-session" || key == "x-mediary-view" {
			continue
		}
		if strings.HasPrefix(key, "x-mediary-") || key == "x-media-track-worker-secret" {
			delete(h, name)
		}
	}
}

// The application gate also sanitizes these proxy and framework fields.
// Discard them here so they cannot accompany the signed request as routing
// instructions. Browser Origin, Next-Action and playback credentials survive.
func stripInbound(h http.Header) {
	stripInternal(h)
	for name := range h {
		key := strings.ToLower(name)
		switch key {
		case "via", "forwarded", "x-matched-path", "x-now-route-matches",
			"x-real-ip", "x-client-ip", "x-remote-ip", "x-remote-addr", "x-originating-ip",
			"true-client-ip", "fastly-client-ip", "x-cluster-client-ip", "cdn-loop",
			"x-original-url", "x-rewrite-url", "x-original-host", "x-host",
			"x-http-method-override", "x-method-override", "x-http-method",
			"next-hmr-refresh", "next-instant-navigation-testing-prefetch":
			delete(h, name)
		}
		for _, prefix := range []string{"cf-", "x-forwarded-", "x-middleware-", "x-invoke-",
			"x-nextjs-", "x-next-", "x-prerender-", "x-action-", "x-vercel-"} {
			if strings.HasPrefix(key, prefix) {
				delete(h, name)
				break
			}
		}
	}
}

const (
	maxBridgeBody = 32 << 20 // Includes the existing 26 MiB multipart subtitle envelope.
	memoryBody    = 1 << 20
)

type writeErrorTracker struct {
	w   io.Writer
	err error
}

func (t *writeErrorTracker) Write(p []byte) (int, error) {
	n, err := t.w.Write(p)
	if err != nil {
		t.err = err
	}
	return n, err
}

func copyStagedBody(src io.Reader, hash io.Writer, dst io.Writer, limit int64) (int64, int) {
	tracker := &writeErrorTracker{w: dst}
	rest, err := io.Copy(io.MultiWriter(hash, tracker), io.LimitReader(src, limit))
	if err != nil {
		if tracker.err != nil {
			return rest, http.StatusInsufficientStorage
		}
		return rest, http.StatusBadRequest
	}
	return rest, 0
}

// Body-SHA256 is "-" only for bodyless GET/HEAD/OPTIONS. All other methods
// hash the entire dechunked entity (including an empty entity) as lowercase
// hex. No unsigned streaming exception. Stage large uploads in bounded chunks
// in a private temporary file; media responses never pass through this path.
func bindBody(r *http.Request) (digest string, cleanup func(), status int) {
	switch r.Method {
	case http.MethodGet, http.MethodHead, http.MethodOptions:
		if r.ContentLength != 0 || len(r.TransferEncoding) != 0 {
			return "", nil, http.StatusBadRequest
		}
		return "-", nil, 0
	case http.MethodPost, http.MethodPut, http.MethodPatch, http.MethodDelete:
	default:
		return "", nil, http.StatusMethodNotAllowed
	}
	if r.ContentLength > maxBridgeBody {
		return "", nil, http.StatusRequestEntityTooLarge
	}
	defer r.Body.Close()
	hash := sha256.New()
	var prefix bytes.Buffer
	n, err := io.Copy(&prefix, io.LimitReader(r.Body, memoryBody+1))
	if err != nil {
		return "", nil, http.StatusBadRequest
	}
	hash.Write(prefix.Bytes())
	if n <= memoryBody {
		r.Body = io.NopCloser(&prefix)
	} else {
		file, err := os.CreateTemp("", "mediary-upload-*")
		if err != nil {
			return "", nil, http.StatusInsufficientStorage
		}
		// Unlink immediately on platforms that support it. Close before the final
		// removal on Windows. Never persist uploads in the node identity directory.
		unlinked := os.Remove(file.Name()) == nil
		cleanup = func() {
			file.Close()
			if !unlinked {
				os.Remove(file.Name())
			}
		}
		rest, stageStatus := copyStagedBody(r.Body, hash, file, maxBridgeBody+1-n)
		if stageStatus != 0 {
			return "", cleanup, stageStatus
		}
		n += rest
		if n > maxBridgeBody {
			return "", cleanup, http.StatusRequestEntityTooLarge
		}
		r.Body = io.NopCloser(io.MultiReader(&prefix, io.NewSectionReader(file, 0, rest)))
	}
	if r.ContentLength >= 0 && r.ContentLength != n {
		return "", cleanup, http.StatusBadRequest
	}
	// The client-side 100-continue exchange is complete. Reframe the exact
	// staged bytes and never relay client-supplied trailers.
	r.ContentLength = n
	r.TransferEncoding = nil
	r.Header.Del("Expect")
	return hex.EncodeToString(hash.Sum(nil)), cleanup, 0
}
