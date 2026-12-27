-- ProjectAVR schema.
--
-- Every table here is read far more than it is written, and nothing in the app
-- tier caches user state in process memory, so any number of app nodes can sit
-- in front of this database without coordinating with each other.

PRAGMA journal_mode = WAL;      -- readers never block on the writer
PRAGMA foreign_keys = ON;
PRAGMA synchronous = NORMAL;    -- WAL makes full fsync-per-commit unnecessary

CREATE TABLE IF NOT EXISTS users (
    id              TEXT PRIMARY KEY,
    email           TEXT NOT NULL UNIQUE COLLATE NOCASE,
    password_hash   TEXT NOT NULL,
    display_name    TEXT NOT NULL,

    -- 'viewer' | 'creator' | 'admin'
    role            TEXT NOT NULL DEFAULT 'viewer',

    -- Opaque per-user token embedded in the DeoVR/Play'a feed URL. Those
    -- players have no login flow, so the URL itself has to carry identity.
    feed_token      TEXT NOT NULL UNIQUE,

    -- Consent to marketing email, and only marketing email. 0 unless the
    -- person ticked a box, because the regimes that care about this treat an
    -- unticked box and a pre-ticked one as the same non-answer.
    --
    -- Nothing transactional consults it. A receipt, a security notice or the
    -- result of an identity check is sent to an account that opted out of
    -- marketing exactly as it is to one that opted in - see
    -- `server/mail/templates.js`.
    marketing_emails INTEGER NOT NULL DEFAULT 0,

    disabled        INTEGER NOT NULL DEFAULT 0,
    created_at      TEXT NOT NULL DEFAULT (datetime('now')),
    updated_at      TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE INDEX IF NOT EXISTS idx_users_role ON users (role);

-- Refresh tokens are stored (hashed) so sessions can be revoked. Access tokens
-- are stateless JWTs and deliberately are not stored - that is what keeps the
-- hot auth path from touching the database at all.
CREATE TABLE IF NOT EXISTS refresh_tokens (
    id              TEXT PRIMARY KEY,
    user_id         TEXT NOT NULL REFERENCES users (id) ON DELETE CASCADE,
    token_hash      TEXT NOT NULL UNIQUE,
    expires_at      TEXT NOT NULL,
    revoked_at      TEXT,
    user_agent      TEXT,
    created_at      TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE INDEX IF NOT EXISTS idx_refresh_user ON refresh_tokens (user_id);
CREATE INDEX IF NOT EXISTS idx_refresh_expiry ON refresh_tokens (expires_at);

CREATE TABLE IF NOT EXISTS titles (
    id              TEXT PRIMARY KEY,
    creator_id      TEXT NOT NULL REFERENCES users (id) ON DELETE CASCADE,

    slug            TEXT NOT NULL UNIQUE,
    title           TEXT NOT NULL,
    synopsis        TEXT,
    genre           TEXT,
    studio          TEXT,
    year            INTEGER,

    -- Playback layout. Mirrors src/catalog/media-format.js exactly.
    projection      TEXT NOT NULL DEFAULT 'flat',
    stereo          TEXT NOT NULL DEFAULT 'mono',
    fisheye_fov     INTEGER,
    lens            TEXT,

    duration        REAL NOT NULL DEFAULT 0,
    width           INTEGER,
    height          INTEGER,
    size_bytes      INTEGER,

    -- Pipeline state, distinct from `visibility`:
    -- 'draft' | 'uploading' | 'processing' | 'ready' | 'published' | 'failed'
    status          TEXT NOT NULL DEFAULT 'draft',
    status_detail   TEXT,

    -- 'public' | 'unlisted' | 'private'
    visibility      TEXT NOT NULL DEFAULT 'private',

    -- Storage keys, not URLs. URLs are minted per request so they can be
    -- signed, expiring, and pointed at whichever CDN edge is in front today.
    source_key      TEXT,
    hls_key         TEXT,
    poster_key      TEXT,
    backdrop_key    TEXT,

    -- What packaging actually produced: a JSON array of renditions, each with
    -- its height, bitrate, codec and storage keys. JSON rather than a child
    -- table because nothing ever queries *across* renditions - they are read
    -- whole, with their title, to build a quality menu, and a row per rung
    -- would turn every catalog build into a join for data that is never
    -- filtered on. Written once by the packager and otherwise immutable.
    renditions      TEXT,

    created_at      TEXT NOT NULL DEFAULT (datetime('now')),
    updated_at      TEXT NOT NULL DEFAULT (datetime('now')),
    published_at    TEXT
);

CREATE INDEX IF NOT EXISTS idx_titles_creator ON titles (creator_id);
CREATE INDEX IF NOT EXISTS idx_titles_browse ON titles (status, visibility, published_at DESC);
CREATE INDEX IF NOT EXISTS idx_titles_projection ON titles (projection, stereo);

-- Resume position. One row per viewer per title; the browse UI reads these in
-- a single query rather than one per card.
CREATE TABLE IF NOT EXISTS watch_progress (
    user_id         TEXT NOT NULL REFERENCES users (id) ON DELETE CASCADE,
    title_id        TEXT NOT NULL REFERENCES titles (id) ON DELETE CASCADE,
    position        REAL NOT NULL DEFAULT 0,
    completed       INTEGER NOT NULL DEFAULT 0,
    updated_at      TEXT NOT NULL DEFAULT (datetime('now')),
    PRIMARY KEY (user_id, title_id)
);

CREATE INDEX IF NOT EXISTS idx_progress_user ON watch_progress (user_id, updated_at DESC);

CREATE TABLE IF NOT EXISTS my_list (
    user_id         TEXT NOT NULL REFERENCES users (id) ON DELETE CASCADE,
    title_id        TEXT NOT NULL REFERENCES titles (id) ON DELETE CASCADE,
    created_at      TEXT NOT NULL DEFAULT (datetime('now')),
    PRIMARY KEY (user_id, title_id)
);

-- Append-only view log. Rolled up into per-title counters by a periodic job so
-- the creator dashboard never scans the raw table.
CREATE TABLE IF NOT EXISTS view_events (
    id              INTEGER PRIMARY KEY AUTOINCREMENT,
    title_id        TEXT NOT NULL REFERENCES titles (id) ON DELETE CASCADE,
    user_id         TEXT REFERENCES users (id) ON DELETE SET NULL,
    seconds_watched REAL NOT NULL DEFAULT 0,
    created_at      TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE INDEX IF NOT EXISTS idx_views_title_day ON view_events (title_id, created_at);

CREATE TABLE IF NOT EXISTS title_stats (
    title_id        TEXT PRIMARY KEY REFERENCES titles (id) ON DELETE CASCADE,
    views           INTEGER NOT NULL DEFAULT 0,
    seconds_watched REAL NOT NULL DEFAULT 0,
    updated_at      TEXT NOT NULL DEFAULT (datetime('now'))
);

-- Tracks an in-flight upload so a resumed or abandoned transfer can be
-- reconciled without leaving an orphaned title behind.
CREATE TABLE IF NOT EXISTS uploads (
    id              TEXT PRIMARY KEY,
    title_id        TEXT NOT NULL REFERENCES titles (id) ON DELETE CASCADE,
    creator_id      TEXT NOT NULL REFERENCES users (id) ON DELETE CASCADE,
    storage_key     TEXT NOT NULL,
    original_name   TEXT,
    bytes_expected  INTEGER,
    bytes_received  INTEGER NOT NULL DEFAULT 0,

    -- 'pending' | 'complete' | 'aborted'
    status          TEXT NOT NULL DEFAULT 'pending',
    created_at      TEXT NOT NULL DEFAULT (datetime('now')),
    updated_at      TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE INDEX IF NOT EXISTS idx_uploads_creator ON uploads (creator_id, status);

/* ------------------------------------------------------ identity verification -- */
--
-- Creators are identity-checked against a government document and a live face
-- before they may broadcast, and face-checked again each time they sign in from
-- the capture app.
--
-- READ THIS BEFORE ADDING A COLUMN.
--
-- Not one of these tables stores a biometric identifier. No face image, no
-- template, no embedding, no document scan. Everything below is either an
-- opaque reference issued by the verification provider, or non-biometric
-- metadata about a decision that was made elsewhere. That is a deliberate
-- design constraint, not an omission:
--
--   * Illinois BIPA attaches a private right of action and statutory damages
--     per violation to *possessing* a biometric identifier. Not possessing one
--     is the only reliable way to be outside it.
--   * GDPR Article 9 treats biometrics used for identification as special
--     category data, with a correspondingly heavy processing regime.
--   * A database breach here leaks reference strings that are worthless
--     without the provider's credentials, rather than the faces of every
--     creator on the platform.
--
-- If a face ever needs to be compared, it is sent to the provider and the
-- provider answers. We store the answer.

CREATE TABLE IF NOT EXISTS creator_verifications (
    user_id             TEXT PRIMARY KEY REFERENCES users (id) ON DELETE CASCADE,

    -- 'persona' | 'mock'. Recorded per row so a provider migration can run
    -- incrementally instead of invalidating everyone at once.
    provider            TEXT NOT NULL,

    -- The provider's handle for this person. Opaque to us, and the only thing
    -- that makes a later face check possible.
    provider_subject_id TEXT,

    -- The enrolment attempt itself, kept for support and dispute handling.
    provider_inquiry_id TEXT,

    -- 'unstarted' | 'pending' | 'verified' | 'rejected' | 'expired'
    status              TEXT NOT NULL DEFAULT 'unstarted',
    decline_reason      TEXT,

    -- Non-biometric facts about the document, for audit and for jurisdictions
    -- that require knowing which country's document was accepted.
    document_country    TEXT,
    document_type       TEXT,

    -- Age is stored as a *decision*, not a birth date: the only question the
    -- platform needs answered is whether they were over 18 at verification.
    -- A birth date would be personal data we have no other use for.
    adult_confirmed     INTEGER NOT NULL DEFAULT 0,

    -- BIPA and GDPR both require informed consent recorded *before* collection.
    -- The version pins which disclosure text they actually agreed to, so a
    -- later rewrite of that text cannot be applied retroactively.
    consent_version     TEXT,
    consent_at          TEXT,
    consent_ip          TEXT,

    verified_at         TEXT,

    -- Verification is not forever. A creator whose check has lapsed re-enrols.
    expires_at          TEXT,

    created_at          TEXT NOT NULL DEFAULT (datetime('now')),
    updated_at          TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE INDEX IF NOT EXISTS idx_verifications_status ON creator_verifications (status, expires_at);

-- A sign-in on the capture app, waiting for a face check in the creator's
-- browser.
--
-- The check deliberately does not happen on the phone. The browser already
-- holds an authenticated session the server issued, it is a better place to run
-- a camera flow than inside a capture app that is about to take over both
-- cameras, and it means the phone never handles a face at all.
CREATE TABLE IF NOT EXISTS broadcast_challenges (
    id                  TEXT PRIMARY KEY,
    user_id             TEXT NOT NULL REFERENCES users (id) ON DELETE CASCADE,

    -- Four characters, shown on the phone and again in the browser.
    --
    -- This is not decoration. Without it, anyone who has the creator's password
    -- can start a challenge from their own phone, and the real creator - who is
    -- looking at a browser prompt that says only "verify your face to start
    -- broadcasting" - approves the attacker's session with their own face. The
    -- code is the only thing that lets them notice.
    code                TEXT NOT NULL,

    -- 'pending' | 'approved' | 'denied' | 'expired' | 'consumed'
    status              TEXT NOT NULL DEFAULT 'pending',

    -- Shown in the browser prompt so the creator can see what they are
    -- approving. Self-reported by the phone and therefore untrusted; it is
    -- displayed, never acted on.
    device_label        TEXT,
    device_ip           TEXT,

    -- The provider's face-check reference for this attempt.
    provider_ref        TEXT,
    decline_reason      TEXT,

    created_at          TEXT NOT NULL DEFAULT (datetime('now')),
    expires_at          TEXT NOT NULL,
    resolved_at         TEXT
);

CREATE INDEX IF NOT EXISTS idx_challenges_user ON broadcast_challenges (user_id, status, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_challenges_expiry ON broadcast_challenges (expires_at);

-- What the phone actually broadcasts with, once a face check has passed.
--
-- This replaces the single shared `AVR_LIVE_KEY` for verified deployments. That
-- key identifies nobody: every phone presents the same secret, so an ingest
-- session cannot be attributed to a creator, and revoking one phone means
-- re-pairing all of them. A grant is per-creator, short-lived, single-use, and
-- traceable to the face check that produced it.
--
-- There was a period where this was a durable `broadcast_keys` row instead - an
-- API key with no expiry, revoked by hand. That is the conventional design and
-- it is wrong for this credential: it moves the face check to enrolment time,
-- so the question it answers becomes "did this account verify once" rather than
-- "is the verified person the one about to go on air". The inconvenience of
-- re-earning a grant is the control. See docs/IDENTITY.md.
CREATE TABLE IF NOT EXISTS broadcast_grants (
    id                  TEXT PRIMARY KEY,
    user_id             TEXT NOT NULL REFERENCES users (id) ON DELETE CASCADE,
    challenge_id        TEXT REFERENCES broadcast_challenges (id) ON DELETE SET NULL,

    -- SHA-256, never the raw token, on the same reasoning as refresh_tokens:
    -- a stolen database should not yield working credentials.
    token_hash          TEXT NOT NULL UNIQUE,

    expires_at          TEXT NOT NULL,

    -- Set when a broadcast actually starts with it. A grant is good for one
    -- session, so a token captured in flight cannot be replayed into a second.
    consumed_at         TEXT,
    revoked_at          TEXT,
    created_at          TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE INDEX IF NOT EXISTS idx_grants_user ON broadcast_grants (user_id, expires_at);

-- Superseded by `broadcast_grants` above and no longer read or written.
--
-- Left in place rather than dropped because there is no migration system here:
-- schema.sql is replayed on every open and every statement in it is
-- CREATE ... IF NOT EXISTS, so a DROP would run against live databases on every
-- restart and take real rows with it. An empty table is the cheaper mistake.
--
-- Rows here, if a deployment has any, are durable stream keys from the period
-- described in the `broadcast_grants` comment. Nothing reads this table, so
-- they authorise nothing; a deployment that ran that build should still expect
-- them to be dead and not merely ignored, which they are.
CREATE TABLE IF NOT EXISTS broadcast_keys (
    id                  TEXT PRIMARY KEY,
    user_id             TEXT NOT NULL REFERENCES users (id) ON DELETE CASCADE,
    token_hash          TEXT NOT NULL UNIQUE,
    label               TEXT NOT NULL,
    challenge_id        TEXT REFERENCES broadcast_challenges (id) ON DELETE SET NULL,
    last_used_at        TEXT,
    revoked_at          TEXT,
    created_at          TEXT NOT NULL DEFAULT (datetime('now'))
);

-- Append-only record of every identity decision.
--
-- Required in practice by every regime that permits this kind of processing at
-- all: a creator is entitled to know what was decided about them and when, and
-- a platform has to be able to show that a rejection was the provider's
-- conclusion rather than a moderator's opinion.
CREATE TABLE IF NOT EXISTS identity_events (
    id                  INTEGER PRIMARY KEY AUTOINCREMENT,
    user_id             TEXT REFERENCES users (id) ON DELETE CASCADE,

    -- 'consent' | 'enrolment_started' | 'enrolment_result' | 'verification_expired'
    -- | 'age_started' | 'age_result'
    -- | 'portal_unlock_started' | 'portal_unlock_result'
    -- | 'challenge_created' | 'challenge_result'
    -- | 'grant_issued' | 'grant_used' | 'grant_rejected'
    -- | 'purged'
    kind                TEXT NOT NULL,

    -- 'ok' | 'failed' | 'error'
    outcome             TEXT NOT NULL,

    provider_ref        TEXT,

    -- Free text for humans. Must never carry biometric data; see the note at
    -- the top of this section.
    detail              TEXT,

    created_at          TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE INDEX IF NOT EXISTS idx_identity_events_user ON identity_events (user_id, created_at DESC);

/* ------------------------------------------------------------ age assurance -- */
--
-- Every account passes an age check at registration. Separate from
-- `creator_verifications` on purpose, and not a column on it:
--
--   * It is a different check. A viewer proves an age with a document. A
--     creator proves an identity with a document *and* binds a face to it, so
--     that a later face check can ask "is this still the same person". A viewer
--     is never face-bound and there is deliberately nothing here to face-check
--     against.
--   * It has a different retention story. An age assurance is discharged once
--     it is recorded; a creator's subject id is a live handle into the
--     provider's biometric store and has to be surrendered on withdrawal.
--   * Collapsing them would mean one row whose meaning depends on a level
--     column, and every read would have to remember to check it. The one that
--     forgets is the one that lets an unverified creator broadcast.
--
-- The same rule as above applies: no biometric identifier lands here. A date of
-- birth does not either - the platform's only question is whether they were
-- over 18, so that is the only answer stored.
CREATE TABLE IF NOT EXISTS age_assurances (
    user_id             TEXT PRIMARY KEY REFERENCES users (id) ON DELETE CASCADE,

    provider            TEXT NOT NULL,
    provider_inquiry_id TEXT,

    -- 'unstarted' | 'pending' | 'verified' | 'rejected' | 'expired'
    status              TEXT NOT NULL DEFAULT 'unstarted',
    decline_reason      TEXT,

    adult_confirmed     INTEGER NOT NULL DEFAULT 0,
    document_country    TEXT,

    consent_version     TEXT,
    consent_at          TEXT,
    consent_ip          TEXT,

    -- Which of the methods in `server/identity/state-laws.js` the viewer chose.
    -- Only Florida makes this a choice the viewer gets to make, and only
    -- Florida makes recording it load-bearing: the statute requires that both a
    -- standard and an anonymous route were *offered*, so the row has to be able
    -- to show which one was taken.
    method              TEXT,

    -- The state whose statute this check was run under, as a bare USPS code.
    -- Kept for the audit trail, not for the gate - the gate resolves the region
    -- again on every request, because a viewer moves and a stored region would
    -- quietly carry Oregon's answer into Texas.
    jurisdiction        TEXT,

    verified_at         TEXT,
    expires_at          TEXT,

    created_at          TEXT NOT NULL DEFAULT (datetime('now')),
    updated_at          TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE INDEX IF NOT EXISTS idx_age_assurances_status ON age_assurances (status, expires_at);

/* --------------------------------------------------------- age attestation -- */
--
-- "I am 18", pressed by a viewer in a state with no statute requiring more.
--
-- A separate table from `age_assurances` rather than a status on it, and the
-- separation is the point. These two rows answer questions of completely
-- different strength - one says a government document was read by a third
-- party, the other says a person clicked a button - and the single worst
-- failure this subsystem could have is a read that cannot tell them apart.
-- Putting them in one table means every future reader has to remember to check
-- a discriminator column, and the reader that forgets is the one that admits a
-- self-declared adult to Texas.
--
-- `adultConfirmed()` deliberately does not look at this table at all.
--
-- Nothing identifying is here. The IP is the same consent-receipt field the
-- other two disclosures keep, for the same reason: evidence of who was asked,
-- when, and under which wording.
CREATE TABLE IF NOT EXISTS age_attestations (
    user_id             TEXT PRIMARY KEY REFERENCES users (id) ON DELETE CASCADE,

    -- The region the server resolved when the button was pressed, and how it
    -- resolved it. Both are evidence: if a state later argues it was covered
    -- all along, the answer to "why did you not check this person" is this row.
    region              TEXT,
    country             TEXT,
    resolved_by         TEXT,

    version             TEXT NOT NULL,
    attested_at         TEXT NOT NULL DEFAULT (datetime('now')),
    attested_ip         TEXT,
    expires_at          TEXT,

    created_at          TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE INDEX IF NOT EXISTS idx_age_attestations_expiry ON age_attestations (expires_at);

/* ------------------------------------------------------------ portal unlock -- */
--
-- One passed face check, holding the creator portal open for the rest of a
-- browser session.
--
-- The creator page is where broadcast destinations are issued, so reaching it
-- with a password alone is not enough: the face check binds the person at the
-- keyboard to the person who enrolled. Re-running it on every navigation would
-- be a camera prompt every few seconds and a provider inquiry to pay for each
-- time, so the passed check is recorded here and carried for the session.
--
-- The raw token is returned once and held in the browser's `sessionStorage`,
-- which is what makes this a *browser session* rather than an account-wide
-- flag: it dies with the tab, it is not shared with a second browser, and
-- signing out revokes it server-side regardless.
CREATE TABLE IF NOT EXISTS creator_portal_unlocks (
    id                  TEXT PRIMARY KEY,
    user_id             TEXT NOT NULL REFERENCES users (id) ON DELETE CASCADE,

    -- SHA-256 only, on the same reasoning as refresh tokens.
    token_hash          TEXT NOT NULL UNIQUE,

    -- The face check that opened it, for the audit trail. Null when enrolment
    -- opened it directly: enrolment runs liveness and face match itself, so
    -- the creator is not sent through a second selfie to reach the portal they
    -- just proved their way into. There is no challenge row to point at.
    challenge_id        TEXT,

    created_at          TEXT NOT NULL DEFAULT (datetime('now')),
    expires_at          TEXT NOT NULL,
    revoked_at          TEXT
);

CREATE INDEX IF NOT EXISTS idx_portal_unlocks_user ON creator_portal_unlocks (user_id);

/* ============================================================================
 *
 *  Monetisation: profiles, pricing, and the credit ledger.
 *
 *  Everything below is additive. There is no migration system here - `getDb()`
 *  replays this file on every open and every statement is `CREATE ... IF NOT
 *  EXISTS` - so a new table is safe and a new *column* on an existing table is
 *  not. That is why a creator's pricing and a viewer's avatar live in tables of
 *  their own rather than as columns on `users`, which is also the better shape:
 *  the hot auth path reads `users` on every request and has no use for either.
 *
 * ========================================================================= */

/* ---------------------------------------------------------------- profiles -- */
--
-- The public face of an account, for both roles.
--
-- Separate from `users` because this is the row that gets read by strangers.
-- `users` holds an email address and a password hash; nothing here is a secret,
-- and keeping the two apart means a query that serves a profile page cannot
-- accidentally select a credential.
CREATE TABLE IF NOT EXISTS user_profiles (
    user_id         TEXT PRIMARY KEY REFERENCES users (id) ON DELETE CASCADE,

    -- A storage key, not a URL, for the same reason posters are: the URL is
    -- minted per request so it can be signed, expiring, and pointed at
    -- whichever CDN edge is in front today.
    avatar_key      TEXT,

    -- One line under the name on a card, and a longer paragraph on the page.
    tagline         TEXT,
    bio             TEXT,

    created_at      TEXT NOT NULL DEFAULT (datetime('now')),
    updated_at      TEXT NOT NULL DEFAULT (datetime('now'))
);

/* -------------------------------------------------------- creator settings -- */
--
-- What a creator charges, and what they are willing to do.
--
-- Prices are in credits per minute. A credit is one US cent - see the ledger
-- below - so `250` is $2.50 a minute. Integers throughout: per-minute billing
-- that accumulates floating-point error across a two-hour session is a support
-- ticket nobody can reproduce.
--
-- 3D is two separate switches rather than one, because the decision genuinely
-- is two decisions: a creator may be happy to send stereo to one paying person
-- privately and not to an open room, or the reverse. Neither switch can be
-- turned on until the creator has passed the 3D stream check - that is enforced
-- in the application, because the check is session-scoped and this row is not.
CREATE TABLE IF NOT EXISTS creator_settings (
    user_id                 TEXT PRIMARY KEY REFERENCES users (id) ON DELETE CASCADE,

    public_2d_per_min       INTEGER NOT NULL DEFAULT 0,
    public_3d_per_min       INTEGER NOT NULL DEFAULT 0,
    private_2d_per_min      INTEGER NOT NULL DEFAULT 0,
    private_3d_per_min      INTEGER NOT NULL DEFAULT 0,

    public_3d_enabled       INTEGER NOT NULL DEFAULT 0,
    private_3d_enabled      INTEGER NOT NULL DEFAULT 0,

    -- Whether a viewer in a 1:1 may record the creator's voice:
    -- 'ask' | 'always' | 'never'. Defaults to 'ask', because in an
    -- all-party-consent jurisdiction silence is not agreement.
    recording_policy        TEXT NOT NULL DEFAULT 'ask',

    created_at              TEXT NOT NULL DEFAULT (datetime('now')),
    updated_at              TEXT NOT NULL DEFAULT (datetime('now'))
);

/* ------------------------------------------------------------- credits -- */
--
-- The ledger.
--
-- **One credit is one US cent.** Every amount in this subsystem is an integer
-- number of credits and there is no other unit; dollars exist only in the
-- purchase row, where a payment processor insisted on them, and in the label
-- the browser prints. Naming the unit once and never converting is what keeps
-- a per-minute charge from drifting against a balance.
--
-- Append-only, and double-entry: a viewer being charged for a minute is *two*
-- rows with the same `ref_id` - a debit against the viewer and a credit to the
-- creator - so the sum of every delta in this table equals the credits ever
-- purchased, and any other answer is a bug with a query that finds it.
CREATE TABLE IF NOT EXISTS credit_accounts (
    user_id         TEXT PRIMARY KEY REFERENCES users (id) ON DELETE CASCADE,

    -- Derivable by summing the ledger, cached here so reading a balance is one
    -- indexed lookup rather than a scan that grows for the life of the account.
    -- Written in the same transaction as the ledger row, never on its own.
    balance         INTEGER NOT NULL DEFAULT 0,

    -- Lifetime totals, for the profile page and for reconciliation.
    purchased       INTEGER NOT NULL DEFAULT 0,
    earned          INTEGER NOT NULL DEFAULT 0,
    spent           INTEGER NOT NULL DEFAULT 0,

    updated_at      TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS credit_ledger (
    id              INTEGER PRIMARY KEY AUTOINCREMENT,
    user_id         TEXT NOT NULL REFERENCES users (id) ON DELETE CASCADE,

    -- Signed. Negative is money leaving this account.
    delta           INTEGER NOT NULL,

    -- 'purchase' | 'watch' | 'earn' | 'recording_sale' | 'recording_purchase'
    -- | 'refund' | 'adjustment'
    reason          TEXT NOT NULL,

    -- What this entry is about, for the statement line and for joining the two
    -- halves of a transfer back together.
    ref_type        TEXT,
    ref_id          TEXT,

    -- The balance this entry produced. Denormalised on purpose: a statement has
    -- to show a running balance, and recomputing it per row turns a page of
    -- history into a quadratic scan.
    balance_after   INTEGER NOT NULL,

    -- Set on entries that must not be applied twice - a retried purchase
    -- callback, a billing tick that arrives after a socket hiccup. Unique, so
    -- the second attempt loses to the constraint rather than to a race.
    idem_key        TEXT UNIQUE,

    created_at      TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE INDEX IF NOT EXISTS idx_ledger_user ON credit_ledger (user_id, id DESC);
CREATE INDEX IF NOT EXISTS idx_ledger_ref ON credit_ledger (ref_type, ref_id);

-- One attempt to buy credits. Kept whatever the outcome: a failed purchase a
-- viewer swears they made is a support question, and a table with no row in it
-- cannot answer.
CREATE TABLE IF NOT EXISTS credit_purchases (
    id              TEXT PRIMARY KEY,
    user_id         TEXT NOT NULL REFERENCES users (id) ON DELETE CASCADE,

    -- What was charged, in the smallest unit of the currency, and what was
    -- granted. They are equal under the current pricing and are stored
    -- separately anyway, so a promotion later is a value change and not a
    -- schema change.
    amount_cents    INTEGER NOT NULL,
    currency        TEXT NOT NULL DEFAULT 'usd',
    credits         INTEGER NOT NULL,

    -- Which processor took the money, and its id for the charge. 'stub' is the
    -- built-in one that takes nothing; it is recorded here so a stub purchase
    -- is identifiable forever rather than indistinguishable from a real one.
    provider        TEXT NOT NULL,
    provider_ref    TEXT,

    -- 'pending' | 'paid' | 'failed' | 'refunded'
    status          TEXT NOT NULL DEFAULT 'pending',
    failure_reason  TEXT,

    created_at      TEXT NOT NULL DEFAULT (datetime('now')),
    settled_at      TEXT
);

CREATE INDEX IF NOT EXISTS idx_purchases_user ON credit_purchases (user_id, created_at DESC);

/* ------------------------------------------------------------ agreements -- */

-- What an account agreed to, and which wording it was.
--
-- The terms are a file in the repo with a version string at the top. Storing
-- the version rather than the text means a later edit to the wording cannot
-- quietly rewrite what somebody accepted: an account holding version 1 is
-- visibly holding version 1 after the text becomes version 2, which is the
-- only way to know who needs asking again.
--
-- 'terms'   - the general terms of use, accepted by every account at signup.
-- 'creator' - the publisher agreement, accepted when an account becomes a
--             creator, whether at signup or later through Become a creator.
CREATE TABLE IF NOT EXISTS account_agreements (
    user_id     TEXT NOT NULL REFERENCES users (id) ON DELETE CASCADE,
    kind        TEXT NOT NULL,
    version     TEXT NOT NULL,
    accepted_at TEXT NOT NULL DEFAULT (datetime('now')),
    accepted_ip TEXT,

    PRIMARY KEY (user_id, kind)
);

/* ------------------------------------------------------------ recordings -- */

-- A recording of a 1:1, and what it is doing in the marketplace.
--
-- **Only a creator's own recording is ever in this table.** In a 1:1 either
-- side may record, and the two recordings are different artifacts made in
-- different places. The viewer's is made in the viewer's browser, mixes their
-- own microphone with what they are hearing, and is saved to their disk: it is
-- a private memento of a conversation they were in, and it never reaches this
-- server. The creator's is made here, by an FFmpeg attached to the live session
-- as an ordinary subscriber, which means it contains exactly what the phone
-- sent and nothing else. Talkback travels the other way up the pipeline and is
-- structurally absent from it.
--
-- That is what makes a sale possible at all. A file that cannot contain the
-- customer is a file the customer has no stake in, so listing one for sale asks
-- nobody's permission but the creator's. A recording that mixed both voices
-- would be a recording of a named paying person, and selling it would be a
-- different product with a different consent model. `creator_settings.
-- recording_policy` governs the *viewer's* side for the same reason: it is the
-- one of the two that captures somebody who is not the person deciding.
--
-- `stereo` is what actually arrived, read off the live session, not what the
-- creator typed. A broadcast whose second camera never started is tagged 2D
-- however it was configured, because the tag is a promise about the file.
CREATE TABLE IF NOT EXISTS recordings (
    id              TEXT PRIMARY KEY,
    creator_id      TEXT NOT NULL REFERENCES users (id) ON DELETE CASCADE,

    -- The room it was made in, kept for the audit trail rather than for a join:
    -- rooms are in memory and do not outlive a restart, so this is a name for
    -- something that no longer exists by the time anybody reads it.
    room_id         TEXT,
    session_id      TEXT,

    -- Where the bytes are, in the storage layer's own key space. Never a path
    -- and never a URL: local and S3 deployments agree on keys and on nothing
    -- else.
    storage_key     TEXT,

    -- 'recording' | 'ready' | 'failed'. A row exists from the moment recording
    -- starts, so a broadcast that dies mid-file leaves evidence rather than
    -- nothing.
    status          TEXT NOT NULL DEFAULT 'recording',
    failure_reason  TEXT,

    -- What is in the file. 'mono' means one eye; anything else is stereo and
    -- earns the 3D tag.
    stereo          TEXT NOT NULL DEFAULT 'mono',
    duration_ms     INTEGER NOT NULL DEFAULT 0,
    size_bytes      INTEGER NOT NULL DEFAULT 0,

    -- The listing. Null price means not for sale; the two move together and
    -- `listed_at` is what the marketplace sorts on.
    title           TEXT,
    price           INTEGER,
    listed_at       TEXT,
    unlisted_at     TEXT,

    created_at      TEXT NOT NULL DEFAULT (datetime('now')),
    finished_at     TEXT
);

CREATE INDEX IF NOT EXISTS idx_recordings_creator ON recordings (creator_id, created_at DESC);

-- Listed recordings, newest first. Partial, because the marketplace only ever
-- reads the listed ones and a creator's unsold drafts should not be in the
-- index it scans.
CREATE INDEX IF NOT EXISTS idx_recordings_listed
    ON recordings (listed_at DESC) WHERE listed_at IS NOT NULL AND unlisted_at IS NULL;

-- One row per person per recording: buying twice is not a thing anybody wants
-- to do by accident, and the UNIQUE constraint is what makes the second click
-- idempotent rather than expensive.
--
-- `price` is copied rather than joined. What somebody paid is a fact about the
-- moment they paid it, and a creator raising their price later must not
-- retroactively change what the receipt says.
CREATE TABLE IF NOT EXISTS recording_sales (
    id              TEXT PRIMARY KEY,
    recording_id    TEXT NOT NULL REFERENCES recordings (id) ON DELETE CASCADE,
    buyer_id        TEXT NOT NULL REFERENCES users (id) ON DELETE CASCADE,
    price           INTEGER NOT NULL,
    created_at      TEXT NOT NULL DEFAULT (datetime('now')),

    UNIQUE (recording_id, buyer_id)
);

CREATE INDEX IF NOT EXISTS idx_recording_sales_buyer ON recording_sales (buyer_id, created_at DESC);

-- Every email this server decided to send, whether it went out or not.
--
-- The point is answering "did they get told?" months later, when the question
-- is a support ticket or a dispute about a charge. A transport's own dashboard
-- cannot answer it: it knows what was handed to it, not what this server chose
-- not to hand over, and the interesting cases are usually the second kind - an
-- address that bounced, a provider that was down, a marketing send skipped
-- because the account had opted out.
--
-- So a row is written for the attempt, before the transport is called, and
-- updated with what happened. `status` is one of:
--
--   queued      the row exists, the transport has not answered yet
--   sent        the transport accepted it
--   failed      the transport refused or could not be reached
--   suppressed  this server declined to send it (opted out, no address)
--
-- The body is not stored. It is reproducible from the template and the row's
-- `kind`, and an email log that accumulates the contents of every receipt is a
-- second copy of the ledger with none of its protections.
CREATE TABLE IF NOT EXISTS email_messages (
    id              TEXT PRIMARY KEY,
    user_id         TEXT REFERENCES users (id) ON DELETE SET NULL,

    -- The template that produced it, e.g. 'welcome'. See server/mail/templates.js.
    kind            TEXT NOT NULL,

    -- 'transactional' | 'security' | 'marketing'. Copied from the template at
    -- send time so that reclassifying one later does not rewrite history.
    category        TEXT NOT NULL,

    -- Kept even after the account is deleted and `user_id` goes null: a
    -- deletion request is one of the things somebody may later have to prove
    -- was acknowledged, and the acknowledgement went to this address.
    recipient       TEXT NOT NULL,
    subject         TEXT NOT NULL,

    status          TEXT NOT NULL DEFAULT 'queued',

    -- Which transport, and its id for the message, so a row here can be found
    -- in the provider's own logs.
    provider        TEXT NOT NULL,
    provider_ref    TEXT,

    -- Why it failed, or why it was suppressed. Truncated, never the body.
    detail          TEXT,

    created_at      TEXT NOT NULL DEFAULT (datetime('now')),
    settled_at      TEXT
);

CREATE INDEX IF NOT EXISTS idx_email_user ON email_messages (user_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_email_kind ON email_messages (kind, created_at DESC);

/* ============================================================================
 *
 *  Channel names: the address a creator is found at.
 *
 * ========================================================================= */

/* -------------------------------------------------------- channel names -- */
--
-- The address a creator is found at: `/<name>`, at the root of the site.
--
-- A table rather than a column on `users` because a channel may answer to more
-- than one name. A creator who renames keeps the old name pointing at the same
-- channel instead of breaking every link anybody ever saved, and the platform's
-- own channels hold several deliberately. Exactly one row per user carries
-- `is_primary`, and that is the one the site builds links from; the rest
-- redirect to it.
--
-- Who may hold more than one is a policy question answered in
-- `server/channels/index.js`, not here. The schema's job is to make several
-- possible and to make collisions impossible.
--
-- The slug is the primary key, lowercased by the caller before it ever gets
-- here. That is what makes two creators claiming one name a constraint
-- violation rather than a race.
CREATE TABLE IF NOT EXISTS channel_slugs (
    slug            TEXT PRIMARY KEY,
    user_id         TEXT NOT NULL REFERENCES users (id) ON DELETE CASCADE,

    -- 1 on the canonical name, 0 on an alias. Enforced one-per-user by
    -- `idx_channel_slugs_primary` below.
    is_primary      INTEGER NOT NULL DEFAULT 0,

    created_at      TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE INDEX IF NOT EXISTS idx_channel_slugs_user ON channel_slugs (user_id);

-- One primary per user, in the database rather than in the code that writes it.
-- A partial unique index is the only form that expresses "at most one row where
-- this flag is set" without forbidding the many rows where it is not.
CREATE UNIQUE INDEX IF NOT EXISTS idx_channel_slugs_primary
    ON channel_slugs (user_id) WHERE is_primary = 1;

/* ------------------------------------------------------- reserved names -- */
--
-- Names a superuser has taken out of circulation, on top of the built-in list
-- in `server/channels/slug.js`.
--
-- Two lists rather than one because they answer to different things. The
-- built-in list is a property of the code - it contains every route this server
-- mounts, and it has to change in the same commit the router does, which means
-- it belongs in the repository and under test. This one is a property of the
-- moment: a name being squatted, a trademark complaint, a performer's stage
-- name being impersonated. Those cannot wait for a deploy and must not
-- require one.
--
-- Nothing here is ever matched literally. Both lists are compared on the
-- confusable skeleton described in `slug.js`, so reserving `acme` also reserves
-- `4cm3` and `acrne`.
CREATE TABLE IF NOT EXISTS reserved_slugs (
    slug            TEXT PRIMARY KEY,

    -- Who reserved it, kept so the list can be audited rather than just obeyed.
    -- ON DELETE SET NULL: the reservation outlives the account that made it.
    reserved_by     TEXT REFERENCES users (id) ON DELETE SET NULL,

    -- Free text for the next person to read. A reserved name with no reason is
    -- a name nobody will ever dare release.
    reason          TEXT,

    created_at      TEXT NOT NULL DEFAULT (datetime('now'))
);

-- Affiliate identities are email-confirmed and have no viewer or creator privileges.
CREATE TABLE IF NOT EXISTS affiliates (
    code TEXT PRIMARY KEY,
    email TEXT UNIQUE NOT NULL,
    joined INTEGER NOT NULL,
    terms_version TEXT NOT NULL,
    name TEXT NOT NULL,
    website TEXT NOT NULL DEFAULT '',
    payout_email TEXT NOT NULL DEFAULT '',
    streaming INTEGER NOT NULL DEFAULT 0,
    key_hash TEXT UNIQUE,
    key_hint TEXT,
    key_created INTEGER,
    api_calls INTEGER NOT NULL DEFAULT 0,
    last_call INTEGER,
    window_start INTEGER NOT NULL DEFAULT 0,
    window_calls INTEGER NOT NULL DEFAULT 0
);
CREATE TABLE IF NOT EXISTS affiliate_challenges (
    id TEXT PRIMARY KEY, email TEXT NOT NULL, name TEXT NOT NULL,
    digest TEXT NOT NULL, created INTEGER NOT NULL, attempts INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS affiliate_mail ON affiliate_challenges(email, created);
CREATE TABLE IF NOT EXISTS affiliate_sessions (
    digest TEXT PRIMARY KEY, affiliate TEXT NOT NULL REFERENCES affiliates(code) ON DELETE CASCADE,
    created INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS affiliate_referrals (
    id TEXT PRIMARY KEY, affiliate TEXT NOT NULL REFERENCES affiliates(code),
    visited INTEGER NOT NULL, signup TEXT UNIQUE REFERENCES users(id) ON DELETE SET NULL
);
CREATE INDEX IF NOT EXISTS affiliate_stats ON affiliate_referrals(affiliate, visited);
CREATE TABLE IF NOT EXISTS affiliate_payments (
    reference TEXT PRIMARY KEY, affiliate TEXT NOT NULL REFERENCES affiliates(code),
    cents INTEGER NOT NULL CHECK(cents > 0), paid INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS affiliate_history ON affiliate_payments(affiliate, paid);

-- Newsletter contacts are independent of accounts. All times are Unix milliseconds.
CREATE TABLE IF NOT EXISTS newsletter_subscribers (
    id TEXT PRIMARY KEY, email TEXT UNIQUE NOT NULL COLLATE NOCASE,
    state TEXT NOT NULL CHECK(state IN ('pending','confirmed','unsubscribed','bounced')),
    requested INTEGER NOT NULL, confirmed INTEGER, stopped INTEGER,
    consent TEXT NOT NULL, source TEXT NOT NULL, generation TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS newsletter_audience ON newsletter_subscribers(state,requested);
CREATE TABLE IF NOT EXISTS newsletter_settings (
    id INTEGER PRIMARY KEY CHECK(id=1), postal TEXT NOT NULL DEFAULT '',
    enabled INTEGER, releases INTEGER, exclusives INTEGER, live INTEGER,
    last_send INTEGER NOT NULL DEFAULT 0, first_send INTEGER, last_code INTEGER DEFAULT 0
);
INSERT OR IGNORE INTO newsletter_settings(id,postal) VALUES(1,'63 Rolling Lane, Levittown, Pennsylvania 19055');
CREATE TABLE IF NOT EXISTS newsletter_campaigns (
    id TEXT PRIMARY KEY, kind TEXT NOT NULL, event TEXT UNIQUE NOT NULL,
    created INTEGER NOT NULL, expires INTEGER NOT NULL, cancelled INTEGER
);
CREATE TABLE IF NOT EXISTS newsletter_mail (
    id TEXT PRIMARY KEY, subscriber TEXT NOT NULL REFERENCES newsletter_subscribers(id) ON DELETE CASCADE,
    generation TEXT NOT NULL, campaign TEXT REFERENCES newsletter_campaigns(id),
    kind TEXT NOT NULL, created INTEGER NOT NULL, due INTEGER NOT NULL,
    attempts INTEGER NOT NULL DEFAULT 0, status TEXT NOT NULL DEFAULT 'queued',
    sent INTEGER, provider_ref TEXT, opened INTEGER, clicked INTEGER, converted INTEGER,
    bounced INTEGER, unsubscribed INTEGER,
    UNIQUE(subscriber,campaign)
);
CREATE INDEX IF NOT EXISTS newsletter_queue ON newsletter_mail(status,due);
CREATE INDEX IF NOT EXISTS newsletter_campaign ON newsletter_mail(campaign);
CREATE INDEX IF NOT EXISTS newsletter_daily ON newsletter_mail(sent) WHERE campaign IS NOT NULL;
CREATE INDEX IF NOT EXISTS newsletter_refs ON newsletter_mail(provider_ref);
CREATE TABLE IF NOT EXISTS newsletter_access (
    digest TEXT PRIMARY KEY, pin TEXT, attempts INTEGER DEFAULT 0, expires INTEGER NOT NULL
);

-- Keep only short-lived, keyed matches for newsletter invitation suppression.
CREATE TABLE IF NOT EXISTS newsletter_networks (
    subscriber TEXT NOT NULL REFERENCES newsletter_subscribers(id) ON DELETE CASCADE,
    kind TEXT NOT NULL CHECK(kind IN ('request','confirmation')),
    digest TEXT NOT NULL, expires INTEGER NOT NULL,
    PRIMARY KEY(subscriber,kind)
);
CREATE INDEX IF NOT EXISTS newsletter_network_lookup ON newsletter_networks(digest,expires);
CREATE TRIGGER IF NOT EXISTS newsletter_forget_networks
AFTER UPDATE OF state,generation ON newsletter_subscribers
WHEN NEW.state IN ('unsubscribed','bounced') OR NEW.generation != OLD.generation
BEGIN
    DELETE FROM newsletter_networks WHERE subscriber=NEW.id;
END;
