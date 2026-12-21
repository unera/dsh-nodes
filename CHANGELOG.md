# Changelog

All notable changes to this project are documented here.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and this
project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [0.4.24] - 2026-12-20
### Fixed
- **Every other table in the admin panel was laid out as if it were the node list.** The fixed
  column widths (`5 / 26 / 33 / 31 / 5 %`) and the `1%`/`nowrap` first column came with the
  fixed table layout and were global, so the audit, API, general settings and current
  connections tables all got the node list's proportions: in the general settings the label and
  the value overlapped, in the audit the command column was squeezed to one letter per line and
  the time was cut by the status. Each table now has its own class (`.nodes`, `.api`,
  `.audit`, `.settings`, `.conn`, `.pending`) and its own column widths.

## [0.4.26] - 2026-12-21
### Added
- `409 client-epoch-stale` (announce and commands) now carries the server-known `client_epoch` in the
  response body. A client that lost its own counter (for example after switching from the JS client
  with `state.sqlite` to the C client with `state.json`) can adopt the server's number, increment it
  and announce again instead of giving up.

## [0.4.25] - 2026-12-21
### Fixed
- **Nodes with an open socket were shown offline.** `nodes_list`, the approval-target check and the
  API catalog still compared `last_seen` with `aliveTimeoutSeconds`; with a stretched ping (or simply
  no commands for a minute) the timestamp goes stale while the WebSocket is alive. They now ask the
  socket presence first and only fall back to `last_seen` when there is no presence source.

## [0.4.23] - 2026-12-18
### Fixed
- **The pending enrollments table in the admin panel was unreadable.** It shared the column
  widths of the node list (and the node list's `1%`/`nowrap` first column), so the name and
  the short id overlapped and the action buttons were cut off; the pending table now has its
  own column widths, wraps the name cell and keeps both buttons in one line. The IP column
  header used the section title instead of an address label.

## [0.4.22] - 2026-12-18
### Fixed
- **A higher `client_epoch` is remembered on announce before any refusal.** It used to be
  written only as part of a successful `store.announce()`, so a client that announced with a
  wrong server `epoch` (or a bad declaration) and a newer counter had its counter forgotten —
  the server kept refusing it as stale forever. Now the higher counter is stored and the
  node's connection counters are reset as soon as it arrives, before the refusal checks; a
  lower counter is still refused with `409 client-epoch-stale` and nothing is forgotten.
  `commands` and the `state` frame only check it, announce remembers it.

## [0.4.21] - 2026-12-09
### Added
- **`acceptFrom` — who may ask this device.** The node that shows approval questions decides
  whose questions it shows: `null` (anyone), `[]` (nobody) or a list of node ids. A question
  from a node outside the list is refused with `sandbox_denied` before it reaches the queue,
  so the owner of the asking node cannot push a question onto a device that does not expect it.
  The panel has the list in the node form.
- **`hidden` in the approval question**: `{session, sessionTitle, turn, node, mode, callId}`.
  The dialog never shows it and returns it untouched, which lets the device remember a grant
  per session or per turn without widening the visible dialog contract.

### Notes
- `turn` is the host's turn number, read from the newest event carrying `data.turn` in the
  session log. `rootCallId` could not serve this purpose: for a tool call it equals `callId`,
  so a grant keyed by it would never match twice.
- `sessionTitle` is always `null` for now: neither the session header nor the log carries a
  session title, and the first message of a session can be a service one.

## [0.4.15] - 2026-12-08
### Added
- **The answering device chooses who may ask it.** The node form has a list of devices whose
  approval questions this device agrees to show. `null` (all of the current peers ticked) keeps
  the old behaviour and also accepts nodes added later; an empty list accepts nobody. A question
  from a node that is not in the list fails with `sandbox_denied` before anything is queued —
  the owner of the answering device decides, not the owner of the asking one.
- `acceptFrom` in the admin API: an array of node ids or `null`; unknown ids are refused.

## [0.4.10] - 2026-12-08
### Added
- **An approval question carries its own context.** `#INTERNAL.APPROVE` now has
  `args.hidden = {session, sessionTitle, turn, node, mode}`: the dialog never shows it and
  returns it untouched, so the device can remember a grant per session or per turn and name
  the conversation instead of showing an identifier. `sessionTitle` comes from the `sessions`
  service when the host can name the session, and is `null` otherwise — the device then falls
  back to the question text.

## [0.4.9] - 2026-12-08
### Fixed
- **The panel is built from `src/client` again.** 0.4.8 shipped a bundle edited in place, so the
  built file and its sources disagreed and CI caught it. `npm run build:client` regenerates
  `lib/client.js` from `src/client`, and `test/client-build.test.mjs` keeps them equal.

## [0.4.8] - 2026-12-08
### Added
- **The approval channel is named `dsh-node`** instead of `dialog`: "ask another device of this
  DSH". `dialog` is still accepted and read as the same thing, so an installed client or an old
  database is not broken by the rename.
- **The channel belongs to the device, the redirection belongs to the owner.** `approver`
  (`none`, `local`, `server`, `dsh-node`) comes from the client in `announce` — only the device
  knows whether it can ask a human at all. The panel chooses `approverNode`: WHERE the question
  is redirected, with the node itself as the default, which is exactly `local`.
- **`approverNodeId` in `announce`**: a client may suggest a redirection target. It fills an
  empty field only; once the owner has chosen in the panel, the panel wins.

### Fixed
- The nodes table no longer stretches past the settings panel: long API names wrap instead of
  pushing the right edge out of the window.

## [0.4.7] - 2026-12-08
### Added
- **A question about wider access can be asked on another device.** `approver: dialog` plus the
  new node field `approverNode` send the `#INTERNAL.APPROVE` question to that device (a phone in a
  pocket) instead of the machine that runs the command. The address is the owner's decision and is
  set in the panel: a client announcing itself never changes it. If the device is offline when the
  question is due, the call fails with `sandbox_denied` at once instead of waiting for it to
  appear.
- **`nodes_call.approveTimeout`** — how many seconds to wait for the human (0 means "until the
  call is cancelled", the ceiling is `approvalTtlSeconds`). Short values are what makes the
  question debuggable: a missed question no longer holds the call overnight.
- **`announce` answers `node`** — the node's own id. A device uses it to tell a question about
  itself from a question about another machine.
- **`args.for = {node, name}`** in `#INTERNAL.APPROVE` — whose permission is being asked. The
  name is the one a person uses (`node.name`), not a stale alias.
- **`outcome` in the answer** — `allow`, `deny`, `closed`, `timeout`, `cancelled`, `failed`. Old
  clients that send only `approved` keep working; the difference between "said no" and "did not
  answer" is then simply not invented.

### Changed
- The refusal text has one shape: what was asked (node, mode, ceiling, start mode) and what the
  person did — refused, closed the window, did not answer in N seconds, or there was nobody to
  ask.
- The question's TTL is the wait itself: a dialog on a phone never outlives the interest in it.
- Cancelling the call cancels the question in the queue that holds it, not in the queue of the
  node that runs the command.

## [0.4.6] - 2026-11-30
### Fixed
- **The node route answers JSON again on DSH 0.2.3 and later.** The web server gained an
  authorization policy for registered routes, and its default is `required`: a request without a
  DSH session is now refused with a bare `401 unauthorized` before the route handler runs. A node
  has no session and never will — it arrives with a Bearer token of its own, which this plugin
  checks on every request — so both the API prefix and the presence WebSocket upgrade are
  registered with `auth: 'anonymous'`. Without it every node was stuck reconnecting to a route
  that could not read the token it was carrying. Older hosts ignore the field.

## [0.4.5] - 2026-11-22
### Fixed
- **A waiting caller is no longer lost when the event loop empties.** The timeout timer of a
  queued command is `unref`'d — deliberate, so that a command nobody waits for does not keep the
  process alive. But a caller that *does* wait (a plugin through `nodes.call`, for example) then
  depended on something else keeping the loop busy: on node 22 the loop had nothing left, node
  ended the process under the pending promise, and the answer came back as
  `Promise resolution is still pending but the event loop has already resolved`. The wait now
  holds the loop itself, one second past its own deadline, and releases it when the answer or the
  timeout arrives. Found by CI: seven `call` tests were cancelled on node 22 while node 24 passed.

## [0.4.4] - 2026-11-22
### Added
- **A node can download and upload its own naming.** `GET /v1/naming` returns the name and the
  aliases the server holds for this node; `PUT /v1/naming` replaces them. Needed by the Android
  client, which now keeps its own copy of the naming: editing it there changes nothing on the
  server, and these two routes are the explicit "download from the server" and "send to the
  server" buttons. Both are behind the node token, like every other node route.
- The rules of a naming change live in `lib/naming.mjs` and are shared: the name is always an
  alias, `aliases` is a full replacement, another node's alias comes back in `rejected`, another
  node's name is `409 alias_taken`. The admin panel's `updateNode` calls the same module instead
  of carrying a second copy of those rules — and now refuses a non-string `name` and an alias
  longer than 64 characters instead of quietly ignoring or storing them.

## [0.4.3] - 2026-11-19
### Fixed
- **A host path from a command is checked against the session that issued it.** `nodes_call` could
  name any `hostPath`, and the transfer endpoint wrote that file as the server process — the host
  side of a copy had no permission check at all. The command now carries the session's allowed
  directories (`hostRoots`), decided where the session still exists, and the transfer refuses a
  command without that stamp instead of trusting it.
- **Paths are canonical before they are compared.** The old check was a string prefix, so `..`
  walked out of the directory and a symlink pointed out of it; `/tmp/work-evil` also passed for
  `/tmp/work`. `lib/paths.mjs` resolves the existing part of a path through `realpath`, appends the
  rest, and compares the result with a separator — and the canonical path is what gets opened, so
  the checked path and the used path are the same string.
- The voice upload route and the voice commands stamp their authority too: their paths are computed
  by the server, and the transfer layer no longer has a way to skip the check.

## [0.4.2] - 2026-11-17
### Changed
- **"Удалить узел 21?" names the node.** The delete dialog used to print the bare id, which is
  the kind of label one confirms without reading — the token revoke dialog next to it already
  named the device. It now says «Удалить узел «matrix.uvw.ru» (id 21)?», with a separate wording
  for a node that has no name yet, in all three languages.

A version number is a commit that bumps `package.json`; git tags are not kept for every
release, so the history of a version is the range between two such commits.

**Which versions were actually published:** the registry has `0.3.25`, then `0.4.x`.
Versions `0.3.26`–`0.3.40` exist only as commits in this repository — they were written down
here while the package was not being published, and the sections below are kept as history,
not as releases. A consumer comparing this file with npm should read the delta as
`0.3.25 → 0.4.0`, not as forty releases.

## [0.4.1] - 2026-11-16

### Fixed
- The "events allowed" checkbox in the node form was stretched to the full width by the
  shared `input { width: 100% }` rule, so it sat centred on its own line. A checkbox now
  keeps its own size.

## [0.4.0] - 2026-11-16

### Added

- `CHANGELOG.md`, with the history of 0.3.26–0.3.40 reconstructed from the commits.
- A node has an owner-controlled switch for device events: the column
  `events_enabled INTEGER NOT NULL DEFAULT 0`, `eventsEnabled` in `nodeView`, the operation
  `{op: "events", id, body: {enabled}}` (and `/nodes/{id}/events`), and a checkbox
  "Events allowed" on the node's page in the panel. `updateNode` takes the same flag as
  `events_enabled`, a boolean normalised to 0/1.
- The panel's explanation names exactly what the switch covers — `notify-button`,
  `notify-session`, `new-session`, `voice-warmup`, `bug-report` and the legacy `voice.want` —
  and says that voice recordings (`/v1/upload-file?type=voice`) and commands keep working.
  A node with the switch off gets a grey `events off` badge, not a failure mark.
- `updateNode` refuses an unknown field with `400` instead of ignoring it: a typo like `events`
  used to look applied while nothing changed.

### Changed

- **breaking for existing nodes:** a node no longer widens its own permissions. `announce`
  used to let a device ask for `access`, `base`, `allowEscalation` and `approver`, and the
  request was honoured; after this release those fields are ignored and the node stays inside
  the ceiling its owner set. A device that was running with wider rights than the admin panel
  shows comes back to the owner's limit on the next announce.
- **breaking for existing nodes:** events are now off unless the owner allows them. The column
  defaults to `0`, so **after the upgrade every node that already exists stops accepting
  events** until the switch is turned on: `/v1/events` answers `403 events_disabled` for
  `notify-button`, `notify-session`, `new-session`, `voice-warmup`, `bug-report` and the legacy
  `voice.want`. Nothing else changes — the socket stays up, commands run, `/v1/state` and
  `/v1/commands` answer, and recordings still arrive at `/v1/upload-file?type=voice`. A voice
  plugin therefore stops receiving `voice-warmup` and `new-session` on its own nodes.
- `test/voice-upload.test.mjs`: its `stand()` now allows events on the node explicitly. Those
  tests are about the event routes, and the default they relied on no longer exists.

- `PUT /v1/announce` can no longer widen a node's permissions. `access`, `base`,
  `allowEscalation` and `approver` are written by both the admin panel and the node, so one
  side has to win: the owner does. An announcement narrows and never widens, and what was
  refused comes back in the answer's `warnings` (log line `policy-narrowed`).
- The admin API accepts `base` and `approver`, and refuses values it does not know instead of
  storing them. `access` takes both spellings (`ro` and `read-only`) and keeps the DSH one —
  a `ro` used to reach SQLite and fail its CHECK constraint.
- `spec/openapi.yaml`: `/v1/events` describes the real vocabulary (`type`, its `enum` and the
  fields of each type) instead of `required: [session, text]`; `/v1/upload-file` knows
  `type=voice` with `filetype`, `id` and `synth`; `/v1/download-file` documents which commands
  may serve a file. The machine-readable list lives in `x-device-events`.
- `README.md` and `docs/guide.ru.md`: the package *is* published to npm, the route list matches
  the code (no `/v1/catalog`, the device routes are there), the event types are the real ones,
  and the admin routes are the `/api/dsh-nodes/*` ones behind the DSH login.

### Fixed

- A pipe (`pipeFromDevice`) whose command was closed without a verdict left its
  `<hostPath>.inprogress` on disk — up to `maxTransferBytes` per lost pipe — and kept one entry
  in the server's `pendingPipes` map forever. The queue now reports every abandonment
  (`timeout`, `lost`, `expired`, `cancelled`, `node_restarted`) and one function closes both the
  file and the entry.
- `test/schema.test.mjs` looked for the client repository one directory too high, so the
  cross-repository check was skipped for ever. It compares against `x-client-methods` now and
  skips only when the sibling checkout is really absent, naming the path it tried.
- The admin JSON body (`/api/dsh-nodes/op`) is read under `maxBodyBytes` like the node routes:
  413 before the whole thing is in memory, 400 for a body that is not a JSON object.

### Documentation

- `docs/device-events.md` describes `{"voice":{"want":"record"}}` — deprecated, still
  supported, and the only shape without a `type`.
- `README.md` and `docs/guide.ru.md`: the events switch, its default and what an upgrade does to
  a node that is already connected; `docs/device-events.md` describes the `403
  events_disabled` answer and that a recording is not an event.

## [0.3.40] - 2026-11-15

### Fixed

- The legacy "I want to talk" branch (`{"voice":{"want":"record"}}`) read `sessionId` above its
  own declaration: every installed client that still sent that shape got a 500. It is answered
  by `acceptVoiceWant` again.
- A recording pushed with `type=voice` has its own ceiling: the JSON body limit no longer
  applies to it, `maxTransferBytes` does.

## [0.3.39] - 2026-11-15

### Added

- `type: "voice-warmup"`: the person opened the voice screen, so the host may warm its model up
  before the first words. Nothing is delivered, the host emits `dsh-nodes/voice-warmup`.

## [0.3.38] - 2026-11-15

### Added

- `type: "bug-report"`: the app reports its own degradation (`kind`, `text`, `app`). The host
  emits `dsh-nodes/bug-report`; the report itself never becomes a session message.

### Documentation

- `docs/device-events.md` describes the `bug-report` event.

## [0.3.37] - 2026-11-14

### Added

- A voice command (`voice.answer`, `voice.play`) may serve its own file over
  `POST /v1/download-file`: the answer is the only live command, and without this the device
  could not download the audio the answer points at.

## [0.3.36] - 2026-11-14

### Added

- One vocabulary for device events: `type` on `POST /v1/events` (`notify-button`,
  `notify-session`, `new-session`, `voice-warmup`, `bug-report`, `form`), with the legacy
  `notify` and a body without `type` read by their fields and logged once as a guess.

### Documentation

- `docs/device-events.md` becomes the single reference for messages a device starts itself.

## [0.3.35] - 2026-11-14

### Added

- `type: "new-session"`: the device starts a new conversation without text and without naming
  a session.

## [0.3.34] - 2026-11-14

### Added

- The device chooses who speaks the answer: `synth=host` makes the host synthesize the audio,
  `synth=device` (the default, and what a typo becomes) means the phone reads the text itself.

## [0.3.33] - 2026-11-14

### Added

- The client's record and send times (`x-record-start`, `x-record-stop`, `x-sent-at`) travel
  with the voice event as `at: {recordStart, recordStop, sentAt, receivedAt}`; a nonsense
  value is ignored, never a reason to refuse a recording.

## [0.3.32] - 2026-11-13

### Added

- Devices push their own recordings: `POST /v1/upload-file?type=voice` with no `seq` and no
  command. The path is chosen by the server, the write is atomic, and the host emits
  `dsh-nodes/voice`.
- Event types on `POST /v1/events`: an event is no longer only a button press.

## [0.3.31] - 2026-11-13

### Added

- `devices()` on the `nodes` service: the roster of known devices for pickers and settings
  pages, without waking a single one of them.

## [0.3.30] - 2026-11-13

### Added

- The `nodes` service for other plugins: the same queue and audit trail as the tools, without
  the approval dialogue a tool call goes through.
- A `voice-want` event: the device asks to be listened to, and the host emits
  `dsh-nodes/voice-want` for whichever plugin cares.

## [0.3.29] - 2026-11-13

### Fixed

- Confirming a request from a device that is already known revives that node: it keeps its
  name, aliases and rights and gets a fresh token, instead of appearing as a twin `A059P-2`
  while the old one stays dead in the list.

## [0.3.28] - 2026-11-13

### Fixed

- The "requests without a code" section is rendered again, and hides only while there is
  nothing in it: a node waiting for confirmation has somewhere to appear.

## [0.3.27] - 2026-11-13

### Changed

- Revoking a token asks about the device by name («Отозвать токен у устройства «Телефон»
  (id 17)?»): a bare node number is a label one confirms without reading.

## [0.3.26] - 2026-11-11

### Changed

- The connections table shows results and requests as a pair, not one number: twenty requests
  and two results is a different node from one request and one result.

## [0.3.25] - 2026-11-11

The version published on npm; this changelog starts one release after it.

### Changed

- Transfers are bounded by `maxTransferBytes`, not by the JSON body limit.
