# Changelog

## 0.1.0 (unreleased)

### Fixed

- The build cache is pruned after a deploy again, down to 8 GB. The prune went through the Docker CLI
  in the image, which does not know the `--max-used-space` flag the host's CLI has; its exit code was
  never read and a `.catch(() => undefined)` sat on top, so it failed at every deploy without a word.
  Both prunes after a deploy go through the Docker API now, and the deploy's output says what went
  (`housekeeping: removed … GB freed`). A prune that fails leaves the deploy done and is said: in the
  output, in the log, and as the new `housekeeping_failed` event, which the weekly sweep sends too
  (0.0.16).
- Failures that were dropped unseen are said, or stop the work (0.0.16):
  - a container the backup stopped that does not start again fails the deploy, by name;
  - a soak during which Docker never answered is a reason to roll back, not a pass;
  - an undo is refused when the backups do not answer or the copies cannot be listed: it went ahead
    without its check on the first, and read the second as "no copy exists";
  - a rollback says that the copies could not be listed instead of "no copy was found";
  - a request body that is not JSON is refused (400) instead of run as an empty one;
  - a state file or journal that is there and cannot be read is logged, and the last-deployed marker
    in that state fails the deploy; none of them counts as absent any more;
  - git: only "no such commit" and "no such file" answer with nothing. A git that cannot read the
    repository is a failure, and the first run no longer takes a broken repository for none;
  - Docker: only "no such image" answers with nothing where the running digest is read;
  - `GET /backups/snapshots?refresh=1` fails when the refresh fails instead of answering with the list
    from before;
  - a failing veto hook (the update stands, as before), event listener, host file and disk read
    leave a line in the log.
- A reload command that still fails after its tries fails the deploy, with the command's last lines in
  the output. It was printed as "reload failed (not fatal)" and the deploy said done, with the commit
  recorded as deployed while its files were not what ran (0.0.17).
- The prunes say "record(s) of untagged images" and "record(s) of unused images": the number is what
  the Docker API lists as deleted, which on the overlay2 store is every layer as well as every image
  (0.0.17).
- The lint refuses a handler that does not take its error (`catch {`, `.catch(() => …)`, an error
  named `_err`) and a command result whose exit code is never read; `isAbsent` and `tolerate` in
  `lib/updates/refs.js` are the two ways through (0.0.16).
- stacktender's own recreate after a change of its definition or configuration starts its delay when the
  deploy has finished, not when the compose step did: a deploy with a long reload was killed before its
  answer (0.0.14).

### Added

- stacktender on npm, published by the release workflow with provenance: `npx stacktender --stack <dir>`
  runs it without a container, as the install section said (0.0.15).
- The loop for images and digests: findings and policy from a Renovate scan, silent applies one at
  a time inside the window, verification with a soak, rollback with the copy from before, resume
  after a restart, undo by record or by commit, proposals and dismissals.
- The copies: restic in a runner container stacktender starts itself, sets derived from the
  compose file, nightly runs, the copy before a service that keeps data gets a new image, restores
  with a copy first.
- The shipped deploy: build what changed, the test gate, the copy, `docker compose up`, the
  last-deployed marker, the check that a rebuilt stacktender starts, housekeeping.
- The HTTP API, webhooks (JSON, ntfy, Discord, Slack), the maintenance signal between the parts,
  the hooks (`assessor`, `veto`), the host report.
- The first run makes the stack directory a git repository with its data directories ignored.
- MQTT (optional): the maintenance signal per source retained, events and state published.
- `backups.host` for the host name on the snapshots; a deploy never recreates stacktender itself
  mid-run but after its answer.
