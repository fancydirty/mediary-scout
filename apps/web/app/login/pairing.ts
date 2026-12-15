/** A fragment is never sent in an HTTP request. Remove it before exchanging it. */
export function watchLoginLink(receive: (code: string) => void) {
  function read() {
    const { location, history } = window;
    const code = /^#pair=([a-zA-Z0-9_-]{43})$/.exec(location.hash)?.[1];
    if (!code) return;
    history.replaceState(history.state, "", location.pathname);
    receive(code);
  }
  // Opening a second link while already on /login changes only the fragment.
  window.addEventListener("hashchange", read);
  read();
  return () => window.removeEventListener("hashchange", read);
}
