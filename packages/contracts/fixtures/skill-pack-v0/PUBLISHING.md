# Publish a Skill Pack v0

Copy this template into a dedicated Git repository. Replace the example CODEOWNERS with
your publishing team and enable branch protection requiring code-owner review and at least
one reviewer other than the author. Restrict bypass of the protection and protect release tags.

Only the `pack/` tree is distributed. Keep the manifest, detached signature, and declared
UTF-8 `.md` or `.txt` files of at most 3 KiB under `pack/skills/`. Use a realistic expiration for each release.
The signature is standard base64 of Ed25519 over the bytes returned by
`skillSigningPayload(manifest)` in `@memorybox/core`. Sign with the team's release key after
review. Keep the private key outside the dedicated repository. Commit the signature as
`pack/manifest.sig` and tag the release.

Provision `skills-trust.json` in the Memory Box base directory through a trusted local channel.
Its `keys` array takes records with `key_id`, `scope`, `pack_id`, and `public_key_pem`.
Each record authorizes a single pack and scope. Keep prior verification keys in the trust file
while their releases remain in the cache history.

Install with `mb sync --skills-only --skills-source <git-repo> --skills-ref <release-tag>`.
The source can be an HTTPS Git URL or an existing local mirror. Use `mb sync --skills-only`
to verify the installed cache offline. Pin one or more releases with
`mb skills lock corporate/engineering` and commit the generated lockfile. The Orchestrator
uses the lockfile committed in the approved plan base revision and resolves it through local
UDS. A missing UDS connection blocks a pinned run. Git connectivity is unnecessary after
installation while the signed packs remain valid.

Use a greater release sequence for every publication, including rollback. A rollback reuses
the original version and content with a fresh signed manifest. Keep the revocation list
cumulative. Revocation applies to pinned releases too.

To compare a frozen Replay with the same Checker and inputs, run `mb eval replay` twice
with live Checker selection and add `--with-skills` for the candidate. It requires
`ORCH_CONTEXT_TOKEN` and uses the approved base commit's lockfile via local UDS. Use
`mb eval compare` to compare recall, false positives and token totals. Checker results
record the effective pack digests.
