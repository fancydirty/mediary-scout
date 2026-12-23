package main

import (
	"bytes"
	"context"
	"crypto/hmac"
	"crypto/sha256"
	"crypto/tls"
	"encoding/hex"
	"errors"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"net/netip"
	"os"
	"strconv"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"tailscale.com/ipn/ipnstate"
	"tailscale.com/tailcfg"
	"tailscale.com/types/key"
)

var visitor = netip.MustParseAddr("100.95.10.3")

func TestActualPeerRoute(t *testing.T) {
	for _, c := range []struct {
		name, direct, peer, relay string
		active                    bool
		want                      route
	}{
		{"first DERP packet", "", "", "nyc", true, derp},
		{"no evidence", "", "", "", true, unknown},
		{"idle address", "192.0.2.1:42", "", "nyc", false, unknown},
		{"upgraded", "192.0.2.1:42", "", "nyc", true, direct},
		{"private peer", "", "192.0.2.2:42:vni:6", "nyc", true, peerRelay},
		{"user hosted DERP", "", "", "myhome", true, privateDERP},
		{"misleading name", "", "", "mine", true, derp},
	} {
		t.Run(c.name, func(t *testing.T) {
			st := &ipnstate.Status{BackendState: "Running", Peer: map[key.NodePublic]*ipnstate.PeerStatus{
				key.NewNode().Public(): {Active: true, CurAddr: "192.0.2.1:44", TailscaleIPs: []netip.Addr{visitor.Next()}},
				key.NewNode().Public(): {Active: c.active, CurAddr: c.direct, PeerRelay: c.peer, Relay: c.relay, TailscaleIPs: []netip.Addr{visitor}},
			}}
			dm := &tailcfg.DERPMap{Regions: map[tailcfg.DERPRegionID]*tailcfg.DERPRegion{
				901: {RegionID: 901, RegionCode: "myhome", Nodes: []*tailcfg.DERPNode{{HostName: "relay.example.org"}}},
				902: {RegionID: 902, RegionCode: "mine", Nodes: []*tailcfg.DERPNode{{HostName: "derp1.tailscale.com"}}},
			}}
			if got := routeFor(st, visitor, privateRegions(dm)); got != c.want {
				t.Fatalf("have %q want %q", got, c.want)
			}
			if got := routeFor(st, visitor.Prev(), privateRegions(dm)); got != unknown {
				t.Fatal("another peer was used")
			}
			st.BackendState = "Starting"
			if routeFor(st, visitor, privateRegions(dm)) != unknown {
				t.Fatal("stale route after disconnect")
			}
		})
	}
}

func TestProxyStopsWhenPathChanges(t *testing.T) {
	for _, mode := range []route{derp, unknown} {
		t.Run(string(mode), func(t *testing.T) {
			var path atomic.Value
			path.Store(direct)
			safe := func(context.Context, netip.Addr) route { return path.Load().(route) }
			b := newGuardedStream(context.Background(), io.NopCloser(strings.NewReader(strings.Repeat("0123456789", 80000))), visitor, safe)
			defer b.Close()
			buf := make([]byte, 32768)
			if n, e := b.Read(buf); n == 0 || e != nil {
				t.Fatalf("direct did not work: %v", e)
			}
			path.Store(mode)
			time.Sleep(streamInterval + time.Millisecond*16)
			if n, e := b.Read(buf); n > 0 || !errors.Is(e, errRouteChanged) {
				t.Fatalf("stream stayed open (%d, %v)", n, e)
			}
		})
	}
}

func TestBurstRechecksWithinOneMiB(t *testing.T) {
	const limit = 1 << 20
	for _, tc := range []struct {
		name string
		size int
	}{{"proxy buffer", 32 << 10}, {"oversized read", 2 << 20}} {
		t.Run(tc.name, func(t *testing.T) {
			path := direct
			stream := newGuardedStream(t.Context(), io.NopCloser(strings.NewReader(strings.Repeat("v", 3*limit))), visitor,
				func(context.Context, netip.Addr) route { return path })
			defer stream.Close()
			buf := make([]byte, tc.size)
			n, err := stream.Read(buf)
			if err != nil || n == 0 || n > limit {
				t.Fatalf("first read: %d bytes, %v", n, err)
			}
			// Exercise the byte limit independently of the wall clock.
			stream.next = time.Now().Add(time.Hour)
			path = derp
			for total := n; ; {
				n, err = stream.Read(buf)
				total += n
				if total > limit {
					t.Fatalf("delivered %d bytes under one route check", total)
				}
				if errors.Is(err, errRouteChanged) && n == 0 {
					break
				}
				if err != nil || n == 0 {
					t.Fatalf("expected a route change, got %d bytes, %v", n, err)
				}
			}
		})
	}
}

func TestIngressUsesRealPeerAndPinnedHost(t *testing.T) {
	var calls atomic.Int32
	foreign := []string{"X-Mediary-Link", "X-Mediary-Remote", "X-Mediary-Extra", "X-Mediary-Proof",
		"X-Media-Track-Worker-Secret", "X-Forwarded-For", "X-Forwarded-Port", "Cf-Connecting-IP",
		"X-Middleware-Subrequest", "X-Real-IP", "X-Nextjs-Data", "X-Invoke-Path", "X-HTTP-Method-Override"}
	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		calls.Add(1)
		if r.Header.Get("X-Mediary-Session") != "player" || r.Header.Get("X-Mediary-View") != "settings" {
			t.Error("playback session or sync scope stripped")
		}
		if r.Header.Get(pathHeader) != "derp" || r.Header.Get("X-Mediary-Origin") != "http://100.75.1.2" || r.Host != "100.75.1.2" {
			t.Error("untrusted header or host at gate")
		}
		for _, name := range foreign {
			if r.Header.Get(name) != "" {
				t.Error("unexpected internal header", name)
			}
		}
		if r.URL.RequestURI() != "/emby/Videos/123/stream?a=%2B&b=1" {
			t.Error("signed query changed")
		}
		w.Header().Set("X-Mediary-Origin", "internal")
		w.Header().Set("X-Mediary-Signature", "internal")
		w.Header().Set("Location", "https://example.invalid/play?a=%2B")
		w.WriteHeader(302)
	}))
	defer upstream.Close()
	check := func(ctx context.Context, ip netip.Addr) route {
		if ip != visitor {
			t.Fatal("wrong IP")
		}
		return derp
	}
	proxy := newProxy(upstream.URL, "real", "http://100.75.1.2", check, check)
	request := func(host string) *httptest.ResponseRecorder {
		r := httptest.NewRequest("GET", "/emby/Videos/123/stream?a=%2B&b=1", nil)
		r.RemoteAddr = visitor.String() + ":8040"
		r.Host = host
		r.Header.Set("X-Mediary-Session", "player")
		r.Header.Set(pathHeader, "direct")
		for _, name := range foreign {
			r.Header.Set(name, "forged")
		}
		r.Header.Set("X-Mediary-Signature", "forged")
		r.Header.Set("X-Mediary-Origin", "forged")
		r.Header.Set("X-Mediary-View", "settings")
		r.Header.Set("Connection", "X-Mediary-Signature, X-Mediary-Origin")
		w := httptest.NewRecorder()
		proxy.ServeHTTP(w, r)
		return w
	}
	if request("other.example").Code != 421 || calls.Load() != 0 {
		t.Fatal("foreign host accepted")
	}
	r := request("100.75.1.2")
	if calls.Load() != 1 || r.Header().Get("X-Mediary-Signature") != "" || r.Header().Get("X-Mediary-Origin") != "" || r.Code != 302 || r.Header().Get("Location") != "https://example.invalid/play?a=%2B" {
		t.Fatal("unexpected response")
	}
}

func TestListenerPublishesOnlyReadyPrivateAddresses(t *testing.T) {
	st := &ipnstate.Status{BackendState: "NeedsLogin", AuthURL: "https://example.com/a/fake"}
	if address(st, false).AuthURL != "" {
		t.Fatal("untrusted URL")
	}
	st.AuthURL = "https://login.tailscale.com/a/abcdefgh"
	if address(st, false).Phase != "login" {
		t.Fatal("interactive enrollment did not start")
	}
	st.BackendState = "NeedsMachineAuth"
	if address(st, false).Phase != "approval" || address(st, false).Address != "" {
		t.Fatal("premature onboarding")
	}
	st.BackendState = "Running"
	st.Self = &ipnstate.PeerStatus{Online: true, DNSName: "mediary.example.ts.net."}
	st.TailscaleIPs = []netip.Addr{netip.MustParseAddr("10.1.1.1"), visitor}
	if got := address(st, false); got.Address != "http://"+visitor.String() || got.AuthURL != "" {
		t.Fatalf("unsafe HTTP origin: %v", got)
	}
	if got := address(st, true); got.Phase != "needs-https" || got.Address != "" || got.IPAddress != "http://"+visitor.String() {
		t.Fatal("must not downgrade TLS")
	}
	st.CurrentTailnet = &ipnstate.TailnetStatus{MagicDNSEnabled: true}
	st.CertDomains = []string{"mediary.example.ts.net"}
	if got := address(st, true); got.Address != "https://mediary.example.ts.net" || got.IPAddress != "http://"+visitor.String() || !got.CanHTTPS {
		t.Fatal("not using current device's DNS identity")
	}
	if got := address(st, false); got.Address != "http://"+visitor.String() || !got.CanHTTPS {
		t.Fatal("HTTPS requires separate opt-in")
	}
}

func TestRouteLossAfterHeadersCutsOffTransfer(t *testing.T) {
	// Use actual HTTP response framing, including the partial-body error seen by a player.
	const n = 1024 * 64
	for _, marked := range []bool{true, false} {
		start := make(chan struct{})
		var limited atomic.Bool
		upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			if marked {
				w.Header().Set(streamHeader, "1")
				w.Header().Set("Content-Type", "application/octet-stream")
			} else {
				w.Header().Set("Content-Type", "video/mp4")
			}
			w.Header().Set("Content-Length", "131072")
			w.WriteHeader(206)
			_, _ = io.WriteString(w, strings.Repeat("x", n))
			w.(http.Flusher).Flush()
			select {
			case <-start:
			case <-r.Context().Done():
				return
			}
			_, _ = io.WriteString(w, strings.Repeat("y", n))
		}))
		defer upstream.Close()
		check := func(ctx context.Context, ip netip.Addr) route {
			if limited.Load() {
				return derp
			}
			return direct
		}
		edge := httptest.NewServer(newProxy(upstream.URL, "secret", "http://100.75.1.2", check, check))
		defer edge.Close()
		request, err := http.NewRequest("GET", edge.URL+"/Videos/id/stream", nil)
		if err != nil {
			t.Fatal(err)
		}
		request.Host = "100.75.1.2"
		client := &http.Client{Timeout: 5 * time.Second}
		res, err := client.Do(request)
		if err != nil {
			t.Fatal(err)
		}
		got := make([]byte, n/2)
		if _, err := io.ReadFull(res.Body, got); err != nil {
			t.Fatal(err)
		}
		limited.Store(true)
		time.Sleep(streamInterval + time.Millisecond*12)
		close(start)
		remaining, err := io.ReadAll(res.Body)
		res.Body.Close()
		if err == nil || strings.ContainsRune(string(remaining), 'y') || res.Header.Get(streamHeader) != "" {
			t.Fatalf("forwarded bytes on public relay (marked=%t, bytes=%d, err=%v)", marked, len(remaining), err)
		}
	}
}

func TestOfflineControlKeepsTrustedSocketUntilIdentityActuallyChanges(t *testing.T) {
	old := status{Phase: "online", Address: "http://100.88.12.5"}
	if got := continueListener(old, status{Phase: "reconnecting"}); got.Phase != "reconnecting" || got.Address != old.Address {
		t.Fatal("lost current peer access during a coordination service reconnect")
	}
	for _, phase := range []string{"starting", "login", "approval", "needs-https"} {
		if got := continueListener(old, status{Phase: phase}); got.Address != "" {
			t.Fatalf("held old listener while %s", phase)
		}
	}
	if got := continueListener(old, status{Phase: "online", Address: "http://100.88.12.6"}); got.Address == old.Address {
		t.Fatal("stale address")
	}
}

// Independent receiving-side contract. A receiver consumes a nonce only once,
// after authenticating the exact bytes that would be delivered upstream.
type wireRequest struct {
	method, target string
	header         http.Header
	body           []byte
}

func (q wireRequest) verify(secret string, now int64, seen map[string]bool) bool {
	get := func(field string) string { return q.header.Get("X-Mediary-" + field) }
	ts, nonce := get("Timestamp"), get("Nonce")
	at, e := strconv.ParseInt(ts, 10, 64)
	if e != nil || at < now-30000 || at > now+30000 || seen[nonce] || len(nonce) != 32 {
		return false
	}
	if _, e := hex.DecodeString(nonce); e != nil {
		return false
	}
	hash := "-"
	switch q.method {
	case "GET", "HEAD", "OPTIONS":
		if len(q.body) != 0 {
			return false
		}
	default:
		sum := sha256.Sum256(q.body)
		hash = hex.EncodeToString(sum[:])
	}
	if hash != get("Body-SHA256") {
		return false
	}
	input := strings.Join([]string{"mediary-tailnet-v1", get("Origin"), q.method, q.target, get("Peer"), get("Path"), ts, nonce, hash}, "\n")
	mac := hmac.New(sha256.New, []byte(secret))
	mac.Write([]byte(input))
	if !hmac.Equal([]byte(hex.EncodeToString(mac.Sum(nil))), []byte(get("Signature"))) {
		return false
	}
	seen[nonce] = true
	return true
}

func TestSignedBridge(t *testing.T) {
	const secret = "unit-test-secret"
	const target = "/api/%73ubtitles?b=1%2B&a=2&a=3;raw"
	received := make(chan wireRequest, 1)
	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		body, err := io.ReadAll(r.Body)
		if err != nil {
			t.Error(err)
		}
		received <- wireRequest{r.Method, r.RequestURI, r.Header.Clone(), body}
		w.WriteHeader(http.StatusNoContent)
	}))
	defer upstream.Close()
	for _, path := range []route{direct, peerRelay, privateDERP, derp, unknown} {
		check := func(context.Context, netip.Addr) route { return path }
		proxy := newProxy(upstream.URL, secret, "http://100.75.1.2", check, check)
		seen := make(map[string]bool)
		for _, method := range []string{"GET", "HEAD", "OPTIONS", "DELETE", "PATCH", "PUT", "POST", "POST"} {
			var body []byte
			if method == "POST" || method == "PATCH" || method == "PUT" {
				body = []byte("字幕\x00\r\n\xff")
			}
			r := httptest.NewRequest(method, target, bytes.NewReader(body))
			r.Host = "100.75.1.2:80"
			r.RemoteAddr = visitor.String() + ":8000"
			r.Header.Set("Origin", "http://100.75.1.2")
			for _, name := range []string{"Origin", "Signature", "Peer", "Path", "Body-SHA256", "Nonce", "Timestamp"} {
				r.Header.Add("X-Mediary-"+name, "forged")
				r.Header.Add("X-Mediary-"+name, "duplicate")
			}
			w := httptest.NewRecorder()
			proxy.ServeHTTP(w, r)
			if w.Code != 204 {
				t.Fatalf("unexpected %s status %d", method, w.Code)
			}
			request := <-received
			now := time.Now().UnixMilli()
			if request.target != target || request.method != method || !bytes.Equal(body, request.body) || request.header.Get("Origin") != "http://100.75.1.2" ||
				request.header.Get("X-Mediary-Path") != string(path) || request.header.Get("X-Mediary-Peer") != visitor.String() || !request.verify(secret, now, seen) {
				t.Fatalf("invalid bridge envelope for %s / %s, status %d", method, path, w.Code)
			}
			for k, v := range request.header {
				if strings.HasPrefix(k, "X-Mediary-") && len(v) != 1 {
					t.Fatal("ambiguous field", k)
				}
			}
			if request.verify(secret, now, seen) {
				t.Fatal("replayed nonce accepted")
			}
			ts, _ := strconv.ParseInt(request.header.Get("X-Mediary-Timestamp"), 10, 64)
			for _, clock := range []int64{ts + 30001, ts - 30001} {
				if request.verify(secret, clock, map[string]bool{}) {
					t.Fatal("timestamp outside window")
				}
			}
			for _, field := range []string{"Origin", "Peer", "Path", "Timestamp", "Nonce", "Body-SHA256", "Signature", "method", "target", "body", "body-and-hash"} {
				q := request
				q.header = q.header.Clone()
				switch field {
				case "method":
					q.method += "X"
				case "target":
					q.target += "&a=4"
				case "body", "body-and-hash":
					q.body = []byte("modified")
					if field == "body-and-hash" {
						digest := sha256.Sum256(q.body)
						q.header.Set("X-Mediary-Body-SHA256", hex.EncodeToString(digest[:]))
					}
				case "Timestamp":
					q.header.Set("X-Mediary-Timestamp", strconv.FormatInt(ts-1, 10))
				case "Nonce":
					q.header.Set("X-Mediary-Nonce", strings.Repeat("0", 32))
				default:
					q.header.Set("X-Mediary-"+field, "changed")
				}
				if q.verify(secret, now, map[string]bool{}) {
					t.Fatal("accepted changed " + field)
				}
			}
		}
	}
}

func TestParallelPrivateListeners(t *testing.T) {
	// Use Go's HTTPS fixture and its trusted client. Only the tsnet socket and
	// certificate provider are replaced; both HTTP servers and proxies are real.
	fixture := httptest.NewTLSServer(http.NotFoundHandler())
	defer fixture.Close()
	name := fixture.Certificate().DNSNames[0]
	client := fixture.Client()
	client.Timeout = 5 * time.Second
	client.Transport.(*http.Transport).TLSClientConfig.ServerName = name
	const ip = "http://100.77.8.9"
	dns := "https://" + name
	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		q := wireRequest{r.Method, r.RequestURI, r.Header, nil}
		if !q.verify("secret", time.Now().UnixMilli(), map[string]bool{}) {
			t.Error("signature failed")
		}
		io.WriteString(w, r.Header.Get("X-Mediary-Origin")+" "+r.Host)
	}))
	defer upstream.Close()
	sockets := map[string]string{}
	path := func(context.Context, netip.Addr) route { return direct }
	ls := privateListeners{
		servers: map[string]*http.Server{}, errs: make(chan error, 2),
		listen: func(network, port string) (net.Listener, error) {
			if network != "tcp" || (port != ":80" && port != ":443") {
				t.Fatalf("unexpected socket %s %s", network, port)
			}
			ln, err := net.Listen(network, "127.0.0.1:0")
			if err == nil {
				sockets[port] = ln.Addr().String()
			}
			return ln, err
		},
		certificate: func(*tls.ClientHelloInfo) (*tls.Certificate, error) { return &fixture.TLS.Certificates[0], nil },
		handler:     func(origin string) http.Handler { return newProxy(upstream.URL, "secret", origin, path, path) },
	}
	defer ls.update(t.Context(), status{})
	check := func(port, host, want string, code int) {
		t.Helper()
		scheme := "http"
		if port == ":443" {
			scheme = "https"
		}
		r, err := http.NewRequest("GET", scheme+"://"+sockets[port]+"/library?a=%2b", nil)
		if err != nil {
			t.Fatal(err)
		}
		r.Host = host
		r.Header.Set("X-Mediary-Origin", "http://untrusted.invalid")
		res, err := client.Do(r)
		if err != nil {
			t.Fatal(err)
		}
		defer res.Body.Close()
		b, err := io.ReadAll(res.Body)
		if err != nil || res.StatusCode != code || string(b) != want {
			t.Fatalf("port %s host %s: %v %d %q", port, host, err, res.StatusCode, b)
		}
	}
	pending := status{Phase: "needs-https", IPAddress: ip}
	both := status{Phase: "online", IPAddress: ip, Address: dns, CanHTTPS: true}
	if err := ls.update(t.Context(), pending); err != nil {
		t.Fatal(err)
	}
	httpServer := ls.servers[ip]
	if httpServer == nil || len(ls.servers) != 1 {
		t.Fatal("missing IP while obtaining certificate")
	}
	if err := ls.update(t.Context(), both); err != nil {
		t.Fatal(err)
	}
	if len(ls.servers) != 2 || ls.servers[ip] != httpServer {
		t.Fatal("did not keep IP listener")
	}
	check(":80", "100.77.8.9:80", ip+" 100.77.8.9", 200)
	check(":443", name+":443", dns+" "+name, 200)
	check(":80", name, "", 421)
	check(":443", "100.77.8.9", "", 421)
	reconnect := continueListener(both, status{Phase: "reconnecting"})
	if reconnect.IPAddress != ip || reconnect.Address != dns {
		t.Fatal("lost address on reconnect")
	}
	if err := ls.update(t.Context(), pending); err != nil {
		t.Fatal(err)
	}
	if len(ls.servers) != 1 || ls.servers[ip] != httpServer {
		t.Fatal("certificate loss interrupted IP access")
	}
	check(":80", "100.77.8.9", ip+" 100.77.8.9", 200)
	if err := ls.update(t.Context(), status{Phase: "login"}); err != nil || len(ls.servers) != 0 {
		t.Fatal("identity was not retired")
	}
}

func TestBridgeBodyBoundaries(t *testing.T) {
	dir := t.TempDir()
	t.Setenv("TMPDIR", dir)
	t.Setenv("TMP", dir)
	var calls atomic.Int32
	payload := bytes.Repeat([]byte{0, 1, 255, 4}, (32<<20)/4)
	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		calls.Add(1)
		size := 26 << 20
		if r.Method == "PUT" {
			size = 32 << 20
		}
		digest := sha256.Sum256(payload[:size])
		h := sha256.New()
		n, err := io.Copy(h, r.Body)
		if err != nil || n != int64(size) || r.ContentLength != n || !bytes.Equal(h.Sum(nil), digest[:]) ||
			r.Header.Get("X-Mediary-Body-SHA256") != hex.EncodeToString(digest[:]) || len(r.Trailer) != 0 || r.Header.Get("Expect") != "" {
			t.Error("changed multipart body or leaked trailers")
		}
		w.WriteHeader(204)
	}))
	defer upstream.Close()
	path := func(context.Context, netip.Addr) route { return peerRelay }
	proxy := newProxy(upstream.URL, "secret", "http://100.75.1.2", path, path)
	request := func(method string, body io.Reader, length int64, want int) {
		t.Helper()
		r := httptest.NewRequest(method, "/api/subtitles", body)
		r.Host = "100.75.1.2"
		r.RemoteAddr = visitor.String() + ":8000"
		r.ContentLength = length
		r.Header.Set("Content-Type", "multipart/form-data; boundary=test")
		if length == -1 {
			r.TransferEncoding = []string{"chunked"}
			r.Trailer = http.Header{"X-Mediary-Nonce": {"forged"}}
			r.Header.Set("Expect", "100-continue")
		}
		w := httptest.NewRecorder()
		proxy.ServeHTTP(w, r)
		if w.Code != want {
			t.Fatalf("%s (%d bytes): got %d want %d", method, length, w.Code, want)
		}
		if entries, err := os.ReadDir(dir); err != nil || len(entries) != 0 {
			t.Fatal("temporary upload left behind")
		}
	}
	request("POST", bytes.NewReader(payload[:26<<20]), -1, 204)
	request("PUT", bytes.NewReader(payload), 32<<20, 204)
	request("PUT", nil, 32<<20+1, 413)
	request("POST", io.MultiReader(bytes.NewReader(payload), strings.NewReader("x")), -1, 413)
	request("PATCH", strings.NewReader("short"), 300, 400)
	for _, method := range []string{"GET", "HEAD", "OPTIONS"} {
		request(method, strings.NewReader("x"), 1, 400)
		request(method, strings.NewReader("x"), -1, 400)
	}
	if calls.Load() != 2 {
		t.Fatal("rejected body reached upstream")
	}
}

type failingWriter struct{ err error }

func (w failingWriter) Write([]byte) (int, error) { return 0, w.err }

type failingReader struct{ err error }

func (r failingReader) Read([]byte) (int, error) { return 0, r.err }

func TestCopyStagedBodyErrorClassification(t *testing.T) {
	hash := sha256.New()
	if _, status := copyStagedBody(strings.NewReader("payload"), hash, failingWriter{err: errors.New("no space left")}, 1024); status != http.StatusInsufficientStorage {
		t.Fatalf("destination write error: got %d want %d", status, http.StatusInsufficientStorage)
	}
	var dst bytes.Buffer
	if _, status := copyStagedBody(failingReader{err: errors.New("client reset")}, hash, &dst, 1024); status != http.StatusBadRequest {
		t.Fatalf("source read error: got %d want %d", status, http.StatusBadRequest)
	}
	var okBuf bytes.Buffer
	n, status := copyStagedBody(strings.NewReader("ok"), hash, &okBuf, 1024)
	if status != 0 || n != 2 || okBuf.String() != "ok" {
		t.Fatalf("valid copy: got n=%d status=%d body=%q", n, status, okBuf.String())
	}
}
