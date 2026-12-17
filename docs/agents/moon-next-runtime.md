# Embedded Next application bundles

Moon runs the user, reader and administration applications in separate child processes inside its existing container.
The parent retains authentication, API routes and the only public listener. Each child binds an ephemeral loopback
port; the parent streams the existing request and response without changing cookies, redirects or asset paths.
Next module registries must not be shared between these applications. Turbopack was observed resolving reader SSR
chunks relative to `user-next`; switching bundlers still produced cross-application module errors in the isolated
comparison. Keep the existing bundler and isolate processes instead of copying chunks or patching framework globals.

Validate this boundary with real built applications and simultaneous cold user/reader/admin requests, across fresh
test-container starts. Framework mocks and warm API status checks do not exercise the failing chunk-loader path.
Verify authenticated reader session/metadata/image responses, actual HTML and browser navigation, then compare the
user, reader and administration bundles. A child failure returns uncached 503 and bounded, coalesced subsequent
requests may restart that child. Startup has a deadline; parent shutdown disconnects and terminates child listeners.
Keep all browser traffic behind the parent and test streaming, cookies, response errors, startup failure and cleanup.

Next's server API is described in [custom servers](https://nextjs.org/docs/pages/guides/custom-server).

## Profile and operations

ProfilePageClient owns tab navigation and the recent-cover banner. PersonalKeys is dynamically mounted only on its tab. Keep secrets out of bootstrap, persistent JSON, navigation state and logs. Profile activity uses a scoped Vault aggregate plus at most 20 compact card IDs. History is current read state, not an event ledger.

AdminShell groups authorized routes by task. Operations uses the Sage snapshot with short coalescing, redacted counters and stale markers. All actions still go through the matching domain guard. LibraryRepairs sends one reviewed selection at a time. Discord previews are invalidated by a changed snapshot or draft. MemberSecurity requires users root and its own target check.
