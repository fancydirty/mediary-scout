// Command mediary-tailnet owns the tailnet-only HTTP and optional TLS listeners.
// Its local parent provides the loopback target on stdin and owns its lifetime.
// Stdout is a private control pipe, never an application log.
package main

import (
	"bufio"
	"context"
	"crypto/tls"
	"encoding/json"
	"errors"
	"io"
	"log"
	"net"
	"net/http"
	"net/netip"
	"net/url"
	"os"
	"os/signal"
	"path/filepath"
	"slices"
	"strconv"
	"strings"
	"sync"
	"syscall"
	"time"

	"tailscale.com/client/local"
	"tailscale.com/ipn/ipnstate"
	"tailscale.com/tailcfg"
	"tailscale.com/tsnet"
)

type config struct {
	Directory string `json:"directory"`
	Port      int    `json:"port"`
	Secret    string `json:"secret"`
	HTTPS     bool   `json:"https"`
}
type status struct {
	Phase     string `json:"phase"`
	AuthURL   string `json:"authUrl,omitempty"`
	Address   string `json:"address,omitempty"`
	IPAddress string `json:"ipAddress,omitempty"`
	CanHTTPS  bool   `json:"canHttps,omitempty"`
}

func main() {
	log.SetOutput(io.Discard)
	scanner := bufio.NewScanner(os.Stdin)
	if !scanner.Scan() {
		os.Exit(2)
	}
	var cfg config
	if json.Unmarshal(scanner.Bytes(), &cfg) != nil || !filepath.IsAbs(cfg.Directory) || cfg.Port < 1 || cfg.Port > 65535 || len(cfg.Secret) != 43 {
		os.Exit(2)
	}
	ctx, cancel := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer cancel()
	go func() { scanner.Scan(); cancel() }()
	if run(ctx, cfg) != nil && ctx.Err() == nil {
		os.Exit(1)
	}
}

func address(st *ipnstate.Status, https bool) status {
	if st == nil {
		return status{Phase: "starting"}
	}
	switch st.BackendState {
	case "NeedsLogin", "NoState":
		u, err := url.Parse(st.AuthURL)
		if err == nil && u.Scheme == "https" && u.Host == "login.tailscale.com" && u.User == nil && strings.HasPrefix(u.Path, "/a/") {
			return status{Phase: "login", AuthURL: st.AuthURL}
		}
	case "NeedsMachineAuth":
		return status{Phase: "approval"}
	case "Running":
		if st.Self == nil || !st.Self.Online {
			return status{Phase: "reconnecting"}
		}
		name := strings.TrimSuffix(st.Self.DNSName, ".")
		available := st.CurrentTailnet != nil && st.CurrentTailnet.MagicDNSEnabled &&
			strings.HasSuffix(name, ".ts.net") && slices.Contains(st.CertDomains, name)
		var ipAddress string
		for _, ip := range st.TailscaleIPs {
			if netip.MustParsePrefix("100.64.0.0/10").Contains(ip) {
				ipAddress = "http://" + ip.String()
				break
			}
		}
		if https {
			if !available {
				return status{Phase: "needs-https", IPAddress: ipAddress}
			}
			return status{Phase: "online", Address: "https://" + name, IPAddress: ipAddress, CanHTTPS: true}
		}
		if ipAddress != "" {
			return status{Phase: "online", Address: ipAddress, IPAddress: ipAddress, CanHTTPS: available}
		}
	}
	return status{Phase: "starting"}
}

// A temporary control-plane outage alone does not break local WireGuard
// connectivity. Keep the listener, but continue checking each media path.
func continueListener(old, next status) status {
	if next.Phase == "reconnecting" && (old.Address != "" || old.IPAddress != "") {
		next.Address = old.Address
		next.IPAddress = old.IPAddress
		next.CanHTTPS = old.CanHTTPS
	}
	return next
}

type routes struct {
	lc     *local.Client
	mu     sync.Mutex
	warmed map[netip.Addr]time.Time
}

func (r *routes) current(ctx context.Context, ip netip.Addr) route {
	bound, stop := context.WithTimeout(ctx, time.Second)
	defer stop()
	st, err := r.lc.Status(bound)
	if err != nil {
		return unknown
	}
	path := routeFor(st, ip, nil)
	if path == derp {
		if dm, err := r.lc.CurrentDERPMap(bound); err == nil {
			path = routeFor(st, ip, privateRegions(dm))
		}
	}
	return path
}

// A newly used peer usually sends the SYN via DERP. Give it a short window
// to upgrade. The result of a probe is never used as blanket permission.
func (r *routes) initial(ctx context.Context, ip netip.Addr) route {
	path := r.current(ctx, ip)
	if path != derp {
		return path
	}
	r.mu.Lock()
	now := time.Now()
	if now.Before(r.warmed[ip]) {
		r.mu.Unlock()
		return path
	}
	for k, t := range r.warmed {
		if now.After(t) {
			delete(r.warmed, k)
		}
	}
	r.warmed[ip] = now.Add(15 * time.Second)
	r.mu.Unlock()

	ping, stop := context.WithTimeout(ctx, 650*time.Millisecond)
	_, _ = r.lc.Ping(ping, ip, tailcfg.PingDisco)
	stop()
	for _, wait := range []time.Duration{80, 220, 450} {
		select {
		case <-ctx.Done():
			return unknown
		case <-time.After(wait * time.Millisecond):
		}
		path = r.current(ctx, ip)
		if path.streams() {
			break
		}
	}

	return path
}

// The only production listen function is tsnet.Server.Listen. Each origin has
// its own server so changing DNS or certificate state cannot drop IP streams.
type privateListeners struct {
	servers     map[string]*http.Server
	listen      func(string, string) (net.Listener, error)
	certificate func(*tls.ClientHelloInfo) (*tls.Certificate, error)
	handler     func(string) http.Handler
	errs        chan error
}

func (ls *privateListeners) update(ctx context.Context, next status) error {
	for origin, s := range ls.servers {
		if origin != next.IPAddress && origin != next.Address {
			_ = s.Close()
			delete(ls.servers, origin)
		}
	}
	for _, origin := range []string{next.IPAddress, next.Address} {
		if origin == "" || ls.servers[origin] != nil {
			continue
		}
		port := ":80"
		name, secure := strings.CutPrefix(origin, "https://")
		if secure {
			port = ":443"
		}
		ln, err := ls.listen("tcp", port)
		if err != nil {
			return err
		}
		if secure {
			ln = tls.NewListener(ln, &tls.Config{MinVersion: tls.VersionTLS12, GetCertificate: func(hi *tls.ClientHelloInfo) (*tls.Certificate, error) {
				if !strings.EqualFold(hi.ServerName, name) {
					return nil, errors.New("unexpected service name")
				}
				return ls.certificate(hi)
			}})
		}
		server := &http.Server{Handler: ls.handler(origin), ReadHeaderTimeout: 15 * time.Second, ReadTimeout: 120 * time.Second, IdleTimeout: 75 * time.Second, MaxHeaderBytes: 16 * 1024}
		ls.servers[origin] = server
		go func() {
			if err := server.Serve(ln); err != nil && !errors.Is(err, http.ErrServerClosed) {
				select {
				case ls.errs <- err:
				case <-ctx.Done():
				}
			}
		}()
	}
	return nil
}

func run(ctx context.Context, cfg config) error {
	if err := os.MkdirAll(cfg.Directory, 0700); err != nil {
		return err
	}
	srv := &tsnet.Server{Dir: cfg.Directory, Hostname: "mediary", UserLogf: func(string, ...any) {}}
	lc, err := srv.LocalClient()
	if err != nil {
		return err
	}
	defer srv.Close()
	paths := routes{lc: lc, warmed: make(map[netip.Addr]time.Time)}
	dest := "http://127.0.0.1:" + strconv.Itoa(cfg.Port)
	out := json.NewEncoder(os.Stdout)
	listeners := privateListeners{
		servers: make(map[string]*http.Server), listen: srv.Listen, certificate: lc.GetCertificate, errs: make(chan error, 2),
		handler: func(origin string) http.Handler {
			return newProxy(dest, cfg.Secret, origin, paths.initial, paths.current)
		},
	}
	defer listeners.update(ctx, status{})
	var last status
	publish := func(current status) error {
		if current == last {
			return nil
		}
		if err := listeners.update(ctx, current); err != nil {
			return err
		}
		if err := out.Encode(current); err != nil {
			return err
		}
		last = current
		return nil
	}
	var retryCert time.Time
	for ctx.Err() == nil {
		child, stop := context.WithTimeout(ctx, 4*time.Second)
		st, e := lc.StatusWithoutPeers(child)
		stop()
		current := address(st, cfg.HTTPS)
		if e != nil {
			current = status{Phase: "reconnecting"}
		}
		current = continueListener(last, current)
		if name, https := strings.CutPrefix(current.Address, "https://"); https && current.Address != last.Address {
			// Keep the IP usable while the first certificate is pending, unavailable
			// or rate-limited. Never advertise the DNS address until issuance succeeds.
			pending := status{Phase: "needs-https", IPAddress: current.IPAddress, CanHTTPS: true}
			if err := publish(pending); err != nil {
				return err
			}
			if time.Now().Before(retryCert) {
				current = pending
			} else {
				obtain, done := context.WithTimeout(ctx, 90*time.Second)
				_, _, issueErr := lc.CertPair(obtain, name)
				done()
				if issueErr != nil {
					retryCert = time.Now().Add(time.Minute)
					current = pending
				}
			}
		}
		if err := publish(current); err != nil {
			return err
		}
		interval := time.Second
		if current.Phase == "online" {
			interval = 6 * time.Second
		}
		select {
		case <-ctx.Done():
			return nil
		case err := <-listeners.errs:
			return err
		case <-time.After(interval):
		}
	}
	return nil
}
